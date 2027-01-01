import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MixedDestinationFailed,
  MixedRouteUnavailable,
  MixedSessionError,
  type MixedSessions,
  oneLine,
  onlyTalks,
  runReviewPlaybook,
  type SessionManager,
  SessionWriteError,
} from "@aaroncx/engine";
import {
  type AwakeResponse,
  type DaemonStatus,
  type GoBackResponse,
  type HarnessEntry,
  type ListHarnessesResponse,
  type ListSessionsResponse,
  type MixedDestinationInfo,
  type MixedTurnStreamLine,
  type MixedUnavailable,
  EmptyBodySchema,
  MIXED_STREAM_TYPE,
  MixedCancelSchema,
  MixedConfirmationSchema,
  MixedProjectStartSchema,
  MixedSessionsQuerySchema,
  MixedTurnRequestSchema,
  MixedTurnSubmissionSchema,
  PutAwakeRequestSchema,
  ReviewRequestSchema,
  type ReviewStreamLine,
  type SessionId,
  SessionIdSchema,
  SetModeRequestSchema,
  type SetModeResponse,
  SetPermissionsRequestSchema,
  type SetPermissionsResponse,
  type Unasked,
  UpdateSessionRequestSchema,
  type UpdateSessionResponse,
} from "@aaroncx/protocol";
import type { Awake } from "./awake.ts";

/**
 * The control API: plain JSON beside ACP for what the protocol does not
 * cover (cross-repo session listing, daemon introspection, the review
 * playbook, mode switches, the way back to a session's first AI, session
 * titles, whether the computer stays awake, shutdown). Runs behind the same bearer check as /acp; the
 * transport wrapper calls this only for authenticated non-ACP paths.
 */

export interface ControlDeps {
  manager: SessionManager;
  mixed?: () => MixedSessions;
  /** How many mixed turns run, without opening what mixed sessions need. */
  mixedTurns?: () => number;
  mixedDestinations?: () => MixedDestinationInfo[];
  /** The aliases that cannot be used, each with its reason. Never for a phone. */
  mixedUnavailable?: () => MixedUnavailable[];
  /** The list of harnesses after a new look at each (harnesses.ts). */
  harnesses?: () => Promise<HarnessEntry[]>;
  /** Has a session ask a person again (AppDoor.askAgain). False when it asked already. */
  askAgain?: (id: SessionId) => boolean;
  /** Whether monadd keeps the computer awake, and when it does (awake.ts). */
  awake?: Pick<Awake, "now" | "set" | "reviewBegins">;
  version: string;
  startedAt: Date;
  /** Starts the daemon's graceful shutdown (main.ts). Must not throw. */
  requestShutdown: (reason: string) => void;
}

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  // codeql[js/stack-trace-exposure]: error text reaching here has been through
  // errorMessage (first line only, no stack frames, length capped), and this
  // server is loopback-only behind a bearer token, serving the same user who
  // ran the command. Reporting why a review failed is the point of the reply.
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * The diagnostic monad shows the caller for a failed control request. The
 * control API is loopback-only behind a bearer token and its only client is
 * the user's own CLI, so the failure reason IS the product: "git fetch
 * origin main failed: ..." is what the user needs to see. What is never
 * shown is anything past it, so this keeps the first line only, drops any
 * line that looks like a stack frame, and caps the length. An Error's stack
 * is never read.
 */
function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split("\n", 1)[0] ?? "";
  const cleaned = /^\s*at\s/.test(firstLine) ? "request failed" : firstLine.trim();
  return (cleaned || "request failed").slice(0, 500);
}

/**
 * POST /v1/review: runs the review playbook and streams ndjson, one line
 * per appended event as it happens, then exactly one result (or error)
 * line. The CLI renders events live and reads the verdict off the result.
 */
async function handleReview(
  deps: ControlDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `unreadable body: ${errorMessage(error)}` });
    return;
  }
  const parsed = ReviewRequestSchema.safeParse(body);
  if (!parsed.success) {
    sendJson(res, 400, { error: `invalid review request: ${parsed.error.message}` });
    return;
  }
  const why = onlyTalks(parsed.data.backend ?? "claude-acp");
  if (why !== undefined) {
    sendJson(res, 400, { error: why });
    return;
  }
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  const writeLine = (line: ReviewStreamLine) => {
    res.write(`${JSON.stringify(line)}\n`);
  };
  const isInTurn = deps.awake?.reviewBegins();
  try {
    const result = await runReviewPlaybook(deps.manager, {
      repoRoot: parsed.data.repoRoot,
      pr: parsed.data.pr,
      full: parsed.data.full,
      noInstall: parsed.data.noInstall,
      trust: parsed.data.trust,
      install: parsed.data.install,
      onEvent: (event) => {
        writeLine({ type: "event", event });
      },
      onTurn: isInTurn,
    });
    writeLine({
      type: "result",
      sessionId: result.sessionId,
      worktree: result.worktree,
      report: result.report,
      structured: result.structured,
      checksFailed: result.checksFailed,
      failed: result.failed,
      checksTable: result.checksTable,
      baseSha: result.baseSha,
      headSha: result.headSha,
      trust: result.trust,
    });
  } catch (error) {
    writeLine({ type: "error", message: errorMessage(error) });
  } finally {
    isInTurn?.();
    res.end();
  }
}

/**
 * POST /v1/sessions/<id>/mode: switches the stored session mode, swaps the
 * policy (the mode-aware policy reads the record at decision time), and
 * sets the vendor mode on any live backend, or opens the vendor session
 * again when the new mode gets other session options (refused while a turn
 * runs). A failure answers 500 with the reason. The CLI sends the
 * mode-switch user prompt itself, over ACP, so it lands as a prompt event.
 */
async function handleSetMode(
  deps: ControlDeps,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `unreadable body: ${errorMessage(error)}` });
    return;
  }
  const parsed = SetModeRequestSchema.safeParse(body);
  if (!parsed.success) {
    sendJson(res, 400, { error: `invalid mode request: ${parsed.error.message}` });
    return;
  }
  if (!deps.manager.get(sessionId)) {
    sendJson(res, 404, { error: `no session ${sessionId}` });
    return;
  }
  try {
    const record = await deps.manager.setMode(sessionId, parsed.data.mode);
    const response: SetModeResponse = { session: record };
    sendJson(res, 200, response);
  } catch (error) {
    sendJson(res, 500, { error: errorMessage(error) });
  }
}

const phoneOnly = (wanted: Unasked) =>
  `Only a phone can choose that ${wanted === "auto" ? "Claude decides by itself" : "nothing asks"} in a session, with its approval key. Here a session can only be made to ask again.`;

/**
 * POST /v1/sessions/<id>/permissions: a session asks a person again (decision record 0018). Any other choice is refused:
 * the daemon token is no signature, and every program of the person can read it.
 */
async function handleSetPermissions(
  askAgain: (id: SessionId) => boolean,
  deps: ControlDeps,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  try {
    const parsed = SetPermissionsRequestSchema.safeParse(await readBody(req).then(JSON.parse).catch(() => undefined));
    if (!parsed.success) {
      sendJson(res, 400, { error: 'expected {"permissions": "ask"}', code: "invalid_request" });
    } else if (!deps.manager.get(sessionId)) {
      sendJson(res, 404, { error: `no session ${sessionId}`, code: "not_found" });
    } else if (parsed.data.permissions !== "ask") {
      sendJson(res, 403, { error: phoneOnly(parsed.data.permissions), code: "phone_only" });
    } else {
      sendJson(res, 200, { changed: askAgain(sessionId) } satisfies SetPermissionsResponse);
    }
  } catch (error) {
    sendJson(res, 500, { error: errorMessage(error) });
  }
}

/**
 * POST /v1/sessions/<id>/back with {}: the AI that a session began with has it again, where another one stands in for it
 * (SessionManager.goBack). The daemon token is enough for that: nothing is sent, where nothing asked the session asks again, and a mode
 * that the first one does not have gives way to the one that asks.
 */
async function handleGoBack({ manager }: ControlDeps, req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
  try {
    const body: unknown = await readBody(req).then(JSON.parse).catch(() => undefined);
    if (!EmptyBodySchema.safeParse(body).success) {
      sendJson(res, 400, { error: "expected {}", code: "invalid_request" });
    } else if (!manager.get(sessionId)) {
      sendJson(res, 404, { error: `no session ${sessionId}`, code: "not_found" });
    } else {
      sendJson(res, 200, { changed: await manager.goBack(sessionId) } satisfies GoBackResponse);
    }
  } catch (error) {
    const isRefused = error instanceof SessionWriteError;
    sendJson(res, isRefused ? 409 : 500, { error: errorMessage(error), ...(isRefused ? { code: error.code } : {}) });
  }
}

/**
 * POST /v1/shutdown: answers 202 and only then starts the shutdown, because
 * the shutdown ends by closing every connection, this one included, and the
 * caller must see the answer to know a daemon took the request. A caller
 * that hangs up first still gets its shutdown ("close" without "finish").
 * Repeating the request is harmless: the shutdown runs once.
 */
function handleShutdown(deps: ControlDeps, res: ServerResponse): void {
  let started = false;
  const start = (): void => {
    if (started) {
      return;
    }
    started = true;
    setImmediate(() => deps.requestShutdown("POST /v1/shutdown"));
  };
  res.once("close", start);
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ shuttingDown: true }), start);
}

/**
 * PATCH /v1/sessions/<id>: names a session by hand ({ title: "..." }) or
 * drops the manual name and re-derives it from the first prompt
 * ({ title: null }). A manual title is never overwritten by derivation
 * (monad Link, decision record 0012). Titles are metadata, not activity, so
 * updatedAt does not move.
 */
async function handleUpdateSession(
  deps: ControlDeps,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: `unreadable body: ${errorMessage(error)}` });
    return;
  }
  const parsed = UpdateSessionRequestSchema.safeParse(body);
  if (!parsed.success) {
    sendJson(res, 400, { error: `invalid session update: ${parsed.error.message}` });
    return;
  }
  if (!deps.manager.get(sessionId)) {
    sendJson(res, 404, { error: `no session ${sessionId}` });
    return;
  }
  try {
    // A title is one line wherever it is shown, and shows what it says.
    const title = parsed.data.title === null ? null : oneLine(parsed.data.title);
    if (title === "") {
      sendJson(res, 400, { error: "invalid session update: the title shows nothing" });
      return;
    }
    const response: UpdateSessionResponse = {
      session: deps.manager.setTitle(sessionId, title),
    };
    sendJson(res, 200, response);
  } catch (error) {
    sendJson(res, 500, { error: errorMessage(error) });
  }
}

/** The response may disappear after submission. Only a separate exact stop cancels this turn. */
async function sendMixedTurn(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  { seq, done }: ReturnType<MixedSessions["beginTurn"]>,
): Promise<void> {
  if (req.headers?.accept !== MIXED_STREAM_TYPE) {
    sendJson(res, 200, await done);
    return;
  }
  const completed = done.then(
    (result): MixedTurnStreamLine => ({ type: "result", result }),
    (error): MixedTurnStreamLine => ({
      type: "error",
      status: error instanceof MixedSessionError ? error.status : 500,
      ...(error instanceof MixedRouteUnavailable && { routeUnavailable: true as const }),
      ...(error instanceof MixedDestinationFailed && { reason: error.reason }),
    }),
  );
  if (res.destroyed || res.writableEnded) return;
  const receipt: MixedTurnStreamLine = { type: "started", sessionId, promptSeq: seq };
  res.writeHead(200, { "content-type": MIXED_STREAM_TYPE });
  res.write(`${JSON.stringify(receipt)}\n`);
  const final = await completed;
  if (!res.destroyed && !res.writableEnded) res.end(`${JSON.stringify(final)}\n`);
}

/** The local master interface. Device clients use their own scoped, signed app routes. */
async function handleMixed(
  open: () => MixedSessions,
  req: IncomingMessage,
  res: ServerResponse,
  id: string | undefined,
  action: string | undefined,
  query: URLSearchParams,
): Promise<void> {
  res.setHeader("cache-control", "no-store");
  try {
    if (req.method === "GET" && id === undefined) {
      const input = MixedSessionsQuerySchema.safeParse(Object.fromEntries(query));
      if (query.size > 1 || !input.success) {
        sendJson(res, 400, { error: "invalid mixed session cursor" });
        return;
      }
      sendJson(res, 200, open().hostSessions(input.data.before));
      return;
    }
    if (query.size !== 0) {
      sendJson(res, 400, { error: "unexpected mixed request parameters" });
      return;
    }
    if (req.method === "POST" && action === undefined && (id === undefined || id === "project")) {
      const body = await readBody(req).then((text) => text === "" ? {} : JSON.parse(text)).catch(() => undefined);
      if (id === "project") {
        // A separate route prevents an older daemon from ignoring the choice and starting a plain chat.
        const project = MixedProjectStartSchema.safeParse(body);
        if (!project.success) {
          sendJson(res, 400, { error: "expected a registered project id" });
          return;
        }
        const { projectId } = project.data;
        sendJson(res, 201, { id: open().start(undefined, projectId).id, projectId });
      } else if (EmptyBodySchema.safeParse(body).success) {
        sendJson(res, 201, { id: open().start().id });
      } else {
        sendJson(res, 400, { error: "invalid mixed session request" });
      }
      return;
    }
    const parsedId = SessionIdSchema.safeParse(id);
    if (!parsedId.success) {
      sendJson(res, 404, { error: "no such mixed session" });
      return;
    }
    if (req.method === "GET" && action === undefined) {
      sendJson(res, 200, open().show(parsedId.data));
      return;
    }
    if (req.method === "POST" && action === "cancel") {
      if (await readBody(req) !== "") {
        sendJson(res, 400, { error: "session cancellation takes no body" });
        return;
      }
      open().cancel(parsedId.data);
      sendJson(res, 200, { cancelled: true });
      return;
    }
    if (req.method === "POST" && action !== undefined) {
      const body: unknown = await readBody(req).then(JSON.parse).catch(() => undefined);
      if (action === "cancel-turn") {
        const input = MixedCancelSchema.safeParse(body);
        if (!input.success) {
          sendJson(res, 400, { error: "expected a positive mixed prompt sequence" });
          return;
        }
        open().cancel(parsedId.data, input.data.promptSeq);
        sendJson(res, 200, { cancelled: true });
        return;
      }
      if (action === "confirm") {
        const input = MixedConfirmationSchema.safeParse(body);
        if (!input.success) {
          sendJson(res, 400, { error: "invalid mixed confirmation" });
          return;
        }
        await sendMixedTurn(req, res, parsedId.data, open().beginConfirmed(parsedId.data, input.data.confirmation));
        return;
      }
      if (action === "prepare" || action === "preview") {
        const request = MixedTurnRequestSchema.safeParse(body);
        if (!request.success) {
          sendJson(res, 400, { error: "invalid mixed turn" });
          return;
        }
        const sessions = open();
        sendJson(res, 200, action === "preview"
          ? sessions.preview(parsedId.data, request.data)
          : sessions.prepareShare(parsedId.data, request.data));
        return;
      }
      const turn = MixedTurnSubmissionSchema.safeParse(body);
      if (!turn.success) {
        sendJson(res, 400, { error: "invalid mixed turn" });
        return;
      }
      const { approval, ...request } = turn.data;
      await sendMixedTurn(req, res, parsedId.data, open().beginTurn(parsedId.data, request, approval));
      return;
    }
    sendJson(res, 405, { error: "method not allowed" });
  } catch (error) {
    if (res.headersSent || res.destroyed || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    const known = error instanceof MixedSessionError;
    sendJson(res, known ? error.status : 500, { error: known ? error.message : "mixed session request failed" });
  }
}

/** GET and PUT /v1/awake (decision record 0029): what `monad daemon awake` calls. No phone has a route for either. */
async function handleAwake(awake: Pick<Awake, "now" | "set">, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (req.method === "GET") {
      sendJson(res, 200, (await awake.now()) satisfies AwakeResponse);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      sendJson(res, 400, { error: `unreadable body: ${errorMessage(error)}` });
      return;
    }
    const asked = PutAwakeRequestSchema.safeParse(body);
    if (!asked.success) {
      sendJson(res, 400, { error: 'expected {"setting": "always" | "turns" | "never"}' });
      return;
    }
    sendJson(res, 200, (await awake.set(asked.data.setting)) satisfies AwakeResponse);
  } catch (error) {
    sendJson(res, 500, { error: errorMessage(error) });
  }
}

export function createControlHandler(deps: ControlDeps) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && pathname === "/v1/mixed/destinations" && deps.mixedDestinations) {
      res.setHeader("cache-control", "no-store");
      if (searchParams.size !== 0) {
        sendJson(res, 400, { error: "unexpected mixed request parameters" });
        return;
      }
      try {
        const destinations = deps.mixedDestinations();
        const unavailable = deps.mixedUnavailable?.() ?? [];
        sendJson(res, 200, { destinations, ...(unavailable.length > 0 && { unavailable }) });
      } catch (error) {
        const known = error instanceof MixedSessionError;
        sendJson(res, 503, { error: known ? error.message : "mixed destination configuration is unavailable" });
      }
      return;
    }
    const mixedMatch = /^\/v1\/mixed(?:\/([^/]+)(?:\/(turn|cancel|cancel-turn|prepare|preview|confirm))?)?$/.exec(pathname);
    if (mixedMatch && deps.mixed) {
      void handleMixed(deps.mixed, req, res, mixedMatch[1], mixedMatch[2], searchParams);
      return;
    }
    if (pathname === "/v1/awake" && deps.awake && (req.method === "GET" || req.method === "PUT")) {
      void handleAwake(deps.awake, req, res);
      return;
    }
    if (req.method === "POST") {
      if (pathname === "/v1/shutdown") {
        handleShutdown(deps, res);
        return;
      }
      if (pathname === "/v1/review") {
        void handleReview(deps, req, res);
        return;
      }
      const modeMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/mode$/);
      if (modeMatch) {
        void handleSetMode(deps, req, res, modeMatch[1] ?? "");
        return;
      }
      const permissionsMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/permissions$/);
      if (permissionsMatch && deps.askAgain) {
        void handleSetPermissions(deps.askAgain, deps, req, res, permissionsMatch[1] ?? "");
        return;
      }
      const backMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/back$/);
      if (backMatch) {
        void handleGoBack(deps, req, res, backMatch[1] ?? "");
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (req.method === "PATCH") {
      const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        void handleUpdateSession(deps, req, res, sessionMatch[1] ?? "");
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    if (pathname === "/v1/sessions") {
      deps.manager.recheckPermissions(); // As the door does it: what is over is not said any more.
      const body: ListSessionsResponse = { sessions: deps.manager.list() };
      sendJson(res, 200, body);
      return;
    }
    if (pathname === "/v1/harness" && deps.harnesses) {
      deps.harnesses().then(
        (backends) => sendJson(res, 200, { backends } satisfies ListHarnessesResponse),
        (error: unknown) => sendJson(res, 500, { error: errorMessage(error) }),
      );
      return;
    }
    if (pathname === "/v1/status") {
      const body: DaemonStatus = {
        version: deps.version,
        startedAt: deps.startedAt.toISOString(),
        uptimeMs: Math.max(0, Date.now() - deps.startedAt.getTime()),
        activeBackends: deps.manager.activeBackends(),
        mixedTurns: deps.mixedTurns?.() ?? 0,
      };
      sendJson(res, 200, body);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  };
}
