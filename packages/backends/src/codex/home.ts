import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { monadStateDir, replaceOwnFile } from "@aaroncx/engine";
import { envValue } from "../claude.ts";

type Env = Record<string, string | undefined>;

/**
 * The home folder of monad's own Codex: its sign-in, its settings and its conversations, apart from the Codex that the
 * user has. monad never opens `auth.json` in it.
 */
export function codexHome(env: Env = process.env): string {
  return join(monadStateDir(env), "codex");
}

/** The features of Codex that stay on. All others are off, and the gate starts nothing where one is not (gate.ts). */
export const CODEX_FEATURES: readonly string[] = [
  "shell_tool",
  "unified_exec",
  "write_stdin_approval",
  "code_mode_host",
  "code_mode_host_output_truncation",
  "code_mode_interrupt",
  "instant_interrupt",
  "content_item_kinds",
  "untrusted_as_tool_output",
  "enable_request_compression",
  // Codex 0.179.0 keeps these on whatever its settings say. What they once were for is always there, is for its own
  // terminal program, or is gone.
  "daemon_updates",
  "item_ids",
  "realtime_conversation",
  "resize_all_images",
  "terminal_resize_reflow",
  "tool_search_always_defer_mcp_tools",
  "tui_app_server",
  "worktrees",
];

/** What Codex 0.179.0 puts into its home by itself, beside monad's two files, the sign-in and its locks. */
const CODEX_MAKES = [
  /^(auth\.json|config\.toml|models\.json)$/,
  // The same two files a moment before they are in place, from another session's start.
  /^(config\.toml|models\.json)\.\d+\.tmp$/,
  // A file of Codex's own before it has its name, for a moment, or for good where Codex was ended just then. Codex looks for none by such a name.
  /^\.tmp[A-Za-z0-9]{6}$/,
  /\.lock$/,
  // What was said, and what Codex notes of it. It opens each by its own name and takes no settings from them.
  /^\w+\.sqlite(-shm|-wal|-journal)?$/,
  /^(\.sandbox_migration|installation_id|version\.json|models_cache\.json|history\.jsonl|session_index\.jsonl)$/,
  /^(\.tmp|tmp|cache|log|db-backups|sessions|archived_sessions|shell_snapshots|skills|thread-writer-locks)$/,
  // What the organization of an account has set, or that it has set nothing. It counts as settings, and those the gate
  // sees in Codex's answers.
  /^cloud-config-bundle-cache\.json$/,
  // The sandbox on Windows.
  /^(\.sandbox|\.sandbox-bin|\.sandbox-secrets|cap_sid)$/,
  // Finder.
  /^\.DS_Store$/,
];

/** The names in `folder`; none where there is no such folder. A folder that cannot be read counts as one entry. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" ? [] : [String(code)];
  }
}

/**
 * Where Codex reads settings, rules, hooks and skills that hold for everybody on the computer. Nothing turns them off,
 * and a rule in them lets a command run outside the sandbox with no question, although Codex says that it asks.
 */
export function machineFolder(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? join(envValue(env, "ProgramData", platform) ?? "C:\\ProgramData", "OpenAI", "Codex")
    : "/etc/codex";
}

/** The text of a file, or undefined where it cannot be read. */
function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Why nothing may start with what is on the disk, in a sentence for a person, or undefined. `wrote` is what monad wrote
 * into the home (writeCodexHome), which has to be there as it was.
 */
export function strangeSettings(home: string, machine: string = machineFolder(), wrote: Record<string, string> = {}): string | undefined {
  if (namesIn(machine).length > 0) {
    return `This computer has settings for Codex that hold for everybody on it, in ${machine}. They can let Codex act without a question, so monad does not start it.`;
  }
  const changed = Object.entries(wrote).flatMap(([path, text]) => (textOf(path) === text ? [] : [basename(path)]));
  if (changed.length > 0) {
    return `monad's own settings for Codex, in ${home}, changed after monad wrote them: ${changed.join(", ")}. They could let Codex act without a question, so monad does not go on with it. The next start writes them anew.`;
  }
  const strange = [
    ...namesIn(home).filter((name) => !CODEX_MAKES.some((made) => made.test(name))),
    // Codex unpacks skills of its own into this one.
    ...namesIn(join(home, "skills"))
      .filter((name) => name !== ".system")
      .map((name) => join("skills", name)),
  ];
  return strange.length > 0
    ? `In monad's own folder for Codex, ${home}, is something that monad does not know: ${strange.join(", ")}. It could let Codex act without a question, so monad does not start it. Take it away if you do not need it.`
    : undefined;
}

/**
 * Keeps Codex's own git out of every repository. Codex runs `git status` in the session's folder by itself, at the start
 * and beside a message, with no question and outside the sandbox. git then runs what the settings of the user or of the
 * repository name, a filter above all, and an approved change of a file can have changed that program. The folder
 * cannot exist, because its parent is a program. A command that the person says yes to does not get this
 * (codexSettings): its git is the one of the session.
 */
export const NO_REPOSITORY = { GIT_DIR: join(process.execPath, "no-repository") };

/** A TOML string. JSON's are the same, but for one character that TOML wants escaped. */
export const quoted = (text: string): string => JSON.stringify(text).replaceAll("\u007f", "\\u007f");

/**
 * Codex's settings in its own home, all of them: nothing that acts for the user's account, no sub-agents, no pictures,
 * no web search, no questions but the ones about an action, and of the features only CODEX_FEATURES.
 *
 * `catalog` is the list of models that this version of Codex carries (catalogHere). With it Codex asks no server for one, which could
 * give a model more tools than were compared. `testServer` is for tests: a server on this computer in place of the
 * account's and the model's, for which Codex does all that it does for the real ones.
 */
export function codexSettings(options: { catalog: string; featuresOn: string[]; testServer?: string }): string {
  const { catalog, featuresOn, testServer } = options;
  if (testServer !== undefined && new URL(testServer).hostname !== "127.0.0.1") {
    throw new Error("a server for tests is on this computer");
  }
  return [
    "# Written by monad before each start of Codex. A change here is lost.",
    `model_catalog_json = ${quoted(catalog)}`,
    'cli_auth_credentials_store = "file"',
    "check_for_update_on_startup = false",
    'web_search = "disabled"',
    ...(testServer === undefined ? [] : [`chatgpt_base_url = ${quoted(`${testServer}/backend-api/`)}`, `openai_base_url = ${quoted(`${testServer}/v1`)}`]),
    "[shell_environment_policy]",
    `exclude = ${JSON.stringify(Object.keys(NO_REPOSITORY))}`,
    "[analytics]",
    "enabled = false",
    "[agents]",
    "enabled = false",
    "[tools.experimental_request_user_input]",
    "enabled = false",
    "[features]",
    ...featuresOn.filter((name) => !CODEX_FEATURES.includes(name)).map((name) => `${name} = false`),
    "",
  ].join("\n");
}

/** What a Codex says of itself before it starts: the models it carries, and the features that are on by themselves. */
export interface CodexFacts {
  catalog: string;
  featuresOn: string[];
}

export interface OwnHome {
  /** Its real path, under which Codex names it. */
  path: string;
  /** The text of each file that monad wrote there, by its path. */
  wrote: Record<string, string>;
}

/** The efforts that need what is off here: helper agents, and an answer that goes on by itself. Codex 0.179.0 takes them and gives the model another one. */
const NOT_HERE = ["ultra", "persistent"];

/** The list of models that Codex carries, without NOT_HERE: a session gets the effort that it names, or it is not offered. */
function catalogHere(carried: string): string {
  const { models, ...rest } = JSON.parse(carried) as { models: Array<{ supported_reasoning_levels: Array<{ effort: string }> }> };
  const here = models.map((model) => ({ ...model, supported_reasoning_levels: model.supported_reasoning_levels.filter(({ effort }) => !NOT_HERE.includes(effort)) }));
  return JSON.stringify({ ...rest, models: here });
}

/** Makes the home and writes Codex's settings anew. */
export function writeCodexHome(home: string, facts: CodexFacts, testServer?: string): OwnHome {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const path = realpathSync.native(home);
  const catalog = join(path, "models.json");
  const wrote = {
    [catalog]: catalogHere(facts.catalog),
    [join(path, "config.toml")]: codexSettings({ catalog, featuresOn: facts.featuresOn, testServer }),
  };
  for (const [file, text] of Object.entries(wrote)) {
    // Not where it is there already, from another session's start: on Windows nobody can read a file while it is replaced.
    if (textOf(file) !== text) {
      replaceOwnFile(file, text);
    }
  }
  return { path, wrote };
}
