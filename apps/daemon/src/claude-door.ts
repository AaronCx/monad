import type { IncomingMessage, ServerResponse } from "node:http";
import type { DoorChat } from "@aaroncx/backends/native";
import { checkBearer, deriveClaudeDoorToken, type SessionManager } from "@aaroncx/engine";
import type { ErrorPayload } from "@aaroncx/protocol";

/**
 * Routes /claude/<sessionId>/v1/messages to the local model of that session's Claude Code (decision record 0025), beside
 * /mcp/<sessionId> and with the same rules: only a token that is derived for this one session opens it, never the daemon's own, and
 * that is checked before anybody learns whether there is such a session. A sign-in of Claude Code's that came here in its place ends
 * here: no header of a request goes any further.
 *
 * What the session runs on, and whether the chat agreed to where that leads now, is read anew for each request: one message can
 * take many of them, over hours.
 */
export interface ClaudeDoorRouteDeps {
  /** The daemon token, used only to derive each session's own. */
  daemonToken: string;
  /** An open session whose Claude Code runs on a local model: which one, as monad's own loop calls it, and whether the chat goes there. */
  chatOf: (sessionId: string) => { backend: string; isAgreed: boolean } | undefined;
  answer: (backend: string, body: unknown, signal: AbortSignal, sessionId: string) => Response;
}

/** As long as Anthropic's own server takes. */
const LONGEST_REQUEST = 32 * 1024 * 1024;
const TOO_LONG = Symbol("a longer one");

const DOOR = /^\/claude\/([^/]+)(\/.*)?$/;
/** True for whatever is below a session's door, so that monadd's own token is refused at all of it. */
export const isClaudeDoorPath = (pathname: string) => DOOR.test(pathname);

function refuse(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/**
 * The body as JSON; undefined where it is none, TOO_LONG where it has more than `most` bytes. All of it is read in any case: on Windows
 * an answer is lost where bytes are left. But the request is kept from ending where it says its length, as each of Claude Code's does:
 * Bun (1.3.14) no longer tells of a connection that breaks once a request with a body has ended, and a model would go on with an answer
 * that nobody waits for.
 */
async function bodyOf(req: IncomingMessage, most: number): Promise<unknown> {
  const pieces: Buffer[] = [];
  let size = 0;
  const { promise: read, resolve, reject } = Promise.withResolvers<void>();
  const length = Number(req.headers["content-length"]);
  req.on("data", (piece: Buffer) => {
    size += piece.length;
    if (size <= most) {
      pieces.push(piece);
    }
    if (size === length) {
      req.pause();
      resolve();
    }
  });
  req.once("end", resolve);
  req.once("error", reject);
  req.once("close", () => reject(new Error("the connection broke")));
  await read;
  if (size > most) {
    return TOO_LONG;
  }
  try {
    return JSON.parse(Buffer.concat(pieces).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** What the door keeps of each chat, for as long as its session is open. What it says goes into the log of that session. */
export function doorChats(manager: Pick<SessionManager, "observe" | "get" | "appendEvent">): (sessionId: string) => DoorChat {
  const chats = new Map<string, DoorChat>();
  const isClosed = (id: string) => manager.get(id)?.status === "closed";
  manager.observe(({ sessionId, kind }) => {
    if (kind === "status" && isClosed(sessionId)) {
      chats.delete(sessionId);
    }
  });
  return (id) => {
    const chat = chats.get(id) ?? {
      tell(message) {
        if (!isClosed(id)) {
          manager.appendEvent(id, "error", { message, notice: true } satisfies ErrorPayload);
        }
      },
    };
    chats.set(id, chat);
    return chat;
  };
}

/** Returns true when the request was one for a session's door and has been handled, or refused. */
export function createClaudeDoorRoute({ daemonToken, chatOf, answer }: ClaudeDoorRouteDeps) {
  const handle = async (req: IncomingMessage, res: ServerResponse, sessionId: string, path: string): Promise<void> => {
    const isKnown = checkBearer(req.headers.authorization, deriveClaudeDoorToken(daemonToken, sessionId));
    const body = await bodyOf(req, isKnown ? LONGEST_REQUEST : 0);
    if (!isKnown) {
      refuse(res, 401, "authentication_error", "unauthorized");
      return;
    }
    const chat = chatOf(sessionId);
    if (!chat || req.method !== "POST" || path !== "/v1/messages") {
      refuse(res, 404, "not_found_error", chat ? "monad has no such page for Claude Code" : `no open session ${sessionId} on a local model`);
      return;
    }
    if (!chat.isAgreed) {
      refuse(res, 400, "invalid_request_error", "The server of this model is another one now than the one that this chat agreed to, so monad sent it nothing.");
      return;
    }
    if (body === TOO_LONG) {
      // At these words Claude Code leaves old pictures out, which make a chat so large, or shortens it, and asks again.
      refuse(res, 400, "invalid_request_error", "prompt is too long");
      return;
    }
    const gone = new AbortController();
    const leave = () => gone.abort();
    req.once("close", leave);
    try {
      const { status, headers, body: events } = answer(chat.backend, body, gone.signal, sessionId);
      res.writeHead(status, Object.fromEntries(headers));
      for await (const piece of events ?? []) {
        if (gone.signal.aborted) {
          break; // To leave the loop is to cancel the answer.
        }
        res.write(piece);
      }
      res.end();
    } finally {
      req.off("close", leave);
      req.resume();
    }
  };
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const [, sessionId, path = ""] = DOOR.exec(new URL(req.url ?? "/", "http://localhost").pathname) ?? [];
    if (sessionId === undefined) {
      return false;
    }
    void handle(req, res, sessionId, path).catch((error) => {
      console.error(`monadd: the door for Claude Code failed: ${String(error)}`);
      res.destroy();
    });
    return true;
  };
}
