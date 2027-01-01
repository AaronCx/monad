import type { FileSink, Subprocess } from "bun";
import {
  type AnyMessage,
  client,
  type ClientConnection,
  type Implementation,
  type InitializeRequest,
  type InitializeResponse,
  type McpServer,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
  type BackendHooks,
  type BackendOffer,
  CannotDecideError,
  type RunOptions,
  type SessionBackend,
  SessionOptionError,
  type SetSessionModeOptions,
} from "@aaroncx/engine";
import {
  COMMANDS_META_KEY,
  NO_ENDS_ANSWER_META_KEY,
  PARTS_META_KEY,
  type SessionId,
  type SessionMode,
  UNREAD_META_KEY,
  ULTRACODE,
  ULTRACODE_EFFORT,
  USAGE_PARTIAL_META_KEY,
  WORKTREE_META_KEY,
} from "@aaroncx/protocol";
import type { AcpHarness, SignInState, VendorDecides } from "./harness.ts";
import { isOfAModel, type NamedLimit, namedLimit, orLimit, type PlanPools, planPools, stillNamed, stillUsedUp, usedUpPlan } from "./limit.ts";
import { childrenOf, endPrograms, type Running, signalTree } from "./process-tree.ts";

/** _meta key that a permission request has between the vendor's stream and handlePermission: the request as it was sent. */
const SENT_META_KEY = "monad.sh/sent";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isThere = (value: unknown): boolean => value !== undefined && value !== null;
const amount = (value: unknown): number => (Array.isArray(value) ? value.length : isThere(value) ? 1 : 0);

/** Names of fields that a card can show: a few, and not a long one whole. */
function named(fields: string[]): string {
  const names = [...new Set(fields)].map((name) => (name.length > 64 ? `${name.slice(0, 64)}...` : name));
  const more = names.length - 8;
  return `${names.length === 1 ? "field" : "fields"} ${names.slice(0, 8).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The names of the fields that something was sent with, at any depth, and that are not in what the SDK made of it. */
function lostFields(sent: unknown, read: unknown): string[] {
  // What the SDK leaves as it is, the arguments above all, is the very same value, so this never goes deep into one.
  if (sent === read) {
    return [];
  }
  if (Array.isArray(sent) && Array.isArray(read)) {
    return sent.flatMap((each, index) => lostFields(each, read[index]));
  }
  if (!isRecord(sent) || !isRecord(read)) {
    return [];
  }
  return Object.keys(sent).flatMap((key) => {
    if (!isThere(sent[key])) {
      return [];
    }
    return Object.hasOwn(read, key) && read[key] !== undefined ? lostFields(sent[key], read[key]) : [key];
  });
}

/** The parts of a tool call that the SDK knows and leaves out where it cannot read them, and what to call them. */
const CALL_PARTS = { kind: "its kind", title: "its title", name: "its name", _meta: "its _meta" };

/** What a permission request was sent with and the SDK did not take over, in words. */
function unreadOf(sent: Json, read: Json): string[] {
  const [{ content, locations, ...call }, got] = [sent.toolCall, read.toolCall] as [Json, Json];
  const [parts, places] = [amount(content) - amount(got.content), amount(locations) - amount(got.locations)];
  const lost = lostFields(call, got);
  const others = lost.filter((name) => !Object.hasOwn(CALL_PARTS, name));
  const { toolCall: _call, options, _meta, ...own } = sent;
  const beside: Array<[fields: string[], owner: string]> = [
    // Entry by entry where all are there; where one is not, that is said already.
    [parts > 0 ? [] : lostFields(content, got.content), "its content"],
    [places > 0 ? [] : lostFields(locations, got.locations), "its places"],
    [lostFields(options, read.options), "its choices"],
    [[...lostFields(own, read), ...(isThere(_meta) && !isRecord(_meta) ? ["_meta"] : [])], "the request"],
  ];
  return [
    ...(parts > 0 ? [`${parts} ${parts === 1 ? "part" : "parts"} of its content`] : []),
    ...(places > 0 ? [`${places} of its places`] : []),
    ...Object.entries(CALL_PARTS).flatMap(([name, words]) => (lost.includes(name) ? [words] : [])),
    ...(others.length > 0 ? [`its ${named(others)}`] : []),
    ...beside.flatMap(([fields, owner]) => (fields.length > 0 ? [`the ${named(fields)} of ${owner}`] : [])),
  ];
}

/**
 * The SDK leaves out an entry or a field that it cannot read or does not know, one of a later adapter say, without a
 * word, and whoever decides about the call would take the rest for all of it. So a permission request keeps what was
 * sent beside what the SDK reads (this), and what is not there any more is said afterwards (withUnread).
 */
function withSent(message: AnyMessage): AnyMessage {
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== methods.client.session.requestPermission || !isRecord(params) || !isRecord(params.toolCall)) {
    return message;
  }
  const { _meta } = params;
  return { ...message, params: { ...params, _meta: { ...(isRecord(_meta) ? _meta : {}), [SENT_META_KEY]: params } } } as AnyMessage;
}

/** What only monad itself says beside a question. */
const OWN_META_KEYS = [SENT_META_KEY, UNREAD_META_KEY, COMMANDS_META_KEY, NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY];

/** The request as the vendor sent it, and beside it what of it was left out (UNREAD_META_KEY), if anything was. */
function withUnread(params: RequestPermissionRequest): RequestPermissionRequest {
  const sent = params._meta?.[SENT_META_KEY];
  const _meta = Object.fromEntries(Object.entries(params._meta ?? {}).filter(([key]) => !OWN_META_KEYS.includes(key)));
  const unread = isRecord(sent) ? unreadOf(sent, params) : [];
  return { ...params, _meta: unread.length === 0 ? _meta : { ..._meta, [UNREAD_META_KEY]: unread.join(", ") } };
}

/**
 * Claude's tools after which a call can run in a git worktree with nothing in its request that says so: the first moves
 * the session, also for the next process that loads it, and agents of the second can have one each.
 */
const WORKTREE_TOOLS: unknown[] = ["EnterWorktree", "Workflow"];
/**
 * The tools whose yes can last: to read in a folder until the session ends, and to a plan. For any other the vendor
 * writes such a yes into the project's `.claude/settings.local.json`, which no session of monad's loads, and it asks
 * about most of them the next time all the same (VENDOR_ASKS in claude.ts).
 */
const MAY_LAST: unknown[] = ["Read", "Glob", "Grep", "ExitPlanMode"];

/** In what claude-agent-acp tells on the messages of Claude Code that monad wants to have (TOLD_ON in claude.ts). */
const TOLD_ON_METHOD = "_claude/sdkMessage";
/** ACP's word on how much an account has left. The SDK has it only among its unstable methods. */
const QUOTA_UPDATE_METHOD = "quota/status_update";
/** How often it is looked at whether Claude Code is still there while a workflow of its runs. */
const LOOK_AT_CLAUDE_MS = 1_000;
/** An option that nothing has. Setting it changes nothing, and says whether Claude Code is there: only then is it the option that is wrong. */
const NO_OPTION = "monad-is-it-there";
const INVALID_PARAMS = -32602;
/** How long a workflow has to end after a Stop (AcpClientBackendOptions.stopWorkflowMs). An answer the adapter itself gives up after as long. */
const STOP_WORKFLOW_MS = 30_000;
const WORKFLOW_LOST = "The agent's program ended while a workflow ran. What its agents changed stays. Ask Claude to take the workflow up again.";

/** What claude-agent-acp says of a tool call beside ACP's own fields. */
function claudeCodeOf(call: { _meta?: unknown }): Json {
  const claudeCode = isRecord(call._meta) ? call._meta.claudeCode : undefined;
  return isRecord(claudeCode) ? claudeCode : {};
}

/**
 * A call without the text of a file that claude-agent-acp read for the question about it. Since 0.119 it does that for a
 * Write, up to 1 MiB, also of a file that the model never read: all of it would go into monad's log and to a phone, and
 * a question that long cannot be allowed from there. The old text of an Edit is one that the model wrote, and stays.
 */
function withoutReadText(call: RequestPermissionRequest["toolCall"]): RequestPermissionRequest["toolCall"] {
  const known = isRecord(call.rawInput) ? call.rawInput.old_string : undefined;
  const content = call.content?.map((part) => (part.type === "diff" && part.oldText !== known ? { ...part, oldText: null } : part));
  return content === undefined ? call : { ...call, content };
}

/**
 * Whether a vendor mode the vendor switched to on its own (a
 * current_mode_update monad did not ask for) is one a session in monad's
 * `mode` may run in: the mode monad sets for it (AcpHarness.modes), or plan in
 * an interactive session. In interactive mode a human answers the vendor's
 * plan approvals, so entering plan mode and leaving it for default are both
 * a human's honest choice. Every other mode (auto, acceptEdits,
 * bypassPermissions, dontAsk, or plan outside interactive) lets the vendor
 * decide requests that monad's policy and a human must see.
 *
 * claude-agent-acp 0.119.2 maps the plan approval's options to modes in
 * permissions/effects.js: exit-plan-default to default, exit-plan-auto to
 * auto, exit-plan-accept-edits to acceptEdits, exit-plan-bypass to
 * bypassPermissions.
 */
export function vendorModeAllowed(modes: Record<SessionMode, string>, mode: SessionMode, vendorModeId: string): boolean {
  return vendorModeId === modes[mode] || (mode === "interactive" && vendorModeId === "plan");
}

/**
 * Wraps a Bun.spawn stdin FileSink into the WritableStream ndJsonStream
 * expects. Bun's spawn gives a FileSink, not a web WritableStream, so every
 * write is flushed immediately and close maps to end (decision record 0005).
 *
 * write and flush return a promise while the write is pending: on Windows for
 * every write to a pipe, elsewhere for one the pipe has no room for. It
 * rejects when the vendor process goes away first, and unhandled that is an
 * error in monadd itself, so it is turned into this stream's error, which
 * closes the ACP connection at the next message. A write does not wait for
 * that promise: a cancel must not queue behind a prompt that a hung vendor
 * never reads, since the daemon's shutdown awaits it.
 */
function fileSinkToWritable(sink: FileSink): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk, controller) {
      Promise.all([sink.write(chunk), sink.flush()]).catch((error) => controller.error(error));
    },
    async close() {
      await sink.end();
    },
    async abort() {
      await sink.end();
    },
  });
}

export interface AcpClientBackendOptions {
  /** What people call it, and what it calls its modes, its options and its plan, from its row in the table of harnesses. */
  harness: Pick<AcpHarness, "name" | "modes" | "options" | "ownEffort" | "decides" | "planPool">;
  /** The effort that each model has by itself, of a vendor that has no word for it (AcpHarness.ownEffort). */
  effortOf?: (model: string) => string | undefined;
  /** The vendor is to decide by itself, for an interactive session (decision record 0018): then it runs in that mode of its own. */
  decides?: boolean;
  /** Whether the session can have the effort ULTRACODE in a mode. Absent means in none. */
  hasUltracode?: (mode: SessionMode) => boolean;
  /** The session's log says last that it is in the mode in which the vendor plans (VendorDecides.planMode). One that decides by itself stays there. */
  plans?: boolean;
  /**
   * argv of the vendor ACP agent, absolute paths preferred. The child is
   * spawned once per monad session and owns exactly one vendor session.
   */
  command: string[];
  /**
   * What that child starts for the work, as monadd's log calls it: Claude Code behind its adapter. It works in the session's folder, so
   * close() waits for its end too. Absent where the backend around this one sees to that (Codex).
   */
  program?: string;
  /** Working directory for the child process and for session/new. */
  cwd: string;
  /** Where the child process starts, for one that reads settings there and has the session's folder from session/new alone. */
  startIn?: string;
  /** monad's session id; every outbound event is rewritten to carry it. */
  monadSessionId: SessionId;
  /** Engine callbacks: verbatim update append, permission policy, restore. */
  hooks: BackendHooks;
  /**
   * Child environment. Callers pass a deliberate minimal env (HOME + PATH);
   * vendor credentials live inside the vendor's own binary and files, monad
   * never handles tokens.
   */
  env?: Record<string, string | undefined>;
  /** What monad calls itself in `initialize`, for a vendor that tells it on. Absent says nothing. */
  clientInfo?: Implementation;
  /** Where child stderr goes. The vendor keeps stdout pure ACP. */
  stderr?: "inherit" | "ignore";
  /**
   * The `_meta` sent on every session/new and session/load this backend
   * makes, verbatim. Required, so no vendor session opens or restores
   * without it; packages/backends/src/claude.ts builds it (vendorSessionMeta).
   */
  sessionMeta: Record<string, unknown>;
  /**
   * Whether switching to `mode` needs the vendor session opened again,
   * because that mode's `_meta` differs from `sessionMeta`. Absent means
   * never. claude.ts derives it from the same vendorSessionMeta.
   */
  needsReopenFor?: (mode: SessionMode) => boolean;
  /** How long a workflow has to end after a Stop, before the vendor is ended (STOP_WORKFLOW_MS when absent). Injectable for tests. */
  stopWorkflowMs?: number;
  /**
   * The BackendFactory's signal, aborted when monad shuts down or the session
   * is closed before the factory has handed this backend back. Once it is aborted no vendor is
   * spawned, and the connection to one already spawned is closed, so the
   * request still waiting on it (initialize here, or the session/new,
   * session/load or session/set_mode the factory sends next) fails and the
   * backend is closed, which stops the process.
   */
  signal?: AbortSignal;
}

const HOW_LONG_TO_WAIT_FOR_EXIT_MS = 3000;

type VendorProcess = Subprocess<"pipe", "pipe", "inherit" | "ignore">;

function spawnVendor(
  options: Pick<AcpClientBackendOptions, "command" | "cwd" | "startIn" | "env" | "stderr"> & { detached?: boolean },
): VendorProcess {
  return Bun.spawn(options.command, {
    cwd: options.startIn ?? options.cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: options.stderr ?? "inherit",
    // monadd runs detached with no console on Windows, where every console
    // child would otherwise get a window of its own.
    windowsHide: true,
    detached: options.detached ?? false,
  });
}

/** Ends the process, with SIGKILL after a grace period, and waits until it is gone. */
async function endVendor(
  proc: VendorProcess,
  kill: (signal: "SIGTERM" | "SIGKILL") => void = (signal) => proc.kill(signal),
): Promise<void> {
  kill("SIGTERM");
  const killTimer = setTimeout(() => {
    kill("SIGKILL");
  }, HOW_LONG_TO_WAIT_FOR_EXIT_MS);
  try {
    await proc.exited;
  } finally {
    clearTimeout(killTimer);
  }
}

const INITIALIZE: InitializeRequest = {
  protocolVersion: PROTOCOL_VERSION,
  // M1: the agent performs its own file and shell operations in cwd;
  // monad exposes no client-side fs or terminal to it.
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
};

/**
 * Whether this account is one of the vendor's own company. claude-agent-acp says of each what it is: a plan or a key of
 * Anthropic's, another company that has its models, or a gateway. What it does not say, or monad does not know, is not taken
 * for its own.
 */
const isOfItsCompany = ({ _meta }: { _meta?: Record<string, unknown> | null }): boolean =>
  ["account", "api_key"].includes((_meta?.claudeCode as { kind?: string } | undefined)?.kind ?? "");

/**
 * Asks a vendor's agent, in a process of its own, whether it is signed in: ACP's `auth/status`, which costs no model
 * request and opens no login. Gives the vendor's word for it, or none where it has none, and whether whoever is signed in
 * talks to somebody else than the vendor's own company. The answer names the account too, and so may stderr: nothing but
 * these two leaves this function, not even into the log. Rejects when the process does not start, and when it ends, or
 * `signal` ends it, before it answered.
 *
 * The agent starts programs of its own for the answer (Claude Code, which starts the keychain's), and one of them can
 * hang. They end with it: it leads a process group for that, and on Windows, which has none, its tree is ended before
 * it can go alone.
 */
export async function askAuthStatus(
  options: Pick<AcpClientBackendOptions, "command" | "cwd" | "env"> & { signal: AbortSignal },
): Promise<SignInState> {
  options.signal.throwIfAborted();
  // Not on Windows: there it would have no console, and each program it starts a window.
  const proc = spawnVendor({ ...options, stderr: "ignore", detached: process.platform !== "win32" });
  const connection = client({ name: "monad-daemon" }).connect(ndJsonStream(fileSinkToWritable(proc.stdin), proc.stdout));
  const kill = (signal: "SIGTERM" | "SIGKILL") => signalTree(proc, signal);
  const stop = () => {
    kill("SIGTERM");
    connection.close();
  };
  options.signal.addEventListener("abort", stop, { once: true });
  try {
    const { agentCapabilities } = await connection.agent.request(methods.agent.initialize, INITIALIZE);
    if (!agentCapabilities?.auth?.status) {
      return {};
    }
    const { state, accounts = [] } = await connection.agent.request(methods.agent.auth.status, {});
    return { state, elsewhere: !accounts.some((account) => account.active && isOfItsCompany(account)) };
  } catch (error) {
    if (error instanceof RequestError) {
      return {};
    }
    throw error;
  } finally {
    options.signal.removeEventListener("abort", stop);
    const ended = endVendor(proc, kill);
    connection.close();
    await ended;
    kill("SIGKILL"); // What is left of its group did not end with it.
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The values a select option offers, its groups flattened; undefined for an option that is no select. */
function selectValues(option: SessionConfigOption): Array<{ value: string; name: string; description?: string }> | undefined {
  if (option.type !== "select") {
    return undefined;
  }
  return option.options.flatMap((entry) =>
    "group" in entry
      ? entry.options.map(({ value, name, description }) => ({ value, name, ...(description ? { description } : {}) }))
      : [{ value: entry.value, name: entry.name, ...(entry.description ? { description: entry.description } : {}) }],
  );
}

/**
 * ACP client side of the daemon: one spawned vendor agent subprocess per
 * session, stdio wrapped in ndJsonStream, driven through the SDK's stable
 * client() builder API.
 *
 * Session id rewriting happens here and only here (the engine never touches
 * ids): inbound session/update and session/request_permission are rewritten
 * vendor id -> monad id before they reach the engine, outbound
 * session/prompt and session/cancel are rewritten monad id -> vendor id.
 */
export class AcpClientBackend implements SessionBackend {
  private readonly options: AcpClientBackendOptions;
  private readonly proc: VendorProcess;
  private connection!: ClientConnection;
  private init!: InitializeResponse;
  private vendorSessionId?: string;
  /**
   * True while a vendor session/load runs. The vendor replays its own history
   * as session/update notifications during load; monad's event log already
   * holds that history, so replayed updates are dropped instead of appended
   * twice. Over stdio the load response arrives strictly after the replayed
   * notifications, so clearing the flag when load resolves is safe.
   */
  private restoring = false;
  /** Set by the first close(); settles once the vendor process has exited, and its programs are gone. */
  private closing?: Promise<void>;
  /** Aborts once the vendor process has exited. */
  private readonly exited = new AbortController();
  /** The program that the vendor process has started (AcpClientBackendOptions.program), and what else, as noteProgram saw them last. */
  private programs: Running[] = [];
  /** Settles once the vendor process has exited, and then those, also where nobody closes this. */
  private readonly gone: Promise<void>;
  /**
   * Mode ids the vendor offered in its last session/new or session/load
   * response (`modes.availableModes`), undefined when it offered none.
   */
  private offeredModes?: string[];
  /** The last current_mode_update the vendor sent, reset by setSessionMode. */
  private reportedModeId?: string;
  /** The monad mode the last successful setSessionMode applied. */
  private appliedMode?: SessionMode;
  /** True while a session/set_mode request is in flight. */
  private settingMode = false;
  /** The mode that holds: the one that monad set last, or that the vendor reported since. */
  private modeId?: string;
  /** Whether the log says last that the session plans: as this process began (AcpClientBackendOptions.plans), and by its own word since. */
  private plans: boolean;
  /**
   * The vendor's session config options (ACP's configOptions: model, effort and others), from its last
   * session/new, session/load, session/set_config_option or config_option_update.
   */
  private configOptions?: SessionConfigOption[];
  /** The model and effort the session keeps (applyOptions): set again before every prompt where the vendor left them. */
  private wantedOptions: { model?: string; effort?: string } = {};
  /** Whether monad set an effort in this vendor process, which stays there until another one is set. */
  private effortSet = false;
  /** What the vendor's option for ULTRACODE said before monad changed it in this process. */
  private ownUltracode?: string;
  /** Whether the vendor called one of WORKTREE_TOOLS. A refused call counts too: a card that says too much is not wrong. */
  private mayHaveLeftFolder = false;
  /**
   * There since Claude Code had a workflow, until it is idle (unfinished). Not only while one runs: one that fails at once is over before
   * the answer that started it, and Claude still says what came of it.
   */
  private workflow?: ReturnType<typeof Promise.withResolvers<void>>;
  /** Whether there was one at some time since the last message went out. */
  private hadWorkflow = false;
  /** Which pools of the account's plan are used up, as its vendor said last (AcpHarness.planPool). It is in no log. */
  private pools: PlanPools = new Map();
  /** What an error said last of a limit that is used up, until a model answers or an error has another word on it (namedLimit). */
  private named?: NamedLimit;

  private constructor(options: AcpClientBackendOptions, proc: VendorProcess) {
    this.options = options;
    this.plans = options.plans ?? false;
    this.proc = proc;
    const exited = () => {
      this.exited.abort();
      this.workflow?.reject(new Error(WORKFLOW_LOST));
      // One that a signal ended, its own crash or monad's SIGKILL, has told its programs nothing. claude-agent-acp does as it ends by itself.
      return endPrograms(this.programs, proc.signalCode === null, options.program ?? "");
    };
    this.gone = proc.exited.then(exited, exited);
  }

  /** Spawns the vendor agent, connects, and runs initialize. */
  static async start(options: AcpClientBackendOptions): Promise<AcpClientBackend> {
    options.signal?.throwIfAborted();
    const proc = spawnVendor(options);
    const backend = new AcpClientBackend(options, proc);
    const { writable, readable } = ndJsonStream(fileSinkToWritable(proc.stdin), proc.stdout);
    const noting = new TransformStream<AnyMessage, AnyMessage>({ transform: (message, out) => out.enqueue(withSent(message)) });
    const stream = { writable, readable: readable.pipeThrough(noting) };
    const app = client({ name: "monad-daemon" })
      .onNotification(methods.client.session.update, (ctx) => {
        backend.handleUpdate(ctx.params);
      })
      .onNotification(TOLD_ON_METHOD, (params: unknown) => (isRecord(params) && isRecord(params.message) ? params.message : {}), (ctx) => {
        backend.handleToldOn(ctx.params);
      })
      .onRequest(methods.client.session.requestPermission, (ctx) =>
        backend.handlePermission(ctx.params, ctx.signal),
      );
    const { planPool } = options.harness;
    if (planPool !== undefined) {
      // An error that comes after an update is judged after it: the SDK hands on one message at a time, and this waits for nothing.
      app.onNotification(QUOTA_UPDATE_METHOD, (params: unknown) => params, (ctx) => {
        backend.pools = planPools(ctx.params, backend.pools);
      });
    }
    backend.connection = app.connect(stream);
    options.signal?.addEventListener("abort", () => backend.disconnect(), { once: true });
    try {
      const { clientInfo } = options;
      backend.init = await backend.connection.agent.request(methods.agent.initialize, { ...INITIALIZE, ...(clientInfo && { clientInfo }) });
    } catch (error) {
      await backend.close().catch(() => {});
      throw error;
    }
    return backend;
  }

  get ended(): boolean {
    return this.exited.signal.aborted;
  }

  /** The vendor's initialize response, verbatim. */
  get initializeResponse(): InitializeResponse {
    return this.init;
  }

  /** The vendor-side session id, once session/new or session/load ran. */
  get agentSessionId(): string | undefined {
    return this.vendorSessionId;
  }

  supportsLoadSession(): boolean {
    return this.init.agentCapabilities?.loadSession === true;
  }

  /**
   * Creates a fresh vendor session in cwd and records its id through
   * hooks.setAgentSessionId for restore-on-restart. `mcpServers` becomes
   * part of the vendor's session fingerprint (decision record 0006 fact 3),
   * so the restore path must pass the identical array. `cwd` is another folder than the session's, for a trial before it.
   */
  async newSession(mcpServers: McpServer[] = [], cwd: string = this.options.cwd): Promise<string> {
    const response = await this.connection.agent.request(methods.agent.session.new, {
      cwd,
      mcpServers,
      _meta: this.options.sessionMeta,
    });
    this.vendorSessionId = response.sessionId;
    this.offeredModes = response.modes?.availableModes.map((mode) => mode.id);
    this.configOptions = response.configOptions ?? undefined;
    this.options.hooks.setAgentSessionId(response.sessionId);
    return response.sessionId;
  }

  /** Has the vendor forget its session, for one that was only a trial. */
  async deleteSession(): Promise<void> {
    await this.connection.agent.request(methods.agent.session.delete, { sessionId: this.requireVendorSessionId() });
    this.vendorSessionId = undefined;
  }

  /**
   * Restores an existing vendor session after a daemon restart. Replayed
   * updates the vendor streams during load are dropped (see `restoring`).
   * Throws if the vendor rejects the load; callers decide what a failed
   * restore means (packages/backends/src/claude.ts never degrades silently).
   */
  async loadSession(agentSessionId: string, mcpServers: McpServer[] = []): Promise<void> {
    this.restoring = true;
    try {
      const response = await this.connection.agent.request(methods.agent.session.load, {
        sessionId: agentSessionId,
        cwd: this.options.cwd,
        mcpServers,
        _meta: this.options.sessionMeta,
      });
      this.vendorSessionId = agentSessionId;
      this.offeredModes = response?.modes?.availableModes.map((mode) => mode.id);
      this.configOptions = response?.configOptions ?? undefined;
    } finally {
      this.restoring = false;
    }
  }

  /**
   * Applies a monad mode's vendor layer via session/set_mode, and fails
   * closed: it throws, rather than leave the session in whatever mode the
   * vendor started or resumed it in, when the vendor did not offer the mode
   * in its session/new or session/load response, when it rejects the
   * request, or when it reports a different mode while answering.
   *
   * Decision 0007 fact 4: a client-initiated set_mode returns an empty
   * response and emits no current_mode_update when it took; the empty
   * acknowledgment IS success, so nothing here waits for a notification.
   * claude-agent-acp 0.119.2 sends current_mode_update during the request
   * only when the mode in effect differs from the one asked for
   * (session-mode.js setSessionMode), and over stdio that notification is
   * handled before the response resolves, so it is checked afterwards.
   *
   * When monad is putting the session back after the vendor left it
   * (`options.leavingVendorModeId`), a report naming the mode being left is
   * tolerated: the adapter documents that a frame for one change can arrive
   * after a newer mode is recorded (session-mode.js modeReported), so it may
   * be stale, and failing closed would stop the vendor process in the middle
   * of the turn a human just approved. Any other mode still fails. Once the
   * set_mode succeeds, if the last report still names a mode the session may
   * not run in, that mode is returned rather than raised through
   * onVendorModeChange from inside this call: the engine first logs that it
   * set the mode again, then sets it again for that report within its
   * per-turn bound.
   */
  async setSessionMode(
    mode: SessionMode,
    options: SetSessionModeOptions = {},
  ): Promise<string | undefined> {
    this.requireVendorSessionId();
    if (this.needsReopenFor(mode)) {
      // The options this vendor session was opened with are not the ones
      // that mode gets; set_mode cannot change them (the engine reopens).
      throw new Error(
        `monad's ${mode} mode needs the vendor session opened again with other options; it cannot be switched in place`,
      );
    }
    const modeId = this.decides?.mode ?? this.options.harness.modes?.[mode];
    if (modeId === undefined) {
      throw new Error(`this vendor has no mode for monad's ${mode} mode`);
    }
    if (!this.offeredModes?.includes(modeId)) {
      const offered = this.offeredModes?.length ? this.offeredModes.join(", ") : "none";
      const message = `vendor does not offer mode "${modeId}" (offered: ${offered}), which monad's ${mode} mode needs; refusing to run the session in the vendor's own mode instead`;
      throw this.decides ? new CannotDecideError("harness", message) : new Error(message);
    }
    await this.setVendorMode(modeId, mode);
    this.mustBeIn(this.decides?.mode);
    const reported = this.reportedModeId;
    if (reported !== undefined && reported !== modeId && reported !== options.leavingVendorModeId) {
      throw new Error(
        `vendor reports mode "${reported}" after session/set_mode "${modeId}" for monad's ${mode} mode`,
      );
    }
    this.appliedMode = mode;
    // Only a report of the mode being left can still be disallowed here:
    // any other report but modeId threw above.
    return reported !== undefined && !this.modeAllowed(mode, reported) ? reported : undefined;
  }

  /** Sends session/set_mode, without a look at what came of it. */
  private async setVendorMode(modeId: string, mode: SessionMode): Promise<void> {
    this.reportedModeId = undefined;
    this.modeId = modeId;
    this.settingMode = true;
    try {
      await this.connection.agent.request(methods.agent.session.setMode, { sessionId: this.requireVendorSessionId(), modeId });
    } catch (error) {
      const message = `vendor session/set_mode "${modeId}" for monad's ${mode} mode failed: ${errorMessage(error)}`;
      // Without an answer its process ended, which says nothing of the mode.
      throw this.decides && error instanceof RequestError ? new CannotDecideError("harness", message) : new Error(message, { cause: error });
    } finally {
      this.settingMode = false;
    }
  }

  /**
   * Sets the model and effort a session keeps (decision record 0014) through the vendor's own config options
   * (ACP session/set_config_option), the model first, because the efforts a vendor offers are the model's.
   * Called after every start and restore, before any prompt. A value the vendor does not offer, or one it does not
   * take, throws SessionOptionError: the session never runs on another model without a word. An absent value
   * leaves the vendor's own, and gives back an effort that was set here before. The values are kept, and set again
   * before every prompt: the vendor can switch models on its own (after a refusal, or when its list of models
   * changes), and the model shown must be the one that runs.
   */
  async applyOptions(wanted: { model?: string; effort?: string }): Promise<void> {
    this.wantedOptions = wanted;
    if (wanted.model !== undefined) {
      await this.setOption("model", wanted.model);
    }
    const efforts = this.efforts();
    if (wanted.effort === ULTRACODE && !(this.mayHaveUltracode() && efforts.includes(ULTRACODE))) {
      const why = this.mayHaveUltracode() ? `the vendor does not offer effort "${ULTRACODE}" (offered: ${efforts.join(", ") || "none"})` : `this session cannot have effort "${ULTRACODE}"`;
      throw new SessionOptionError("effort", why);
    }
    const own = this.ownEffort();
    const effort = wanted.effort === ULTRACODE ? ULTRACODE_EFFORT : (wanted.effort ?? (own !== undefined && efforts.includes(own) ? own : undefined));
    if (effort !== undefined) {
      await this.setOption("effort", effort);
      this.effortSet = wanted.effort !== undefined;
    }
    await this.applyUltracode(wanted.effort);
  }

  /**
   * The vendor's own option for ULTRACODE is on for that effort alone. The person's settings can turn it on as well: that counts where
   * nobody chose an effort, and never where the session cannot have that one, since in most of those the model would be told to use a tool
   * that is not there.
   */
  private async applyUltracode(effort: string | undefined): Promise<void> {
    const now = this.configOptions?.find(({ id }) => id === this.options.harness.options.ultracode)?.currentValue;
    if (typeof now !== "string") {
      return; // Nothing has it, or not this model.
    }
    const value = effort === ULTRACODE ? "on" : effort !== undefined || !this.mayHaveUltracode() ? "off" : this.ownUltracode;
    if (value !== undefined && value !== now) {
      this.ownUltracode ??= now;
      await this.setOption("ultracode", value);
    }
  }

  private mayHaveUltracode(): boolean {
    return this.appliedMode !== undefined && this.options.hasUltracode?.(this.appliedMode) === true;
  }

  /** Sets one of the vendor's options, where it has another value, and throws SessionOptionError where it does not have this one then. */
  private async setOption(name: "model" | "effort" | "ultracode", value: string): Promise<void> {
    const refused = (message: string, cause?: ErrorOptions) => new SessionOptionError(name === "model" ? "model" : "effort", message, cause);
    const configId = this.options.harness.options[name];
    const option = this.configOptions?.find((candidate) => candidate.id === configId);
    const values = option && selectValues(option);
    if (configId === undefined || !option || !values?.some((offered) => offered.value === value)) {
      const offered = values?.map((entry) => entry.value).join(", ") || "none";
      throw refused(`the vendor does not offer ${name} "${value}" (offered: ${offered})`);
    }
    if (option.currentValue !== value) {
      let response: { configOptions?: SessionConfigOption[] | null };
      try {
        response = await this.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: this.requireVendorSessionId(),
          configId,
          value,
        });
      } catch (error) {
        if (!(error instanceof RequestError)) {
          throw error; // No answer: its process ended, and another model would not help.
        }
        throw refused(`the vendor refused ${name} "${value}": ${errorMessage(error)}`, { cause: error });
      }
      this.configOptions = response.configOptions ?? this.configOptions;
      if (name === "model") {
        this.noteOffer(); // The efforts of this model were not known before it ran.
      }
    }
    const now = this.configOptions?.find((candidate) => candidate.id === configId);
    if (now?.currentValue !== value) {
      throw refused(`the vendor did not take ${name} "${value}"`);
    }
  }

  /**
   * The efforts of the model that runs now, none where the vendor has no option for them. ULTRACODE is behind them where it has its own
   * option for that, whether or not this session can have it: the machine's list learns from every session, and who shows a session's own
   * takes it out (vendorHasUltracode).
   */
  private efforts(): string[] {
    const { effort, ultracode } = this.options.harness.options;
    const valuesOf = (id: string | undefined) => {
      const option = this.configOptions?.find((candidate) => candidate.id === id);
      return (option && selectValues(option))?.map(({ value }) => value) ?? [];
    };
    const efforts = valuesOf(effort);
    return efforts.includes(ULTRACODE_EFFORT) && valuesOf(ultracode).includes("on") ? [...efforts, ULTRACODE] : efforts;
  }

  /** The model that runs now, as the vendor's option names it. */
  private get model(): string | undefined {
    const model = this.configOptions?.find(({ id }) => id === this.options.harness.options.model)?.currentValue;
    return typeof model === "string" ? model : undefined;
  }

  /** The effort that a session without one of its own gets, or undefined where the vendor has that already. */
  private ownEffort(): string | undefined {
    const { effortOf, harness } = this.options;
    const { model } = this;
    return effortOf && model !== undefined ? effortOf(model) : this.effortSet ? harness.ownEffort : undefined;
  }

  /** The model and effort of the next prompt, which sets them before it goes out (applyOptions). */
  useOptions({ model, effort }: RunOptions): void {
    this.wantedOptions = { model, effort };
  }

  /** What the vendor offers now goes to the phone's list. */
  noteOffer(): void {
    const offer = this.offer();
    if (offer) {
      this.options.hooks.noteOffer?.(offer);
    }
  }

  /**
   * What the vendor offers of models and efforts, from its config options: the efforts of its current model alone.
   */
  offer(): BackendOffer | undefined {
    const { options: ids } = this.options.harness;
    const model = this.configOptions?.find((option) => option.id === ids.model);
    const models = model && selectValues(model);
    if (!model || !models) {
      return undefined;
    }
    const efforts = this.efforts();
    return {
      models: models.map((entry) => ({
        id: entry.value,
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(entry.value === model.currentValue ? { efforts } : {}),
      })),
    };
  }

  private get decides(): VendorDecides | undefined {
    return this.options.decides ? this.options.harness.decides : undefined;
  }

  /**
   * Throws where the vendor is to decide by itself and does not say itself that it is in `wanted`, both in its last report of a
   * mode, if there was one, and in the option that names the mode that holds. Its answer to set_mode is no proof: claude-agent-acp
   * 0.119.2 says that it is done, and takes a mode that lets edits through unjudged, for a model that has no automatic one.
   */
  private mustBeIn(wanted: string | undefined): void {
    const { decides } = this;
    if (!decides) {
      return;
    }
    const holds = this.configOptions?.find(({ id }) => id === decides.option)?.currentValue;
    const other = [this.reportedModeId ?? wanted, holds].find((mode) => mode !== wanted);
    if (other !== undefined || holds === undefined) {
      throw new CannotDecideError(other === decides.whenModelCannot ? "model" : "harness", `it reports mode "${String(other)}" after it was set to "${wanted}"`);
    }
  }

  /** See AcpClientBackendOptions.needsReopenFor. */
  needsReopenFor(mode: SessionMode): boolean {
    return this.options.needsReopenFor?.(mode) ?? false;
  }

  /** Forwards one prompt turn, rewriting monad id -> vendor id. */
  async prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    // Sends nothing while the vendor still has them; a value it no longer offers fails the turn, with its reason.
    await this.applyOptions(this.wantedOptions);
    const { decides } = this;
    this.mustBeIn(decides?.mode); // Another model can have taken the mode away.
    if (decides && this.plans) {
      // Only now, so that it is known that Claude can decide once a person approved the plan. A vendor that loads a session is
      // in no mode for planning, and tells the model that it may act.
      await this.setVendorMode(decides.planMode, "interactive");
      this.mustBeIn(decides.planMode);
    }
    this.noteProgram(); // Should the vendor's process crash from here on. Before the first message its program ends with its input.
    beforeSend(); // A cancel that came meanwhile too: the vendor had no turn to cancel, and the message must not follow it.
    if (this.plans && this.modeId !== undefined && this.modeId !== this.options.harness.decides?.planMode) {
      // This message tells the model that it may act, so the plan is over. The vendor does not report a mode that monad set, and
      // the log would go on saying that the session plans.
      this.plans = false;
      this.options.hooks.onUpdate({ sessionId: this.options.monadSessionId, update: { sessionUpdate: "current_mode_update", currentModeId: this.modeId } });
    }
    this.hadWorkflow = this.workflow !== undefined;
    this.pools = stillUsedUp(this.pools);
    const sent = this.connection.agent.request(methods.agent.session.prompt, {
      ...params,
      sessionId: this.requireVendorSessionId(),
    });
    const response = await sent.catch((error: unknown) => {
      const { name, planPool } = this.options.harness;
      const { model } = this;
      const failure = orLimit(error, name, usedUpPlan(this.pools, model, planPool) ?? stillNamed(error, this.named, model));
      this.named = namedLimit(failure, model, this.named);
      throw failure;
    });
    if (isOfAModel(response)) {
      this.named = undefined;
    }
    // Without what the agents of a workflow use from here on, and what Claude says of it afterwards. The answer to the next message has it, if
    // the workflow still runs then or was stopped, and none if it had ended (measured on 0.119.2).
    return this.hadWorkflow ? { ...response, _meta: { ...response._meta, [USAGE_PARTIAL_META_KEY]: true } } : response;
  }

  /** See SessionBackend.unfinished: Claude Code's answer says that a workflow was started, and its agents begin to work then. */
  unfinished(): Promise<void> | undefined {
    return this.workflow?.promise;
  }

  /** Cancels the in-flight turn (fire-and-forget notification per ACP), and the workflow that it lasts for (unfinished). */
  async cancel(): Promise<void> {
    if (!this.vendorSessionId) {
      return;
    }
    const { workflow } = this;
    if (workflow) {
      setTimeout(() => (this.workflow === workflow ? this.close() : undefined), this.options.stopWorkflowMs ?? STOP_WORKFLOW_MS).unref?.();
    }
    await this.connection.agent.notify(methods.agent.session.cancel, {
      sessionId: this.vendorSessionId,
    });
  }

  /**
   * Closes the connection and reaps the child (SIGKILL after a grace period),
   * and then the program that it started (endPrograms): whoever goes on in
   * the folder after this is alone in it. Together that is nine seconds at
   * most, and ten where the system's `ps` hangs, one second more for each
   * other session that closes at the same time then (PS_LIMIT_MS). On
   * Windows it waits for the child alone.
   * Every caller waits for all of it, not only the first:
   * the daemon's shutdown can find a session close still in progress, and
   * monadd exits right after it, taking the pending SIGKILL along.
   */
  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  private async stop(): Promise<void> {
    this.disconnect();
    await endVendor(this.proc);
    await this.gone;
  }

  /** Closes the connection, at which the vendor's process ends. So its program is looked for before. */
  private disconnect(): void {
    this.noteProgram();
    this.connection?.close();
  }

  /**
   * Keeps which programs the vendor's process has started: it can start another one while it runs. Once it has ended nobody can tell any
   * more, nor may anybody ask, since its number can be another's. Where it ends just now none are found, and those from before count.
   */
  private noteProgram(): void {
    if (this.options.program !== undefined && this.proc.exitCode === null && this.proc.signalCode === null) {
      const found = childrenOf(this.proc.pid);
      this.programs = found.length > 0 ? found : this.programs;
    }
  }

  private handleToldOn({ subtype, state, tasks }: Json): void {
    if (subtype === "background_tasks_changed" && Array.isArray(tasks) && tasks.some((task) => isRecord(task) && task.task_type === "local_workflow")) {
      this.hadWorkflow = true;
      this.workflow ??= this.beginWorkflow();
    } else if (subtype === "session_state_changed" && state === "idle") {
      this.workflow?.resolve();
      this.workflow = undefined;
    }
  }

  /**
   * Claude Code can end while its adapter goes on, which says so of an answer and otherwise nowhere, and a Stop comes to nothing then
   * (measured on 0.119.2). `session/status` does not tell: it is still "open" where Claude Code ended without an error. So the adapter is
   * asked for something that needs Claude Code (NO_OPTION), and ended too, and the next message starts both again.
   */
  private beginWorkflow(): NonNullable<AcpClientBackend["workflow"]> {
    const workflow = Promise.withResolvers<void>();
    const sessionId = this.requireVendorSessionId();
    const look = setInterval(() => {
      this.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: NO_OPTION, value: "" }).catch((error) => {
        const isGone = error instanceof RequestError && error.code !== INVALID_PARAMS;
        return isGone ? this.close() : undefined; // Of the adapter's own end monad hears otherwise.
      });
    }, LOOK_AT_CLAUDE_MS);
    look.unref?.();
    const over = () => clearInterval(look);
    workflow.promise.then(over, over); // Between two answers nobody else hears of its end.
    return workflow;
  }

  private handleUpdate(params: SessionNotification): void {
    const update = params.update;
    if (update.sessionUpdate === "current_mode_update") {
      this.reportedModeId = update.currentModeId;
      this.modeId = update.currentModeId;
    }
    if (update.sessionUpdate === "config_option_update") {
      this.configOptions = update.configOptions;
    }
    const { decides } = this;
    if (decides && this.settingMode && update.sessionUpdate === "agent_message_chunk") {
      return; // What it took in place of the mode, which monad does not let it keep (mustDecide).
    }
    // The history of a session that is loaded counts as well: it goes on in the worktree it was in.
    this.mayHaveLeftFolder ||= WORKTREE_TOOLS.includes(claudeCodeOf(update).toolName);
    if (this.restoring) {
      return;
    }
    if (update.sessionUpdate === "current_mode_update" && !this.settingMode) {
      this.plans = update.currentModeId === this.options.harness.decides?.planMode;
    }
    if (update.sessionUpdate === "config_option_update") {
      this.noteOffer(); // A vendor can change its list of models while it runs.
    }
    try {
      // Verbatim payload, monad's session id. available_commands_update and
      // usage_update pass through untouched like every other kind.
      this.options.hooks.onUpdate({ ...params, sessionId: this.options.monadSessionId });
    } finally {
      // A mode switch monad did not ask for (a human approving a plan with an
      // option that moves to auto, say): once monad has set the session's
      // mode, and outside its own set_mode (which checks reports itself), a
      // mode the session may not run in goes to the engine, which sets the
      // mode again. That happens even when the store could not append the
      // report: a failed write must not leave the vendor in that mode. The
      // store's error still reaches the SDK, which logs it.
      if (
        update.sessionUpdate === "current_mode_update" &&
        !this.settingMode &&
        this.appliedMode !== undefined &&
        !this.modeAllowed(this.appliedMode, update.currentModeId)
      ) {
        this.options.hooks.onVendorModeChange(update.currentModeId);
      }
      if (decides && update.sessionUpdate === "agent_message_chunk" && claudeCodeOf(update).kind === "informational") {
        const text = update.content.type === "text" ? update.content.text : "";
        if (text.includes(decides.noJudgement)) {
          this.options.hooks.onNoJudgement?.();
        }
      }
    }
  }

  /**
   * `signal` aborts when the vendor takes the request back (`$/cancel_request`) or its connection ends. The end of
   * its process counts too: a program it started can hold the vendor's stdout open after it.
   */
  private handlePermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const request = { ...withUnread(params), sessionId: this.options.monadSessionId, toolCall: withoutReadText(params.toolCall) };
    const { toolCall } = params;
    // A helper agent, which its call names, can have a worktree of its own.
    const isHelper = claudeCodeOf(toolCall).parentToolUseId !== undefined;
    if (isHelper || (this.mayHaveLeftFolder && !WORKTREE_TOOLS.includes(toolCall.name))) {
      request._meta = { ...request._meta, [WORKTREE_META_KEY]: true };
    }
    const { decides } = this;
    const back = decides && request.options.find(({ optionId }) => optionId === decides.planChoice);
    if (back) {
      // Of the plan's approval the one yes after which the vendor goes on as the person chose. It is for this plan.
      request.options = [{ ...back, kind: "allow_once" }, ...request.options.filter(({ kind }) => kind.startsWith("reject"))];
    } else if (!MAY_LAST.includes(toolCall.name)) {
      request.options = request.options.filter(({ kind }) => kind !== "allow_always");
    }
    return this.options.hooks.requestPermission(request, AbortSignal.any([signal, this.exited.signal]));
  }

  private modeAllowed(mode: SessionMode, vendorModeId: string): boolean {
    const { modes } = this.options.harness;
    return modes === undefined || vendorModeAllowed({ ...modes, interactive: this.decides?.mode ?? modes.interactive }, mode, vendorModeId);
  }

  private requireVendorSessionId(): string {
    if (!this.vendorSessionId) {
      throw new Error(
        "no vendor session established; call newSession() or loadSession() first",
      );
    }
    return this.vendorSessionId;
  }
}
