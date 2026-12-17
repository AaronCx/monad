import type { IncomingMessage, ServerResponse } from "node:http";
import { oneLine, runReviewPlaybook, type SessionManager } from "@aaroncx/engine";
import {
  type DaemonStatus,
  type ListSessionsResponse,
  ReviewRequestSchema,
  type ReviewStreamLine,
  SetModeRequestSchema,
  type SetModeResponse,
  UpdateSessionRequestSchema,
  type UpdateSessionResponse,
} from "@aaroncx/protocol";

/**
 * The control API: plain JSON beside ACP for what the protocol does not
 * cover (cross-repo session listing, daemon introspection, the review
 * playbook, mode switches, session titles, shutdown). Runs behind the same
 * bearer check as /acp; the transport wrapper calls this only for
 * authenticated non-ACP paths.
 */

export interface ControlDeps {
  manager: SessionManager;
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
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  const writeLine = (line: ReviewStreamLine) => {
    res.write(`${JSON.stringify(line)}\n`);
  };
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

export function createControlHandler(deps: ControlDeps) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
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
      const body: ListSessionsResponse = { sessions: deps.manager.list() };
      sendJson(res, 200, body);
      return;
    }
    if (pathname === "/v1/status") {
      const body: DaemonStatus = {
        version: deps.version,
        startedAt: deps.startedAt.toISOString(),
        uptimeMs: Math.max(0, Date.now() - deps.startedAt.getTime()),
        activeBackends: deps.manager.activeBackends(),
      };
      sendJson(res, 200, body);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  };
}
