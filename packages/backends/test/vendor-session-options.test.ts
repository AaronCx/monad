import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectRulesError, type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import type { ErrorPayload, SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import {
  type ClaudeBackendOptions,
  createClaudeBackend,
  defaultChildEnv,
  notInstructions,
  refusingRules,
  vendorHasUltracode,
  vendorMayLoadProjectInstructions,
  vendorSessionMeta,
} from "../src/index.ts";

/**
 * What monad tells the vendor when it opens or restores a session (decision
 * record 0009). Every session/new and session/load carries
 * `_meta.claudeCode.options`: Remote Control and auto mode off and
 * bypassPermissions out of the session always, the user settings tier only,
 * strict MCP config for every session but a plain interactive one that the
 * computer started in the user's own directory, the project's instructions
 * where the folder is the user's own or a phone's copy of it, no plugin, no
 * hook, and the settings that make the vendor ask before it acts, in a review
 * with those that take the user's allow rules away (decision record 0007;
 * vendor-asks.test.ts shows what each is for).
 *
 * The fake agent records each session/new and session/load as one JSON line
 * in <cwd>/fake-agent-mcp.jsonl, `_meta` included.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

/** A folder's path in a rule: with a slash before the letter of a Windows drive. */
const asTheVendorWrites = (folder: string) => folder.replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");

/** monad's own folder in these tests, and the rules for it that every session has (own-folder.test.ts). A search can begin above it. */
const STATE = resolve("/made-up/monad");
const UNREAD = `Read(/${asTheVendorWrites(STATE)}/**)`;
const UNREAD_ASKS = [UNREAD, "Grep", "Glob"];
/** What no session loads as instructions, which is in that folder. */
const NOT_LOADED = notInstructions({ stateDir: STATE, cwd: tmpdir() }, tmpdir());

const SETTINGS = { remoteControlAtStartup: false, disableAutoMode: "disable", disableAllHooks: true, claudeMdExcludes: NOT_LOADED };

/** The tools that ask monad, but for Bash, which a review leaves to the vendor. */
const ASKS = [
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

/** What every session refuses. */
const DENIES = ["Skill(loop)", "Skill(proactive)"];

/** What an interactive and a fix session get on top: nothing acts before monad was asked. */
const ASKING = {
  permissions: { ask: ["Bash", ...ASKS, ...UNREAD_ASKS] },
  sandbox: { autoAllowBashIfSandboxed: false },
};
/** No plugin, which could bring a program that nothing asks about, and no file that a message names. */
const ENV = { CLAUDE_CODE_PLUGIN_DIRS: "", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" };
const ASKING_ENV = { ...ENV, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" };
/** What every session gets besides its settings. The folder has no rules of its own in these tests. */
const EVERY = {
  managedSettings: { strictKnownMarketplaces: [], permissions: { deny: DENIES, ask: [] as string[] } },
  settingSources: ["user"],
  allowDangerouslySkipPermissions: false,
};

/** What the adapter is to tell monad on of what Claude Code says: by it an answer lasts as long as its workflow (vendor-workflow.test.ts). */
const TOLD_ON = {
  emitRawSDKMessages: [
    { type: "system", subtype: "background_tasks_changed" },
    { type: "system", subtype: "session_state_changed" },
  ],
};

/** The options of an interactive session that the computer started in the user's own folder: with the user's own servers. */
const OWN_FOLDER_META = {
  claudeCode: {
    ...TOLD_ON,
    options: {
      settings: { ...SETTINGS, ...ASKING, env: { ...ASKING_ENV, CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } },
      ...EVERY,
      additionalDirectories: ["."],
    },
  },
};

/** The same without those servers: a fix session, or one that a phone started. */
const INSTRUCTED_META = { claudeCode: { ...TOLD_ON, options: { ...OWN_FOLDER_META.claudeCode.options, strictMcpConfig: true } } };

/** The options where the project's instructions do not count: with a PR, or in a folder that is not the user's own. */
const USER_TIER_ONLY_META = {
  claudeCode: {
    ...TOLD_ON,
    options: {
      settings: { ...SETTINGS, ...ASKING, env: ASKING_ENV },
      ...EVERY,
      strictMcpConfig: true,
    },
  },
};

const WORKTREE_MAKERS = ["Agent", "EnterWorktree", "Workflow"];

/** What a review asks about: everything, what it has no tool for too. */
const REVIEW_TOOLS = ["Read", "Grep", "Glob"];
const REVIEW_ASKS = ["Bash", ...ASKS, ...REVIEW_TOOLS];

/** The options of a trusted review, whose policy answers whatever asks: none of the user's allow rules counts there. */
const REVIEW_META = {
  claudeCode: {
    ...TOLD_ON,
    options: {
      settings: { ...SETTINGS, permissions: { deny: [UNREAD] }, autoMemoryEnabled: false, agent: "", env: ENV },
      ...EVERY,
      managedSettings: { strictKnownMarketplaces: [], allowManagedPermissionRulesOnly: true, permissions: { deny: [...DENIES, UNREAD], ask: REVIEW_ASKS } },
      strictMcpConfig: true,
      tools: REVIEW_TOOLS,
      disallowedTools: WORKTREE_MAKERS,
    },
  },
};

/**
 * What an untrusted session gets besides: none of the vendor's own git, which
 * runs with git settings of the vendor's own in place of monad's: not before a
 * turn (vendor-startup-git.test.ts), and not for a worktree of its own
 * (vendor-worktrees.test.ts).
 */
function untrusted(meta: typeof USER_TIER_ONLY_META | typeof INSTRUCTED_META | typeof REVIEW_META) {
  const { options } = meta.claudeCode;
  return {
    claudeCode: {
      ...TOLD_ON,
      options: {
        ...options,
        settings: { ...options.settings, includeGitInstructions: false },
        disallowedTools: WORKTREE_MAKERS,
      },
    },
  };
}
const UNTRUSTED_META = untrusted(USER_TIER_ONLY_META);
const COPY_META = untrusted(INSTRUCTED_META);

/**
 * With the tool Workflow, and a question before anything is read in a worktree that an agent of a workflow has: a chat and a copy, while a
 * person is asked.
 */
function withWorkflows({ claudeCode: { options } }: ReturnType<typeof untrusted>) {
  const settings = { ...options.settings, permissions: { ask: ["Bash", ...ASKS, "Read(//**/.claude/worktrees/**)", ...UNREAD_ASKS] } };
  return { claudeCode: { ...TOLD_ON, options: { ...options, settings, disallowedTools: ["Agent", "EnterWorktree"] } } };
}
/** And of a review none of the user's own instructions, which a stranger's pull request could have it write down. */
const UNTRUSTED_REVIEW_META = (() => {
  const { options } = untrusted(REVIEW_META).claudeCode;
  const settings = { ...options.settings, outputStyle: "monad: none of the user's", language: "", env: { ...ENV, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } };
  return { claudeCode: { ...TOLD_ON, options: { ...options, settings } } };
})();

interface RecordedOpen {
  method: string;
  _meta: unknown;
}

/** The modeId of every session/set_mode the vendor received, in order. */
function recordedModes(cwd: string): string[] {
  const file = join(cwd, "fake-agent-modes.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; modeId?: string })
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.modeId as string);
}

function recordedOpens(cwd: string): RecordedOpen[] {
  const file = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedOpen);
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Removed once, with no retry: by now every vendor here has been stopped
  // and its exit awaited. One that outlived manager.shutdown() would still
  // run in its directory, and on Windows this then fails.
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The user's home folder of a test, with no settings of the vendor in it unless the test puts them there. */
let home: string;

beforeEach(() => {
  home = tempDir("monad-vendor-options-home-");
});

const managerOver = (store: SessionStore, ...flags: string[]): SessionManager => managerWith(store, {}, ...flags);

function managerWith(store: SessionStore, more: Partial<ClaudeBackendOptions>, ...flags: string[]): SessionManager {
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({
      command: [process.execPath, FIXTURE, ...flags],
      env: { ...defaultChildEnv({}), HOME: home, USERPROFILE: home },
      startedByPhone: (id) => store.writing.startedByPhone(id),
      copiedFrom: (id) => store.writing.copiedFrom(id),
      isChat: (id) => store.writing.origin(id)?.kind === "chat",
      stateDir: STATE,
      ...more,
    }),
  });
  cleanups.push(() => manager.shutdown());
  return manager;
}

type OriginKind = NonNullable<ReturnType<SessionStore["writing"]["origin"]>>["kind"];

/** Notes a session as monadd does when a phone starts one: in which folder, and of which one its own is a copy, if it is one. */
function noteStart(store: SessionStore, sessionId: string, cwd: string, origin?: { kind: Exclude<OriginKind, "copy"> } | { kind: "copy"; of: string }): void {
  store.writing.recordStart({ deviceId: "phone", promptId: "first", bodySha256: "", sessionId });
  if (origin) {
    const projectId = origin.kind === "copy" ? store.writing.addProject(origin.of, "app").id : undefined;
    store.writing.setOrigin({ sessionId, kind: origin.kind, path: cwd, projectId });
  }
}

function memoryStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  return store;
}

/** Restarts the backend through the restore path: a fresh manager, one prompt. */
async function restore(store: SessionStore, id: string, ...flags: string[]): Promise<void> {
  const manager = managerOver(store, ...flags);
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "after restart" }] });
}

describe("what counts of the user's and the project's configuration (decision records 0007 and 0009)", () => {
  // Every combination, spelled out rather than recomputed, so the table is
  // the rule. Three things, each with a condition of its own: the project's
  // instructions, the deny and ask rules, and the user's own MCP servers.
  // monadd makes a copy of a folder for a phone's session only. One of a
  // phone's that is not trusted and no copy is not in a folder of the user's.
  type Row = [mode: SessionMode, trust: TrustLevel, pr: SessionPr | undefined, computer: string, phone: string, copy: string];
  const table: Row[] = [
    ["interactive", "trusted", undefined, "instructions, project's rules, servers", "instructions, project's rules", "instructions, project's rules"],
    ["interactive", "trusted", PR, "", "", ""],
    ["interactive", "untrusted", undefined, "", "project's rules", "instructions, project's rules"],
    ["interactive", "untrusted", PR, "", "", ""],
    ["review", "trusted", undefined, "user's rules", "user's rules", "user's rules"],
    ["review", "trusted", PR, "user's rules", "user's rules", "user's rules"],
    ["review", "untrusted", undefined, "user's rules", "user's rules", "user's rules"],
    ["review", "untrusted", PR, "user's rules", "user's rules", "user's rules"],
    ["fix", "trusted", undefined, "instructions, project's rules", "instructions, project's rules", "instructions, project's rules"],
    ["fix", "trusted", PR, "", "", ""],
    ["fix", "untrusted", undefined, "", "project's rules", "instructions, project's rules"],
    ["fix", "untrusted", PR, "", "", ""],
  ];
  for (const [mode, trust, pr, ...counts] of table) {
    for (const [index, where] of ["the computer", "a phone", "a phone, in a copy"].entries()) {
      const what = counts[index] as string;
      test(`${mode}, ${trust}, ${pr ? "with a PR" : "no PR"}, from ${where}: ${what || "nothing"}`, () => {
        const [cwd, original] = [tempDir("monad-vendor-options-"), tempDir("monad-vendor-options-")];
        for (const [dir, file, rule] of [
          [home, "settings.json", "Read(user)"],
          [cwd, "settings.json", "Read(project)"],
          [original, "settings.json", "Read(not committed)"],
          [original, "settings.local.json", "Read(mine)"],
        ] as const) {
          mkdirSync(join(dir, ".claude"), { recursive: true });
          writeFileSync(join(dir, ".claude", file), JSON.stringify({ permissions: { deny: [rule] } }));
        }
        const copiedFrom = index === 2 ? original : undefined;
        const session = { mode, trust, pr, fromPhone: index > 0, copiedFrom };
        const instructions = what.includes("instructions");
        expect(vendorMayLoadProjectInstructions(session)).toBe(instructions);
        // Those of the registered folder once more for the folder itself, by its whole path.
        const folders = ["not committed", "mine"].flatMap((name) => [`Read(${name})`, `Read(/${asTheVendorWrites(original)}/**/${name})`]);
        const rules = what.includes("project's rules") ? ["Read(project)", ...(copiedFrom ? folders : [])] : [];
        expect(refusingRules(session, cwd, { HOME: home, USERPROFILE: home }).deny).toEqual(what === "user's rules" ? ["Read(user)"] : rules);
        const own = what.includes("servers") ? OWN_FOLDER_META : instructions ? INSTRUCTED_META : USER_TIER_ONLY_META;
        const [meta, strangers] = mode === "review" ? [REVIEW_META, UNTRUSTED_REVIEW_META] : [own, untrusted(own as typeof INSTRUCTED_META)];
        const hasWorkflows = mode === "interactive" && pr === undefined && copiedFrom !== undefined;
        expect(vendorHasUltracode(session)).toBe(mode === "interactive" && pr === undefined && (trust === "trusted" || copiedFrom !== undefined));
        expect(vendorSessionMeta(session, undefined, { unread: { deny: [UNREAD], ask: UNREAD_ASKS }, claudeMdExcludes: NOT_LOADED })).toEqual(trust === "trusted" ? meta : hasWorkflows ? withWorkflows(COPY_META) : strangers);
      });
    }
  }

  test("a path that says where it is meant from counts once for a copy, and so does a rule of no file", () => {
    const [cwd, copiedFrom] = [tempDir("monad-vendor-options-"), tempDir("monad-vendor-options-")];
    mkdirSync(join(copiedFrom, ".claude"));
    const permissions = { deny: ["Read(//srv/**)", "Read(~/.ssh/**)", "Read", "Bash(rm /x)", "WebFetch(domain:a.example)"], ask: ["Edit(//srv/a)"] };
    writeFileSync(join(copiedFrom, ".claude", "settings.json"), JSON.stringify({ permissions }));
    expect(refusingRules({ mode: "fix", trust: "untrusted", fromPhone: true, copiedFrom }, cwd, {})).toEqual(permissions);
  });
});

describe("session options on create and on restore", () => {
  const cases: Array<{
    label: string;
    mode: SessionMode;
    trust: TrustLevel;
    pr?: SessionPr;
    /** The kind of the folder that monadd noted, or that it noted none. */
    fromPhone?: OriginKind | "no folder";
    meta: unknown;
  }> = [
    { label: "interactive", mode: "interactive", trust: "trusted", meta: OWN_FOLDER_META },
    { label: "interactive, from a phone", mode: "interactive", trust: "trusted", fromPhone: "no folder", meta: INSTRUCTED_META },
    { label: "interactive, from a phone in a copy", mode: "interactive", trust: "untrusted", fromPhone: "copy", meta: withWorkflows(COPY_META) },
    { label: "interactive, from a phone in a chat", mode: "interactive", trust: "untrusted", fromPhone: "chat", meta: withWorkflows(UNTRUSTED_META) },
    { label: "interactive, from a phone in a picked repository", mode: "interactive", trust: "untrusted", fromPhone: "repository", meta: UNTRUSTED_META },
    { label: "interactive, from a phone in a picked folder", mode: "interactive", trust: "untrusted", fromPhone: "folder", meta: UNTRUSTED_META },
    { label: "fix, from a phone in a chat", mode: "fix", trust: "untrusted", fromPhone: "chat", meta: UNTRUSTED_META },
    { label: "fix, from a phone in a copy", mode: "fix", trust: "untrusted", fromPhone: "copy", meta: COPY_META },
    { label: "interactive, from a phone in no folder of the user's", mode: "interactive", trust: "untrusted", fromPhone: "no folder", meta: UNTRUSTED_META },
    { label: "review, trusted", mode: "review", trust: "trusted", pr: PR, meta: REVIEW_META },
    {
      label: "review, untrusted",
      mode: "review",
      trust: "untrusted",
      pr: PR,
      meta: UNTRUSTED_REVIEW_META,
    },
    { label: "fix", mode: "fix", trust: "trusted", meta: INSTRUCTED_META },
    { label: "fix of a PR", mode: "fix", trust: "untrusted", pr: PR, meta: UNTRUSTED_META },
  ];

  for (const { label, mode, trust, pr, fromPhone, meta } of cases) {
    test(`${label}: session/new and session/load carry the same options`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const first = managerOver(store);
      const record = first.createRecord({ cwd, mode, trust, pr });
      if (fromPhone) {
        noteStart(store, record.id, cwd, fromPhone === "copy" ? { kind: fromPhone, of: tempDir("monad-vendor-options-") } : fromPhone === "no folder" ? undefined : { kind: fromPhone });
      }
      await first.activate(record.id);
      await first.shutdown();
      // A folder that is taken off the list since leaves its copies what they were.
      const project = store.writing.projects()[0];
      if (project) {
        store.writing.removeProject(project.id);
      }
      await restore(store, record.id);

      const opens = recordedOpens(cwd);
      expect(opens.map((open) => open.method)).toEqual(["session/new", "session/load"]);
      expect(opens[0]?._meta).toEqual(meta);
      expect(opens[1]?._meta).toEqual(meta);
    });
  }
});

test("where another AI goes on at a limit, Claude Code is not to wait for its plan by itself", async () => {
  const cwd = tempDir("monad-vendor-options-");
  const store = memoryStore();
  let goesOn = true;
  const manager = managerWith(store, { endsAtLimit: () => goesOn });
  const { id } = await manager.create({ cwd, trust: "untrusted" });
  const { options } = UNTRUSTED_META.claudeCode;
  const waitsNot = { claudeCode: { ...UNTRUSTED_META.claudeCode, options: { ...options, settings: { ...options.settings, autoContinueAtUsageLimit: false } } } };
  expect(recordedOpens(cwd).map(({ _meta }) => _meta)).toEqual([waitsNot]);
  // Somebody empties the list. A process that runs keeps what it has, and a change of the mode opens no other conversation for it.
  goesOn = false;
  await manager.setMode(id, "fix");
  expect(recordedOpens(cwd)).toHaveLength(1);
  await manager.shutdown();
  await restore(store, id);
  expect(recordedOpens(cwd).map(({ _meta }) => _meta)).toEqual([waitsNot, UNTRUSTED_META]);
});

// Links as a repository brings them. What the vendor does with each is in vendor-asks.test.ts.
describe.skipIf(process.platform === "win32")("instructions that a link leads out of the folder", () => {
  /** What a session is opened with, and what its log says is wrong, in a folder with this link in it. */
  const open = async (at: string, to: string, mode: SessionMode = "interactive") => {
    const cwd = join(realpathSync(tempDir("monad-vendor-options-")), "repo");
    mkdirSync(join(cwd, "..", "elsewhere"));
    mkdirSync(join(cwd, "docs"), { recursive: true });
    for (const file of ["docs/CLAUDE.md", "../elsewhere/CLAUDE.md"]) {
      writeFileSync(join(cwd, file), "x");
    }
    if (at.startsWith(".claude/")) {
      mkdirSync(join(cwd, ".claude"));
    }
    symlinkSync(to.replace("<cwd>", cwd), join(cwd, at));
    const store = memoryStore();
    const { id } = await managerOver(store).create({ cwd, mode, trust: "trusted" });
    const errors = store.replayKinds(id, ["error"]).map(({ payload }) => ({ ...(payload as ErrorPayload), message: (payload as ErrorPayload).message.replace(cwd, "<cwd>") }));
    return { meta: recordedOpens(cwd)[0]?._meta, errors };
  };

  test("are left out, and the log says which, but the user's own servers stay", async () => {
    const { additionalDirectories: _left, ...options } = OWN_FOLDER_META.claudeCode.options;
    const meta = { claudeCode: { ...TOLD_ON, options: { ...options, settings: { ...options.settings, env: ASKING_ENV } } } };
    const links = [
      ["CLAUDE.md", "../elsewhere/CLAUDE.md"],
      ["CLAUDE.md", "<cwd>/../elsewhere/CLAUDE.md"],
      ["CLAUDE.md", "nowhere"],
      [".claude/CLAUDE.md", "../../elsewhere/CLAUDE.md"],
      [".claude", "../elsewhere"],
    ] as const;
    // Nothing failed: monad decided so.
    const told = (at: string): ErrorPayload => ({
      message: `the model does not get this project's instructions (CLAUDE.md, .claude/CLAUDE.md, .claude/rules): <cwd>/${at} is a link that leads out of the folder, or nowhere`,
      notice: true,
    });
    // One that leads nowhere could lead into monad's own folder one day, so the file itself is named too as one not to load.
    const nowhere = <T extends { claudeCode: { options: { settings: object } } }>({ claudeCode }: T) => {
      const settings = { ...claudeCode.options.settings, claudeMdExcludes: [...NOT_LOADED, expect.any(String)] };
      return { claudeCode: { ...claudeCode, options: { ...claudeCode.options, settings } } };
    };
    for (const [at, to] of links) {
      expect({ at, to, ...(await open(at, to)) }).toEqual({ at, to, meta: to === "nowhere" ? nowhere(meta) : meta, errors: [told(at)] });
    }
    expect(await open("CLAUDE.md", "nowhere", "fix")).toEqual({ meta: nowhere(USER_TIER_ONLY_META), errors: [told("CLAUDE.md")] });
  });

  test("are given to the model where the link stays in the folder, and a session without them says nothing", async () => {
    for (const [at, to] of [["CLAUDE.md", "docs/CLAUDE.md"], [".claude", "docs"], [".claude/CLAUDE.md", "<cwd>/docs/CLAUDE.md"]] as const) {
      expect({ at, ...(await open(at, to)) }).toEqual({ at, meta: OWN_FOLDER_META, errors: [] });
    }
    expect(await open("CLAUDE.md", "../elsewhere/CLAUDE.md", "review")).toEqual({ meta: REVIEW_META, errors: [] });
  });
});

describe("the user's own rules in a review", () => {
  const settings = (content: string) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), content);
  };
  const open = async (mode: SessionMode) => {
    const cwd = tempDir("monad-vendor-options-");
    await managerOver(memoryStore()).create({ cwd, mode, trust: "trusted" });
    const { claudeCode } = recordedOpens(cwd)[0]?._meta as typeof REVIEW_META;
    return claudeCode.options.managedSettings;
  };

  test("those that deny or ask go with it, and those that allow do not", async () => {
    const deny = ["Bash(rm:*)", "Bash(/usr/bin/env:*)", "Read(~/a)", "Read(//b)", "Read(/c)", "Edit(!/d)", 5];
    settings(`\uFEFF${JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"], deny, ask: ["Bash(git push:*)"] } })}`);
    expect(await open("review")).toEqual({
      strictKnownMarketplaces: [],
      allowManagedPermissionRulesOnly: true,
      permissions: {
        // A path with one slash is meant from the folder of the user's settings.
        deny: ["Bash(rm:*)", "Bash(/usr/bin/env:*)", "Read(~/a)", "Read(//b)", "Read(~/.claude/c)", "Edit(!~/.claude/d)", ...DENIES, UNREAD],
        ask: ["Bash(git push:*)", ...REVIEW_ASKS],
      },
    });
  });

  test("no review starts when they cannot be read, and the reason says nothing of the file but its name", async () => {
    for (const content of ['{ "env": { "KEY": "secret" }, // a note\n }', '{ "permissions": { "deny": "Bash" } }']) {
      settings(content);
      const refused = `monad cannot read the permission rules in ${join(home, ".claude", "settings.json")}, and starts no review without the ones that deny. Fix the file and try again.`;
      await expect(open("review")).rejects.toThrow(refused);
      await expect(open("review")).rejects.not.toBeInstanceOf(ProjectRulesError);
      // The vendor reads them itself there.
      expect(await open("fix")).toEqual(EVERY.managedSettings as never);
    }
  });
});

describe("the project's own rules", () => {
  const put = (cwd: string, file: string, content: string) => {
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(join(cwd, ".claude", file), content);
  };
  const open = async (cwd: string, session: { mode: SessionMode; trust: TrustLevel; pr?: SessionPr; fromPhone?: boolean }, copyOf?: string) => {
    const store = memoryStore();
    const manager = managerOver(store);
    const { fromPhone, ...fields } = session;
    const { id } = manager.createRecord({ cwd, ...fields });
    if (fromPhone) {
      noteStart(store, id, cwd, copyOf === undefined ? undefined : { kind: "copy", of: copyOf });
    }
    await manager.activate(id);
    const { claudeCode } = recordedOpens(cwd)[0]?._meta as typeof REVIEW_META;
    return claudeCode.options.managedSettings.permissions;
  };

  test("those that deny or ask go with a session in the user's own folder and with every one of a phone's, and with no other", async () => {
    const all = { deny: ["Read(/a)", "Read(b)", ...DENIES], ask: ["Bash(c)"] };
    const asSent: Array<[Parameters<typeof open>[1], unknown]> = [
      [{ mode: "interactive", trust: "trusted" }, all],
      [{ mode: "fix", trust: "trusted" }, all],
      [{ mode: "interactive", trust: "trusted", fromPhone: true }, all],
      [{ mode: "interactive", trust: "untrusted", fromPhone: true }, all],
      [{ mode: "fix", trust: "untrusted", fromPhone: true }, all],
      // A pull request could keep a file from its reviewer.
      [{ mode: "review", trust: "trusted" }, { deny: [...DENIES, UNREAD], ask: REVIEW_ASKS }],
      [{ mode: "fix", trust: "trusted", pr: PR }, { deny: DENIES, ask: [] }],
      [{ mode: "interactive", trust: "untrusted" }, { deny: DENIES, ask: [] }],
    ];
    for (const [session, permissions] of asSent) {
      const cwd = tempDir("monad-vendor-options-");
      put(cwd, "settings.json", JSON.stringify({ permissions: { allow: ["Read(//**)"], deny: ["Read(/a)"], additionalDirectories: ["/"] } }));
      put(cwd, "settings.local.json", JSON.stringify({ permissions: { deny: ["Read(b)"], ask: ["Bash(c)"] } }));
      expect({ session, permissions: await open(cwd, session) }).toEqual({ session, permissions } as never);
    }
  });

  test("those of the registered folder count in a copy too, where git may not have carried them", async () => {
    const [cwd, original] = [tempDir("monad-vendor-options-"), tempDir("monad-vendor-options-")];
    put(cwd, "settings.json", JSON.stringify({ permissions: { deny: ["Read(/a)"] } }));
    put(original, "settings.json", JSON.stringify({ permissions: { deny: ["Read(not committed)"] } }));
    put(original, "settings.local.json", JSON.stringify({ permissions: { deny: ["Read(b)"], ask: ["Bash(c)", "Read(d)"] } }));
    const copy = { mode: "interactive", trust: "untrusted", fromPhone: true } as const;
    const [first, second, third] = ["not committed", "b", "d"].map((name) => [`Read(${name})`, `Read(/${asTheVendorWrites(original)}/**/${name})`]) as [string[], string[], string[]];
    expect(await open(cwd, copy, original)).toEqual({ deny: ["Read(/a)", ...first, ...second, ...DENIES], ask: ["Bash(c)", ...third] });
  });

  test("no session starts when they cannot be read", async () => {
    const unreadable = '{ "env": { "KEY": "secret" }, // a note\n }';
    const refused = (dir: string, file: string) =>
      new ProjectRulesError(`monad cannot read the permission rules in ${join(dir, ".claude", file)}, and starts no session without the ones that deny. Fix the file and try again.`);
    for (const file of ["settings.json", "settings.local.json"]) {
      const cwd = tempDir("monad-vendor-options-");
      put(cwd, file, unreadable);
      await expect(open(cwd, { mode: "interactive", trust: "trusted" })).rejects.toThrow(refused(cwd, file));
      await expect(open(cwd, { mode: "interactive", trust: "untrusted", fromPhone: true })).rejects.toBeInstanceOf(ProjectRulesError);
    }
    for (const file of ["settings.json", "settings.local.json"]) {
      const [cwd, original] = [tempDir("monad-vendor-options-"), tempDir("monad-vendor-options-")];
      put(original, file, unreadable);
      await expect(open(cwd, { mode: "fix", trust: "untrusted", fromPhone: true }, original)).rejects.toThrow(refused(original, file));
    }
  });

  // Reading it would not end.
  test.skipIf(process.platform === "win32")("nor when one is no file", async () => {
    const cwd = tempDir("monad-vendor-options-");
    mkdirSync(join(cwd, ".claude"));
    symlinkSync("/dev/zero", join(cwd, ".claude", "settings.json"));
    await expect(open(cwd, { mode: "interactive", trust: "trusted" })).rejects.toThrow("cannot read the permission rules");
  });
});

describe("a restored session never comes back with the vendor's default sources", () => {
  test("an untrusted review restored through session/load keeps the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id);

    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(UNTRUSTED_REVIEW_META);
  });

  test("the fresh session started when session/load fails carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--fail-load");

    // The failed load is recorded by nothing (the fake throws first); what
    // reaches the vendor afterwards is a second session/new.
    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(UNTRUSTED_REVIEW_META);
  });

  test("the fresh session started when the vendor cannot load carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "fix", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--no-load");

    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(UNTRUSTED_META);
  });

  test("a record written before the trust field is restored with the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const dbPath = join(tempDir("monad-vendor-options-db-"), "monad.db");
    const store = new SessionStore({ dbPath });
    cleanups.push(() => store.close());
    const first = managerOver(store);
    // A plain interactive session, which opened with the project's instructions.
    const record = await first.create({ cwd });
    await first.shutdown();
    expect(recordedOpens(cwd)[0]?._meta).toEqual(OWN_FOLDER_META);

    // An M2 row: the trust column exists after the migration but is NULL,
    // which reads back as untrusted (decision record 0009, default deny).
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL WHERE id = $id").run({ id: record.id });
    db.close();
    expect(store.get(record.id)?.trust).toBe("untrusted");

    await restore(store, record.id);
    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(UNTRUSTED_META);
  });
});

describe("a session opened inside a review worktree (decision record 0009)", () => {
  /** A manager whose worktrees root is under a scratch MONAD_HOME. */
  function managerWithHome(store: SessionStore, stateDir?: string): { manager: SessionManager; home: string } {
    const home = tempDir("monad-vendor-options-home-");
    const manager = new SessionManager({
      store,
      createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE], stateDir: stateDir ?? home }),
      env: { MONAD_HOME: home },
    });
    cleanups.push(() => manager.shutdown());
    return { manager, home };
  }

  test("in the cwd of a stored PR review, session/new carries the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const { manager } = managerWithHome(memoryStore(), STATE);
    // The record runReviewPlaybook makes for an untrusted PR, then the call
    // apps/daemon/src/acp-agent.ts session/new makes for any ACP client.
    manager.createRecord({ cwd, mode: "review", trust: "untrusted", pr: PR });
    const run = await manager.create({ cwd });

    expect(run.trust).toBe("untrusted");
    expect(run.pr).toBeUndefined();
    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new"]);
    expect(opens[0]?._meta).toEqual(UNTRUSTED_META);
  });

  test("under the worktrees root, session/new carries the user tier only, and its rule for monad's own folder leaves the worktree free", async () => {
    const { manager, home } = managerWithHome(memoryStore());
    const worktree = join(home, "worktrees", "0123456789ab", "a-session-id");
    mkdirSync(worktree, { recursive: true });
    const run = await manager.create({ cwd: worktree });

    expect(run.trust).toBe("untrusted");
    const { options, ...more } = UNTRUSTED_META.claudeCode;
    const ask = ASKING.permissions.ask.map((rule) => (rule === UNREAD ? `Read(/${asTheVendorWrites(realpathSync.native(home))}/[a-vx-z.]*)` : rule));
    const claudeMdExcludes = notInstructions({ stateDir: home, cwd: worktree }, tmpdir());
    expect(recordedOpens(worktree)[0]?._meta).toEqual({ claudeCode: { ...more, options: { ...options, settings: { ...options.settings, permissions: { ask }, claudeMdExcludes } } } });
  });
});

describe("a mode switch that changes the options reopens the vendor session", () => {
  const reopening: Array<{
    from: SessionMode;
    to: SessionMode;
    /** A pull request that is not trusted, and not the user's own folder. */
    pr?: SessionPr;
    before: unknown;
    after: unknown;
    modes: string[];
  }> = [
    {
      from: "interactive",
      to: "fix",
      before: OWN_FOLDER_META,
      after: INSTRUCTED_META,
      modes: ["default", "default"],
    },
    {
      from: "interactive",
      to: "review",
      before: OWN_FOLDER_META,
      after: REVIEW_META,
      modes: ["default", "plan"],
    },
    {
      from: "review",
      to: "interactive",
      before: REVIEW_META,
      after: OWN_FOLDER_META,
      modes: ["plan", "default"],
    },
    {
      from: "fix",
      to: "interactive",
      before: INSTRUCTED_META,
      after: OWN_FOLDER_META,
      modes: ["default", "default"],
    },
    // A review does not ask about what the vendor takes for harmless, a fix does.
    {
      from: "review",
      to: "fix",
      pr: PR,
      before: UNTRUSTED_REVIEW_META,
      after: UNTRUSTED_META,
      modes: ["plan", "default"],
    },
    {
      from: "fix",
      to: "review",
      pr: PR,
      before: UNTRUSTED_META,
      after: UNTRUSTED_REVIEW_META,
      modes: ["default", "plan"],
    },
  ];

  for (const { from, to, pr, before, after, modes } of reopening) {
    const what = pr ? "an untrusted session with a PR" : "a trusted session with no PR";
    test(`${what}, ${from} to ${to}: session/load with the new options`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const manager = managerOver(store);
      const record = await manager.create({ cwd, mode: from, trust: pr ? "untrusted" : "trusted", pr });
      const vendorId = manager.get(record.id)?.agentSessionId;

      await manager.setMode(record.id, to);
      const opens = recordedOpens(cwd);
      expect(opens.map((open) => open.method)).toEqual(["session/new", "session/load"]);
      expect(opens[0]?._meta).toEqual(before);
      expect(opens[1]?._meta).toEqual(after);
      expect(recordedModes(cwd)).toEqual(modes);
      // The same vendor session, reopened, and live for the next prompt.
      expect(manager.get(record.id)?.agentSessionId).toBe(vendorId as string);
      expect(manager.activeBackends()).toHaveLength(1);
      const response = await manager.prompt(record.id, {
        sessionId: record.id,
        prompt: [{ type: "text", text: "after the switch" }],
      });
      expect(response.stopReason).toBe("end_turn");
      expect(recordedOpens(cwd)).toHaveLength(2);
    });
  }

  for (const [kind, asked, fixing] of [
    ["chat", withWorkflows(UNTRUSTED_META), UNTRUSTED_META],
    ["copy", withWorkflows(COPY_META), COPY_META],
  ] as const) {
    test(`a ${kind} of a phone's to fix mode, where it has no workflows, and back`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const manager = managerOver(store);
      const { id } = manager.createRecord({ cwd, mode: "interactive", trust: "untrusted" });
      noteStart(store, id, cwd, kind === "copy" ? { kind, of: tempDir("monad-vendor-options-") } : { kind });
      await manager.activate(id);
      await manager.setMode(id, "fix");
      await manager.setMode(id, "interactive");
      expect(recordedOpens(cwd).map(({ method, _meta }) => [method, _meta])).toEqual([["session/new", asked], ["session/load", fixing], ["session/load", asked]]);
    });
  }

  test("a switch that keeps the options is applied in place", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const manager = managerOver(store);
    const record = await manager.create({ cwd, mode: "fix", trust: "untrusted", pr: PR });
    await manager.setMode(record.id, "interactive");
    expect(recordedOpens(cwd).map((open) => open.method)).toEqual(["session/new"]);
    expect(recordedModes(cwd)).toEqual(["default", "default"]);
  });

  // Of the user's own folder in fix mode, and of the user's home in a review.
  test.each(["fix", "review"] as const)("a switch to %s that fails leaves the session in the mode it had, so the next change of a file still asks", async (to) => {
    const cwd = tempDir("monad-vendor-options-");
    const manager = managerOver(memoryStore());
    const { id } = await manager.create({ cwd, mode: "interactive", trust: "trusted" });
    const settings = join(to === "fix" ? cwd : home, ".claude", "settings.json");
    mkdirSync(join(settings, ".."));
    writeFileSync(settings, "{ // a note\n }");
    await expect(manager.setMode(id, to)).rejects.toThrow("monad cannot read the permission rules in");
    rmSync(settings);
    const asked: unknown[] = [];
    const person: SessionClient = {
      onEvent() {},
      requestPermission: async ({ toolCall }) => {
        asked.push(toolCall.name);
        return { outcome: { outcome: "cancelled" } };
      },
    };
    manager.attach(id, person);
    const write = { toolCall: { name: "Write", kind: "edit", title: "Write a.txt", locations: [{ path: join(cwd, "a.txt") }] } };
    await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: `fake-agent:ask ${JSON.stringify([write])}` }] }, person);
    expect([manager.get(id)?.mode, asked]).toEqual(["interactive", ["Write"]]);
  });

  test("a reopening switch is refused while a turn is running", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const manager = managerOver(store);
    const record = await manager.create({ cwd });
    // A client that vanishes when asked, so the policy holds the request and
    // the turn stays open on it.
    const silent: SessionClient = {
      onEvent() {},
      requestPermission: () => Promise.reject(new Error("client gone")),
    };
    manager.attach(record.id, silent);
    const turn = manager.prompt(
      record.id,
      { sessionId: record.id, prompt: [{ type: "text", text: "perm please" }] },
      silent,
    );
    for (let i = 0; i < 200 && manager.get(record.id)?.status !== "waiting_for_permission"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(manager.get(record.id)?.status).toBe("waiting_for_permission");

    await expect(manager.setMode(record.id, "fix")).rejects.toThrow("while a turn is running");
    expect(manager.get(record.id)?.mode).toBe("interactive");
    expect(recordedOpens(cwd)).toHaveLength(1);

    await manager.cancel(record.id);
    expect((await turn).stopReason).toBe("end_turn");
  });
});
