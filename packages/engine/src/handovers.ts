import { type ErrorPayload, type EventRecord, parseBackendId, type TurnEndedPayload } from "@aaroncx/protocol";
import { aiOf } from "./next-tables.ts";
import { type StoryOptions, storyOf } from "./story.ts";
import { handoverOf, type LogEntry } from "./summary.ts";

/**
 * What a session's log says of the AIs that had it one after the other: which part of it each of them was there for, and what one that
 * was not has to be told. That another one has the session from there on is an event (HandoverSchema).
 */

/**
 * Of these events those that an AI was there for: from each time on that it got the session, until that was passed on. The message at
 * which another one reached its limit is of both. All of them where the log has no change of the AI.
 */
export function ownPart<E extends LogEntry>(events: E[], ai: string): E[] {
  const first = events.map(handoverOf).find((handover) => handover !== undefined);
  if (first === undefined) {
    return events;
  }
  const own: E[] = [];
  let hasIt = aiOf(first.from.backend, first.from.model) === ai;
  let prompt: E | undefined;
  for (const event of events) {
    const handover = handoverOf(event);
    if (handover !== undefined) {
      hasIt = aiOf(handover.to.backend, handover.to.model) === ai;
      if (hasIt && handover.why === "limit" && prompt !== undefined) {
        own.push(prompt);
      }
    }
    if (hasIt) {
      own.push(event);
    }
    prompt = event.kind === "prompt" ? event : prompt;
  }
  return own;
}

/** The prompts of a session's log but those that monad never let out (ErrorPayload.notSent). */
export function promptsLetOut(events: readonly EventRecord[]): EventRecord[] {
  const notSent = new Set(events.map(({ kind, payload }) => (kind === "turn_ended" || kind === "error" ? (payload as ErrorPayload | TurnEndedPayload).notSent : undefined)));
  return events.filter(({ kind, seq }) => kind === "prompt" && !notSent.has(seq));
}

/**
 * Whether the vendor's conversation of an AI has a message in it. The one at which the AI got the session counts only once its turn ended on
 * it: a vendor's program can end before it has the message. `waits` is the prompt that has yet to go out.
 */
export function hasMessages(events: EventRecord[], ai: string, waits?: number): boolean {
  const own = ownPart(events, ai);
  const handedOver = new Set(own.flatMap((event, at) => (handoverOf(event)?.why === "limit" ? [own[at - 1]?.seq] : [])));
  const endedOnIt = (at: number) => {
    const { turn } = (turnEnd(own, at)?.payload ?? {}) as ErrorPayload | TurnEndedPayload;
    return turn !== undefined && aiOf(turn.backend, turn.model) === ai;
  };
  return promptsLetOut(own).some(({ seq }) => seq !== waits && (!handedOver.has(seq) || endedOnIt(seq)));
}

/** How long a record may be. A local model has a much smaller conversation, in Claude Code and in monad's own loop. */
const ROOM = 60_000;
const ROOM_OF_LOCAL = 24_000;

/** What `recordFor` has to know beside the log. */
export interface Reader extends Pick<StoryOptions, "behind" | "folder" | "home" | "clean"> {
  backend: string;
  /** The number in the log of the prompt that the reader gets now. */
  prompt: number;
}

/**
 * What goes before a message to an AI that does not know all of its chat (storyOf), or "" where there is nothing that it has to hear.
 * Undefined where the log has nobody who went on for another one, as far as this monad can read it: that AI was told nothing then.
 * `events` is the whole log.
 */
export function recordFor(events: readonly EventRecord[], { backend, prompt, ...reader }: Reader): string | undefined {
  const handovers = events.flatMap((event) => {
    const handover = handoverOf(event);
    return handover === undefined ? [] : [{ seq: event.seq, ...handover }];
  });
  const [first, last] = [handovers[0], handovers.at(-1)];
  if (first === undefined || last === undefined) {
    return undefined;
  }
  // Either the AI before had begun with this very message, or it is a new one, and then the record ends before it.
  const goesOn = last.why === "limit" && last.seq > prompt;
  const told = goesOn ? events : events.filter(({ seq }) => seq < prompt);
  const unfinished = () => {
    const message = promptsLetOut(told).at(-1);
    return message !== undefined && !isAnswered(told, message.seq);
  };
  const answered = () => {
    const limit = handovers.findLast(({ why, from }) => why === "limit" && aiOf(from.backend, from.model) === aiOf(last.to.backend, last.to.model));
    return limit !== undefined && isAnswered(told, limit.seq);
  };
  const story = storyOf(told, {
    ...reader,
    situation: goesOn
      ? { kind: "limit", prompt }
      : last.why === "limit"
        ? { kind: "later", unfinished: unfinished() }
        : { kind: "return", answered: answered(), unfinished: unfinished() },
    before: last.from.backend,
    ais: [{ from: 0, name: first.from.name }, ...handovers.map(({ seq, to }) => ({ from: seq, name: to.name }))],
    room: /^(claude-local|native)$/.test(parseBackendId(backend)?.kind ?? "") ? ROOM_OF_LOCAL : ROOM,
    said: handovers.flatMap(({ said }) => said ?? []),
  });
  return story ?? "";
}

/** The end of the turn that ran at this place of the log. */
const turnEnd = (events: readonly EventRecord[], at: number): EventRecord | undefined =>
  events.find(({ seq, kind, payload }) => seq > at && (kind === "turn_ended" || (kind === "error" && (payload as ErrorPayload).turn !== undefined)));

/** Whether that turn came to an answer, and not to a stop, a failure or the end of monadd. */
function isAnswered(events: readonly EventRecord[], at: number): boolean {
  const end = turnEnd(events, at);
  return end?.kind === "turn_ended" && (end.payload as TurnEndedPayload).stopReason === "end_turn";
}
