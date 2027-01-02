import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type ContentBlock,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type {
  ActiveBackend,
  Attachment,
  AttachmentRef,
  BackendId,
  ErrorPayload,
  EventKind,
  EventRecord,
  Handover,
  HandoverAi,
  HeldFor,
  OptionRefusedPayload,
  OptionsChangedPayload,
  Permissions,
  PermissionsChangedPayload,
  PermissionsReason,
  PermissionsRefusal,
  ReachedLimit,
  SessionId,
  SessionMode,
  SessionPr,
  SessionRecord,
  TrustLevel,
  Turn,
  Unasked,
  Unsent,
} from "@aaroncx/protocol";
import { changedSince, plannedCommands, type ProjectState, projectState, type RefusalOf } from "@aaroncx/checks";
import {
  CUT_OFF_META_KEY,
  DECIDED_BY_META_KEY,
  deviceLabel,
  modelInId,
  PROMPT_DEVICE_META_KEY,
  PROMPT_ID_META_KEY,
  parseBackendId,
  QUESTION_KEY_META_KEY,
  QUEUE_MAX,
  ULTRACODE,
  ULTRACODE_EFFORT,
} from "@aaroncx/protocol";
import { Attachments, attachmentLink, isNamedAfterFile, isTooLarge } from "./attachments.ts";
import { checksBinding } from "./checks-binding.ts";
import {
  type ContainmentHost,
  containmentOf,
  lexicalPath,
  resolvePhysicalPath,
} from "./containment.ts";
import { isClaudeCode, onlyTalks, whyNoSession, whyNotThisModel } from "./gated-harness.ts";
import { didMeanwhile, hasMessages, logForLoop, ownPart, promptsLetOut, type Reader, recordFor, withHandover } from "./handovers.ts";
import { aiOf, type NextAi } from "./next-tables.ts";
import { monadStateDir } from "./paths.ts";
import {
  asksAgain,
  onlyFromThePhone,
  PERMISSIONS_END_MS,
  type PermissionsFacts,
  type PermissionsJudge,
  PermissionsRefusedError,
  SENDER_MAY_NOT,
  stopsAsking,
  whyItAsks,
} from "./permissions.ts";
import {
  type Answerer,
  type AnswerResult,
  type ChecksPlan,
  checksNeedLeave,
  editedExecAllowlistInputs,
  execAllowlistFromManifest,
  fixExecAllowlist,
  ModeAwarePermissionPolicy,
  type OpenQuestion,
  type PermissionClient,
  type PermissionPolicy,
  type PermissionPolicyHooks,
  type SettledQuestion,
} from "./policy.ts";
import {
  BackendChangedError,
  LOG_READ_BATCH,
  type LoggedEvent,
  PermissionsMovedError,
  type PermissionsRow,
  type RunEnd,
  type Runner,
  type RunOptions,
  type SessionRun,
  type SessionStore,
} from "./store.ts";
import {
  asSentence,
  atItsLimit,
  bringsBack,
  callsWithoutEnd,
  clauseOf,
  comesBack,
  goesOn,
  hasNoRoom,
  hasPicture,
  type Names,
  namesIn,
  nobodyCould,
  nobodyMay,
  onlyRegistered,
  saidInChat,
  shouldWorkAgain,
  standsInHere,
  toGoBack,
  whyPassedOver,
} from "./takeover.ts";
import { shortensUnsaid, turnOf } from "./usage.ts";
import { beginsWithCommand, commandRefusal, refusesCommand, withoutRefusedCommands } from "./vendor-commands.ts";
import { ensureFixBranch, fixBranchName, readFileAtRef, worktreesRoot } from "./worktree.ts";
import { messageSha256, type QueueEntry } from "./writing-tables.ts";

/**
 * JSON-RPC error code returned when a prompt is already in flight.
 *
 * Deliberately NOT -32000: the SDK's RequestError.authRequired() uses -32000,
 * and clients must be able to tell "log in to the vendor" apart from "wait
 * for the current turn" by code alone.
 */
export const PROMPT_IN_FLIGHT_ERROR_CODE = -32001;

/** JSON-RPC's own code for a request whose content is refused. */
const INVALID_PARAMS_ERROR_CODE = -32602;

/** How long a vendor process may sit without a turn before it is ended (SessionManagerOptions.idleEndMs). */
export const IDLE_END_MS = 30 * 60 * 1000;

/**
 * Why a phone's message, the queue it would go to, another provider or a return to the first AI was refused (SessionManager.submit,
 * withdraw, setOptions, goBack). The code is the app API's for it (decision record 0014).
 */
export class SessionWriteError extends Error {
  constructor(
    readonly code:
      | "session_closed"
      | "queue_full"
      | "prompt_id_reused"
      | "attachment_missing"
      | "message_too_large"
      | "not_queued"
      | "command_refused"
      | "agreement_needed"
      | "turn_running"
      | "permissions_changed",
    message: string,
  ) {
    super(message);
    this.name = "SessionWriteError";
  }
}

/**
 * A model or effort that a session asks for and its backend does not offer: thrown by the backend while it starts, or
 * before a prompt goes to the vendor, so that the session never runs on another one without a word.
 */
export class SessionOptionError extends Error {
  constructor(
    readonly option: "model" | "effort",
    message: string,
    /** The vendor's own error, as the cause. */
    more?: ErrorOptions,
  ) {
    super(message, more);
    this.name = "SessionOptionError";
  }
}

/**
 * A vendor that does not decide by itself as it was asked to (decision record 0018): thrown by the backend as it starts, or
 * before a prompt goes to the vendor. Its word that it took the mode is never enough. `why` is the reason for the log:
 * `model`, the model has no such mode, or `harness`, anything else.
 */
export class CannotDecideError extends Error {
  constructor(
    readonly why: "model" | "harness",
    message: string,
  ) {
    super(message);
    this.name = "CannotDecideError";
  }
}

/**
 * The project's settings hold rules of what the agent may not do, and the file cannot be read: thrown by the backend
 * while it starts, because without them it would do what they forbid. The message names the file.
 */
export class ProjectRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectRulesError";
  }
}

/**
 * A backend that cannot run as it is set up on this computer now: thrown as it starts, as it hears what to run on, or for a
 * message that it let out and that its vendor never had. The message is for the person there, and can name files and
 * addresses. `shown` is what the session's log says, which phones read. `option` is what another choice of would help, if
 * anything.
 */
export class BackendSetupError extends Error {
  constructor(
    message: string,
    readonly shown: string,
    readonly option?: "model",
  ) {
    super(message);
    this.name = "BackendSetupError";
  }
}

/**
 * The chat is too long for the model of monad's own loop, and that has none of it: the loop saw so before it sent anything, or the server
 * refused the first request. In a chat of the loop's own that is an error like every other. Where it goes on for another AI at a limit, the
 * next one of the list may have more room.
 */
export class NoRoomError extends Error {}

/**
 * The account of a vendor has reached a limit, as of a session or a week: thrown by a backend in place of the vendor's own error.
 * Whoever sent the message gets its code, its words and its data and nothing else, so these are what the backend would say without
 * this class. `until` is when the account can go on, in ISO 8601, and absent where the vendor did not say so or named a time that
 * cannot be.
 */
export class LimitReachedError extends RequestError {
  /**
   * What the backend has to say of the commands of this answer, in place of saying it itself (BackendHooks.onError): only the engine knows
   * what becomes of the AI now. `stays` is so where the session stays with it as it is. `ends` is what is left of that, if anything, where
   * monad ends it, for another one that goes on or because of a Stop.
   */
  leftBehind?: { stays: ErrorPayload; ends?: ErrorPayload };
  /** Where it ends the turn, what the event says beside the words (ErrorPayload.limit). Only the engine knows why nobody goes on. */
  ended?: ReachedLimit;

  constructor(
    code: number,
    message: string,
    data: unknown,
    readonly until?: string,
  ) {
    super(code, message, data);
    this.name = "LimitReachedError";
  }
}

/** Why a message is kept back (SessionManager.keepsBack): what is so now, or once a switch to fix mode that runs has ended. */
interface KeptBack {
  /**
   * `over`: its turn was cancelled or its session closed, or its device was revoked. `ending`: monadd stops. `notWritable`:
   * the daemon's gate holds it. `notSigned`: it needs a signature and has none. `notSignedForThis`: not a person says yes in
   * the session, and its signature did not cover that, or its phone may not choose it (decision record 0018). `switchFailed`:
   * a switch of the mode failed, which stopped the vendor before that had it.
   */
  why: "over" | "ending" | "notWritable" | "notSigned" | "notSignedForThis" | "switchFailed";
  /** With `notSignedForThis`: who says yes there. */
  now?: Unasked;
  switching?: boolean;
}

function whyNotSent({ why, switching, now }: KeptBack): string {
  switch (why) {
    case "over":
      return "The message was not sent: its turn was cancelled first.";
    case "ending":
      return "monad stopped before the message was sent.";
    case "notWritable":
      // Every reason of the gate's is in it, since the gate names none.
      return switching
        ? "Somebody at the computer is switching this session to fix mode, where a phone cannot write to it. So the message was not sent."
        : "When the message was about to be sent, a phone could not write to this session any more: its folder changed or was taken off the list, its mode was changed at the computer, or monad could not check it. So the message was not sent.";
    case "notSigned":
      return `Somebody at the computer ${switching ? "is switching this session to fix mode" : "switched this session to fix mode before the message was sent"}. There a message needs a signature, and this one has none. So it was not sent.`;
    case "notSignedForThis":
      return `As the message was about to be sent, ${now === "auto" ? "Claude decided by itself" : "nothing asked"} in this session, and it was not signed for that by a phone that the computer allows it. So it was not sent.`;
    case "switchFailed":
      return "The message was not sent while the mode of this session was being switched.";
  }
}

/** What the log says once of a message that waits in front of the others because not a person says yes in the session (LiveSession.told). */
const waitsUntilAsked = (now: Unasked): string =>
  `A message waits: ${now === "auto" ? "Claude decides by itself" : "nothing asks"} in this session, and it was not signed for that by a phone that the computer allows it. It goes out once this session asks again. Or take it back and send it again. What was sent after it waits behind it.`;

/** The same of the first message of a session that somebody stopped while its agent still started (SessionManager.submit). */
const STOPPED_FIRST = "This session was stopped before its first message was sent. So that waits: send a message, and both are sent. Or take it back.";

/** What the queue behind a message that is kept back waits for besides a person's message (LiveSession.heldFor). */
function waitsFor(kept: KeptBack | undefined): "switch" | "asking" | undefined {
  return kept?.switching ? "switch" : kept?.why === "notSignedForThis" ? "asking" : undefined;
}

/**
 * A message that no vendor got, for a reason of monad's. That it waits is said only where it does
 * (SessionManager.putBack).
 */
class NotSentError extends Error {
  constructor(readonly kept: KeptBack) {
    super(whyNotSent(kept));
  }
}

/** Why a message of a phone waits again, at the front of the queue (SessionManager.putBack). */
type KeptError = SessionOptionError | BackendSetupError | NotSentError;

/** What a backend said it offers: its models, each with its efforts where they are known. */
export interface BackendOffer {
  models: Array<{ id: string; name: string; description?: string; efforts?: string[] }>;
}

/** A message from a phone (decision record 0014): its id, of the phone's making, its text, and the device. */
export interface SubmittedPrompt {
  promptId: string;
  text: string;
  /** Its pictures and files (attachments.ts). Absent without any. */
  attachments?: Attachment[];
  deviceId?: string;
  /**
   * Whether the device signed it. Where messages are signed (SessionManager.signsMessages), only a signed one is a
   * person's decision about a held queue, and one that waits unsigned never starts.
   */
  signed?: boolean;
  /** The message that the session was started with: one that somebody stopped while its agent still started waits. */
  first?: boolean;
  /**
   * The words of a person who just denied a question of the running turn: what they want instead. An agent may end
   * the turn over the denial, and then this goes on, where a queue would wait for a person after such a turn.
   */
  withDenial?: boolean;
  /**
   * Who was to say yes in the session, as the person who signed this saw it (decision record 0018). Absent is ask. Where
   * the session is freer than that, the message does not go out. Of one without a signature, and of words with a denial,
   * whose signature covers the question and no more, it counts as ask whatever it says.
   */
  permissions?: Permissions;
}

/** Who says yes in a session, for a list and a screen (SessionManager.permissionsOf). */
export interface PermissionsState {
  permissions: Permissions;
  /** The device that chose it. */
  deviceId?: string;
  /** When it ends without another message: absent while an answer runs, and where another monadd says yes. */
  until?: string;
}

/**
 * What the daemon says of a message about to go to the vendor (SessionManager.gateQueue): it starts; the queue holds
 * (until a person sends or takes back something); or it is taken back and never runs (its device was revoked).
 */
export type QueueVerdict = "start" | "hold" | "withdraw";

/** What became of a message: it started a turn, waits in the queue, or was taken back before (a repeat of it). */
export interface SubmitResult {
  state: "started" | "queued" | "withdrawn";
}

/** What a session's log says of why it did not run. Of its setup the words are in monadd's own log alone. */
function loggedMessage(id: SessionId, error: unknown): string {
  if (!(error instanceof BackendSetupError)) {
    return errorMessage(error);
  }
  console.error(`monadd: session ${id} does not run: ${error.message}`);
  return error.shown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A monad client attached to a session: it receives every appended event
 * live and can answer permission requests.
 */
export interface SessionClient extends PermissionClient {
  onEvent(event: EventRecord): void;
}

/**
 * What changed about a session, for an observer of every session
 * (SessionManager.observe): an event appended to its log, or a change of its
 * record or of its open questions that appends nothing.
 */
export type SessionChange =
  | { sessionId: SessionId; kind: "event"; event: EventRecord }
  | { sessionId: SessionId; kind: "status" | "mode" | "title" | "marks" | "questions" | "queue" };

/** What happened to a question (SessionManager.observeQuestions): it waits for a person now, or it is settled. */
export type QuestionChange = { asked: OpenQuestion } | { settled: SettledQuestion };

/**
 * A reader of one session's log that is never a client (SessionManager.watch):
 * it is not asked questions, not handed held ones, and never the most recently
 * active one. It outlives the session's backend and its close.
 */
export interface SessionWatch {
  /** The newest event when the watch began. The listener gets every event after it, as each is appended. */
  readonly through: number;
  /**
   * The events after the number the watch asked for, up to `through`, oldest
   * first, read from the log in batches as they are asked for: nothing changes
   * them, so a slow reader holds no copy of a long log.
   */
  backlog(batchSize?: number): IterableIterator<LoggedEvent[]>;
  /** Stops the listener. */
  close(): void;
}

/**
 * The mark of a company's own address (Receiver.mark). That one is public, so nothing has to hide it, and the engine can
 * tell it from every address that somebody put into the settings.
 */
export const COMPANY_MARK = "company";
/**
 * The same for the addresses that model servers have on every computer by themselves, by the name of the provider. In the form
 * of the owner's servers, because that is what an app expects of any that is no company.
 */
const HERE = {
  ollama: { mark: "6f6c6c616d610000", name: "Ollama" },
  "lm-studio": { mark: "6c6d73747564696f", name: "LM Studio" },
  "llama-cpp": { mark: "6c6c616d61637070", name: "llama.cpp" },
  "llama-cpp-2": { mark: "6c6c616d63707032", name: "llama.cpp" },
  vllm: { mark: "766c6c6d00000000", name: "vLLM" },
} as const;
export type HereProvider = keyof typeof HERE;
export const hereMark = (provider: HereProvider): string => HERE[provider].mark;
export const OLLAMA_MARK = hereMark("ollama");

/** What a mark of such an address belongs to. */
const serverHere = (mark: string | undefined): string | undefined => Object.values(HERE).find((server) => server.mark === mark)?.name;

/** Who gets a chat on one backend id, as it is set up at this moment (decision record 0017). */
export interface Receiver {
  /** Stands for the address: the same for the same server, also after a restart. COMPANY_MARK and those of HERE are fixed. */
  mark: string;
  /** What a person is told of it, and agrees to word for word. */
  ask: string;
}

/**
 * What the engine needs from a backend. packages/backends implements this
 * around a spawned vendor ACP agent.
 */
export interface SessionBackend {
  /**
   * What the next prompt runs on. Called before every prompt and never during one, with the options that the session
   * had as the prompt went into its log. The backend's kind is always the one it was started with. monad's own loop looks
   * up the address and the key of the model each time, and throws where it has none (BackendSetupError).
   * Optional: absent means a backend that has nothing to choose.
   */
  useOptions?(options: RunOptions): void;
  /** Whether its process is gone: the next prompt starts another backend. Absent for one without a process. */
  readonly ended?: boolean;
  /**
   * Runs one turn. `beforeSend` decides whether the message may still go out, and throws when it may not. Every backend
   * calls it in the very step in which the message leaves for the vendor or the model, behind all that it waits for first
   * and for each try, and when it throws it sends nothing and fails the turn. A check before this call is too old: setting
   * a model, for one, can take any time. `outdated` says that the settings are not the ones that useOptions read: the
   * message is then not sent, and the backend hears again what to run on and is asked for the turn once more.
   *
   * `nobodyHasIt` is for monad's own loop, which also asks where no model gets the message: before its server only counts the text, and where
   * it saw that the server does not get the chat, for which it then fails the turn. The message counts as sent all the same, as one that a
   * server did not answer. Only where the loop was to go on for another AI at a limit, that one has the chat still, and the next of the list
   * is tried.
   */
  prompt(params: PromptRequest, beforeSend: (outdated?: boolean, nobodyHasIt?: boolean) => void): Promise<PromptResponse>;
  /**
   * What the vendor still works on for the answers that it has given: settles once it has nothing more to do or to say, and rejects when
   * it goes away before. Undefined where there is nothing. Asked as an answer is there, whose turn lasts as long (SessionManager.outlast).
   * Optional: absent for a backend that has done all when it answers.
   */
  unfinished?(): Promise<void> | undefined;
  cancel(): Promise<void>;
  close(): Promise<void>;
  /**
   * Applies a monad session mode's vendor layer (review => plan mode, fix
   * and interactive => default; decision 0007). Throws when the vendor
   * cannot be put in that mode; the manager then stops the backend rather
   * than let it run on in its previous mode. Optional: backends without
   * vendor modes simply do not implement it. Resolves to a vendor mode id
   * only when monad is putting the session back
   * (SetSessionModeOptions.leavingVendorModeId) and the vendor's last report
   * still names a mode the session does not allow; otherwise undefined.
   */
  setSessionMode?(mode: SessionMode, options?: SetSessionModeOptions): Promise<string | undefined>;
  /**
   * True when this backend cannot take `mode` in place because its vendor
   * session has to be opened again with different options (packages/backends
   * opens a plain interactive session with the user's project config and
   * every other session without it). The manager then restarts the backend
   * through the factory, which reads the stored mode. It asks before each
   * message too, with the session's own mode: what the options depend on can
   * have changed in the project. Optional: absent means every mode is taken
   * in place.
   */
  needsReopenFor?(mode: SessionMode): boolean;
}

/** How SessionBackend.setSessionMode is being asked. */
export interface SetSessionModeOptions {
  /**
   * Set only when monad is putting the session back in its own mode after
   * the vendor switched it to another one (BackendHooks.onVendorModeChange):
   * the vendor's id for the mode it switched to. A report naming this mode
   * while the set_mode runs is not a failure, because the vendor can report
   * a change late, after a newer one. If the vendor's last report still
   * names a mode the session does not allow once the set_mode succeeds, the
   * backend returns that mode instead of raising it through
   * onVendorModeChange, so the manager logs this set_mode before it answers
   * the report, and its bound on setting the mode again applies.
   */
  leavingVendorModeId?: string;
}

/**
 * Callbacks a backend uses to reach the engine. The manager appends events,
 * fans them out, and routes permission requests through the policy.
 */
export interface BackendHooks {
  /** Store a session/update notification verbatim and fan it out. */
  onUpdate(params: SessionNotification): void;
  /**
   * Route an agent-side session/request_permission through the policy. `signal` aborts when nobody waits for the
   * answer any more: the agent took the request back, or its process ended. The question is then settled at once.
   */
  requestPermission(params: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse>;
  /** Record the vendor adapter's own session id for restore-on-restart. */
  setAgentSessionId(agentSessionId: string): void;
  /**
   * Whether a conversation that begins anew in this session hears from monad what was said before: with the next message goes a record
   * of the chat. For a backend that says in the log that a conversation is gone. Optional, and "no" where it is absent. It is "no" too in
   * every session that no other AI ever took over.
   */
  hearsRecord?(): boolean;
  /**
   * Append an error event visible to subscribers and in replays. Backends use
   * this for degradations that must never be silent, such as a failed vendor
   * session/load after a daemon restart (context not restored).
   */
  onError(payload: ErrorPayload): void;
  /**
   * Whether a message goes out by itself as soon as this answer is over, although it ends with a no: what the person wrote along
   * with it. For a backend that says in the log what to do after a no. Optional, and "no" where it is absent.
   */
  wordsFollow?(): boolean;
  /**
   * Whether monad would say yes by itself to a question of this moment, because nothing asks (decision record 0018). For a backend
   * that has to do something else then than ask. Never for a yes of its own: it asks as ever, and monad's yes is in the log.
   * True only in an answer, from the moment in which its message left. Optional, and "no" where it is absent.
   */
  nothingAsks?(): boolean;
  /**
   * The vendor switched the session, on its own, to a mode the session's
   * monad mode does not allow (`reportedModeId` is the vendor's id), for
   * example after a human approved a plan with an option that moves to auto.
   * Not called from inside monad's own set_mode for that: a report still
   * naming such a mode then is setSessionMode's return value
   * (SetSessionModeOptions). Called even when onUpdate threw for the report
   * that carried the switch. The manager sets the session's mode again on the
   * live backend and says so in the log, or stops the backend when that
   * fails or the vendor keeps leaving the mode. Of a vendor that decides by
   * itself it is the end of that: its answer is stopped (decision record 0018).
   */
  onVendorModeChange(reportedModeId: string): void;
  /**
   * A vendor that decides by itself says that its judge is not there in this session (decision record 0018). The answer is
   * stopped, and the session asks. Optional: absent where nothing decides by itself.
   */
  onNoJudgement?(): void;
  /**
   * The session's prompt and update events in seq order, but no prompt that
   * was never let out (`notSent` of the event that ended its turn). Where the session came to the backend from another AI, the record
   * of that time stands in place of its events (logForLoop). A backend that keeps
   * no state of its own (the native loop) rebuilds its conversation from this
   * at the start of every turn, which is what makes it survive a daemon restart
   * or a dropped backend.
   */
  replayLog(): EventRecord[];
  /**
   * Whether the session is still that of another AI, which is at its limit: this backend gets it with the message of the running turn, or
   * leaves both to the next one of the list. For monad's own loop, which looks at the length of the chat before it sends anything. Optional,
   * and "no" where it is absent.
   */
  isNext?(): boolean;
  /**
   * The same prompts with the turn_ended, error and options_changed events between them: what became of each message, and on which
   * model. Where others had the session too, only of the AI that this backend is started for: no other message is in its conversation.
   * Optional: absent where there is no session yet.
   */
  replayTurns?(): EventRecord[];
  /**
   * Blocks of a prompt in the log with their pictures and the text of their files (Attachments.forAgent), for a backend that reads the
   * log by itself. Every other one gets them in its message. Optional: absent where there are none.
   */
  withAttachments?(prompt: ContentBlock[]): ContentBlock[];
  /**
   * The mode that the session's vendor was in last, as the log has it, whichever process said it. A backend says it for a vendor
   * that does not (AcpClientBackend.prompt). One that decides by itself lives for one answer, and what the next one is told of the
   * mode is monad's to say (decision record 0018). Optional: absent where nothing decides by itself.
   */
  lastVendorMode?(): string | undefined;
  /**
   * What the backend offers, as it said when it started (Claude's models and efforts): kept for what this session can
   * change to, and for the phone's list of what a session can be started with. Optional, and never a reason for a
   * start to fail.
   */
  noteOffer?(offer: BackendOffer): void;
}

/**
 * Starts a session's backend. `signal` is aborted when the daemon shuts down
 * or the session is closed before the factory has handed the backend back:
 * the factory then stops whatever vendor process it started and settles.
 * SessionManager's shutdown and close wait for it, and close a backend it
 * still hands back, but only for SessionManagerOptions.shutdownStartWaitMs.
 *
 * With `permissions` "auto" in the record, and only then, the vendor is to decide by itself (decision record 0018): the engine
 * starts one for a single answer, and ends it with that. The factory throws CannotDecideError where the vendor does not.
 */
export type BackendFactory = (
  record: SessionRecord,
  hooks: BackendHooks,
  signal: AbortSignal,
) => Promise<SessionBackend> | SessionBackend;

/** A turn and a mode switch that reopens the backend exclude each other. Only the turn runs a prompt. */
class PromptLock {
  private owner?: "turn" | "reopen";
  private freed = Promise.withResolvers<void>();

  get held(): boolean {
    return this.owner !== undefined;
  }

  get inTurn(): boolean {
    return this.owner === "turn";
  }

  tryAcquire(owner: "turn" | "reopen"): boolean {
    if (this.held) {
      return false;
    }
    this.owner = owner;
    return true;
  }

  release(): void {
    this.owner = undefined;
    this.freed.resolve();
    this.freed = Promise.withResolvers();
  }

  /** Settles with the next release. */
  get released(): Promise<void> {
    return this.freed.promise;
  }
}

/**
 * How many times, within one turn, monad sets a session's mode again on one
 * backend after the vendor left it (SessionManager.restoreVendorMode). An
 * honest plan approval needs one, and a late report of the mode it left one
 * more. A vendor that leaves the mode again past this is stopped instead.
 */
const MAX_VENDOR_MODE_RESTORES_PER_TURN = 2;

/**
 * How long shutdown waits, by default, for a backend still starting once it
 * has aborted that start (SessionManagerOptions.shutdownStartWaitMs). Longer
 * than the 9 s packages/backends takes at most to end a vendor and the
 * program that it started, unless `ps` hangs (AcpClientBackend.close), so a
 * start that stops on the abort has time to finish stopping, and shorter
 * than the 30 s `monad daemon stop` waits for monadd to exit.
 */
const SHUTDOWN_START_WAIT_MS = 10_000;

/** How long a vendor that decided by itself has to end its answer once it may not any more (stopDeciding). */
const STOP_DECIDING_MS = 3_000;
/** How often it is looked at whether it still may, for what another monadd changed meanwhile (checkDeciding). */
const LOOK_AT_DECIDING_MS = 1_000;

/**
 * How long the next AI at a limit has to say whether it can go on, and then again to start and take the message
 * (SessionManagerOptions.nextStartMs). Codex and opencode give up by themselves after 30 seconds, with a reason of their own, and a
 * local model can take longer than they do.
 */
const NEXT_START_MS = 90_000;

/** Why a start is aborted, or refused, once shutdown has begun. */
const SHUTTING_DOWN = "monad is shutting down, so no vendor process is started";
/** The same once the session was closed: what waited for that vendor is not sent. */
const CLOSED_MEANWHILE = "the session was closed before its vendor process had started";
/** Why no other AI goes on at a limit where somebody switched the mode meanwhile. */
const OTHER_MODE = "the mode of this session was switched";
/** The same where the folder is none any more for which the person agreed to that. */
const OTHER_FOLDER = "another AI may not go on in this folder any more";
/** The same where the message is a phone's and would not go out to anybody now (keepsBack). */
const NO_PHONE = "a phone cannot write to this session any more";
/** The same where an AI was to go on with a message (Takeover) and is not any more. */
const NOT_WANTED = "this AI is not to go on with the message any more";
/** Why one does not go on that the person's list has no more, or with another model or place. */
const NOT_LISTED = "was taken off the list or changed there";
/** Why nobody goes on where the change cannot be written down, as while another program has the database locked. */
const NOT_WRITTEN = "monad could not write to its database";
/** How long git may take to give the package.json of a session's base (freezeExecAllowlist). */
const GIT_WAIT_MS = 10_000;
/** What `promptsLetOut` goes by. */
const PROMPTS_AND_ENDS: EventKind[] = ["prompt", "turn_ended", "error"];

interface TurnOptions {
  beforeTurnEnded?: (stopReason: string) => void;
  /** The phone's message that the turn began with. */
  message?: SubmittedPrompt;
}

/**
 * One opening of a session, from its first use here to its close. A session that is opened again has the same id and
 * another one of these. So whatever goes on after a wait holds on to it, never to the id alone: `over` says whether it
 * is still about the session that is open now, and what is only true of one opening is kept here.
 */
interface LiveSession {
  id: SessionId;
  /** Aborted by the close, in the step that takes it out of the live map. A shutdown closes no session. */
  over: AbortController;
  backend?: SessionBackend;
  /** Of a `backend` whose vendor decides by itself, for the answer that runs and no longer (decision record 0018). */
  deciding?: Deciding;
  /** One was started for that, so vendors end and start here without a word from anybody. */
  hasDecided?: boolean;
  backendStarting?: Promise<SessionBackend>;
  /** The return to its first AI that runs, for which whoever wants one meanwhile waits (goBack). */
  goesBack?: Promise<boolean>;
  /** For which AI that one was started (startedFor). The session can have gone to another one since, also by another monadd. */
  runs?: string;
  /** What the AI did not know of the chat as the message of the running turn was made, which has the record of it (forVendor). */
  brings?: { ai: string; behind: number };
  subscribers: Set<SessionClient>;
  lastActive?: SessionClient;
  promptLock: PromptLock;
  /** The number in the log of the prompt whose turn runs here, or ran last. */
  promptSeq?: number;
  /**
   * How many times restoreVendorMode has set the mode again on `backend`
   * since the current turn began, and whether it has stopped that backend.
   * Cleared when a prompt starts; a different backend starts from zero.
   */
  vendorModeRestores?: { backend: SessionBackend; count: number; stopped: boolean };
  /** When its last turn ended, or its backend started: what the idle end counts from. */
  lastTurnAt: number;
  /** The idle end's timer (scheduleIdleEnd). */
  idleTimer?: ReturnType<typeof setTimeout>;
  /** A vendor process that is being stopped and is no longer `backend`: a new one starts only once it has exited. */
  ending?: Promise<void>;
  /**
   * Somebody cancelled the running turn, or closed the session: its end holds the queue, however it ends... The end of
   * monadd is neither. Before the first turn it holds the message that the session was started with (submit).
   */
  cancelled?: boolean;
  /** Whether the message of the running turn was let out: its backend asked as it sent it, and nothing kept it back. */
  sent?: boolean;
  /** What that message went out on. */
  sentOn?: RunOptions;
  /**
   * Who had that message before and reached its limit: nobody has it now, or the next one. So it counts as sent whatever comes, and never
   * goes back to the queue, because what was done for it is done.
   */
  hadIt?: RunOptions;
  /** The change to the next AI that the limit asks for, from there to the end of the turn. */
  takeover?: Takeover;
  /** What its backend said with the limit, until it is known which of it is so (tellLeftBehind). */
  leftBehind?: LimitReachedError["leftBehind"];
  /** The vendor shortened the conversation in the running turn, and its answer does not count that (shortensUnsaid). */
  shortened?: boolean;
  /**
   * `backend` took up a conversation from before, and has not said yet what a turn used. The first time that Claude Code says it
   * after that, its helpers and what it does on the side are left out.
   */
  justLoaded?: boolean;
  /** ...unless a person sent or took back a message after the cancel. */
  actedAfterCancel?: boolean;
  /**
   * The messages in which a person who denied questions of the running turn said what to do instead: while one of them
   * waits, the queue goes on, also when a denial ended the turn. Where the vendor decides by itself it goes on once the
   * session asks. Not noted where nothing asks.
   */
  wordsWithDenials?: string[];
  /**
   * What lets the held queue go on besides a person's message: another choice, after the vendor refused the session's model
   * or effort, the end of a switch to fix mode or to a review that fails, or that a person is asked again, where nothing
   * asks and the first message was not signed for that.
   */
  heldFor?: "option" | "switch" | "asking";
  /** The message of which the log said last that it waits until the session asks again. */
  told?: string;
  /**
   * The runs of monad-checks that were allowed where checksNeedLeave. Each of their commands may start once, and none
   * after the turn that asked (finishTurn). `itself` is one that monad allowed by itself (answersItself).
   */
  checksAllowed: Array<ChecksPlan & { itself: boolean }>;
  /**
   * The switch of its mode that runs: a second one would take the first one's mode for the one from before. `to` is the
   * mode that it is to have in the end. The record has it before the vendor took it, and from then on `from` is the one
   * that it has again when the switch fails. `chose` says that a person chose another model or effort meanwhile
   * (setOptions), and `undo` puts the mode from before back. `stopped` is the vendor that it stopped as it failed.
   */
  switching?: { to: SessionMode; from?: SessionMode; chose: boolean; undo?: () => void; stopped?: SessionBackend };
  /** The phone's message whose answer runs, and nothing at any other time: by it monad may say yes there (answersItself). */
  message?: SubmittedPrompt;
  /** While the answer is there and its turn lasts on (outlast): ends the turn where a message that waits may go out now, or for a prompt that is here. */
  letGo?: (isHere?: boolean) => void;
  /**
   * While a message goes out to a vendor that still works on for the one before (outlast), which can take a while where it sets another
   * model: who answers what its agents ask is as for that message, so it waits until that is out, or was not sent. True: until a Stop.
   */
  goingOut?: ReturnType<typeof Promise.withResolvers<boolean>>;
  /**
   * When it asks again, where nothing asks and no message goes out until then; and the timer for that. While an answer runs
   * it is the time from before, which counts again when the message of that did not go out.
   */
  freeUntil?: number;
  freeTimer?: ReturnType<typeof setTimeout>;
  /**
   * Why it asks again and who wanted it, from before that is written down until it is: a database that is locked keeps
   * nobody from being asked. Whoever looks next writes it (permissionsNow).
   */
  asksAgain?: { reason: PermissionsReason; by?: Answerer };
}

/**
 * At a limit another AI of the person's list goes on with the message of the running turn (SessionManager.nextFor). Until it takes that
 * the session stays with the one before, and the log says nothing of a change.
 */
interface Takeover {
  /** Who is at it, also by name, what the sentences begin with, and what the vendor said, for whoever sent the message. */
  limit: { ai: string; name: string; says: string; error: LimitReachedError };
  /** What the chat's event will say of it, but for who goes on. */
  from: Omit<Handover, "why" | "to">;
  /** That one is at no limit: it was to go on for another one, and its vendor never got the message. */
  isAtNoLimit?: boolean;
  /** Who could not go on with this message, and why: the clause of each for a sentence, by its name (aiOf). */
  failed: Map<string, string>;
  /**
   * Those of them that only could not be looked at. At this limit that is not tried again. The next one can come hours later, and then a
   * model on a computer that was asleep can be there.
   */
  unseen: Set<string>;
  /** The same of those that the one that starts now stands behind in the list. */
  passed: Map<string, string>;
  /** Aborted by what ends the change at once: a Stop, a close, the end of monadd, another mode. */
  ends: AbortController;
  /** Why nobody goes on any more though nobody stopped the turn, as it turned out in the step that would have changed the session. */
  isOff?: string;
  /** When the one that is looked at or starts has had long enough. Undefined once its server works on the chat (`nobodyHasIt`). */
  lateAt?: number;
  next?: NextToGoOn;
}

/** The AI that starts to go on with a message, from before its start until it takes that. */
interface NextToGoOn {
  entry: NextAi;
  /** The conversation that it had here before, and the events that it does not know (SessionAi.behind). */
  agentSessionId?: string;
  behind: number;
  /** What its vendor said so far. It is in the log once the chat is this one's, and never where that does not come. */
  held: Array<() => void>;
  state: "starts" | "hasIt" | "givenUp";
  /** Resolves as it takes the message. */
  taken: ReturnType<typeof Promise.withResolvers<void>>;
}

/** An AI took longer than it may to go on with a message. */
class TooLateError extends Error {}

/** A vendor that decides by itself, for one answer. */
interface Deciding {
  /** The model that it runs on, which the record can have changed since. Absent is the vendor's own. */
  model?: string;
  /** The calls that it asked monad about: of each other one the log says that the vendor decided. */
  asked: Set<string>;
  /** It may not any more, so the answer is being stopped. */
  stopped: boolean;
}

/**
 * What a session needs to go from one AI to the next where one reaches its limit. The list itself is the store's (NextTables), and an
 * `ai` is one of that, as it is there.
 */
export interface NextAis {
  /** Whether another AI may have this session: its folder is one that the person agreed to for that. */
  allows(record: SessionRecord): boolean;
  /**
   * Who gets the chat with this one, as it is set up now; undefined where it is not set up any more. With another mark than the one on
   * the list nobody agreed to it.
   */
  receiverOf(ai: NextAi): Receiver | undefined;
  /**
   * Why this one cannot go on now, as a sentence says it of it ("is not signed in"), or undefined where it can. `hasPicture`: the
   * message has one.
   */
  whyNotNow(ai: NextAi, about: { hasPicture: boolean }): Promise<string | undefined>;
  /** Takes the configured keys out of the record for the next one (StoryOptions.clean). */
  clean(text: string): string;
}

export interface SessionManagerOptions {
  store: SessionStore;
  createBackend: BackendFactory;
  /**
   * Builds the permission policy from hooks the manager provides (persisting
   * permission events through the fan-out path and flipping session status).
   * Defaults to the mode-aware policy (interactive forwarding for
   * interactive sessions, auto-deciding review/fix policies for review and
   * fix sessions); injectable for tests.
   */
  createPolicy?: (hooks: PermissionPolicyHooks) => PermissionPolicy;
  /**
   * Environment the monad state directory is resolved from, which places
   * the review worktrees root (worktreesRoot). Defaults to process.env, the
   * same one the review playbook creates worktrees under; injectable for
   * tests.
   */
  env?: Record<string, string | undefined>;
  /**
   * The platform, path flavor and filesystem calls default trust compares
   * directories with (containment.ts). The real ones when absent; tests
   * inject win32.
   */
  containment?: ContainmentHost;
  /**
   * How long shutdown, or a session's close, waits for a backend still
   * starting, after aborting its start, before it goes on without it
   * (SHUTDOWN_START_WAIT_MS when absent). Bounded so that a factory that does
   * not stop on the abort, its vendor never answering initialize, say, cannot
   * hold monadd's exit. Injectable for tests.
   */
  shutdownStartWaitMs?: number;
  /**
   * How long a vendor process may sit without a turn before it is ended (IDLE_END_MS when absent; 0 never ends
   * one). The session stays, and its next message starts the vendor again. Injectable for tests.
   */
  idleEndMs?: number;
  /**
   * How long a session in which nothing asks goes on without a message, from the end of its last answer (PERMISSIONS_END_MS
   * when absent). Injectable for tests.
   */
  permissionsEndMs?: number;
  /** How long a vendor that may not decide by itself any more has to end its answer (STOP_DECIDING_MS when absent). Injectable for tests. */
  stopDecidingMs?: number;
  /** How often it is looked at whether it still may (LOOK_AT_DECIDING_MS when absent). Injectable for tests. */
  lookAtDecidingMs?: number;
  /**
   * This monadd's process id, written on a session while it runs a turn there (`sessions.runner_pid`), so that a
   * monadd beside it on the same state directory never takes that session for stopped. process.pid when absent.
   */
  pid?: number;
  /**
   * Who would get a chat on this backend id now, or undefined where the settings have no such model of monad's own loop.
   * Asked as a session starts, for every message, and in the step that writes a change (setOptions). Absent: no session
   * ever goes to another provider, but nobody sees either when a name leads to its own address now (comesUnasked).
   */
  receiverOf?: (backend: string) => Receiver | undefined;
  /**
   * Absent: no AI goes on for another one here. Where one did in a session from before, only what looks like a secret is taken out of
   * the record for it.
   */
  next?: NextAis;
  /** How long the next AI may take to go on (NEXT_START_MS when absent). Injectable for tests. */
  nextStartMs?: number;
  /** Whether a process runs (`process.kill(pid, 0)` when absent). Injectable for tests. */
  processAlive?: (pid: number) => boolean;
}

/** Only ESRCH proves absence. Lack of permission or an unfamiliar error cannot prove a runner stopped. */
function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface CreateSessionParams {
  /** Caller-supplied id (the review playbook names the worktree after it). */
  id?: SessionId;
  cwd: string;
  mode?: SessionMode;
  /** Which backend serves the session: its kind and provider for good. Absent means claude-acp. */
  backend?: BackendId;
  /**
   * Decision record 0009. Interactive sessions from `monad run` are trusted
   * (you own the repo you are sitting in); review sessions carry whatever
   * the review playbook resolved, and a fix session is the same record, so
   * it inherits that level. Absent means untrusted for a review or fix one,
   * so a caller that forgets never gets the permissive answer on a PR, and
   * trusted for an interactive session unless its directory holds code monad
   * already knows is not the user's (SessionManager.createRecord).
   */
  trust?: TrustLevel;
  base?: string;
  head?: string;
  pr?: SessionPr;
  /** The model and effort the backend is set to at every start (decision record 0014); absent is its default. */
  model?: string;
  effort?: string;
}

export interface AttachResult {
  record: SessionRecord;
  /** The full event log in seq order; the caller replays it to the client. */
  events: EventRecord[];
  /**
   * The OLDEST held permission request, re-delivered to the attaching client.
   * Kept for callers that only ever showed one; pendingPermissions is the
   * whole set, and a session can hold several at once because the agent
   * issues tool calls in parallel.
   */
  pendingPermission?: RequestPermissionRequest;
  /**
   * Every held permission request, oldest first, all of them re-delivered to
   * the attaching client. The client answers them in sequence.
   */
  pendingPermissions: RequestPermissionRequest[];
}

/**
 * Owns one live Session per session id: the backend handle, the subscriber
 * set, and the single-prompt-in-flight lock. Everything appended to the log
 * goes through here so subscribers always see exactly what the store saw.
 */
export class SessionManager {
  /** The pictures and files that phones sent, for the messages that name them. */
  readonly attachments: Attachments;
  private readonly store: SessionStore;
  private readonly policy: PermissionPolicy;
  private readonly createBackend: BackendFactory;
  private readonly live = new Map<SessionId, LiveSession>();
  /**
   * Backends close or shutdown is closing (closeLiveBackend). They stay in
   * the live map until they have stopped, so a prompt arriving meanwhile
   * reaches the closing backend and fails rather than starting another, but
   * they are no longer live to isLive.
   */
  private readonly stopping = new WeakSet<SessionBackend>();
  /**
   * Every backend start the factory has not yet handed back, with the
   * controller shutdown and close abort it with. A start leaves this once
   * ensureBackend has put its backend in the session (or seen it fail), so
   * both find every backend either here or in the live map.
   */
  private readonly starting = new Map<Promise<SessionBackend>, AbortController>();
  /**
   * Closes endBackend has begun and not yet seen finish. The backend is out
   * of its session by then, so shutdown waits for these as well.
   */
  private readonly dropping = new Set<Promise<void>>();
  /** Set when shutdown begins; from then on no backend starts. */
  private shuttingDown = false;
  /**
   * The closes that run. A message is refused from the moment one begins, not only once the vendor has exited, and a
   * second close is the same one: on its own it could end what was opened after the first.
   */
  private readonly closing = new Map<SessionId, Promise<void>>();
  private readonly shutdownStartWaitMs: number;
  private readonly idleEndMs: number;
  private readonly permissionsEndMs: number;
  private readonly stopDecidingMs: number;
  private readonly lookAtDecidingMs: number;
  private readonly pid: number;
  private readonly processAlive: (pid: number) => boolean;
  private readonly receiverOf: SessionManagerOptions["receiverOf"];
  private readonly next: NextAis | undefined;
  private readonly nextStartMs: number;
  /**
   * Sessions known to have edited package.json or a lockfile. Editing one is
   * monotone, so this only ever grows and only ever saves a log scan; it is
   * never the source of a permissive answer.
   */
  private readonly allowlistInputsEdited = new Set<SessionId>();
  private readonly env: Record<string, string | undefined>;
  private readonly containment: ContainmentHost | undefined;
  /** Each session's watchers (watch). Not in the live map: they outlive its backend and its close. */
  private readonly watchers = new Map<SessionId, Set<(event: EventRecord) => void>>();
  /** Observers of every session (observe). */
  private readonly observers = new Set<(change: SessionChange) => void>();
  /** Observers of every question (observeQuestions). */
  private readonly questionObservers = new Set<(change: QuestionChange) => void>();
  /** Events appended and not yet handed out, and whether a call hands them out now (appendAndPublish). */
  private readonly toPublish: EventRecord[] = [];
  private publishing = false;
  /** The daemon's judgment of a waiting message as it starts (gateQueue). */
  private queueGate?: (record: SessionRecord, message: SubmittedPrompt) => QueueVerdict;
  /** The daemon's word on who may choose that not a person says yes, and where (judgePermissions). */
  private permissionsJudge?: PermissionsJudge;
  /** How the daemon takes back every open one-time number (takeBackNumbers). */
  private takesBackNumbers?: () => void;
  /**
   * The models, by the names that sessions have them by, that turned out to have no automatic mode. Only trying says it, and
   * only until monadd ends it is kept: what a name stands for can change.
   */
  private readonly cannotDecide = new Set<string>();

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.createBackend = options.createBackend;
    this.env = options.env ?? process.env;
    this.attachments = new Attachments(join(monadStateDir(this.env), "attachments"));
    this.containment = options.containment;
    this.shutdownStartWaitMs = options.shutdownStartWaitMs ?? SHUTDOWN_START_WAIT_MS;
    this.idleEndMs = options.idleEndMs ?? IDLE_END_MS;
    this.permissionsEndMs = options.permissionsEndMs ?? PERMISSIONS_END_MS;
    this.stopDecidingMs = options.stopDecidingMs ?? STOP_DECIDING_MS;
    this.lookAtDecidingMs = options.lookAtDecidingMs ?? LOOK_AT_DECIDING_MS;
    this.pid = options.pid ?? process.pid;
    this.processAlive = options.processAlive ?? processRuns;
    this.receiverOf = options.receiverOf;
    this.next = options.next;
    this.nextStartMs = options.nextStartMs ?? NEXT_START_MS;
    const hooks: PermissionPolicyHooks = {
      persistRequested: (id, params, logged) => {
        const event = this.appendAndPublish(id, "permission_requested", params);
        if (logged) {
          logged.seq = event.seq;
          logged.askedAt = event.ts;
        }
      },
      persistResolved: (id, response, meta) => {
        this.appendAndPublish(id, "permission_resolved", { ...response, ...meta });
      },
      setStatus: (id, status) => {
        // The last held answer resumes a turn only if one is still running. A vendor can ask
        // between turns too. Clear only our own wait, leaving a session that moved on alone.
        if (status === "running" && !this.live.get(id)?.promptLock.inTurn) {
          if (this.store.clearPermissionWait(id, this.pid)) {
            this.changed({ sessionId: id, kind: "status" });
          }
          return;
        }
        // A question of a turn here never takes a claim from another live monadd, or opens a closed session.
        if (!this.takenOver(id)) this.setStatus(id, status);
      },
      nextClient: (id, asked) => {
        const live = this.live.get(id);
        const others = [...(live?.subscribers ?? [])].filter((client) => !asked.has(client));
        return others.find((client) => client === live?.lastActive) ?? others.at(-1);
      },
      asked: (question) => this.questionChanged({ asked: question }),
      settled: (settled) => this.questionChanged({ settled }),
    };
    const createPolicy =
      options.createPolicy ??
      ((h: PermissionPolicyHooks) =>
        new ModeAwarePermissionPolicy({
          hooks: h,
          resolveContext: (id) => {
            const record = this.store.get(id);
            if (!record) {
              return undefined;
            }
            const native = parseBackendId(record.backend)?.kind === "native";
            const backendKind = native ? "native" : "vendor";
            if (record.mode !== "fix") {
              return { mode: record.mode, cwd: record.cwd, stateDir: monadStateDir(this.env), backendKind, answersItself: this.answersItself(id) };
            }
            return {
              mode: record.mode,
              cwd: record.cwd,
              stateDir: monadStateDir(this.env),
              trust: record.trust,
              backendKind,
              // Frozen at fix-mode entry (decision record 0009). Reading it
              // off the record rather than off the worktree is the whole
              // point: the worktree is what the agent edits. Only fix mode
              // consults these fields, so only fix mode pays for the scan.
              execAllowlist: record.execAllowlist,
              execAllowlistInputsEdited: this.editedExecAllowlistInputs(id),
            };
          },
          checks: {
            plan: async (id, args) => {
              // The project first, so that a change while the commands are put together counts as one after the question.
              const project = await this.projectNow(id);
              return { project, commands: await plannedCommands(checksBinding(this.mustGet(id)), args) };
            },
            allow: (id, plan, itself) => {
              this.live.get(id)?.checksAllowed.push({ ...plan, itself });
            },
          },
          beforeEditGrant: async (id) => {
            // Fix sessions branch lazily on the first granted edit; sessions
            // without PR metadata (a fix switch on a plain repo) stay on
            // whatever HEAD they have.
            const record = this.store.get(id);
            if (record?.mode === "fix" && record.pr) {
              await ensureFixBranch({
                worktreePath: record.cwd,
                branchName: fixBranchName(record.pr),
              });
            }
          },
        }));
    this.policy = createPolicy(hooks);
  }

  /** The files of a session's project, but not what monad and Claude Code write for themselves, should it hold that. */
  private projectNow(id: SessionId): Promise<ProjectState> {
    const claude = join(homedir(), ".claude");
    return projectState(this.mustGet(id).cwd, [`${monadStateDir(this.env)}/`, `${claude}/`, `${claude}.json`]);
  }

  /**
   * What may start of one run of a session's monad-checks: where checksNeedLeave, only a command that was allowed as
   * it is now (decision record 0007), which this uses up, and nothing where a file changed since. The files are
   * looked at once, before the first command, because the commands that a person allowed may write some. Undefined
   * elsewhere, where the tool runs as it is.
   */
  checksRun(id: SessionId): RefusalOf | undefined {
    if (!checksNeedLeave(this.mustGet(id))) {
      return undefined;
    }
    const session = this.live.get(id);
    let looked: Array<{ plan: LiveSession["checksAllowed"][number]; changed?: string }> | undefined;
    return async (command) => {
      if (looked === undefined) {
        const now = await this.projectNow(id);
        looked = (session?.checksAllowed ?? []).map((plan) => ({ plan, changed: changedSince(plan.project, now) }));
      }
      // The turn can have ended since, or the session been closed. And monad's own yes holds only as long as it would say it.
      const plans = looked.filter(({ plan, changed }) => changed === undefined && plan.commands.includes(command) && session?.checksAllowed.includes(plan));
      const allowed = plans.find(({ plan }) => !plan.itself || this.answersItself(id) !== undefined)?.plan;
      if (allowed !== undefined) {
        allowed.commands.splice(allowed.commands.indexOf(command), 1);
        return undefined;
      }
      if (plans.length > 0) {
        return "monad allowed it by itself, and may not any more";
      }
      const changed = looked.every((each) => each.changed !== undefined) ? looked.at(-1)?.changed : undefined;
      if (changed !== undefined) {
        return `a file changed after the yes: ${changed}`;
      }
      // The same command with something else below it: an earlier one of the run can have written a package.json.
      const [line] = command.split("\n", 1);
      const allowedOtherwise = looked.some(({ plan }) => !plan.commands.includes(command) && plan.commands.some((each) => each.split("\n", 1)[0] === line));
      return allowedOtherwise ? "what decides what it runs, such as a package.json, changed after the yes" : "nobody allowed this command as it is now";
    };
  }

  async create(params: CreateSessionParams): Promise<SessionRecord> {
    const record = this.createRecord(params);
    return await this.activate(record.id);
  }

  /**
   * Inserts the session row without starting a backend or appending any
   * event. The review playbook uses this to get a session id (worktree paths
   * embed it) and append its pre-session events (worktree_ready, checks)
   * before the vendor session exists; plain create() wraps this + activate.
   *
   * Every session is created here, so this is where a caller that names no
   * trust level gets one (defaultTrust).
   */
  createRecord(params: CreateSessionParams): SessionRecord {
    const now = new Date().toISOString();
    const mode = params.mode ?? "interactive";
    const backend = params.backend ?? "claude-acp";
    if (parseBackendId(backend) === undefined) {
      throw new Error(`unknown backend ${backend}`);
    }
    const why = whyNoSession(backend, { mode, pullRequest: params.pr !== undefined, model: params.model });
    if (why !== undefined) {
      throw new Error(why);
    }
    const record: SessionRecord = {
      id: params.id ?? Bun.randomUUIDv7(),
      cwd: params.cwd,
      backend,
      mode,
      status: "idle",
      trust: params.trust ?? this.defaultTrust(mode, params.cwd),
      // Review sessions pin the checks diff to the PR's shas; interactive
      // sessions leave both unset.
      base: params.base,
      head: params.head,
      pr: params.pr,
      model: params.model,
      effort: params.effort,
      createdAt: now,
      updatedAt: now,
    };
    // From the start on it is known where a chat was begun. "" where nobody can say it, which is no server's mark.
    const provider = providerName(backend);
    this.store.create(record, provider && this.receiverOf ? [[provider, this.receiverOf(backend)?.mark ?? ""]] : []);
    return record;
  }

  /**
   * The trust level of a session whose caller named none (decision record
   * 0009). A review or fix session is untrusted. An interactive one is
   * trusted, because you own the directory you are sitting in, unless monad
   * knows the directory holds someone else's code: its real path is inside
   * monad's worktrees root, or is the cwd (or inside the cwd) of a stored
   * session that carries a pull request. That is how a `monad run`, or an
   * editor through `monad acp-stdio`, opened inside a review worktree still
   * gets an untrusted session, and with it no project settings, hooks or
   * `.mcp.json` from the PR.
   *
   * A stored row without a pull request never counts on its trust alone,
   * whatever its mode. The review playbook always records the PR, and ACP
   * session/new creates interactive sessions, so such a row is a session the
   * user opened, perhaps switched to review or fix with setMode. When it is
   * untrusted, that came from the root or a pull request row, which still
   * count by themselves, or from something that says nothing about the
   * directory: a cwd spelled with a "." segment (below), or no trust value at
   * all, which every M1 and M2 row has and which reads back untrusted.
   * Counting it would make the user's own repository untrusted for good.
   *
   * Paths are compared as the operating system resolves them
   * (containment.ts), so a symlink into a worktree counts as the worktree,
   * and a cwd that does not exist yet resolves through its longest existing
   * ancestor. A level the caller names is its own decision and is kept: the
   * review playbook names the level it resolved for its PR, from the PR's
   * origin or the human's --trust.
   *
   * A cwd that is relative or has a "." or ".." segment is never trusted by
   * default. monad must judge the directory the vendor process will actually
   * run in, and for those spellings it cannot: a lexical normalize resolves
   * ".." before it follows symlinks, while the kernel follows them first, so
   * `<symlink into a worktree subdirectory>/..` would be judged as the
   * directory beside the link and opened in the worktree. A relative cwd
   * depends on whichever process resolves it. `monad run` sends an absolute
   * physical path, so only a client that spells a path oddly gets this. The
   * same goes for every other cwd containment cannot place for sure: on
   * win32 a drive-relative, root-relative, UNC or `\\?\` one, or one with a
   * component Windows would not take as written; on every other OS one with a
   * backslash in it; on any OS one under a dangling link. And when the
   * worktrees root cannot be placed, or the cwd is inside a root only once
   * both are folded (containmentOf's "unsure": case, normalization, on any
   * OS), the cwd may be inside it: untrusted.
   *
   * A pull request row whose directory cannot be placed on disk (a dangling
   * link or an unreadable directory on the way, a drive that is gone) is
   * compared by its spelling instead (lexicalPath). Nothing that exists is
   * inside a directory that does not resolve, and a cwd spelled through it
   * cannot be placed either, so that is untrusted already; counting such a
   * row as holding everything would distrust every later session for good,
   * since rows are kept after they close. A row in a form containment never
   * judges still holds every cwd: one that is relative or has a ".." segment,
   * from a MONAD_HOME spelled so before monadStateDir resolved it, or on
   * POSIX one with a backslash from MONAD_HOME.
   */
  private defaultTrust(mode: SessionMode, cwd: string): TrustLevel {
    if (mode !== "interactive") {
      return "untrusted";
    }
    // Containment drops a "." segment (it names the same directory), but a
    // cwd spelled with one stays untrusted, as it was before containment.ts.
    if (cwd.split(/[\\/]/).some((segment) => segment === "." || segment === "..")) {
      return "untrusted";
    }
    const real = resolvePhysicalPath(cwd, this.containment);
    if (real === undefined) {
      return "untrusted";
    }
    const mayHold = (rootReal: string | undefined): boolean =>
      rootReal === undefined || containmentOf(rootReal, real, this.containment) !== "outside";
    const worktrees = worktreesRoot(this.env, this.containment?.path);
    if (mayHold(resolvePhysicalPath(worktrees, this.containment))) {
      return "untrusted";
    }
    const insidePullRequest = this.store
      .list()
      .some(
        (record) =>
          record.pr !== undefined &&
          mayHold(
            resolvePhysicalPath(record.cwd, this.containment) ??
              lexicalPath(record.cwd, this.containment),
          ),
      );
    return insidePullRequest ? "untrusted" : "trusted";
  }

  /**
   * Appends session_created and starts the backend. A backend that fails to
   * start (a spawn failure, or a vendor mode that could not be set) appends
   * an error event to the log and the error is rethrown.
   */
  async activate(id: SessionId): Promise<SessionRecord> {
    const record = this.mustGet(id);
    const session = this.ensureLive(id);
    if (record.mode === "fix") {
      // A session created directly in fix mode never passes through setMode,
      // so freeze its allowlist here too. Both paths are idempotent.
      await this.freezeExecAllowlist(session);
    }
    this.mustBeOpen(session);
    if (this.mustGet(id).status === "closed") {
      throw new SessionWriteError("session_closed", CLOSED_MEANWHILE); // By another monadd.
    }
    this.appendAndPublish(record.id, "session_created", this.mustGet(record.id));
    try {
      await this.ensureBackend(session);
    } catch (error) {
      if (!isOver(session)) {
        this.appendAndPublish(record.id, "error", { message: loggedMessage(record.id, error) });
      }
      throw error;
    }
    return this.mustGet(record.id);
  }

  /**
   * Appends one event to a session's log and fans it out to subscribers.
   * The review playbook appends its step events (worktree_ready, checks,
   * review_report) through this.
   */
  appendEvent(id: SessionId, kind: EventKind, payload: unknown): EventRecord {
    this.mustGet(id);
    return this.appendAndPublish(id, kind, payload);
  }

  /**
   * Switches a session's stored mode and applies the vendor layer on the
   * live backend (review => plan, fix/interactive => default). With no live
   * backend the mode is picked up when the next backend starts (the factory
   * reads the record fresh).
   *
   * Trust is deliberately NOT touched here: "fix it" on an untrusted review
   * is the same session and the same worktree, so it keeps the same level
   * (decision record 0009).
   *
   * When the backend says the new mode needs its vendor session opened
   * again (needsReopenFor), it is restarted here, through the same factory
   * path a daemon restart takes, so the next prompt already reaches a vendor
   * session opened for the new mode. That restart kills a running turn, so
   * it is refused while one runs.
   *
   * Fails closed: when the live backend cannot take the new vendor mode, it
   * is stopped (an error event says so) rather than left running, and the
   * session has the mode from before again: whoever is told that a switch to
   * fix failed must not find its next message changing files unasked. The
   * next prompt starts a backend that sets that mode or fails. When something
   * else stopped or replaced it while the switch ran, the switch still fails,
   * and adds no reason of its own to the log.
   *
   * One at a time: a second switch while one runs is refused. A model or an effort chosen meanwhile holds all the same,
   * and what it does to a message that waits for one is decided once the switch has ended: until then the mode can
   * still go back, and in fix mode no such choice sends anything.
   *
   * A switch that has not ended when its session is closed fails: the close puts the mode from before back.
   *
   * A session in which nothing asks asks again from the moment a switch to review or fix begins, also when that fails.
   */
  async setMode(id: SessionId, mode: SessionMode): Promise<SessionRecord> {
    const record = this.mustGet(id);
    const why = mode === "interactive" ? undefined : onlyTalks(record.backend);
    if (why !== undefined) {
      const first = this.standsIn(record)?.first;
      throw new Error(first && onlyTalks(first.backend) === undefined ? `${why} ${toGoBack(id, first.name)}` : why);
    }
    const session = this.ensureLive(id);
    if (session.switching) {
      throw new Error(`cannot switch session ${id} to ${mode} while another switch of its mode is running: try again when that one has ended`);
    }
    const running: LiveSession["switching"] = { to: mode, chose: false };
    session.switching = running;
    try {
      if (mode !== "interactive") {
        this.endPermissions(id, "mode", { kind: "computer" }); // Before anything waits, and for good if the switch fails.
      }
      this.waitsAnew(session);
      return await this.switchMode(session, running, mode);
    } catch (error) {
      // Its vendor process may have run all the time.
      const closed = error instanceof SessionWriteError && error.code === "session_closed";
      throw closed ? new SessionWriteError("session_closed", "the session was closed before the switch of its mode had ended") : error;
    } finally {
      const waited = session.heldFor;
      session.switching = undefined;
      if (running.chose) {
        this.sendRefused(session);
      }
      if (session.heldFor === "switch") {
        session.heldFor = undefined;
        if (this.get(id)?.mode !== "fix") {
          this.goOn(session); // In fix mode a person decides what becomes of it.
        }
      }
      this.waitsAnew(session, waited);
    }
  }

  private async switchMode(session: LiveSession, running: NonNullable<LiveSession["switching"]>, mode: SessionMode): Promise<SessionRecord> {
    const { id } = session;
    if (mode === "fix") {
      // Before the backend is looked for: a message can start one meanwhile, in the mode from before.
      await this.freezeExecAllowlist(session);
    }
    // A backend still starting read the record before this switch, so wait
    // for it and switch it too rather than let it finish in the old mode.
    // Not for the next AI at a limit: the session is not that one's yet, and
    // with another mode it does not go there any more.
    const started = session.backendStarting && !session.takeover?.next
      ? await session.backendStarting.catch(() => undefined)
      : undefined;
    this.mustBeOpen(session);
    // One that died takes no mode any more. The next message starts another one, in the mode that is stored here.
    const backend = started?.ended ? undefined : started;
    const lock = backend?.needsReopenFor?.(mode) === true ? session.promptLock : undefined;
    if (lock && !lock.tryAcquire("reopen")) {
      throw new Error(
        `cannot switch session ${id} to ${mode} while a turn is running: the vendor session has to be opened again for that mode`,
      );
    }
    const store = (to: SessionMode) => {
      this.store.setMode(id, to);
      this.changed({ sessionId: id, kind: "mode" });
      this.waitsAnew(session); // A choice sends nothing in fix mode.
    };
    try {
      const { mode: before } = this.mustGet(id);
      running.from = before;
      running.undo = () => {
        running.undo = undefined;
        running.to = before; // Nothing counts it as done any more.
        // Unless another monadd switched it meanwhile.
        if (this.get(id)?.mode === mode) {
          store(before);
        }
      };
      if (mode !== "interactive") {
        this.leaveUltracode(id); // Before the vendor is opened again, and for good if the switch fails.
      }
      store(mode);
      if (mode !== "interactive") {
        this.endTakeover(session);
      }
      if (backend) {
        try {
          if (lock) {
            await this.dropBackend(session);
            await this.ensureBackend(session);
          } else if (backend.setSessionMode) {
            await backend.setSessionMode(mode);
          }
          this.mustBeOpen(session);
        } catch (error) {
          running.undo?.(); // Before anything waits. A close that came meanwhile did it already.
          // An in-place switch explains and stops only a backend that is
          // still the live one. One something else stopped or replaced
          // while the set_mode ran (monad answering a vendor switch, say)
          // fails on its closed connection, and explaining that stop is up
          // to whatever made it, and so does one close or shutdown is
          // closing (isLive). A reopen's failure comes from the new
          // backend's start, so it is always explained here, unless the
          // session was closed meanwhile.
          if ((lock && !this.closedSince(session)) || this.isLive(id, backend)) {
            // The reason first: stopping the backend fails a running turn,
            // whose own error event must come after this one. The stop does
            // not depend on that write (restoreVendorMode does the same).
            try {
              this.appendAndPublish(id, "error", {
                message: `switching to ${mode} failed, so the session's vendor process was stopped and it stays in ${before} mode: ${loggedMessage(id, error)}`,
              });
            } finally {
              running.stopped = backend;
              await this.dropBackend(session);
            }
          }
          throw error;
        }
      }
    } finally {
      if (lock) {
        lock.release();
        // A phone's message may have queued behind the reopen, which is no turn: it goes on now, unless held. Where another
        // live monadd began to work in the session meanwhile, that one goes on with the queue as its turn ends.
        // Otherwise the idle end counts from here: the new vendor process skipped it while the reopen held the lock.
        if (this.takenOver(id) || !this.startNext(id, session)) {
          this.scheduleIdleEnd(id, session);
        }
      }
    }
    return this.mustGet(id);
  }

  /**
   * Names a session by hand (title) or drops the manual name and derives one
   * from its first prompt again (null). A manual title is never overwritten
   * by prompt derivation (monad Link, decision record 0012).
   */
  setTitle(id: SessionId, title: string | null): SessionRecord {
    this.mustGet(id);
    if (title === null) {
      this.store.resetTitle(id);
    } else {
      this.store.setTitle(id, title, "manual");
    }
    this.changed({ sessionId: id, kind: "title" });
    return this.mustGet(id);
  }

  /**
   * Pins or archives a session, or takes either back (the phone's marks,
   * decision record 0014). Neither is activity, and neither starts anything:
   * an archived session is only left out of the phone's list. Who archives one
   * in which nothing asks has it ask again first (AppSessions.update). False for a
   * session that does not exist.
   */
  setMarks(id: SessionId, marks: { pinned?: boolean; archived?: boolean }): boolean {
    if (!this.store.setMarks(id, marks)) {
      return false;
    }
    this.changed({ sessionId: id, kind: "marks" });
    return true;
  }

  /** How many questions of a session wait for a person: asked on a client now, or held for one. */
  openQuestions(id: SessionId): number {
    return this.policy.openCount?.(id) ?? 0;
  }

  /** Every question that waits for a person, of every session, oldest first (decision record 0014, milestone 4). */
  questions(): OpenQuestion[] {
    return this.policy.questions?.() ?? [];
  }

  /** An open question by its key. */
  question(key: string): OpenQuestion | undefined {
    return this.policy.question?.(key);
  }

  /** What became of a question that was settled lately. */
  settledQuestion(key: string): SettledQuestion | undefined {
    return this.policy.settledQuestion?.(key);
  }

  /**
   * Answers an open question by its key, for a person who is not a client of the session: the first answer wins,
   * whoever gives it (PermissionPolicy.answer). Who may answer, and what they were shown, is the caller's to check.
   */
  answerQuestion(key: string, optionId: string, by: Answerer): AnswerResult {
    return this.policy.answer?.(key, optionId, by) ?? { state: "unknown" };
  }

  /**
   * Tells `listener` of every question as it starts to wait for a person and as it is settled, whoever settles
   * it, synchronously and in that order. As `observe`: quick, skipped when it throws. Returns how to stop.
   */
  observeQuestions(listener: (change: QuestionChange) => void): () => void {
    const own = (change: QuestionChange) => listener(change);
    this.questionObservers.add(own);
    return () => {
      this.questionObservers.delete(own);
    };
  }

  /**
   * Follows a session's log without being a client: in one synchronous step,
   * notes the newest event and adds the listener, so the backlog (the events
   * after `afterSeq` up to that one) and what the listener gets meet without a
   * gap or a double. The listener is called for every event appended after
   * that, in order, for as long as the watch is open: also after the
   * session's backend ends and after it is closed, whose "closed" event it
   * gets. It is never asked a question, never handed a held one, never the
   * most recently active client, and replays nothing it did not ask for: no
   * event numbered `afterSeq` or less reaches the listener, also when that
   * number is past the newest event (one of another database), and none of
   * the backlog, also one that was appended and waits to be handed out
   * because the watch began inside a listener.
   * A listener that throws is skipped, like a dead subscriber.
   */
  watch(id: SessionId, afterSeq: number, listener: (event: EventRecord) => void): SessionWatch {
    this.mustGet(id);
    const through = this.store.newestSeq(id);
    let watchers = this.watchers.get(id);
    if (!watchers) {
      watchers = new Set();
      this.watchers.set(id, watchers);
    }
    const floor = Math.max(afterSeq, through);
    const own = (event: EventRecord) => {
      if (event.seq > floor) {
        listener(event);
      }
    };
    watchers.add(own);
    const store = this.store;
    const set = watchers;
    return {
      through,
      *backlog(batchSize = LOG_READ_BATCH) {
        for (let after = afterSeq; after < through; ) {
          const events = store.eventsAfter(id, after, through, batchSize);
          const last = events.at(-1);
          if (last === undefined) {
            return;
          }
          yield events;
          after = last.seq;
        }
      },
      close: () => {
        set.delete(own);
        if (set.size === 0 && this.watchers.get(id) === set) {
          this.watchers.delete(id);
        }
      },
    };
  }

  /**
   * Tells `listener` of every change to any session: each appended event, and
   * each change of status, mode, title, marks or open questions. Called
   * synchronously where the change happens (an event that a listener appends
   * while another is handed out, right after that one); a listener must be
   * quick, and one that throws is skipped. Returns how to stop.
   */
  observe(listener: (change: SessionChange) => void): () => void {
    const own = (change: SessionChange) => listener(change);
    this.observers.add(own);
    return () => {
      this.observers.delete(own);
    };
  }

  list(): SessionRecord[] {
    return this.store.list();
  }

  get(id: SessionId): SessionRecord | undefined {
    return this.store.get(id);
  }

  activeBackends(): ActiveBackend[] {
    const result: ActiveBackend[] = [];
    for (const [id, session] of this.live) {
      if (session.backend) {
        const record = this.store.get(id);
        if (record) {
          result.push({ sessionId: id, backend: record.backend });
        }
      }
    }
    return result;
  }

  /**
   * Subscribes a client: returns the record, the full replay, and every held
   * permission request (all of which are re-delivered to this client, oldest
   * first, for it to answer in sequence). Not to be called from a listener of
   * `watch` or `observe`: an event that still waits to be handed out is in the
   * replay already, so the client would get it twice.
   */
  attach(id: SessionId, client: SessionClient): AttachResult {
    const record = this.mustGet(id);
    const session = this.ensureLive(id);
    session.subscribers.add(client);
    session.lastActive = client;
    const events = this.store.replay(id);
    const pendingPermissions = this.policy.deliverPending(id, client);
    return { record, events, pendingPermission: pendingPermissions[0], pendingPermissions };
  }

  detach(id: SessionId, client: SessionClient): void {
    const session = this.live.get(id);
    if (!session) {
      return;
    }
    session.subscribers.delete(client);
    if (session.lastActive === client) {
      session.lastActive = [...session.subscribers].at(-1);
    }
  }

  /** Marks a client as the most recently active one for permission routing. */
  markActive(id: SessionId, client: SessionClient): void {
    const session = this.live.get(id);
    if (session?.subscribers.has(client)) {
      session.lastActive = client;
    }
  }

  /**
   * Runs one prompt turn. Appends the prompt verbatim, forwards it to the
   * backend, and appends turn_ended with the backend's stopReason. A second
   * prompt while one is in flight fails with a JSON-RPC error: the ACP path
   * does not queue (a phone's messages do, submit). But one whose answer is there, and that only lasts as long as a
   * workflow, ends for it (outlast). options.beforeTurnEnded
   * runs after the backend's turn resolves but before turn_ended is appended;
   * the review playbook uses it to place its review_report event inside the
   * turn (it must never throw). A prompt is a person sending something, so a
   * queue that waits for one goes on once this turn has ended well. A command
   * that acts without a question is refused, here and in submit, before
   * anything is logged or sent (refusesCommand), and here any prompt where nothing asks.
   */
  async prompt(
    id: SessionId,
    params: PromptRequest,
    client?: SessionClient,
    options?: { beforeTurnEnded?: (stopReason: string) => void },
  ): Promise<PromptResponse> {
    const session = this.ensureLive(id);
    const record = this.mustGet(id);
    if (client) {
      this.markActive(id, client);
    }
    if (refusesCommand(record.backend, params.prompt)) {
      throw new RequestError(INVALID_PARAMS_ERROR_CODE, commandRefusal(record.backend), { sessionId: id });
    }
    const now = this.permissionsNow(id);
    if (now !== "ask") {
      throw new RequestError(INVALID_PARAMS_ERROR_CODE, onlyFromThePhone(id, now), { sessionId: id }); // It has no signature.
    }
    this.endAbandoned(id);
    let isStopped = false;
    if (session.letGo && !session.cancelled) {
      const { released } = session.promptLock;
      session.letGo(true);
      isStopped = await released.then(() => session.cancelled === true); // A Stop or a close right behind this prompt is for it, too.
    }
    if (isStopped || !session.promptLock.tryAcquire("turn")) {
      throw new RequestError(
        PROMPT_IN_FLIGHT_ERROR_CODE,
        "a prompt is already in flight for this session; wait for the turn to end",
        { sessionId: id },
      );
    }
    this.releaseHold(id);
    return await this.startTurn(id, session, (claim) => this.appendAndPublish(id, "prompt", params, claim), params, options);
  }

  /**
   * A phone's message (decision record 0014): starts a turn when none runs, or waits in the session's queue, at
   * most QUEUE_MAX. Answers at once; the turn's result is in the log. Safe to repeat: a message id that the
   * session has had (sent, waiting or taken back) changes nothing and gives what became of it, also after a
   * restart, and the same id with another text or other attachments is refused. A message is a person sending something, so a queue
   * that waits for one goes on: behind it, starting with its oldest message. A new one is refused whose attachments are not all there, or
   * whose words and files are too long together.
   *
   * Where nothing asks (decision record 0018), only a message that was signed for that is taken, from a phone that may
   * choose it. Words that come with a denial are taken there too, but wait until the session asks (keepsBack), and decide
   * nothing about what waits before them.
   *
   * The message that a session was started with waits for a person too when somebody stopped the session since.
   */
  submit(id: SessionId, { attachments: named, ...submitted }: Omit<SubmittedPrompt, "attachments"> & { attachments?: AttachmentRef[] }): SubmitResult {
    const prompt: SubmittedPrompt = { ...submitted, permissions: signedFor(submitted) };
    this.mustGet(id);
    const writing = this.store.writing;
    const known = writing.promptRow(id, prompt.promptId);
    if (known) {
      if (known.textSha256 !== messageSha256(prompt.text, named)) {
        throw new SessionWriteError("prompt_id_reused", "this message id was used for another text or other attachments");
      }
      return { state: known.state === "sent" ? "started" : known.state };
    }
    const now = this.permissionsNow(id);
    const record = this.mustGet(id);
    if (record.status === "closed" || this.closing.has(id)) {
      throw new SessionWriteError("session_closed", `session ${id} is closed`);
    }
    if (refusesCommand(record.backend, phonePrompt(id, prompt).prompt)) {
      throw new SessionWriteError("command_refused", commandRefusal(record.backend));
    }
    if (now !== "ask" && !prompt.withDenial) {
      if (prompt.permissions !== now) {
        throw new SessionWriteError("permissions_changed", `the message was not signed for a session in which ${now} holds`);
      }
      const why = this.whyItAsks(record, now, prompt.deviceId);
      if (why !== undefined) {
        throw new PermissionsRefusedError(why, now, record.backend);
      }
    }
    if (named) {
      prompt.attachments = this.attachments.take(named);
      if (prompt.attachments === undefined) {
        throw new SessionWriteError("attachment_missing", "a picture or file of the message is not on the computer any more");
      }
      if (isTooLarge(prompt.text, prompt.attachments)) {
        throw new SessionWriteError("message_too_large", "the words and the files of the message are too long together");
      }
    }
    this.endAbandoned(id);
    const session = this.ensureLive(id);
    const mayGo = now === "ask" || prompt.permissions === now;
    const stopped = prompt.first === true && session.cancelled === true;
    const decides = mayGo && this.decides(record, prompt.signed);
    const waiting = writing.queueLength(id);
    if (session.promptLock.held || waiting > 0 || !mayGo || stopped) {
      if (waiting >= QUEUE_MAX) {
        throw new SessionWriteError("queue_full", `${QUEUE_MAX} messages wait for session ${id} already`);
      }
      writing.enqueue(id, prompt);
      if (stopped) {
        this.holdQueue(id);
        const payload: ErrorPayload = { message: STOPPED_FIRST, heldFor: "message", promptId: prompt.promptId, notice: true };
        this.appendAndPublish(id, "error", payload);
      } else {
        if (decides) {
          this.releaseHold(id, false);
          session.actedAfterCancel = session.cancelled === true;
        }
        if (prompt.withDenial && now !== "skip" && this.decides(record, prompt.signed)) {
          session.wordsWithDenials = [...(session.wordsWithDenials ?? []), prompt.promptId];
        }
      }
      this.changed({ sessionId: id, kind: "queue" });
      if (!session.promptLock.held) {
        // The queue waited for a person, and no turn runs: its oldest message starts now, if it may.
        this.startNext(id, session);
      }
      return { state: "queued" };
    }
    session.promptLock.tryAcquire("turn");
    this.releaseHold(id, false);
    const params = phonePrompt(id, prompt);
    this.startTurn(id, session, (claim) => this.appendAndPublish(id, "prompt", params, claim), params, { message: prompt }).catch(() => {
      // In the log already: the error event of the turn.
    });
    return { state: "started" };
  }

  /**
   * The messages that wait for a session's turn to end, oldest first, whether they wait for more than that, and then for
   * what. That is known only here, where they were kept back: for the next monadd and another one they wait for a message,
   * and nothing else sends them there.
   */
  queue(id: SessionId): { held: boolean; heldFor?: HeldFor; prompts: QueueEntry[] } {
    this.mustGet(id);
    const prompts = this.store.writing.queue(id);
    return this.store.writing.held(id) ? { held: true, heldFor: this.waitsNowFor(this.live.get(id)), prompts } : { held: false, prompts };
  }

  /**
   * What sends the held queue of a session, as it is now. A choice sends nothing where only a signed message does
   * (sendRefused), nor does "ask again" where another monadd has done that already (endPermissions).
   */
  private waitsNowFor(session: LiveSession | undefined): HeldFor {
    switch (session?.heldFor) {
      case "option":
        return this.decides(this.forMessage(session), false) ? "choice" : "message";
      case "asking":
        return this.store.permissionsRow(session.id) === undefined ? "message" : "asking";
      default:
        return session?.heldFor ?? "message";
    }
  }

  /** A held queue that waited for more than a message can wait for something else now: whoever shows it hears of that. */
  private waitsAnew({ id, heldFor }: LiveSession, before = heldFor): void {
    if (before !== undefined && this.store.writing.held(id)) {
      this.changed({ sessionId: id, kind: "queue" });
    }
  }

  /** The sessions that have messages waiting. */
  queuedSessions(): SessionId[] {
    return this.store.writing.queuedSessions();
  }

  /**
   * Takes a waiting message back: it never runs, and a repeat of its id does not queue it again. Taking one back
   * is a person deciding about the queue (where messages are signed only when it is), so a queue that waited for one goes
   * on with the rest, also after a restart. Throws SessionWriteError "not_queued" for a message that started (or
   * never waited).
   */
  withdraw(id: SessionId, promptId: string, options: { signed?: boolean } = {}): void {
    const record = this.mustGet(id);
    if (!this.store.writing.withdraw(id, promptId)) {
      throw new SessionWriteError("not_queued", "this message does not wait");
    }
    this.endAbandoned(id);
    const decides = this.decides(record, options.signed);
    const session = this.live.get(id);
    if (decides) {
      this.releaseHold(id, false);
      if (session?.cancelled) {
        session.actedAfterCancel = true;
      }
    }
    this.unholdEmpty(id);
    this.changed({ sessionId: id, kind: "queue" });
    if (decides && !session?.promptLock.held && this.store.writing.queueLength(id) > 0 && record.status !== "closed") {
      // After a restart the session is not live yet: the rest goes on all the same.
      this.startNext(id, session ?? this.ensureLive(id));
    }
  }

  /**
   * Takes back every waiting message of a device, at once (decision record 0014): its device was revoked, so none
   * of them runs. A hold stays as it was. Returns how many sessions' queues changed.
   */
  withdrawDevice(deviceId: string): number {
    const sessions = this.store.writing.withdrawDevice(deviceId);
    for (const id of sessions) {
      this.unholdEmpty(id);
      this.changed({ sessionId: id, kind: "queue" });
    }
    return sessions.length;
  }

  /** A held queue that has nothing left to wait is held no more: nothing in it can run. */
  private unholdEmpty(id: SessionId): void {
    if (this.store.writing.queueLength(id) === 0) {
      this.releaseHold(id, false);
    }
  }

  /**
   * How the daemon judges a phone's message, besides the engine's own rule (one that was not signed never goes out where
   * messages are signed): whether the phone may still write there, and whether its device is still paired. Asked as a
   * waiting message starts, as any message goes out to the vendor, and before one that no vendor got goes back to the
   * queue. A gate that throws holds the queue.
   */
  gateQueue(gate: (record: SessionRecord, message: SubmittedPrompt) => QueueVerdict): void {
    this.queueGate = gate;
  }

  /**
   * Whether a phone signs its messages to a session (decision record 0014, D4): in fix mode, where edits need no yes, in
   * a picked folder that was no repository, where the agent reads without a question whatever a person keeps there, and
   * where nothing asks, or not a person (0018).
   */
  signsMessages({ id, mode, permissions = "ask" }: SessionRecord): boolean {
    return mode === "fix" || permissions !== "ask" || this.store.writing.origin(id)?.kind === "folder";
  }

  // ------------------------------------------------------------ who says yes (decision record 0018)

  /**
   * How the daemon says which folders are registered, which phones may choose what, and whether the harness can decide by itself
   * (permissionsJudge).
   * Asked at that choice, at each message and each question there, and by recheckPermissions. Without it, and when it
   * throws, every session asks.
   */
  judgePermissions(judge: PermissionsJudge): void {
    this.permissionsJudge = judge;
  }

  /**
   * How the daemon takes back every one-time number that is open, so that what a phone signed over one and that is still on its way does
   * nothing any more. Called right before a session goes to another AI, the next one at a limit (handOver) or its first one (goBack): that
   * nothing asks was signed for the one before, and must not come behind the change and hold for the other one. Where it throws, the
   * session stays where it is.
   */
  takeBackNumbers(takeBack: () => void): void {
    this.takesBackNumbers = takeBack;
  }

  /** Why this phone cannot choose that a session stops asking; undefined where it can (whyItAsks). Changes nothing. */
  whyNot(id: SessionId, to: Unasked, deviceId: string): PermissionsRefusal | undefined {
    return this.whyItAsks(this.mustGet(id), to, deviceId);
  }

  /** Whether a model that a session is to name is known to have no automatic mode. */
  modelCannotDecide(model: string | undefined): boolean {
    return model !== undefined && this.cannotDecide.has(model);
  }

  /** Who says yes in a session, as it is written down. Changes nothing. */
  permissionsOf(id: SessionId): PermissionsState {
    this.mustGet(id);
    const row = this.store.permissionsRow(id);
    if (row === undefined) {
      return { permissions: "ask" };
    }
    const until = this.store.ownsRun(row, this.pid) ? this.freeUntil(id) : undefined;
    return {
      permissions: row.permissions,
      ...(row.deviceId === null ? {} : { deviceId: row.deviceId }),
      ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
    };
  }

  /**
   * The choice of a person, signed on a phone, that something else than a person says yes in a session. The caller has
   * checked the signature, and that it covered this choice. Throws PermissionsRefusedError where it is not possible
   * (whyItAsks), and SessionWriteError "turn_running" while an answer or a switch of the mode runs: nobody chose it for
   * what that does. A question that is open stays a person's. "same" when it is so already, which changes nothing.
   *
   * `stillCounts` is asked in the step that writes it: whether what was signed was not taken back meanwhile. Another monadd on the same
   * database can have given the session to another AI since the signature was checked (takeBackNumbers), or had it ask. Where it does not
   * count any more, that is SessionWriteError "permissions_changed", as where who says yes has changed.
   */
  setPermissions(id: SessionId, to: Unasked, by: { deviceId: string; name: string }, stillCounts: () => boolean = () => true): "same" | "changed" {
    const from = this.permissionsNow(id);
    const record = this.mustGet(id);
    if (record.status === "closed" || this.closing.has(id)) {
      throw new SessionWriteError("session_closed", `session ${id} is closed`);
    }
    const session = this.ensureLive(id);
    const busy = () => new SessionWriteError("turn_running", "who says yes in a session can only change between two answers");
    if (session.switching) {
      throw busy(); // Its record may name either mode by now.
    }
    const why = this.whyItAsks(record, to, by.deviceId);
    if (why !== undefined) {
      throw new PermissionsRefusedError(why, to, record.backend);
    }
    const was = this.store.permissionsRow(id);
    if (was?.permissions === to && this.store.ownsRun(was, this.pid)) {
      return "same";
    }
    if (session.promptLock.held || this.shuttingDown || this.takenOver(id)) {
      throw busy();
    }
    const payload: PermissionsChangedPayload = {
      from,
      to,
      by: deviceLabel(by.name),
      deviceId: by.deviceId,
      reason: "person",
      message: stopsAsking(to, record.backend),
    };
    try {
      this.appendAndPublish(id, "permissions_changed", payload, () => {
        this.store.setPermissions(id, was, { permissions: to, deviceId: by.deviceId, pid: this.pid }); // From here on nobody else writes.
        if (!stillCounts()) {
          throw new PermissionsMovedError(`what was signed for session ${id} was taken back meanwhile`);
        }
        this.countFree(session); // Before the event is handed out, which can start a look at the session.
      });
    } catch (error) {
      if (error instanceof PermissionsMovedError) {
        throw new SessionWriteError("permissions_changed", error.message);
      }
      throw error;
    }
    if (to === "auto") {
      this.leaveUltracode(id, { kind: "device", ...by });
    }
    this.waitsAnew(session);
    return "changed";
  }

  /**
   * A session that goes where it cannot have ULTRACODE keeps of that the effort that it runs at, as if a person had chosen it. Its next message
   * would be refused otherwise.
   */
  private leaveUltracode(id: SessionId, by?: Answerer): void {
    const record = this.mustGet(id);
    if (record.effort === ULTRACODE) {
      this.setOptions(id, { ...runOptions(record), effort: ULTRACODE_EFFORT }, by);
    }
  }

  /**
   * A person is asked again, from the next question on: at any moment, whoever wants it, also in the middle of an answer,
   * and for a session of another monadd. Where the vendor decided by itself, the answer that runs is stopped, because it was
   * opened without what makes it ask. False when the session asked already.
   */
  askAgain(id: SessionId, by: Answerer = { kind: "computer" }): boolean {
    this.mustGet(id);
    return this.endPermissions(id, "person", by);
  }

  /**
   * Looks at every session in which something else than a person says yes, and ends that where the computer does not allow
   * it any more: a phone lost the right or its pairing, or a folder left the list. Whoever changes one of these calls it.
   * A question or a message finds out by itself, also what another process changed. Returns how many ask again.
   */
  recheckPermissions(): number {
    const before = this.store.sessionsNotAsking().filter((id) => this.store.permissionsRow(id) !== undefined);
    return before.filter((id) => {
      try {
        return this.permissionsNow(id) === "ask";
      } catch (error) {
        // It is not written down, and nothing says yes there all the same (asksAgain). The next look writes it.
        console.error(`monadd: that session ${id} asks again could not be written down yet: ${errorMessage(error)}`);
        return false;
      }
    }).length;
  }

  /**
   * Who says yes in a session now, for everything that is decided by it: what is over is ended here first, with its event.
   * That its monadd is gone, that an hour went by while this computer slept and no timer ran, or that the session, its
   * folder or the phone that chose it may not have it any more.
   */
  private permissionsNow(id: SessionId): Permissions {
    const row = this.store.permissionsRow(id);
    if (row === undefined) {
      return "ask";
    }
    const end = (reason: PermissionsReason, by?: Answerer): Permissions => {
      this.endPermissions(id, reason, by);
      return "ask";
    };
    const wanted = this.live.get(id)?.asksAgain;
    if (wanted) {
      return end(wanted.reason, wanted.by);
    }
    const ours = this.store.ownsRun(row, this.pid);
    if (!ours && this.runnerStopped(row)) {
      return end("restart");
    }
    const why = this.whyItAsks(this.mustGet(id), row.permissions, row.deviceId ?? undefined);
    if (why !== undefined) {
      return end(ENDS_FOR[why] ?? "computer");
    }
    const until = ours ? this.freeUntil(id) : undefined;
    return until !== undefined && until <= Date.now() ? end("hour") : row.permissions;
  }

  /** When a session in which nothing asks asks again, undefined while an answer runs: that is never cut. */
  private freeUntil(id: SessionId): number | undefined {
    const session = this.live.get(id);
    return session?.promptLock.inTurn ? undefined : session?.freeUntil;
  }

  /** whyItAsks for a session that is there, and a phone. */
  private whyItAsks(record: SessionRecord, to: Unasked, deviceId: string | undefined) {
    let facts: PermissionsFacts = { registered: false, allowed: false };
    try {
      facts = this.permissionsJudge?.(record, deviceId, to) ?? facts;
      const deciding = this.live.get(record.id)?.deciding;
      if (facts.canDecide === true && this.modelCannotDecide(deciding ? deciding.model : record.model)) {
        facts = { ...facts, canDecide: "model_cannot" }; // An answer that runs has the model that it began with.
      }
    } catch (error) {
      console.error(`monadd: judging who says yes in session ${record.id} failed: ${errorMessage(error)}`);
    }
    const { mode, backend, trust, pr } = record;
    const origin = this.store.writing.origin(record.id)?.kind;
    return whyItAsks(to, { mode, backend, trust, pullRequest: pr !== undefined, origin, ...facts });
  }

  /**
   * Whether monad says yes by itself to what the agent of a session asks at this moment: only in the monadd in which a
   * phone chose that, and only while an answer to a message runs that was signed for it, that nobody stopped, and whose
   * phone may still choose it. Then it gives the number in the log of that message, so that whoever waits in between can tell
   * that it is still the same answer. At every other moment a person is asked: a vendor works on by itself after Stop,
   * between two answers and while it exits.
   */
  private answersItself(id: SessionId): number | undefined {
    const session = this.live.get(id);
    const message = session?.message; // Of the answer that runs.
    if (!message || !session.sent || session.cancelled || this.shuttingDown) {
      return undefined; // A close says that its turn is cancelled too, as it begins.
    }
    return this.holdsFor(id, "skip", message) ? session.promptSeq : undefined;
  }

  /** Whether `to` is so in a session now for the answer to this message: chosen in this monadd, and signed by a phone that may still choose it. */
  private holdsFor(id: SessionId, to: Unasked, message: SubmittedPrompt): boolean {
    if (this.permissionsNow(id) !== to || signedFor(message) !== to) {
      return false;
    }
    const row = this.store.permissionsRow(id);
    return row !== undefined && this.store.ownsRun(row, this.pid) && this.whyItAsks(this.mustGet(id), to, message.deviceId) === undefined;
  }

  /**
   * Whether the vendor may still decide by itself for the answer that runs. It asks nobody, so this is looked at as each call
   * of its begins and every moment (LOOK_AT_DECIDING_MS): the phone whose message that is can lose the right, and another
   * monadd on the same database can have the session ask. Where it may not, the answer is stopped. Never throws.
   */
  private checkDeciding(session: LiveSession): void {
    const { id, deciding, message } = session;
    if (!deciding || deciding.stopped || !message) {
      return;
    }
    try {
      if (this.holdsFor(id, "auto", message)) {
        return;
      }
      this.stopDeciding(session);
      const row = this.store.permissionsRow(id);
      if (row && this.store.ownsRun(row, this.pid)) {
        // The session stays as another phone chose it. Where it is over for the session, that has its own event.
        this.appendAndPublish(id, "error", { message: SENDER_MAY_NOT, notice: true } satisfies ErrorPayload);
      }
    } catch (error) {
      console.error(`monadd: judging the answer that runs in session ${id} failed: ${errorMessage(error)}`);
    }
  }

  /**
   * The vendor may not decide by itself any more. Its rules cannot be changed while it runs, and in its asking mode the
   * person's own allow rules would count. So the answer is stopped, by a cancel, and with its end the vendor goes
   * (finishTurn), or after a while without that. It is no Stop of a person's: what waits goes on, and asks.
   */
  private stopDeciding(session: LiveSession, by?: Answerer): boolean {
    const { id, backend, deciding } = session;
    if (!backend || !deciding || !session.sent || !session.promptLock.inTurn) {
      return false; // A message that has not left yet goes to another vendor (runTurn).
    }
    if (deciding.stopped) {
      return true;
    }
    deciding.stopped = true;
    setTimeout(() => {
      if (session.backend === backend) {
        this.dropBackend(session).catch((error) => console.error(`monadd: ending the vendor of session ${id} failed: ${errorMessage(error)}`));
      }
    }, this.stopDecidingMs).unref?.();
    backend.cancel().catch(() => {});
    this.policy.cancel(id, by ?? null);
    return true;
  }

  /**
   * A session asks again, with the event that says why, and a queue that waited for that goes on. `by` is the person who
   * wanted it, absent where it ended by itself. That holds here before it is written down, and also when that fails.
   */
  private endPermissions(id: SessionId, reason: PermissionsReason, by?: Answerer): boolean {
    const session = this.live.get(id);
    let stopped = false;
    if (session) {
      session.asksAgain = { reason, by };
      stopped = this.stopDeciding(session, by);
    }
    const row = this.store.permissionsRow(id);
    if (row === undefined) {
      if (session) {
        session.asksAgain = undefined;
      }
      return false;
    }
    try {
      this.appendAndPublish(id, "permissions_changed", endOfPermissions(row, reason, by, stopped), () => this.store.setPermissions(id, row, null));
    } catch (error) {
      if (error instanceof PermissionsMovedError) {
        return this.endPermissions(id, reason, by); // By another monadd, since it was read.
      }
      throw error;
    }
    this.asksNow(session, row, reason);
    return true;
  }

  /** What follows here once it is written down that a session asks again. `row` is what was so before. */
  private asksNow(session: LiveSession | undefined, row: PermissionsRow, reason: PermissionsReason): void {
    if (this.runnerStopped(row)) {
      this.store.forgetRunner(row); // One that runs needs its locks, to say so of its other sessions.
    }
    if (session) {
      clearTimeout(session.freeTimer);
      session.freeUntil = undefined;
      session.asksAgain = undefined;
      if (session.heldFor === "asking" && reason === "mode") {
        session.heldFor = "switch"; // As that ends it is decided whether the queue goes on (setMode).
      } else if (session.heldFor === "asking") {
        this.goOn(session);
      }
      this.waitsAnew(session);
      session.letGo?.(); // What waited until the session asks may go out now.
    }
  }

  /**
   * A session goes to another AI (`move`), with the `line` that says so. What nothing asked about was chosen for the one before, so it ends in
   * the same step, before that line. Where any of it cannot be written, or `move` throws, the session is with that one as it was, and no event
   * says otherwise. Nothing of the one before runs any more, so there is no answer to stop (endPermissions).
   */
  private goesTo(session: LiveSession, line: ErrorPayload, move: () => void, by?: Answerer): void {
    const { id } = session;
    let ended = undefined as { row: PermissionsRow; event: EventRecord } | undefined;
    const event = this.store.append(id, "error", line, () => {
      move(); // First, since it waits for another program that writes. From here on no other one can.
      const row = this.store.permissionsRow(id);
      const asks = () => this.store.setPermissions(id, row, null);
      ended = row && { row, event: this.store.append(id, "permissions_changed", endOfPermissions(row, "handover", by), asks) };
    });
    if (ended === undefined) {
      session.asksAgain = undefined; // It asked already, as somebody wanted it.
      this.publishCommitted(event);
      return;
    }
    this.toPublish.push(ended.event);
    this.publishCommitted(event);
    this.asksNow(session, ended.row, "handover");
  }

  /** The time without a message begins now: a phone chose that nothing asks, or the answer to one that went out has ended. */
  private countFree(session: LiveSession): void {
    session.freeUntil = Date.now() + this.permissionsEndMs;
    this.scheduleFreeEnd(session);
  }

  private scheduleFreeEnd(session: LiveSession): void {
    clearTimeout(session.freeTimer);
    if (session.freeUntil === undefined || this.shuttingDown) {
      return;
    }
    session.freeTimer = setTimeout(() => {
      try {
        if (this.live.get(session.id) !== session || this.shuttingDown) {
          return;
        }
        const row = this.store.permissionsRow(session.id);
        if (row === undefined || !this.store.ownsRun(row, this.pid)) {
          session.freeUntil = undefined; // Another monadd ended it, or has it now.
          return;
        }
        this.permissionsNow(session.id);
        this.scheduleFreeEnd(session); // A timer can be early.
      } catch (error) {
        // A store that closes as monadd stops; a timer must never take monadd down.
        console.error(`monadd: the end of what a phone chose for session ${session.id} failed: ${errorMessage(error)}`);
      }
    }, Math.max(1, session.freeUntil - Date.now()));
    session.freeTimer.unref?.();
  }

  /**
   * The session as a message finds it that goes out now: in fix mode also while the computer switches it to that. Such a
   * switch waits for git or for the vendor that starts, but for no turn, so it ends in the one that the message begins.
   */
  private forMessage(session: LiveSession): SessionRecord {
    const record = this.mustGet(session.id);
    return session.switching?.to === "fix" ? { ...record, mode: "fix" } : record;
  }

  /**
   * Why a phone's message may not go out now, or undefined when it may: the one judgement of it, as it leaves the queue, as
   * the backend sends it and as it goes back.
   */
  private keepsBack(session: LiveSession, message: SubmittedPrompt): KeptBack | undefined {
    // First: it can end what the records below say. With the next AI at a limit the session asks again in any case (handOver).
    const now = session.takeover?.next ? "ask" : this.permissionsNow(session.id);
    const inMode = (record: SessionRecord): KeptBack["why"] | undefined => {
      const verdict = this.judge(record, message);
      if (verdict !== "start") {
        return verdict === "withdraw" ? "over" : "notWritable";
      }
      if (now !== "ask" && (signedFor(message) !== now || this.whyItAsks(record, now, message.deviceId) !== undefined)) {
        return "notSignedForThis";
      }
      return this.decides(record, message.signed) ? undefined : "notSigned";
    };
    const kept = (why: KeptBack["why"], more?: Pick<KeptBack, "switching">): KeptBack => ({
      why,
      ...(why === "notSignedForThis" && now !== "ask" ? { now } : {}),
      ...more,
    });
    const why = inMode(this.forMessage(session));
    // Only while a switch to fix mode runs is there another mode to go back to, in which the message can be right.
    const record = this.mustGet(session.id);
    const from = session.switching?.to === "fix" ? (session.switching.from ?? record.mode) : undefined;
    const whyBefore = why && from ? inMode({ ...record, mode: from }) : why;
    if (whyBefore) {
      return kept(whyBefore);
    }
    if (this.shuttingDown) {
      return kept("ending");
    }
    return why && kept(why, { switching: true });
  }

  /** Whether a phone's act is a person's decision about a held queue: where messages are signed, only a signed one is. */
  private decides(record: SessionRecord, signed: boolean | undefined): boolean {
    return signed === true || !this.signsMessages(record);
  }

  /**
   * The part of a turn that cannot wait: the prompt goes into the log (`append`) and the session is running, both
   * before this returns and in one transaction, for which `append` takes the claim: a crash between the two would
   * leave a message that counts as sent in an idle session, and nothing would say so. `append` gives the prompt as it
   * is in the log. A failure there is in the log
   * as before (an error event, the session idle) and is thrown here, at once. The caller holds the prompt lock; the
   * turn gives it back when it ends.
   */
  private startTurn(
    id: SessionId,
    session: LiveSession,
    append: (claim: () => void) => EventRecord,
    params: PromptRequest,
    options?: TurnOptions,
  ): Promise<PromptResponse> {
    let runsOn: RunOptions;
    try {
      // A new turn: the vendor may leave the mode and be set back again.
      session.vendorModeRestores = undefined;
      session.cancelled = false;
      session.sent = false;
      session.hadIt = undefined;
      session.goingOut = session.backend?.unfinished?.() && Promise.withResolvers();
      session.shortened = false;
      session.actedAfterCancel = false;
      session.wordsWithDenials = undefined;
      session.heldFor = undefined;
      session.message = options?.message;
      clearTimeout(session.freeTimer);
      clearTimeout(session.idleTimer);
      session.promptSeq = append(() => this.store.setStatus(id, "running", this.pid)).seq;
      // Read in the step that put the prompt in the log: a change from now on is for the next one. Only another provider
      // is for this one too, as long as none has begun to answer it (runTurn).
      runsOn = runOptions(this.mustGet(id));
      this.changed({ sessionId: id, kind: "status" });
    } catch (error) {
      try {
        this.appendAndPublish(id, "error", {
          message: error instanceof Error ? error.message : String(error),
        });
        this.turnOver(id);
      } finally {
        this.finishTurn(id, session, "failed");
      }
      throw error;
    }
    return this.runTurn(id, session, params, runsOn, options);
  }

  private async runTurn(
    id: SessionId,
    session: LiveSession,
    params: PromptRequest,
    runsOn: RunOptions,
    options?: TurnOptions,
  ): Promise<PromptResponse> {
    let ended: "ok" | "stopped" | "failed" = "failed";
    const before = session.backend;
    let given: SessionBackend | undefined; // The vendor that was given the message, to send it.
    const message = options?.message;
    let kept: KeptBack | undefined;
    let mark: string | undefined; // Where the settings said that the provider is as the backend heard what to run on.
    let moved = false; // It is another AI, provider, address or key since then, so the message goes there, or with that.
    let deciding: Deciding | undefined; // Of the vendor that has the message, when that decides by itself.
    let looks: ReturnType<typeof setInterval> | undefined; // Whether it still may (checkDeciding).
    let asks = false; // It may not any more, or cannot, so the message goes to one that asks.
    // The backend asks this as it sends the message (SessionBackend.prompt), so what is so then counts: a vendor that starts
    // or takes a model can need any time.
    const beforeSend = (outdated = false, nobodyHasIt = false) => {
      // Another monadd can have closed the session too.
      const over = session.cancelled || this.mustGet(id).status === "closed" || (this.shuttingDown && !message);
      kept = over ? { why: "over" } : message && this.keepsBack(session, message);
      if (kept) {
        session.sent = false;
        throw new NotSentError(kept);
      }
      asks = deciding !== undefined && !(message && this.holdsFor(id, "auto", message));
      if (asks) {
        session.sent = false;
        throw new Error("the session asks again since the vendor started");
      }
      const provider = providerName(runsOn.backend);
      const { takeover } = session;
      const isNext = takeover?.next !== undefined; // Until here the session was another one's.
      const now = this.mustGet(id); // Another model of the same AI is for the next message.
      moved = outdated || (!isNext && aiOf(runsOn.backend, runsOn.model) !== aiOf(now.backend, now.model)) || this.receiverOf?.(runsOn.backend)?.mark !== mark;
      if (moved) {
        session.sent = false;
        throw new Error("the provider or its settings changed before the message was sent");
      }
      if (isNext) {
        this.judgeNext(session); // Also before it only counts: the whole chat goes out for that.
        if (nobodyHasIt) {
          takeover.lateAt = undefined; // To count a chat can mean to read it, for which a slow model needs its time.
          return; // So nothing is written, and the session stays with the one before.
        }
        this.handOver(session, provider !== undefined && mark !== undefined ? [[provider, mark]] : []);
      } else if (provider !== undefined && mark !== undefined && this.store.agreed(id).get(provider) !== mark) {
        this.store.agree(id, [[provider, mark]]); // It has the chat from here on.
      }
      session.sent = true;
      session.sentOn = runsOn;
      this.wentOut(session);
      if (deciding) {
        looks = setInterval(() => this.checkDeciding(session), this.lookAtDecidingMs);
        looks.unref?.();
      }
    };
    try {
      let backend: SessionBackend | undefined;
      let response: PromptResponse | undefined;
      // Once, and again each time that the provider or its settings change before one begins to answer, or that it reached its limit.
      while (!response) {
        const { takeover } = session;
        const next = takeover?.next; // Who is to go on with the message at a limit, and does not have it yet.
        moved = false;
        try {
          if (!backend) {
            const starts = this.backendFor(session, runsOn, message);
            ({ backend, deciding } = await (takeover && next ? inTime(takeover, starts) : starts));
            given = backend;
          }
          mark = this.receiverOf?.(runsOn.backend)?.mark; // First: what changes in between is seen as the message leaves.
          backend.useOptions?.(runsOn);
          if (!next) {
            this.mustBeAgreed(id, runsOn.backend, mark); // To the next one the person did, on the list.
          }
          const answer = backend.prompt(
            this.forVendor(session, params, runsOn),
            next
              ? (...how) => {
                  mustBeWanted(next);
                  beforeSend(...how);
                }
              : beforeSend,
          );
          if (takeover && next) {
            await inTime(takeover, Promise.race([answer, next.taken.promise]));
          }
          const answered = await answer;
          if (next?.state === "starts" && answered.stopReason === "max_tokens") {
            throw new NoRoomError(`the chat is too long for ${runsOn.backend}`);
          }
          response = answered;
        } catch (error) {
          if (moved && next?.state !== "givenUp") {
            runsOn = next?.state === "starts" ? runsOn : runOptions(this.mustGet(id));
            if (session.runs !== startedFor(runsOn)) {
              [backend, deciding] = [undefined, undefined]; // Another AI has the session, by another monadd, and with that the message.
            }
            continue;
          }
          if (error instanceof CannotDecideError && !kept && !session.sent) {
            this.doesNotDecide(session, runsOn, error);
            asks = true;
          }
          if (asks) {
            asks = false;
            ({ backend, deciding } = await this.backendFor(session, runsOn, message));
            given = backend;
            continue;
          }
          if (deciding?.stopped) {
            response = { stopReason: "cancelled" }; // It did not end the answer by itself, so it was ended.
            continue;
          }
          clearInterval(looks);
          if (error instanceof LimitReachedError) {
            session.leftBehind = error.leftBehind;
          }
          const goesOn = await this.nextFor(session, error, runsOn, params.prompt, next, kept);
          if (goesOn === "stopped") {
            this.tellLimit(session);
            given = undefined;
            response = { stopReason: "cancelled" };
            continue;
          }
          if (goesOn) {
            runsOn = goesOn;
            [backend, deciding] = [undefined, undefined];
            continue;
          }
          if (!kept) {
            throw error;
          }
          if (kept.why !== "over") {
            if (kept.why === "notWritable" && !kept.switching && backend !== before) {
              await this.dropBackend(session); // The next message needs one that starts in the folder as it is then.
            }
            throw new NotSentError(kept); // Whatever the backend made of it.
          }
          response = { stopReason: "cancelled" };
        }
      }
      const unfinished = given?.unfinished?.();
      if (unfinished) {
        response = await this.outlast(session, response, unfinished);
      }
      if (isOver(session)) {
        return response; // The close said how this turn ended.
      }
      options?.beforeTurnEnded?.(response.stopReason);
      const { brings } = session;
      const isTold = brings !== undefined && session.sent && response.stopReason === "end_turn";
      this.appendAndPublish(
        id,
        "turn_ended",
        { stopReason: response.stopReason, ...endOf(session, response) },
        // After any other end it may not have read the record, and the next message has it again.
        isTold ? () => this.store.next.caughtUp(id, brings.ai, brings.behind) : undefined,
      );
      this.turnOver(id);
      // A message that the gate took back is no end that a person waits for: what other devices sent goes on. A cancel
      // and a close hold it all the same (finishTurn).
      ended = kept || deciding?.stopped || response.stopReason === "end_turn" ? "ok" : "stopped";
      return response;
    } catch (error) {
      if (isOver(session)) {
        throw error;
      }
      this.tellLeftBehind(session, "stays");
      let notSent: KeptError | undefined =
        error instanceof SessionOptionError || error instanceof BackendSetupError || error instanceof NotSentError ? error : undefined;
      if (notSent) {
        session.sent = false; // A vendor's program can also end with the message on its way there.
      } else if (!session.sent) {
        // Did the end of monadd or a switch of the mode take the vendor from the message? One that failed by itself, or
        // that monad stopped for what it did, fails the turn: the next one could do the same, without an end.
        if (this.shuttingDown) {
          notSent = new NotSentError({ why: "ending" });
        } else if (given && session.switching?.stopped === given) {
          notSent = new NotSentError({ why: "switchFailed", switching: true });
        }
      }
      // A close says that the turn is cancelled too, as it begins. The end of monadd does not: the message waits for the next one. Not
      // where another AI had it before its limit, and began to do what it says.
      if (notSent && message && !session.hadIt && !session.cancelled && !this.takenOver(id)) {
        ended = this.putBack(session, message, notSent, runsOn) ? "ok" : "failed";
      } else {
        const limit = error instanceof LimitReachedError ? error.ended : undefined;
        this.appendAndPublish(id, "error", { message: loggedMessage(id, error), ...endOf(session), ...(limit && { limit }) });
      }
      this.turnOver(id);
      throw error;
    } finally {
      clearInterval(looks);
      this.giveUpNext(session);
      session.takeover = undefined;
      this.finishTurn(id, session, ended);
    }
  }

  /**
   * What the next AI of the person's list runs on, for it to go on with the message of the running turn: where the AI that had that reached
   * its limit, where the one that was to go on could not (`tried`), and where the vendor of the one that has it now never got it. "stopped":
   * somebody ended the turn meanwhile. Undefined where the error is the end of the turn as ever, because it is about something else or
   * somebody had stopped the turn before. Throws the one that ends it where nobody goes on at the limit: because this chat is none for that
   * (endsHere), or with one sentence where nobody of the list can, or is to any more.
   *
   * The AI before is ended here, but the session stays with it until the next one takes the message (handOver). Every wait on the way ends
   * at once with a Stop, a close, the end of monadd and another mode, and each AI has only so long (nextStartMs).
   */
  private async nextFor(
    session: LiveSession,
    error: unknown,
    runsOn: RunOptions,
    prompt: PromptRequest["prompt"],
    tried: NextToGoOn | undefined,
    kept: KeptBack | undefined,
  ): Promise<RunOptions | "stopped" | undefined> {
    const { id } = session;
    const isStopped = () => session.cancelled === true || this.shuttingDown || this.mustGet(id).status === "closed";
    const { takeover: before } = session;
    if (before && tried && tried.state !== "hasIt") {
      const hasStarted = session.backend !== undefined;
      this.giveUpNext(session);
      if (kept?.why === "over") {
        return "stopped"; // Its phone was revoked.
      }
      if (kept) {
        before.isOff = this.whyNobody(session) ?? NO_PHONE;
      } else if (before.isOff === undefined && !before.ends.signal.aborted && !before.failed.has(tried.entry.ai)) {
        before.failed.set(tried.entry.ai, whyNotNext(id, tried.entry, error, hasStarted));
      }
    } else if (!session.sent || isStopped()) {
      return undefined;
    } else if (error instanceof LimitReachedError) {
      const from = this.namesOf(this.mustGet(id)).nameOf(runsOn);
      const ends = this.endsHere(session, error, runsOn, prompt, from.name);
      if (ends) {
        throw ends;
      }
      const said = saidInChat(this.store.replay(id, session.promptSeq), error.message);
      session.hadIt = session.sentOn;
      session.takeover = {
        limit: { ai: aiOf(runsOn.backend, runsOn.model), name: from.name, says: `${from.name} ${atItsLimit(error.until)}`, error },
        from: { from, ...(error.until === undefined ? {} : { until: error.until }), ...(said === undefined ? {} : { said }) },
        failed: new Map([...(before?.failed ?? [])].filter(([ai]) => !before?.unseen.has(ai))),
        unseen: new Set(),
        passed: new Map(),
        ends: new AbortController(),
        lateAt: 0,
      };
    } else if (before && (error instanceof BackendSetupError || error instanceof NoRoomError)) {
      const from = this.namesOf(this.mustGet(id)).nameOf(runsOn);
      const why = error instanceof NoRoomError ? hasNoRoom(from.name) : clauseOf(from.name, "did not get the message", loggedMessage(id, error));
      before.failed.set(aiOf(runsOn.backend, runsOn.model), why);
      session.takeover = { ...before, from: { from }, isAtNoLimit: true, ends: new AbortController() };
    } else {
      return undefined;
    }
    session.sent = false; // Nobody has it now, so nothing is answered by itself.
    session.checksAllowed = [];
    const takeover = session.takeover as Takeover;
    const { limit, ends } = takeover;
    const fails = (sentence: string, why: ReachedLimit["next"] = "nobody") => {
      // Somebody can have switched the list off meanwhile. One that has the chat by now is another one as well: the sentence says why it
      // did not go on, and "off" would say beside that that nobody else is on the list.
      const hasOthers = this.store.next.list().some(({ ai }) => ai !== limit.ai);
      return endsAt(limit.error, limit.name, hasOthers ? why : "off", sentence);
    };
    if (session.deciding) {
      await this.endBefore(session, takeover); // As with the end of every answer of its (finishTurn), whoever goes on.
    }
    for (;;) {
      if (isStopped()) {
        return "stopped";
      }
      const isOff = takeover.isOff ?? this.whyNobody(session) ?? (ends.signal.aborted ? OTHER_MODE : undefined);
      if (isOff !== undefined) {
        const sentence = nobodyMay(limit.says, isOff, isOff === NO_PHONE ? "once a phone may write here again" : undefined);
        throw fails(sentence, isOff === OTHER_MODE || isOff === OTHER_FOLDER ? "not_here" : "nobody");
      }
      const entry = await this.chooseNext(session, takeover, prompt);
      if (ends.signal.aborted) {
        continue;
      }
      if (!entry) {
        takeover.passed.delete(limit.ai); // The sentence begins with that one.
        const passed = [...takeover.passed.values()];
        throw fails(passed.length === 0 ? nobodyMay(limit.says, "nobody else is on the list any more") : nobodyCould(limit.says, passed, this.wayBack(id)));
      }
      await this.endBefore(session, takeover); // Two would work in one folder.
      if (ends.signal.aborted) {
        continue;
      }
      for (const call of callsWithoutEnd(this.store.replay(id, session.promptSeq))) {
        const update = { sessionUpdate: "tool_call_update" as const, toolCallId: call.toolCallId, status: "failed" as const, _meta: { [CUT_OFF_META_KEY]: true } };
        this.appendAndPublish(id, "update", { sessionId: call.sessionId, update } satisfies SessionNotification);
      }
      const had = this.store.next.ofSession(id).find(({ ai }) => ai === entry.ai);
      takeover.lateAt = Date.now() + this.nextStartMs;
      takeover.next = { entry, agentSessionId: had?.agentSessionId, behind: had?.behind ?? 0, held: [], state: "starts", taken: Promise.withResolvers() };
      return runOptions(entry);
    }
  }

  /**
   * Says of the limit what the chat does not have yet, where a turn is stopped before anybody went on: its end names none. Claude Code and
   * Codex write a sentence about it there and opencode does not. Nothing in a session that was closed, which has had its last word.
   */
  private tellLimit(session: LiveSession): void {
    const { id, takeover } = session;
    if (this.closedSince(session) || this.mustGet(id).status === "closed") {
      return;
    }
    this.tellLeftBehind(session, "ends");
    if (takeover && !takeover.isAtNoLimit && takeover.from.said === undefined) {
      this.appendAndPublish(id, "error", { message: `${takeover.limit.says}.`, notice: true } satisfies ErrorPayload);
    }
  }

  /** Says what the AI at its limit left behind, once, as soon as it is known what becomes of that one (LimitReachedError.leftBehind). */
  private tellLeftBehind(session: LiveSession, now: "stays" | "ends"): void {
    const said = session.leftBehind?.[now];
    session.leftBehind = undefined;
    if (said) {
      this.appendAndPublish(session.id, "error", said);
    }
  }

  /** Ends the AI that had the message before the next one. How long that can take is its vendor's to bound, and the end of the change ends the wait. */
  private async endBefore(session: LiveSession, { ends }: Takeover): Promise<void> {
    const { id } = session;
    this.tellLeftBehind(session, "ends");
    const dropped = this.dropBackend(session);
    if (this.mustGet(id).status === "waiting_for_permission") {
      this.setStatus(id, "running"); // What it asked is taken back, and the turn goes on.
    }
    await inTime({ ends }, dropped).catch(() => {});
    session.checksAllowed = []; // Until its end somebody could still say yes to what it asked.
  }

  /**
   * The error that ends the turn at a limit in a chat where no other AI goes on, or undefined where one is to: somebody else is on the list,
   * and it is a session that a person talks with in a folder that they agreed to for that. Not with a command, which means what the one
   * before makes of it. It has the vendor's words, with a sentence more where only the folder is in the way, and where nobody is left but
   * the session's first AI, which a person brings back. `name` is what the chat calls the one at its limit.
   */
  private endsHere(
    session: LiveSession,
    error: LimitReachedError,
    { backend, model }: RunOptions,
    prompt: PromptRequest["prompt"],
    name: string,
  ): LimitReachedError | undefined {
    const { id } = session;
    const list = this.store.next.list();
    if (!this.next || list.length === 0) {
      return endsAt(error, name, "off");
    }
    if (!list.some(({ ai }) => ai !== aiOf(backend, model))) {
      const back = this.wayBack(id);
      return endsAt(error, name, "off", back === "" ? error.message : `${asSentence(error.message)}${back}`);
    }
    const record = this.mustGet(id);
    if (record.mode !== "interactive" || session.switching || record.pr || record.parentId || beginsWithCommand(backend, prompt)) {
      return endsAt(error, name, "not_here");
    }
    if (this.next.allows(record)) {
      return undefined;
    }
    const isPicked = this.store.writing.origin(id) !== undefined;
    return endsAt(error, name, "not_here", isPicked ? error.message : onlyRegistered(error.message, record.cwd, existsSync(join(record.cwd, ".git"))));
  }

  /** Why nobody goes on any more in a session in which somebody was to, whoever it is; undefined where that is as it was. */
  private whyNobody(session: LiveSession): string | undefined {
    const record = this.mustGet(session.id);
    if (session.switching || record.mode !== "interactive") {
      return OTHER_MODE;
    }
    return this.next?.allows(record) ? undefined : OTHER_FOLDER;
  }

  /**
   * The first of the list that can go on with this message, and in `passed` why each before it cannot. Undefined where none can, or
   * nobody is to any more.
   */
  private async chooseNext(session: LiveSession, takeover: Takeover, prompt: PromptRequest["prompt"]): Promise<NextAi | undefined> {
    const { from: hasChat } = takeover.from; // The one at its limit, also after another one was to go on for it and could not.
    const had = this.store.next.ofSession(session.id);
    const passed = new Map(takeover.failed);
    let chosen: NextAi | undefined;
    const { list } = this.namesOf(this.mustGet(session.id));
    for (const [at, entry] of list.entries()) {
      if (entry.ai === aiOf(hasChat.backend, hasChat.model) || passed.has(entry.ai)) {
        continue;
      }
      takeover.lateAt = Date.now() + this.nextStartMs;
      const why =
        whyPassedOver(entry, had.find(({ ai }) => ai === entry.ai), this.next?.receiverOf(entry), prompt) ??
        (await inTime(takeover, (this.next as NextAis).whyNotNow(entry, { hasPicture: hasPicture(prompt) })).catch((error) => {
          // One that cannot be judged is no reason to ask no other. At this limit it is not looked at again, which could take as long once more.
          const unknown = "could not be looked at";
          if (!takeover.ends.signal.aborted) {
            console.error(`monadd: whether ${entry.ai} can go on in session ${session.id} is not known: ${errorMessage(error)}`);
            takeover.failed.set(entry.ai, `${entry.name} ${unknown}`);
            takeover.unseen.add(entry.ai);
          }
          return unknown;
        }));
      if (takeover.ends.signal.aborted) {
        return undefined;
      }
      if (why === undefined) {
        chosen = entry;
        list.slice(at + 1).forEach(({ ai }) => passed.delete(ai)); // One behind it can have failed before.
        break;
      }
      passed.set(entry.ai, `${entry.name} ${why}`);
    }
    takeover.passed = passed;
    return chosen;
  }

  /** What a session calls those of the list, and everybody who has or had it. */
  private namesOf(record: SessionRecord): Names {
    return namesIn(this.store.next.list(), [record, ...this.store.next.ofSession(record.id)]);
  }

  /**
   * How a person gets somebody back who reached their limit in this session before, or "": its first AI where that should be past its limit
   * by now, and otherwise those of the list. None of them gets it by itself (SessionAi.leftAt).
   */
  private wayBack(id: SessionId): string {
    const [{ list, nameOf }, had] = [this.namesOf(this.mustGet(id)), this.store.next.ofSession(id)];
    const first = had.find(({ first }) => first);
    if (first?.limitedUntil !== undefined && Date.parse(first.limitedUntil) <= Date.now()) {
      return shouldWorkAgain(nameOf(first).name, id);
    }
    const left = list.filter(({ ai }) => had.some((each) => each.ai === ai && each.leftAt !== undefined));
    return left.length === 0 ? "" : bringsBack(left.map(({ name }) => name), id);
  }

  /**
   * Whether the next AI may still have the chat: what was so as it was chosen can have changed since. Throws where this one may not go on or
   * nobody may, which is in the takeover then, whatever the backend makes of the error.
   */
  private judgeNext(session: LiveSession): void {
    const takeover = session.takeover as Takeover;
    const { entry } = takeover.next as NextToGoOn;
    takeover.isOff = this.whyNobody(session);
    if (takeover.isOff === undefined) {
      const why = this.isListed(entry) ? whyPassedOver(entry, undefined, this.next?.receiverOf(entry), []) : NOT_LISTED;
      if (why !== undefined) {
        takeover.failed.set(entry.ai, `${entry.name} ${why}`);
      }
    }
    if (takeover.isOff !== undefined || takeover.failed.has(entry.ai)) {
      throw new Error(NOT_WANTED);
    }
  }

  /** Whether the list has this one still as it was chosen: on the same model, and as what the person agreed to. */
  private isListed(entry: NextAi): boolean {
    const listed = this.store.next.list().find(({ ai }) => ai === entry.ai);
    return listed !== undefined && isDeepStrictEqual(runOptions(listed), runOptions(entry)) && listed.mark === entry.mark;
  }

  /**
   * The next AI takes the message, and with that the session: in one step the line that says so, who the session is with, and that what nothing
   * asked about ends (goesTo). First, what somebody signed for the one before and has not arrived yet is void (takeBackNumbers). Then comes
   * what this one said as it started. Throws where any of that cannot be written, and the session stays with the one before, as it was. The
   * caller has made sure that this one may go on (judgeNext).
   */
  private handOver(session: LiveSession, agreed: Array<[string, string]>): void {
    const { id } = session;
    const takeover = session.takeover as Takeover;
    const next = takeover.next as NextToGoOn;
    const { entry } = next;
    const { from, limit, passed, isAtNoLimit } = takeover;
    const line: ErrorPayload = {
      message: goesOn(isAtNoLimit ? undefined : limit.says, [...passed.values()], entry.name),
      notice: true,
      handover: changeTo(takeover, entry, session.promptSeq),
    };
    try {
      this.takesBackNumbers?.(); // Only now: until here phones get numbers for the one before.
      this.goesTo(session, line, () => {
        this.store.next.passOn(id, { was: from.from, to: entry, limitedUntil: from.until, isAtNoLimit, agreed });
        // The command line writes the list by itself (writeNextAis). From here on it cannot any more: this step has the database alone.
        if (!this.isListed(entry)) {
          takeover.failed.set(entry.ai, `${entry.name} ${NOT_LISTED}`);
          throw new Error(NOT_WANTED);
        }
      });
    } catch (error) {
      if (error instanceof BackendChangedError) {
        takeover.isOff = "another monad gave this session to another AI meanwhile";
      } else if (!takeover.failed.has(entry.ai)) {
        console.error(`monadd: session ${id} could not go to ${entry.ai}: ${errorMessage(error)}`);
        takeover.isOff = NOT_WRITTEN; // No fault of this one's, and who stands behind it would meet the same.
      }
      throw error;
    }
    takeover.next = undefined;
    next.state = "hasIt";
    for (const tell of next.held.splice(0)) {
      tell();
    }
    next.taken.resolve();
  }

  /** Nobody goes on with the message of the running turn any more, wherever that stands. Nothing where no AI is to. */
  private endTakeover(session: LiveSession): void {
    session.takeover?.ends.abort();
    this.giveUpNext(session);
  }

  /**
   * The AI that starts to go on does not get the message: it ends, also where it has not started yet, and the session starts no other
   * before that.
   */
  private giveUpNext(session: LiveSession): void {
    const { takeover, backend, backendStarting: start } = session;
    if (!takeover?.next) {
      return;
    }
    takeover.next.state = "givenUp";
    takeover.next = undefined;
    session.backend = undefined;
    session.backendStarting = undefined;
    const abort = start && this.starting.get(start);
    if (start && abort) {
      this.starting.delete(start);
      abort.abort(new Error(NOT_WANTED));
      void this.endsWith(session, this.closeOnceStarted(start, `the end of its part in session ${session.id}`));
    } else if (backend) {
      void this.endBackend(session, backend);
    }
  }

  /**
   * What the backend gets of a prompt: the pictures and the files' text in place of their names, and none of monad's own _meta keys. Before
   * that goes what its AI does not know of the chat yet, where others had it meanwhile. The log never has that.
   */
  private forVendor(session: LiveSession, params: PromptRequest, runsOn: RunOptions): PromptRequest {
    const record = this.recordBefore(session, params.prompt, runsOn);
    const prompt = this.attachments.forAgent(params.prompt);
    return withoutOwnMeta({ ...params, prompt: record ? [{ type: "text", text: record }, ...prompt] : prompt });
  }

  /**
   * The record that goes before the message of the running turn (recordFor), and a note of it for the end of that turn. None before a
   * command, which an agent would not take for one behind it: the next message has it then. And none for monad's own loop, which reads
   * the log and not the message.
   */
  private recordBefore(session: LiveSession, prompt: PromptRequest["prompt"], { backend, model }: RunOptions): string | undefined {
    const { id, takeover } = session;
    const ai = aiOf(backend, model);
    const next = takeover?.next;
    const behind = next ? next.behind : this.store.next.ofSession(id).find((each) => each.ai === ai)?.behind;
    session.brings = undefined;
    if (behind === undefined || parseBackendId(backend)?.kind === "native" || beginsWithCommand(backend, prompt)) {
      return undefined;
    }
    const record = recordFor(this.soFar(session, this.store.replay(id)), { ...this.readerOf(id, backend), prompt: session.promptSeq as number, behind });
    session.brings = record === undefined ? undefined : { ai, behind }; // Who was told nothing is as far behind after it.
    return record;
  }

  /** What every record of this session is made with, for the AI on this backend. */
  private readerOf(id: SessionId, backend: string): Omit<Reader, "prompt" | "behind"> {
    return { backend, folder: this.mustGet(id).cwd, home: homedir(), clean: this.next?.clean ?? ((text) => text) };
  }

  /** Events of a session, with the change that is about to be written where the next AI at a limit gets its first message. */
  private soFar({ id, takeover, promptSeq }: LiveSession, events: EventRecord[]): EventRecord[] {
    return takeover?.next ? withHandover(events, id, changeTo(takeover, takeover.next.entry, promptSeq)) : events;
  }

  /**
   * An answer lasts as long as what the vendor still works on for it, a workflow of Claude Code's (decision record 0007): until then the
   * session runs, a Stop ends it, and who says yes is as for the message. It ends before that as soon as something waits that may go
   * out now, or for a prompt of the computer's, since a workflow can take hours: the next answer lasts in its place, because the vendor is
   * not done yet. So does the turn of one that was taken back before it was sent. Not after a Stop, which ends the workflow too.
   */
  private async outlast(session: LiveSession, response: PromptResponse, unfinished: Promise<void>): Promise<PromptResponse> {
    const goesOn = Promise.withResolvers<void>();
    if (!this.nextMayGo(session)) {
      this.wentOut(session);
    }
    session.letGo = (isHere = false) => {
      // As finishTurn has it: after another end only what goes with a no is sent.
      const isGood = response.stopReason === "end_turn" || !session.sent || this.wordsThatWait(session) !== undefined;
      if (!session.cancelled && (isHere || (isGood && this.nextMayGo(session)))) {
        goesOn.resolve();
      }
    };
    const isStopped = () => session.cancelled === true || this.shuttingDown;
    try {
      session.letGo();
      await Promise.race([unfinished, goesOn.promise]);
    } catch (error) {
      if (!isStopped()) {
        throw error; // Otherwise the vendor went away because it was ended.
      }
    } finally {
      session.letGo = undefined;
    }
    return isStopped() ? { ...response, stopReason: "cancelled" } : response;
  }

  /**
   * The backend for a message: one whose vendor decides by itself only where the session has that now and the message was signed
   * for it (decision record 0018), and in place of the one that runs where its options are not those any more. A vendor that
   * turns out not to decide by itself has the session ask, and the message goes to one that asks.
   */
  private async backendFor(session: LiveSession, runsOn: RunOptions, message: SubmittedPrompt | undefined): Promise<{ backend: SessionBackend; deciding?: Deciding }> {
    const next = session.takeover?.next;
    for (let reopened = false; ; reopened = true) {
      const decides = message !== undefined && !next && this.holdsFor(session.id, "auto", message);
      try {
        const backend = await this.ensureBackend(session, runsOn, decides);
        mustBeWanted(next);
        const { deciding } = session;
        if (decides === (deciding !== undefined) && (reopened || !backend.needsReopenFor?.(this.mustGet(session.id).mode))) {
          return { backend, deciding };
        }
        await this.dropBackend(session);
      } catch (error) {
        if (!(error instanceof CannotDecideError)) {
          throw error;
        }
        this.doesNotDecide(session, runsOn, error);
      }
    }
  }

  /** A vendor does not decide by itself though it was asked to: the session asks, and that model is not offered it again. */
  private doesNotDecide({ id }: LiveSession, { model }: RunOptions, { why, message }: CannotDecideError): void {
    console.error(`monadd: the vendor of session ${id} does not decide by itself: ${message}`);
    if (why === "model" && model !== undefined) {
      this.cannotDecide.add(model);
    }
    this.endPermissions(id, why);
  }

  /**
   * A phone's message that no vendor got waits again, at the front of the queue, in one step with the error that says
   * why and what sends it (whatSends). One whose device was revoked meanwhile does not go back: the revocation has
   * passed the queue already. Returns whether the queue goes on by itself: without that one, or with it, when its model or
   * effort was refused and somebody chose another one while the vendor started. `runsOn` is what it was to run on.
   */
  private putBack(session: LiveSession, message: SubmittedPrompt, error: KeptError, runsOn: RunOptions): boolean {
    const { id } = session;
    const why = loggedMessage(id, error);
    const option = error instanceof NotSentError ? undefined : error.option;
    const refused = option && { refused: option, promptId: message.promptId };
    const now = this.keepsBack(session, message);
    if (now?.why === "over") {
      this.appendAndPublish(id, "error", { message: why, ...notSentOf(session), ...refused });
      return true;
    }
    // A switch that ran as the message was kept back can have ended since, or have failed and stopped the vendor. And the
    // session can ask again since.
    const kept = error instanceof NotSentError ? (error.kept.switching || error.kept.why === "notSignedForThis" ? now : error.kept) : undefined;
    const record = this.forMessage(session);
    const choiceSends = refused !== undefined && this.decides(record, false);
    const goesOn = error instanceof NotSentError ? kept === undefined : choiceSends && !isDeepStrictEqual(runOptions(record), runsOn);
    // What goes on is judged once more as it leaves the queue, in this very step, and waits there if it may not go out, or
    // where a turn of another monadd that failed meanwhile holds the queue.
    const isSent = goesOn && now === undefined && !this.store.writing.held(id);
    const writable = now?.why !== "notWritable" && kept?.why !== "notWritable";
    const whatSends = (refused?: SessionOptionError["option"]) => this.whatSends(record, message, writable, now?.why === "notSignedForThis", refused);
    let said = why;
    if (kept) {
      said = `${whyNotSent(kept)} ${whatSends()}${kept.switching ? " If the switch fails, monad sends it." : ""}`;
    } else if (error instanceof NotSentError) {
      said = `${whyNotSent(error.kept.switching ? { why: "switchFailed" } : error.kept)} ${isSent ? "It is sent now." : whatSends()}`;
    } else if (!goesOn) {
      said = `${why}${why.endsWith(".") ? "" : "."} ${refused ? "" : "The message was not sent. "}${whatSends(option)}`;
    }
    const payload: ErrorPayload | OptionRefusedPayload = {
      message: said,
      ...notSentOf(session, isSent ? "goes_on" : "waits"),
      ...refused,
      ...(refused && !goesOn ? { waits: choiceSends && writable ? "choice" : "message" } : {}),
    };
    this.appendAndPublish(id, "error", payload, () => {
      this.store.writing.requeue(id, message);
      if (!goesOn) {
        this.store.writing.setHeld(id, true);
      }
    });
    session.heldFor = goesOn ? undefined : refused ? "option" : waitsFor(kept);
    session.told = session.heldFor === "asking" ? message.promptId : session.told;
    this.changed({ sessionId: id, kind: "queue" });
    return goesOn;
  }

  /**
   * What a person does to send a message that waits again, for the event that says that it waits. One without a
   * signature never goes out where messages are signed, whatever comes behind it: there it has to be sent anew. `unasked`:
   * nothing asks in the session, and the message may not go out there.
   */
  private whatSends(record: SessionRecord, message: SubmittedPrompt, writable: boolean, unasked: boolean, refused?: SessionOptionError["option"]): string {
    // A model that has no effort leaves none to choose. There any model helps, the same one named again too.
    const keepsModel = parseBackendId(record.backend)?.kind === "claude-local";
    const other = refused === "effort" ? "another effort or a model" : keepsModel ? "its model again" : "another model";
    const waits = refused ? `The message waits: choose ${other}` : "It waits";
    if (!writable) {
      const unsigned = message.signed ? "" : " In fix mode take it back instead and send it again: it has no signature.";
      return `${waits}${refused ? ". Once" : ": once"} a phone may write here again, send a message, and both are sent.${unsigned}`;
    }
    if (unasked) {
      return refused ? `${waits}, then take it back and send it again.` : `${waits} until this session asks again. Or take it back and send it again.`;
    }
    if (!this.decides(record, message.signed)) {
      return `${waits}${refused ? ", then" : ":"} take it back and send it again.`;
    }
    if (!refused) {
      return `${waits}: send a message, and both are sent.`;
    }
    return this.decides(record, false) ? `${waits}, and it is sent.` : `${waits} and send a message, and both are sent.`;
  }

  /**
   * Who has a session in place of its first AI, since that one reached its limit in it, and until when it is at that, where its vendor
   * said so. Undefined where the first one has it.
   */
  standsIn(record: SessionRecord): { first: HandoverAi; now: HandoverAi; until?: string } | undefined {
    const first = this.store.next.ofSession(record.id).find((ai) => ai.first);
    if (first === undefined || first.ai === aiOf(record.backend, record.model)) {
      return undefined;
    }
    const { nameOf } = this.namesOf(record);
    return { first: nameOf(first), now: nameOf(record), ...(first.limitedUntil === undefined ? {} : { until: first.limitedUntil }) };
  }

  /**
   * The first AI of a session has it again, with what it ran on and its own conversation: a person wants that, before its limit is over
   * too, and monad never does it by itself. In one step with the line that says so. Nothing is sent. The next message goes to that one,
   * with the record of what was done since (recordBefore), and is passed on once more where the limit holds still.
   *
   * It holds the lock of a turn, as a switch of the mode does (switchMode): the program of the one that stood in ends first, and a message
   * that comes meanwhile waits and goes to the first one. What nothing asked about ends as at a takeover: it was chosen for the other one,
   * and so was what somebody signed for that and has not arrived yet (takeBackNumbers).
   * So does a review or a fix that somebody began with that one, where the first one cannot do it: every session in which another AI took
   * over was one to talk with (mayGoOn), and nothing else leads back to that at the computer.
   *
   * `judge` throws where whoever wants it may not write here, as a phone in a review. It is asked once more in the step that writes, since
   * that one's program can take seconds to end: somebody can begin a review meanwhile, and a phone must not end that.
   *
   * Safe to repeat: false where nobody stands in, and then nothing was changed. Whoever wants it while it runs already waits for that and
   * is judged by themselves then: false where that one did it, since this one did not, and where that was refused it is tried anew, as the
   * other one's `judge` is not this one's. Throws SessionWriteError: `turn_running` while an answer or a switch of the mode runs, here or
   * in another monadd, and `session_closed`.
   */
  async goBack(id: SessionId, by: Answerer = { kind: "computer" }, judge: () => void = () => {}): Promise<boolean> {
    this.endAbandoned(id);
    if (this.mayGoBack(id, judge) === undefined) {
      return false;
    }
    if (this.shuttingDown) {
      throw new Error(SHUTTING_DOWN);
    }
    const session = this.ensureLive(id);
    if (session.goesBack) {
      await session.goesBack.catch(() => undefined);
      return await this.goBack(id, by, judge);
    }
    session.goesBack = this.giveBack(session, by, judge).finally(() => {
      session.goesBack = undefined;
    });
    return await session.goesBack;
  }

  private async giveBack(session: LiveSession, by: Answerer, judge: () => void): Promise<boolean> {
    const { id } = session;
    if (!session.promptLock.tryAcquire("reopen")) {
      throw stillWorks(id);
    }
    try {
      await session.backendStarting?.catch(() => undefined); // Whoever waits for that start takes its backend into the session first.
      await this.dropBackend(session);
      this.mustBeOpen(session, "the session was closed meanwhile");
      if (this.mayGoBack(id, judge) !== undefined) {
        this.takesBackNumbers?.(); // Only now: until that program has ended, phones get numbers for the one that stands in.
      }
      for (;;) {
        const change = this.mayGoBack(id, judge);
        if (change === undefined) {
          return false; // Another monadd did it meanwhile.
        }
        const { was, first, now, ends } = change;
        const others = didMeanwhile(this.store.replay(id));
        const line: ErrorPayload = { message: comesBack(first.name, others, ends), notice: true, handover: { why: "back", from: now, to: first } };
        try {
          const move = () => {
            this.store.next.goBack(id, was);
            if (ends) {
              this.store.setMode(id, "interactive");
            }
          };
          this.goesTo(session, line, move, by);
          if (ends) {
            this.changed({ sessionId: id, kind: "mode" });
          }
          const waited = session.heldFor;
          session.heldFor = undefined; // Another model was for the one before. This one has its own, and goes on from the next message.
          this.waitsAnew(session, waited);
          if (this.mustGet(id).mode !== "interactive") {
            this.leaveUltracode(id, by); // As at the switch to that mode, when another one had the session.
          }
          return true;
        } catch (error) {
          if (!(error instanceof BackendChangedError)) {
            throw error;
          }
        }
      }
    } finally {
      session.promptLock.release();
      // Another live monadd that began to work in the session meanwhile goes on with the queue as its turn ends.
      if (this.takenOver(id) || !this.startNext(id, session)) {
        this.scheduleIdleEnd(id, session);
      }
    }
  }

  /**
   * What goBack changes as things are: who the session goes from and to, and the mode that `ends` because the first one does not have it.
   * Undefined where nobody stands in. Throws where it cannot be, or where `judge` does.
   */
  private mayGoBack(id: SessionId, judge: () => void): { was: RunOptions; first: HandoverAi; now: HandoverAi; ends?: SessionMode } | undefined {
    const record = this.mustGet(id);
    const standsIn = this.standsIn(record);
    if (standsIn === undefined) {
      return undefined;
    }
    if (record.status === "closed" || this.closing.has(id)) {
      throw new SessionWriteError("session_closed", `session ${id} is closed`);
    }
    judge();
    if (this.live.get(id)?.switching || this.takenOver(id)) {
      throw stillWorks(id);
    }
    const { first, now } = standsIn;
    const ends = record.mode !== "interactive" && onlyTalks(first.backend) !== undefined ? record.mode : undefined;
    return { was: runOptions(record), first, now, ends };
  }

  /**
   * Another model or effort for a session (decision record 0014, "Model and effort"): it holds from the next prompt
   * on, a waiting message's included, and a running turn goes on with what it has. In the log and on the record in one
   * step. Which are offered is the caller's to know. That the harness stays, and an address that the id names, is checked
   * here. A vendor's process is neither started nor asked. A queue that waits because the vendor refused the last
   * choice goes on, except where only a signed message is a person's decision about it (decides).
   *
   * A chat of monad's own loop goes to another provider, which gets all of it, only when a person agreed to that one for
   * this chat (decision record 0017). `agreement` is what the person agreed to: it has to be who gets the chat at this
   * moment, and then it is written with the change. Without it the provider has to be at an address that the chat agreed to
   * before, or that had it already. Of the provider that a chat is on the settings decide where it is, as at a start, but
   * for one case, which needs an agreement as well (comesUnasked).
   *
   * Returns "same" when the choice is what is so already. Then nothing is written, but what waits for a choice goes on: the
   * settings can have been put right since.
   */
  setOptions(
    id: SessionId,
    options: RunOptions,
    by: Answerer = { kind: "computer" },
    agreement?: Receiver,
  ): "same" | "changed" | "agreed" {
    const record = this.mustGet(id);
    if (record.status === "closed" || this.closing.has(id)) {
      throw new SessionWriteError("session_closed", `session ${id} is closed`);
    }
    const move = this.moveTo(record, options.backend, agreement);
    const whyNot = whyNotThisModel(record.backend, record.model, options.model);
    if (whyNot !== undefined) {
      throw new SessionOptionError("model", whyNot);
    }
    const same = isDeepStrictEqual(runOptions(record), { model: undefined, effort: undefined, ...options });
    const model = modelInId(options.backend) ?? options.model;
    const payload: OptionsChangedPayload = {
      backend: options.backend,
      ...(model === undefined ? {} : { model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      ...(move?.isNew ? { agreed: agreement?.ask } : {}),
      ...(by.kind === "computer" ? { by: "human" } : { by: deviceLabel(by.name), deviceId: by.deviceId }),
    };
    try {
      if (!same || move) {
        this.appendAndPublish(id, "options_changed", payload, () => this.store.setOptions(id, record.backend, options, move?.agreed));
      }
    } catch (error) {
      if (error instanceof BackendChangedError) {
        return this.setOptions(id, options, by, agreement); // By another monadd, since this one judged: so once more.
      }
      throw error;
    }
    const session = this.live.get(id);
    if (session?.switching) {
      session.switching.chose = true;
    } else if (session) {
      this.sendRefused(session);
    }
    this.permissionsNow(id); // The new model can have no automatic mode.
    return move?.isNew ? "agreed" : same ? "same" : "changed";
  }

  /**
   * What is written of a chat that goes to another provider: the ones that count as agreed from then on, with where they
   * lead now, and whether the new one is new to it. The one that it leaves is among them where the chat is from before there
   * was such a list. Undefined where it stays on the provider that it has and nothing is to be agreed to. Throws where it can
   * go to no other, and what is missing: an agreement, or the provider in the settings. An agreement has to be what holds now
   * also where none is needed.
   */
  private moveTo(record: SessionRecord, backend: string, agreement?: Receiver): { agreed: Array<[string, string]>; isNew: boolean } | undefined {
    const [was, is] = [parseBackendId(record.backend), parseBackendId(backend)];
    const [from, to] = [providerName(record.backend), providerName(backend)];
    const inLoop = was?.kind === "native" && is?.kind === "native"; // Anything else keeps the model that its id names, too.
    const moves = inLoop && this.receiverOf !== undefined && from !== undefined && to !== undefined && from !== to;
    if (is === undefined || (!moves && !isDeepStrictEqual(inLoop ? { ...was, model: "" } : was, inLoop ? { ...is, model: "" } : is))) {
      const standsIn = this.standsIn(record);
      const why = `session ${record.id} stays on its harness and provider: ${record.backend} cannot become ${backend}`;
      throw new Error(standsIn ? standsInHere(record.id, standsIn.now.name, standsIn.first.name) : why);
    }
    const receiver = this.receiverOf?.(backend);
    if (moves && !receiver) {
      throw new SessionOptionError("model", `no model is set up as ${backend}`);
    }
    const agreed = this.store.agreed(record.id);
    const isNew = to !== undefined && (moves || agreement) ? agreed.get(to) !== receiver?.mark : this.comesUnasked(record.id, to, receiver?.mark);
    if (agreement === undefined ? isNew : !isDeepStrictEqual(agreement, receiver)) {
      throw new SessionWriteError("agreement_needed", `nobody agreed that session ${record.id} goes to ${backend} as it is set up now`);
    }
    if (from === undefined || to === undefined || !receiver || (!moves && !isNew)) {
      return undefined;
    }
    const left = agreed.has(from) ? undefined : this.receiverOf?.(record.backend);
    return { agreed: [...(left ? [[from, left.mark] as [string, string]] : []), [to, receiver.mark]], isNew };
  }

  /**
   * Whether a chat that stays on its provider would come to the address now that the name has by itself (`mark`: the company,
   * or a model server on this computer), though the last one that it had there was a server of the settings. Such an address is gone
   * by a file that is lost as well, so this is nobody's word on who gets the chat, as another address in the settings is.
   * Nothing is known of a chat from before there was such a list.
   */
  private comesUnasked(id: SessionId, provider: string | undefined, mark: string | undefined): boolean {
    const last = provider === undefined ? undefined : this.store.agreed(id).get(provider);
    return (mark === COMPANY_MARK || serverHere(mark) !== undefined) && last !== undefined && last !== mark;
  }

  /** Throws where a message would take the chat to one that nobody agreed to (comesUnasked): it waits for that. */
  private mustBeAgreed(id: SessionId, backend: string, mark: string | undefined): void {
    const provider = providerName(backend);
    if (this.comesUnasked(id, provider, mark)) {
      const server = serverHere(mark);
      const whom = server ? `${server} on this computer` : `${provider} itself`;
      throw new BackendSetupError(
        `nobody agreed that this chat goes to ${whom}, and that is where the name leads now: put its address back into providers.json, agree on a phone by choosing the model again, or start a new session`,
        `Nobody has agreed yet that ${provider} gets this chat as it is set up now. To agree, choose its model again`,
        "model",
      );
    }
  }

  /** A model or effort was chosen: the queue that waits because it cannot run with the one that the session had goes on. */
  private sendRefused(session: LiveSession): void {
    if (session.heldFor === "option" && this.decides(this.mustGet(session.id), false)) {
      this.goOn(session);
    }
  }

  /** What the held queue waited for besides a person has come (LiveSession.heldFor). */
  private goOn(session: LiveSession): void {
    const { id } = session;
    if (isOver(session)) {
      return;
    }
    session.heldFor = undefined;
    this.releaseHold(id);
    if (!this.takenOver(id)) {
      this.startNext(id, session); // Otherwise the other monadd goes on with the queue as its turn ends.
    }
  }

  /**
   * A turn's end: the lock goes back, and in the same step the queue goes on with its oldest message when the turn
   * ended well (end_turn) and nobody cancelled it, so a message that arrives meanwhile goes behind it. A turn that
   * failed, or ended otherwise without a cancel, holds a queue that has messages: it waits for a person. A cancelled
   * turn holds it too, unless a person sent or took back a message after the cancel, which is the person deciding.
   * So is a denial with words: a turn that the agent ends over it does not hold them, unless all were taken back. Where the
   * vendor decides by itself they are not signed for that, and the queue waits for the session to ask again.
   * Never throws: it runs where a turn ends.
   */
  private finishTurn(id: SessionId, session: LiveSession, ended: "ok" | "stopped" | "failed"): void {
    this.wentOut(session);
    session.promptLock.release();
    session.lastTurnAt = Date.now();
    session.checksAllowed = [];
    session.message = undefined;
    if (session.deciding) {
      // What it would do by itself from here on, once a command ends say, nobody signed for. So it goes with its answer.
      this.dropBackend(session).catch((error) => console.error(`monadd: ending the vendor of session ${id} failed: ${errorMessage(error)}`));
    }
    try {
      if (this.live.get(id) !== session || this.store.get(id)?.status === "closed") {
        return;
      }
      const row = this.store.permissionsRow(id);
      if (row && this.store.ownsRun(row, this.pid)) {
        session.sent || session.hadIt ? this.countFree(session) : this.scheduleFreeEnd(session);
      }
      const writing = this.store.writing;
      if (writing.queueLength(id) > 0) {
        const decided = session.cancelled === true && session.actedAfterCancel === true;
        const words = this.wordsThatWait(session);
        const holds = ended === "failed" || (session.cancelled ? !decided : ended !== "ok" && words === undefined);
        if (holds || writing.held(id)) {
          this.holdQueue(id);
        } else if (ended !== "ok" && words !== undefined && this.permissionsNow(id) === "auto") {
          this.holdUntilAsked(session, words, "auto"); // They were signed for a question alone, so nothing that was sent before goes by them either.
        } else if (!this.takenOver(id) && this.startNext(id, session)) {
          return; // Another live monadd whose turn runs goes on with the queue as that turn ends.
        }
      }
      this.scheduleIdleEnd(id, session);
    } catch (error) {
      console.error(`monadd: what follows the turn of session ${id} failed: ${errorMessage(error)}`);
    }
  }

  /** The message of the turn is out, or was not sent: what waited for that is asked now (LiveSession.goingOut). */
  private wentOut(session: LiveSession): void {
    session.goingOut?.resolve(false);
    session.goingOut = undefined;
  }

  /** What a person wrote with a no in the turn that runs, and that still waits. */
  private wordsThatWait({ id, wordsWithDenials }: LiveSession): string | undefined {
    return wordsWithDenials?.find((promptId) => this.store.writing.promptRow(id, promptId)?.state === "queued");
  }

  /** Whether finishTurn will go on with them (BackendHooks.wordsFollow), as things stand. */
  private wordsFollow(session: LiveSession): boolean {
    return this.wordsThatWait(session) !== undefined && this.nextMayGo(session);
  }

  /** Whether a message waits that may go out now. */
  private nextMayGo(session: LiveSession): boolean {
    if (this.store.writing.held(session.id)) {
      return false; // As after a cancel.
    }
    // startNext takes back what is over, and goes on behind it.
    const next = this.store.writing.queue(session.id).find((message) => this.keepsBack(session, message)?.why !== "over");
    return next !== undefined && this.keepsBack(session, next) === undefined;
  }

  /**
   * Starts the oldest waiting message, if no turn runs, the queue is not held and the session is not closing: its
   * prompt goes in as it leaves the queue, in one step. The message is judged again first, as it starts now (keepsBack):
   * that holds the queue, or takes the message back. So does a turn in which another monadd died. Returns whether a turn started.
   */
  private startNext(id: SessionId, session: LiveSession): boolean {
    this.endAbandoned(id);
    let head: QueueEntry | undefined;
    for (;;) {
      head = this.store.writing.queue(id)[0];
      const record = this.store.get(id);
      if (
        head === undefined ||
        record === undefined ||
        record.status === "closed" ||
        this.closing.has(id) ||
        this.live.get(id) !== session ||
        session.promptLock.held ||
        this.store.writing.held(id)
      ) {
        return false;
      }
      // submit lets none of these wait, but a queue can be older than what it refuses, and than the AI that the session is with.
      const refused = refusesCommand(record.backend, phonePrompt(id, head).prompt);
      const kept: KeptBack | undefined = refused ? { why: "over" } : this.keepsBack(session, head);
      if (!kept) {
        break;
      }
      if (kept.why !== "over") {
        const heldFor = waitsFor(kept);
        if (heldFor === "asking") {
          this.holdUntilAsked(session, head.promptId, kept.now ?? "skip");
        } else {
          session.heldFor = heldFor;
          this.holdQueue(id);
        }
        return false;
      }
      if (this.store.writing.withdraw(id, head.promptId)) {
        this.changed({ sessionId: id, kind: "queue" });
        if (refused) {
          // Written to another AI, it can be plain words that only this one takes for a command. They are nowhere else then.
          const words = this.store.next.ofSession(id).length === 0 ? "" : ` The message was: ${head.text}`;
          this.appendAndPublish(id, "error", { message: `A waiting message was not sent. ${commandRefusal(record.backend)}${words}` });
        }
      }
    }
    const next = head;
    session.promptLock.tryAcquire("turn");
    const params = phonePrompt(id, next);
    try {
      this.startTurn(
        id,
        session,
        (claim) => {
          const event = this.appendAndPublish(id, "prompt", params, () => {
            claim();
            this.store.writing.dequeue(id, next.promptId);
          });
          this.changed({ sessionId: id, kind: "queue" });
          return event;
        },
        params,
        { message: next },
      ).catch(() => {
        // In the log already.
      });
    } catch {
      // Its prompt did not go in: it still waits, and the queue is held (finishTurn).
      return false;
    }
    return true;
  }

  /** Holds the queue until the session asks again, for the sake of one message, and says so once. */
  private holdUntilAsked(session: LiveSession, promptId: string, now: Unasked): void {
    session.heldFor = "asking";
    this.holdQueue(session.id);
    if (session.told !== promptId) {
      session.told = promptId;
      const payload: ErrorPayload = { message: waitsUntilAsked(now), heldFor: "asking", promptId, notice: true };
      this.appendAndPublish(session.id, "error", payload);
    }
  }

  /** The daemon's verdict on a message; a gate that fails holds the queue. */
  private judge(record: SessionRecord, message: SubmittedPrompt): QueueVerdict {
    try {
      return this.queueGate?.(record, message) ?? "start";
    } catch (error) {
      console.error(`monadd: judging a message of session ${record.id} failed: ${errorMessage(error)}`);
      return "hold";
    }
  }

  /** The queue waits for a person: after a cancel, a turn that did not end well, a restart. */
  private holdQueue(id: SessionId, run?: SessionRun): void {
    if (run) {
      if (!this.store.holdRunQueue(id, run)) return;
    } else {
      if (this.store.writing.held(id)) return;
      this.store.writing.setHeld(id, true);
    }
    this.changed({ sessionId: id, kind: "queue" });
  }

  /** A person sent or took back something: a held queue goes on. `tell` says so to the observers at once. */
  private releaseHold(id: SessionId, tell = true): void {
    const session = this.live.get(id);
    if (session?.heldFor === "asking") {
      session.heldFor = undefined; // It goes on now, not once the session asks: that can end in the step that looks.
    }
    if (this.store.writing.held(id)) {
      this.store.writing.setHeld(id, false);
      if (tell) {
        this.changed({ sessionId: id, kind: "queue" });
      }
    }
  }

  /** Whether this process runs a turn of the session, whatever its row says by now. */
  inTurn(id: SessionId): boolean {
    return this.live.get(id)?.promptLock.inTurn === true;
  }

  /**
   * The sessions of which this process runs a turn that nobody stopped. A stopped one is idle for everybody, and lasts here until its vendor
   * answers, which can be never.
   */
  turns(): SessionId[] {
    return [...this.live.values()].filter(({ promptLock, cancelled }) => promptLock.inTurn && !cancelled).map(({ id }) => id);
  }

  /**
   * The number in the log of the prompt whose turn runs, undefined while none does. For a turn of another monadd, also
   * one that is gone, it is the last prompt of the log.
   */
  turnPrompt(id: SessionId): number | undefined {
    if (this.inTurn(id)) {
      return this.live.get(id)?.promptSeq;
    }
    const status = this.store.get(id)?.status;
    return status === "running" || status === "waiting_for_permission" ? this.store.lastEventOfKind(id, "prompt")?.seq : undefined;
  }

  /**
   * Cancels the in-flight turn and resolves any held permission request. A queue waits for a person after it. The
   * turn that this process runs is always reached. The row may be another live monadd's all the same, one on this
   * state directory that wrote it since, or closed by one: its claim and its queue stay as they are, and closed
   * stays closed. `by` is who cancelled, for the questions it settles: the person at the computer when absent,
   * nobody when null, which is the end of monadd (shutdown). Nobody then decided about a message that no vendor has yet.
   */
  async cancel(id: SessionId, by?: Answerer | null): Promise<void> {
    const session = this.live.get(id);
    const run = this.store.sessionRun(id);
    if (!run) return;
    const inTurn = this.inTurn(id);
    const closed = run.status === "closed";
    if (closed && !inTurn) return;
    const ours = !closed && (run.pid === null || this.store.ownsRun(run, this.pid));
    if (!ours && !inTurn) {
      // An abandoned turn has no local backend to cancel. Never direct this cancel to its successor.
      this.endAbandoned(id);
      return;
    }
    if (session && by !== null) {
      session.cancelled = true;
    }
    if (session) {
      this.endTakeover(session);
    }
    if (session?.heldFor) {
      const waited = session.heldFor;
      session.heldFor = undefined; // The queue waits for a person now, whatever it waited for.
      this.waitsAnew(session, waited);
    }
    if (ours && this.store.writing.queueLength(id) > 0) {
      this.holdQueue(id, run);
    }
    try {
      session?.goingOut?.resolve(true);
      this.policy.cancel(id, by);
    } finally {
      await session?.backend?.cancel();
      // The turn may already have set itself idle while the backend acknowledged the cancel.
      // Still notify observers of the completed cancel without writing over a successor. A close said all there is, and as
      // monadd ends a turn that still runs says it: if that does not come any more, the next monadd finds it running.
      const over = (session !== undefined && isOver(session)) || (by === null && this.inTurn(id));
      if (ours && !over && !this.finishRun(id, run, "localCancel") && this.store.get(id)?.status === "idle") {
        this.changed({ sessionId: id, kind: "status" });
      }
    }
  }

  /**
   * Ends the turn in which another monadd died, before somebody goes on with its session here. Otherwise the log would never say that it
   * ended. What waits is held, as after any turn that did not end well.
   */
  private endAbandoned(id: SessionId): void {
    const run = this.store.sessionRun(id);
    const isWorking = run?.status === "running" || run?.status === "waiting_for_permission";
    if (isWorking && !this.inTurn(id) && !this.store.ownsRun(run, this.pid) && this.runnerStopped(run)) {
      this.finishRun(id, run, "abandoned");
    }
  }

  /**
   * Closes a session for good: backend down, closed event, status closed. What waits in its queue never runs, nor
   * does a message whose vendor still starts: that start is aborted, and waited for as long as closeOnceStarted does. A
   * phone's message is refused from the moment the close begins, while the vendor still exits. `by` is who closed
   * it, for the questions that settles: the person at the computer when absent, nobody when null. A close of a session
   * that is being closed already is that one, and ends with it.
   */
  close(id: SessionId, by?: Answerer | null): Promise<void> {
    const running = this.closing.get(id);
    if (running) {
      return running;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.closing.set(id, promise);
    this.closeNow(id, by)
      .finally(() => this.closing.delete(id))
      .then(resolve, reject);
    return promise;
  }

  private async closeNow(id: SessionId, by?: Answerer | null): Promise<void> {
    this.endAbandoned(id);
    const session = this.live.get(id);
    if (session) {
      clearTimeout(session.idleTimer);
    }
    try {
      this.policy.cancel(id, by);
    } finally {
      if (session) {
        await this.closeVendorOf(session);
      }
    }
    if (session) {
      // Nothing of it goes on from here. What it still had is ended in this one step, and what comes later finds it over.
      this.policy.cancel(id, null); // What the vendor asked on its way out.
      session.switching?.undo?.();
      session.checksAllowed = [];
      if (session.promptLock.inTurn) {
        this.appendAndPublish(id, "turn_ended", { stopReason: "cancelled", ...endOf(session) });
      }
      session.over.abort(new SessionWriteError("session_closed", CLOSED_MEANWHILE));
    }
    this.endPermissions(id, "closed");
    this.live.delete(id);
    if (this.store.writing.withdrawAll(id) > 0) {
      this.changed({ sessionId: id, kind: "queue" });
    }
    this.appendAndPublish(id, "closed", null);
    this.setStatus(id, "closed");
  }

  /** Ends the vendor process of a session that is being closed, wherever it is: starting, running or on its way out. */
  private async closeVendorOf(session: LiveSession): Promise<void> {
    session.cancelled = true; // A turn whose vendor has only just started does not send its message (runTurn).
    this.endTakeover(session);
    const start = session.backendStarting;
    const abort = start && this.starting.get(start);
    if (start && abort) {
      abort.abort(new Error(CLOSED_MEANWHILE));
      await this.closeOnceStarted(start, `the close of session ${session.id}`);
    } else if (session.backend) {
      await this.closeLiveBackend(session.backend);
    }
    await session.ending;
    if (session.promptLock.inTurn) {
      await Bun.sleep(0); // A turn that waited for the vendor says how it ended first: "closed" is the last word.
    }
  }

  /** Whether a session is being closed: it takes no message any more, though its vendor may still ask while it exits. */
  isClosing(id: SessionId): boolean {
    return this.closing.has(id);
  }

  /** Whether a session was closed, or its close has begun, since `session` became its live one. A shutdown closes none. */
  private closedSince(session: LiveSession): boolean {
    return this.closing.has(session.id) || isOver(session);
  }

  /** For what waited and now goes on: throws session_closed when the session was closed since, opened again or not. */
  private mustBeOpen(session: LiveSession, why = CLOSED_MEANWHILE): void {
    if (this.closedSince(session)) {
      throw new SessionWriteError("session_closed", why);
    }
  }

  /**
   * mustBeOpen for work beside a session that waits in between, as the review playbook does. It is about the session as
   * it is open now.
   */
  stillOpen(id: SessionId): () => void {
    const session = this.ensureLive(id);
    return () => this.mustBeOpen(session, "the session was closed meanwhile");
  }

  /** Whether the session's row is no longer this monadd's to write: it is closed, or another live one's claim. */
  private takenOver(id: SessionId): boolean {
    const run = this.store.sessionRun(id);
    if (!run || run.status === "closed") return true;
    return run.pid !== null && !this.store.ownsRun(run, this.pid) && !this.runnerStopped(run);
  }

  /**
   * A turn is over: the session is idle, unless it was closed meanwhile, which a turn's end never undoes, or
   * another live monadd has claimed it since, whose turn goes on.
   */
  private turnOver(id: SessionId): void {
    if (!this.takenOver(id)) this.setStatus(id, "idle");
  }

  /**
   * At monadd's start, before anything else runs: a session that the last monadd left running or waiting for a
   * question did not stop on its own, so it is idle now, with one error event in its log that says why (and that
   * the turn failed), and a queue it had waits for a person. When discovery names a live pid, only
   * a released lock proves that a particular session was abandoned. Leave all other sessions alone.
   *
   * Where nothing asked, it asks again, by the same proof: that is written down apart from the runner, which an idle
   * session has none of.
   */
  recoverStates(anotherMonadd = false): number {
    let changed = 0;
    for (const id of this.store.sessionsNotAsking()) {
      const row = this.store.permissionsRow(id);
      if (row && this.runnerStopped(row)) {
        this.endPermissions(id, "restart");
      }
    }
    for (const { id } of this.store.list()) {
      const run = this.store.sessionRun(id);
      if (!run || (anotherMonadd && run.proof === null)) continue;
      if (run.status === "running" || run.status === "waiting_for_permission") {
        if (this.runnerStopped(run) && this.finishRun(id, run, "recovery")) changed += 1;
      } else if (!anotherMonadd && this.store.writing.queueLength(id) > 0) {
        this.holdQueue(id, run);
      }
    }
    return changed;
  }

  /**
   * Ends a vendor process that sat without a turn for idleEndMs (decision record 0014): never during a turn, with
   * a question held or asked, or with a queue that goes on by itself; never a native session's, whose background
   * commands live in monadd. The session stays live, its clients and watchers stay, and its next turn starts the
   * vendor again, once this one has exited (ensureBackend), with its model and effort set again.
   */
  private scheduleIdleEnd(id: SessionId, session: LiveSession, waitMs = this.idleEndMs): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    if (!(this.idleEndMs > 0) || !session.backend || this.shuttingDown) {
      return;
    }
    if ((parseBackendId(this.store.get(id)?.backend ?? "")?.kind ?? "native") === "native") {
      return;
    }
    session.idleTimer = setTimeout(() => {
      try {
        this.idleEnd(id, session);
      } catch (error) {
        // A store that closes as monadd stops; a timer must never take monadd down.
        console.error(`monadd: the idle end of session ${id} failed: ${errorMessage(error)}`);
      }
    }, Math.max(0, waitMs));
    session.idleTimer.unref?.();
  }

  private idleEnd(id: SessionId, session: LiveSession): void {
    session.idleTimer = undefined;
    const backend = session.backend;
    if (this.live.get(id) !== session || !backend || this.stopping.has(backend) || this.shuttingDown) {
      return;
    }
    if (session.promptLock.held) {
      return; // Its end schedules the next look.
    }
    const left = session.lastTurnAt + this.idleEndMs - Date.now();
    const queueGoesOn = this.store.writing.queueLength(id) > 0 && !this.store.writing.held(id);
    if (left > 0 || (this.policy.openCount?.(id) ?? 0) > 0 || queueGoesOn) {
      this.scheduleIdleEnd(id, session, left > 0 ? left : this.idleEndMs);
      return;
    }
    session.backend = undefined;
    session.backendStarting = undefined;
    void this.endBackend(session, backend);
  }

  /** Stops a backend that is out of its session. Until it has, the session starts no other one, nor is it closed. */
  private endBackend(session: LiveSession, backend: SessionBackend): Promise<void> {
    return this.endsWith(session, backend.close());
  }

  /** The same for one whose end is under way already. */
  private async endsWith(session: LiveSession, end: Promise<void>): Promise<void> {
    const ending = end.catch(() => {});
    session.ending = ending;
    this.dropping.add(ending);
    await ending;
    this.dropping.delete(ending);
    if (session.ending === ending) {
      session.ending = undefined;
    }
  }

  /**
   * Closes a session's live backend for close or shutdown, which forget it
   * only once this resolves. While it closes it is not live to isLive, so
   * what fails on its closed connection meanwhile (monad's own set_mode for
   * a vendor switch, an in-place mode switch) does not log a reason of its
   * own for a stop close or shutdown made. A close that fails leaves it the
   * session's live backend, answered as before.
   */
  private async closeLiveBackend(backend: SessionBackend): Promise<void> {
    this.stopping.add(backend);
    try {
      await backend.close();
    } catch (error) {
      this.stopping.delete(backend);
      throw error;
    }
  }

  /**
   * Whether `backend` is still the session's live backend: the one in the
   * live map, and not being closed by close or shutdown. dropBackend needs
   * no mark, because it takes the backend out of the map before it closes it.
   */
  private isLive(id: SessionId, backend: SessionBackend): boolean {
    return this.live.get(id)?.backend === backend && !this.stopping.has(backend);
  }

  /**
   * Stops the live backend of `session`, which is still open, and forgets it, leaving the session open:
   * the next prompt starts a fresh backend through the factory. Held
   * permission requests are cancelled, by nobody, since the process that asked
   * is gone, and a session that waited for one between turns is idle again.
   * The close is kept in `dropping` until it ends, so a shutdown meanwhile
   * waits for it.
   */
  private async dropBackend(session: LiveSession): Promise<void> {
    const { id, backend } = session;
    session.backend = undefined;
    session.backendStarting = undefined;
    session.deciding = undefined;
    try {
      this.policy.cancel(id, null);
      // A turn that runs says how it ended. Between turns nobody else ends the wait for a question that is gone.
      if (!session.promptLock.inTurn && this.store.clearPermissionWait(id, this.pid)) {
        this.changed({ sessionId: id, kind: "status" });
      }
    } finally {
      if (backend) {
        await this.endBackend(session, backend);
      }
    }
  }

  /**
   * Answers BackendHooks.onVendorModeChange: puts the live backend back in
   * the session's own mode at once, with an error event saying the vendor
   * left it and monad set it again, so the next request the vendor would
   * have decided itself reaches monad's policy instead. When setting the
   * mode fails, the backend is stopped with an error event, the way a failed
   * setMode stops it, and the next prompt starts one that sets the stored
   * mode or fails. The update that reported the switch is already in the
   * log, just before this event, unless the store could not write it; the
   * switch is answered either way. When the store fails while answering
   * (reading the record, or writing any of these events), the backend is
   * stopped too, and the store's error goes to the daemon log. A backend
   * that is no longer the session's live one (isLive: replaced, dropped, or
   * being closed by close or shutdown), after the wait for it to start or
   * after its set_mode, is left to whatever stopped or replaced it: nothing
   * more is sent to it or written about it from here.
   *
   * Bounded: within one turn monad sets the mode again on one backend at
   * most MAX_VENDOR_MODE_RESTORES_PER_TURN times. The next report after
   * that stops the backend with one error event saying why, and reports
   * from that backend after it are ignored. Without the bound, a vendor that
   * reports a disallowed mode after every set_mode keeps monad sending
   * set_mode and appending events for as long as it runs.
   */
  private async restoreVendorMode(session: LiveSession, reportedModeId: string): Promise<void> {
    const { id } = session;
    const backend =
      session.backend ?? (await session.backendStarting?.catch(() => undefined));
    // Only the session's live backend is answered. One stopped, replaced or
    // being closed while monad waited for it to start, or while the set_mode
    // below ran, gets no set_mode, event or stop from here: explaining that
    // stop is up to whatever made it.
    if (!backend?.setSessionMode || !this.isLive(id, backend)) {
      return;
    }
    let record: SessionRecord | undefined;
    try {
      record = this.store.get(id);
    } catch (error) {
      // Without the record monad cannot set the session's own mode again,
      // so the vendor does not keep running in the one it switched to. The
      // store's error goes to the daemon log (onVendorModeChange).
      if (this.isLive(id, backend)) {
        await this.dropBackend(session);
      }
      throw error;
    }
    if (!record) {
      return;
    }
    const left = `the vendor switched this session to its "${reportedModeId}" mode, which monad's ${record.mode} mode does not allow`;
    if (session.vendorModeRestores?.backend !== backend) {
      session.vendorModeRestores = { backend, count: 0, stopped: false };
    }
    const restores = session.vendorModeRestores;
    if (restores.stopped) {
      return;
    }
    if (restores.count >= MAX_VENDOR_MODE_RESTORES_PER_TURN) {
      restores.stopped = true;
      // The reason goes in the log before the stop: closing the connection
      // fails a running turn, and its own error event must come after this.
      // The stop does not depend on that write: a store that cannot append
      // must not leave the vendor running in a mode monad does not allow.
      try {
        this.appendAndPublish(id, "error", {
          message: `${left}, after monad had already set the session's mode again ${restores.count} times in this turn, so the session's vendor process was stopped`,
          reportedModeId,
        });
      } finally {
        if (this.isLive(id, backend)) {
          await this.dropBackend(session);
        }
      }
      return;
    }
    restores.count += 1;
    let stillReported: string | undefined;
    try {
      // A late report of the mode being left must not stop the backend in
      // the middle of a turn a human just approved (SetSessionModeOptions).
      stillReported = await backend.setSessionMode(record.mode, {
        leavingVendorModeId: reportedModeId,
      });
    } catch (error) {
      // Stopped or replaced while the set_mode ran: see the entry check.
      if (!this.isLive(id, backend)) {
        return;
      }
      // The reason first, then the stop whether or not it was written, as
      // above.
      try {
        this.appendAndPublish(id, "error", {
          message: `${left}, and setting its mode again failed, so the session's vendor process was stopped: ${errorMessage(error)}`,
          reportedModeId,
        });
      } finally {
        await this.dropBackend(session);
      }
      return;
    }
    if (!this.isLive(id, backend)) {
      return;
    }
    try {
      this.appendAndPublish(id, "error", {
        message: `${left}; monad set the session's mode again`,
        reportedModeId,
        notice: true,
      } satisfies ErrorPayload);
    } catch (error) {
      // The set_mode took, but the log cannot say so. The backend is
      // stopped rather than run on with a transcript that does not show
      // what monad did to it; nothing claims the set_mode failed, and the
      // store's error goes to the daemon log (onVendorModeChange).
      if (this.isLive(id, backend)) {
        await this.dropBackend(session);
      }
      throw error;
    }
    // The vendor's last report during that set_mode still named a mode the
    // session does not allow. It is answered here, after the event above,
    // so the log keeps the order things happened in, and under the same
    // bound; a backend a mode switch has replaced meanwhile is not this one.
    if (stillReported !== undefined && this.isLive(id, backend)) {
      await this.restoreVendorMode(session, stillReported);
    }
  }

  /**
   * Daemon shutdown: cancels every turn that runs, which settles its questions too, by nobody, and then stops every
   * backend without closing sessions. A phone's message that no vendor has yet goes back to its queue for the next monadd
   * (runTurn). It resolves only once each backend has stopped, since monadd exits right after it.
   * That is every live backend, every backend still starting (its start is
   * aborted, then waited for, at most shutdownStartWaitMs, and what it hands
   * back is closed), and every backend dropBackend is still stopping. No
   * backend starts once shutdown has begun. The stops run side by side; a
   * close that fails is rethrown once all of them have ended, and leaves the
   * live map as it was.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const session of this.live.values()) {
      clearTimeout(session.idleTimer);
    }
    try {
      for (const { id, status } of this.store.list()) {
        if (status === "running" || status === "waiting_for_permission") {
          await this.cancel(id, null).catch(() => {});
        }
      }
    } catch (error) {
      console.error(`monadd: the turns that run were not cancelled: ${errorMessage(error)}`); // Their vendors end all the same.
    }
    const starts = [...this.starting];
    for (const [, abort] of starts) {
      abort.abort(new Error(SHUTTING_DOWN));
    }
    const backends = new Set<SessionBackend>();
    for (const session of this.live.values()) {
      if (session.backend) {
        backends.add(session.backend);
      }
    }
    const stops = await Promise.allSettled([
      ...[...backends].map((backend) => this.closeLiveBackend(backend)),
      ...starts.map(([start]) => this.closeOnceStarted(start, "shutdown")),
      ...this.dropping,
    ]);
    const failed = stops.find((stop) => stop.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
    this.live.clear();
  }

  /**
   * How shutdown, or a session's close, stops a backend still starting, whose
   * start it has aborted: waits for the factory and closes the backend it
   * hands back. A start that fails has nothing left to close. The wait is
   * bounded (shutdownStartWaitMs); past it, `stop` goes on without the start
   * and says so in the daemon log, and a backend handed back later is closed
   * then.
   */
  private async closeOnceStarted(start: Promise<SessionBackend>, stop: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), this.shutdownStartWaitMs);
    });
    const started = await Promise.race([start.catch(() => undefined), expired]);
    clearTimeout(timer);
    if (started === "expired") {
      console.error(
        `monadd: a vendor process was still starting ${this.shutdownStartWaitMs} ms into ${stop}, which goes on without waiting for it`,
      );
      start.then((late) => this.closeLiveBackend(late)).catch(() => {});
      return;
    }
    if (started) {
      await this.closeLiveBackend(started);
    }
  }

  /**
   * Freezes the fix policy's execute allowlist on the record the first time a
   * session enters fix mode, from a source the session itself cannot edit
   * (decision record 0009, finding 3).
   *
   * Order, strictest first:
   * 1. A session that is not trusted gets an empty list: every command it
   *    asks to run goes to a human. The policy decides that by itself too
   *    (FixPolicyContext.trust), for records frozen before this rule.
   * 2. A review-derived session reads `git show <baseSha>:package.json`. The
   *    base is the last state a repo maintainer approved, and open decision 4
   *    picks it over the fix-entry state deliberately: an earlier legitimate
   *    fix commit adding a script is the cost, and it is a cheap one (that
   *    command forwards to the human once instead of running unattended).
   * 3. A trusted session with no PR (you switched `monad run` to fix in your
   *    own repo) reads the worktree's package.json, which is yours.
   *
   * Written exactly once. A session already carrying a list keeps it, so a
   * second `--mode fix` cannot refresh it against an edited worktree. So a git
   * that does not answer in time freezes no empty list: it throws.
   */
  private async freezeExecAllowlist(session: LiveSession): Promise<void> {
    const { id } = session;
    const record = this.mustGet(id);
    if (record.execAllowlist !== undefined) {
      return;
    }
    const baseSha = record.pr?.baseSha ?? record.base;
    let allowlist: string[];
    if (record.trust !== "trusted") {
      allowlist = [];
    } else if (baseSha !== undefined && baseSha.length > 0) {
      const limit = AbortSignal.timeout(GIT_WAIT_MS);
      const manifest = await readFileAtRef(record.cwd, baseSha, "package.json", AbortSignal.any([session.over.signal, limit]));
      this.mustBeOpen(session);
      if (limit.aborted) {
        throw new Error(`git did not answer within ${GIT_WAIT_MS / 1000} seconds, so nothing was changed. Try again`);
      }
      allowlist = execAllowlistFromManifest(manifest);
    } else {
      allowlist = fixExecAllowlist(record.cwd);
    }
    this.store.setExecAllowlist(id, allowlist);
  }

  /**
   * Whether the session has been granted an edit to package.json or a
   * lockfile, reconstructed from the permission events already in the log so
   * this needs no new state. Monotone (an edit never un-happens), so a true
   * answer is memoized and the log is not scanned again. One in which nothing
   * asked once can have written them by any command, with nobody looking.
   */
  private editedExecAllowlistInputs(id: SessionId): boolean {
    if (this.allowlistInputsEdited.has(id)) {
      return true;
    }
    let edited: boolean;
    try {
      edited =
        this.store.replayKinds(id, ["permissions_changed"]).length > 0 ||
        editedExecAllowlistInputs(this.store.replayKinds(id, ["permission_requested", "permission_resolved"]));
    } catch {
      // The edited set could not be determined; default deny (record 0009).
      edited = true;
    }
    if (edited) {
      this.allowlistInputsEdited.add(id);
    }
    return edited;
  }

  private appendAndPublish(
    id: SessionId,
    kind: EventRecord["kind"],
    payload: unknown,
    alongside?: () => void,
  ): EventRecord {
    return this.publishCommitted(this.store.append(id, kind, payload, alongside));
  }

  private publishCommitted(event: EventRecord): EventRecord {
    // An event that a subscriber, watcher or observer appends while another is handed out goes to everyone
    // after that one, not in the middle of it: the outermost call hands out every event in the order of the log.
    this.toPublish.push(event);
    if (!this.publishing) {
      this.publishing = true;
      try {
        for (let next = this.toPublish.shift(); next !== undefined; next = this.toPublish.shift()) {
          this.publish(next);
        }
      } finally {
        this.publishing = false;
      }
    }
    return event;
  }

  /** Hands one appended event to the session's subscribers, its watchers and every observer. */
  private publish(event: EventRecord): void {
    const id = event.sessionId;
    const session = this.live.get(id);
    if (session) {
      for (const subscriber of session.subscribers) {
        try {
          subscriber.onEvent(event);
        } catch {
          // A dead subscriber must not break the append path or its peers.
        }
      }
    }
    for (const watcher of this.watchers.get(id) ?? []) {
      try {
        watcher(event);
      } catch {
        // Nor a watcher.
      }
    }
    this.changed({ sessionId: id, kind: "event", event });
  }

  /**
   * Whether the monadd of a claim that is not ours is gone. Its lock decides, because another process can have
   * its pid by now. A lock that says nothing, and a claim without one, leave the pid: no such process, or our own,
   * which was another's before.
   */
  private runnerStopped(run: Runner): boolean {
    const lock = this.store.runLock(run);
    if (lock !== "unknown") return lock === "released";
    return run.pid === null || run.pid === this.pid || !this.processAlive(run.pid);
  }

  private finishRun(id: SessionId, run: SessionRun, reason: RunEnd): boolean {
    const result = this.store.finishRun(id, run, reason);
    if (!result) return false;
    if (result.event) this.publishCommitted(result.event);
    this.changed({ sessionId: id, kind: "status" });
    if (result.held) this.changed({ sessionId: id, kind: "queue" });
    return true;
  }

  /** Sets a session's status, with this monadd as its runner while it runs or waits, and tells the observers. */
  private setStatus(id: SessionId, status: SessionRecord["status"]): void {
    this.store.setStatus(id, status, status === "running" || status === "waiting_for_permission" ? this.pid : null);
    this.changed({ sessionId: id, kind: "status" });
  }

  private changed(change: SessionChange): void {
    if (change.kind === "queue") {
      this.live.get(change.sessionId)?.letGo?.();
    }
    for (const observer of this.observers) {
      try {
        observer(change);
      } catch {
        // An observer must not break what it observes.
      }
    }
  }

  private questionChanged(change: QuestionChange): void {
    for (const observer of this.questionObservers) {
      try {
        observer(change);
      } catch {
        // As above.
      }
    }
  }

  private ensureLive(id: SessionId): LiveSession {
    let session = this.live.get(id);
    if (!session) {
      this.mustGet(id);
      session = { id, over: new AbortController(), subscribers: new Set(), promptLock: new PromptLock(), lastTurnAt: Date.now(), checksAllowed: [] };
      this.live.set(id, session);
    }
    return session;
  }

  /**
   * `runsOn` is what the turn that needs the backend runs on, which can have changed on the record since. Throws when
   * the session is closed meanwhile. A prompt of the computer opens a closed session again, but with another LiveSession.
   * `decides` is for a start alone: the vendor is to decide by itself, for the answer to one message (backendFor).
   */
  private async ensureBackend(session: LiveSession, runsOn?: RunOptions, decides = false): Promise<SessionBackend> {
    const { id } = session;
    const next = session.takeover?.next;
    if (session.backend?.ended) {
      await this.dropBackend(session); // It died between two prompts. A new one restores the vendor's session.
    }
    if ((session.backend || session.backendStarting) && session.runs !== startedFor(runsOn ?? this.mustGet(id))) {
      // Another AI has the session since then. Whoever waits for the start takes its backend into the session first.
      await session.backendStarting?.catch(() => undefined);
      await this.dropBackend(session);
    }
    if (session.backend) {
      return session.backend;
    }
    // A vendor process that is still ending goes first: two must not run one vendor session at once.
    while (session.ending && !session.backendStarting && !session.backend) {
      await session.ending;
    }
    mustBeWanted(next);
    if (session.backend) {
      return session.backend;
    }
    if (!session.backendStarting) {
      if (this.shuttingDown) {
        throw new Error(SHUTTING_DOWN);
      }
      this.mustBeOpen(session);
      const { permissions: _whatever, ...stored } = this.mustGet(id);
      const record: SessionRecord = { ...stored, ...runsOn, ...(next ? { agentSessionId: next.agentSessionId } : {}), permissions: decides ? "auto" : "ask" };
      session.hasDecided ||= decides;
      const waits = session.promptLock.inTurn && !session.sent ? session.promptSeq : undefined;
      const keepsOnlyMessages = session.hasDecided || parseBackendId(record.backend)?.kind === "codex-acp";
      if (keepsOnlyMessages && !hasMessages(this.store.replayKinds(id, PROMPTS_AND_ENDS), aiOf(record.backend, record.model), waits)) {
        record.agentSessionId = undefined; // No message went out in it yet, so the vendor that ended kept nothing to load.
      }
      session.justLoaded = record.agentSessionId !== undefined;
      const deciding: Deciding | undefined = decides ? { model: record.model, asked: new Set(), stopped: false } : undefined;
      session.deciding = deciding;
      /**
       * What a vendor of a session that was closed says is about nothing any more, and neither is what one says that was to go on at a limit
       * and does not. Until that has the session, it is kept for then.
       */
      const whileOpen = <Said extends unknown[]>(hear: (...said: Said) => void) => (...said: Said): void => {
        if (isOver(session) || next?.state === "givenUp") {
          return;
        }
        if (next?.state === "starts") {
          next.held.push(() => hear(...said));
          return;
        }
        hear(...said);
      };
      const newConversation = whileOpen((agentSessionId: string) => {
        this.store.setAgentSessionId(id, agentSessionId);
        session.justLoaded = false; // A new one after all: the one from before was not there any more.
      });
      const leftMode = whileOpen((reportedModeId: string) => {
        if (deciding) {
          console.error(`monadd: the vendor of session ${id} left the mode in which it decides by itself for "${reportedModeId}"`);
          this.endPermissions(id, "harness");
          return;
        }
        // Not awaited by the backend's update handler. Every vendor
        // failure is handled inside; what can still throw is the store
        // itself (closed at shutdown), which goes to the daemon log.
        this.restoreVendorMode(session, reportedModeId).catch((error) => {
          console.error(
            `monadd: answering the vendor's switch to "${reportedModeId}" for session ${id} failed: ${errorMessage(error)}`,
          );
        });
      });
      const hooks: BackendHooks = {
        onUpdate: whileOpen((params) => {
          if (isNamedAfterFile(params)) {
            return; // The log has nothing of what is in a file.
          }
          this.appendAndPublish(id, "update", withDecider(withoutRefusedCommands(record.backend, params), deciding?.asked));
          session.shortened ||= shortensUnsaid(record.backend, params);
          if (params.update.sessionUpdate === "tool_call") {
            this.checkDeciding(session);
          }
        }),
        requestPermission: (params, signal) => {
          if (session.goingOut) {
            return session.goingOut.promise.then((isStopped) =>
              isStopped || signal?.aborted ? { outcome: { outcome: "cancelled" } } : hooks.requestPermission(params, signal),
            );
          }
          if (isOver(session) || (next && next.state !== "hasIt")) {
            return Promise.resolve({ outcome: { outcome: "cancelled" } }); // Nobody has asked it for anything here yet.
          }
          // Its key goes in here, over whatever the agent put there, so the log and every client have the same one.
          const keyed = { ...params, _meta: { ...params._meta, [QUESTION_KEY_META_KEY]: randomUUID() } };
          deciding?.asked.add(params.toolCall.toolCallId);
          const answer = this.policy.request(id, keyed, session.lastActive, signal, session.over.signal);
          // The count of open questions moved, and moves again when this one is settled.
          this.changed({ sessionId: id, kind: "questions" });
          const settled = () => this.changed({ sessionId: id, kind: "questions" });
          answer.then(settled, settled);
          return answer;
        },
        setAgentSessionId: (agentSessionId) => {
          if (next) {
            next.behind = 0; // Its message is made before the session is its own.
          }
          newConversation(agentSessionId);
        },
        hearsRecord: () => parseBackendId(record.backend)?.kind !== "native" && (next !== undefined || this.store.next.ofSession(id).length > 0),
        onError: whileOpen((payload) => {
          this.appendAndPublish(id, "error", payload);
        }),
        wordsFollow: () => !isOver(session) && this.wordsFollow(session),
        nothingAsks: () => !isOver(session) && this.answersItself(id) !== undefined,
        onNoJudgement: whileOpen(() => {
          if (deciding) {
            this.endPermissions(id, "harness");
          }
        }),
        onVendorModeChange: (reportedModeId) => {
          if (next?.state === "starts") {
            // Kept until it has the session, this would be answered only after the message is out. So it does not get that (judgeNext).
            console.error(`monadd: ${next.entry.ai} went to its "${reportedModeId}" mode in session ${id} before it had the message`);
            session.takeover?.failed.set(next.entry.ai, `${next.entry.name} left the mode in which it asks`);
            return;
          }
          leftMode(reportedModeId);
        },
        isNext: () => next?.state === "starts",
        replayLog: () => logForLoop(this.soFar(session, this.store.replay(id)), { ...this.readerOf(id, record.backend), prompt: session.promptSeq }),
        replayTurns: () => {
          const events = ownPart(this.soFar(session, this.store.replayKinds(id, [...PROMPTS_AND_ENDS, "options_changed"])), aiOf(record.backend, record.model));
          const letOut = new Set(promptsLetOut(events).map(({ seq }) => seq));
          return events.filter(({ kind, seq }) => kind !== "prompt" || letOut.has(seq));
        },
        withAttachments: (prompt) => this.attachments.forAgent(prompt),
        lastVendorMode: () => (next?.state === "starts" ? undefined : this.store.lastVendorMode(id)), // That was another vendor's.
        noteOffer: whileOpen((offer) => {
          try {
            const { writing } = this.store;
            // The folder's own settings can leave models out, or add some, so what this session can change to is its own.
            writing.setCatalog(id, offer);
            // A vendor names the efforts of its current model only, none too: those of the others are kept from before.
            const before = writing.catalog(record.backend) as BackendOffer | undefined;
            const known = Array.isArray(before?.models) ? before.models : [];
            const models = offer.models.map((model) => {
              const efforts = model.efforts ?? known.find((each) => each.id === model.id)?.efforts;
              return efforts === undefined ? model : { ...model, efforts };
            });
            // The list for starts is for every folder. A chat's has no settings, so what is not offered there is gone.
            // Any other session takes no model off the list, and leaves its order.
            const kind = writing.origin(id)?.kind;
            const chat = kind === "chat";
            if (!chat && record.trust !== "trusted") {
              // The settings of a stranger's folder can call a model anything, and teach nothing. A phone's own copy of a
              // registered folder has the person's, but an agent works there: only efforts are learned. Not that there
              // are none, which would refuse each effort for that model everywhere: another one can run under its name.
              if (kind !== "copy") {
                return;
              }
              const taught = known.map((each) => {
                const efforts = each.efforts ?? models.find((model) => model.id === each.id)?.efforts;
                return efforts === undefined || efforts.length === 0 ? each : { ...each, efforts };
              });
              if (taught.length > 0) {
                writing.setCatalog(record.backend, { models: taught });
              }
              return;
            }
            const added = models.filter((model) => !known.some((each) => each.id === model.id));
            const kept = known.map((each) => models.find((model) => model.id === each.id) ?? each);
            writing.setCatalog(record.backend, { models: chat ? models : [...kept, ...added] });
          } catch {
            // Only the phone's list of models misses it.
          }
        }),
      };
      const abort = new AbortController();
      const start = Promise.resolve(this.createBackend(record, hooks, abort.signal));
      this.starting.set(start, abort);
      session.backendStarting = start;
      session.runs = startedFor(record);
    }
    const start = session.backendStarting;
    try {
      const started = await start;
      mustBeWanted(next); // Whoever gave it up ends it.
      session.backend = started;
    } catch (error) {
      mustBeWanted(next); // By now the session can have another one.
      session.backendStarting = undefined;
      session.deciding = undefined;
      throw this.closedSince(session) ? new SessionWriteError("session_closed", CLOSED_MEANWHILE) : error;
    } finally {
      // In the same step that put the backend in the session, so shutdown
      // and close never find it in neither place.
      this.starting.delete(start);
    }
    if (this.closedSince(session)) {
      throw new SessionWriteError("session_closed", CLOSED_MEANWHILE); // The close ends what was started (closeVendorOf).
    }
    session.lastTurnAt = Date.now();
    if (!session.promptLock.held) {
      this.scheduleIdleEnd(id, session);
    }
    return session.backend;
  }

  private mustGet(id: SessionId): SessionRecord {
    const record = this.store.get(id);
    if (!record) {
      throw RequestError.resourceNotFound(id);
    }
    return record;
  }
}

/** Why a session does not go back to its first AI now (SessionManager.goBack). */
const stillWorks = (id: SessionId): SessionWriteError =>
  new SessionWriteError("turn_running", `session ${id} still works on an answer, or its mode is being switched: wait until that is done, or stop it first`);

/** For the event that ends a turn: what the turn ran on and used, as far as `answer` says it, or that its message was never let out. */
function endOf(session: LiveSession, answer?: PromptResponse): { turn: Turn } | ReturnType<typeof notSentOf> {
  const runsOn = session.sent ? session.sentOn : session.hadIt;
  if (!runsOn) {
    return notSentOf(session);
  }
  // What the AI used that had the message before its limit, nobody says.
  const lacksSome = session.hadIt !== undefined || session.shortened || (session.justLoaded && isClaudeCode(runsOn.backend));
  const turn = turnOf(runsOn, answer, lacksSome);
  session.justLoaded &&= turn.tokens === undefined;
  return { turn };
}

/**
 * For the event that ends a turn: its prompt, when that was never let out, for whatever reason, and what becomes of it
 * (ErrorPayload). Only putBack has one that is not over with its turn.
 */
function notSentOf({ sent, hadIt, promptSeq }: LiveSession, becomes: Unsent = "dropped"): { notSent?: number; becomes?: Unsent } {
  return sent || hadIt ? {} : { notSent: promptSeq, becomes };
}

/** What the log says as a session asks again in which `permissions` held, and who wanted that, absent where it ended by itself. */
function endOfPermissions({ permissions }: PermissionsRow, reason: PermissionsReason, by: Answerer | undefined, stopped?: boolean): PermissionsChangedPayload {
  return {
    from: permissions,
    to: "ask",
    ...(by === undefined ? { by: "monad" } : by.kind === "computer" ? { by: "human" } : { by: deviceLabel(by.name), deviceId: by.deviceId }),
    reason,
    message: asksAgain(permissions, reason, stopped),
  };
}

/** A limit as the end of a turn: the vendor's error, in other words where monad has some, and with what the event says beside them. */
function endsAt(error: LimitReachedError, name: string, next: ReachedLimit["next"], words = error.message): LimitReachedError {
  const { code, message, data, until } = error;
  const ends = words === message ? error : new LimitReachedError(code, words, data, until);
  ends.ended = { name, ...(until === undefined ? {} : { until }), next };
  return ends;
}

/** What the chat's event says of the change, and the record for the next one before that is written. */
function changeTo({ from, isAtNoLimit }: Takeover, { backend, model, effort, name }: NextAi, prompt: number | undefined): Handover {
  const to = { backend, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), name };
  return { ...from, why: "limit", ...(isAtNoLimit ? { neverGotIt: true } : {}), to, ...(prompt === undefined ? {} : { prompt }) };
}

/**
 * What `work` gives, but no later than the end of a takeover or the time that an AI has for it: then nobody waits for it any more. The time
 * can be taken off meanwhile (Takeover.lateAt).
 */
async function inTime<T>(takeover: Pick<Takeover, "ends" | "lateAt">, work: Promise<T>): Promise<T> {
  const { ends: { signal }, lateAt } = takeover;
  const over = Promise.withResolvers<never>();
  const end = () => over.reject(new Error(NOT_WANTED));
  const late = () => takeover.lateAt !== undefined && over.reject(new TooLateError("it took too long"));
  const timer = lateAt === undefined ? undefined : setTimeout(late, Math.max(0, lateAt - Date.now()));
  signal.addEventListener("abort", end, { once: true });
  if (signal.aborted) {
    end();
  }
  try {
    return await Promise.race([work, over.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", end);
  }
}

/** Throws for the next AI at a limit once it is not to go on any more. */
function mustBeWanted(next: NextToGoOn | undefined): void {
  if (next?.state === "givenUp") {
    throw new Error(NOT_WANTED);
  }
}

/**
 * Why the next AI at a limit does not go on, as a clause of a sentence. What stands nowhere else is in monadd's own log. Once it has started,
 * the chat has what its vendor says of the message, as with any message that fails: one with a file in it can be none for opencode. And
 * whatever fails in a turn of monad's own loop, its error has the words for a person.
 */
function whyNotNext(id: SessionId, { ai, backend, name }: NextAi, error: unknown, hasStarted: boolean): string {
  if (error instanceof TooLateError) {
    return `${name} did not start in time`;
  }
  if (error instanceof SessionOptionError) {
    return `${name} does not have the ${error.option} that the list has for it`;
  }
  if (error instanceof LimitReachedError) {
    return `${name} ${atItsLimit(error.until)}`;
  }
  if (error instanceof NoRoomError) {
    return hasNoRoom(name);
  }
  const hasWords = error instanceof RequestError || parseBackendId(backend)?.kind === "native";
  if (error instanceof BackendSetupError || (hasStarted && hasWords)) {
    return clauseOf(name, hasStarted ? "did not take the message" : "could not start", loggedMessage(id, error));
  }
  console.error(`monadd: ${ai} could not go on in session ${id}: ${errorMessage(error)}`);
  return `${name} ${hasStarted ? "could not go on" : "could not start"}`;
}

/** Whether this opening of a session was closed: what goes on for it then leaves the log and everything else alone. */
function isOver({ over }: LiveSession): boolean {
  return over.signal.aborted;
}

/** Who was to say yes by the signature of a message (SubmittedPrompt.permissions). */
function signedFor({ signed, withDenial, permissions }: SubmittedPrompt): Permissions {
  return signed === true && !withDenial ? (permissions ?? "ask") : "ask";
}

/** Why `auto` ends, by why it cannot be any more; for every other reason it is the computer that does not allow it. */
const ENDS_FOR: Partial<Record<PermissionsRefusal, PermissionsReason>> = {
  model_cannot: "model",
  changed_address: "address",
  version_too_old: "harness",
  harness_cannot: "harness",
  not_available: "harness",
};

/**
 * An update as the log has it: the end of a call that the vendor decided about by itself says so (DECIDED_BY_META_KEY). `asked`
 * are the calls that it asked monad about, absent where a vendor does not decide. Nobody but monad says it.
 */
function withDecider(params: SessionNotification, asked: Set<string> | undefined): SessionNotification {
  const { update } = params;
  const { [DECIDED_BY_META_KEY]: theirs, ...meta } = update._meta ?? {};
  const isCall = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
  const decided = asked !== undefined && isCall && (update.status === "completed" || update.status === "failed") && !asked.has(update.toolCallId);
  if (!decided && theirs === undefined) {
    return params;
  }
  return { ...params, update: { ...update, _meta: decided ? { ...meta, [DECIDED_BY_META_KEY]: "claude" } : meta } };
}

/** The provider of an id of monad's own loop, or of Claude Code on a local model, whose address is the settings' to say. */
function providerName(backend: string): string | undefined {
  const spec = parseBackendId(backend);
  return spec?.kind === "claude-local" || (spec?.kind === "native" && spec.baseURL === undefined) ? spec.provider : undefined;
}

function runOptions({ backend, model, effort }: RunOptions): RunOptions {
  return { backend, model, effort };
}

/**
 * What a backend is started for. Only monad's own loop goes on with another provider's model in the same one (SessionBackend.useOptions), and
 * Claude Code on a local model takes no other one at all: it has that of its start, which its id names.
 */
function startedFor({ backend, model }: RunOptions): string {
  const kind = parseBackendId(backend)?.kind;
  return kind === "native" ? kind : kind === "claude-local" ? backend : aiOf(backend, model);
}

/**
 * The prompt of a phone's message: its pictures and files and one text block, and its id and device in _meta (decision record 0014). The words
 * come last: Claude Code takes a message for a command only by its last block (0024).
 */
function phonePrompt(id: SessionId, prompt: SubmittedPrompt): PromptRequest {
  const { attachments = [], text } = prompt;
  return {
    sessionId: id,
    prompt: [...attachments.map(attachmentLink), ...(text === "" && attachments.length > 0 ? [] : [{ type: "text" as const, text }])],
    _meta: {
      [PROMPT_ID_META_KEY]: prompt.promptId,
      ...(prompt.deviceId === undefined ? {} : { [PROMPT_DEVICE_META_KEY]: prompt.deviceId }),
    },
  };
}

/** Without monad's own _meta keys, which stay in monad's log. */
function withoutOwnMeta(params: PromptRequest): PromptRequest {
  const meta = params._meta;
  if (meta === null || meta === undefined || !(PROMPT_ID_META_KEY in meta || PROMPT_DEVICE_META_KEY in meta)) {
    return params;
  }
  const { [PROMPT_ID_META_KEY]: _id, [PROMPT_DEVICE_META_KEY]: _device, ...rest } = meta;
  const { _meta: _old, ...without } = params;
  return Object.keys(rest).length === 0 ? without : { ...without, _meta: rest };
}
