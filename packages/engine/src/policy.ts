import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { type ProjectState, readSmallFile } from "@aaroncx/checks";
import {
  COMMANDS_META_KEY,
  deviceLabel,
  NOBODY_TO_ASK_META_KEY,
  type PermissionResolutionMeta,
  QUESTION_KEY_META_KEY,
  type SessionId,
  type SessionMode,
  type TrustLevel,
} from "@aaroncx/protocol";
import {
  type ContainmentHost,
  componentsInside,
  fileNamesOf,
  isPathInside,
  normalizeFileName,
  resolvePhysicalPath,
  vendorOpensAsWritten,
} from "./containment.ts";
import { isMonadsOwn } from "./own-folder.ts";

/** Who settles a question: the person at the computer, or a paired device (decision record 0014). */
export type Answerer = { kind: "computer" } | { kind: "device"; deviceId: string; name: string };

const COMPUTER: Answerer = { kind: "computer" };

/** A question that waits for a person: asked on a client now, or held for one. */
export interface OpenQuestion {
  /** Unique across restarts, and in the log's permission_requested (QuestionKeySchema). */
  readonly key: string;
  readonly sessionId: SessionId;
  /** The number and time of its permission_requested. */
  readonly seq: number;
  readonly askedAt: string;
  readonly params: RequestPermissionRequest;
}

/** What became of a question. */
export interface SettledQuestion {
  readonly key: string;
  readonly sessionId: SessionId;
  /** Who answered or cancelled it; absent when the agent took it back, or ended. */
  readonly by?: Answerer;
  /** The option chosen; absent when it was cancelled. */
  readonly optionId?: string;
  /** Why no option was chosen, in words. */
  readonly message?: string;
}

/** Who settled a question, as everyone is told: "computer", a device by its name, or null when nobody answered. */
export function settledBy({ by }: SettledQuestion): string | null {
  if (by === undefined) {
    return null;
  }
  return by.kind === "computer" ? "computer" : deviceLabel(by.name);
}

/**
 * What an answer by key did: it settled the question; it came after another one that had; the question does not
 * offer it as an answer for once, under one id; or no question has that key now, nor had lately.
 */
export type AnswerResult =
  | { state: "accepted" | "late"; settled: SettledQuestion }
  | { state: "not_offered" | "unknown" };

/** The question as a client is asked it: its key, and a signal that aborts when somebody else settled it. */
export interface AskedQuestion {
  readonly key: string;
  readonly signal: AbortSignal;
}

/** A client able to answer a permission request (an attached CLI, editor, ...). */
export interface PermissionClient {
  requestPermission(params: RequestPermissionRequest, question?: AskedQuestion): Promise<RequestPermissionResponse>;
  /** A question this client was asked was settled, and not by its answer: told before `question.signal` aborts. */
  questionSettled?(settled: SettledQuestion): void;
}

/** A request as it is logged: its question's key, and the event's number and time, which persistRequested fills in. */
export interface LoggedRequest {
  readonly key: string;
  seq: number;
  askedAt: string;
}

/**
 * Persistence hooks the policy calls. The SessionManager implements these
 * against the store so the policy itself stays free of storage concerns.
 * Every resolution carries metadata saying WHO decided (a human or one of
 * the policies) so auto-decisions stay visible in the transcript.
 */
export interface PermissionPolicyHooks {
  persistRequested(sessionId: SessionId, params: RequestPermissionRequest, logged?: LoggedRequest): void;
  persistResolved(
    sessionId: SessionId,
    response: RequestPermissionResponse,
    meta: PermissionResolutionMeta,
  ): void;
  setStatus(sessionId: SessionId, status: "running" | "waiting_for_permission"): void;
  /**
   * An attached client that is not in `asked`, the most recently active one
   * first, if any. Without this hook a question whose client is gone waits
   * for the next one to attach.
   */
  nextClient?(
    sessionId: SessionId,
    asked: ReadonlySet<PermissionClient>,
  ): PermissionClient | undefined;
  /** A question waits for a person from now on. */
  asked?(question: OpenQuestion): void;
  /** An open question is settled, whoever settled it, once its resolution is on record. */
  settled?(settled: SettledQuestion): void;
}

export interface PermissionPolicy {
  /**
   * Routes one agent-side session/request_permission. The returned promise
   * stays open until a client answers or the session is cancelled; the
   * caller (the backend's client handler) returns it to the vendor agent.
   * `signal` aborts when nobody waits for the answer any more, because the
   * agent took the request back or its process ended: the question is then
   * settled as cancelled at once. `over` aborts when the session was closed,
   * once cancel has settled what was open: what monad still prepares then
   * ends as cancelled and logs nothing, because a session that was opened
   * again has the same id.
   */
  request(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    client: PermissionClient | undefined,
    signal?: AbortSignal,
    over?: AbortSignal,
  ): Promise<RequestPermissionResponse>;

  /**
   * Offers every held request for the session to a newly attached client,
   * oldest first, and returns them in that order (empty when there was
   * nothing to deliver). The client answers them one at a time; first answer
   * wins per request if several clients see the same one.
   */
  deliverPending(
    sessionId: SessionId,
    client: PermissionClient,
  ): RequestPermissionRequest[];

  /** The OLDEST held request for a session, if any. */
  pendingRequest(sessionId: SessionId): RequestPermissionRequest | undefined;

  /** Every held request for a session, oldest first. */
  pendingRequests(sessionId: SessionId): RequestPermissionRequest[];

  /**
   * Resolves every open request with a cancelled outcome (session/cancel):
   * the held ones, and those a client is being asked right now. `by` is who
   * cancelled: the person at the computer when absent, and nobody when null,
   * because monad stopped the agent that asked.
   */
  cancel(sessionId: SessionId, by?: Answerer | null): void;

  /**
   * How many requests of a session are open: held, or being asked on a
   * client right now. Reads only; for the phone's list of sessions. Optional:
   * a policy without it counts none.
   */
  openCount?(sessionId: SessionId): number;

  /**
   * Every open question of every session, oldest first, and one by its key
   * (decision record 0014, milestone 4). Beside the routing to clients, which
   * they neither need nor change. Optional: a policy that never asks has none.
   */
  questions?(): OpenQuestion[];
  question?(key: string): OpenQuestion | undefined;

  /** What became of a question that was settled lately (SETTLED_KEPT), for an answer that comes too late. */
  settledQuestion?(key: string): SettledQuestion | undefined;

  /**
   * Answers an open question by its key, through the one place a client's
   * answer goes through: the first one wins, whoever gives it. Only an option
   * for once that the request offers under one id; an answer for good
   * (allow_always, reject_always) is a client's alone.
   */
  answer?(key: string, optionId: string, by: Answerer): AnswerResult;
}

/** How many settled questions are remembered, so that a late answer hears who was first. */
const SETTLED_KEPT = 500;

interface PendingPermission {
  /** The question it asks, as everyone but the routing below knows it. */
  question: OpenQuestion;
  /**
   * The key this request is kept under inside its session's map: the ACP
   * toolCallId when the request has one, otherwise a synthetic id minted
   * here. Also what lands in a held request's resolution meta.toolCallId, so
   * a request with no id of its own still has SOMETHING to join a transcript
   * on.
   */
  key: string;
  params: RequestPermissionRequest;
  /**
   * False while the client it was forwarded to is being asked. True from the
   * moment there is none, or that one failed: the session then waits for it,
   * and every client that attaches is offered it, until it is settled.
   */
  held: boolean;
  /** Every client that was asked. None is handed the same request again. */
  asked: Set<PermissionClient>;
  /** Aborts once it is settled: the clients that still show it drop it. */
  over: AbortController;
  settled: boolean;
  /** Whether everyone was told that it is settled. */
  told: boolean;
  /** Stops listening for the agent taking it back. */
  forget: () => void;
  resolve: (response: RequestPermissionResponse) => void;
  reject: (error: unknown) => void;
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/**
 * Builds the resolution metadata. `fallbackToolCallId` is used only when the
 * request carries no toolCallId of its own: the pending map's synthetic key
 * goes in instead, so a resolution is never left with nothing to join on.
 * The request's REAL id always wins, because dropping it would break the
 * permission_requested to permission_resolved join that
 * editedExecAllowlistInputs relies on.
 */
function metaFor(
  by: PermissionResolutionMeta["by"],
  params: RequestPermissionRequest,
  response: RequestPermissionResponse,
  message?: string,
  fallbackToolCallId?: string,
  requestSeq?: number,
): PermissionResolutionMeta {
  const meta: PermissionResolutionMeta = { by };
  if (requestSeq !== undefined && requestSeq > 0) {
    meta.requestSeq = requestSeq;
  }
  if (response.outcome.outcome === "selected") {
    meta.optionId = response.outcome.optionId;
  }
  const toolCallId = params.toolCall?.toolCallId || fallbackToolCallId;
  if (toolCallId) {
    meta.toolCallId = toolCallId;
  }
  if (message) {
    meta.message = message;
  }
  return meta;
}

/** A request about to be logged. Its key is the one the SessionManager gave it, or a new one. */
function toBeLogged(params: RequestPermissionRequest): LoggedRequest {
  const key = params._meta?.[QUESTION_KEY_META_KEY];
  return { key: typeof key === "string" ? key : randomUUID(), seq: 0, askedAt: new Date().toISOString() };
}

/** Why a question ends without an answer when its agent does. */
const AGENT_STOPPED = "the agent stopped before anyone answered";

/** Why a question ends without an answer when the client that was asked says so (NOBODY_TO_ASK_META_KEY). */
const NOBODY_TO_ASK = "the command line that was asked had nobody to answer it";

/** Why a question ends without an answer once `signal` aborted: JSON-RPC's code for a request that was cancelled. */
function whyWithdrawn(signal: AbortSignal): string {
  const { reason } = signal;
  return isRecord(reason) && reason.code === -32800
    ? "the agent took the question back"
    : AGENT_STOPPED;
}

/**
 * The M1 policy: interactive. Forward the request to the most recently
 * active attached client; with nobody attached, persist permission_requested,
 * mark the session waiting_for_permission, and hold the vendor agent's
 * request open until a client attaches and answers or the session is
 * cancelled. This is the seed of answering from a phone later: the waiting
 * path is real, not a timeout.
 *
 * A request is open from the moment it arrives until it is settled, once: by
 * the first answer, or by a cancel. A client that fails while it is asked
 * (its connection died, or it cannot answer such requests) hands the request
 * to the next attached client that has not been asked, and it is held from
 * then on. A cancel settles what is on a client's screen too; whatever that
 * client says later changes nothing.
 *
 * Each request is also a question of its own (OpenQuestion), with a key that
 * never comes again: `answer` settles it by that key, for whoever is not a
 * client (a paired phone), through the same `settle` as a client's answer.
 * Whoever settles it, every client that was asked and did not is told, and its
 * request is cancelled (AskedQuestion.signal). When the agent takes the
 * request back or ends, nobody waits for the answer, and the question ends as
 * cancelled by nobody.
 *
 * A session holds MANY requests at once, keyed by toolCallId. Claude issues
 * tool calls in parallel, so two forwards can be in flight inside one turn
 * (two non-allowlisted executes in fix mode, two edits with no locations);
 * M2 kept a single slot per session and threw a JSON-RPC error back at the
 * vendor mid-turn for the second one. Nothing is ever dropped to make room:
 * a request with no toolCallId, or one whose id collides with a request
 * already held, gets a synthetic key and is held like any other, because
 * dropping a permission request means the vendor never hears an answer.
 */
export class InteractivePermissionPolicy implements PermissionPolicy {
  private readonly hooks: PermissionPolicyHooks;
  /** sessionId to (pending key to request), each map in arrival order. */
  private readonly pending = new Map<SessionId, Map<string, PendingPermission>>();
  /** The same requests by their question's key, in arrival order. */
  private readonly byKey = new Map<string, PendingPermission>();
  /** The last SETTLED_KEPT questions that were settled, oldest first. */
  private readonly settledLately = new Map<string, SettledQuestion>();
  private syntheticKeys = 0;

  constructor(hooks: PermissionPolicyHooks) {
    this.hooks = hooks;
  }

  async request(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    client: PermissionClient | undefined,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const logged = toBeLogged(params);
    this.hooks.persistRequested(sessionId, params, logged);
    return await this.open(sessionId, params, client, logged, signal);
  }

  /**
   * Asks about a request that is in the log already. The mode-aware policy
   * comes in here, so a forwarded fix execute is logged exactly once.
   */
  open(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    client: PermissionClient | undefined,
    logged: LoggedRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const open = this.openFor(sessionId);
    const key = this.keyFor(params, open);
    return new Promise<RequestPermissionResponse>((resolve, reject) => {
      const withdraw = () => this.withdraw(entry, whyWithdrawn(signal as AbortSignal));
      const entry: PendingPermission = {
        question: { ...logged, sessionId, params },
        key,
        params,
        held: false,
        asked: new Set(),
        over: new AbortController(),
        settled: false,
        told: false,
        forget: () => signal?.removeEventListener("abort", withdraw),
        resolve,
        reject,
      };
      open.set(key, entry);
      this.byKey.set(entry.question.key, entry);
      if (signal?.aborted) {
        withdraw(); // Before anyone was asked.
        return;
      }
      signal?.addEventListener("abort", withdraw, { once: true });
      if (client) {
        this.ask(sessionId, entry, client);
      } else {
        try {
          this.hold(sessionId, entry);
        } catch (error) {
          this.abandon(sessionId, entry, error);
          return;
        }
      }
      this.hooks.asked?.(entry.question);
    });
  }

  deliverPending(
    sessionId: SessionId,
    client: PermissionClient,
  ): RequestPermissionRequest[] {
    // A snapshot: settling mutates the map while this iterates, and an
    // answer can land synchronously.
    const entries = this.heldEntries(sessionId);
    for (const entry of entries) {
      this.ask(sessionId, entry, client);
    }
    return entries.map((entry) => entry.params);
  }

  pendingRequest(sessionId: SessionId): RequestPermissionRequest | undefined {
    return this.pendingRequests(sessionId)[0];
  }

  pendingRequests(sessionId: SessionId): RequestPermissionRequest[] {
    return this.heldEntries(sessionId).map((entry) => entry.params);
  }

  openCount(sessionId: SessionId): number {
    let open = 0;
    for (const entry of this.pending.get(sessionId)?.values() ?? []) {
      if (!entry.settled) {
        open += 1;
      }
    }
    return open;
  }

  questions(): OpenQuestion[] {
    return [...this.byKey.values()].map((entry) => entry.question);
  }

  question(key: string): OpenQuestion | undefined {
    return this.byKey.get(key)?.question;
  }

  settledQuestion(key: string): SettledQuestion | undefined {
    return this.settledLately.get(key);
  }

  answer(key: string, optionId: string, by: Answerer): AnswerResult {
    const entry = this.byKey.get(key);
    if (!entry) {
      const settled = this.settledLately.get(key);
      return settled ? { state: "late", settled } : { state: "unknown" };
    }
    const named = entry.params.options.filter((option) => option.optionId === optionId);
    // One id for two options would leave it to the vendor which one was meant.
    if (named.length !== 1 || (named[0]?.kind !== "allow_once" && named[0]?.kind !== "reject_once")) {
      return { state: "not_offered" };
    }
    const { sessionId } = entry.question;
    try {
      this.settle(sessionId, entry, { outcome: { outcome: "selected", optionId } }, by);
    } catch (error) {
      // On record it counts, whatever became of the status after it (settle); otherwise nobody answered.
      if (!entry.told) {
        this.abandon(sessionId, entry, error);
        throw error;
      }
    }
    return { state: "accepted", settled: { key, sessionId, by, optionId } };
  }

  cancel(sessionId: SessionId, canceller: Answerer | null = COMPUTER): void {
    const open = this.pending.get(sessionId);
    if (!open) {
      return;
    }
    // Status is left to the caller: session/cancel ends the turn and the
    // manager sets the session idle.
    this.pending.delete(sessionId);
    // Every one is answered, whatever becomes of the log: the agent must not
    // wait for a question that nobody can answer any more.
    const entries = [...open.values()].filter((entry) => !entry.settled);
    for (const entry of entries) {
      // All of them before anyone hears of the first: nobody can answer the second meanwhile.
      entry.settled = true;
      this.drop(sessionId, entry);
    }
    const failures: unknown[] = [];
    const by = canceller ?? undefined;
    const message = by ? "cancelled" : AGENT_STOPPED;
    for (const entry of entries) {
      entry.resolve(CANCELLED);
      try {
        this.persistSettled(entry, CANCELLED, by, message);
      } catch (error) {
        failures.push(error);
      }
      this.tell(entry, { by, message });
    }
    if (failures.length > 0) {
      throw failures[0];
    }
  }

  /** Asks one client. Its first answer settles the request, and its failure passes the request on. */
  private ask(sessionId: SessionId, entry: PendingPermission, client: PermissionClient): void {
    entry.asked.add(client);
    const answered = async (): Promise<void> => {
      let response: RequestPermissionResponse;
      try {
        response = await client.requestPermission(entry.params, { key: entry.question.key, signal: entry.over.signal });
      } catch {
        this.passOn(sessionId, entry);
        return;
      }
      if (response.outcome.outcome === "cancelled" && response._meta?.[NOBODY_TO_ASK_META_KEY] === true) {
        this.settle(sessionId, entry, response, undefined, client, NOBODY_TO_ASK);
        return;
      }
      this.settle(sessionId, entry, response, COMPUTER, client);
    };
    answered().catch((error) => this.abandon(sessionId, entry, error));
  }

  /**
   * A hook failed (the store cannot be written). The vendor gets an error,
   * never an answer nobody recorded, and nobody is asked about it any more.
   */
  private abandon(sessionId: SessionId, entry: PendingPermission, error: unknown): void {
    entry.settled = true;
    this.drop(sessionId, entry);
    entry.reject(error);
    this.tell(entry, { message: "monad could not record the answer" });
  }

  /** The agent took the request back, or ended: nobody waits for an answer, so the question ends without one. */
  private withdraw(entry: PendingPermission, message: string): void {
    const { sessionId } = entry.question;
    try {
      this.settle(sessionId, entry, CANCELLED, undefined, undefined, message);
    } catch (error) {
      this.abandon(sessionId, entry, error);
    }
  }

  /** Writes what became of a question into the log; `by` is absent when nobody answered. */
  private persistSettled(
    entry: PendingPermission,
    response: RequestPermissionResponse,
    by: Answerer | undefined,
    message?: string,
  ): void {
    const { params, key, held, question } = entry;
    const device = by?.kind === "device" ? by : undefined;
    // A cancel at the computer keeps the shape it always had, where its tool call names one question: it settles
    // every question of the session, so its readers never have to tell two apart.
    const named = by?.kind === "computer" && message !== undefined && key === params.toolCall?.toolCallId;
    const meta = metaFor(
      device ? deviceLabel(device.name) : by ? "human" : "agent",
      params,
      response,
      message,
      held ? key : undefined,
      named ? undefined : question.seq,
    );
    if (device) {
      meta.deviceId = device.deviceId;
    }
    this.hooks.persistResolved(question.sessionId, response, meta);
  }

  /** Tells everyone who may still show a question that it is settled, once; `winner` is the client whose answer did it. */
  private tell(entry: PendingPermission, news: Omit<SettledQuestion, "key" | "sessionId">, winner?: PermissionClient): void {
    if (entry.told) {
      return;
    }
    entry.told = true;
    const { key, sessionId } = entry.question;
    const settled: SettledQuestion = { key, sessionId, ...news };
    this.settledLately.set(key, settled);
    if (this.settledLately.size > SETTLED_KEPT) {
      this.settledLately.delete(this.settledLately.keys().next().value as string);
    }
    for (const client of entry.asked) {
      if (client !== winner) {
        try {
          client.questionSettled?.(settled);
        } catch {
          // One that is gone must not keep the others from hearing it.
        }
      }
    }
    entry.over.abort();
    this.hooks.settled?.(settled);
  }

  private drop(sessionId: SessionId, entry: PendingPermission): void {
    entry.forget();
    this.byKey.delete(entry.question.key);
    const open = this.pending.get(sessionId);
    if (open?.get(entry.key) !== entry) {
      return;
    }
    open.delete(entry.key);
    if (open.size === 0) {
      this.pending.delete(sessionId);
    }
  }

  private passOn(sessionId: SessionId, entry: PendingPermission): void {
    if (entry.settled) {
      return;
    }
    this.hold(sessionId, entry);
    const next = this.hooks.nextClient?.(sessionId, entry.asked);
    if (next) {
      this.ask(sessionId, entry, next);
    }
  }

  private hold(sessionId: SessionId, entry: PendingPermission): void {
    if (entry.held) {
      return;
    }
    // Only the FIRST hold moves the session; a second concurrent request
    // finds it already waiting_for_permission and leaves it there.
    if (this.heldEntries(sessionId).length === 0) {
      this.hooks.setStatus(sessionId, "waiting_for_permission");
    }
    entry.held = true;
  }

  private heldEntries(sessionId: SessionId): PendingPermission[] {
    return [...(this.pending.get(sessionId)?.values() ?? [])].filter((entry) => entry.held && !entry.settled);
  }

  /** The session's map of open requests, created on first use. */
  private openFor(sessionId: SessionId): Map<string, PendingPermission> {
    const existing = this.pending.get(sessionId);
    if (existing) {
      return existing;
    }
    const created = new Map<string, PendingPermission>();
    this.pending.set(sessionId, created);
    return created;
  }

  /**
   * The key one request is kept under. The ACP toolCallId when there is one
   * and it is free; otherwise a synthetic id, which keeps a request with no
   * id (or a duplicate one) open rather than evicting the request it would
   * have collided with. The synthetic id is unique within this daemon run and
   * is written into the resolution meta, so the transcript can still tell two
   * anonymous requests apart.
   */
  private keyFor(
    params: RequestPermissionRequest,
    open: Map<string, PendingPermission>,
  ): string {
    const toolCallId = params.toolCall?.toolCallId;
    if (typeof toolCallId === "string" && toolCallId.length > 0 && !open.has(toolCallId)) {
      return toolCallId;
    }
    this.syntheticKeys += 1;
    return `monad-pending-${this.syntheticKeys}`;
  }

  /**
   * The one place where a question is settled by an answer, a client's or one by key, or by nobody (`by` absent):
   * the agent took it back, or the client had nobody to ask. The first one here wins; a cancel does the same for all of a session's at once.
   */
  private settle(
    sessionId: SessionId,
    entry: PendingPermission,
    response: RequestPermissionResponse,
    by: Answerer | undefined,
    winner?: PermissionClient,
    message?: string,
  ): void {
    if (entry.settled) {
      return; // Someone answered first, or the session was cancelled.
    }
    entry.settled = true;
    this.drop(sessionId, entry);
    this.persistSettled(entry, response, by, message);
    // It is on record now, so it counts, whatever becomes of the status.
    entry.resolve(response);
    const optionId = response.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
    this.tell(entry, { by, optionId, message: message ?? (optionId === undefined ? "cancelled" : undefined) }, winner);
    // Back to running only once the LAST held request has been answered;
    // with others still held the session stays waiting_for_permission.
    if (entry.held && this.heldEntries(sessionId).length === 0) {
      this.hooks.setStatus(sessionId, "running");
    }
  }
}

/**
 * What a policy wants to happen to one permission request. allow and reject
 * pick a PermissionOption by kind (allow_once / reject_once ONLY; a policy
 * never selects allow_always or reject_always). forward hands the request to
 * the interactive path: the attached human, or held until one attaches.
 * preferOptionIds orders the offered options of the wanted kind; it can
 * never pick an option of another kind or one the request did not offer.
 */
export type PolicyVerdict =
  | { kind: "allow" }
  | { kind: "reject"; message: string; preferOptionIds?: readonly string[] }
  | { kind: "forward" };

/**
 * The tool name for DISPLAY: what monad shows a human and puts in a rejection
 * message. UNTRUSTED, because when no vendor-set name is available it falls
 * back to `title`, which the vendor derives from the call itself and which
 * for shell tools is the command the model wrote
 * (verified: a `git push ...` permission request arrives with that whole
 * command line as its title). A model can therefore put any string here, so
 * this value may never decide anything. Use permissionToolNameTrusted for
 * decisions (decision record 0009: the worktree is untrusted, and so is
 * everything the model writes).
 */
export function permissionToolName(params: RequestPermissionRequest): string | undefined {
  const trusted = permissionToolNameTrusted(params);
  if (trusted !== undefined) {
    return trusted;
  }
  const title = params.toolCall?.title;
  return typeof title === "string" && title.length > 0 ? title : undefined;
}

/**
 * The tool name monad is willing to DECIDE on. Only fields the vendor fills
 * in are consulted, never `title`; nothing the model writes reaches this
 * function.
 *
 * Measured against adapter claude-agent-acp 0.117.1 on 2026-12-12 (all 15
 * permission requests of the Unit 1 live probe):
 *
 * 1. `toolCall.name`, the stable ACP field for the tool's programmatic name.
 *    The adapter sets it on every permission request from the vendor's own
 *    tool name (`Write`, `Bash`, `ExitPlanMode`,
 *    `mcp__monad-checks__run_checks`), not from the model's input: a shell
 *    call titled with its whole command line is still named `Bash`. This is
 *    the anchor. A request without it has no trusted name.
 * 2. `toolCall._meta.claudeCode.toolName`. On 0.117.1 a permission request
 *    carries it only for MCP tools (beside `mcpServer`) and sub-agent calls;
 *    built-in tools carry no `_meta` at all. When present it must equal the
 *    anchor.
 * 3. The permission rule adapter 0.70.0 attached to its `allow_always`
 *    option, `option._meta.permission.changes[].targets[]` with
 *    `type: "tool"` (decision record 0006). Gone since 0.71.0 and seen in no
 *    0.117.1 request. Kept only as a cross-check: when present it must name
 *    the anchor too, and it never supplies a name on its own.
 *
 * Default deny: no anchor, a source present but unreadable, two rule targets
 * naming different tools, or any two sources disagreeing all return
 * undefined. Every caller reads undefined as "not a tool monad recognizes",
 * which is the denying direction: isMonadChecksTool returns false, so the
 * request falls through to the mode's own policy (reject in review, forward
 * to a human in fix and interactive), and permissionToolName falls back to
 * the title, which is display only.
 */
export function permissionToolNameTrusted(
  params: RequestPermissionRequest,
): string | undefined {
  const anchor = nameClaim(params.toolCall?.name);
  if (anchor.kind !== "name") {
    return undefined;
  }
  for (const claim of [claudeCodeToolNameClaim(params), permissionRuleNameClaim(params)]) {
    if (claim.kind === "malformed") {
      return undefined;
    }
    if (claim.kind === "name" && claim.name !== anchor.name) {
      return undefined;
    }
  }
  return anchor.name;
}

/**
 * What one vendor field says about a request's tool name: nothing (the field
 * is not there), a name, or something present that monad cannot read as one.
 */
type ToolNameClaim =
  | { kind: "absent" }
  | { kind: "name"; name: string }
  | { kind: "malformed" };

const ABSENT_CLAIM: ToolNameClaim = { kind: "absent" };
const MALFORMED_CLAIM: ToolNameClaim = { kind: "malformed" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A field that should hold a tool name: absent, a non-empty string, or malformed. */
function nameClaim(value: unknown): ToolNameClaim {
  if (value === undefined || value === null) {
    return ABSENT_CLAIM;
  }
  return typeof value === "string" && value.length > 0
    ? { kind: "name", name: value }
    : MALFORMED_CLAIM;
}

/**
 * The request's `toolCall._meta.claudeCode` object. Undefined when there is
 * none; null when something is there but it is not an object.
 */
function claudeCodeMeta(params: RequestPermissionRequest): Record<string, unknown> | null | undefined {
  const meta = params.toolCall?._meta;
  if (meta === undefined || meta === null) {
    return undefined;
  }
  if (!isRecord(meta)) {
    return null;
  }
  const claudeCode = meta.claudeCode;
  if (claudeCode === undefined || claudeCode === null) {
    return undefined;
  }
  return isRecord(claudeCode) ? claudeCode : null;
}

function claudeCodeToolNameClaim(params: RequestPermissionRequest): ToolNameClaim {
  const claudeCode = claudeCodeMeta(params);
  if (claudeCode === null) {
    return MALFORMED_CLAIM;
  }
  return claudeCode === undefined ? ABSENT_CLAIM : nameClaim(claudeCode.toolName);
}

/**
 * What each `type: "tool"` target of the 0.70.0 "always allow" rule metadata
 * says, one claim per target: a name, or malformed when its `toolName` is not
 * a non-empty string.
 *
 * Once an option's `_meta` holds a `permission` key, the whole shape is
 * required: `permission` an object, `changes` (when there) an array of
 * objects, each one's `targets` (when there) an array of objects with a
 * string `type`. Anything else there is one malformed claim, and so is an
 * options entry or an option `_meta` that is not an object: an unreadable
 * rule may name any tool, so it can never count as no rule at all. A target
 * of another type names no tool and claims nothing.
 */
function permissionRuleTargetClaims(params: RequestPermissionRequest): ToolNameClaim[] {
  const claims: ToolNameClaim[] = [];
  for (const option of params.options ?? []) {
    if (!isRecord(option)) {
      claims.push(MALFORMED_CLAIM);
      continue;
    }
    const meta: unknown = option._meta;
    if (meta === undefined || meta === null) {
      continue;
    }
    if (!isRecord(meta)) {
      claims.push(MALFORMED_CLAIM);
      continue;
    }
    if (meta.permission === undefined) {
      continue;
    }
    const changes = isRecord(meta.permission) ? meta.permission.changes : null;
    if (changes === undefined) {
      continue;
    }
    if (!Array.isArray(changes)) {
      claims.push(MALFORMED_CLAIM);
      continue;
    }
    for (const change of changes) {
      const targets: unknown = isRecord(change) ? change.targets : null;
      if (targets === undefined) {
        continue;
      }
      if (!Array.isArray(targets)) {
        claims.push(MALFORMED_CLAIM);
        continue;
      }
      for (const target of targets) {
        if (!isRecord(target) || typeof target.type !== "string") {
          claims.push(MALFORMED_CLAIM);
          continue;
        }
        if (target.type !== "tool") {
          continue;
        }
        const name = target.toolName;
        claims.push(
          typeof name === "string" && name.length > 0 ? { kind: "name", name } : MALFORMED_CLAIM,
        );
      }
    }
  }
  return claims;
}

/**
 * The tool name the 0.70.0 "always allow" rule metadata names, when every
 * rule target in the request agrees on one. A malformed target or two
 * targets naming different tools is malformed rather than a guess.
 */
function permissionRuleNameClaim(params: RequestPermissionRequest): ToolNameClaim {
  let found: string | undefined;
  for (const claim of permissionRuleTargetClaims(params)) {
    if (claim.kind !== "name") {
      return MALFORMED_CLAIM; // monad does not know what this names.
    }
    if (found !== undefined && found !== claim.name) {
      return MALFORMED_CLAIM; // Two tools named: ambiguous, so deny.
    }
    found = claim.name;
  }
  return found === undefined ? ABSENT_CLAIM : { kind: "name", name: found };
}

/**
 * Every tool name the request's vendor fields claim, agreeing or not:
 * toolCall.name, `_meta.claudeCode.toolName`, and each rule target. Also
 * whether any of those fields is there at all, readable or not. These are
 * claims, not identity (permissionToolNameTrusted decides identity), so they
 * may only ever be read in the denying direction.
 */
function toolNameClaims(params: RequestPermissionRequest): { names: string[]; present: boolean } {
  const claims = [
    nameClaim(params.toolCall?.name),
    claudeCodeToolNameClaim(params),
    ...permissionRuleTargetClaims(params),
  ];
  return {
    names: claims.flatMap((claim) => (claim.kind === "name" ? [claim.name] : [])),
    present: claims.some((claim) => claim.kind !== "absent"),
  };
}

/**
 * The name monad gives the checks server it injects into every vendor
 * session's mcpServers (checksMcpServerEntry in packages/backends). If the
 * two ever drift apart, checks calls stop being recognized, which fails
 * closed.
 */
const MONAD_CHECKS_SERVER_NAME = "monad-checks";

/**
 * The `mcpServer.source` claude-agent-acp 0.117.1 reports for a server the
 * ACP client passed in session/new mcpServers (the Agent SDK's `dynamic`
 * tier), measured live for the injected monad-checks. A server from the
 * worktree's `.mcp.json` reports `project`; the user's own servers and
 * plugins report other values.
 */
const INJECTED_MCP_SERVER_SOURCE = "dynamic";

const MONAD_CHECKS_TOOL_PREFIX = `mcp__${MONAD_CHECKS_SERVER_NAME}__`;

/**
 * The complete set of tools the monad-checks MCP server serves. The suffix
 * after the prefix must be one of these: a name monad does not serve is not
 * monad's tool, whoever is claiming it.
 */
const MONAD_CHECKS_TOOL_NAMES = new Set(["run_checks", "list_checks", "check_config", "show_diff"]);

/**
 * Tool call kinds an MCP call can arrive as. The adapter gives every
 * `mcp__server__tool` `kind: "other"` (0.70.0 through `toolInfoFromToolUse`'s
 * default branch, 0.117.1 through its generic reporter); all three live
 * monad-checks permission requests in this machine's event log are `other`,
 * as was the `ping_check` capture in decision record 0006 and every MCP
 * request in the 0.117.1 probe. `fetch`
 * is tolerated so a future adapter that classifies fetch-shaped MCP tools
 * does not break the checks plane; `execute` and `edit` are not, which is
 * what stops a shell call from being mistaken for a checks call.
 */
const MCP_TOOL_CALL_KINDS = new Set(["other", "fetch"]);
/** What the policy of a session in review or fix mode says of a request. */
function verdictOf(params: RequestPermissionRequest, context: PolicySessionContext) {
  const native = context.backendKind === "native";
  return context.mode === "review"
    ? decideReviewPermission(params, { worktree: context.cwd, native, stateDir: context.stateDir })
    : decideFixPermission(params, {
        worktree: context.cwd,
        native,
        stateDir: context.stateDir,
        // Frozen on the record at fix-mode entry, never recomputed from
        // the worktree the agent is editing (decision record 0009).
        // All three fields default to the denying answer.
        trust: context.trust ?? "untrusted",
        execAllowlist: context.execAllowlist ?? [],
        execAllowlistInputsEdited: context.execAllowlistInputsEdited ?? true,
      });
}

/** The by-stamp for a decision a policy made in the given mode. */
function byForMode(
  mode: SessionMode,
): "policy:interactive" | "policy:review" | "policy:fix" {
  if (mode === "review") {
    return "policy:review";
  }
  if (mode === "fix") {
    return "policy:fix";
  }
  return "policy:interactive";
}

/**
 * True only for a call monad can prove is one of its own checks tools. They
 * are allowed ahead of mode dispatch, but for a run in an interactive session
 * that would start a command (askAboutChecks), so identity here has to be
 * trustworthy: four conditions, all of them from the vendor.
 *
 * 1. The kind is one an MCP call actually arrives as. A shell call is
 *    `execute` and can never pass, however it is titled, and a missing kind
 *    (absent, or one the SDK did not recognize) never passes either.
 * 2. The name comes from permissionToolNameTrusted, never from `title`.
 * 3. The suffix after `mcp__monad-checks__` is a tool monad actually serves.
 * 4. The vendor says the call goes to the server monad injected:
 *    `toolCall._meta.claudeCode.mcpServer` is `{ name: "monad-checks",
 *    source: "dynamic" }`.
 *
 * Any of the four failing means this is not a monad tool, and the request
 * falls through to the mode's own policy, which is the denying direction.
 *
 * Why the server matters: the tool name only says which server NAME serves
 * the call, and a name is text someone authored in a config file. A plain
 * interactive session in the user's own directory still loads the user's
 * and the project's MCP servers, so one of them called monad-checks would
 * produce exactly `mcp__monad-checks__run_checks`. The Agent SDK documents
 * `source` as what to key trust on. Measured on 0.117.1: the injected server
 * reports `dynamic`, a worktree `.mcp.json` server reports `project`, and
 * when both are named monad-checks the injected one serves the call and the
 * project one is never contacted. A second ACP-injected server would also
 * report `dynamic`, but monad injects exactly one.
 *
 * When `mcpServer` is absent the answer is no. On 0.117.1 it is present on
 * every MCP permission request (the SDK omits it only for non-MCP tools and
 * on CLIs that predate the field), so a checks-named request without it
 * comes from an adapter or CLI older than the one monad pins, and monad
 * cannot tell which server it would reach. Every session but a plain
 * interactive one opens the vendor with strictMcpConfig, so no other server
 * exists there, but a plain interactive session keeps the user's own
 * servers, and there "probably ours" would be a guess that skips the human.
 * Failing closed costs a rejected run_checks in review (the prompt already
 * carries the checks table) or one keypress in fix and interactive.
 */
export function isMonadChecksTool(params: RequestPermissionRequest): boolean {
  const kind = params.toolCall?.kind;
  if (typeof kind !== "string" || !MCP_TOOL_CALL_KINDS.has(kind)) {
    return false;
  }
  const name = permissionToolNameTrusted(params);
  if (name === undefined || !name.startsWith(MONAD_CHECKS_TOOL_PREFIX)) {
    return false;
  }
  if (!MONAD_CHECKS_TOOL_NAMES.has(name.slice(MONAD_CHECKS_TOOL_PREFIX.length))) {
    return false;
  }
  const server = claudeCodeMeta(params)?.mcpServer;
  return (
    isRecord(server) &&
    server.name === MONAD_CHECKS_SERVER_NAME &&
    server.source === INJECTED_MCP_SERVER_SOURCE
  );
}

/** The one tool of monad-checks that starts programs. */
const RUN_CHECKS_TOOL = `${MONAD_CHECKS_TOOL_PREFIX}run_checks`;

const NATIVE_CHECKS_TOOL_NAMES = new Set(
  [...MONAD_CHECKS_TOOL_NAMES].map((name) => `${MONAD_CHECKS_TOOL_PREFIX}${name}`),
);

/**
 * A checks call in a session the native backend serves. Its toolCall.name and
 * kind come from monad's own tool table, never from model text, so the name is
 * identity here. Only consulted when the record says the session is native,
 * and never for a request carrying vendor metadata, which no native one does.
 */
function isNativeChecksTool(params: RequestPermissionRequest): boolean {
  return (
    params.toolCall?.kind === "other" &&
    params.toolCall._meta == null &&
    permissionRuleTargetClaims(params).length === 0 &&
    NATIVE_CHECKS_TOOL_NAMES.has(permissionToolNameTrusted(params) ?? "")
  );
}

/**
 * The optionIds of ExitPlanMode's "No, keep planning" option, most recent
 * adapter first: "reject" on claude-agent-acp 0.117.1, "plan" on 0.70.0
 * (decision record 0007 fact 2). Either way it is the request's only
 * reject_once option, offered beside allow options that leave plan mode:
 * on 0.117.1 the FIRST option is the allow_once "exit-plan-default", and two
 * allow_always options switch the session to auto or to bypassPermissions.
 * A policy answers with the reject_once option, matched by id and kind,
 * never by position; anything else escalates the session out of read-only.
 */
export const PLAN_MODE_REJECT_OPTION_IDS: readonly string[] = ["reject", "plan"];

/**
 * The vendor's plan mode tools. Approving ExitPlanMode can switch a session
 * to auto or bypassPermissions, so a request any of whose vendor fields names
 * one of these is answered as a mode switch whatever kind it carries and
 * whatever its other fields say. claude-agent-acp 0.117.1 gives both kind
 * switch_mode (tool-calls/reporters/interaction.js).
 */
const PLAN_MODE_TOOL_NAMES = new Set(["ExitPlanMode", "EnterPlanMode"]);

/**
 * The vendor's built-in tools that run commands or write files, by the name
 * claude-agent-acp 0.117.1 puts on toolCall.name, with the one kind it gives
 * each (tool-calls/reporters): its shell tools Bash and PowerShell are
 * execute, its file editors edit. MultiEdit has no reporter of its own (the
 * adapter lists it among its file editors in file-change-audit.js), and
 * NotebookEdit and Monitor, which runs a command and reports its output,
 * arrive as "other" to a client like monad; all three are listed so that no
 * label can make them read-only.
 */
export const VENDOR_MUTATING_TOOL_KINDS: ReadonlyMap<string, string> = new Map([
  ["Bash", "execute"],
  ["PowerShell", "execute"],
  ["Monitor", "execute"],
  ["Write", "edit"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["NotebookEdit", "edit"],
]);

/**
 * The kind the review and fix policies decide a request on. The kind is a
 * label the adapter computes, and the vendor's name fields say which tool is
 * asking. Every one of those fields is evidence, and evidence may only ever
 * make a request less trusted, never more:
 *
 * - any name claim (toolCall.name, `_meta.claudeCode.toolName`, a rule
 *   target) naming a plan mode tool makes the request a mode switch, whatever
 *   its kind says and whatever the other fields say;
 * - any name claim naming a mutating built-in whose own kind is not the
 *   request's kind (read, search or think included) leaves no kind monad
 *   believes, so the request takes the missing-kind path: review rejects it
 *   and fix forwards it to a human;
 * - any name claim at all with no trusted name (permissionToolNameTrusted:
 *   no toolCall.name, an unreadable field, or two fields disagreeing) leaves
 *   no kind monad believes either.
 *
 * Only a request with no name claim at all keeps its own kind, exactly as
 * before names were read here. A trusted name that is neither a plan mode
 * tool nor a mutating built-in on another kind keeps the request's kind too.
 *
 * That is not adapter 0.70.0's shape. A real 0.70.0 request has no
 * toolCall.name but does carry the rule target on its allow_always option
 * naming the tool, so it is of unknown kind here: a Read is rejected in
 * review, and an allowlisted command or an in-worktree edit forwards in fix.
 * monadd does not run that adapter (resolveClaudeAgentBin in
 * packages/backends refuses every version but the pinned one), and every
 * 0.117.1 request carries a toolCall.name.
 *
 * An unknown kind is not always the least trusted answer (fix forwards it,
 * where it rejects a plan approval, a fetch or an edit outside the
 * worktree), so the policies never decide on this kind alone: they take the
 * less trusted of the verdict for this kind and the verdict for the
 * request's own kind (lessTrusted).
 */
function decisionKind(params: RequestPermissionRequest): string | undefined {
  const kind = params.toolCall?.kind ?? undefined;
  const claims = toolNameClaims(params);
  if (claims.names.some((name) => PLAN_MODE_TOOL_NAMES.has(name))) {
    return "switch_mode";
  }
  const contradicted = claims.names.some((name) => {
    const ownKind = VENDOR_MUTATING_TOOL_KINDS.get(name);
    return ownKind !== undefined && ownKind !== kind;
  });
  if (contradicted) {
    return undefined;
  }
  if (!claims.present) {
    return kind;
  }
  return permissionToolNameTrusted(params) === undefined ? undefined : kind;
}

/** How far each verdict trusts a request, least first. */
const VERDICT_TRUST = { reject: 0, forward: 1, allow: 2 } as const;

/**
 * The less trusted of two verdicts: reject, then forward, then allow.
 * Between two rejects, one that prefers the plan reject option wins, so a
 * request of kind switch_mode is answered with that option whatever its
 * names say. Any other tie keeps the first, the decision kind's verdict and
 * its message.
 */
function lessTrusted(first: PolicyVerdict, second: PolicyVerdict): PolicyVerdict {
  if (VERDICT_TRUST[second.kind] !== VERDICT_TRUST[first.kind]) {
    return VERDICT_TRUST[second.kind] < VERDICT_TRUST[first.kind] ? second : first;
  }
  if (first.kind === "reject" && second.kind === "reject" && first.preferOptionIds === undefined) {
    return second.preferOptionIds === undefined ? first : second;
  }
  return first;
}

/**
 * The review policy verdict for one request. Total: review never forwards.
 * Allowed: think, any monad-checks tool, and a read or search inside the
 * review's folder (staysInside), which without `context` is none. This is all
 * that keeps a stranger's pull request from having any file of the computer
 * read into a report that --post publishes: a review has the vendor ask about
 * every read and search (vendorSessionMeta). Everything else
 * is rejected, with a message naming what was blocked so the transcript
 * shows it. A missing kind (absent, or one the SDK's schema did not
 * recognize and replaced with undefined) takes the default branch, the
 * least trusted one: rejected. The kind decided on is decisionKind's: a plan
 * mode tool is a mode switch, and a mutating built-in is never read-only.
 * The request's own kind is a floor: the answer is never more trusting than
 * the one that kind gets.
 */
export function decideReviewPermission(
  params: RequestPermissionRequest,
  context?: ReadContext,
): PolicyVerdict {
  if (isMonadChecksTool(params)) {
    return { kind: "allow" };
  }
  return lessTrusted(
    reviewVerdictFor(decisionKind(params) ?? "other", params, context),
    reviewVerdictFor(params.toolCall?.kind ?? "other", params, context),
  );
}

/** What a read or search is judged by. */
type ReadContext = Pick<FixPolicyContext, "worktree" | "containment" | "native" | "stateDir">;

/**
 * Whether all that a read or search names is surely inside `worktree`, as the
 * OS will resolve it, and spelled as the vendor opens it: what an edit in fix
 * mode has to be. One that names no place is not. monad's own read_file opens
 * the very path that it names, however that is spelled.
 *
 * Nor is a place in monad's own folder (isMonadsOwn), which can lie in the
 * session's, as where that is the home folder. monad's own loop refuses those
 * by itself (locate), but for what it put there for the session.
 */
function staysInside(params: RequestPermissionRequest, { worktree, containment, native, stateDir }: ReadContext): boolean {
  const located = (params.toolCall?.locations ?? []).map(({ path }) => path);
  const searched = searchedBy(params);
  const paths = [...located, ...(searched ?? [])];
  return (
    paths.length > 0 &&
    paths.every(
      (path) =>
        componentsInside(worktree, path, { ...containment, base: worktree }) !== undefined &&
        (native ||
          (vendorOpensAsWritten(path, containment, searched !== undefined) &&
            (stateDir === undefined || !isMonadsOwn(path, { stateDir, cwd: worktree }, containment)))),
    )
  );
}

/**
 * The folders that a call of Claude Code's Grep or Glob searches, by its own
 * input, because the adapter's `locations` leave them out: measured on 0.119.2,
 * a Grep in another folder has none. Undefined for every other call, and "",
 * which is inside of nothing, for what cannot be judged. The vendor offers the
 * two only where a session has no shell. It follows no link below the folder,
 * and a Grep's `glob` only leaves files out. A Glob's pattern can be an absolute
 * one, which begins in the folder before its first wildcard, of which the
 * vendor knows four: a "(" is a letter of a name.
 */
function searchedBy(params: RequestPermissionRequest): string[] | undefined {
  const name = permissionToolNameTrusted(params);
  if (name !== "Grep" && name !== "Glob") {
    return undefined;
  }
  const input = params.toolCall?.rawInput;
  const { path = "", pattern } = isRecord(input) ? input : {};
  if (typeof path !== "string" || typeof pattern !== "string") {
    return [""];
  }
  const folders = [path === "" ? "." : path];
  if (name === "Glob" && /(^|[\\/])\.\.([\\/]|$)/.test(pattern)) {
    folders.push("");
  } else if (name === "Glob" && isAbsolute(pattern)) {
    const plain = pattern.split(/[*?[{]/, 1)[0] ?? "";
    folders.push(plain.slice(0, Math.max(plain.lastIndexOf("/"), plain.lastIndexOf("\\")) + 1));
  }
  return folders;
}

/**
 * Whether a search begins above monad's own folder, and so can show what is in
 * it. In a review the vendor leaves those files out by itself (monadsFolder).
 */
function searchesAbove(params: RequestPermissionRequest, { worktree, containment, stateDir }: ReadContext): boolean {
  return stateDir !== undefined && (searchedBy(params) ?? []).some((path) => isPathInside(resolve(worktree, path), stateDir, containment));
}

function reviewVerdictFor(
  kind: string,
  params: RequestPermissionRequest,
  context: ReadContext | undefined,
): PolicyVerdict {
  switch (kind) {
    case "read":
    case "search":
      return context !== undefined && staysInside(params, context)
        ? { kind: "allow" }
        : {
            kind: "reject",
            message: `a review reads only inside its own folder; ${kind} outside it was blocked by policy:review`,
          };
    case "think":
      return { kind: "allow" };
    case "edit":
    case "delete":
    case "move":
    case "fetch":
      return {
        kind: "reject",
        message: `review mode is read-only; ${kind} was blocked by policy:review`,
      };
    case "execute":
      return {
        kind: "reject",
        message:
          "execute is blocked in review mode; the monad-checks tools (run_checks) are the " +
          "only way to run what may run here. If you need something " +
          "else, say so in your review instead of running it.",
      };
    case "switch_mode":
      // Decision 0007: answer ExitPlanMode with its reject_once option
      // ("reject", or "plan" before adapter 0.71.0). Never auto-approve; the
      // request dangles allow_always options up to bypassPermissions. On
      // 0.117.1 this reject ends the turn "cancelled" with no agent text, and
      // the review playbook asks once more for the report (review.ts).
      return {
        kind: "reject",
        preferOptionIds: PLAN_MODE_REJECT_OPTION_IDS,
        message: "review sessions stay in plan mode; mode switches are blocked by policy:review",
      };
    default: {
      const name = permissionToolName(params) ?? "an unnamed tool";
      return {
        kind: "reject",
        message: `${name} is not allowed in review mode (blocked by policy:review)`,
      };
    }
  }
}

/**
 * Resolves a path lexically first (.. included), then through realpath for
 * the longest existing ancestor, appending the rest as written. NOT a
 * containment check: the kernel resolves `link/..` physically, which this
 * does not, and on win32 it keeps drive-relative and other forms Windows
 * resolves elsewhere. Containment decisions use containment.ts.
 */
export function realpathDeep(path: string): string {
  let prefix = normalize(path);
  let suffix = "";
  for (;;) {
    try {
      const real = realpathSync(prefix);
      return suffix.length > 0 ? join(real, suffix) : real;
    } catch {
      const parent = dirname(prefix);
      if (parent === prefix) {
        return suffix.length > 0 ? join(prefix, suffix) : prefix;
      }
      suffix = suffix.length > 0 ? join(basename(prefix), suffix) : basename(prefix);
      prefix = parent;
    }
  }
}

/** Context the fix policy decides against. */
export interface FixPolicyContext {
  /** The session's worktree (its cwd). Boundary for edit/delete/move. */
  worktree: string;
  /**
   * The platform, path flavor and filesystem calls the boundary is checked
   * with (containment.ts). The real ones when absent; tests inject win32.
   */
  containment?: ContainmentHost;
  /** Whether the session is monad's own loop and not a vendor's agent. */
  native?: boolean;
  /**
   * monad's own folder (monadStateDir), in which no read and no change is allowed but of the session's own part. Without it no place is
   * taken for one there.
   */
  stateDir?: string;
  /**
   * The session's trust level (decision record 0009). Unless it is
   * "trusted", every execute request goes to a human, whatever execAllowlist
   * holds: what an allowlisted command runs is up to the directory it runs
   * in (the scripts' own files, the hooks and config git reads there), and
   * an untrusted session's directory is someone else's.
   */
  trust: TrustLevel;
  /**
   * Execute prefixes a trusted session runs without a human: git status/
   * diff/add/commit/log/show plus the repo's lint/typecheck/test/build
   * scripts.
   *
   * Frozen once at fix-mode entry from a trusted source (the PR base commit)
   * and passed in. It is NEVER recomputed from the worktree mid-session: the
   * worktree is what the agent is editing, so deriving a permission from it
   * lets the agent widen its own permissions (decision record 0009).
   */
  execAllowlist: string[];
  /**
   * True when the session has already been granted an edit to package.json,
   * a lockfile or git metadata (isExecAllowlistInput), or when what a granted
   * edit touched cannot be determined. The frozen allowlist names SCRIPTS,
   * not the command lines they run, so once
   * package.json is writable by the agent `bun run test` no longer means what
   * it meant when the list was frozen. Every execute forwards to the human
   * from that point on, whatever the allowlist says.
   */
  execAllowlistInputsEdited?: boolean;
}

/**
 * The git commands a TRUSTED fix session runs without a human. No other
 * session gets any: there every execute goes to a human, whatever its frozen
 * list holds (FixPolicyContext.trust), and the environment of its vendor
 * keeps the read-only git the vendor runs unasked away from the worktree's
 * hooks, fsmonitor and planted config (vendorGitEnv in packages/backends).
 *
 * These commands can run code out of the worktree. `git commit` runs the
 * user's hooks, and so do `git status` and `git add` (post-index-change). A
 * hook may be a file of the worktree itself (a relative core.hooksPath, as
 * husky v9 sets it) or read what to run from one (the config of a hook
 * manager), and in a directory built like a bare repository git takes the
 * config there, core.fsmonitor included. So in a trusted session code the
 * agent or the pull request wrote can run through git with no human. That is
 * a documented property, not a gap (decision record 0009): the same session
 * runs `bun run test` over files the agent may edit, and the user's own hooks
 * are meant to run on the commits it makes.
 *
 * What the policy still refuses there is what reaches past the worktree. It
 * never allows an edit outside it, nor one of `.git` inside it
 * (GIT_METADATA_NAME): that entry names the git directory, which in a review
 * worktree belongs to the main repository. And a git command that may carry
 * --output forwards (below).
 *
 * On `--no-verify`: monad deliberately does NOT add it implicitly, and cannot.
 * A permission response carries an optionId, nothing else (see
 * RequestPermissionResponse); there is no channel in ACP for answering a
 * permission request with a REWRITTEN command, and the vendor runs the string
 * it already holds. Rewriting would also mean the event log shows one command
 * while another ran, which destroys the property that the transcript is what
 * happened. The agent may pass `--no-verify` itself and it still matches the
 * `git commit` prefix, so the safer spelling is available without monad
 * forging it.
 *
 * `git diff`, `git log` and `git show` take diff options, and one of them
 * writes: `--output=<file>` (or `--output <file>`) puts the output, which the
 * agent shapes freely with --format, in any file it names. That made these
 * reads a write primitive with no human, of `.git`, of package.json (which the
 * allowlist inputs rule never sees, since it is not an edit), and of anything
 * outside the worktree, until R1 Unit 2's verify pass (F1). A git command
 * that may carry it forwards (mayPassGitOutputOption).
 */
const FIX_GIT_ALLOWLIST = ["git status", "git diff", "git add", "git commit", "git log", "git show"];

/**
 * The execute allowlist for a fix session, derived from one package.json:
 * the fixed git prefixes plus `<runner> run <script>` for each of the repo's
 * lint/typecheck/test/build scripts (and the bare `bun test` / `npm test`
 * shorthands when a test script exists).
 *
 * Pass the manifest read from a TRUSTED source. For a review-derived fix
 * session that is `git show <baseSha>:package.json`, the last state a repo
 * maintainer approved; undefined (no manifest, or unparseable) yields the git
 * prefixes alone, which is the safe direction.
 */
export function execAllowlistFromManifest(manifest: string | undefined): string[] {
  const allow = [...FIX_GIT_ALLOWLIST];
  let scripts: Record<string, unknown> = {};
  if (manifest === undefined) {
    return allow;
  }
  try {
    const parsed = JSON.parse(manifest) as { scripts?: Record<string, unknown> };
    scripts = parsed.scripts ?? {};
  } catch {
    return allow;
  }
  for (const name of ["lint", "typecheck", "test", "build"]) {
    if (typeof scripts[name] === "string") {
      for (const runner of ["bun", "npm", "pnpm", "yarn"]) {
        allow.push(`${runner} run ${name}`);
      }
    }
  }
  if (typeof scripts.test === "string") {
    allow.push("bun test", "npm test");
  }
  return allow;
}

/**
 * The allowlist derived from the worktree's own package.json. This is a
 * TRUSTED-ONLY path: the SessionManager uses it as the fallback for an
 * interactive session in a repo the user owns that switched to fix mode, and
 * for nothing else. A review-derived session reads the base commit instead,
 * because its worktree is the PR (decision record 0009).
 */
export function fixExecAllowlist(worktree: string): string[] {
  let manifest: string | undefined;
  try {
    manifest = readSmallFile(join(worktree, "package.json"));
  } catch {
    manifest = undefined;
  }
  return execAllowlistFromManifest(manifest);
}

/**
 * Files that decide what an allowlisted `<runner> run <script>` actually
 * executes: the manifest holding the script bodies, and the lockfiles that
 * decide which dependency code a script pulls in. Matched by basename, so a
 * nested workspace manifest counts too; that is stricter than necessary and
 * deliberately so. Lower case: names are compared after normalizeFileName.
 */
const EXEC_ALLOWLIST_INPUT_FILES = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

/**
 * The git metadata entry of a worktree: a directory in a clone, a file
 * pointing at the real git directory in a `git worktree add` worktree.
 * Whoever writes it decides what every later git command there runs: a
 * gitdir repointed at a directory holding its own config (core.fsmonitor,
 * core.hooksPath) turns an allowlisted `git status` or `git commit` into
 * arbitrary code. So it is an input of the exec allowlist like package.json,
 * and the fix policy never grants an edit of it (decision record 0009).
 */
const GIT_METADATA_NAME = ".git";

/**
 * True when this path is, or may be, one of the files the exec allowlist
 * depends on: package.json or a lockfile by basename, or anything with a
 * `.git` component (GIT_METADATA_NAME). Names are compared the way Windows
 * matches them, on every OS (containment.ts, fileNamesOf): case folded, so
 * `Package.json` counts, which is the same file on a case-insensitive
 * filesystem (macOS and Windows by default); an alternate data stream
 * suffix and trailing dots and spaces removed, which Windows strips; and a
 * name that looks like an 8.3 alias (`PACKAG~1.JSO`, `GIT~1`) compared by
 * the long name realpath gives it, or counted when it does not resolve.
 * Stricter than one filesystem needs, on purpose.
 *
 * A path is also judged by where it resolves now (resolvePhysicalPath): a
 * link named otherwise, or a name the filesystem matches to an input some
 * other way (a custom 8.3 name), counts by its target. And it counts
 * whenever monad cannot place it as the vendor's file tool will open it: a
 * spelling the tool rewrites first (not vendorOpensAsWritten: relative,
 * "~", white space at either end, not NFC), since the tool resolves a
 * relative one against its own cwd and no base is known here, or an
 * absolute one that does not resolve (a dangling link or an unreadable
 * directory on the way). Its target is unknown, like an edit with no
 * locations.
 */
export function isExecAllowlistInput(path: string): boolean {
  return isExecAllowlistInputOn(path, undefined);
}

/** isExecAllowlistInput with containment's host injected (tests). */
function isExecAllowlistInputOn(path: string, host: ContainmentHost | undefined): boolean {
  if (!vendorOpensAsWritten(path, host) || namesAnExecAllowlistInput(fileNamesOf(path, host))) {
    return true;
  }
  const physical = resolvePhysicalPath(path, host);
  return (
    physical === undefined ||
    namesAnExecAllowlistInput(
      physical
        .split(/[\\/]/)
        .filter((name) => name.length > 0)
        .map(normalizeFileName),
    )
  );
}

/** For normalized components (null: an alias that may name anything). */
function namesAnExecAllowlistInput(names: (string | null)[]): boolean {
  // .git anywhere in the path, or a short alias that may be .git's.
  if (names.some((name) => name === null || name === GIT_METADATA_NAME)) {
    return true;
  }
  const name = names.at(-1);
  return typeof name === "string" && EXEC_ALLOWLIST_INPUT_FILES.has(name);
}

/**
 * Reconstructs, from a session's permission events, whether a granted edit
 * has touched a file the exec allowlist depends on. Feed it the session's
 * permission_requested and permission_resolved events in seq order; nothing
 * else in the log is needed, so this holds no state of its own.
 *
 * Default deny in five places: an edit with no locations counts (the target
 * is unknown, so it may have been package.json), a request with no kind
 * counts as an edit whose target is unknown (the SDK's schema replaces a
 * kind it does not recognize with undefined, so it may have been an edit,
 * and what its locations mean is unknown too), a request the policies decide
 * as of unknown kind (decisionKind: a Write labeled read, or a name another
 * vendor field contradicts) counts as an edit when its locations include an
 * allowlist input or are empty, a resolution monad cannot match back to its
 * request counts, and a selected option monad cannot find in the request's
 * options counts. A request labeled as an edit still counts whatever its
 * names say. A pending request does not count, because it has not happened
 * yet. Locations are matched with isExecAllowlistInput; `host` is
 * containment's, injectable for tests.
 */
export function editedExecAllowlistInputs(
  events: { kind: string; payload: unknown }[],
  host?: ContainmentHost,
): boolean {
  const requests: { toolCallId?: string; params: RequestPermissionRequest }[] = [];
  const resolutions = new Map<string, { outcome?: string; optionId?: string }>();
  for (const event of events) {
    if (event.kind === "permission_requested") {
      const params = event.payload as RequestPermissionRequest | null;
      if (params?.toolCall === undefined) {
        continue;
      }
      const toolCallId = params.toolCall.toolCallId;
      requests.push({
        toolCallId: typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined,
        params,
      });
      continue;
    }
    if (event.kind !== "permission_resolved") {
      continue;
    }
    const payload = event.payload as
      | { outcome?: { outcome?: string; optionId?: string }; toolCallId?: string }
      | null
      | undefined;
    const toolCallId = payload?.toolCallId;
    if (typeof toolCallId === "string" && toolCallId.length > 0) {
      resolutions.set(toolCallId, {
        outcome: payload?.outcome?.outcome,
        optionId: payload?.outcome?.optionId,
      });
    }
  }
  for (const { toolCallId, params } of requests) {
    const kindMissing = typeof params.toolCall?.kind !== "string";
    if (!kindMissing && !isEditKind(params) && decisionKind(params) !== undefined) {
      continue;
    }
    const locations = params.toolCall?.locations ?? [];
    const touchesInputs =
      kindMissing ||
      locations.length === 0 ||
      locations.some((location) => isExecAllowlistInputOn(location.path, host));
    if (!touchesInputs) {
      continue;
    }
    if (toolCallId === undefined) {
      return true; // No id to match a resolution by: assume it was granted.
    }
    const resolution = resolutions.get(toolCallId);
    if (!resolution) {
      continue; // Never resolved: still pending, so it has not happened.
    }
    if (resolution.outcome !== "selected") {
      continue; // Cancelled or refused outright.
    }
    const option = params.options.find((entry) => entry.optionId === resolution.optionId);
    if (option === undefined || option.kind.startsWith("allow")) {
      return true; // Granted, or granted-or-not is unknowable: deny.
    }
  }
  return false;
}

function commandFromRawInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === "string") {
    return rawInput;
  }
  if (typeof rawInput === "object" && rawInput !== null) {
    const command = (rawInput as { command?: unknown }).command;
    if (typeof command === "string") {
      return command;
    }
  }
  return undefined;
}

/**
 * Shell syntax that makes a command more than the single program its prefix
 * names: chaining and separators (&& || ; & newline), pipes, redirections,
 * command substitution ($( ` <( ), and subshell/brace grouping. A prefix
 * match cannot vouch for what runs after any of these, so
 * `git commit -m x && git push` must NOT ride in on the `git commit` entry.
 */
const SHELL_CONTROL_CHARS = new Set([";", "&", "|", "<", ">", "`", "(", ")", "{", "}", "\n", "\r"]);

/**
 * True when the command carries shell syntax outside quotes. Quoting is
 * tracked so a conventional-commit subject such as
 * `git commit -m "fix(policy): thing"` stays a single command, while
 * `git commit -m x && git push` does not. Backslash escapes are honored
 * outside single quotes. Substitution (backtick, $(, ${) still counts
 * inside DOUBLE quotes, where a real shell expands it; single quotes
 * suppress everything. Unterminated quoting counts as control syntax, since
 * the real shell would then read further than this scan can model.
 */
export function hasShellControlSyntax(command: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    if (char === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === "`" || (char === "$" && (command[i + 1] === "(" || command[i + 1] === "{"))) {
        return true;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (SHELL_CONTROL_CHARS.has(char)) {
      return true;
    }
    if (char === "$" && (command[i + 1] === "(" || command[i + 1] === "{")) {
      return true;
    }
  }
  return quote !== undefined;
}

/**
 * True only for a single unchained command whose text begins with an
 * allowlist entry. Anything carrying shell control syntax (chaining,
 * separators, pipes, redirections, command substitution, grouping) is never
 * matched here, because a prefix match cannot vouch for what runs after it;
 * the caller forwards those to the attached human instead. That is what
 * keeps `git push` behind a permission prompt however it is spelled,
 * including `git commit -m x && git push`.
 */
/**
 * Git global options that carry no capability of their own, so skipping them
 * cannot turn a safe subcommand into an unsafe one. Deliberately excluded:
 * -c (sets arbitrary config, and core.sshCommand or an alias turns into
 * command execution), -C, --git-dir, --work-tree and --exec-path (all
 * redirect git outside the worktree). A command using any of those does not
 * match the allowlist and forwards to the human, which is the safe default.
 */
const SAFE_GIT_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "--no-replace-objects",
  "--literal-pathspecs",
]);

/**
 * Drops the safe global flags so `git --no-pager diff` matches the `git diff`
 * allowlist entry. Agents reach for --no-pager constantly; without this every
 * one of those reads forwards to a human for no security gain.
 */
function stripSafeGitGlobals(normalized: string): string {
  const parts = normalized.split(" ");
  if (parts[0] !== "git") {
    return normalized;
  }
  let index = 1;
  while (index < parts.length && SAFE_GIT_GLOBAL_FLAGS.has(parts[index] as string)) {
    index += 1;
  }
  return index === 1 ? normalized : ["git", ...parts.slice(index)].join(" ");
}

/**
 * The one tool whose commands the allowlist matcher can read: the vendor's
 * Bash, a POSIX shell (Git Bash on Windows), by its trusted name
 * (permissionToolNameTrusted). hasShellControlSyntax models sh quoting and
 * chaining and nothing else.
 */
const ALLOWLIST_SHELL_TOOL = "Bash";

/** The git option that writes a file the caller names (FIX_GIT_ALLOWLIST). */
const GIT_OUTPUT_OPTION = "--output";

/**
 * True when git may read this word as `--output`: the option itself, with or
 * without `=<file>`, or an abbreviation of it down to `--o`. Git refuses
 * abbreviations of diff options today; counting them costs nothing.
 */
function isGitOutputOption(word: string): boolean {
  const equals = word.indexOf("=");
  const name = equals === -1 ? word : word.slice(0, equals);
  return name.length >= 3 && GIT_OUTPUT_OPTION.startsWith(name);
}

/** True when a word whose literal text starts with `prefix` may expand to one. */
function mayBecomeGitOutputOption(prefix: string): boolean {
  if (GIT_OUTPUT_OPTION.startsWith(prefix)) {
    return true;
  }
  const equals = prefix.indexOf("=");
  return equals !== -1 && isGitOutputOption(prefix.slice(0, equals));
}

/**
 * Unquoted characters that begin an expansion whose words monad does not
 * compute: sh globs, tilde, and zsh's extended glob operators (the vendor's
 * shell may be zsh). Brace expansion and the extended globs that need a
 * parenthesis are already control syntax.
 */
const SHELL_EXPANSION_CHARS = new Set(["*", "?", "[", "~", "^", "#"]);

/**
 * True when some word of a command already free of control syntax
 * (hasShellControlSyntax) may reach git as `--output`, after the shell's quote
 * removal and expansions. Quotes and backslashes are removed the way sh
 * removes them, so `--out''put=.git` is that word. A `$` outside single quotes
 * (a parameter, `$'...'`, `$"..."`) counts wherever it is: its value, and how
 * it splits into words, is the environment's. A glob, tilde or zsh operator
 * counts when the literal text before it may still begin the option: `*` may
 * expand to a file the agent created named `--output=.git`, while `HEAD~1`
 * cannot become an option.
 */
function mayPassGitOutputOption(command: string): boolean {
  let word = "";
  let inWord = false;
  let expanded = false;
  let quote: '"' | "'" | undefined;
  const take = (char: string) => {
    inWord = true;
    if (!expanded) {
      word += char;
    }
  };
  const wordMayBeOption = () => {
    const may = inWord && (expanded ? mayBecomeGitOutputOption(word) : isGitOutputOption(word));
    word = "";
    inWord = false;
    expanded = false;
    return may;
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    const next = command[i + 1];
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
      } else {
        take(char);
      }
      continue;
    }
    if (char === "$") {
      return true;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined;
      } else if (char === "\\" && next !== undefined && '$`"\\'.includes(next)) {
        take(next);
        i += 1;
      } else {
        take(char);
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "\\") {
      if (next !== undefined) {
        take(next);
        i += 1;
      }
    } else if (char === " " || char === "\t") {
      if (wordMayBeOption()) {
        return true;
      }
    } else if (SHELL_EXPANSION_CHARS.has(char)) {
      inWord = true;
      expanded = true;
    } else {
      take(char);
    }
  }
  return wordMayBeOption();
}

function matchesAllowlist(command: string, allowlist: string[]): boolean {
  const normalized = command.trim().replace(/[ \t]+/g, " ");
  if (hasShellControlSyntax(normalized)) {
    return false;
  }
  const candidate = stripSafeGitGlobals(normalized);
  if (candidate.startsWith("git ") && mayPassGitOutputOption(candidate)) {
    return false;
  }
  return allowlist.some(
    (prefix) => candidate === prefix || candidate.startsWith(`${prefix} `),
  );
}

/**
 * The fix policy verdict for one request. Allowed: think, monad-checks
 * tools, a read or search inside the worktree (staysInside; any other
 * forwards), and edit/delete/move whose every location surely
 * resolves inside the worktree as the OS will resolve it (containment.ts;
 * one it cannot place is rejected) and is spelled in the one form the
 * vendor's file tool opens as written (vendorOpensAsWritten: absolute,
 * trimmed, NFC; another spelling inside forwards to the human, since the
 * tool rewrites it first). In a trusted session allowlisted executes run
 * without a human; every other execute (git push included), and in any other
 * session every execute, forwards to the attached human exactly as
 * interactive does, and is held when nobody is attached.
 * An allowlisted prefix only counts on a single unchained command: anything
 * with shell control syntax outside quotes forwards, so `git push` cannot
 * ride in behind `git commit -m x &&`.
 * The allowlist is frozen input, never read from the worktree here, and it
 * stops applying entirely once the session has edited package.json or a
 * lockfile (decision record 0009).
 * A missing kind (absent, or one the SDK's schema did not recognize and
 * replaced with undefined) takes the default branch: it forwards to a human.
 * The kind decided on is decisionKind's: a plan mode tool is a mode switch
 * (rejected), and a mutating built-in carrying another tool's kind forwards.
 * The request's own kind is a floor: the answer is never more trusting than
 * the one that kind gets, so a fetch, an edit outside the worktree and a plan
 * approval stay rejected however they are named.
 */
export function decideFixPermission(
  params: RequestPermissionRequest,
  context: FixPolicyContext,
): PolicyVerdict {
  if (isMonadChecksTool(params)) {
    return { kind: "allow" };
  }
  return lessTrusted(
    fixVerdictFor(decisionKind(params) ?? "other", params, context),
    fixVerdictFor(params.toolCall?.kind ?? "other", params, context),
  );
}

function fixVerdictFor(
  kind: string,
  params: RequestPermissionRequest,
  context: FixPolicyContext,
): PolicyVerdict {
  switch (kind) {
    case "read":
    case "search":
      return staysInside(params, context) && !searchesAbove(params, context) ? { kind: "allow" } : { kind: "forward" };
    case "think":
      return { kind: "allow" };
    case "edit":
    case "delete":
    case "move": {
      const locations = params.toolCall?.locations ?? [];
      if (locations.length === 0) {
        // No locations means the boundary cannot be verified; a human decides.
        return { kind: "forward" };
      }
      // Each location must surely be the worktree or inside it as the OS
      // will resolve it (containment.ts); relative ones are resolved against
      // the worktree, which is the session directory. And the vendor's file
      // tool must open it as written (vendorOpensAsWritten): it trims, expands
      // "~", normalizes to NFC and resolves a relative path against its own
      // cwd first, so for any other spelling where monad placed it is not
      // surely where the write lands. Those go to a human, and so does a
      // place in monad's own folder (isMonadsOwn), which the worktree can
      // hold, as where it is the home folder, unless another location is
      // rejected.
      let forward = false;
      for (const location of locations) {
        const below = componentsInside(context.worktree, location.path, {
          ...context.containment,
          base: context.worktree,
        });
        if (below === undefined) {
          return {
            kind: "reject",
            message:
              `${location.path} resolves outside the session worktree ${context.worktree}; ` +
              `${kind} was blocked by policy:fix`,
          };
        }
        if (below.some((name) => normalizeFileName(name) === GIT_METADATA_NAME)) {
          // Never forwarded either: once granted, the edited metadata decides
          // what the next git command runs, including ones nobody asks about
          // (the vendor's read-only `git status`, monad's own ensureFixBranch).
          return {
            kind: "reject",
            message:
              `${location.path} is git metadata (.git) inside the session worktree; ` +
              `${kind} was blocked by policy:fix`,
          };
        }
        const own = context.stateDir === undefined ? undefined : { stateDir: context.stateDir, cwd: context.worktree };
        if (!vendorOpensAsWritten(location.path, context.containment) || (own !== undefined && isMonadsOwn(location.path, own, context.containment))) {
          forward = true;
        }
      }
      return forward ? { kind: "forward" } : { kind: "allow" };
    }
    case "execute": {
      if (context.trust !== "trusted") {
        // Decided here and not only by what freezeExecAllowlist stores, so a
        // record whose list was frozen before this rule grants nothing.
        return { kind: "forward" };
      }
      if (context.execAllowlistInputsEdited) {
        // package.json or a lockfile has been edited in this session, so the
        // frozen allowlist no longer describes what its entries run. Every
        // execute goes to a human from here (decision record 0009).
        return { kind: "forward" };
      }
      if (permissionToolNameTrusted(params) !== ALLOWLIST_SHELL_TOOL) {
        // The matcher models POSIX sh. PowerShell (which the adapter also
        // reports as execute), cmd.exe, or a shell monad cannot name quote
        // and chain differently: `git status \; git push` is two commands
        // to PowerShell. A human decides those, allowlisted or not.
        return { kind: "forward" };
      }
      const command = commandFromRawInput(params.toolCall?.rawInput);
      if (command !== undefined && matchesAllowlist(command, context.execAllowlist)) {
        return { kind: "allow" };
      }
      return { kind: "forward" };
    }
    case "fetch":
      return { kind: "reject", message: "fetch is blocked in fix mode by policy:fix" };
    case "switch_mode":
      return {
        kind: "reject",
        preferOptionIds: PLAN_MODE_REJECT_OPTION_IDS,
        message: "mode switches are blocked in fix mode by policy:fix",
      };
    default:
      return { kind: "forward" };
  }
}

/**
 * Picks the option a policy verdict maps to. Only allow_once and reject_once
 * are ever selected: every candidate is an option the request offered, of
 * exactly the wanted kind, so neither position nor an id alone can pick
 * anything else. Among those, the first id in preferOptionIds that names one
 * wins (the ExitPlanMode reject option); otherwise the first of the wanted
 * kind. Undefined when the request offers no option of that kind; the caller
 * then cancels rather than escalate.
 */
export function selectPolicyOption(
  options: PermissionOption[],
  want: "allow_once" | "reject_once",
  preferOptionIds: readonly string[] = [],
): PermissionOption | undefined {
  const candidates = options.filter((option) => option.kind === want);
  for (const id of preferOptionIds) {
    const preferred = candidates.find((option) => option.optionId === id);
    if (preferred) {
      return preferred;
    }
  }
  return candidates[0];
}

/** What the mode-aware policy needs to know about a session to decide. */
export interface PolicySessionContext {
  mode: SessionMode;
  /** The session cwd; for review/fix sessions this is the worktree. */
  cwd: string;
  /** monad's own folder (FixPolicyContext.stateDir). Read in review and fix mode. */
  stateDir?: string;
  /** The session's trust level. Absent is read as untrusted: default deny. */
  trust?: TrustLevel;
  /**
   * The fix policy's execute allowlist as frozen on the session record at
   * fix-mode entry (decision record 0009). Absent means no list was frozen,
   * which is read as an empty one: default deny, every execute forwards.
   */
  execAllowlist?: string[];
  /**
   * Whether the session has been granted an edit to package.json or a
   * lockfile (or one whose target is unknown). Absent is read as true, so a
   * context that cannot answer the question forwards executes rather than
   * allowing them.
   */
  execAllowlistInputsEdited?: boolean;
  /**
   * Which kind of backend serves the session, from the record the daemon wrote
   * (never from a request). Absent reads as "vendor": no native rule applies.
   */
  backendKind?: "vendor" | "native";
  /**
   * Set where monad says yes by itself at this moment, once, to whatever is asked (decision record 0018): the number in the
   * log of the message whose answer runs. Read in interactive mode only, and anew after every wait: what makes it so can end
   * at any step, and the next answer has another number (SessionManager.answersItself).
   */
  answersItself?: number;
}

export interface ModeAwarePolicyOptions {
  hooks: PermissionPolicyHooks;
  /** Resolves the session's mode and cwd at decision time (store lookup). */
  resolveContext: (sessionId: SessionId) => PolicySessionContext | undefined;
  /**
   * Runs before the first (and every) granted edit in a fix session; the
   * SessionManager uses it to lazily create the monad/fix/pr-N-sha branch.
   * Failures reject the edit rather than editing a detached worktree.
   */
  beforeEditGrant?: (sessionId: SessionId) => Promise<void>;
  /** For run_checks where checksNeedLeave. Without it a person is asked about that tool as about any other. */
  checks?: ChecksConsent;
}

/** What a run of the checks would start, as a person is shown it, and the project as it was when they were asked. */
export interface ChecksPlan {
  commands: string[];
  project: ProjectState;
}

/** What monad's own checks tool would start, and what a person said yes to. */
export interface ChecksConsent {
  /** What run_checks with these arguments would start now. */
  plan(sessionId: SessionId, args: Record<string, unknown> | undefined): Promise<ChecksPlan>;
  /**
   * Its commands were allowed, once each, for the project as it was. No other may start where checksNeedLeave. `itself`: by
   * monad, because nothing asks in the session, and only as long as that is so.
   */
  allow(sessionId: SessionId, plan: ChecksPlan, itself: boolean): void;
}

/**
 * Whether each command that run_checks starts in a session needs a yes of its own (decision record 0007): what
 * .monad.yml and package.json name there, the agent may just have written. A review, and a fix of an untrusted pull
 * request, start only what decision record 0009 leaves of the rules at the pull request's base.
 */
export function checksNeedLeave({ mode, trust }: { mode: SessionMode; trust?: TrustLevel }): boolean {
  return mode === "interactive" || (mode === "fix" && trust !== "untrusted");
}

/**
 * The daemon's default policy: dispatches on the session's stored mode.
 * interactive forwards to the attached human (M1 behavior), and so does a
 * run of monad's own checks that would start a command there, unless a person
 * chose that nothing asks (answersItself); review decides
 * everything itself; fix decides reads, edits and, in a trusted session,
 * allowlisted executes, a run of the checks that starts nothing else too, and
 * forwards the rest to the human. Every decision
 * lands in the log as permission_resolved with by: policy:review /
 * policy:fix / policy:skip / human.
 */
export class ModeAwarePermissionPolicy implements PermissionPolicy {
  private readonly hooks: PermissionPolicyHooks;
  private readonly resolveContext: ModeAwarePolicyOptions["resolveContext"];
  private readonly beforeEditGrant?: (sessionId: SessionId) => Promise<void>;
  private readonly interactive: InteractivePermissionPolicy;
  private readonly checks?: ChecksConsent;
  /** Questions about the checks that monad is still putting together. A cancel reaches them too. */
  private readonly preparing = new Set<{ sessionId: SessionId; cancelled: boolean }>();

  constructor(options: ModeAwarePolicyOptions) {
    this.hooks = options.hooks;
    this.resolveContext = options.resolveContext;
    this.beforeEditGrant = options.beforeEditGrant;
    this.checks = options.checks;
    this.interactive = new InteractivePermissionPolicy(options.hooks);
  }

  async request(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    client: PermissionClient | undefined,
    signal?: AbortSignal,
    over?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (permissionToolNameTrusted(params) === RUN_CHECKS_TOOL) {
      const context = this.resolveContext(sessionId);
      if (context && checksNeedLeave(context) && isOwnChecksTool(params, context)) {
        return await this.askAboutChecks(sessionId, params, context, client, signal, over);
      }
    }
    const logged = toBeLogged(params);
    const context = this.resolveContext(sessionId);
    const mode = context?.mode ?? "interactive";
    const native = context?.backendKind === "native";
    const own = isOwnChecksTool(params, context);
    const verdict = own || !context || mode === "interactive" ? undefined : verdictOf(params, context);
    let failed: string | undefined;
    if (mode === "fix" && verdict?.kind === "allow" && this.beforeEditGrant && isEditKind(params)) {
      failed = await this.beforeEditGrant(sessionId).then(
        () => undefined,
        (error: unknown) => `could not prepare the fix branch, so the edit was not granted: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Before the request is logged, because nobody can log an answer to it once the session is closed.
      if (over?.aborted) {
        return CANCELLED;
      }
      if (this.resolveContext(sessionId)?.mode !== mode) {
        return await this.request(sessionId, params, client, signal, over); // Switched meanwhile: the new mode decides.
      }
    }
    this.hooks.persistRequested(sessionId, params, logged);
    const by = byForMode(mode);
    if (mode === "interactive" && context?.answersItself !== undefined) {
      return this.respond(sessionId, params, logged, "policy:skip", "allow_once");
    }
    if (own) {
      // Monad's own tools: these start nothing, or need no leave (checksNeedLeave).
      return this.respond(sessionId, params, logged, by, "allow_once");
    }
    if (verdict?.kind === "allow") {
      return failed === undefined
        ? this.respond(sessionId, params, logged, by, "allow_once")
        : this.respond(sessionId, params, logged, by, "reject_once", undefined, failed);
    }
    if (verdict?.kind === "reject") {
      return this.respond(sessionId, params, logged, by, "reject_once", verdict.preferOptionIds, verdict.message);
    }
    // Forwarded, or in interactive mode: a person is asked below.
    if (native && mode === "interactive" && isReadInside(params, context.cwd)) {
      // The native loop asks about every read, a vendor about none in its
      // working directory; asking the human here would tell the two apart.
      return this.respond(sessionId, params, logged, "policy:interactive", "allow_once");
    }
    // It logged the request already, so not through request(), which would again.
    return this.interactive.open(sessionId, params, client, logged, signal);
  }

  /**
   * run_checks where checksNeedLeave. A run that would start anything is a question like that for any other command: it
   * says which commands and where, it can be allowed for once only, and nothing else starts afterwards (ChecksConsent).
   * A run that starts nothing goes on without one, and so does one in fix mode whose every command the fix policy
   * allows the agent's own shell.
   */
  private async askAboutChecks(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    context: PolicySessionContext,
    client: PermissionClient | undefined,
    signal?: AbortSignal,
    over?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const { rawInput } = params.toolCall;
    const preparing = { sessionId, cancelled: false };
    this.preparing.add(preparing);
    let plan: ChecksPlan | undefined;
    try {
      plan = await this.checks?.plan(sessionId, isRecord(rawInput) ? rawInput : undefined);
    } catch {
      // The run fails for the same reason, and tells the agent. It can start nothing: no command was allowed.
      plan = { commands: [], project: new Map() };
    } finally {
      this.preparing.delete(preparing);
    }
    if (over?.aborted) {
      return CANCELLED;
    }
    // As it is now: the look at the commands took a while.
    const now = this.resolveContext(sessionId) ?? context;
    const by = byForMode(now.mode);
    let asked = params;
    if (!plan?.commands.every((command) => isAllowedInFix(command, now))) {
      const text = `in ${context.cwd}:\n${plan?.commands.join("\n") ?? "monad cannot tell which commands"}`;
      asked = {
        ...params,
        options: params.options.filter(({ kind }) => kind === "allow_once" || kind === "reject_once"),
        toolCall: { ...params.toolCall, content: [{ type: "content", content: { type: "text", text } }] },
        _meta: { ...params._meta, [COMMANDS_META_KEY]: text },
      };
    }
    const logged = toBeLogged(asked);
    this.hooks.persistRequested(sessionId, asked, logged);
    if (preparing.cancelled) {
      const meta = metaFor(by, asked, CANCELLED, "cancelled", undefined, logged.seq);
      this.hooks.persistResolved(sessionId, CANCELLED, meta);
      return CANCELLED;
    }
    // Only in the answer in which it was asked: another one can run by now, to a message that was signed for more.
    const skips = now.mode === "interactive" && now.answersItself !== undefined && now.answersItself === context.answersItself;
    const response =
      skips || asked === params
        ? this.respond(sessionId, asked, logged, skips ? "policy:skip" : by, "allow_once")
        : await this.interactive.open(sessionId, asked, client, logged, signal);
    const { outcome } = response;
    if (outcome.outcome === "selected" && asked.options.find(({ optionId }) => optionId === outcome.optionId)?.kind === "allow_once") {
      plan && this.checks?.allow(sessionId, plan, skips);
    }
    return response;
  }

  deliverPending(
    sessionId: SessionId,
    client: PermissionClient,
  ): RequestPermissionRequest[] {
    return this.interactive.deliverPending(sessionId, client);
  }

  pendingRequest(sessionId: SessionId): RequestPermissionRequest | undefined {
    return this.interactive.pendingRequest(sessionId);
  }

  pendingRequests(sessionId: SessionId): RequestPermissionRequest[] {
    return this.interactive.pendingRequests(sessionId);
  }

  openCount(sessionId: SessionId): number {
    return this.interactive.openCount(sessionId);
  }

  questions(): OpenQuestion[] {
    return this.interactive.questions();
  }

  question(key: string): OpenQuestion | undefined {
    return this.interactive.question(key);
  }

  settledQuestion(key: string): SettledQuestion | undefined {
    return this.interactive.settledQuestion(key);
  }

  answer(key: string, optionId: string, by: Answerer): AnswerResult {
    return this.interactive.answer(key, optionId, by);
  }

  cancel(sessionId: SessionId, by?: Answerer | null): void {
    for (const preparing of this.preparing) {
      preparing.cancelled ||= preparing.sessionId === sessionId;
    }
    this.interactive.cancel(sessionId, by);
  }

  private respond(
    sessionId: SessionId,
    params: RequestPermissionRequest,
    logged: LoggedRequest,
    by: "policy:interactive" | "policy:review" | "policy:fix" | "policy:skip",
    want: "allow_once" | "reject_once",
    preferOptionIds?: readonly string[],
    message?: string,
  ): RequestPermissionResponse {
    const option = selectPolicyOption(params.options, want, preferOptionIds);
    // A policy never picks allow_always or reject_always. When the wanted
    // once-kind is not offered at all, cancel the request rather than
    // escalate; the vendor treats cancelled as not granted.
    const response: RequestPermissionResponse = option
      ? { outcome: { outcome: "selected", optionId: option.optionId } }
      : CANCELLED;
    const meta = metaFor(
      by,
      params,
      response,
      option ? message : message ?? "no allow_once/reject_once option was offered",
      undefined,
      logged.seq,
    );
    this.hooks.persistResolved(sessionId, response, meta);
    return response;
  }
}

/** Whether the fix policy would allow a command that the checks start, as plannedCommands words it, in the agent's shell. */
function isAllowedInFix(command: string, { mode, trust, execAllowlist = [], execAllowlistInputsEdited = true }: PolicySessionContext): boolean {
  const [line = ""] = command.split("\n", 1);
  return mode === "fix" && trust === "trusted" && !execAllowlistInputsEdited && matchesAllowlist(line, execAllowlist);
}

/** Whether the call is one of monad's own checks tools, for the kind of backend that the session has. */
function isOwnChecksTool(params: RequestPermissionRequest, context: PolicySessionContext | undefined): boolean {
  return isMonadChecksTool(params) || (context?.backendKind === "native" && isNativeChecksTool(params));
}

function isEditKind(params: RequestPermissionRequest): boolean {
  const kind = params.toolCall?.kind;
  return kind === "edit" || kind === "delete" || kind === "move";
}

/**
 * A read whose every location is surely inside `cwd`, by the containment the
 * fix policy's edit rule uses. No base: a relative location is not resolved.
 */
function isReadInside(params: RequestPermissionRequest, cwd: string): boolean {
  const locations = params.toolCall?.locations ?? [];
  return (
    params.toolCall?.kind === "read" &&
    decisionKind(params) === "read" &&
    locations.length > 0 &&
    locations.every((location) => componentsInside(cwd, location.path) !== undefined)
  );
}
