/**
 * Standalone fake ACP agent over stdio, modeled on the SDK's example agent
 * (dist/examples/agent.js in SDK 1.x; 2.x no longer publishes examples) but
 * built with the stable agent() builder API.
 * Tests spawn it as a subprocess: `bun fake-agent.ts [flags]`. No Claude
 * auth, no network, deterministic output.
 *
 * Per prompt it emits one agent_message_chunk echoing the prompt text, one
 * tool_call, and one tool_call_update. If the prompt text contains "perm" it
 * also issues one session/request_permission and reports the outcome in a
 * final agent_message_chunk.
 *
 * Vendor-ish behaviors mimicked for the adapter tests:
 * - an available_commands_update fires on session/new (spike fact: the real
 *   vendor sends one right after session/new, and monad must store it
 *   verbatim);
 * - session/load replays two session/update notifications before its
 *   response, like a vendor restoring context.
 *
 * MCP observability for the daemon tests: session/new and session/load
 * append { method, mcpServers, _meta } as one JSON line to
 * fake-agent-mcp.jsonl in the session cwd, so tests can assert exactly which
 * mcpServers entries the vendor was handed (including the empty array when
 * injection is skipped) and which session options rode along in _meta.
 *
 * Modes, like claude-agent-acp 0.117.1: session/new and session/load answer
 * with `modes` (currentModeId "auto", the five modes the real vendor
 * offers, less bypassPermissions when the request's `_meta` sets
 * claudeCode.options.allowDangerouslySkipPermissions to false), set_mode
 * rejects a mode the session does not offer, a plan approval offers options
 * built from the session's modes, and a client-initiated set_mode acks empty
 * with no current_mode_update. Every set_mode and every
 * prompt appends one JSON line to fake-agent-modes.jsonl in the session cwd,
 * so tests can assert which mode was asked for and that it came first.
 *
 * Flags:
 *   --no-load      advertise loadSession: false
 *   --fail-load    advertise loadSession: true but fail every session/load
 *   --no-mcp-http  do not advertise mcpCapabilities.http (daemon must skip
 *                  monad-checks injection)
 *   --hold=<method>[:<ms>]  answer <method> (initialize or session/load,
 *                  which records its call first) only after <ms>
 *                  milliseconds, or never without them: a vendor slow to
 *                  start, or one that hangs
 *   --ignore-sigterm  keep running on SIGTERM (POSIX), so only the SIGKILL
 *                  monad sends after its grace period stops the process
 *   --review      review behavior: on every prompt, call the run_checks
 *                  tool over the injected monad-checks http entry (real
 *                  fetch with the bearer header), then end the message with
 *                  a canned ReviewReport json block. A marker in a session's
 *                  first prompt (the review prompt carries the PR body)
 *                  changes that session's turns:
 *                  "fake-agent:exit-plan-once" asks to leave plan mode on the
 *                  first turn, the way claude-agent-acp 0.117.1 does
 *                  (ExitPlanMode, its real options); a reject ends that turn
 *                  "cancelled" with no agent text, as the real vendor does,
 *                  and later turns review normally.
 *                  "fake-agent:exit-plan-always" does that on every turn.
 *                  "fake-agent:exit-plan-dangling-fence" first writes a draft
 *                  report into a json fence it never closes, then asks to
 *                  leave plan mode; its later turns answer with only a
 *                  fenced report carrying another verdict.
 *                  "fake-agent:cancel-turn" ends every turn "cancelled" with
 *                  no text and no permission request.
 *   --modes=a,b    offer exactly these mode ids instead of the real five
 *   --no-modes     answer session/new and session/load without `modes`
 *   --refuse-mode=<id>  fail every session/set_mode to that mode
 *   --deaf-to=<id>  acknowledge a session/set_mode to that mode and stay in the one before
 *   --report-mode=<id>  answer every session/set_mode with a
 *                  current_mode_update naming <id> before the empty ack, the
 *                  way the real vendor reports a mode other than the one
 *                  asked for
 *   --refuse-mode-after=<n>  fail every session/set_mode after the first n
 *   --report-mode-after-set=<id>  a misbehaving vendor: a moment after
 *                  acknowledging every session/set_mode but the first, send
 *                  a current_mode_update naming <id>
 *   --stale-mode-reports=<n>  each of the first n session/set_mode calls
 *                  after a plan approval switched the session's mode
 *                  reports that mode again, with a current_mode_update
 *                  before the empty ack: the late frame claude-agent-acp
 *                  0.117.1 documents (session-mode.js modeReported: a frame
 *                  for one change can arrive after a newer mode is recorded)
 *   --turn-continues-ms=<n>  after a plan approval, the turn goes on for n
 *                  milliseconds before it ends
 *
 * Without --review, a prompt containing "fake-agent:plan-approval" plays a
 * plan the human approves: the session switches to plan (as after an
 * approved EnterPlanMode) and then asks to leave it with ExitPlanMode, whose
 * answer switches the session to the mode the chosen option names.
 *
 * A prompt containing "fake-agent:stop-reading" is never answered and blocks
 * the whole process, so nothing sent after it is read: a vendor that hangs
 * with its stdin open.
 *
 * A prompt containing "fake-agent:chunks=<n>" is answered with n more
 * agent_message_chunk updates after the echo, "w0 ", "w1 " and so on: a long
 * reply, for readers of the log that are cut while it is written.
 *
 * A prompt containing "fake-agent:workflow" is answered while a workflow runs, as claude-agent-acp tells on what Claude Code says of it.
 * It never ends, also not by a session/cancel: a Claude Code that hangs. With "fake-agent:workflow-stops" a session/cancel ends it.
 *
 * A prompt containing "fake-agent:fail=" and then a JSON object fails with that as its error: `code`, `message` and `data`. With
 * "fake-agent:quota=" and then a JSON array, on a line of its own, these are the pools of a `quota/status_update` before that.
 *
 * A prompt containing "fake-agent:answer=" and then a JSON object is answered with that alone: `stopReason`, and `_meta` with what it used.
 *
 * A prompt containing "fake-agent:until-cancel" waits for a session/cancel
 * and then ends the turn "cancelled"; "fake-agent:sleep=<ms>" waits that long
 * before it answers.
 *
 * A prompt containing "fake-agent:ask " and then a JSON array asks that many permission questions at once, each
 * entry an object: `toolCall` over the default one (an execute named Bash, its id "ask_1", "ask_2" and so on) and
 * `options` in place of allow, always and reject, `request` over the fields of the request itself. The turn ends once all are answered, each answer said as
 * "<toolCallId>: <optionId or cancelled>". With "fake-agent:withdraw=<ms>" the agent takes all of them back after
 * that long ($/cancel_request), as claude-agent-acp does when Claude Code aborts a tool call, and goes on, and with
 * "fake-agent:withdraw-at-file" it does so once a file named "withdraw" is in the session's folder;
 * "fake-agent:exit=<ms>" ends its process that long after it asked, and with "fake-agent:leave-child" a process that it
 * started, named in a message ("child <pid>"), holds its stdout for ten seconds more; "fake-agent:stop-after-denial" ends the turn
 * "cancelled" when an answer is no; "fake-agent:do-not-wait" ends the turn at once, as when a background task of Claude's
 * asks, and says the answers later; "fake-agent:ask-later=<ms>" does the same and asks only after that long, between turns.
 *
 * Config options, like claude-agent-acp 0.117.1 (session-config-options.js):
 * session/new and session/load answer with `configOptions`, a select "model"
 * (default, opus, sonnet, haiku; current "default") and a select "effort"
 * whose values are the current model's (haiku has none but "default").
 * session/set_config_option refuses a value the option does not offer, and
 * answers with every option. --no-config-options leaves them out;
 * --ignore-config-values answers set_config_option and keeps the old value.
 * --ultracode=<on or off> adds the effort "xhigh" and a select "ultracode" that says so in a new process, both not for haiku.
 * --exit-at-config=<value> ends the process when it is asked for that value.
 * --mode-option adds a select "mode" with the mode that holds, as claude-agent-acp has it. For haiku that is "acceptEdits"
 * where "auto" was set, which the answer to set_mode does not say: so did 0.119.2 for a model without an automatic mode.
 * A prompt containing "fake-agent:switch-model=<model>" switches the
 * session's model on the vendor's own, as the adapter can after a refusal or
 * a model-list refresh, and says so with config_option_update.
 * `availableModels` in the .claude/settings.json of the session's folder leaves
 * only those and "default", in every mode, as the adapter does.
 * --drop-model=<model> offers that one no more, and
 * "fake-agent:drop-model=<model>" drops it while the vendor runs, and says
 * so the same way.
 * "fake-agent:drop-effort" offers no effort any more, for any model: the
 * option is gone, as the adapter leaves it out for a model that has none.
 * "fake-agent:hold-next-config" reports the next option change in this
 * session but holds the response until session/cancel, or until a file named
 * "config" is in the session's folder.
 *
 *   --auth-status=<state>  advertise `auth.status` and answer auth/status with
 *                  that state. Like claude-agent-acp 0.117.1 it names the
 *                  account in the answer and in an auth/status_update before
 *                  it, and, unlike it, on stderr. "fails" answers with an
 *                  error that names it, "exits" ends the process instead.
 *                  --hold=auth/status answers late or never
 *   --auth-kind=<kind>  what the adapter says of that account in `_meta`:
 *                  "account" (without it) and "api_key" are Anthropic's own,
 *                  "external" and "gateway" lead to somebody else
 *   --auth-child   auth/status starts a program first, as claude-agent-acp
 *                  0.117.1 does ("claude auth status", and what that starts),
 *                  logged as "child" with its pid once it ignores SIGTERM.
 *                  It runs on for two minutes, also when this process ends
 *   --program=<ms> session/new and session/load start a program first, as
 *                  claude-agent-acp starts Claude Code, logged as "program"
 *                  with its pid. It ends <ms> milliseconds after a SIGTERM,
 *                  with "never" only after two minutes, and not because this
 *                  process is gone. As the adapter does, this process hands a
 *                  SIGTERM on and ends with code 0; a SIGKILL it cannot
 *   --log=<file>   append one JSON line per process start, auth/status,
 *                  session/new, session/load, session/set_config_option,
 *                  session/prompt and session/cancel to <file>, with the
 *                  pid, the folder and the names of the environment's
 *                  variables at the start: the daemon
 *                  tests read which vendor process saw what, also in a
 *                  session folder that is a git repository, and which
 *                  options a session was opened with.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agent,
  type AgentContext,
  methods,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

const noLoad = process.argv.includes("--no-load");
const failLoad = process.argv.includes("--fail-load");
const noMcpHttp = process.argv.includes("--no-mcp-http");
const reviewBehavior = process.argv.includes("--review");
const noModes = process.argv.includes("--no-modes");
const noConfigOptions = process.argv.includes("--no-config-options");
const ignoreConfigValues = process.argv.includes("--ignore-config-values");
const modeOption = process.argv.includes("--mode-option");

/** The value of a `--name=value` flag, or undefined when it is absent. */
function flagValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const offeredModeIds = (
  flagValue("modes") ?? "default,acceptEdits,plan,auto,bypassPermissions"
)
  .split(",")
  .filter(Boolean);
const refusedModeId = flagValue("refuse-mode");
const deafToModeId = flagValue("deaf-to");
const reportedModeId = flagValue("report-mode");
const refuseModeAfterFlag = flagValue("refuse-mode-after");
const refuseModeAfter = refuseModeAfterFlag === undefined ? undefined : Number(refuseModeAfterFlag);
const reportModeAfterSet = flagValue("report-mode-after-set");
const staleModeReports = Number(flagValue("stale-mode-reports") ?? "0");
const turnContinuesMs = Number(flagValue("turn-continues-ms") ?? "0");
let setModeCalls = 0;

const authStatus = flagValue("auth-status");
const authKind = flagValue("auth-kind") ?? "account";
/** The account that no part of monad may say. */
const ACCOUNT = "person@account.example";
const [heldMethod, heldForMs] = flagValue("hold")?.split(":") ?? [];
const logFile = flagValue("log");

/** For --log: one JSON line of what this process was asked. */
function log(entry: Record<string, unknown>): void {
  if (logFile === undefined) {
    return;
  }
  try {
    appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  } catch {
    // Logging must never break the protocol flow.
  }
}
log({ method: "start", cwd: process.cwd(), env: Object.keys(process.env).sort() });

const dropped = new Set([flagValue("drop-model")]);
/** The models that the settings of a session's folder leave, where they name any. */
function allowedModels(sessionId: string): string[] | undefined {
  const file = join(cwdBySession.get(sessionId) ?? "", ".claude", "settings.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { availableModels?: string[] }).availableModels : undefined;
}
const models = (sessionId: string) => {
  const allowed = allowedModels(sessionId);
  return ["default", "opus", "sonnet", "haiku"].filter(
    (model) => !dropped.has(model) && (model === "default" || (allowed?.includes(model) ?? true)),
  );
};
let noEffort = false;
const ultracodeAtFirst = flagValue("ultracode");
const efforts = (model: string) =>
  noEffort ? [] : model === "haiku" ? ["default"] : ["default", "low", "medium", "high", ...(ultracodeAtFirst === undefined ? [] : ["xhigh"])];
/** Each session's model and effort, and whether its ultracode is on. */
const configBySession = new Map<string, { model: string; effort: string; ultracode?: string }>();
const FIRST = { model: "default", effort: "default", ultracode: ultracodeAtFirst };
const ultracodes = (model: string) => (efforts(model).includes("xhigh") ? ["on", "off"] : []);

/** The `configOptions` of a session, as the real vendor shapes them. */
function configOptions(sessionId: string) {
  if (noConfigOptions) {
    return {};
  }
  const config = configBySession.get(sessionId) ?? FIRST;
  const mode = currentModeBySession.get(sessionId) ?? "auto";
  return {
    configOptions: [
      ...(modeOption
        ? [
            {
              id: "mode",
              name: "Mode",
              type: "select" as const,
              category: "mode" as const,
              currentValue: mode === "auto" && config.model === "haiku" ? "acceptEdits" : mode,
              options: (modeIdsBySession.get(sessionId) ?? []).map((value) => ({ value, name: value })),
            },
          ]
        : []),
      {
        id: "model",
        name: "Model",
        type: "select" as const,
        category: "model" as const,
        currentValue: config.model,
        options: models(sessionId).map((value) => ({ value, name: value === "default" ? "Default" : value[0]?.toUpperCase() + value.slice(1) })),
      },
      {
        id: "effort",
        name: "Effort",
        type: "select" as const,
        category: "thought_level" as const,
        currentValue: config.effort,
        options: efforts(config.model).map((value) => ({ value, name: value })),
      },
      {
        id: "ultracode",
        name: "Ultracode",
        type: "select" as const,
        category: "model_config" as const,
        currentValue: config.ultracode ?? "off",
        options: ultracodes(config.model).map((value) => ({ value, name: value })),
      },
    ].filter(({ id }) => (id !== "effort" || !noEffort) && (id !== "ultracode" || ultracodes(config.model).length > 0)),
  };
}

/** Sessions whose prompt or configuration request waits for session/cancel. */
const cancelWaiters = new Map<string, () => void>();
const holdNextConfig = new Set<string>();
/** Those whose workflow a session/cancel ends. */
const stoppable = new Set<string>();

/** For --hold: waits before answering `method`, forever when no time was given. */
async function holdIfAsked(method: string): Promise<void> {
  if (method !== heldMethod) {
    return;
  }
  await (heldForMs === undefined ? new Promise<never>(() => {}) : Bun.sleep(Number(heldForMs)));
}

if (process.argv.includes("--ignore-sigterm") && process.platform !== "win32") {
  process.on("SIGTERM", () => {});
}

const programEnds = flagValue("program");

/** For --program. */
async function startProgram(): Promise<void> {
  if (programEnds === undefined) {
    return;
  }
  const end = programEnds === "never" ? "" : `setTimeout(() => process.exit(), ${Number(programEnds)})`;
  const code = `process.on("SIGTERM", () => { ${end} }); console.log("ready"); setTimeout(() => process.exit(), 120_000)`;
  const program = Bun.spawn([process.execPath, "-e", code], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  await program.stdout.getReader().read(); // Before that a SIGTERM would end it.
  process.on("exit", () => program.kill("SIGTERM"));
  log({ method: "program", pid: program.pid });
}
if (programEnds !== undefined && !process.argv.includes("--ignore-sigterm")) {
  process.on("SIGTERM", () => process.exit(0));
}

/** For --stale-mode-reports: the mode a session's next set_mode calls report, and how many more do. */
const staleModeReportBySession = new Map<string, { modeId: string; left: number }>();

/**
 * The mode ids one session offers. Like claude-agent-acp 0.117.1, a session
 * opened with `_meta.claudeCode.options.allowDangerouslySkipPermissions:
 * false` offers no bypassPermissions (createSession's allowBypass).
 */
function modeIdsFor(meta: unknown): string[] {
  const options = (meta as { claudeCode?: { options?: Record<string, unknown> } } | null)
    ?.claudeCode?.options;
  return options?.allowDangerouslySkipPermissions === false
    ? offeredModeIds.filter((id) => id !== "bypassPermissions")
    : offeredModeIds;
}

/** The modes each session offers, set by its session/new or session/load. */
const modeIdsBySession = new Map<string, string[]>();

/** The `modes` field of a session/new or session/load response. */
function sessionModes(modeIds: string[]) {
  if (noModes) {
    return {};
  }
  return {
    modes: {
      currentModeId: "auto",
      availableModes: modeIds.map((id) => ({ id, name: id })),
    },
  };
}

/**
 * ExitPlanMode's options the way claude-agent-acp 0.117.1 builds them from
 * the session's modes (permissions/options/tools.js), in the order it sends
 * them (allow_once, then allow_always, then reject_once): leave plan mode for
 * default; for auto and bypassPermissions where offered, or for acceptEdits
 * when neither is; or keep planning.
 */
function exitPlanModeOptions(sessionId: string): PermissionOption[] {
  const modeIds = new Set(modeIdsBySession.get(sessionId) ?? []);
  const elevated = [
    { optionId: "exit-plan-auto", name: "Yes, and use auto mode", mode: "auto" },
    { optionId: "exit-plan-bypass", name: "Yes, and bypass permissions", mode: "bypassPermissions" },
  ].filter((option) => modeIds.has(option.mode));
  const always: PermissionOption[] =
    elevated.length > 0
      ? elevated.map(({ optionId, name }) => ({ optionId, name, kind: "allow_always" }))
      : [{ optionId: "exit-plan-accept-edits", name: "Yes, auto-accept edits", kind: "allow_always" }];
  return [
    { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
    ...always,
    { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
  ];
}

/** The mode each plan approval option switches to (permissions/effects.js). */
const EXIT_PLAN_OPTION_MODES: Record<string, string | undefined> = {
  "exit-plan-default": "default",
  "exit-plan-auto": "auto",
  "exit-plan-accept-edits": "acceptEdits",
  "exit-plan-bypass": "bypassPermissions",
};

/** Each session's current mode, as the fake last set or switched it. */
const currentModeBySession = new Map<string, string>();

/**
 * A switch the vendor makes itself: like the real adapter (session-mode.js
 * modeReported), a current_mode_update only when the mode changes.
 */
async function reportMode(cx: AgentContext, sessionId: string, modeId: string): Promise<void> {
  if (currentModeBySession.get(sessionId) === modeId) {
    return;
  }
  currentModeBySession.set(sessionId, modeId);
  await notifyUpdate(cx, sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId });
}

interface HttpMcpEntry {
  url: string;
  headers: Array<{ name: string; value: string }>;
}

/** The monad-checks http entry each session was handed, for --review. */
const mcpEntryBySession = new Map<string, HttpMcpEntry>();

/** Session cwds, so session/set_mode (which has no cwd) can be recorded. */
const cwdBySession = new Map<string, string>();

function rememberChecksEntry(sessionId: string, mcpServers: unknown): void {
  if (!Array.isArray(mcpServers)) {
    return;
  }
  const entry = mcpServers.find(
    (server): server is { type: string; name: string; url: string; headers: HttpMcpEntry["headers"] } =>
      typeof server === "object" &&
      server !== null &&
      (server as { type?: unknown }).type === "http" &&
      (server as { name?: unknown }).name === "monad-checks",
  );
  if (entry) {
    mcpEntryBySession.set(sessionId, { url: entry.url, headers: entry.headers ?? [] });
  }
}

/**
 * Calls run_checks through the injected entry the way the real vendor does:
 * an HTTP POST with the bearer header from session/new. The response may be
 * plain JSON or an SSE body (Streamable HTTP); both are handled.
 */
async function callRunChecks(entry: HttpMcpEntry): Promise<{ hasFailures?: boolean }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const header of entry.headers) {
    headers[header.name] = header.value;
  }
  const response = await fetch(entry.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "run_checks", arguments: {} },
    }),
  });
  if (!response.ok) {
    throw new Error(`run_checks POST failed with ${response.status}`);
  }
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const parsed: unknown = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text);
  const structured = (parsed as {
    result?: { structuredContent?: { hasFailures?: boolean } };
  }).result?.structuredContent;
  if (!structured) {
    throw new Error(`run_checks returned no structuredContent: ${text.slice(0, 200)}`);
  }
  return structured;
}

/**
 * The canned report the playbook integration test asserts against. Kept
 * stable on purpose; change it only together with that test.
 */
export const CANNED_REVIEW_REPORT = {
  summary: "Canned fake review: one anchorable finding, one unanchorable.",
  verdict: "comment",
  findings: [
    {
      path: "src/app.ts",
      line: 2,
      severity: "high",
      title: "Planted finding",
      body: "The fake agent flags this line.",
      suggestion: "const answer = 42;",
    },
    {
      path: "docs/missing.md",
      line: 99,
      severity: "low",
      title: "Unanchorable finding",
      body: "This path is not in the diff.",
    },
  ],
  checks_acknowledged: true,
} as const;

/**
 * The draft report "fake-agent:exit-plan-dangling-fence" leaves in an
 * unclosed json fence before asking to leave plan mode, and the different
 * verdict its follow-up turn answers with.
 */
const DANGLING_DRAFT_REPORT = {
  summary: "Draft the cancelled turn left in an unclosed fence.",
  verdict: "looks_good",
  findings: [],
  checks_acknowledged: true,
} as const;
const FOLLOW_UP_REPORT = {
  summary: "Report from the follow-up turn.",
  verdict: "needs_changes",
  findings: [],
  checks_acknowledged: true,
} as const;

type ReviewTurnBehavior =
  | "exit-plan-once"
  | "exit-plan-always"
  | "exit-plan-dangling-fence"
  | "cancel-turn";

/** Per-session turn behavior for --review, read from the session's first prompt. */
const reviewBehaviorBySession = new Map<string, ReviewTurnBehavior | undefined>();

/** Sessions that already asked to leave plan mode. */
const askedToExitPlan = new Set<string>();
let exitPlanAsks = 0;

function reviewBehaviorFor(sessionId: string, text: string): ReviewTurnBehavior | undefined {
  if (!reviewBehaviorBySession.has(sessionId)) {
    const behavior = (
      ["exit-plan-once", "exit-plan-always", "exit-plan-dangling-fence", "cancel-turn"] as const
    ).find((name) => text.includes(`fake-agent:${name}`));
    reviewBehaviorBySession.set(sessionId, behavior);
  }
  return reviewBehaviorBySession.get(sessionId);
}

/**
 * Asks to leave plan mode the way claude-agent-acp 0.117.1 does: an
 * ExitPlanMode tool_call, then session/request_permission with the options
 * the real vendor builds from the session's modes, in its order (the first
 * one is an allow). The real vendor
 * answers a "reject" by failing the tool call and ending the turn
 * "cancelled" with no agent text. An allow switches the session to the mode
 * its option names (permissions/effects.js) and reports it the way the
 * vendor reports a switch it made itself, with a current_mode_update; every
 * answer but a reject is also reported as text so a test sees it.
 */
async function askToExitPlanMode(
  cx: AgentContext,
  sessionId: string,
): Promise<"cancelled" | "end_turn"> {
  exitPlanAsks += 1;
  const toolCallId = `exit_plan_${exitPlanAsks}`;
  askedToExitPlan.add(sessionId);
  const meta = { claudeCode: { toolName: "ExitPlanMode" } };
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId,
    name: "ExitPlanMode",
    title: "Approve Plan",
    kind: "switch_mode",
    status: "pending",
    _meta: meta,
  });
  const permission = await cx.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: {
      toolCallId,
      name: "ExitPlanMode",
      title: "Approve Plan",
      kind: "switch_mode",
      status: "pending",
    },
    options: exitPlanModeOptions(sessionId),
  });
  const answer =
    permission.outcome.outcome === "selected" ? permission.outcome.optionId : "cancelled";
  if (answer === "reject") {
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "failed",
      rawOutput: "The user doesn't want to proceed with this tool use.",
      _meta: { claudeCode: { toolName: "ExitPlanMode", nonExecutionKind: "user-rejected" } },
    });
    return "cancelled";
  }
  const approvedMode = EXIT_PLAN_OPTION_MODES[answer];
  if (approvedMode !== undefined) {
    await reportMode(cx, sessionId, approvedMode);
    if (staleModeReports > 0) {
      staleModeReportBySession.set(sessionId, { modeId: approvedMode, left: staleModeReports });
    }
  }
  if (turnContinuesMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, turnContinuesMs));
  }
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `plan approval answered with ${answer}` },
  });
  return "end_turn";
}

async function runReviewTurn(
  cx: AgentContext,
  params: PromptRequest,
): Promise<"end_turn" | "cancelled"> {
  const sessionId = params.sessionId;
  const behavior = reviewBehaviorFor(sessionId, promptText(params));
  if (behavior === "cancel-turn") {
    return "cancelled";
  }
  if (behavior === "exit-plan-dangling-fence") {
    if (!askedToExitPlan.has(sessionId)) {
      await notifyUpdate(cx, sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Draft:\n\u0060\u0060\u0060json\n${JSON.stringify(DANGLING_DRAFT_REPORT, null, 2)}\n`,
        },
      });
      return askToExitPlanMode(cx, sessionId);
    }
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `\u0060\u0060\u0060json\n${JSON.stringify(FOLLOW_UP_REPORT, null, 2)}\n\u0060\u0060\u0060\n`,
      },
    });
    return "end_turn";
  }
  if (
    behavior === "exit-plan-always" ||
    (behavior === "exit-plan-once" && !askedToExitPlan.has(sessionId))
  ) {
    return askToExitPlanMode(cx, sessionId);
  }
  const entry = mcpEntryBySession.get(sessionId);
  if (!entry) {
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "run_checks failed: no monad-checks entry was injected" },
    });
    return "end_turn";
  }
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "review_checks_1",
    title: "mcp__monad-checks__run_checks",
    kind: "other",
    status: "pending",
    rawInput: {},
  });
  let summaryText: string;
  try {
    const results = await callRunChecks(entry);
    summaryText = `run_checks ok: hasFailures=${String(results.hasFailures ?? "unknown")}`;
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "review_checks_1",
      status: "completed",
      rawOutput: results,
    });
  } catch (error) {
    summaryText = `run_checks failed: ${error instanceof Error ? error.message : String(error)}`;
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "review_checks_1",
      status: "failed",
    });
  }
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `${summaryText}\n\nReview complete.\n\n` },
  });
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `\u0060\u0060\u0060json\n${JSON.stringify(CANNED_REVIEW_REPORT, null, 2)}\n\u0060\u0060\u0060\n`,
    },
  });
  return "end_turn";
}

/**
 * One JSON line per session/new or session/load, written into cwd. Never
 * writes into a git checkout (tests sometimes run the fake agent with a
 * real repo as cwd, and the recording must not leave droppings there); the
 * daemon MCP tests use plain temp-dir cwds, which are recorded.
 */
function recordMcpServers(cwd: string, method: string, mcpServers: unknown, meta: unknown): void {
  try {
    if (existsSync(join(cwd, ".git"))) {
      return;
    }
    appendFileSync(
      join(cwd, "fake-agent-mcp.jsonl"),
      `${JSON.stringify({ method, mcpServers: mcpServers ?? [], _meta: meta ?? null })}\n`,
    );
  } catch {
    // Recording must never break the protocol flow.
  }
}

/**
 * One JSON line per session/set_mode or session/prompt, written into the
 * session's cwd (same git-checkout guard as recordMcpServers). The backends
 * vendor-mode tests assert exactly which modeId the vendor was asked to
 * enter, and that it was asked before any prompt arrived.
 */
function recordCall(sessionId: string, method: string, modeId?: unknown): void {
  const cwd = cwdBySession.get(sessionId);
  if (!cwd) {
    return;
  }
  try {
    if (existsSync(join(cwd, ".git"))) {
      return;
    }
    appendFileSync(
      join(cwd, "fake-agent-modes.jsonl"),
      `${JSON.stringify({ method, sessionId, ...(modeId === undefined ? {} : { modeId }) })}\n`,
    );
  } catch {
    // Recording must never break the protocol flow.
  }
}

function promptText(params: PromptRequest): string {
  return params.prompt
    .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
    .join("");
}

async function notifyUpdate(
  cx: AgentContext,
  sessionId: string,
  update: SessionUpdate,
): Promise<void> {
  await cx.notify(methods.client.session.update, { sessionId, update });
}

interface Asked {
  toolCall?: Record<string, unknown>;
  options?: PermissionOption[];
  /** Fields of the request itself, beside the call and the options. */
  request?: Record<string, unknown>;
}

/** "fake-agent:ask [...]" (above). */
async function askQuestions(cx: AgentContext, sessionId: string, text: string): Promise<"end_turn" | "cancelled"> {
  const from = text.indexOf("[", text.indexOf("fake-agent:ask "));
  const questions = JSON.parse(text.slice(from, text.lastIndexOf("]") + 1)) as Asked[];
  const number = (name: string) => {
    const at = text.indexOf(`fake-agent:${name}=`);
    return at === -1 ? undefined : Number.parseInt(text.slice(at + name.length + 12), 10);
  };
  const [withdrawAfter, exitAfter, askAfter] = [number("withdraw"), number("exit"), number("ask-later")];
  const withdrawn = new AbortController();
  if (withdrawAfter !== undefined) {
    setTimeout(() => withdrawn.abort(), withdrawAfter);
  }
  if (text.includes("fake-agent:withdraw-at-file")) {
    const file = join(cwdBySession.get(sessionId) ?? "", "withdraw");
    const look = setInterval(() => {
      if (existsSync(file)) {
        clearInterval(look);
        withdrawn.abort();
      }
    }, 20);
  }
  if (text.includes("fake-agent:leave-child")) {
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10_000)"], { stdin: "ignore", stdout: "inherit", stderr: "ignore" });
    await notifyUpdate(cx, sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `child ${child.pid}` } });
  }
  if (exitAfter !== undefined) {
    setTimeout(() => process.exit(3), exitAfter);
  }
  const asking = Promise.all(
    questions.map(async ({ toolCall, options, request }, index) => {
      const toolCallId = `ask_${index + 1}`;
      const command = `echo ${index + 1}`;
      if (askAfter !== undefined) {
        await Bun.sleep(askAfter);
      }
      const { outcome } = await cx
        .request(
          methods.client.session.requestPermission,
          {
            sessionId,
            toolCall: { toolCallId, title: command, name: "Bash", kind: "execute", status: "pending", rawInput: { command }, ...toolCall },
            options: options ?? [
              { kind: "allow_once", name: "Yes", optionId: "allow" },
              { kind: "allow_always", name: "Yes, and don't ask again", optionId: "always" },
              { kind: "reject_once", name: "No", optionId: "reject" },
            ],
            ...request,
          },
          { cancellationSignal: withdrawn.signal, stopWaitingOnCancel: true },
        )
        .catch(() => ({ outcome: { outcome: "withdrawn" as const } }));
      return `${toolCallId}: ${outcome.outcome === "selected" ? outcome.optionId : outcome.outcome}`;
    }),
  );
  const said = asking.then(async (each) => {
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: each.join(", ") },
    });
    return each;
  });
  if (askAfter !== undefined || text.includes("fake-agent:do-not-wait")) {
    said.catch(() => {}); // Its connection can end first.
    return "end_turn";
  }
  const denied = (await said).some((answer) => answer.endsWith(": reject"));
  return denied && text.includes("fake-agent:stop-after-denial") ? "cancelled" : "end_turn";
}

async function runTurn(cx: AgentContext, params: PromptRequest): Promise<"end_turn" | "cancelled"> {
  const text = promptText(params);
  const sessionId = params.sessionId;
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `echo: ${text}` },
  });
  const chunks = Number(/fake-agent:chunks=(\d+)/.exec(text)?.[1] ?? 0);
  for (let index = 0; index < chunks; index += 1) {
    await notifyUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `w${index} ` },
    });
  }
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "call_1",
    title: "Reading project files",
    kind: "read",
    status: "pending",
    rawInput: { path: "README.md" },
  });
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    status: "completed",
    rawOutput: { content: "fake file content" },
  });
  if (text.includes("fake-agent:ask ")) {
    return await askQuestions(cx, sessionId, text);
  }
  if (!text.includes("perm")) {
    return "end_turn";
  }
  const permission = await cx.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: {
      toolCallId: "call_2",
      title: "Modifying a configuration file",
      kind: "edit",
      status: "pending",
      rawInput: { path: "config.json" },
    },
    options: [
      { kind: "allow_once", name: "Allow this change", optionId: "allow" },
      { kind: "reject_once", name: "Skip this change", optionId: "reject" },
    ],
  });
  const outcome =
    permission.outcome.outcome === "selected" ? permission.outcome.optionId : "cancelled";
  await notifyUpdate(cx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `permission outcome: ${outcome}` },
  });
  return "end_turn";
}

const sessions = new Set<string>();

const app = agent({ name: "fake-agent" })
  .onRequest(methods.agent.initialize, async () => {
    await holdIfAsked("initialize");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: !noLoad,
        // The real vendor advertises { http: true, sse: true } (spike 0a);
        // --no-mcp-http exercises the daemon's skip-injection path.
        ...(noMcpHttp ? {} : { mcpCapabilities: { http: true, sse: true } }),
        ...(authStatus === undefined ? {} : { auth: { status: {} } }),
      },
    };
  })
  .onRequest(methods.agent.auth.status, async (ctx) => {
    if (process.argv.includes("--auth-child")) {
      const code = "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => process.exit(), 120_000)";
      const child = Bun.spawn([process.execPath, "-e", code], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      await child.stdout.getReader().read(); // Before that a SIGTERM would end it.
      log({ method: "child", pid: child.pid });
    }
    log({ method: "auth/status" });
    console.error(`signed in as ${ACCOUNT}`);
    await holdIfAsked("auth/status");
    if (authStatus === undefined || authStatus === "fails") {
      throw RequestError.internalError(undefined, `cannot read the login of ${ACCOUNT}`);
    }
    if (authStatus === "exits") {
      process.exit(3);
    }
    const answer = { state: authStatus, accounts: [{ label: ACCOUNT, active: true, _meta: { claudeCode: { kind: authKind } } }] };
    await ctx.client.notify(methods.client.auth.statusUpdate, answer);
    return answer;
  })
  .onRequest(methods.agent.session.new, async (ctx) => {
    await startProgram();
    const sessionId = `fake-vendor-${crypto.randomUUID()}`;
    sessions.add(sessionId);
    cwdBySession.set(sessionId, ctx.params.cwd);
    rememberChecksEntry(sessionId, ctx.params.mcpServers);
    recordMcpServers(ctx.params.cwd, "session/new", ctx.params.mcpServers, ctx.params._meta);
    modeIdsBySession.set(sessionId, modeIdsFor(ctx.params._meta));
    currentModeBySession.set(sessionId, "auto");
    // The real vendor fires this right after session/new.
    await notifyUpdate(ctx.client, sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "compact", description: "Compact the conversation" }],
    });
    log({ method: "session/new", sessionId, options: ctx.params._meta?.claudeCode });
    return { sessionId, ...sessionModes(modeIdsBySession.get(sessionId) ?? []), ...configOptions(sessionId) };
  })
  .onRequest(methods.agent.session.load, async (ctx) => {
    if (failLoad || noLoad) {
      throw RequestError.internalError(undefined, "fake-agent: session/load failed");
    }
    await startProgram();
    const sessionId = ctx.params.sessionId;
    sessions.add(sessionId);
    cwdBySession.set(sessionId, ctx.params.cwd);
    rememberChecksEntry(sessionId, ctx.params.mcpServers);
    recordMcpServers(ctx.params.cwd, "session/load", ctx.params.mcpServers, ctx.params._meta);
    await holdIfAsked("session/load");
    modeIdsBySession.set(sessionId, modeIdsFor(ctx.params._meta));
    currentModeBySession.set(sessionId, "auto");
    // Vendor-side context replay: these must NOT be double-appended to
    // monad's event log (the adapter drops updates while restoring).
    await notifyUpdate(ctx.client, sessionId, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "replayed user message from before" },
    });
    await notifyUpdate(ctx.client, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "replayed agent reply from before" },
    });
    // A new process restores the transcript, not the model: the vendor's own default comes back.
    configBySession.delete(sessionId);
    log({ method: "session/load", sessionId, options: ctx.params._meta?.claudeCode });
    return { ...sessionModes(modeIdsBySession.get(sessionId) ?? []), ...configOptions(sessionId) };
  })
  .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
    const { sessionId, configId } = ctx.params;
    const value = "value" in ctx.params ? ctx.params.value : undefined;
    log({ method: "session/set_config_option", sessionId, configId, value });
    if (value !== undefined && value === flagValue("exit-at-config")) {
      process.exit(3);
    }
    const config = configBySession.get(sessionId) ?? FIRST;
    const offered = configId === "model" ? models(sessionId) : configId === "effort" ? efforts(config.model) : configId === "ultracode" ? ultracodes(config.model) : [];
    if (noConfigOptions || typeof value !== "string" || !offered.includes(value)) {
      throw RequestError.invalidParams(undefined, `Invalid value for ${configId}: ${String(value)}`);
    }
    if (ignoreConfigValues) {
      return configOptions(sessionId) as { configOptions: [] };
    }
    configBySession.set(
      sessionId,
      configId === "model" ? { ...config, model: value, effort: efforts(value).includes(config.effort) ? config.effort : "default" } : { ...config, [configId]: value },
    );
    const response = configOptions(sessionId);
    if (holdNextConfig.delete(sessionId) && response.configOptions) {
      // Be ready for the cancel before telling the client that the change is in progress.
      const cancelled = new Promise<void>((resolve) => cancelWaiters.set(sessionId, resolve));
      await notifyUpdate(ctx.client, sessionId, { sessionUpdate: "config_option_update", configOptions: response.configOptions });
      const file = join(cwdBySession.get(sessionId) ?? "", "config");
      const look = setInterval(() => existsSync(file) && cancelWaiters.get(sessionId)?.(), 20);
      await cancelled;
      clearInterval(look);
    }
    return response as { configOptions: [] };
  })
  .onRequest(methods.agent.session.setMode, async (ctx) => {
    const { sessionId, modeId } = ctx.params;
    recordCall(sessionId, "session/set_mode", modeId);
    if (noModes || !(modeIdsBySession.get(sessionId) ?? []).includes(modeId)) {
      // The real vendor's wording (session-mode.js selectMode).
      throw RequestError.invalidParams(undefined, `Mode ${modeId} is not available in this session`);
    }
    if (modeId === refusedModeId) {
      throw RequestError.internalError(undefined, `fake-agent: refusing mode ${modeId}`);
    }
    setModeCalls += 1;
    if (refuseModeAfter !== undefined && setModeCalls > refuseModeAfter) {
      throw RequestError.internalError(
        undefined,
        `fake-agent: refusing set_mode after the first ${refuseModeAfter}`,
      );
    }
    if (reportedModeId !== undefined) {
      await notifyUpdate(ctx.client, sessionId, {
        sessionUpdate: "current_mode_update",
        currentModeId: reportedModeId,
      });
    }
    const stale = staleModeReportBySession.get(sessionId);
    if (stale !== undefined) {
      stale.left -= 1;
      if (stale.left === 0) {
        staleModeReportBySession.delete(sessionId);
      }
      await notifyUpdate(ctx.client, sessionId, {
        sessionUpdate: "current_mode_update",
        currentModeId: stale.modeId,
      });
    }
    if (reportModeAfterSet !== undefined && setModeCalls > 1) {
      setTimeout(() => {
        void notifyUpdate(ctx.client, sessionId, {
          sessionUpdate: "current_mode_update",
          currentModeId: reportModeAfterSet,
        });
      }, 2);
    }
    // Client-initiated set_mode acks empty and emits no current_mode_update
    // when it took (decision 0007 fact 4); the real vendor does the same.
    if (modeId !== deafToModeId) {
      currentModeBySession.set(sessionId, modeId);
    }
    if (modeOption) {
      await notifyUpdate(ctx.client, sessionId, { sessionUpdate: "config_option_update", ...(configOptions(sessionId) as { configOptions: [] }) });
    }
    return {};
  })
  .onRequest(methods.agent.session.prompt, async (ctx) => {
    if (!sessions.has(ctx.params.sessionId)) {
      throw RequestError.invalidParams(undefined, `unknown session ${ctx.params.sessionId}`);
    }
    recordCall(ctx.params.sessionId, "session/prompt");
    const config = configBySession.get(ctx.params.sessionId);
    log({ method: "session/prompt", sessionId: ctx.params.sessionId, text: promptText(ctx.params), ...config });
    if (promptText(ctx.params).includes("fake-agent:hold-next-config")) {
      holdNextConfig.add(ctx.params.sessionId);
    }
    if (promptText(ctx.params).includes("fake-agent:drop-effort")) {
      noEffort = true;
      const { configOptions: options = [] } = configOptions(ctx.params.sessionId);
      await notifyUpdate(ctx.client, ctx.params.sessionId, { sessionUpdate: "config_option_update", configOptions: options });
    }
    const drop = /fake-agent:drop-model=([a-z]+)/.exec(promptText(ctx.params))?.[1];
    dropped.add(drop);
    const switchTo = drop ? "default" : /fake-agent:switch-model=([a-z]+)/.exec(promptText(ctx.params))?.[1];
    if (switchTo !== undefined && models(ctx.params.sessionId).includes(switchTo)) {
      configBySession.set(ctx.params.sessionId, { model: switchTo, effort: "default" });
      const { configOptions: options } = configOptions(ctx.params.sessionId);
      if (options !== undefined) {
        await notifyUpdate(ctx.client, ctx.params.sessionId, { sessionUpdate: "config_option_update", configOptions: options });
      }
    }
    const sleep = /fake-agent:sleep=(\d+)/.exec(promptText(ctx.params))?.[1];
    if (sleep !== undefined) {
      await Bun.sleep(Number(sleep));
    }
    const pools = /fake-agent:quota=(\[.*\])/.exec(promptText(ctx.params))?.[1];
    if (pools !== undefined) {
      await ctx.client.notify("quota/status_update", { pools: JSON.parse(pools) });
    }
    const failure = /fake-agent:fail=(\{.*\})/.exec(promptText(ctx.params))?.[1];
    if (failure !== undefined) {
      const { code, message, data } = JSON.parse(failure) as { code: number; message: string; data?: unknown };
      throw new RequestError(code, message, data);
    }
    const answer = /fake-agent:answer=(\{.*\})/.exec(promptText(ctx.params))?.[1];
    if (answer !== undefined) {
      return JSON.parse(answer) as PromptResponse;
    }
    if (promptText(ctx.params).includes("fake-agent:workflow")) {
      const message = { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "w1", task_type: "local_workflow" }] };
      await ctx.client.notify("_claude/sdkMessage", { sessionId: ctx.params.sessionId, message });
      if (promptText(ctx.params).includes("fake-agent:workflow-stops")) {
        stoppable.add(ctx.params.sessionId);
      }
    }
    if (promptText(ctx.params).includes("fake-agent:until-cancel")) {
      await notifyUpdate(ctx.client, ctx.params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working until cancelled" },
      });
      await new Promise<void>((resolve) => cancelWaiters.set(ctx.params.sessionId, resolve));
      return { stopReason: "cancelled" as const };
    }
    if (promptText(ctx.params).includes("fake-agent:stop-reading")) {
      Bun.sleepSync(60_000);
    }
    if (reviewBehavior) {
      return { stopReason: await runReviewTurn(ctx.client, ctx.params) };
    }
    if (promptText(ctx.params).includes("fake-agent:plan-approval")) {
      await reportMode(ctx.client, ctx.params.sessionId, "plan");
      return { stopReason: await askToExitPlanMode(ctx.client, ctx.params.sessionId) };
    }
    return { stopReason: await runTurn(ctx.client, ctx.params) };
  })
  .onNotification(methods.agent.session.cancel, async (ctx) => {
    log({ method: "session/cancel", sessionId: ctx.params.sessionId });
    if (stoppable.delete(ctx.params.sessionId)) {
      const message = { type: "system", subtype: "session_state_changed", state: "idle" };
      await ctx.client.notify("_claude/sdkMessage", { sessionId: ctx.params.sessionId, message });
    }
    // Most turns here are short; one that waits for a cancel ends now.
    cancelWaiters.get(ctx.params.sessionId)?.();
    cancelWaiters.delete(ctx.params.sessionId);
  });

// Bun-native stdio wiring: stdin as a web ReadableStream, stdout through a
// FileSink wrapped into a WritableStream (same shape decision record 0005
// requires on the client side).
const sink = Bun.stdout.writer();
const output = new WritableStream<Uint8Array>({
  write(chunk) {
    sink.write(chunk);
    sink.flush();
  },
  close() {
    sink.end();
  },
});
const connection = app.connect(ndJsonStream(output, Bun.stdin.stream()));
await connection.closed;
