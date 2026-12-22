import type { IncomingMessage, ServerResponse } from "node:http";
import { isSuperseded, type LoggedEvent, type SessionManager, type SessionStore } from "@aaroncx/engine";
import { ANSWER_MAX_BYTES, type AppEvent, LOG_STREAM_EVENT, LOG_STREAM_LIVE, type LiveMark, type SessionId } from "@aaroncx/protocol";
import { EventStream, type EventStreamDeps, frame } from "./stream.ts";

/** Events read from the log per step while a stream catches up. */
const BACKLOG_BATCH = 200;

/** An event of the log as the phone reads it: never joined in a stream, and without a payload that cannot be read. */
export function appEvent(event: Pick<LoggedEvent, "seq" | "sessionId" | "ts" | "kind" | "payload">): AppEvent {
  const { seq, sessionId, ts, kind, payload } = event;
  return payload === undefined ? { seq, sessionId, ts, kind } : { seq, sessionId, ts, kind, payload };
}

/** An event as the stream sends it. One that is larger than the phone takes goes without its payload: its number is still there. */
function eventFrame(event: AppEvent): string {
  const text = frame(LOG_STREAM_EVENT, event, event.seq);
  if (Buffer.byteLength(text) <= ANSWER_MAX_BYTES) {
    return text;
  }
  const { payload: _payload, ...rest } = event;
  return frame(LOG_STREAM_EVENT, rest, event.seq);
}

/**
 * GET /app/v1/sessions/:id/events?after=N: every event of the log after N, then whatever is appended, without
 * a gap or a double (SessionManager.watch). Each event is `id: <seq>`, `event: event`, `data: <the event>`.
 * After the events that were there when it opened, one `event: live` with `{"seq": <the newest>}` and no id
 * says that the phone has caught up. The words of a message are never joined here. A list of commands or
 * options that a later one replaced is left out of the part that was there; whatever comes live is sent. A
 * closed session's stream ends with its "closed" event, and stays open until the phone leaves.
 *
 * The backlog is read from the log a batch at a time and handed to the connection a frame at a time, when it
 * has room, with a turn of the event loop between two batches; what is appended meanwhile waits behind it and
 * counts against the stream's limit.
 */
export function openLogStream(
  req: IncomingMessage,
  res: ServerResponse,
  session: { manager: SessionManager; store: SessionStore; id: SessionId; after: number },
  deps: EventStreamDeps,
): EventStream {
  const { manager, store, id, after } = session;
  const stream = new EventStream(req, res, deps);
  stream.hold();
  const watch = manager.watch(id, after, (event) => stream.send(eventFrame(appEvent(event))));
  // In the same step as the watch, so that it says what is superseded among exactly the events up to `through`.
  const summary = store.summaryOf(id);
  stream.onEnd(() => watch.close());
  const pump = async (): Promise<void> => {
    for (const batch of watch.backlog(BACKLOG_BATCH)) {
      for (const event of batch) {
        if (isSuperseded(event, summary)) {
          continue;
        }
        // A frame at a time, when the connection has room: a batch of large events never piles up here.
        if (!(await stream.room())) {
          return;
        }
        stream.sendAhead(eventFrame(appEvent(event)));
      }
      // room() answers at once while the connection has room, so a phone that reads fast would hold monadd's
      // loop for the whole backlog: other sessions and other phones get it between two batches.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (!(await stream.room())) {
      return;
    }
    const mark: LiveMark = { seq: Math.max(after, watch.through) };
    stream.sendAhead(frame(LOG_STREAM_LIVE, mark));
    stream.release();
  };
  // A log that cannot be read any more (the store closed at shutdown) ends the stream.
  pump().catch(() => stream.end());
  return stream;
}
