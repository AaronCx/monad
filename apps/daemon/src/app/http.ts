import type { IncomingMessage, ServerResponse } from "node:http";
import { commandRefusal, PermissionsRefusedError } from "@aaroncx/engine";
import { type AppError, type AppErrorCode, PROOF_ERRORS } from "@aaroncx/protocol";

/**
 * What every answer of the app listener carries: nothing is cached, nothing is sniffed, and there is no CORS
 * header and no cookie, ever. An error is a code and one plain sentence, the same for every caller; it never
 * holds a path, a stack, an internal message or anything the request sent.
 */
export const APP_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

export const APP_ERRORS: Record<AppErrorCode, { status: number; message: string }> = {
  not_found: { status: 404, message: "There is nothing here." },
  host_refused: { status: 421, message: "This computer does not answer to that address." },
  browser_refused: { status: 403, message: "Requests from a web browser are refused." },
  funnel_refused: { status: 403, message: "Requests from the public internet are refused." },
  login_refused: { status: 403, message: "Requests must come through Tailscale on this computer." },
  unauthorized: { status: 401, message: "This device is not paired with this computer." },
  too_many_failures: { status: 429, message: "Too many failed attempts. Wait a minute and try again." },
  body_too_large: { status: 413, message: "The request is too large." },
  request_timeout: { status: 408, message: "The request took too long to arrive." },
  invalid_request: { status: 400, message: "The request is not valid." },
  pairing_invalid: { status: 403, message: "This pairing code is not valid. Make a new one on the computer." },
  pairing_used: { status: 409, message: "This pairing code was already used by another device." },
  software_key_refused: { status: 403, message: "This computer accepts only a key kept in the phone's Secure Enclave." },
  signature_invalid: { status: 401, message: "The request's signature is not valid." },
  too_many_streams: { status: 429, message: "This device has too many streams of this kind open. Close one first." },
  signature_required: { status: 401, message: "This message must be signed: not everything asks a person in this session, or its folder is not a repository. If nothing asks there and this app cannot sign it, have the session ask again. On the computer: monad permissions ask <session>" },
  not_writable: { status: 403, message: "A phone can read this session but not write to it." },
  session_closed: { status: 409, message: "This session is closed." },
  queue_full: { status: 409, message: "Too many messages wait for this session already." },
  prompt_id_reused: { status: 409, message: "This message id was already used for something else." },
  not_queued: { status: 409, message: "This message does not wait any more." },
  command_refused: { status: 400, message: commandRefusal(undefined) },
  project_unavailable: { status: 404, message: "A phone cannot use that folder now." },
  folder_changed: { status: 409, message: "That folder changed while the session was starting. Nothing was sent. Choose it again." },
  not_registered: {
    status: 400,
    message: "Its own copy and fix mode need a folder that is registered on the computer: monad project add <folder>.",
  },
  backend_unavailable: { status: 400, message: "This computer does not offer that agent." },
  model_unavailable: { status: 400, message: "That model is not offered here." },
  effort_unavailable: { status: 400, message: "That effort is not offered for this model." },
  mode_refused: { status: 400, message: "A phone starts interactive sessions, or fix sessions in their own copy." },
  start_failed: { status: 502, message: "The session's agent could not start." },
  project_rules_unreadable: {
    status: 409,
    message: "monad cannot read the permission rules in this project's .claude folder. Fix the file on the computer, then start again.",
  },
  too_many_changes: { status: 429, message: "This device changed the model or effort too often. Wait a minute and try again." },
  agreement_needed: { status: 409, message: "Nobody has agreed yet that this provider gets this chat as it is set up now." },
  permissions_refused: { status: 403, message: "This session always asks." },
  turn_running: { status: 409, message: "The agent is still answering. Wait until it is done, or stop it first." },
  permissions_changed: { status: 409, message: "Who says yes in this session has changed. Look at it again, then send the message once more. If the same comes back, have the session ask again. On the computer: monad permissions ask <session>" },
  question_gone: { status: 410, message: "This question does not wait for an answer any more." },
  nonce_refused: { status: 401, message: "That took too long, was sent before, or was taken back because somebody had a session ask again or a chat went to another AI. Look at it again, then sign once more." },
  card_changed: { status: 409, message: "The question is not the one that was shown. Look at it again." },
  choice_unknown: { status: 400, message: "The question does not offer that answer." },
  always_refused: { status: 403, message: "Only the computer can allow or deny something for good." },
  needs_computer: { status: 403, message: "This question cannot be shown whole here, so it can only be allowed on the computer." },
  too_many_cancels: { status: 429, message: "This device stopped too many turns. Wait a minute and try again." },
  mixed_busy: { status: 409, message: "The mixed session changed or is still working. Refresh it before trying again." },
  mixed_unavailable: { status: 503, message: "The mixed destination is unavailable." },
  mixed_provider_failed: { status: 502, message: "The mixed destination failed." },
  mixed_preview_limit: { status: 429, message: "Too many mixed turns or previews are open. Wait before trying again." },
  attachment_refused: { status: 415, message: "monad takes whole JPEG pictures and text files in UTF-8, and this is neither." },
  attachment_missing: { status: 409, message: "A picture or file of this message is not on the computer any more. Send it again." },
  message_too_large: { status: 413, message: "The words and the text files of a message can have 256 KB together, and this is more. Send a part of it." },
  ...PROOF_ERRORS,
  internal: { status: 500, message: "Something went wrong on the computer." },
};

/** A string with a lone surrogate, which JSON.stringify writes as an escape that decodes to the half again. */
const HALF_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/i;

/** ES2024's methods, which the library types of this build do not name yet; Bun has them. */
interface WellFormedText {
  isWellFormed(): boolean;
  toWellFormed(): string;
}

/** The text with every lone surrogate made U+FFFD. */
export function wellFormedText(text: string): string {
  const methods = text as unknown as WellFormedText;
  return methods.isWellFormed() ? text : methods.toWellFormed();
}

/** `value` with every string and every key well formed: a lone surrogate becomes U+FFFD. The same value when nothing is. */
export function wellFormed<T>(value: T): T {
  if (typeof value === "string") {
    return wellFormedText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => wellFormed(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [wellFormedText(key), wellFormed(item)])) as T;
  }
  return value;
}

/**
 * JSON on one line in which every string is well formed: what a log holds can have half of an emoji, which
 * JavaScript makes whenever it cuts a string, and a phone must not get that half back. Checked on the text, so
 * that what is whole costs one look.
 */
export function wireJson(value: unknown): string {
  const text = JSON.stringify(value);
  return HALF_ESCAPE.test(text) ? JSON.stringify(wellFormed(value)) : text;
}

/**
 * Ends an answer. When the other side is gone, Bun's end() does nothing and says so nowhere, and once the request's body
 * was read its socket says nothing either (measured on 1.3.10 and 1.3.14). Destroying the response gives the "close" that
 * whoever waits for the end of this answer needs (Reply.onSent).
 */
function endAnswer(res: ServerResponse, body?: string | Uint8Array): void {
  res.end(body);
  if (!res.writableEnded) {
    res.destroy();
  }
}

/** Writes a JSON answer once; a response that was answered or cut already is left alone. */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  // Bun sends a body behind the answer to a HEAD too (measured), where the next answer of the connection has to begin.
  const text = res.req.method === "HEAD" ? "" : wireJson(body);
  res.writeHead(status, {
    ...APP_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(text)),
    ...headers,
  });
  endAnswer(res, text);
}

/** A refusal's status and body, with what else it says. One that has a sentence of its own (`why`) says that one. */
export function errorBody(code: AppErrorCode, { why, sessionId }: { why?: Error; sessionId?: string } = {}): { status: number; body: AppError } {
  const { status, message } = APP_ERRORS[code];
  return {
    status,
    body: { error: { code, message: why?.message ?? message, ...(why instanceof PermissionsRefusedError ? { reason: why.reason } : {}), ...(sessionId === undefined ? {} : { sessionId }) } },
  };
}

export function sendError(res: ServerResponse, code: AppErrorCode, headers: Record<string, string> = {}): void {
  const { status, body } = errorBody(code);
  sendJson(res, status, body, headers);
}

/** How long, and for how many bytes, a refused request may go on sending before its connection is cut. */
export const LINGER_MS = 500;
export const LINGER_BYTES = 256 * 1024;

/**
 * Refuses and drops the connection: for a body that is too large or too slow, and for a refusal before a body was read
 * whose sender has proven nothing. What still comes is thrown away for a moment first: a connection that is cut with
 * unread bytes in it is reset, and then the other side can lose the answer.
 */
export function refuseAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  code: AppErrorCode,
  headers: Record<string, string> = {},
): void {
  sendError(res, code, { ...headers, connection: "close" });
  cutSoon(req);
}

/** Drops the connection of a request that was answered, a moment later. */
function cutSoon(req: IncomingMessage): void {
  const { socket } = req;
  // Bun 1.3.10 keeps the connection of a request whose body nobody read when only the request is destroyed
  // (measured); destroying the socket ends it either way.
  const cut = (): void => {
    clearTimeout(timer);
    req.destroy();
    socket?.destroy();
  };
  const timer = setTimeout(cut, LINGER_MS);
  let left = LINGER_BYTES;
  req.on("data", (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) {
      cut();
    }
  });
  req.on("error", () => {});
  req.resume();
}

/** An answer whose bytes are made already, with every header but those of APP_HEADERS. */
export interface MadeAnswer {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** So much of an answer is left for its end (endWhenTaken). */
const LAST_PIECE_BYTES = 1024;

/**
 * No more goes to a connection in one write, and the next one only when it took that (a stream: when it has room again).
 * Windows takes a write of any size whole while its buffer has room for the first byte (measured: 32 MiB for a peer that
 * reads nothing). Nothing says then that the phone does not read, and the kernel keeps all of it, also when the
 * connection is closed.
 */
export const PIECE_BYTES = 64 * 1024;

/**
 * How long an answer may wait for a phone that takes nothing of it. A stream waits as long for one while a large event is
 * on its way (STALLED_SIGNS_LARGE of stream.ts), and for the same reason.
 */
export const ANSWER_STALLED_MS = 5 * 60_000 + 15_000;

/** How long a phone may still read what monadd sent it before it was revoked. */
export const LAST_READ_MS = 5_000;

/** `stalledMs` is for tests. */
export function sendMade(
  req: IncomingMessage,
  res: ServerResponse,
  { status, headers, body }: MadeAnswer,
  stalledMs = ANSWER_STALLED_MS,
): void {
  res.writeHead(status, { ...APP_HEADERS, ...headers });
  endWhenTaken(req, res, body, stalledMs);
}

/**
 * Hands the rest of an answer to its connection, a piece at a time, and ends it once all was taken. Bun calls an answer
 * finished as soon as it is ended, also when the phone has read nothing of 20 MiB, and then nothing says any more that it
 * waits (measured on 1.3.10 and 1.3.14): one that nobody reads would stay for ever. The last piece goes out with the
 * end, so that no phone has the answer whole before that. Its next request on the connection would come too early, and
 * Bun drops the connection then.
 */
export function endWhenTaken(req: IncomingMessage, res: ServerResponse, bytes?: Uint8Array, stalledMs = ANSWER_STALLED_MS): void {
  let rest = bytes;
  let left = Number.POSITIVE_INFINITY;
  let since = 0;
  let writing = false;
  const look = (): void => {
    // Bun says "drain" inside res.write too.
    if (writing) {
      return;
    }
    writing = true;
    while (rest && rest.length > LAST_PIECE_BYTES && res.writableLength === 0 && !res.destroyed) {
      const piece = rest.subarray(0, Math.min(PIECE_BYTES, rest.length - LAST_PIECE_BYTES));
      rest = rest.subarray(piece.length);
      res.write(piece);
    }
    writing = false;
    if (res.writableLength > 0 && !res.destroyed) {
      const now = res.writableLength + (rest?.length ?? 0);
      if (now !== left) {
        left = now;
        since = performance.now();
      } else if (performance.now() - since > stalledMs) {
        dropAnswer(req, res);
      }
      return;
    }
    clearInterval(timer);
    res.off("drain", look);
    if (!res.destroyed) {
      endAnswer(res, rest);
    }
  };
  // The timer too: when a phone leaves after its request's body was read, Bun says so nowhere (endAnswer).
  const timer = setInterval(look, 50);
  timer.unref?.();
  res.on("drain", look);
  look();
}

/** Ends an answer in its middle, and its connection with it. */
export function dropAnswer(req: IncomingMessage, res: ServerResponse): void {
  const { socket } = req;
  res.destroy();
  socket?.destroy();
}

/** refuseAndClose with an answer that is made already. */
export function sendMadeAndClose(req: IncomingMessage, res: ServerResponse, answer: MadeAnswer): void {
  sendMade(req, res, { ...answer, headers: { ...answer.headers, connection: "close" } });
  cutSoon(req);
}

/** How long the body of a request may take whose proof fits. 2 MiB in the ten seconds of any other need 1.7 Mbit/s. */
export const PROVEN_BODY_TIMEOUT_MS = 30_000;

/**
 * Reads what still comes of a body that is refused, and throws it away. `over` runs once: with true when the body came
 * whole, and with false when more than `limit` bytes came, when `timeoutMs` passed, or when the phone went away. What it
 * sends for a whole body is in time: Bun says "end" before it looks at what came next, also in the same piece.
 */
export function drainBody(
  req: IncomingMessage,
  { limit, timeoutMs }: { limit: number; timeoutMs: number },
  over: (whole: boolean) => void,
): void {
  const { socket } = req;
  let left = limit;
  let done = false;
  const finish = (whole: boolean): void => {
    // An answer in the middle of a body makes Bun say that the body is over.
    if (done) {
      return;
    }
    done = true;
    clearTimeout(timer);
    socket.off("close", drop);
    over(whole);
  };
  const drop = (): void => finish(false);
  const timer = setTimeout(drop, timeoutMs);
  req.on("data", (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) {
      drop();
    }
  });
  req.once("end", () => finish(true));
  // A phone that goes away meanwhile: Bun reports it on the socket, and as an error of the request.
  req.on("error", drop);
  socket.once("close", drop);
}

/** True when the request announces a body: a length above zero, or chunks. */
export function announcesBody(req: IncomingMessage): boolean {
  return req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? "0") !== 0;
}

/** How far the reading of a body got, and how to end it as if its sender had gone: for who refuses it in its middle. */
export interface BodyReading {
  size: number;
  stop: () => void;
}

export class BodyError extends Error {
  constructor(readonly code: "body_too_large" | "request_timeout" | "aborted") {
    super(code);
  }
}

/**
 * The whole body, at most `limit` bytes, within `timeoutMs` of the call. A declared Content-Length over the
 * limit is refused before a byte is read. Bun's node:http does not time out a request on its own (measured on
 * 1.3.10: headersTimeout and requestTimeout are not applied), so a slow body is ended here.
 */
export function readBody(
  req: IncomingMessage,
  limit: number,
  timeoutMs: number,
  reading: BodyReading = { size: 0, stop: () => {} },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyError("body_too_large"));
      return;
    }
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (error?: BodyError): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.socket?.off("close", onClose);
      if (error) {
        // The request, whose listeners hold them, can live on while the rest of its body is thrown away.
        chunks.length = 0;
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    };
    reading.stop = () => finish(new BodyError("aborted"));
    const onData = (chunk: Buffer): void => {
      reading.size += chunk.length;
      if (reading.size > limit) {
        finish(new BodyError("body_too_large"));
        return;
      }
      chunks.push(chunk);
    };
    // Bun reports a socket that dies mid-body on the socket only.
    const onClose = (): void => finish(new BodyError("aborted"));
    const timer = setTimeout(() => finish(new BodyError("request_timeout")), timeoutMs);
    req.on("data", onData);
    req.once("end", () => finish());
    req.once("error", () => finish(new BodyError("aborted")));
    req.socket?.once("close", onClose);
  });
}
