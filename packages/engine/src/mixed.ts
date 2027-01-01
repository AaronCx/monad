import {
  ANSWER_MAX_BYTES,
  MIXED_BACKEND,
  MIXED_ROUTE_UNAVAILABLE,
  MIXED_SESSION_PAGE_SIZE,
  MIXED_TURN_META_KEY,
  type MixedAppConfirmation,
  type MixedDestinationInfo,
  MixedDestinationSchema,
  MixedLastTurnSchema,
  MixedNameSchema,
  type MixedOutgoing,
  MixedOutgoingSchema,
  type MixedPreview,
  type MixedTurnRequest,
  MixedTurnRequestSchema,
  type MixedTurnResult,
  PROMPT_DEVICE_META_KEY,
  type SessionId,
  type SessionRecord,
} from "@aaroncx/protocol";
import { z } from "zod";
import { fitEvent } from "./pages.ts";
import type { Projects } from "./projects.ts";
import type { LoggedEvent, SessionStore } from "./store.ts";
import { textSha256 } from "./writing-tables.ts";

export type MixedAnswer = Pick<MixedTurnResult, "text" | "usage"> & {
  stopReason: "end_turn" | "max_tokens";
};

/** The resolver freezes the named destination before the prompt is recorded or sent. */
export interface MixedDestination {
  info: MixedDestinationInfo;
  prepare(input: MixedOutgoing): (signal: AbortSignal) => Promise<MixedAnswer>;
}

const APPROVAL_TTL_MS = 30_000;
const APPROVAL_LIMIT = 64;
const DEVICE_PREVIEW_LIMIT = 8;
const PREVIEW_TTL_MS = 5 * 60_000;
const ACTIVE_LIMIT = 8;
const DEVICE_ACTIVE_LIMIT = 2;
const EVENT_PAGE = 32;
const ShareableAnswer = z.object({ stopReason: z.literal("end_turn"), text: z.string().min(1).max(24_000) });
// Select these fields only. An interruption must never copy the prompt or other metadata into an error.
const PromptAttribution = z.object({
  _meta: z.object({
    [MIXED_TURN_META_KEY]: z.object({
      destination: MixedNameSchema,
      role: MixedNameSchema,
      backend: z.string().min(1).max(440),
      transport: MixedDestinationSchema.shape.transport.optional(),
      configuredScope: MixedDestinationSchema.shape.configuredScope,
      shareTurn: z.int().positive().optional(),
    }),
  }),
});
const ListedTurn = PromptAttribution.extend({
  stopReason: z.enum(["end_turn", "max_tokens", "cancelled"]).optional(),
});

function lastTurnFields(event: LoggedEvent) {
  if (event.kind === "session_created") return {};
  const parsed = ListedTurn.safeParse(event.payload);
  if (!parsed.success) return {};
  const { destination, backend, role } = parsed.data._meta[MIXED_TURN_META_KEY];
  const outcome = event.kind === "prompt" ? "running" : event.kind === "error" ? "error" : parsed.data.stopReason;
  const item = MixedLastTurnSchema.safeParse({ destination, backend, role, at: event.ts, outcome });
  return item.success ? { lastTurn: item.data } : {};
}

// A second store in this process sees the same runner PID, including for a live turn owned by the first.
const localClaims = new Map<SessionId, number>();

export interface MixedDestinationResolver {
  (name: string): MixedDestination | undefined;
  list(): MixedDestinationInfo[];
}

interface PreparedTurn {
  request: MixedTurnRequest;
  answer: (signal: AbortSignal) => Promise<MixedAnswer>;
  destination: MixedDestinationInfo;
  outgoing: MixedOutgoing;
  afterSeq?: number;
  registration?: string;
}

export interface MixedDevice {
  id: string;
  /** Bound to the credential that authenticated this request, including across daemon handles. */
  isCurrent(): boolean;
}

interface PendingPreview {
  id: SessionId;
  device?: MixedDevice;
  previewSha256?: string;
  prepared: PreparedTurn;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
}

export class MixedSessionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class MixedProjectUnavailable extends MixedSessionError {
  constructor() {
    super(404, "the mixed session's registered project is unavailable");
  }
}

export class MixedRouteUnavailable extends MixedSessionError {
  constructor() {
    super(503, MIXED_ROUTE_UNAVAILABLE);
  }
}

/** A call that gave no answer. The reason is one of monad's own sentences, never an endpoint's words. */
export class MixedDestinationFailed extends MixedSessionError {
  constructor(readonly reason: string) {
    super(502, `mixed destination failed: ${reason}`);
  }
}

interface MixedSessionOptions {
  projects?: Pick<Projects, "usableById">;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
  /** A turn began, which `turns` counts by then. */
  onTurn?: () => void;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // An inspection failure other than "no such process" gives no permission to take its turn.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Workspace-free sessions. Only the dedicated app routes can read a device's own mixed sessions. */
export class MixedSessions {
  private readonly active = new Map<SessionId, { seq: number; device?: string; abort: AbortController; done: Promise<MixedTurnResult> }>();
  /** How many turns run. */
  get turns(): number {
    return this.active.size;
  }
  private readonly approvals = new Map<string, {
    sessionId: SessionId;
    digest: string;
    expires: number;
    prepared: PreparedTurn;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly previews = new Map<string, PendingPreview>();
  private stopping = false;
  private readonly pid: number;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly now: () => number;

  constructor(
    private readonly store: SessionStore,
    private readonly resolve: MixedDestinationResolver,
    private readonly options: MixedSessionOptions = {},
  ) {
    this.pid = options.pid ?? process.pid;
    this.isProcessAlive = options.isProcessAlive ?? processAlive;
    this.now = options.now ?? (() => performance.now());
    if (!store.mixed) throw new Error("mixed sessions need a separate database");
  }

  start(device?: string, projectId?: string): SessionRecord {
    this.requireOpen();
    if (projectId !== undefined && !this.registered(projectId)) throw new MixedProjectUnavailable();
    const now = new Date().toISOString();
    const record: SessionRecord = {
      id: Bun.randomUUIDv7(),
      cwd: "",
      backend: MIXED_BACKEND,
      mode: "interactive",
      status: "idle",
      trust: "untrusted",
      createdAt: now,
      updatedAt: now,
    };
    this.store.createMixed(record, device, projectId);
    return record;
  }

  /** Only the registered id is stored here. Never put the folder or its contents in a turn. */
  private registered(projectId: string) {
    try {
      const project = this.options.projects?.usableById(projectId);
      if (project?.id === projectId) return { name: project.name, addedAt: project.addedAt };
    } catch {
      // A registry failure cannot authorize a new send. The transcript stays readable.
    }
    return undefined;
  }

  private projectFields(id: string | null | undefined) {
    if (!id) return {};
    const project = this.registered(id);
    return { project: { id, name: project?.name, available: project !== undefined } };
  }

  private registration(id: SessionId): string | undefined {
    const projectId = this.store.mixedProject(id);
    if (projectId === undefined) return undefined;
    const project = this.registered(projectId);
    if (!project) throw new MixedProjectUnavailable();
    return project.addedAt;
  }

  private snapshot<T>(id: SessionId, device: string | undefined, readEvents: () => T) {
    this.record(id, device);
    this.recoverSession(id);
    const project = this.projectFields(this.store.mixedProject(id));
    // A reader that sees an idle session stops following it. Never pair that status with a
    // prompt another process started between the status read and the log read.
    return this.store.writing.atomically(() => {
      const { status } = this.record(id, device);
      const activePrompt = status === "running" ? this.active.get(id)?.seq : undefined;
      const session = { id, status, ...(activePrompt !== undefined && { activePrompt }), ...project };
      return { session, events: readEvents() };
    });
  }

  show(id: SessionId) {
    return this.snapshot(id, undefined, () => this.store.replay(id));
  }

  hostSessions(before = "~") {
    const page = this.store.mixedForHost(before, MIXED_SESSION_PAGE_SIZE + 1);
    return this.sessionPage(page, true);
  }

  appSessions(device: string, before = "~") {
    const page = this.store.mixedByDevice(device, before, MIXED_SESSION_PAGE_SIZE + 1);
    return this.sessionPage(page, false);
  }

  private sessionPage(page: ReturnType<SessionStore["mixedByDevice"]>, host: boolean) {
    const fields = new Map<string, ReturnType<MixedSessions["projectFields"]>>();
    const sessions = page.slice(0, MIXED_SESSION_PAGE_SIZE).map(({ id, createdAt, projectId }) => {
      this.recoverSession(id);
      const activity = this.store.mixedActivity(id);
      if (projectId && !fields.has(projectId)) fields.set(projectId, this.projectFields(projectId));
      const activePrompt = activity?.status === "running" ? this.active.get(id)?.seq : undefined;
      return {
        id, createdAt,
        ...(host && { status: activity?.status ?? this.record(id).status }),
        ...(host && activePrompt !== undefined && { activePrompt }),
        ...(projectId && fields.get(projectId)),
        ...(activity && lastTurnFields(activity.event)),
      };
    });
    return { sessions, before: page.length > MIXED_SESSION_PAGE_SIZE ? sessions.at(-1)?.id : undefined };
  }

  appEvents(id: SessionId, device: string, before = Number.MAX_SAFE_INTEGER, after?: number) {
    const { session, events: page } = this.snapshot(id, device, () => after === undefined
      ? this.store.eventsBefore(id, before, EVENT_PAGE + 1)
      : this.store.eventsAfter(id, after, Number.MAX_SAFE_INTEGER, EVENT_PAGE + 1));
    // The phone takes no larger answer: the page ends before the event with which it would be one.
    const room = ANSWER_MAX_BYTES - Buffer.byteLength(JSON.stringify({ session, events: [], nextAfter: Number.MAX_SAFE_INTEGER }));
    let held = 0;
    const events: LoggedEvent[] = [];
    for (const row of page.slice(0, EVENT_PAGE)) {
      const { event, bytes } = fitEvent(row.kind === "session_created" ? { ...row, payload: { id } } : row, room);
      held += bytes;
      if (held > room) break;
      events.push(event);
    }
    const cursor = page.length > events.length ? events.at(-1)?.seq : undefined;
    if (after === undefined) events.reverse();
    return {
      session,
      events,
      before: after === undefined ? cursor : undefined,
      nextAfter: after === undefined ? undefined : cursor,
    };
  }

  /** Issue a short-lived, in-memory grant for one chosen answer and one immutable destination. */
  prepareShare(id: SessionId, request: MixedTurnRequest): { approval: string } {
    this.requireOpen();
    this.record(id);
    const parsed = MixedTurnRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.shareTurn === undefined) {
      throw new MixedSessionError(400, "invalid mixed share");
    }
    const prepared = this.preparePreview(id, parsed.data);
    const now = this.now();
    for (const [key, approval] of this.approvals) {
      if (approval.expires <= now) {
        this.dropApproval(key);
      }
    }
    if (this.approvals.size >= APPROVAL_LIMIT) {
      throw new MixedSessionError(429, "too many pending mixed shares");
    }
    const approval = crypto.randomUUID();
    const timer = setTimeout(() => this.dropApproval(approval), APPROVAL_TTL_MS);
    timer.unref();
    this.approvals.set(approval, {
      sessionId: id,
      digest: this.approvalDigest(id, parsed.data),
      expires: now + APPROVAL_TTL_MS,
      prepared,
      timer,
    });
    return { approval };
  }

  /** Capture the same prepared sender previewed to the client, without starting a turn. */
  preview(id: SessionId, input: MixedTurnRequest, device?: MixedDevice): MixedPreview {
    this.requireOpen();
    this.record(id, device?.id);
    const parsed = MixedTurnRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new MixedSessionError(400, "invalid mixed turn");
    }
    const owned = [...this.previews].filter(([, preview]) => preview.device?.id === device?.id);
    const previous = owned.find(([, preview]) => preview.id === id);
    if (!previous && (this.previews.size >= APPROVAL_LIMIT || (device !== undefined && owned.length >= DEVICE_PREVIEW_LIMIT))) {
      throw new MixedSessionError(429, "too many pending mixed previews");
    }
    const prepared = this.preparePreview(id, parsed.data);
    if (previous) this.dropPreview(previous[0]);
    const confirmation = crypto.randomUUID();
    const timer = setTimeout(() => this.dropPreview(confirmation), PREVIEW_TTL_MS);
    timer.unref();
    const preview = {
      confirmation,
      expiresInMs: PREVIEW_TTL_MS,
      destination: { ...prepared.destination },
      outgoing: { ...prepared.outgoing },
      shareTurn: parsed.data.shareTurn,
    };
    // All fields are well-formed Unicode. The app sends this JSON unchanged, without a trailing newline.
    const previewSha256 = device === undefined ? undefined : textSha256(JSON.stringify(preview));
    this.previews.set(confirmation, { id, device, previewSha256, prepared, expires: this.now() + PREVIEW_TTL_MS, timer });
    return preview;
  }

  async confirm(id: SessionId, confirmation: string): Promise<MixedTurnResult> {
    return this.beginConfirmed(id, confirmation).done;
  }

  beginConfirmed(id: SessionId, confirmation: string) {
    return this.launch(id, this.claimPreview(id, confirmation));
  }

  /** Accept a signed app turn without making the phone hold the connection open during inference. */
  confirmForDevice(id: SessionId, proof: MixedAppConfirmation, device: MixedDevice): { promptSeq: number } {
    const prepared = this.claimPreview(id, proof.confirmation, device, proof.previewSha256);
    const { seq, done } = this.launch(id, prepared, device);
    void done.catch(() => {}); // The result is in the log, including destination failures.
    return { promptSeq: seq };
  }

  private claimPreview(id: SessionId, confirmation: string, device?: MixedDevice, previewSha256?: string): PreparedTurn {
    this.requireOpen();
    this.record(id, device?.id);
    const preview = this.previews.get(confirmation);
    if (!preview || preview.id !== id || preview.device?.id !== device?.id || preview.previewSha256 !== previewSha256 || preview.expires <= this.now()) {
      throw new MixedSessionError(400, "mixed preview is missing, expired or does not match");
    }
    if (device && (!preview.device?.isCurrent() || !device.isCurrent())) {
      this.dropPreview(confirmation);
      throw new MixedSessionError(400, "mixed preview belongs to an earlier pairing");
    }
    this.requireCapacity(device?.id);
    this.dropPreview(confirmation);
    return preview.prepared;
  }

  private dropPreview(confirmation: string): void {
    const preview = this.previews.get(confirmation);
    if (preview) {
      clearTimeout(preview.timer);
      this.previews.delete(confirmation);
    }
  }

  private dropApproval(token: string): void {
    const approval = this.approvals.get(token);
    if (approval) {
      clearTimeout(approval.timer);
      this.approvals.delete(token);
    }
  }

  private invalidateGrants(id: SessionId): void {
    for (const [key, approval] of this.approvals) {
      if (approval.sessionId === id) {
        this.dropApproval(key);
      }
    }
    for (const [key, preview] of this.previews) {
      if (preview.id === id) {
        this.dropPreview(key);
      }
    }
  }

  private latestEvent(id: SessionId): number {
    return this.store.eventsBefore(id, Number.MAX_SAFE_INTEGER, 1)[0]?.seq ?? 0;
  }

  private preparePreview(id: SessionId, request: MixedTurnRequest): PreparedTurn {
    this.recoverSession(id);
    const afterSeq = this.latestEvent(id);
    if (this.record(id).status !== "idle" || this.active.has(id)) {
      throw new MixedSessionError(409, "the mixed session is busy");
    }
    return { ...this.prepare(id, request, this.destination(request.destination)), afterSeq };
  }

  private prepare(id: SessionId, request: MixedTurnRequest, target: MixedDestination): PreparedTurn {
    const registration = this.registration(id);
    const { role, text, context, shareTurn } = request;
    const outgoing: MixedOutgoing = {
      role,
      instruction: text,
      selectedContext: shareTurn === undefined ? context : this.sharedAnswer(id, shareTurn),
    };
    if (!MixedOutgoingSchema.safeParse(outgoing).success) {
      throw new MixedSessionError(400, "mixed context cannot be previewed or shared exactly");
    }
    return { request, outgoing, destination: { ...target.info }, answer: target.prepare(outgoing), registration };
  }

  async turn(id: SessionId, request: MixedTurnRequest, approval?: string): Promise<MixedTurnResult> {
    return this.beginTurn(id, request, approval).done;
  }

  /** The sequence is available only after the write claim and its prompt have committed. */
  beginTurn(id: SessionId, request: MixedTurnRequest, approval?: string) {
    this.requireOpen();
    this.record(id);
    const parsed = MixedTurnRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new MixedSessionError(400, "invalid mixed turn");
    }
    this.recoverSession(id);
    const { destination, shareTurn } = parsed.data;
    if (shareTurn === undefined && approval !== undefined) {
      throw new MixedSessionError(400, "mixed share approval requires a shared turn");
    }
    const prepared = shareTurn === undefined
      ? this.prepare(id, parsed.data, this.destination(destination))
      : this.consumeApproval(id, parsed.data, approval);
    return this.launch(id, prepared);
  }

  private launch(id: SessionId, prepared: PreparedTurn, caller?: MixedDevice) {
    const device = caller?.id;
    if (this.active.has(id)) {
      throw new MixedSessionError(409, "a mixed turn is already in flight");
    }
    if (this.registration(id) !== prepared.registration) throw new MixedProjectUnavailable();
    this.requireCapacity(device);
    const { destination, role, text, context, shareTurn } = prepared.request;
    const { backend, transport, configuredScope } = prepared.destination;
    const attribution = { destination, role, backend, transport, configuredScope };
    const meta = { [MIXED_TURN_META_KEY]: { ...attribution, shareTurn }, [PROMPT_DEVICE_META_KEY]: device };
    const prompt = [{ type: "text", text }];
    if (context !== undefined) {
      prompt.push({ type: "text", text: context });
    }
    const started = this.store.append(id, "prompt", { sessionId: id, prompt, _meta: meta }, () => {
      if (!this.store.transitionTurn(id, null, this.pid)) {
        throw new MixedSessionError(409, "the mixed session is busy");
      }
      if (prepared.afterSeq !== undefined && prepared.afterSeq !== this.latestEvent(id)) {
        throw new MixedSessionError(409, "the mixed session changed since preview");
      }
    });

    this.invalidateGrants(id);
    const completedMeta = { [MIXED_TURN_META_KEY]: { ...attribution, shareTurn, promptSeq: started.seq } };
    const abort = new AbortController();
    // Another daemon can revoke a device without notifying this process.
    const checkPairing = () => {
      if (!caller || abort.signal.aborted) return;
      try {
        if (caller.isCurrent()) return;
      } catch {
        // A failed check cannot authorize a new send or a shareable result.
      }
      abort.abort();
    };
    // Register ownership before invoking a destination, even if it settles synchronously.
    const done = Promise.resolve().then(async (): Promise<MixedTurnResult> => {
      let answer: Omit<MixedTurnResult, "turnId">;
      try {
        checkPairing();
        abort.signal.throwIfAborted();
        if (this.registration(id) !== prepared.registration) throw new MixedProjectUnavailable();
        const result = await prepared.answer(abort.signal);
        checkPairing();
        abort.signal.throwIfAborted();
        answer = { ...result, ...attribution };
      } catch (error) {
        checkPairing();
        if (!abort.signal.aborted) {
          if (
            error instanceof MixedProjectUnavailable || error instanceof MixedRouteUnavailable ||
            error instanceof MixedDestinationFailed
          ) {
            this.finish(id, started.seq, "error", { message: error.message, _meta: completedMeta });
            throw error;
          }
          const message = "mixed destination failed";
          this.finish(id, started.seq, "error", { message, _meta: completedMeta });
          throw new MixedSessionError(502, message);
        }
        answer = { ...attribution, stopReason: "cancelled" };
      }
      const turnId = this.finish(id, started.seq, "turn_ended", {
        stopReason: answer.stopReason,
        text: answer.text,
        usage: answer.usage,
        _meta: completedMeta,
      });
      return { ...answer, turnId };
    }).finally(() => {
      this.active.delete(id);
      if (localClaims.get(id) === started.seq) localClaims.delete(id);
    });
    localClaims.set(id, started.seq);
    this.active.set(id, { seq: started.seq, device, abort, done });
    this.options.onTurn?.();
    return { seq: started.seq, done };
  }

  cancelForDevice(id: SessionId, promptSeq: number, device: string): void {
    this.record(id, device);
    this.cancel(id, promptSeq);
  }

  revokeDevice(device: string): void {
    for (const [key, preview] of this.previews) {
      if (preview.device?.id === device) this.dropPreview(key);
    }
    for (const turn of this.active.values()) {
      if (turn.device === device) turn.abort.abort();
    }
  }

  cancel(id: SessionId, promptSeq?: number): void {
    this.record(id);
    const turn = this.active.get(id);
    if (promptSeq !== undefined && turn?.seq !== promptSeq) {
      throw new MixedSessionError(409, "that mixed turn is no longer active");
    }
    this.invalidateGrants(id);
    if (turn) {
      turn.abort.abort();
      return;
    }
    this.recoverSession(id);
    this.store.append(id, "mixed_cancelled", null, () => {
      if (!this.store.transitionTurn(id, null, null)) {
        throw new MixedSessionError(409, "the mixed turn belongs to another runner");
      }
    });
  }

  /** An interrupted turn never goes back out. A second live daemon keeps its claim. */
  recover(): void {
    for (const record of this.store.list()) {
      if (record.backend === MIXED_BACKEND) this.recoverSession(record.id);
    }
  }

  private recoverSession(id: SessionId): void {
    const runner = this.store.writing.runner(id);
    if (runner === undefined || localClaims.has(id) || (runner !== this.pid && this.isProcessAlive(runner))) {
      return;
    }
    const [last] = this.store.eventsBefore(id, Number.MAX_SAFE_INTEGER, 1);
    const parsed = last?.kind === "prompt" ? PromptAttribution.safeParse(last.payload) : undefined;
    const meta = parsed?.success && last ? {
      [MIXED_TURN_META_KEY]: { ...parsed.data._meta[MIXED_TURN_META_KEY], promptSeq: last.seq },
    } : undefined;
    try {
      // Nobody knows any more how far its call had come.
      this.store.append(id, "error", { message: "mixed turn interrupted; the endpoint may have the text", _meta: meta }, () => {
        if (!this.store.transitionTurn(id, runner, null) || this.latestEvent(id) !== (last?.seq ?? 0)) {
          throw new MixedSessionError(409, "the mixed session changed during recovery");
        }
      });
      this.invalidateGrants(id);
    } catch (error) {
      if (!(error instanceof MixedSessionError)) {
        throw error;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const approval of this.approvals.keys()) this.dropApproval(approval);
    for (const confirmation of this.previews.keys()) this.dropPreview(confirmation);
    for (const { abort } of this.active.values()) {
      abort.abort();
    }
    await Promise.allSettled([...this.active.values()].map(({ done }) => done));
  }

  private destination(name: string): MixedDestination {
    const target = this.resolve(name);
    if (!target) {
      throw new MixedSessionError(400, "unknown mixed destination");
    }
    return target;
  }

  private approvalDigest(id: SessionId, request: MixedTurnRequest): string {
    const { destination, role, text, shareTurn } = request;
    return textSha256(JSON.stringify([id, destination, role, text, shareTurn]));
  }

  private consumeApproval(id: SessionId, request: MixedTurnRequest, token: string | undefined): PreparedTurn {
    const grant = token === undefined ? undefined : this.approvals.get(token);
    if (token === undefined || !grant || grant.expires <= this.now() || grant.digest !== this.approvalDigest(id, request)) {
      throw new MixedSessionError(400, "mixed share approval is missing, expired or does not match");
    }
    // There is no await before the durable claim. A restart or a different daemon has no grant to consume.
    this.dropApproval(token);
    return grant.prepared;
  }

  private sharedAnswer(id: SessionId, seq: number): string {
    const [event] = this.store.eventsAfter(id, seq - 1, seq, 1);
    const answer = ShareableAnswer.safeParse(event?.payload);
    if (event?.kind !== "turn_ended" || !answer.success) {
      throw new MixedSessionError(400, "share-turn must name a successful answer in this session");
    }
    return answer.data.text;
  }

  private finish(id: SessionId, promptSeq: number, kind: "error" | "turn_ended", payload: unknown): number {
    const event = this.store.append(id, kind, payload, () => {
      if (!this.store.transitionTurn(id, this.pid, null) || this.latestEvent(id) !== promptSeq) {
        throw new MixedSessionError(409, "mixed turn ownership changed");
      }
    });
    return event.seq;
  }

  private requireCapacity(device?: string): void {
    let deviceTurns = 0;
    if (device !== undefined) {
      for (const active of this.active.values()) {
        if (device === active.device) deviceTurns++;
      }
    }
    if (this.active.size >= ACTIVE_LIMIT || deviceTurns >= DEVICE_ACTIVE_LIMIT) {
      throw new MixedSessionError(429, "too many active mixed turns");
    }
  }

  private record(id: SessionId, device?: string): SessionRecord {
    const record = this.store.get(id);
    if (record?.backend !== MIXED_BACKEND || (device !== undefined && this.store.mixedDevice(id) !== device)) {
      throw new MixedSessionError(404, "no such mixed session");
    }
    return record;
  }

  private requireOpen(): void {
    if (this.stopping) {
      throw new MixedSessionError(503, "monadd is shutting down");
    }
  }
}
