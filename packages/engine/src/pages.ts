import { ANSWER_MAX_BYTES, type SessionId } from "@aaroncx/protocol";
import { LOG_READ_BATCH, type LoggedEvent } from "./store.ts";
import { type LogSummary, SUPERSEDED_UPDATE_KINDS, sessionUpdateOf, textChunkOf, updateKindOf } from "./summary.ts";

/**
 * Pages of a session's log for a reader that goes back from the end (decision record 0014, milestone 3a):
 * the phone's chat. The streamed words of one message are joined into one event, and a page starts where a
 * turn does, so that nothing on a page is the half of anything. No page is larger than an answer to the phone may be.
 */

/** About how much one page holds before it may start inside a turn: the bytes of its events' JSON. */
export const PAGE_BYTES = 2 * 1024 * 1024;

/** How many (joined) events one page holds before it may start inside a turn. */
export const PAGE_EVENTS = 2000;

/**
 * A turn is cut where none of its tool calls has events on both sides; when no such place comes within this
 * many times the limits (an update of a tool call whose start is not in the log), between any two events.
 */
export const PAGE_HARD_FACTOR = 4;

/** An event of a page: one of the log, or the chunks of one message joined, numbered by the last of them. */
export interface PagedEvent {
  seq: number;
  /** For chunks that were joined: the number of the first of them. */
  firstSeq?: number;
  sessionId: SessionId;
  ts: string;
  kind: string;
  /** Absent for a row that cannot be read, and for an event that no answer can hold: its number is still there. */
  payload?: unknown;
}

export interface EventPage {
  /** Oldest first. */
  events: PagedEvent[];
  /** Nothing is before it. */
  isFirst: boolean;
  /** It starts inside a turn, which began on an earlier page. */
  startsInTurn: boolean;
}

/** What a page is read from: a SessionStore. */
export interface PageReader {
  eventsBefore(sessionId: SessionId, before: number, limit: number): LoggedEvent[];
  summaryOf(sessionId: SessionId): LogSummary | undefined;
}

/**
 * True for an available_commands_update or config_option_update that a later one of its kind replaces. Each
 * holds the whole list, about 23 KB with Claude, and only the newest says anything. Pages and the first part of
 * a stream leave them out; their numbers are simply missing.
 */
export function isSuperseded(event: Pick<LoggedEvent, "seq" | "kind" | "payload">, summary: LogSummary | undefined): boolean {
  const kind = updateKindOf(event);
  if (kind === SUPERSEDED_UPDATE_KINDS[0]) {
    return event.seq < (summary?.commandsSeq ?? 0);
  }
  if (kind === SUPERSEDED_UPDATE_KINDS[1]) {
    return event.seq < (summary?.configSeq ?? 0);
  }
  return false;
}

/**
 * An event as an answer has it whose list of events may have `room` bytes, and what it takes of them: its JSON, so
 * escapes count as they are sent, and the comma behind it. One that does not fit even alone goes without its payload.
 */
export function fitEvent<E extends { payload?: unknown }>(event: E, room: number): { event: E; bytes: number } {
  const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
  if (bytes <= room || event.payload === undefined) {
    return { event, bytes };
  }
  const { payload: _payload, ...rest } = event;
  return fitEvent(rest as E, room);
}

function paged(event: LoggedEvent): PagedEvent {
  const { seq, sessionId, ts, kind, payload } = event;
  return payload === undefined ? { seq, sessionId, ts, kind } : { seq, sessionId, ts, kind, payload };
}

interface Run {
  kind: "agent_message_chunk" | "agent_thought_chunk";
  messageId: string | null;
  /** In the order they were read. */
  texts: string[];
  first: LoggedEvent;
  last: LoggedEvent;
}

/** The chunks of one run as one event: the first one's payload with all the text, numbered by the last. */
function joined(run: Run, texts: string[], copy: boolean): PagedEvent {
  const payload = (copy ? structuredClone(run.first.payload) : run.first.payload) as {
    update: { content: { text: string } };
  };
  payload.update.content.text = texts.join("");
  const event: PagedEvent = { seq: run.last.seq, sessionId: run.last.sessionId, ts: run.last.ts, kind: "update", payload };
  if (run.first.seq !== run.last.seq) {
    event.firstSeq = run.first.seq;
  }
  return event;
}

/**
 * A whole log as pages show it, oldest first: the same joining and the same events left out. A reference for
 * tests, and what the pages of a log put together equal.
 */
export function joinLog(events: LoggedEvent[], summary: LogSummary | undefined): PagedEvent[] {
  const out: PagedEvent[] = [];
  let run: Run | undefined;
  const end = () => {
    if (run) {
      out.push(joined(run, run.texts, true));
      run = undefined;
    }
  };
  for (const event of events) {
    const chunk = event.payload === undefined ? undefined : textChunkOf(event);
    if (chunk && run && run.kind === chunk.kind && run.messageId === chunk.messageId) {
      run.texts.push(chunk.text);
      run.last = event;
      continue;
    }
    end();
    if (chunk) {
      run = { kind: chunk.kind, messageId: chunk.messageId, texts: [chunk.text], first: event, last: event };
    } else if (!isSuperseded(event, summary)) {
      out.push(paged(event));
    }
  }
  end();
  return out;
}

/** The tool call an event belongs to, and whether it is the event that starts it. */
function toolCallOf(event: PagedEvent): { id: string; starts: boolean } | undefined {
  const update = sessionUpdateOf(event);
  const id = update?.toolCallId;
  if (typeof id === "string") {
    if (update?.sessionUpdate === "tool_call") {
      return { id, starts: true };
    }
    if (update?.sessionUpdate === "tool_call_update") {
      return { id, starts: false };
    }
    return undefined;
  }
  const payload = event.payload as { toolCall?: { toolCallId?: unknown }; toolCallId?: unknown } | undefined;
  const asked = event.kind === "permission_requested" ? payload?.toolCall?.toolCallId : undefined;
  const settled = event.kind === "permission_resolved" ? payload?.toolCallId : undefined;
  const question = asked ?? settled;
  // A held request without an id of its own was given one by monad; no tool call carries it.
  return typeof question === "string" && !question.startsWith("monad-pending-") ? { id: question, starts: false } : undefined;
}

/**
 * The page of a session's log that ends before `before` (the whole end without it): at least `limit` events
 * when there are as many, back to the prompt that starts the turn of the oldest of them. A turn of which the
 * page would hold more than PAGE_BYTES or PAGE_EVENTS is cut where none of its tool calls has events on both
 * sides (or past PAGE_HARD_FACTOR times the limits, wherever), and between two events, so never inside a
 * message: the page then starts inside the turn. A page of smaller turns starts at a prompt, and holds about
 * `limit` events and the rest of one turn. Before all of this comes the most that an answer may have
 * (ANSWER_MAX_BYTES): the page ends before the event with which it would be larger, wherever that is.
 */
export function readEventPage(
  reader: PageReader,
  sessionId: SessionId,
  options: { before?: number; limit: number },
): EventPage {
  const summary = reader.summaryOf(sessionId);
  const room = ANSWER_MAX_BYTES - Buffer.byteLength(JSON.stringify({ events: [], isFirst: false, startsInTurn: false }));
  const taken: PagedEvent[] = [];
  /** What the taken events have of the room. */
  let held = 0;
  /** Tool calls on the page whose start is not on it yet. */
  const open = new Set<string>();
  /** What the page holds of the turn it goes back into: since the last prompt it took, or its end. */
  let turn = { bytes: 0, events: 0 };
  let enough = false;
  let ending: { isFirst: boolean; startsInTurn: boolean } | undefined;

  /** Takes the next older event, or ends the page before it. True when the page is complete. */
  const take = (whole: PagedEvent): boolean => {
    // A prompt was taken when there were enough: the turn starts there.
    if (enough) {
      ending = { isFirst: false, startsInTurn: false };
      return true;
    }
    const { event, bytes } = fitEvent(whole, room);
    if (taken.length > 0) {
      if (held + bytes > room) {
        ending = { isFirst: false, startsInTurn: turn.events > 0 };
        return true;
      }
      // Only a turn this large may be cut, and only where none of its tool calls is cut; past four times that,
      // anywhere between two events, for a tool call whose start never comes.
      const tooLarge = turn.bytes + bytes > PAGE_BYTES || turn.events >= PAGE_EVENTS;
      const far = turn.bytes + bytes > PAGE_HARD_FACTOR * PAGE_BYTES || turn.events >= PAGE_HARD_FACTOR * PAGE_EVENTS;
      if (tooLarge && turn.events > 0 && (open.size === 0 || far)) {
        ending = { isFirst: false, startsInTurn: true };
        return true;
      }
    }
    taken.push(event);
    held += bytes;
    // Of the event as the log has it: a tool call stays whole also when a part of it goes without its payload.
    const call = toolCallOf(whole);
    if (call?.starts) {
      open.delete(call.id);
    } else if (call) {
      open.add(call.id);
    }
    if (event.kind === "prompt") {
      enough = taken.length >= options.limit;
      // Whatever comes next is of the turn before.
      turn = { bytes: 0, events: 0 };
      open.clear();
    } else {
      turn = { bytes: turn.bytes + bytes, events: turn.events + 1 };
    }
    return false;
  };

  let run: Run | undefined;
  const endRun = (): boolean => {
    if (!run) {
      return false;
    }
    const done = run;
    run = undefined;
    return take(joined(done, done.texts.reverse(), false));
  };

  let cursor = options.before ?? Number.MAX_SAFE_INTEGER;
  walk: for (;;) {
    const rows = reader.eventsBefore(sessionId, cursor, LOG_READ_BATCH);
    for (const row of rows) {
      const chunk = row.payload === undefined ? undefined : textChunkOf(row);
      if (chunk && run && run.kind === chunk.kind && run.messageId === chunk.messageId) {
        run.texts.push(chunk.text);
        run.first = row;
        continue;
      }
      if (endRun()) {
        break walk;
      }
      if (chunk) {
        run = { kind: chunk.kind, messageId: chunk.messageId, texts: [chunk.text], first: row, last: row };
        continue;
      }
      if (!isSuperseded(row, summary) && take(paged(row))) {
        break walk;
      }
    }
    const oldest = rows.at(-1);
    if (oldest === undefined || rows.length < LOG_READ_BATCH) {
      if (!endRun()) {
        ending = { isFirst: true, startsInTurn: false };
      }
      break;
    }
    cursor = oldest.seq;
  }
  const end = ending ?? { isFirst: true, startsInTurn: false };
  return { events: taken.reverse(), ...end };
}
