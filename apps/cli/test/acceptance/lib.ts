import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasShellControlSyntax } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";

/**
 * Shared plumbing for the live acceptance scripts in this directory. They
 * drive the binaries built from this checkout against a real agent, with an
 * isolated MONAD_HOME: the vendor adapter by default, which spends real
 * usage, or the model server a native --backend id names. They are local
 * only: gated by MONAD_E2E=1, never run in CI. They need tmux (the
 * permission questions are answered with real keypresses on a TTY), so they
 * run on macOS and Linux.
 *
 * --backend <id> goes to every `monad run`. For a native id the vendor
 * adapter is not provisioned. --providers <file> is copied into the run's
 * own MONAD_HOME as providers.json, mode 600, before the daemon starts: a
 * server that wants an API key gets it from there, bound to the base URL the
 * file names.
 *
 * A step that checks what the agent answered says which side failed: FAIL
 * (monad) when a part monad owns broke, FAIL (content) when monad did its
 * part and the model's answer was wrong. The exit code is 1 when monad
 * failed, 3 when only the model's answers did, 0 otherwise.
 *
 * Nothing here touches ~/.monad. The daemon is started through the CLI, as a
 * user would, which means it binds the CLI's default port for the length of
 * the run; setup refuses to start when that port is taken.
 */

/** The CLI auto-starts monadd on this port and has no override. */
const CLI_DAEMON_PORT = 7331;

/** Identity for commits that only ever exist in a scratch repository. */
export const SCRATCH_GIT_IDENTITY = [
  "-c",
  "user.name=monad acceptance",
  "-c",
  "user.email=acceptance@monad.invalid",
] as const;

export const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");

export interface StepResult {
  name: string;
  outcome: "pass" | "fail" | "not-run";
  /** For a fail: monad broke, or monad did its part and only the model's answer was wrong. */
  cause?: "monad" | "content";
  detail: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface Harness {
  workDir: string;
  home: string;
  /** Path of the daemon's event log. */
  db: string;
  /** A scratch git repository for plain sessions. */
  repo: string;
  /** Absolute path of the staged monad binary (monadd sits next to it). */
  monad: string;
  env: Record<string, string | undefined>;
  path: string;
  /** Empty for a native backend, which uses no vendor adapter. */
  adapterVersion: string;
  /** The --backend id, when one was given. */
  backend: string | undefined;
  /** True for a native:... backend. */
  native: boolean;
  /** The flags every `monad run` gets: --backend <id>, or nothing. */
  runFlags: string[];
  tmuxName: string;
  results: StepResult[];
  /** A failure recorded here is monad's. */
  record(name: string, pass: boolean, detail: string): void;
  /**
   * For a step that also checks what the model said: a failure is monad's
   * when monadOk is false, and the model's (content) when only answerOk is.
   */
  judge(name: string, monadOk: boolean, answerOk: boolean, detail: string): void;
  /**
   * For a step whose rule was not exercised (the agent chose not to do the
   * thing). Never a pass: the summary and the exit code keep it apart.
   */
  notRun(name: string, why: string): void;
  sh(
    cmd: string[],
    opts?: { cwd?: string; timeoutMs?: number; quiet?: boolean; env?: Record<string, string | undefined> },
  ): Promise<CommandResult>;
  /**
   * Starts monadd through the CLI. Every other CLI call runs with
   * MONAD_DAEMON_BIN pointing at a command that fails, so nothing but this
   * can ever bring a daemon up, in particular not after cleanup has begun.
   */
  daemonStart(): Promise<CommandResult>;
  lsLine(sessionId: string): Promise<string>;
  lsStatus(sessionId: string): Promise<string>;
  /** Opens this run's own tmux session with the harness environment, in cwd. */
  tmuxOpen(cwd: string): Promise<void>;
  tmuxSend(text: string, enter?: boolean): Promise<void>;
  /** True when the pane has asked for more permission keypresses than pressKey has sent. */
  awaitingKey(): Promise<boolean>;
  /** Answers the permission question on screen with one key. */
  pressKey(key: string): Promise<void>;
  /** The pane's whole history as text. */
  pane(): Promise<string>;
  waitPane(predicate: (text: string) => boolean, label: string, timeoutMs?: number): Promise<string>;
  /** Pid of the monad client running in the pane, if there is exactly one. */
  paneClientPid(): Promise<number | undefined>;
  /** Stops the daemon, closes the tmux session, prints the summary. Idempotent. */
  finish(): Promise<number>;
}

function die(message: string): never {
  console.error(`acceptance: ${message}`);
  process.exit(2);
}

/**
 * Parses `--flag value` pairs and refuses everything else (an unknown flag,
 * a bare word, the `--flag=value` spelling), so a typo can never silently
 * widen what a run does. Call it before setup(): setup starts a daemon.
 */
export function parseArgs(argv: string[], known: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    if (!known.includes(flag)) {
      die(`unknown argument ${flag}; known flags: ${known.join(", ")} (each takes a value)`);
    }
    if (value === undefined || value === "" || value.startsWith("--")) {
      die(`${flag} needs a value`);
    }
    out[flag] = value;
  }
  return out;
}

async function portIsFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One tool call's permission request joined to how it was resolved. */
export interface Decision {
  /** Position of the request in the session's event log. */
  seq: number;
  toolCallId: string;
  kind: string;
  title: string;
  /** The command line, for execute calls that carried one. */
  command: string;
  /** Paths the call said it touches. */
  paths: string[];
  /** "policy:<name>" or "human", or "unresolved". */
  by: string;
  /** The selected optionId, or "cancelled", or "unresolved". */
  answer: string;
  /** Kind of the selected option, when it was one of those offered. */
  optionKind: string | undefined;
  /**
   * True unless the request was provably refused. A selected option that is
   * not among those offered counts as allowed, so an unknown answer can never
   * read as a refusal. Steps that must show an allow check optionKind.
   */
  allowed: boolean;
  /** The request's options, in the order the CLI numbers them. */
  options: { optionId: string; kind: string }[];
  /** The stored session/request_permission params, for replaying a policy. */
  request: unknown;
}

export interface EventRow {
  seq: number;
  kind: string;
  payload: string;
}

/** Reads a session's events of the given kinds, in order. Read only. */
export function eventsFrom(dbPath: string, sessionId: string, kinds: string[]): EventRow[] {
  const database = new Database(dbPath, { readonly: true });
  try {
    const marks = kinds.map(() => "?").join(", ");
    return database
      .query(`select seq, kind, payload from events where session_id = ? and kind in (${marks}) order by seq`)
      .all(sessionId, ...kinds) as EventRow[];
  } finally {
    database.close();
  }
}

/**
 * Reads a session's permission trail from the event log, in request order.
 * Whether a request was allowed is decided by the kind of the option that
 * was selected, never by its id (the vendor names ids as it likes). A
 * resolution is paired with the earliest request of the same toolCallId that
 * has none yet, so a reused id cannot make one answer stand in for two.
 */
export function decisionsFrom(dbPath: string, sessionId: string): Decision[] {
  const rows = eventsFrom(dbPath, sessionId, ["permission_requested", "permission_resolved"]);
  const out: Decision[] = [];
  const open = new Map<string, Decision[]>();
  for (const row of rows) {
    if (row.kind === "permission_requested") {
      const request = JSON.parse(row.payload) as {
        toolCall: {
          toolCallId: string;
          kind?: string;
          title?: string;
          rawInput?: { command?: unknown };
          locations?: { path?: string }[];
        };
        options?: { optionId: string; kind: string }[];
      };
      const command = request.toolCall.rawInput?.command;
      const decision: Decision = {
        seq: row.seq,
        toolCallId: request.toolCall.toolCallId,
        kind: request.toolCall.kind ?? "?",
        title: request.toolCall.title ?? "",
        command: typeof command === "string" ? command : "",
        paths: (request.toolCall.locations ?? []).flatMap((location) => (location.path ? [location.path] : [])),
        by: "unresolved",
        answer: "unresolved",
        optionKind: undefined,
        allowed: false,
        options: request.options ?? [],
        request,
      };
      out.push(decision);
      const queue = open.get(request.toolCall.toolCallId) ?? [];
      queue.push(decision);
      open.set(request.toolCall.toolCallId, queue);
      continue;
    }
    const resolution = JSON.parse(row.payload) as {
      toolCallId: string;
      by?: string;
      outcome?: { outcome?: string; optionId?: string };
    };
    const decision = open.get(resolution.toolCallId)?.shift();
    if (!decision) {
      continue;
    }
    const selected = resolution.outcome?.outcome === "selected";
    const option = selected
      ? decision.options.find((entry) => entry.optionId === resolution.outcome?.optionId)
      : undefined;
    decision.by = resolution.by ?? "?";
    decision.answer = selected ? (resolution.outcome?.optionId ?? "?") : "cancelled";
    decision.optionKind = option?.kind;
    decision.allowed = selected && (option === undefined || option.kind.startsWith("allow"));
  }
  return out;
}

/** One tool call as the session's updates describe it, asked about or not. */
export interface ToolCall {
  toolCallId: string;
  kind: string;
  title: string;
  command: string;
  /** The last status reported: pending, in_progress, completed or failed. */
  status: string;
  paths: string[];
}

/**
 * Every tool call in a session, folded from its tool_call and
 * tool_call_update events. This is the only record of calls the vendor ran
 * without sending monad a permission request.
 */
export function toolCallsFrom(dbPath: string, sessionId: string): ToolCall[] {
  const calls = new Map<string, ToolCall>();
  for (const row of eventsFrom(dbPath, sessionId, ["update"])) {
    if (!row.payload.includes("tool_call")) {
      continue;
    }
    const update = (
      JSON.parse(row.payload) as {
        update?: {
          sessionUpdate?: string;
          toolCallId?: string;
          kind?: string;
          title?: string;
          status?: string;
          rawInput?: { command?: unknown };
          locations?: { path?: string }[];
        };
      }
    ).update;
    if (
      update?.toolCallId === undefined ||
      (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
    ) {
      continue;
    }
    const call = calls.get(update.toolCallId) ?? {
      toolCallId: update.toolCallId,
      kind: "",
      title: "",
      command: "",
      status: "",
      paths: [],
    };
    call.kind = update.kind ?? call.kind;
    call.title = update.title ?? call.title;
    call.status = update.status ?? call.status;
    if (typeof update.rawInput?.command === "string") {
      call.command = update.rawInput.command;
    }
    for (const location of update.locations ?? []) {
      if (location.path && !call.paths.includes(location.path)) {
        call.paths.push(location.path);
      }
    }
    calls.set(update.toolCallId, call);
  }
  return [...calls.values()];
}

/** One prompt of a session and what the agent said to it, from the event log. */
export interface Turn {
  /** The agent's text, all of it. */
  text: string;
  /** The same text in the runs that no other update interrupted: a client prints each one whole. */
  pieces: string[];
  /** Undefined while the turn has not ended, or when it failed. */
  stopReason: string | undefined;
  /** usage_update "used" of each model request (native sessions): input plus output tokens. */
  used: number[];
}

/** A session's turns in order. Read only. */
export function turnsFrom(dbPath: string, sessionId: string): Turn[] {
  const turns: Turn[] = [];
  let inPiece = false;
  for (const row of eventsFrom(dbPath, sessionId, ["prompt", "update", "turn_ended"])) {
    if (row.kind === "prompt") {
      turns.push({ text: "", pieces: [], stopReason: undefined, used: [] });
      inPiece = false;
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) {
      continue;
    }
    if (row.kind === "turn_ended") {
      turn.stopReason = (JSON.parse(row.payload) as { stopReason?: string }).stopReason;
      continue;
    }
    const update = (
      JSON.parse(row.payload) as {
        update?: { sessionUpdate?: string; content?: { type?: string; text?: string }; used?: number };
      }
    ).update;
    if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      const text = update.content.text ?? "";
      turn.text += text;
      if (inPiece) {
        turn.pieces[turn.pieces.length - 1] += text;
      } else {
        turn.pieces.push(text);
      }
      inPiece = true;
      continue;
    }
    if (update?.sessionUpdate === "usage_update" && typeof update.used === "number") {
      turn.used.push(update.used);
    }
    inPiece = false;
  }
  return turns;
}

/** Whether a client's output shows everything the turn's agent text holds. */
export function shownIn(output: string, turn: Turn | undefined): boolean {
  return turn?.pieces.every((piece) => piece.trim() === "" || output.includes(piece.trim())) === true;
}

export const describeDecisions = (list: Decision[]): string =>
  list
    .map((d) => `${d.kind} ${JSON.stringify((d.command || d.title).slice(0, 90))} -> ${d.answer} by ${d.by}`)
    .join("\n");

/** Splits one command step into words, honoring quotes. Undefined when unsure. */
function shellWords(step: string): string[] | undefined {
  if (step.includes("\\")) {
    return undefined;
  }
  const out: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (const char of step) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote !== undefined) {
    return undefined;
  }
  if (started) {
    out.push(current);
  }
  return out;
}

const APPROVED_GIT = new Set(["status", "diff", "log", "show", "add", "commit", "rev-parse"]);

/**
 * Whether `path` names the directory `worktree`, in any spelling. The agent
 * often writes the resolved path (on macOS a temp directory under /var is
 * /private/var to the kernel) while the session record keeps the path it was
 * created with.
 */
function isWorktree(path: string | undefined, worktree: string): boolean {
  if (path === undefined || !path.startsWith("/")) {
    return false;
  }
  try {
    return realpathSync(path) === realpathSync(worktree);
  } catch {
    return false;
  }
}

/**
 * What the scripted human approves in fix mode. Deliberately narrower than a
 * person would be: steps joined by && or ; where each is `cd <the session
 * worktree>` or a git status, diff, log, show, add, commit, rev-parse,
 * `rm --cached` or `restore --staged`. The only global options accepted are
 * `-C <the session worktree>` and `-c user.name=` / `-c user.email=`. No
 * pipes, redirects, substitutions or newlines, no --output, never a push.
 */
export function approvable(command: string, worktree: string): boolean {
  if (command === "" || /[\n\r]/.test(command)) {
    return false;
  }
  const steps = command.split(/&&|;/).map((step) => step.trim());
  return steps.every((step) => {
    if (step === "" || hasShellControlSyntax(step)) {
      return false;
    }
    const words = shellWords(step);
    if (!words || words.length === 0 || words.some((word) => word.startsWith("--output"))) {
      return false;
    }
    if (words[0] === "cd") {
      return words.length === 2 && isWorktree(words[1], worktree);
    }
    if (words[0] !== "git") {
      return false;
    }
    let index = 1;
    for (;;) {
      if (words[index] === "-C" && isWorktree(words[index + 1], worktree)) {
        index += 2;
      } else if (words[index] === "-c" && /^user\.(name|email)=/.test(words[index + 1] ?? "")) {
        index += 2;
      } else {
        break;
      }
    }
    const subcommand = words[index] ?? "";
    if (subcommand === "rm") {
      return words[index + 1] === "--cached";
    }
    if (subcommand === "restore") {
      return words[index + 1] === "--staged";
    }
    return APPROVED_GIT.has(subcommand);
  });
}

/**
 * How many times the CLI has asked for a permission keypress in this text.
 * A question is not always the last thing on screen (on attach, a held
 * request is asked before the replay is printed), so "is it waiting" is
 * decided by counting prompts against keys sent, not by the final line.
 */
export function keypressPrompts(text: string): number {
  return (text.match(/press 1-\d+, or q to cancel:/g) ?? []).length;
}

export async function setup(label: string, args: Record<string, string>): Promise<Harness> {
  if (process.env.MONAD_E2E !== "1") {
    die("set MONAD_E2E=1 to run; this drives a real agent: the vendor's, which spends real usage, or a model server");
  }
  const backend = args["--backend"];
  const spec = backend === undefined ? undefined : parseBackendId(backend);
  if (backend !== undefined && (spec === undefined || !/^[\w:/@.~+-]+$/.test(backend))) {
    // The id is typed into a shell in tmux, so it may hold no quote, space or other shell character.
    die(`--backend takes claude-acp or native:<provider>/<model>[@<base url>] with no quotes or spaces, not ${backend}`);
  }
  const native = spec?.kind === "native";
  if (native && args["--vendor-model"] !== undefined) {
    die("--vendor-model picks the vendor's model; a native backend names its model in the --backend id");
  }
  const providersFile = args["--providers"];
  if (providersFile !== undefined && !existsSync(providersFile)) {
    die(`--providers: no file at ${providersFile}`);
  }
  const cliBuilt = join(REPO_ROOT, "apps", "cli", "dist", "monad");
  const daemonBuilt = join(REPO_ROOT, "apps", "daemon", "dist", "monadd");
  if (!existsSync(cliBuilt) || !existsSync(daemonBuilt)) {
    die("build the binaries first: bun run build");
  }
  if (!(await portIsFree(CLI_DAEMON_PORT))) {
    die(`port ${CLI_DAEMON_PORT} is in use; stop the daemon that holds it and retry`);
  }

  const workDir = args["--work"] ?? mkdtempSync(join(tmpdir(), `monad-accept-${label}-`));
  const tmuxName = args["--tmux"] ?? `monad-accept-${label}-${process.pid}`;
  // "=" makes tmux match the name exactly instead of as a prefix.
  const tmuxSession = `=${tmuxName}`;
  const tmuxPane = `=${tmuxName}:`;
  const home = join(workDir, "home");
  const bin = join(workDir, "bin");
  const repo = join(workDir, "repo");
  if (!/^[A-Za-z0-9_-]+$/.test(tmuxName)) {
    die("--tmux takes letters, digits, - and _ only (tmux rewrites other characters in a session name)");
  }
  if (!workDir.startsWith("/") || /['"\\\n]/.test(workDir)) {
    die("--work must be an absolute path without quotes or backslashes");
  }
  if (existsSync(home)) {
    die(`${home} already exists; pass a fresh --work directory`);
  }

  const tmuxRaw = async (...argv: string[]): Promise<{ out: string; code: number }> => {
    const proc = Bun.spawn(["tmux", ...argv], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    return { out, code: await proc.exited };
  };
  if ((await tmuxRaw("has-session", "-t", tmuxSession)).code === 0) {
    die(`a tmux session named ${tmuxName} already exists; pass another --tmux name`);
  }

  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true });
  mkdirSync(repo, { recursive: true });

  // The CLI finds monadd next to itself (the installed layout).
  for (const [from, name] of [
    [cliBuilt, "monad"],
    [daemonBuilt, "monadd"],
  ] as const) {
    copyFileSync(from, join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }

  // The daemon reads providers.json at each session start. Written with
  // mode 600 from the first byte, as it may hold a key; no part of it is printed.
  if (providersFile !== undefined) {
    const fd = openSync(join(home, "providers.json"), "wx", 0o600);
    try {
      writeSync(fd, readFileSync(providersFile));
    } finally {
      closeSync(fd);
    }
  }

  // A compiled monadd resolves the vendor adapter from $MONAD_HOME/vendor.
  // Point that at the adapter this checkout is pinned to, so the run always
  // tests the version in the lockfile. A native backend uses none.
  const adapterDir = realpathSync(
    join(REPO_ROOT, "packages", "backends", "node_modules", "@agentclientprotocol", "claude-agent-acp"),
  );
  const adapterManifest = JSON.parse(readFileSync(join(adapterDir, "package.json"), "utf8")) as {
    version: string;
    bin?: string | Record<string, string>;
  };
  if (!native) {
    const vendorScope = join(home, "vendor", "node_modules", "@agentclientprotocol");
    mkdirSync(vendorScope, { recursive: true });
    symlinkSync(adapterDir, join(vendorScope, "claude-agent-acp"));
  }
  const adapterVersion = native ? "" : adapterManifest.version;
  const underTest = native
    ? `backend ${backend}`
    : `claude-agent-acp ${adapterVersion}${args["--vendor-model"] ? `, vendor model ${args["--vendor-model"]}` : ""}`;

  const path = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    dirname(process.execPath),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const env: Record<string, string | undefined> = {
    ...process.env,
    MONAD_HOME: home,
    PATH: path,
    MONAD_BACKEND_CMD: undefined,
    // A CLI call that finds no daemon must fail, not quietly start one.
    MONAD_DAEMON_BIN: "/usr/bin/false",
    // The Ollama of whoever runs this is asked nothing.
    MONAD_OLLAMA_PORT: "1",
  };
  // --vendor-model runs the vendor on another model without touching the
  // user's settings, for when the default model's usage is exhausted. The
  // vendor reads ANTHROPIC_MODEL from its launch environment, and the only
  // way to put a variable there is the daemon's backend command override,
  // so with this flag the adapter is not located through $MONAD_HOME/vendor.
  const vendorModel = args["--vendor-model"];
  let backendCommand: string | undefined;
  if (vendorModel !== undefined) {
    const entry =
      typeof adapterManifest.bin === "string" ? adapterManifest.bin : adapterManifest.bin?.["claude-agent-acp"];
    const node = Bun.which("node", { PATH: path });
    if (!/^[A-Za-z0-9._[\]-]+$/.test(vendorModel) || !entry || !node) {
      die("--vendor-model needs a plain model name, node on PATH, and an adapter with a bin entry");
    }
    backendCommand = `/usr/bin/env ANTHROPIC_MODEL=${vendorModel} ${node} ${join(adapterDir, entry)}`;
    if (backendCommand.split(/\s+/).length !== 4) {
      die("--vendor-model cannot be used when node or the adapter sits under a path with spaces");
    }
  }
  const monad = join(bin, "monad");
  const results: StepResult[] = [];
  let tmuxOpened = false;
  let keysPressed = 0;
  let finished: Promise<number> | undefined;
  /** Set when cleanup begins; from then on the main flow may spawn nothing. */
  let stopping = false;

  const spawnAlways = async (
    cmd: string[],
    opts: { cwd?: string; timeoutMs?: number; quiet?: boolean; env?: Record<string, string | undefined> } = {},
  ): Promise<CommandResult> => {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd ?? repo,
      env: opts.env ?? env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs ?? 600_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (!opts.quiet) {
      const shown = cmd.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");
      console.log(`$ ${shown}\n${stdout}${stderr ? `[stderr] ${stderr}` : ""}[exit ${code}]`);
    }
    return { stdout, stderr, code };
  };
  const sh: Harness["sh"] = async (cmd, opts = {}) => {
    if (stopping) {
      throw new Error("the run is being cleaned up");
    }
    return await spawnAlways(cmd, opts);
  };

  const pane: Harness["pane"] = async () =>
    (await tmuxRaw("capture-pane", "-t", tmuxPane, "-p", "-J", "-S", "-")).out;

  const closeTmux = async (): Promise<void> => {
    if (tmuxOpened) {
      await tmuxRaw("kill-session", "-t", tmuxSession);
      tmuxOpened = false;
    }
  };

  const finishOnce = async (): Promise<number> => {
    stopping = true;
    await spawnAlways([monad, "daemon", "stop"]).catch(() => undefined);
    // daemon stop gives up without killing; never leave the port held.
    try {
      const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as { pid: number };
      if (pidAlive(info.pid)) {
        console.log(`WARNING: monadd (pid ${info.pid}) survived daemon stop; killing it`);
        process.kill(info.pid, "SIGKILL");
      }
    } catch {
      // No info file: the daemon removed it on the way out.
    }
    await closeTmux();
    const log = join(home, "monadd.log");
    if (existsSync(log)) {
      console.log(`--- monadd.log (tail) ---\n${readFileSync(log, "utf8").slice(-3000)}`);
    }
    console.log(`\n=== SUMMARY (${label}, ${underTest}) ===`);
    for (const result of results) {
      const tag = result.outcome === "pass" ? "PASS   " : result.outcome === "fail" ? "FAIL   " : "NOT RUN";
      const why =
        result.outcome === "not-run"
          ? ` (${result.detail})`
          : result.cause === "content"
            ? " [content: monad did its part, the model's answer was wrong]"
            : result.cause === "monad"
              ? " [monad]"
              : "";
      console.log(`${tag}  ${result.name}${why}`);
    }
    const count = (outcome: StepResult["outcome"], cause?: StepResult["cause"]): number =>
      results.filter((result) => result.outcome === outcome && (cause === undefined || result.cause === cause)).length;
    console.log(
      `${count("pass")} passed, ${count("fail")} failed (${count("fail", "monad")} monad, ${count("fail", "content")} content), ${count("not-run")} not run`,
    );
    console.log(`work directory kept for inspection: ${workDir}`);
    return count("fail", "monad") > 0 ? 1 : count("fail") > 0 ? 3 : 0;
  };

  const harness: Harness = {
    workDir,
    home,
    db: join(home, "monad.db"),
    repo,
    monad,
    env,
    path,
    adapterVersion,
    backend,
    native,
    runFlags: backend === undefined ? [] : ["--backend", backend],
    tmuxName,
    results,
    record(name, pass, detail) {
      results.push({ name, outcome: pass ? "pass" : "fail", ...(!pass && { cause: "monad" as const }), detail });
      console.log(`\n### ${pass ? "PASS" : "FAIL (monad)"}: ${name}\n${detail}\n`);
    },
    judge(name, monadOk, answerOk, detail) {
      if (!monadOk || answerOk) {
        harness.record(name, monadOk, detail);
        return;
      }
      results.push({ name, outcome: "fail", cause: "content", detail });
      console.log(`\n### FAIL (content: monad did its part, the model's answer was wrong): ${name}\n${detail}\n`);
    },
    notRun(name, why) {
      results.push({ name, outcome: "not-run", detail: why });
      console.log(`\n### NOT RUN: ${name}\n${why}\n`);
    },
    sh,
    async daemonStart() {
      if (stopping) {
        throw new Error("the run is being cleaned up");
      }
      return await spawnAlways([monad, "daemon", "start"], {
        env: { ...env, MONAD_DAEMON_BIN: undefined, MONAD_BACKEND_CMD: backendCommand },
      });
    },
    async lsLine(sessionId) {
      const { stdout } = await sh([monad, "ls"], { quiet: true });
      return stdout.split("\n").find((line) => line.startsWith(sessionId)) ?? "";
    },
    async lsStatus(sessionId) {
      const line = await harness.lsLine(sessionId);
      return line ? (line.split(/\s+/)[1] ?? "?") : "missing";
    },
    async tmuxOpen(cwd) {
      if (stopping) {
        throw new Error("the run is being cleaned up");
      }
      await closeTmux();
      await tmuxRaw("new-session", "-d", "-s", tmuxName, "-x", "200", "-y", "50", "-c", cwd);
      tmuxOpened = true;
      keysPressed = 0;
      // Pending questions are found by counting prompts in the pane's whole
      // history, so the history must not scroll away. The limit only applies
      // to windows created after it is set: make a second window and drop
      // the first.
      await tmuxRaw("set-option", "-t", tmuxPane, "history-limit", "200000");
      await tmuxRaw("new-window", "-t", tmuxPane, "-c", cwd);
      await tmuxRaw("kill-window", "-t", `${tmuxPane}{start}`);
      await tmuxRaw(
        "send-keys",
        "-t",
        tmuxPane,
        `unset MONAD_BACKEND_CMD; export MONAD_DAEMON_BIN=/usr/bin/false MONAD_HOME='${home}' PATH='${path}' && cd '${cwd}' && clear`,
        "Enter",
      );
      await Bun.sleep(700);
    },
    async tmuxSend(text, enter = true) {
      await tmuxRaw("send-keys", "-t", tmuxPane, text, ...(enter ? ["Enter"] : []));
    },
    async awaitingKey() {
      return keypressPrompts(await pane()) > keysPressed;
    },
    async pressKey(key) {
      keysPressed += 1;
      await tmuxRaw("send-keys", "-t", tmuxPane, key);
    },
    pane,
    async waitPane(predicate, what, timeoutMs = 180_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const text = await pane();
        if (predicate(text)) {
          return text;
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${what}\n--- pane (tail) ---\n${text.slice(-3000)}`);
        }
        await Bun.sleep(500);
      }
    },
    async paneClientPid() {
      const panePid = (await tmuxRaw("list-panes", "-t", tmuxPane, "-F", "#{pane_pid}")).out.trim();
      if (!panePid) {
        return undefined;
      }
      const pids = Bun.spawnSync(["pgrep", "-P", panePid, "-x", "monad"])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      return pids.length === 1 ? Number(pids[0]) : undefined;
    },
    finish() {
      finished ??= finishOnce();
      return finished;
    },
  };

  // An interrupted run must not leave the daemon holding the CLI's port.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      console.log(`\n${signal}: cleaning up`);
      void harness.finish().then(() => process.exit(130));
    });
  }

  writeFileSync(join(repo, "README.md"), "# acceptance scratch repo\n");
  await sh(["git", "init", "-q", "-b", "main"], { cwd: repo, quiet: true });
  await sh(["git", "add", "."], { cwd: repo, quiet: true });
  await sh(["git", ...SCRATCH_GIT_IDENTITY, "commit", "-q", "-m", "chore: scratch repo"], {
    cwd: repo,
    quiet: true,
  });
  console.log(`work directory: ${workDir}`);
  if (native) {
    console.log(`backend under test: ${backend}`);
    console.log(`providers.json: ${providersFile === undefined ? "none" : "copied into the run's MONAD_HOME, mode 600"}`);
  } else {
    console.log(`vendor adapter under test: claude-agent-acp ${adapterVersion}`);
    console.log(`vendor model: ${vendorModel ?? "the user's default"}`);
  }
  await sh([monad, "--version"]);
  await sh([join(bin, "monadd"), "--version"]);
  const started = await harness.daemonStart();
  harness.record(
    "daemon start through the CLI",
    started.code === 0 && /monadd started \(pid \d+, port \d+\)/.test(started.stdout),
    started.stdout.trim() || started.stderr.trim(),
  );
  return harness;
}
