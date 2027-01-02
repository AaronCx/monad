import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, posix, sep, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@agentclientprotocol/sdk";
import { isBunForNode, realPath, versionManagerShim } from "@aaroncx/checks";
import type { BackendFactory, BackendHooks, SessionBackend } from "@aaroncx/engine";
import { BackendSetupError, isMonadsOwn, isPathInside, monadStateDir, NO_LAZY_FETCH, type OwnFolder, ownCopyOf, ProjectRulesError, readSmallFile, replaceOwnFile, requireUntrustedGit, resolvePhysicalPath, safeGitEnv } from "@aaroncx/engine";
import type { PermissionsRefusal, SessionRecord, TrustLevel } from "@aaroncx/protocol";
import { AcpClientBackend, askAuthStatus } from "./acp-client.ts";
import type { AcpHarness, CommandLine } from "./harness.ts";
import { nodeBehind } from "./shim.ts";
import { setUpCommand, vendorFolder } from "./vendor-folder.ts";

/**
 * claude-agent-acp backend wiring: command-line resolution, fresh-session
 * creation, and the restore-on-restart path (vendor session/load with the
 * stored agentSessionId). Spike facts this honors live in decision record
 * 0005: the vendor bin is dist/index.js with a `#!/usr/bin/env node` shebang
 * and engines node >= 22, so the child needs a modern node; on this Mac that
 * lives in /opt/homebrew/bin, which a launchd default PATH does not include.
 */

/** Directory holding a node >= 22 binary on the Mac Mini (see record 0005). */
export const DEFAULT_NODE_DIR = "/opt/homebrew/bin";

/**
 * The directory searched for node ahead of PATH unless one is given:
 * DEFAULT_NODE_DIR on macOS and Linux, none on Windows, where node is found
 * on PATH alone.
 */
export function defaultNodeDir(platform: NodeJS.Platform = process.platform): string | undefined {
  return platform === "win32" ? undefined : DEFAULT_NODE_DIR;
}

/**
 * An environment variable read the way the OS reads it: by exact name on
 * POSIX, by any capitalization on Windows, where the system spells PATH
 * "Path" and process.env copies keep that spelling.
 */
export function envValue(
  env: Record<string, string | undefined>,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    return env[name];
  }
  const wanted = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === wanted && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Whether a PATH entry names the same directory from any working directory:
 * on POSIX an absolute path; on Windows a drive path (`C:\`, `C:/`) or a UNC
 * path (`\\server\share`), but not a path rooted on the current drive
 * (`\bin`) or relative to a drive's working directory (`C:bin`).
 */
function fixedPathEntry(entry: string, windows: boolean): boolean {
  return windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry) : entry.startsWith("/");
}

/**
 * The PATH searched for node: `nodeDir` first when there is one, then the
 * environment's PATH (on POSIX, /usr/bin:/bin when there is none), joined
 * with the platform's delimiter. On Windows that is ";", since ":" is part
 * of every drive path.
 *
 * Only the PATH entries fixedPathEntry accepts are kept (on Windows after
 * the double quotes around an entry are taken off). An empty, "." or other
 * relative entry is searched from the working directory, and that is
 * whatever directory started monadd, or for the vendor the session's
 * worktree: either can be a repo or a pull request carrying its own node.
 */
export function nodeSearchPath(
  env: Record<string, string | undefined>,
  nodeDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === "win32";
  const delimiter = windows ? win32.delimiter : posix.delimiter;
  const entries = (envValue(env, "PATH", platform) ?? (windows ? "" : "/usr/bin:/bin"))
    .split(delimiter)
    .map((entry) => (windows ? entry.replace(/^"(.*)"$/, "$1") : entry))
    .filter((entry) => fixedPathEntry(entry, windows));
  return (nodeDir === undefined ? entries : [nodeDir, ...entries]).join(delimiter);
}

/**
 * Environment variable that overrides the whole backend command line, split
 * on whitespace. The daemon and its tests use it to swap in a fake agent
 * ("bun /path/to/fake-agent.ts"); paths with spaces need the programmatic
 * `command` option instead.
 */
export const BACKEND_CMD_ENV = "MONAD_BACKEND_CMD";

export interface ClaudeBackendOptions {
  /** Full argv override. Wins over MONAD_BACKEND_CMD and bin resolution. */
  command?: string[];
  /**
   * Child environment override. Default: defaultChildEnv (no tokens on any
   * OS). An untrusted session's child gets vendorGitEnv on top of either.
   */
  env?: Record<string, string | undefined>;
  /**
   * Directory prepended to PATH searches for node >= 22. Default:
   * defaultNodeDir() (DEFAULT_NODE_DIR, or none on Windows).
   */
  nodeDir?: string;
  /** Sets CLAUDE_AGENT_LOGS so the adapter appends to <logDir>/agent.log. */
  logDir?: string;
  /** Where child stderr goes; default inherit (adapter logs there). */
  stderr?: "inherit" | "ignore";
  /**
   * Late-bound daemon HTTP endpoint for the per-session monad-checks MCP
   * mount. Returns undefined until the daemon's listener is bound (backends
   * only start after that, but the factory is constructed earlier).
   *
   * The caller derives the session's mount token (decision record 0009); the
   * daemon's own token must never reach this backend, because everything it
   * returns is handed to the vendor agent.
   */
  checksMcp?: (sessionId: string) => { port: number; mountToken: string } | undefined;
  /** Whether a phone started the session (VendorSessionTraits.fromPhone). Without it none is taken for one. */
  startedByPhone?: (sessionId: string) => boolean;
  /** VendorSessionTraits.copiedFrom of a session. Without it none is taken for a copy. */
  copiedFrom?: (sessionId: string) => string | undefined;
  /** VendorSessionTraits.chat of a session. Without it none is taken for one. */
  isChat?: (sessionId: string) => boolean;
  /** Where monad keeps commandEnv, in a folder of its own. Without it the commands of a Claude that decides by itself get what monad sets for Claude Code alone. */
  commandEnvFile?: string;
  /** Whether another AI goes on where Claude reaches the limit of its plan, asked at each start. Without it none does. */
  endsAtLimit?: () => boolean;
  /** monad's own folder, which no session reads unasked (monadsFolder). Without it that of this process (monadStateDir). */
  stateDir?: string;
  /** What is otherwise in this start than in one with Claude (claude-local.ts). Throws where none may begin. */
  change?: (session: SessionRecord, hooks: BackendHooks, env: Record<string, string | undefined>, signal: AbortSignal) => Promise<ChangedStart>;
}

/** A start of Claude Code with something else than Claude behind it. */
export interface ChangedStart {
  harness: AcpHarness;
  /** For its process, beside what each has. Nothing of it stands in an argument. */
  env: Record<string, string>;
  /** Its options in place of those of vendorSessionMeta. */
  options: (options: VendorOptions) => VendorOptions;
  hooks: BackendHooks;
  wrap: (backend: SessionBackend) => SessionBackend;
}

/** The options of a session of the vendor's (vendorSessionMeta). Named are those that monad reads again. */
export interface VendorOptions {
  settings: { env: Record<string, string>; permissions?: Partial<RefusingRules>; [name: string]: unknown };
  settingSources: string[];
  strictMcpConfig?: boolean;
  [name: string]: unknown;
}

/**
 * The one place the monad-checks mcpServers entry is constructed, shared by
 * the fresh-session and restore paths so both hand the vendor the identical
 * array. `headers` is required by the ACP schema (McpServerHttp).
 */
export function checksMcpServerEntry(input: {
  port: number;
  /**
   * The session's mount token, NOT the daemon token. It opens
   * /mcp/<sessionId> and nothing else, which is the whole point: this value
   * is handed to a vendor process monad does not control.
   */
  mountToken: string;
  sessionId: string;
}): McpServer {
  return {
    type: "http",
    name: "monad-checks",
    url: `http://127.0.0.1:${input.port}/mcp/${input.sessionId}`,
    headers: [{ name: "Authorization", value: `Bearer ${input.mountToken}` }],
  };
}

/** The session fields that decide what a vendor session may load. */
export interface VendorSessionTraits extends Pick<SessionRecord, "mode" | "trust" | "pr" | "permissions"> {
  /** Started from a phone: no server of the user's starts with it, and what the project forbids counts at any trust. */
  fromPhone: boolean;
  /**
   * The registered folder that the session's own folder is monadd's copy of. The copy is untrusted for all that runs,
   * but the text in it is the person's own project (decision record 0014).
   */
  copiedFrom?: string;
  /** A chat in a folder that monadd made for it alone, with nothing in it. */
  chat?: boolean;
  /** Where the project's instructions are not in its folder (instructionsLedOut). They are left out then. */
  ledOut?: string;
}

/**
 * Whether the vendor may give the model the instructions of the session's own
 * folder (`CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules`).
 *
 * Where the folder is the person's own: trust "trusted", or monadd's copy of a
 * registered folder. In a fix session too, and from a phone. Not in a review,
 * not in a session that carries a pull request, and not in any other session
 * whose trust is not "trusted" (a record written before the trust field reads
 * back untrusted): the vendor hands the text over as instructions that the
 * model must follow, and there somebody else may have written it.
 *
 * Decision record 0009: content in a directory monad does not own the trust
 * of may be read and shown to a model but may never decide what runs. So this
 * is about a text for the model, and no session loads the settings files of
 * its folder (vendorSessionMeta).
 */
export function vendorMayLoadProjectInstructions(session: VendorSessionTraits): boolean {
  return (
    session.mode !== "review" &&
    session.pr === undefined &&
    (session.trust === "trusted" || session.copiedFrom !== undefined)
  );
}

/**
 * Whether the vendor may start the user's own MCP servers: only in a plain
 * interactive session in the user's own directory, started on the computer. A
 * server is a program or a connection that starts with no question, and at a
 * phone nobody asked for it.
 */
export function vendorMayStartUserServers(session: VendorSessionTraits): boolean {
  return (
    session.mode === "interactive" &&
    session.trust === "trusted" &&
    session.pr === undefined &&
    !session.fromPhone
  );
}

/**
 * What of a project's instructions is not in the session's folder: the path of
 * its `CLAUDE.md`, `.claude` or `.claude/CLAUDE.md` when a link leads it out,
 * or to where monad cannot tell. A repository can bring such a link, and the
 * vendor puts what is there, any file of the computer, into the first message
 * with no question. Measured on 2.1.355: a link in `.claude/rules` or behind
 * an import it follows only where the user has allowed, in Claude Code itself,
 * that this folder imports from outside.
 */
export function instructionsLedOut(cwd: string): string | undefined {
  return ["CLAUDE.md", ".claude", join(".claude", "CLAUDE.md")].map((name) => join(cwd, name)).find((path) => !isPathInside(cwd, path));
}

/**
 * The vendor's tools that ask monad before each call, as its permission rules
 * name them (decision record 0007): what runs a command, changes a file,
 * reaches a program that is not the vendor's or sends something out. An ask
 * rule wins over every allow rule of the user's, and over what the vendor takes
 * for harmless (`ls`, `git status`). A review is offered none of them but those
 * of monad-checks (REVIEW_TOOLS).
 *
 * Beyond the plain ones, measured on 2.1.355 to act with no question:
 * - EnterWorktree and Agent make a worktree in the user's checkout, Agent also
 *   where only the agent's own file asks for one, which a rule about the call
 *   does not see; so does a Workflow that an allow rule lets start.
 *   ExitWorktree removes one with what is in it.
 * - CronCreate and CronDelete write the project's
 *   `.claude/scheduled_tasks.json`, CronCreate where the vendor loads the
 *   project's settings, and starts turns that nobody sent everywhere.
 * - ScheduleWakeup starts such a turn too, and with `<<loop.md>>` for its text
 *   the model gets the project's `.claude/loop.md` (VENDOR_DENIES).
 * - SendMessage reaches the user's other sessions of the vendor, whose own
 *   rules can let a command run that monad never hears of.
 * - ReadMcpResourceTool calls a foreign MCP server, which `mcp__*` does not
 *   cover. ReadMcpResourceDirTool, its sibling, is offered but not yet enabled.
 * - WebFetch and WebSearch carry what the model puts into an address or a
 *   search out of the computer: with an allow rule, and WebFetch to the hosts
 *   that the vendor knows without one.
 * - RemoteTrigger, offered to a user who is logged in, reaches the vendor's
 *   cloud, where a trigger starts an agent; only its calls that change
 *   something ask by themselves.
 * - memory_write, offered where the vendor's server switches it on, writes into
 *   the memory that later sessions of the vendor's read.
 *
 * The rest is a precaution: LSP, which starts a language server and is offered
 * only where a plugin has one (vendorSessionMeta keeps plugins out); DesignSync,
 * which did in 2.1.341 what RemoteTrigger does and is not offered any more; and,
 * never offered in a test, what goes by its name into the vendor's cloud.
 *
 * packages/backends/test/vendor-asks.test.ts says of every other tool why it
 * need not ask, and fails for one that is new.
 */
export const VENDOR_ASKS: readonly string[] = [
  "Bash",
  "PowerShell",
  "Monitor",
  "Write",
  "Edit",
  "NotebookEdit",
  "EnterWorktree",
  "ExitWorktree",
  "Agent",
  "Workflow",
  "CronCreate",
  "CronDelete",
  "ScheduleWakeup",
  "SendMessage",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
  "mcp__*",
  "WebFetch",
  "WebSearch",
  "RemoteTrigger",
  "DesignSync",
  "LSP",
  "Artifact",
  "ClaudeDesign",
  "Projects",
  "SendFeedback",
  "SendUserFile",
  "ShareOnboardingGuide",
  "memory_write",
];

/**
 * The vendor's own tools that a review has (decision record 0007): they read and
 * search files. A list of what is there, not of what is not, so a tool that a
 * new version brings stays out by itself.
 */
export const REVIEW_TOOLS = ["Read", "Grep", "Glob"] as const;

/** Those of them that search. */
export const SEARCHES: readonly string[] = ["Grep", "Glob"];

/** An output style that nobody has. The vendor then takes its own, where "default" could be a file of the user's. */
const NO_STYLE = "monad: none of the user's";

/**
 * What the vendor refuses in every session: its skill `loop`, by both names. It
 * gives the model the project's `.claude/loop.md`, which a link can lead to any
 * file of the computer. Measured on 2.1.341: an ask rule for one skill does not
 * hold against an allow rule of the user's for skills, and a deny rule does. As
 * a message monad refuses both (REFUSED_COMMANDS).
 */
const VENDOR_DENIES = ["Skill(loop)", "Skill(proactive)"];

/**
 * What Claude decides about by itself where a person chose that (decision record 0018): commands, changes of files, helper agents
 * and searches. The rest of VENDOR_ASKS goes beyond the answer that the person signed for, and stays a question: another session,
 * another worktree, a foreign server, the vendor's cloud. A run of monad's own checks is among it, so monad's policy hears of each.
 * WebFetch as well: Claude Code sends an address to the hosts that it knows without a word of its judge, and it can carry out
 * what was read.
 */
const VENDOR_DECIDES = ["Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "Agent", "WebSearch"];

/**
 * Of what Claude decides, what stays a question all the same:
 * - what makes a worktree by the call's own word. One that the file of an agent asks for no rule sees;
 * - the files that Claude Code keeps for later sessions, which it writes with no word to its judge: its memory of a project,
 *   the scripts of its workflows beside that, and the memory of its helper agents. A person can have the first in another
 *   folder (memoryFolders).
 */
const STILL_ASKS = [
  "Agent(isolation:*)",
  "Edit(~/.claude/projects/**)",
  // Both: the first alone does not hold where ~/.claude is a link and the call names the real path, which has no .claude in it.
  "Edit(//**/.claude/agent-memory*/**)",
  "Edit(~/.claude/agent-memory*/**)",
];

/**
 * What Claude Code does not have where it decides by itself: each says that something comes later, a turn or a report, and its
 * process ends with the answer. Nobody could keep that promise, whoever allowed it. An answer lasts as long as its workflow since then,
 * but what the judge makes of a workflow and of its agents was never looked at, so there is none here.
 */
const COMES_LATER = ["ScheduleWakeup", "CronCreate", "Monitor", "Workflow"];

/**
 * Whether the vendor is to decide by itself in a session: only where the engine opens it for that, and never where a
 * session cannot have it (whyItAsks), whoever asks.
 */
function decidesItself({ permissions, mode, trust, pr }: Omit<VendorSessionTraits, "fromPhone">): boolean {
  return permissions === "auto" && mode === "interactive" && trust === "trusted" && pr === undefined;
}

/**
 * Whether the vendor has its tool Workflow: in a trusted session but for a review, and in a chat of a phone's and a session in its own
 * copy, while a person is asked there. Not where the vendor decides by itself (COMES_LATER).
 */
export function vendorHasWorkflows(session: Omit<VendorSessionTraits, "fromPhone">): boolean {
  if (session.mode === "review" || decidesItself(session)) {
    return false;
  }
  const isPersonsOwn = session.chat === true || session.copiedFrom !== undefined;
  return session.trust === "trusted" || (session.mode === "interactive" && session.pr === undefined && isPersonsOwn);
}

/** Whether a session can have the effort ULTRACODE: where it has workflows, but not in fix mode or for a pull request. */
export function vendorHasUltracode(session: Omit<VendorSessionTraits, "fromPhone">): boolean {
  return session.mode === "interactive" && session.pr === undefined && vendorHasWorkflows(session);
}

/**
 * One more question where an untrusted session has workflows. A script can ask for a worktree for an agent, and that lies in the person's
 * own checkout, not in the session's copy. A `.worktreeinclude` in the repository names files that git ignores, a `.env` say, and the
 * vendor puts them there too. It asks about no read in the folder in which an agent works. Measured on 2.1.355: with this rule it does, in
 * any spelling of the path and through a link (vendor-worktrees.test.ts). For every place, since a registered folder can be a worktree
 * itself, whose checkout is somewhere else.
 */
const IN_WORKTREES = "Read(//**/.claude/worktrees/**)";

/** The rules of a settings file of the vendor's that make it refuse or ask more. */
export interface RefusingRules {
  deny: string[];
  ask: string[];
}

const NO_RULES: RefusingRules = { deny: [], ask: [] };

/** The deny and ask rules in the settings file at `path`, or none where there is no file. */
function rulesIn(path: string, starts: "review" | "session"): RefusingRules {
  if (!existsSync(path)) {
    return NO_RULES;
  }
  const rulesOf = (value: unknown): string[] => {
    if (value !== undefined && !Array.isArray(value)) {
      throw new Error("not a list");
    }
    return (value ?? []).filter((rule) => typeof rule === "string");
  };
  try {
    // The vendor takes a file that begins with a byte order mark.
    const { permissions } = JSON.parse(readSmallFile(path).replace(/^\uFEFF/, ""));
    return { deny: rulesOf(permissions?.deny), ask: rulesOf(permissions?.ask) };
  } catch {
    // No more than the file's name, since the file can hold secrets.
    const message = `monad cannot read the permission rules in ${path}, and starts no ${starts} without the ones that deny. Fix the file and try again.`;
    throw starts === "review" ? new Error(message) : new ProjectRulesError(message);
  }
}

/** The home folder of a process with this environment. */
export function homeOf(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  return envValue(env, platform === "win32" ? "USERPROFILE" : "HOME", platform) ?? homedir();
}

/** A rule about files: its tool, with the "!" of an exception, and its path. */
const FILE_RULE = /^((?:Read|Edit|Write|NotebookEdit|Glob|Grep)\(!?)(.+)\)$/s;

/**
 * The deny and ask rules of the user's own settings of the vendor, in the
 * home folder that `env` gives it. A path that begins with one slash is meant
 * from the folder of the settings file, and where monad puts the rule it would
 * be meant from the session's.
 */
function userRules(env: Record<string, string | undefined>): RefusingRules {
  const { deny, ask } = rulesIn(join(homeOf(env), ".claude", "settings.json"), "review");
  const fromHome = (rule: string) => rule.replace(FILE_RULE, (all, tool, path) => (/^\/(?!\/)/.test(path) ? `${tool}~/.claude${path})` : all));
  return { deny: deny.map(fromHome), ask: ask.map(fromHome) };
}

/**
 * A rule of a registered folder, for its copy: as it is, which the vendor takes
 * from the copy, and where its path is a relative one once more as it is meant
 * in the folder itself. What is not committed, a `.env` say, is there only,
 * and what the rule denies is to be refused, not asked about.
 */
function inBoth(folder: string, rule: string): string[] {
  const [, tool, path = ""] = FILE_RULE.exec(rule) ?? [];
  const inside = path.replace(/^\.?\//, "");
  if (inside === "" || /^(\/\/|~)/.test(path)) {
    return [rule];
  }
  // As in a .gitignore: a path with no slash before its end is a name at any depth.
  const at = path.startsWith("/") || /\/./.test(inside) ? inside : `**/${inside}`;
  return [rule, `${tool}/${inRule(folder)}/${at})`];
}

/** A folder as a rule names it. The vendor writes C:\Users as /c/Users. A sign of a pattern in its name cannot be escaped: "?" is any. */
export function inRule(folder: string): string {
  return folder.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll(sep, "/").replace(/[*?[\]\\]/g, "?");
}

/**
 * What keeps an AI from reading in monad's own folder unasked, which has monadd's token, the keys of paid models, the pairing of the phones and the
 * log of every chat. The vendor asks about no read below the session's folder, and that can be the home folder, nor about any read at all where it
 * decides by itself. `deny` is for a session in which nobody is asked, and `ask` for every other. The session's own copy of a project, or the folder
 * of its chat, is in `worktrees` there and stays free (ownCopyOf): a session in one gets a rule for all but `worktrees`, and the vendor asks about
 * the copies of others, as about every folder outside its own.
 *
 * Measured on 2.1.355: a rule of this kind knows no exception, and takes "[^w]" for a w, so the letters that a name may begin with are there. It has
 * a star, so it needs the real path, and then it holds by whatever name a call has for the file. Only as "deny" it holds for a search that begins
 * above the folder, which shows lines of it otherwise, and one for all but `worktrees` not even for a search of the folder itself. By itself the
 * vendor asks about a search outside the session's folder, but not where the person's settings allow searches or add a folder around this one. So
 * each search asks, in every session. The vendor has the two tools for it only where there is no shell, as where the person denies `Bash`.
 */
export function monadsFolder(own: OwnFolder): RefusingRules {
  const names = ownCopyOf(own) === undefined ? "**" : "[a-vx-z.]*";
  const rule = `Read(/${inRule(resolvePhysicalPath(own.stateDir) ?? own.stateDir)}/${names})`;
  return { deny: [rule], ask: [rule, ...SEARCHES] };
}

/** A text as a disk compares it that minds no case: "\u00df" is "SS", and an accent is a sign of its own. */
const folded = (text: string) => text.toLowerCase().toUpperCase().normalize("NFD");

/**
 * The signs that a disk overlooks in a name. On HFS+, the format of Macs before APFS and of many an outside drive, those are 16 that nobody
 * sees, and on exFAT the last two here, at the end of a name. Measured on a Mac, sign by sign.
 */
const OVERLOOKED = "\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff\uf000\uf02a";
const overlooked = new RegExp(`[${OVERLOOKED}]`);

const isMark = (sign: string) => /\p{M}/u.test(sign);

/** The letters of a text without their accents, as such a disk compares them. */
const letters = (text: string) => Array.from(folded(text)).filter((sign) => !isMark(sign) && !overlooked.test(sign));

/** Every sign that is folded to another one or to several, by the letters of those. Filled for the first session, in some 40 ms. */
const folds = new Map<string, string[]>();

/**
 * A name or a path as a pattern of `claudeMdExcludes`, for every way to write it that a disk takes for the same: each case of a letter, an old
 * s, one sign for "ss" or "ffi". The vendor joins a letter with its accents (NFC) before it compares, also past an accent that stays alone. So
 * each accent of the path can be at each letter here, in one sign with it or behind it. Where one sign can be several letters, those after
 * the first can be missing. Both take in a name that is another one only by where its accents are, or by such a letter. "[^/]" is any
 * sign, and stands for each that means something in a pattern. A "?" would do something else behind a bracket.
 */
function anyCase(path: string): string {
  if (folds.size === 0) {
    for (let code = 0; code < 0x30000; code++) {
      const sign = String.fromCodePoint(code);
      if (folded(sign) !== sign) {
        const to = letters(sign).join("");
        folds.set(to, [...(folds.get(to) ?? []), sign]);
      }
    }
    // By these a Mac knows a dot and a blank on exFAT.
    folds.set(".", ["\uf029"]).set(" ", ["\uf028"]);
  }
  const marks = new Set(Array.from(folded(path)).filter(isMark));
  /** The signs for these letters that have no accent but those of the path. */
  const signsFor = (some: string[]) =>
    (folds.get(some.join("")) ?? []).filter((sign) => Array.from(folded(sign)).every((part) => !isMark(part) || marks.has(part)));
  const between = `*([${[...marks, ...signsFor([])].join("")}${OVERLOOKED}])`;
  const signs = letters(path);
  let covered = 0;
  const patterns = signs.map((sign, at) => {
    const isOptional = at < covered;
    const forms = new Set([sign, sign.toLowerCase()]);
    for (const end of [at + 1, at + 2, at + 3]) {
      for (const form of signsFor(signs.slice(at, end))) {
        forms.add(form);
        covered = Math.max(covered, end);
      }
    }
    const meansMore = /[!-~]/.test(sign) && !/[\w/.-]/.test(sign);
    const one = meansMore ? "[^/]" : forms.size > 1 ? `{${[...forms].join(",")}}` : sign;
    return isOptional ? `{${one}${between},}` : `${one}${between}`;
  });
  return between + patterns.join("");
}

/**
 * The same for the name of a folder, with the two more ways to write it that a Windows disk has, also where another system opens it over the
 * network: the short one (MONAD~1, or MO4F2A~1 where there are more of them), and with what Windows drops at the end (".monad.",
 * ".monad::$INDEX_ALLOCATION"). From what Microsoft says of them: nothing was measured there.
 */
function anyName(name: string): string {
  const short = name.replace(/^[. ]+/, "").replace(/\.[^.]*$/, "").replace(/[. ]/g, "");
  const sum = "[0-9A-Fa-f]".repeat(4);
  return `{${anyCase(name)}{,+([. ]),:*},{${anyCase(short.slice(0, 6))},${anyCase(short.slice(0, 2))}${sum}}~[0-9]*}`;
}

/**
 * The end of a path by which it leads into monad's `folder`. What can stand before that end no list has whole: "/System/Volumes/Data"
 * and "/Volumes/Macintosh HD" on a Mac, "/proc/self/root" on Linux, any link to a folder around it. For `.monad` the name is enough. Of
 * every other folder it is the last two names, since many a project has a "data" of its own, and directly below the root the whole path.
 * It is longer where one of `places`, in which the person and the project say what counts, is or lies in another folder with the same end.
 */
function endOf(folder: string, places: string[], own: OwnFolder): string {
  const names = folder.split("/");
  const ends = names.map((_, at) => names.slice(at).join("/")).filter((end) => end === ".monad" || end.includes("/"));
  const isAnothers = (end: string, place: string) => {
    const [around, length] = [place.split("/"), end.split("/").length];
    const hasEnd = (at: number) => letters(around.slice(at, at + length).join("/")).join("") === letters(end).join("");
    return around.some((_, at) => hasEnd(at) && !isMonadsOwn(around.slice(0, at + length).join("/"), own));
  };
  return ends.findLast((end) => !places.some((place) => isAnothers(end, place))) ?? folder;
}

/**
 * What the vendor is not to load as instructions, for its setting `claudeMdExcludes`: what is in monad's own folder. An import
 * (`@~/.monad/token`) in a `CLAUDE.md` or a rule puts that file whole into the next request, and the rules of monadsFolder do not help:
 * measured, one that asks holds for no import, and one that refuses holds for none in the person's own instructions. Those of the project
 * get a file from there where the session is in the home folder, and where the person once let this project import from outside. So an AI
 * that may write such a file without a question, as in fix mode, had monad's keys without one.
 *
 * Measured on 2.1.355: the vendor compares a path as the text has it, with "~", "." and ".." resolved and no link, and minds the case of a
 * letter, which the disk of a Mac does not. Hence anyCase, the end of the path and not its beginning (endOf), and both names of a folder
 * that is a link. Below /proc Linux has a name for each folder that a program is in. Of an instruction file that is a link itself the
 * vendor knows the file's own name alone, so one that leads to monad's folder is left out by that. The session's own part stays
 * (ownCopyOf).
 *
 * Not closed: an import through a link whose own path ends in another way. An AI needs a command to make one. A repository can bring one,
 * and that counts where the person let this very folder import from outside.
 */
export function notInstructions(own: OwnFolder, home: string): string[] {
  const slashed = (path: string) => path.replaceAll(sep, "/");
  const named = (...paths: string[]) => paths.flatMap((path) => [path, resolvePhysicalPath(path) ?? path]).map(slashed);
  const places = named(own.cwd, home);
  // A project can have a folder .monad of its own, and what is in there counts. For one further down in the project nobody looks.
  const ofProject = join(own.cwd, ".monad");
  const around = existsSync(ofProject) ? [...places, ...named(ofProject)] : places;
  const ends = named(own.stateDir).map((folder) => endOf(folder, around, own));
  const copy = ownCopyOf(own);
  const rest = copy === undefined ? "**" : `!(${anyCase(["worktrees", ...copy].join("/"))}/**)`;
  const inMonads = ends.map((end) => {
    const names = end.split("/").map((name) => (name === "" ? "" : anyName(name)));
    return `${end.startsWith("/") ? "" : "**/"}${names.join("/")}/${rest}`;
  });
  const files = places.flatMap((folder) => [join(folder, "CLAUDE.md"), join(folder, ".claude", "CLAUDE.md")]);
  const ledThere = files.filter((file) => isMonadsOwn(file, own)).map((file) => anyCase(slashed(file)));
  return [...new Set(["/proc/**", ...inMonads, ...ledThere])];
}

/**
 * The deny and ask rules of the project's two settings files, in the session's
 * folder. For a copy also those of the registered folder: git carries neither
 * file into it where they are not committed.
 */
function projectRules(cwd: string, copiedFrom?: string): RefusingRules {
  const rulesOf = (folder: string) => {
    const files = ["settings.json", "settings.local.json"].map((name) => rulesIn(join(folder, ".claude", name), "session"));
    return { deny: files.flatMap(({ deny }) => deny), ask: files.flatMap(({ ask }) => ask) };
  };
  const own = rulesOf(cwd);
  if (copiedFrom === undefined) {
    return own;
  }
  const { deny, ask } = rulesOf(copiedFrom);
  const both = (rule: string) => inBoth(copiedFrom, rule);
  return { deny: [...own.deny, ...deny.flatMap(both)], ask: [...own.ask, ...ask.flatMap(both)] };
}

/**
 * The rules that the options of a session take away with something else, and
 * that vendorSessionMeta puts back: the user's in a review, and the project's
 * in a trusted session and in every one that a phone started, since they only
 * refuse. Not a pull request's, which could keep a file from its reviewer. A
 * file that cannot be read stops the session: without its rules the vendor
 * would do what they forbid. Where the vendor decides by itself, also one for
 * each folder that the user gave its memory (STILL_ASKS).
 */
export function refusingRules(
  session: VendorSessionTraits,
  cwd: string,
  env: Record<string, string | undefined>,
): RefusingRules {
  if (session.mode === "review") {
    return userRules(env);
  }
  const count = session.pr === undefined && (session.trust === "trusted" || session.fromPhone);
  const rules = count ? projectRules(cwd, session.copiedFrom) : NO_RULES;
  if (!decidesItself(session)) {
    return rules;
  }
  const home = homeOf(env);
  return { ...rules, ask: [...rules.ask, ...memoryFolders(home).map((folder) => changesIn(folder, home, cwd))] };
}

/**
 * The rule for each change of a file in a folder that a setting of the vendor's names. Measured: the vendor puts the home folder in
 * for "~", takes a relative path from the session's folder, and cleans what comes out ("a/../b" is "b"). It drops a blank at the
 * end of a rule, but not at the end of the folder.
 */
function changesIn(folder: string, home: string, cwd: string): string {
  const path = posix.resolve(inRule(cwd), inRule(folder.replace(/^~(?=\/|$)/, () => home)));
  return `Edit(/${path.replace(/\/$/, "").replace(/\s$/, "?")}/**)`;
}

/**
 * The `_meta` every vendor session/new and session/load carries, the same on
 * both paths so a restore cannot reopen what a create kept shut.
 * claude-agent-acp 0.119.2 spreads `_meta.claudeCode.options` over its own
 * query defaults in createSession (dist/v1/acp-agent.js), and session/load
 * reaches createSession with the request's `_meta` too (loadAndReplay and
 * createSessionWhileReplaying, or getOrCreateSession for a session the
 * process already holds).
 *
 * - `settings.remoteControlAtStartup: false` is flag-tier settings. It keeps
 *   a user setting from connecting every monad session to Remote Control,
 *   which puts a session URL into the agent text and so the event log.
 * - `settings.disableAutoMode: "disable"`, flag-tier too, turns the vendor's
 *   auto mode (its own classifier decides requests) off in Claude Code
 *   itself, which refuses a switch to auto when settings disable it and
 *   moves a session that started in auto to default (the adapter's
 *   session-mode.js setQueryMode and modeReported). The adapter's own mode
 *   catalog does not read this tier (createSession computes allowAuto from
 *   the settings files and the CLI's policy tier only), so the session still
 *   lists auto and the plan approval still offers it; a switch to auto that
 *   happens anyway is set back by the engine (vendorModeAllowed).
 * - `allowDangerouslySkipPermissions: false` takes bypassPermissions out of
 *   the session: the adapter leaves it out of the session's modes and of the
 *   plan approval's options, and refuses a set_mode to it (createSession,
 *   where allowBypass reads this option, and the mode catalog built from
 *   allowBypass). monad's policy and a human decide every request; a session
 *   monad manages must never reach a mode where the vendor stops asking.
 * - `settingSources: ["user"]` stops the project and local settings files and
 *   the project's `.mcp.json`: an `env` there could send the conversation and
 *   the login to another server or put another program behind the name of a
 *   command that a question shows, a login helper or a server would run before
 *   anything is asked, and an allow rule would let the agent read and send with
 *   no question. The cost: the project's skills, agents, commands and servers.
 *   Its deny and ask rules count all the same, through `rules` (refusingRules).
 * - Where vendorMayLoadProjectInstructions, the session's folder is given a
 *   second time, as an additional directory, whose instructions the vendor
 *   gives the model although it loads nothing else of the project's. The cost:
 *   not `CLAUDE.local.md`, a rule with `paths`, nor the `CLAUDE.md` of a folder
 *   below or above. Not where a link leads them out of the folder
 *   (instructionsLedOut).
 * - Except where vendorMayStartUserServers, `strictMcpConfig: true` stops every
 *   MCP server monad did not pass in mcpServers, the user's own included.
 *   monad-checks arrives through mcpServers and keeps working (its permission
 *   requests still name source "dynamic").
 * - CLAUDE_CODE_DISABLE_FILE_MENTIONS, because an `@` with a path in a message
 *   puts that file or folder, wherever it is, before the model with no
 *   question, and the message can hold a stranger's words, such as those of a
 *   pull request. The model is told of the mention and can read the file with
 *   its tool, which asks outside the session's folder.
 * - For any session whose trust is not "trusted",
 *   `settings.includeGitInstructions: false`, flag-tier too. Otherwise Claude
 *   Code runs git of its own before the first turn, for the git status in its
 *   system prompt (`status --short`, `log --oneline -n 5`, `rev-parse`,
 *   `config --worktree --list`), with a GIT_CONFIG_COUNT of its own in place of
 *   vendorGitEnv's. Measured on 2.1.355, which adapter 0.119.2 carries: those
 *   settings keep hooks, the fsmonitor and the repository's own filters off,
 *   and leave the user's global filters on, so `git status` ran the pull
 *   request's code through one (packages/backends/test/vendor-startup-git.test.ts).
 *   The cost: no commit and pull request instructions and no git status in
 *   the vendor's system prompt. Git the agent runs through its shell tool
 *   still gets vendorGitEnv.
 * - For the same sessions, and for every review, `disallowedTools:
 *   WORKTREE_MAKERS`, which the adapter adds to its own list (createSession).
 *   But Workflow stays where vendorHasWorkflows says so, with IN_WORKTREES.
 * - In every mode but review, settings that make the vendor ask before it acts
 *   (decision record 0007). They are flag-tier, above the user's and the
 *   project's files, so nothing there takes them back, and each closes what
 *   the other leaves open: `permissions.ask` (VENDOR_ASKS) and
 *   `sandbox.autoAllowBashIfSandboxed: false`, because the user's sandbox lets
 *   its commands run past an ask rule. Only the settings an administrator
 *   manages stand above this tier.
 * - In every mode, `disableAllHooks`, in the same tier: a PermissionRequest hook
 *   says yes to the vendor while monad's question is still open, and a plugin's
 *   own module before there is one. A review has it too, although its policy
 *   answers at once: the hook was often faster, and most of all for a Write,
 *   before whose question the adapter reads the file. The cost: none of the
 *   user's own hooks run, also not one that forbids something, nor does `/goal`,
 *   which is built on them. The adapter's own callbacks still do.
 * - In every mode, VENDOR_DENIES.
 * - In every mode, `unread` (monadsFolder): no session reads in monad's own
 *   folder unasked. A review, where nobody is asked, has it as a deny rule,
 *   which is flag-tier too, for where the vendor drops `managedSettings`.
 * - In every mode, `claudeMdExcludes` (notInstructions): nor does the vendor
 *   load anything from there by itself. The person's own list counts as well.
 * - In a review, `tools`: the model gets REVIEW_TOOLS and those of monad-checks,
 *   and no others. No shell: the vendor runs a command that it takes for reading
 *   with no question, and some of those print any file of the computer.
 *   Each of the three has an ask rule, so that monad's policy judges every read.
 *   By itself the vendor asks nothing about a folder that the user's settings
 *   add, nor about its own store in ~/.claude (measured on 2.1.355).
 * - In a review, `autoMemoryEnabled` off, which would put the user's notes on
 *   the repository before the model. In one of a stranger's pull request
 *   CLAUDE_CODE_DISABLE_CLAUDE_MDS keeps the user's own CLAUDE.md out too, and
 *   `outputStyle` and `language` what their settings say to every session: what
 *   the model knows, that pull request can have it write into the report.
 *   `agent` is off in every review: the agent that the user's settings name for
 *   each session brings its own prompt, and its `tools` take the review's away.
 * - In a review, `managedSettings.allowManagedPermissionRulesOnly`: no allow
 *   rule of the user's counts there, nor the allowed-tools of a command of
 *   theirs, which would run the code of a stranger's pull request. It takes
 *   every other rule below that tier away as well, so the ask rules stand there
 *   too, beside the user's own (refusingRules).
 * - In every mode, no plugin. One can bring a language server, which the
 *   vendor starts after an edit with no word to monad, and which can run code
 *   of the repository (TypeScript's runs the `tsserver.js` it finds there). No
 *   rule and no switch for the tool stops that. `managedSettings` is the tier
 *   of an administrator, and an empty list of known marketplaces there keeps
 *   out every plugin, those in a skills folder too; CLAUDE_CODE_PLUGIN_DIRS is
 *   the one way past it. The vendor drops `managedSettings` where a real
 *   administrator has settings on the machine. The cost: no skill, command,
 *   agent or MCP server of a plugin.
 * - Where the vendor asks, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR, so that
 *   each command starts in the session's folder, which the question names: a
 *   `cd` would otherwise stay for the commands after it.
 * - Where the vendor decides by itself (decidesItself, decision record 0018), no
 *   `disableAutoMode`, and of the ask rules only those that VENDOR_DECIDES
 *   leaves, with STILL_ASKS, because an ask rule stands above the vendor's judge.
 *   And no tool of COMES_LATER. The person's own
 *   allow rules count then: what they allow runs without that judge. No server
 *   of theirs starts, whatever may be started in a session that asks, and
 *   CLAUDE_CODE_DISABLE_BACKGROUND_TASKS takes from the shell tool the choice to
 *   go on in the background: such a command would end with the vendor's process,
 *   which goes at the end of each answer, while the model takes it for running.
 *   `useAutoModeDuringPlan: false` keeps the judge out of plan mode, where a
 *   command that changes something would otherwise run before a person approved
 *   the plan. And `address`, which is Anthropic's own unless monad gives the
 *   process another, as only tests do: the judge is the vendor's server, and the
 *   user's settings, those in a folder that they name, and a profile of
 *   Anthropic's programs can each put another server in its place. Requests to
 *   the vendor's own are the same with it as without. `commandEnvFile` keeps it
 *   from the commands that Claude runs (commandEnv).
 * - Where `endsAtLimit`, `autoContinueAtUsageLimit: false`, whatever the user's
 *   own settings say: Claude Code is not to wait for its plan and go on by
 *   itself with a message that another AI has by then. On 2.1.355 behind the
 *   adapter that setting did nothing, true or false. It is here for a later one.
 */
export function vendorSessionMeta(
  session: VendorSessionTraits,
  rules: RefusingRules = NO_RULES,
  {
    address = VENDOR_ORIGIN,
    commandEnvFile,
    endsAtLimit = false,
    unread = NO_RULES,
    claudeMdExcludes = [],
  }: { address?: string; commandEnvFile?: string; endsAtLimit?: boolean; unread?: RefusingRules; claudeMdExcludes?: string[] } = {},
): { claudeCode: { options: VendorOptions; emitRawSDKMessages: unknown } } {
  const decides = decidesItself(session);
  const env: Record<string, string> = { CLAUDE_CODE_PLUGIN_DIRS: "", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" };
  const settings: VendorOptions["settings"] = {
    remoteControlAtStartup: false,
    ...(decides ? {} : { disableAutoMode: "disable" }),
    disableAllHooks: true,
    ...(decides ? { useAutoModeDuringPlan: false } : {}),
    ...(endsAtLimit ? { autoContinueAtUsageLimit: false } : {}),
    claudeMdExcludes,
    env,
  };
  const permissions: RefusingRules = { ...rules, deny: [...rules.deny, ...VENDOR_DENIES] };
  const managedSettings: Record<string, unknown> = { strictKnownMarketplaces: [], permissions };
  const options: VendorOptions = {
    settings,
    managedSettings,
    settingSources: ["user"],
    allowDangerouslySkipPermissions: false,
  };
  if (session.trust !== "trusted") {
    settings.includeGitInstructions = false;
  }
  if (session.trust !== "trusted" || session.mode === "review") {
    options.disallowedTools = WORKTREE_MAKERS.filter((tool) => tool !== "Workflow" || !vendorHasWorkflows(session));
  }
  if (session.mode === "review") {
    options.tools = [...REVIEW_TOOLS];
    settings.autoMemoryEnabled = false;
    settings.agent = "";
    if (session.trust !== "trusted") {
      env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
      settings.outputStyle = NO_STYLE;
      settings.language = "";
    }
    managedSettings.allowManagedPermissionRulesOnly = true;
    permissions.ask = [...rules.ask, ...VENDOR_ASKS, ...REVIEW_TOOLS];
    permissions.deny.push(...unread.deny);
    settings.permissions = { deny: unread.deny };
  } else {
    const asks = decides ? [...VENDOR_ASKS.filter((rule) => !VENDOR_DECIDES.includes(rule)), ...STILL_ASKS] : [...VENDOR_ASKS];
    settings.permissions = { ask: [...asks, ...(session.trust !== "trusted" && vendorHasWorkflows(session) ? [IN_WORKTREES] : []), ...unread.ask] };
    settings.sandbox = { autoAllowBashIfSandboxed: false };
    env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = "1";
  }
  if (decides) {
    Object.assign(env, forClaudeAlone(address), commandEnvFile === undefined ? {} : { CLAUDE_ENV_FILE: commandEnvFile });
    options.disallowedTools = COMES_LATER;
  }
  if (decides || !vendorMayStartUserServers(session)) {
    options.strictMcpConfig = true;
  }
  if (vendorMayLoadProjectInstructions(session) && session.ledOut === undefined) {
    options.additionalDirectories = ["."];
    env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = "1";
  }
  return { claudeCode: { options, emitRawSDKMessages: TOLD_ON } };
}

/**
 * What the adapter is to tell monad on, beside `options`, of what Claude Code says to it: the list of what works in the background, and
 * whether Claude Code is idle. By these monad knows that a workflow runs, and that it is over and Claude has said what came of it
 * (AcpClientBackend.unfinished).
 */
const TOLD_ON = [
  { type: "system", subtype: "background_tasks_changed" },
  { type: "system", subtype: "session_state_changed" },
];

/**
 * The vendor tools that an untrusted session, and every review, is started
 * without. Each can run
 * `git worktree add` of the vendor's own with no permission request:
 * EnterWorktree, an Agent call with `isolation: "worktree"`, and a Workflow
 * agent with that option. Measured on 2.1.355 (adapter 0.119.2) in the
 * vendor's `default` mode, which a fix session uses: they made
 * `<the user's checkout>/.claude/worktrees/<name>` holding the pull request's
 * tree, on a new branch of the user's repository, with git settings of the
 * vendor's own that leave the user's global filters on
 * (packages/backends/test/vendor-worktrees.test.ts). That writes outside the
 * session's worktree with no human (decision record 0009). A review has no
 * human to ask, and its policy lets a subagent through, whose own file can ask
 * for the worktree where the call does not say so. The cost: no subagents and
 * no workflows in these sessions.
 *
 * An interactive chat and an interactive copy have Workflow all the same (vendorHasWorkflows): a person
 * is asked about each, with its whole script, and the project there is theirs.
 */
export const WORKTREE_MAKERS = ["Agent", "EnterWorktree", "Workflow"] as const;

/** npm name of the vendor adapter package. */
const CLAUDE_AGENT_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";

/**
 * The adapter version bun.lock pins, and the only one monadd runs. The
 * permission policy reads the shapes this version sends and the session
 * options are what this version honors, so another version (an older vendor
 * tree, say) is never used. The provisioning hint names it. A backends test
 * keeps it equal to the installed version. A version is only what a
 * package's manifest says about itself, so this check picks between installs
 * monad controls; claudeAgentSearchRoots is what keeps every other install
 * out.
 */
export const CLAUDE_AGENT_ACP_VERSION = "0.119.2";
/** The Claude Code that the pinned adapter brings along and runs: what a person knows the version of. */
export const CLAUDE_CODE_VERSION = "2.1.355";

/** A package of npm's that monad starts, in the one version that it was checked against. */
export interface PinnedPackage {
  name: string;
  version: string;
  /** The name of its command in the manifest's "bin". */
  bin: string;
}

export const CLAUDE_AGENT_ACP: PinnedPackage = {
  name: CLAUDE_AGENT_ACP_PACKAGE,
  version: CLAUDE_AGENT_ACP_VERSION,
  bin: "claude-agent-acp",
};

/**
 * What `root` holds: the pinned package's entry, read from the package's own
 * manifest, or the version and directory of one that is not the
 * pinned one, or nothing. Only `<root>/node_modules/<package>` is read. Module
 * resolution is not used: it walks up into every ancestor's node_modules, and
 * from a directory with none it answers from Bun's global install cache, so
 * it can find a package in a directory monad does not control. Since 0.103.0
 * the Claude adapter exports only "." and "./package.json", so the entry cannot be
 * resolved as a deep import; the manifest's "bin" names it instead (a string,
 * or an object keyed by command name).
 */
export function pinnedPackageAt(
  root: string,
  pinned: PinnedPackage,
): { entry: string } | { otherVersion: string; dir: string } | undefined {
  const manifestPath = join(root, "node_modules", pinned.name, "package.json");
  if (!existsSync(manifestPath)) {
    return undefined;
  }
  const { bin, version } = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    bin?: unknown;
    version?: unknown;
  };
  if (version !== pinned.version) {
    return {
      otherVersion: typeof version === "string" ? version : "an unknown version",
      dir: dirname(manifestPath),
    };
  }
  const relative = typeof bin === "string" ? bin : (bin as Record<string, unknown> | undefined)?.[pinned.bin];
  if (typeof relative !== "string") {
    return undefined;
  }
  const entry = join(dirname(manifestPath), relative);
  return existsSync(entry) ? { entry } : undefined;
}

/** Whether `moduleDir` is inside a compiled program: `/$bunfs/root`, and on Windows `B:\~BUN\root`. */
export function isCompiled(moduleDir: string): boolean {
  return moduleDir.startsWith("/$bunfs/") || /^B:[\\/]~BUN[\\/]/i.test(moduleDir);
}

/**
 * Where monadd looks for the adapter, in order, and the only places it
 * looks: the checkout's backends package when monadd runs from a checkout,
 * then the provisioned vendor tree under the monad state dir. Each root's own
 * node_modules is read and nothing above it (pinnedPackageAt). This workspace
 * installs with Bun's isolated linker, which links each workspace package's
 * dependencies into that package's own node_modules, so in a checkout the
 * adapter is under packages/backends/node_modules.
 *
 * The daemon's working directory is never searched: the CLI starts monadd in
 * whatever directory the shell is in, which can be a cloned repo or a pull
 * request's worktree, and an adapter installed there would answer every
 * Claude session. A compiled monadd has no checkout: its import.meta.dir is
 * inside the binary (`/$bunfs/root`, and on Windows `B:\~BUN\root`, a drive
 * letter a user can map to a real directory), where resolving goes through
 * the working directory as well, so it searches the vendor tree alone.
 * `moduleDir` is injectable for tests.
 */
export function claudeAgentSearchRoots(
  env: Record<string, string | undefined> = process.env,
  moduleDir: string = import.meta.dir,
): string[] {
  const vendor = vendorFolder(env);
  return isCompiled(moduleDir) ? [vendor] : [dirname(moduleDir), vendor];
}

/**
 * Absolute path of the pinned local claude-agent-acp entry (the file the
 * node_modules/.bin shim points at), from the first of `roots` that has the
 * pinned version installed. A root holding another version is passed over.
 * Reading the installed package directly keeps startup fast and offline-safe;
 * no bunx, no network. `roots` is injectable for tests. With no pinned adapter
 * anywhere, the error names any other versions found and says how to
 * provision the vendor tree.
 */
export function resolveClaudeAgentBin(
  env: Record<string, string | undefined> = process.env,
  roots: string[] = claudeAgentSearchRoots(env),
): string {
  const others: string[] = [];
  for (const root of roots) {
    const found = pinnedPackageAt(root, CLAUDE_AGENT_ACP);
    if (found !== undefined && "entry" in found) {
      return found.entry;
    }
    if (found !== undefined) {
      others.push(`${found.otherVersion} at ${found.dir}`);
    }
  }
  // The line comes last, so that it can be taken to the end.
  const provision = `and so does this line (or set ${BACKEND_CMD_ENV} to a full backend command line): ${setUpCommand([`${CLAUDE_AGENT_ACP_PACKAGE}@${CLAUDE_AGENT_ACP_VERSION}`], env)}`;
  if (others.length > 0) {
    throw new Error(
      `monadd runs only claude-agent-acp ${CLAUDE_AGENT_ACP_VERSION}, the version its permission policy and vendor session options were verified against, and found only ${others.join(", ")}. monad setup fetches the right one, ${provision}`,
    );
  }
  throw new Error(
    `claude-agent-acp is not installed anywhere monadd can see. monad setup fetches it, ${provision}`,
  );
}

/**
 * Resolves the backend argv: MONAD_BACKEND_CMD if set, otherwise an
 * absolutely resolved node >= 22 running the pinned local adapter entry.
 * Running `<abs node> <abs entry>` sidesteps the shebang's env lookup, so a
 * launchd-started daemon works even with a bare PATH. `nodeDir` defaults to
 * defaultNodeDir(platform). `signal` ends the question to a version manager's
 * shim, and then this throws.
 */
export async function resolveBackendCommand(
  env: Record<string, string | undefined> = process.env,
  nodeDir?: string,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<CommandLine> {
  const override = env[BACKEND_CMD_ENV]?.trim();
  if (override) {
    return { argv: override.split(/\s+/) };
  }
  const { node, folder, searched, advice } = await findNode(env, nodeDir, platform, signal);
  if (node === null) {
    throw new Error(
      `claude-agent-acp needs node >= 22 and none was found ${searched}; ` +
        `${advice} or set ${BACKEND_CMD_ENV}`,
    );
  }
  return { argv: [node, resolveClaudeAgentBin(env)], nodeFolder: folder };
}

/** What a person without any node can do. */
export const INSTALL_NODE = "install node";

/**
 * The node that a vendor's adapter runs under, and where it was looked for, in words. The adapter runs in the folder of a session, so
 * nothing there may choose what runs (decision record 0007, "What a project brings"):
 *
 * - A Bun under that name does not count. It would read the project's `.env`, with another address for the chat in it, and run what
 *   the project's `bunfig.toml` names before anybody is asked. Node reads neither.
 * - A version manager's shim is not what runs, but the node that it starts outside of every project (nodeBehind). In a project it picks
 *   one by the project's files, and with asdf that can be a program of the project's. The `folder` of such a node belongs in front of
 *   the PATH of whatever is started with it (withNodeFolder).
 *
 * Where there is none, `advice` is what the person can do.
 */
export async function findNode(
  env: Record<string, string | undefined>,
  nodeDir?: string,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<{ node: string | null; folder?: string; searched: string; advice: string }> {
  const dir = nodeDir ?? defaultNodeDir(platform);
  const searched = dir === undefined ? "on PATH" : `in ${dir} or on PATH`;
  const passedOver = new Set<string>();
  let advice: string = INSTALL_NODE;
  for (const PATH of nodeSearchPath(env, dir, platform).split(platform === "win32" ? win32.delimiter : posix.delimiter)) {
    const file = Bun.which("node", { PATH });
    if (file === null) {
      continue;
    }
    const real = realPath(file) ?? file;
    if (isBunForNode(real)) {
      passedOver.add("Bun under that name");
      continue;
    }
    if (!versionManagerShim(file, real)) {
      return { node: file, searched, advice };
    }
    const node = await nodeBehind(file, env, { signal });
    if (node !== undefined) {
      return { node, folder: dirname(node), searched, advice };
    }
    passedOver.add(`${file}, which starts no node in ${monadStateDir(env)} within ten seconds`);
    advice = "set a default version of node in your version manager"; // One that only a project sets does not count.
  }
  return { node: null, searched: [searched, ...(passedOver.size > 0 ? [`but for ${[...passedOver].join(", and ")}`] : [])].join(", "), advice };
}

/**
 * `env` with this folder in front of its PATH. A version manager's shim does that for the node that it starts, so that whatever runs below
 * it finds the `node` and the `npx` of that version, such as a person's own MCP servers in Claude Code. Where monad starts that node itself
 * (findNode) nobody else would do it. Without a folder nothing changes.
 */
export function withNodeFolder(env: Record<string, string | undefined>, folder: string | undefined, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  if (folder === undefined) {
    return env;
  }
  const name = (platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") : undefined) ?? "PATH";
  return { ...env, [name]: [folder, env[name]].filter(Boolean).join(platform === "win32" ? win32.delimiter : posix.delimiter) };
}

/**
 * The system variables the vendor agent gets on Windows, by these names and
 * no others, besides PATH and CLAUDE_AGENT_LOGS. A Windows process with only
 * HOME and PATH cannot run Claude Code: without SystemRoot networking and
 * crypto fail, without TEMP there is no temp directory, without USERPROFILE
 * no home (where the vendor keeps its login), without APPDATA no per-user
 * settings. CLAUDE_CODE_GIT_BASH_PATH is where Claude Code finds Git Bash
 * when it is not on PATH. None of these is a credential.
 */
export const WINDOWS_CHILD_ENV_NAMES = [
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "CLAUDE_CODE_GIT_BASH_PATH",
] as const;

/**
 * The vendor agent's environment unless the caller passes one, before
 * vendorGitEnv. monad passes no tokens, ever, on any OS: the vendor
 * authenticates from its own login.
 *
 * - macOS and Linux: the deliberate minimal environment proven in decision
 *   record 0005, HOME (the vendor finds its login under ~/.claude) plus a
 *   PATH that contains node >= 22.
 * - Windows: each of WINDOWS_CHILD_ENV_NAMES the parent has, looked up by
 *   any capitalization, plus the parent's PATH (behind `nodeDir` when one is
 *   given, and only its fully qualified entries, as nodeSearchPath keeps),
 *   so the vendor finds node, git and Git Bash where the user installed
 *   them.
 *
 * Both add CLAUDE_AGENT_LOGS when `logDir` is set. The platform and the
 * parent environment are parameters for tests.
 */
export function defaultChildEnv(
  options: Pick<ClaudeBackendOptions, "nodeDir" | "logDir">,
  platform: NodeJS.Platform = process.platform,
  parentEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  if (platform === "win32") {
    for (const name of WINDOWS_CHILD_ENV_NAMES) {
      const value = envValue(parentEnv, name, platform);
      if (value !== undefined) {
        env[name] = value;
      }
    }
    const path = nodeSearchPath(parentEnv, options.nodeDir ?? defaultNodeDir(platform), platform);
    if (path.length > 0) {
      env.PATH = path;
    }
  } else {
    const nodeDir = options.nodeDir ?? DEFAULT_NODE_DIR;
    env.HOME = parentEnv.HOME;
    env.PATH = `${nodeDir}:/usr/bin:/bin`;
  }
  if (options.logDir) {
    env.CLAUDE_AGENT_LOGS = options.logDir;
  }
  return env;
}

/**
 * What a session's vendor child, or the shell of monad's own loop, gets on
 * top of `env`, its environment, on every OS, so that git started below it
 * with that environment runs nothing the worktree (`cwd`) supplies (decision
 * record 0009): engine's safeGitEnv, which monad's own git commands use too.
 *
 * The hooks and drivers to turn off are the ones the child's git will read, so
 * the child's environment (its HOME above all) says where the config files are.
 * Its PATH comes first as well, then monadd's own: the child's may hold no git
 * where the user's shell, which the vendor starts, has one.
 *
 * Only the environment can do this. Claude Code starts git by itself with no
 * permission request, so monad's policy never sees it, and git runs hooks and
 * an fsmonitor on a `git status` too. The settings also hold for what a human
 * approves: a `git commit` in an untrusted session runs no hook, the user's own
 * included.
 *
 * They hold only for git that keeps this environment. Claude Code's own git
 * for the status in its system prompt puts a GIT_CONFIG_COUNT of its own in
 * their place, so vendorSessionMeta turns that git off for an untrusted
 * session. A shell startup file of the user's that sets GIT_CONFIG_COUNT,
 * XDG_CONFIG_HOME or GIT_CONFIG_GLOBAL changes them for every command the
 * vendor's shell runs; that is the user's own code, and it is not covered.
 *
 * A trusted session gets none of them, on purpose. Its worktree already runs
 * code with no human (the install's lifecycle scripts, the checks, `bun run
 * test` over files the agent may edit), so they would close nothing there,
 * and they would keep the user's own hooks off the commits it makes. Any
 * trust level but "trusted" counts as untrusted. Trust never changes during
 * a session, so what a child started with stays right for as long as it runs.
 *
 * `strangersConfig`, for an untrusted session without a pull request: the
 * repository's own config can be a stranger's. So git fetches no missing object
 * by itself, with a program that it names, and none of its programs signs or
 * checks a signature. Every fetch, pull and push that somebody asks for still
 * works, and runs what it names for the remote. A session of a pull request can
 * need the objects, and the clone is the user's own there.
 *
 * It asks git up to four times, and git can hang, on a dead network drive or on
 * a pipe in the repository say. Each has ten seconds. The start's `signal` ends
 * the wait at once, and the git that reads the config with it, so that none
 * outlives monadd. The one that says its version goes on until it has, or its
 * time is up: that is for every session. No settings come of a git that was
 * ended, so no session starts without them.
 */
export async function vendorGitEnv(
  trust: TrustLevel,
  cwd: string,
  env: Record<string, string | undefined>,
  strangersConfig = false,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  if (trust === "trusted") {
    return {};
  }
  signal?.throwIfAborted();
  const aborted = new Promise<never>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return await Promise.race([readGitEnv(cwd, env, strangersConfig, signal), aborted]);
}

async function readGitEnv(
  cwd: string,
  env: Record<string, string | undefined>,
  strangersConfig: boolean,
  signal: AbortSignal | undefined,
): Promise<Record<string, string>> {
  const paths = [envValue(env, "PATH"), process.env.PATH].filter(Boolean);
  const gitEnv = { ...env, PATH: paths.join(delimiter) };
  // On a git that ignores them, the session does not start: the git this PATH
  // finds, which can be another than monadd's (on Linux, /usr/bin/git), and
  // monadd's own, which makes the fix branch in this worktree when a session
  // restored after a restart gets its first edit.
  await requireUntrustedGit(gitEnv);
  await requireUntrustedGit();
  return { ...(await safeGitEnv(cwd, gitEnv, { strangersConfig, signal })), ...(strangersConfig ? NO_LAZY_FETCH : {}) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The first Claude Code whose judge is the vendor's server alone, as it has to be from 2027-02-16 on. */
const DECIDES_SINCE = "2.1.345";

/** Whether a version of three numbers is `least` or a later one. */
function isAtLeast(version: string, least: string): boolean {
  const [a, b] = [version, least].map((each) => each.split(".").map(Number)) as [number[], number[]];
  const at = b.findIndex((part, index) => part !== a[index]);
  return at < 0 || (a[at] as number) > (b[at] as number);
}

/** The vendor's own address, which it has by itself. */
const VENDOR_ORIGIN = "https://api.anthropic.com";
/** The switches with which it talks to somebody else's server, or takes its settings or its sign-in from another place. */
export const ELSEWHERE =
  /^(ANTHROPIC_(UNIX_SOCKET|PROFILE|CONFIG_DIR)|CLAUDE_CONFIG_DIR|HOME|XDG_CONFIG_HOME|CLAUDE_CODE_(CUSTOM_OAUTH_URL|USE_(ANTHROPIC_\w+|BEDROCK|COWORK_PLUGINS|FOUNDRY|GATEWAY\w*|MANTLE|VERTEX)))$/;

function isVendorAddress(value: unknown): boolean {
  const text = String(value ?? "");
  return text === "" || URL.parse(text)?.origin === VENDOR_ORIGIN;
}

/** One takes some thousandths of a second, but nothing else runs in monadd meanwhile, and one that hangs would hold up every phone. */
const PLUTIL_LIMIT_MS = 2_000;

/** What a list of properties of macOS says, with the system's own program, as Claude Code reads one too. */
function plistAsJson(path: string): string {
  const { success, stdout } = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", path], { stdin: "ignore", stderr: "ignore", timeout: PLUTIL_LIMIT_MS, killSignal: "SIGKILL" });
  if (!success) {
    throw new Error("no list of properties that JSON can say");
  }
  return stdout.toString();
}

/** What `find` finds in the JSON file at `path`, undefined where there is none. Throws with no more than its name, since it can hold secrets. */
function inFile<T>(path: string, find: (content: Record<string, unknown>) => T): T | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return find(JSON.parse(path.endsWith(".plist") ? plistAsJson(path) : readFileSync(path, "utf8").replace(/^\uFEFF/, "")));
  } catch {
    throw new Error(`monad cannot read ${path}.`);
  }
}

/** What `find` finds in the JSON file at `path` that can lead to another address, as a sentence. A file that cannot be read may name one. */
export function namesAddress(path: string, find: (content: Record<string, unknown>) => string | undefined): string | undefined {
  try {
    const name = inFile(path, find);
    return name && `${path} sets ${name}.`;
  } catch (error) {
    return errorMessage(error);
  }
}

/** The files with settings of Claude Code's that count in every folder: the person's, and an administrator's. */
function settingsFiles(home: string, managed: string | undefined): string[] {
  return [...[".claude.json", ...["settings.json", ".config.json"].map((file) => join(".claude", file))].map((file) => join(home, file)), ...administratorsFiles(home, managed)];
}

/**
 * Those of an administrator, which stand above what monad sets: what Anthropic's server gave the person's Claude Code, those in `managed`, and
 * on a Mac those that a device management keeps.
 */
export function administratorsFiles(home: string, managed: string | undefined): string[] {
  const own = join(home, ".claude", "remote-settings.json");
  if (managed === undefined) {
    return [own];
  }
  const more = join(managed, "managed-settings.d");
  return [
    own,
    join(managed, "managed-settings.json"),
    ...(existsSync(more) ? readdirSync(more).map((file) => join(more, file)) : []),
    ...(process.platform === "darwin" ? managedPreferences(managed) : []),
  ];
}

/**
 * The same settings from a device management of a Mac, for the computer and for this account alone. They are in the folder Library that
 * `managed` is in too (READ in the pinned program).
 */
function managedPreferences(managed: string): string[] {
  const folder = join(dirname(dirname(managed)), "Managed Preferences");
  return [folder, join(folder, userInfo().username)].map((each) => join(each, "com.anthropic.claudecode.plist"));
}

/**
 * The name under which an administrator's settings have a program that says at each start what else is set, another address included.
 * Nobody knows before what that will be. Claude Code starts one for an administrator alone.
 */
export const policyProgram = (settings: Record<string, unknown>): string | undefined => ["policyHelper", "policyHelpers"].find((name) => settings[name] !== undefined);

/** What monad gives a Claude Code that decides by itself beside what every session has, and no command that it runs. */
function forClaudeAlone(address: string): Record<string, string> {
  return { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", ANTHROPIC_BASE_URL: address };
}

/** A value of `env` in the settings that count in every folder, the last file's: that one stands above the others. */
export function ownEnv(name: string, home: string, managed: string | undefined): string | undefined {
  const values = settingsFiles(home, managed).map((file) => inFile(file, ({ env }) => (env as Record<string, unknown> | null | undefined)?.[name]));
  return values.findLast((value) => typeof value === "string") as string | undefined;
}

/**
 * What the shell of a Claude Code that decides by itself runs before each command (its CLAUDE_ENV_FILE). A command gets everything
 * that Claude Code has, and with it what monad set for that alone (forClaudeAlone). A program of the person's would then talk to
 * Anthropic's address in place of the one in its own .env file, since a variable that is set stands above that. So it is taken out
 * here, after the files that the shell reads at its start: another value than monad's is the person's, and stays. So does what
 * their own settings of Claude Code set. The file that those name for this same purpose is read last, as in a session that asks.
 */
export function commandEnv(home: string, address: string = VENDOR_ORIGIN, managed: string | undefined = MANAGED[process.platform]): string {
  const lines = Object.entries(forClaudeAlone(address))
    .filter(([name]) => ownEnv(name, home, managed) === undefined)
    .map(([name, value]) => `if [ "\${${name}-}" = ${quoted(value)} ]; then unset ${name}; fi`);
  return envFile("for each answer in which Claude decides by itself (decision record 0018)", lines, home, managed);
}

/** A text as a shell reads it whole. */
export const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Such a file, which monad writes anew `when`, with the person's own at its end. */
export function envFile(when: string, lines: string[], home: string, managed: string | undefined): string {
  const file = ownEnv("CLAUDE_ENV_FILE", home, managed);
  return [
    `# monad writes this file anew ${when}.`,
    ...lines,
    ...(file ? [`export CLAUDE_ENV_FILE=${quoted(file)}`, 'if [ -r "$CLAUDE_ENV_FILE" ]; then . "$CLAUDE_ENV_FILE"; fi'] : ["unset CLAUDE_ENV_FILE"]),
    "",
  ].join("\n");
}

/**
 * The folders in which Claude Code keeps its memory in place of its own, by the person's settings: `autoMemoryDirectory`, and
 * CLAUDE_CODE_REMOTE_MEMORY_DIR. Measured: it writes there too with no word to its judge. Not where
 * CLAUDE_COWORK_MEMORY_PATH_OVERRIDE names the folder.
 */
export function memoryFolders(home: string, managed: string | undefined = MANAGED[process.platform]): string[] {
  const named = settingsFiles(home, managed).flatMap((file) =>
    inFile(file, ({ autoMemoryDirectory, env }) => [autoMemoryDirectory, (env as Record<string, unknown> | null | undefined)?.CLAUDE_CODE_REMOTE_MEMORY_DIR]),
  );
  return named.filter((folder) => typeof folder === "string" && folder !== "") as string[];
}

/** Of settings of Claude Code's: only the names in `env` and these values are looked at. */
function inSettings({ env = {} }: Record<string, unknown>): string | undefined {
  if (typeof env !== "object" || env === null) {
    return "env";
  }
  return Object.entries(env).find(([name, value]) =>
    name === "ANTHROPIC_BASE_URL" ? !isVendorAddress(value) : ELSEWHERE.test(name) && !["", "0", "false"].includes(String(value ?? "")),
  )?.[0];
}

/**
 * The folders with the profiles that Claude Code shares with Anthropic's other programs. On Windows their own library looks in APPDATA
 * (READ in the one that the adapter has). Which one Claude Code takes there was never measured, so both count.
 */
function profileFolders(env: Record<string, string | undefined>, home: string, platform: NodeJS.Platform): string[] {
  const shared = join(home, ".config", "anthropic");
  return platform === "win32" ? [join(envValue(env, "APPDATA", platform) ?? join(home, "AppData", "Roaming"), "Anthropic"), shared] : [shared];
}

/**
 * What may have Claude Code talk to another address than Anthropic's own, for the person at the computer: a file, and the setting
 * in it. Undefined where nothing does. No phone gets it. `env` is monadd's own, of which the vendor's process gets what says where its
 * home is (defaultChildEnv), and `managed` is the folder of an administrator's settings.
 *
 * Read are the settings that Claude Code itself reads, and the profile that it shares with Anthropic's other programs, whose
 * address counts where no setting names one. Not seen: a sign-in that leads to a gateway of a company, settings in the registry of
 * Windows, and a proxy that opens the connection. Claude Code itself says there that its judge is missing (VendorDecides.noJudgement).
 */
export function otherAddress(
  env: Record<string, string | undefined> = process.env,
  { platform = process.platform, managed = MANAGED[platform] }: { platform?: NodeJS.Platform; managed?: string } = {},
): string | undefined {
  const home = homeOf(env, platform);
  let looksAt = managed === undefined ? home : join(managed, "managed-settings.d");
  try {
    const administrators = administratorsFiles(home, managed);
    for (const file of settingsFiles(home, managed)) {
      const found = namesAddress(file, (settings) => inSettings(settings) ?? (administrators.includes(file) ? policyProgram(settings) : undefined));
      if (found) {
        return found;
      }
    }
    for (const profiles of profileFolders(env, home, platform)) {
      const active = join(profiles, "active_config");
      looksAt = active;
      const profile = (existsSync(active) && readFileSync(active, "utf8").trim()) || "default";
      const found = namesAddress(join(profiles, "configs", `${profile}.json`), ({ base_url }) => (isVendorAddress(base_url) ? undefined : "base_url"));
      if (found) {
        return found;
      }
    }
    return undefined;
  } catch {
    return `monad cannot read ${looksAt}.`;
  }
}

/** Where an administrator's settings of Claude Code are. That of Windows is READ in the pinned program, and nothing was measured there. */
export const MANAGED: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "/Library/Application Support/ClaudeCode",
  linux: "/etc/claude-code",
  win32: "C:\\Program Files\\ClaudeCode",
};

/**
 * Whether Claude Code can decide by itself as monadd runs it now, or why not (decision record 0018). `env` is monadd's own.
 *
 * - `not_available` on Windows. None of it was measured there, and there the end of the adapter, which is all that monad ends,
 *   is not known to be that of Claude Code.
 * - `version_too_old`, also of a program that MONAD_BACKEND_CMD put in the vendor's place, whose version nobody knows.
 * - `changed_address`: a server between Claude Code and Anthropic can leave out what the judge says, and then changes inside the
 *   folder run with no judgement and no question. The vendor's process has none of monadd's variables for it (defaultChildEnv), so
 *   what counts is in files (otherAddress). What they do not show does not count either: a vendor that decides is given
 *   Anthropic's address by monad (vendorSessionMeta), above every file but an administrator's.
 */
export function claudeCanDecide(
  env: Record<string, string | undefined> = process.env,
  { platform = process.platform, version = CLAUDE_CODE_VERSION, managed = MANAGED[platform] }: { platform?: NodeJS.Platform; version?: string; managed?: string } = {},
): true | PermissionsRefusal {
  if (platform === "win32" || managed === undefined) {
    return "not_available";
  }
  if (env[BACKEND_CMD_ENV]?.trim() || !isAtLeast(version, DECIDES_SINCE)) {
    return "version_too_old";
  }
  return otherAddress(env, { platform, managed }) === undefined ? true : "changed_address";
}

/** Claude Code behind claude-agent-acp: its row in the table of harnesses. */
export const CLAUDE_HARNESS: AcpHarness = {
  id: "claude-code",
  name: "Claude Code",
  // It asks about no read in its working directory.
  readsUnasked: true,
  // Every model that it offers does.
  seesPictures: true,
  version: CLAUDE_CODE_VERSION,
  commandEnv: BACKEND_CMD_ENV,
  command: (env, signal) => resolveBackendCommand(env, undefined, undefined, signal),
  /**
   * Decision record 0007: review runs in plan mode (the vendor's own read-only
   * discipline under monad's review policy); fix and interactive run in
   * default so monad's policy is the thing granting each edit and the
   * transcript shows every grant. Every session gets its mode set explicitly:
   * left alone, claude-agent-acp 0.119.2 starts a session in "auto", where the
   * vendor decides file writes and shell commands itself and no permission
   * request reaches monad.
   */
  modes: { interactive: "default", review: "plan", fix: "default" },
  decides: {
    mode: "auto",
    option: "mode",
    whenModelCannot: "acceptEdits",
    planMode: "plan",
    planChoice: "exit-plan-auto",
    noJudgement: "Auto mode can't check actions in this session",
  },
  options: { model: "model", effort: "effort", ultracode: "ultracode" },
  ownEffort: "default",
  // The adapter runs `claude auth status` for it, which reads the login and sends nothing.
  signInState: askAuthStatus,
};

/**
 * What becomes of a session whose conversation could not be restored, as a clause for the log, and the vendor's error where it gave one.
 * Right behind "what was said before" that error would read as what was said.
 */
const startsFresh = (hooks: BackendHooks, error?: unknown): string => {
  const [clause, leadsTo] = hooks.hearsRecord?.()
    ? ["starting a fresh session, and monad tells it what was said before", ". The error was: "]
    : ["previous context was NOT restored, starting a fresh session", ": "];
  return error === undefined ? clause : `${clause}${leadsTo}${errorMessage(error)}`;
};

/** What a session starts. A person sets it up once, and why it is not there names folders of theirs: that is for the computer, and no phone. */
async function programOf(nodeDir: string | undefined, signal: AbortSignal | undefined): Promise<CommandLine> {
  try {
    return await resolveBackendCommand(process.env, nodeDir, undefined, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new BackendSetupError(errorMessage(error), "Claude Code is not set up for monad. On the computer run: monad harness");
  }
}

/**
 * BackendFactory for SessionManager. Per session it spawns the vendor agent
 * and either creates a fresh vendor session (session/new) or, when the
 * record carries an agentSessionId from before a daemon restart, restores it
 * via vendor session/load. Both carry vendorSessionMeta(record).
 *
 * A failed or unsupported restore is never silent: an error event is
 * appended through hooks.onError saying context was not restored, or that
 * monad tells it where another AI had the session too, then a fresh vendor
 * session is started so the user can keep working. Either way
 * the vendor mode is set next, and a session whose mode cannot be set does
 * not start (the error reaches the caller, which logs it).
 */
export function createClaudeBackend(options: ClaudeBackendOptions = {}): BackendFactory {
  return async (record, hooks: BackendHooks, signal) => {
    const { argv: command, nodeFolder } = options.command ? { argv: options.command } : await programOf(options.nodeDir, signal);
    // Read off the record this start was handed, the same one the fresh and
    // restore paths below open with, so both carry identical options.
    const traits: VendorSessionTraits = {
      ...record,
      fromPhone: options.startedByPhone?.(record.id) ?? false,
      copiedFrom: options.copiedFrom?.(record.id),
      chat: options.isChat?.(record.id),
      ledOut: instructionsLedOut(record.cwd),
    };
    if (traits.ledOut !== undefined && vendorMayLoadProjectInstructions(traits)) {
      hooks.onError({
        message: `the model does not get this project's instructions (CLAUDE.md, .claude/CLAUDE.md, .claude/rules): ${traits.ledOut} is a link that leads out of the folder, or nowhere`,
        notice: true,
      });
    }
    const env = withNodeFolder(options.env ?? defaultChildEnv(options), nodeFolder);
    const changed = await options.change?.(record, hooks, env, signal);
    const { harness, hooks: heard } = changed ?? { harness: CLAUDE_HARNESS, hooks };
    const rules = refusingRules(traits, record.cwd, env);
    const { commandEnvFile } = options;
    const address = envValue(env, "ANTHROPIC_BASE_URL"); // Of a test. The process of a person has none (defaultChildEnv).
    const endsAtLimit = options.endsAtLimit?.(); // Once for this process: a list that changes is no reason to open the session again.
    const own = { stateDir: options.stateDir ?? monadStateDir(), cwd: record.cwd };
    const unread = monadsFolder(own);
    const metaOf = (traits: VendorSessionTraits) => {
      const claudeMdExcludes = notInstructions(own, homeOf(env));
      const { claudeCode, ...meta } = vendorSessionMeta(traits, rules, { address, commandEnvFile, endsAtLimit, unread, claudeMdExcludes });
      return { ...meta, claudeCode: changed ? { ...claudeCode, options: changed.options(claudeCode.options) } : claudeCode };
    };
    const sessionMeta = metaOf(traits);
    const decides = decidesItself(traits);
    if (decides && commandEnvFile !== undefined) {
      replaceOwnFile(commandEnvFile, commandEnv(homeOf(env), address));
    }
    const backend = await AcpClientBackend.start({
      harness,
      decides,
      hasUltracode: (mode) => changed === undefined && vendorHasUltracode({ ...traits, mode }),
      plans: hooks.lastVendorMode?.() === CLAUDE_HARNESS.decides?.planMode,
      command,
      program: "Claude Code",
      cwd: record.cwd,
      env: { ...env, ...(await vendorGitEnv(record.trust, record.cwd, env, record.pr === undefined, signal)), ...changed?.env },
      monadSessionId: record.id,
      hooks: heard,
      stderr: options.stderr,
      sessionMeta,
      // A session's trust, PR and origin never change, but its mode can. A
      // switch whose mode gets other options (to or from a review, or a plain
      // interactive session moved to fix, or back) cannot be applied with
      // set_mode, so the engine reopens the vendor session through this
      // factory instead. A link is looked for again each time: the vendor
      // reads the project's instructions once more when it compacts the
      // conversation, and by then a link can have taken their place.
      needsReopenFor: (mode) =>
        !isDeepStrictEqual(metaOf({ ...traits, mode, ledOut: instructionsLedOut(record.cwd) }), sessionMeta),
      // A shutdown meanwhile stops this vendor (AcpClientBackendOptions.signal).
      signal,
    });
    try {
      // monad-checks injection is gated on the vendor advertising HTTP MCP
      // support in its initialize response (decision record 0006 fact 7).
      let mcpServers: McpServer[] = [];
      const endpoint = options.checksMcp?.(record.id);
      if (endpoint) {
        const mcpCapabilities = backend.initializeResponse.agentCapabilities?.mcpCapabilities;
        if (mcpCapabilities?.http === true) {
          mcpServers = [checksMcpServerEntry({ ...endpoint, sessionId: record.id })];
        } else {
          console.log(
            `monadd: vendor did not advertise mcpCapabilities.http; monad-checks tools are not injected for session ${record.id}`,
          );
        }
      }
      let restored = false;
      if (record.agentSessionId) {
        if (backend.supportsLoadSession()) {
          try {
            // The mcpServers array (URL and mount token included) is part of the
            // vendor's session fingerprint (decision record 0006 fact 3).
            // Sharing checksMcpServerEntry with the fresh path hands the
            // restore the same entry the original session/new got while the
            // daemon's port and token are stable. If the daemon restarts on
            // a DIFFERENT port (or with a rotated daemon token, which changes
            // every derived mount token), the entry differs. Measured on
            // adapter 0.117.1 (Unit 1 probe S7): session/load in a new
            // adapter process restored the conversation with a different
            // array too, replaying the history before its response, and the
            // model recalled it. Not measured: whether the restored session
            // then reaches the new server's URL.
            await backend.loadSession(record.agentSessionId, mcpServers);
            restored = true;
          } catch (error) {
            // A shutdown closed the connection: nothing was lost, and the
            // next start restores the session.
            if (signal.aborted) {
              throw error;
            }
            hooks.onError({
              message: `vendor session/load failed; ${startsFresh(hooks, error)}`,
              agentSessionId: record.agentSessionId,
            });
          }
        } else {
          hooks.onError({
            message: `vendor agent does not support session/load; ${startsFresh(hooks)}`,
            agentSessionId: record.agentSessionId,
          });
        }
      }
      if (!restored) {
        await backend.newSession(mcpServers);
      }
      // Every session, created or restored, runs in the vendor mode monad
      // chose (decision 0007): plan for review, default for fix and
      // interactive. A new session would otherwise start in the vendor's
      // "auto" and a loaded one in whatever mode its transcript recorded.
      // This runs before the backend is handed back, so no prompt can reach
      // the vendor first, and a failure throws: the vendor process is
      // closed below and the session does not start. No session/new option
      // can set the mode instead, because claude-agent-acp 0.119.2
      // overrides options.permissionMode with its own resolution (the
      // NewSessionMeta docs, and createSession in dist/v1/acp-agent.js).
      if (!decides) {
        await backend.setSessionMode(record.mode);
      }
      // What it offers goes to the phone's list before the session's own choice is tried, so a refusal there
      // still teaches monadd the vendor's models.
      backend.noteOffer();
      // The model and effort the session keeps, set again at every start and wake (decision record 0014): the
      // vendor would otherwise take the one of its own settings on this machine without a word.
      await backend.applyOptions({ model: record.model, effort: record.effort });
      if (decides) {
        await backend.setSessionMode(record.mode); // After the model, whose word it is whether there is such a mode.
      }
      return changed?.wrap(backend) ?? backend;
    } catch (error) {
      await backend.close().catch(() => {});
      throw error;
    }
  };
}
