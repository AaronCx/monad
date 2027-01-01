import {
  type AgentConnection,
  type AgentContext,
  agent,
  methods,
  PROTOCOL_VERSION,
  type PromptRequest,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { idBaseUrlRefusal } from "@aaroncx/backends/native";
import { type AskedQuestion, gatedHarness, pieceOf, type SessionClient, type SessionManager, type SettledQuestion, settledBy } from "@aaroncx/engine";
import type { AcpAgentFactory } from "@aaroncx/engine/transport";
import {
  BACKEND_META_KEY,
  type BackendId,
  BackendIdSchema,
  ERROR_NOTIFICATION_METHOD,
  type ErrorPayload,
  type EventRecord,
  modelInId,
  MODEL_META_KEY,
  ModelIdSchema,
  OPTIONS_NOTIFICATION_METHOD,
  type OptionsChangedPayload,
  parseBackendId,
  PERMISSIONS_NOTIFICATION_METHOD,
  type PermissionsChangedPayload,
  POLICY_META_KEY,
  QUESTION_SETTLED_METHOD,
  type QuestionSettledNotification,
  REPLAY_COUNT_META_KEY,
  SESSION_STATUS_META_KEY,
} from "@aaroncx/protocol";

/**
 * The agent side of the daemon: monadd as an ACP agent toward its own
 * clients (the CLI, editors through acp-stdio, later phones).
 *
 * One agent app instance is built per accepted HTTP connection (the
 * transport's per-connection factory), so each connection owns its own
 * subscriber bookkeeping. Replay ordering leans on that: session/load
 * subscribes and snapshots the log in one synchronous step, then enqueues
 * the replay notifications before control returns to the event loop, so no
 * live event can jump ahead of the replay on this connection's stream.
 */

export interface DaemonAgentDeps {
  manager: SessionManager;
  version: string;
  /** Why no session begins with this backend and model now, for the person at the computer (Harnesses.whyNotReady). */
  whyNotReady?: (backend: BackendId, model?: string) => Promise<string | undefined>;
}

/**
 * One (connection, session) subscriber. Translates engine events into ACP
 * traffic for this connection and serializes every outbound notification
 * through a FIFO chain so replay and live updates keep log order.
 */
class ConnectionSessionClient implements SessionClient {
  private readonly cx: AgentContext;
  private readonly sessionId: string;
  private chain: Promise<void> = Promise.resolve();
  /** The prompt params this connection itself sent, to skip the echo. */
  private ownPrompt: unknown;

  constructor(cx: AgentContext, sessionId: string) {
    this.cx = cx;
    this.sessionId = sessionId;
  }

  markOwnPrompt(params: PromptRequest): void {
    this.ownPrompt = params;
  }

  clearOwnPrompt(params: PromptRequest): void {
    if (this.ownPrompt === params) {
      this.ownPrompt = undefined;
    }
  }

  /** Forwards one session/update notification (payloads stay verbatim). */
  sendUpdate(params: SessionNotification): void {
    this.enqueue(() => this.cx.notify(methods.client.session.update, params));
  }

  /**
   * The same for one of the log, and whether it was one for this client: a piece of what a command prints is not. The end of the
   * command has all of it, and monad's own CLI would write a line for each.
   */
  sendLogged(event: EventRecord): boolean {
    const isPiece = pieceOf(event) !== undefined;
    if (!isPiece) {
      this.sendUpdate(event.payload as SessionNotification);
    }
    return !isPiece;
  }

  /**
   * Renders a logged prompt as user_message_chunk updates, one per content
   * block, exactly like the replay path counts them.
   */
  sendPromptAsUserChunks(params: PromptRequest): void {
    for (const block of params.prompt) {
      this.sendUpdate({
        sessionId: this.sessionId,
        update: { sessionUpdate: "user_message_chunk", content: block },
      });
    }
  }

  /** Forwards an error event on monad's extension notification method. */
  sendError(payload: ErrorPayload): void {
    this.enqueue(() =>
      this.cx.notify(ERROR_NOTIFICATION_METHOD, { ...payload, sessionId: this.sessionId }),
    );
  }

  /** The same for permissions_changed: a phone did that, or monad itself, and nobody at the computer. */
  sendPermissions(payload: PermissionsChangedPayload): void {
    this.enqueue(() => this.cx.notify(PERMISSIONS_NOTIFICATION_METHOD, { ...payload, sessionId: this.sessionId }));
  }

  /** The same for options_changed: what answers from the next message on can have another name. `mark` is that of the replay. */
  sendOptions(payload: OptionsChangedPayload, mark: { replayed?: true } = {}): void {
    this.enqueue(() => this.cx.notify(OPTIONS_NOTIFICATION_METHOD, { ...payload, ...mark, sessionId: this.sessionId }));
  }

  /**
   * Resolves once every notification enqueued so far has been written.
   * The prompt handler awaits this before returning so the prompt response
   * (same session SSE stream) never overtakes the turn's trailing updates.
   */
  flush(): Promise<void> {
    return this.chain;
  }

  onEvent(event: EventRecord): void {
    switch (event.kind) {
      case "update":
        this.sendLogged(event);
        return;
      case "prompt": {
        if (event.payload === this.ownPrompt) {
          // This connection sent the prompt; it does not need the echo.
          this.ownPrompt = undefined;
          return;
        }
        this.sendPromptAsUserChunks(event.payload as PromptRequest);
        return;
      }
      case "error":
        this.sendError(event.payload as ErrorPayload);
        return;
      case "permissions_changed":
        this.sendPermissions(event.payload as PermissionsChangedPayload);
        return;
      case "options_changed":
        this.sendOptions(event.payload as OptionsChangedPayload);
        return;
      default:
        // session_created, permission_*, turn_ended, closed have no live ACP
        // representation toward clients; permission requests go through
        // requestPermission, what became of them through questionSettled,
        // and turn ends ride the prompt response.
        return;
    }
  }

  /** Once somebody else settled it, the client gets `$/cancel_request`, and nothing waits for its answer. */
  requestPermission(params: RequestPermissionRequest, question?: AskedQuestion): Promise<RequestPermissionResponse> {
    return this.cx.request(
      methods.client.session.requestPermission,
      params,
      question && { cancellationSignal: question.signal, stopWaitingOnCancel: true },
    );
  }

  /** Says who settled a question this client was asked: monad's own CLI shows it, any other client ignores it. */
  questionSettled(settled: SettledQuestion): void {
    const { sessionId, key, optionId, message } = settled;
    const news: QuestionSettledNotification = {
      sessionId,
      questionKey: key,
      by: settledBy(settled),
      ...(optionId === undefined ? {} : { optionId }),
      ...(message === undefined ? {} : { message }),
    };
    this.enqueue(() => this.cx.notify(QUESTION_SETTLED_METHOD, news));
  }

  private enqueue(op: () => Promise<void>): void {
    // Dead connections reject; the engine drops this client on close.
    this.chain = this.chain.then(op).catch(() => {});
  }
}

/** Per-connection subscriber bookkeeping, cleaned up when the client drops. */
class DaemonConnection {
  private readonly manager: SessionManager;
  private readonly clients = new Map<string, ConnectionSessionClient>();
  private context?: AgentContext;
  private disposed = false;

  constructor(manager: SessionManager) {
    this.manager = manager;
  }

  bind(connection: AgentConnection): void {
    this.context = connection.client;
    // Settles on graceful DELETE and, via the transport's SSE liveness
    // reaper (which invokes the SDK's DELETE teardown), on abrupt client
    // death too. The same teardown rejects any in-flight requestPermission
    // delegated to this client, so the policy falls to its held path.
    connection.closed.finally(() => this.dispose()).catch(() => {});
  }

  clientFor(sessionId: string): ConnectionSessionClient | undefined {
    return this.clients.get(sessionId);
  }

  /**
   * Subscribes this connection to a session: creates the client, attaches it
   * (atomic snapshot plus live subscription, re-delivering any held
   * permission request), and returns the snapshot for replay.
   */
  subscribe(
    sessionId: string,
    requestContext: AgentContext,
  ): { client: ConnectionSessionClient; events: EventRecord[] } {
    const existing = this.clients.get(sessionId);
    if (existing) {
      this.manager.detach(sessionId, existing);
      this.clients.delete(sessionId);
    }
    const client = new ConnectionSessionClient(this.context ?? requestContext, sessionId);
    const { events } = this.manager.attach(sessionId, client);
    this.clients.set(sessionId, client);
    return { client, events };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const [sessionId, client] of this.clients) {
      this.manager.detach(sessionId, client);
    }
    this.clients.clear();
  }
}

/**
 * The backend a session/new names in its _meta; undefined when it names none. Throws, before anything is
 * stored, on an id monadd does not serve, and on any attempt to choose the session's permission policy.
 */
function requestedBackend(meta: Record<string, unknown> | null | undefined): BackendId | undefined {
  const refuse = (why: string | undefined) => RequestError.invalidParams(undefined, why);
  if (meta?.[POLICY_META_KEY] !== undefined) {
    throw refuse(
      "monadd does not take a permission policy from a client: every session it serves uses the mode-aware policy, and the sandbox policy runs only inside monad exec",
    );
  }
  if (meta?.[BACKEND_META_KEY] === undefined) {
    return undefined;
  }
  const { data: id, error } = BackendIdSchema.safeParse(meta[BACKEND_META_KEY]);
  if (id === undefined) {
    throw refuse(`_meta["${BACKEND_META_KEY}"]: ${error?.issues[0]?.message}`);
  }
  const spec = parseBackendId(id);
  const refusal = spec?.kind === "native" ? idBaseUrlRefusal(spec, process.env) : undefined;
  if (refusal !== undefined) {
    throw refuse(refusal);
  }
  return id;
}

/** The model that a session/new names in its _meta; undefined when it names none. */
function requestedModel(meta: Record<string, unknown> | null | undefined, backend: BackendId | undefined): string | undefined {
  if (meta?.[MODEL_META_KEY] === undefined) {
    return undefined;
  }
  const { data: model } = ModelIdSchema.safeParse(meta[MODEL_META_KEY]);
  if (model === undefined || modelInId(backend ?? "") !== undefined) {
    throw RequestError.invalidParams(undefined, `_meta["${MODEL_META_KEY}"]: ${model === undefined ? "a model's id is expected" : "the id of this backend names its model"}`);
  }
  return model;
}

/**
 * Builds the per-connection agent factory handed to createAcpHttpServer.
 * Initialize shape, verified against SDK 2.15.0: loadSession plus
 * sessionCapabilities.list: {} advertises session/list, both stable ACP v1
 * (see the SDK's dist/v1/schema/types.gen.d.ts, AgentCapabilities and
 * SessionCapabilities).
 */
export function createDaemonAgentFactory(deps: DaemonAgentDeps): AcpAgentFactory {
  return () => {
    const conn = new DaemonConnection(deps.manager);
    return agent({ name: "monadd" })
      .onConnect((connection) => {
        conn.bind(connection);
      })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "monadd", version: deps.version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
        },
      }))
      .onRequest(methods.agent.session.new, async (ctx) => {
        const backend = requestedBackend(ctx.params._meta);
        const model = requestedModel(ctx.params._meta, backend);
        const why = backend && (await deps.whyNotReady?.(backend, model));
        if (why !== undefined) {
          throw new Error(why);
        }
        const { id } = deps.manager.createRecord({ cwd: ctx.params.cwd, backend, model });
        const record = await deps.manager.activate(id).catch(async (error) => {
          if (gatedHarness(backend ?? "") !== undefined || model !== undefined) {
            await deps.manager.close(id, null).catch(() => {}); // As one that a phone began. Every phone would have it as a chat that waits.
          }
          throw error;
        });
        const { client, events } = conn.subscribe(record.id, ctx.client);
        // Updates the backend emitted while starting (the vendor fires an
        // available_commands_update during session/new) are already in the
        // log; deliver them so the creating client sees vendor behavior.
        for (const event of events) {
          if (event.kind === "update") {
            client.sendLogged(event);
          }
        }
        return { sessionId: record.id, _meta: { [BACKEND_META_KEY]: record.backend, ...(model === undefined ? {} : { [MODEL_META_KEY]: model }) } };
      })
      .onRequest(methods.agent.session.load, (ctx) => {
        const sessionId = ctx.params.sessionId;
        // attach() subscribes and snapshots in one synchronous step, and the
        // replay below enqueues before control returns to the event loop, so
        // live events cannot interleave into the replay on this connection.
        const { client, events } = conn.subscribe(sessionId, ctx.client);
        let replayCount = 0;
        for (const event of events) {
          if (event.kind === "update") {
            replayCount += client.sendLogged(event) ? 1 : 0;
          } else if (event.kind === "prompt") {
            const prompt = event.payload as PromptRequest;
            client.sendPromptAsUserChunks(prompt);
            replayCount += prompt.prompt.length;
          } else if (event.kind === "error") {
            // Extension notifications do not count toward the replay
            // divider; clients count session/update notifications only.
            client.sendError(event.payload as ErrorPayload);
          } else if (event.kind === "permissions_changed") {
            client.sendPermissions(event.payload as PermissionsChangedPayload);
          } else if (event.kind === "options_changed") {
            client.sendOptions(event.payload as OptionsChangedPayload, { replayed: true });
          }
        }
        const record = deps.manager.get(sessionId);
        const first = record && (deps.manager.standsIn(record)?.first ?? record);
        return { _meta: { [REPLAY_COUNT_META_KEY]: replayCount, ...(first && { [BACKEND_META_KEY]: first.backend }) } };
      })
      .onRequest(methods.agent.session.list, () => ({
        sessions: deps.manager.list().map((record) => ({
          sessionId: record.id,
          cwd: record.cwd,
          // ACP SessionInfo.title: the derived or manual monad Link title.
          title: record.title ?? null,
          updatedAt: record.updatedAt,
          _meta: { [SESSION_STATUS_META_KEY]: record.status },
        })),
      }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sessionId = ctx.params.sessionId;
        const client = conn.clientFor(sessionId) ?? conn.subscribe(sessionId, ctx.client).client;
        client.markOwnPrompt(ctx.params);
        try {
          return await deps.manager.prompt(sessionId, ctx.params, client);
        } finally {
          client.clearOwnPrompt(ctx.params);
          await client.flush(); // The turn's trailing news first, also when it failed.
        }
      })
      .onNotification(methods.agent.session.cancel, async (ctx) => {
        await deps.manager.cancel(ctx.params.sessionId);
      });
  };
}
