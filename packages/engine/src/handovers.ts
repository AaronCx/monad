import { type ErrorPayload, type EventRecord, type Handover, modelInId, type OptionsChangedPayload, parseBackendId, type TurnEndedPayload } from "@aaroncx/protocol";
import { plainName } from "./gated-harness.ts";
import { aiOf } from "./next-tables.ts";
import type { RunOptions } from "./store.ts";
import { type StoryAi, type StoryOptions, storyOf, whoDid } from "./story.ts";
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

/**
 * These events of a session and the one by which another AI gets it, for the message that goes out to that one in the step that writes it:
 * the record has to be in the message before the log can have the event.
 */
export function withHandover(events: EventRecord[], sessionId: string, handover: Handover): EventRecord[] {
  const seq = (events.at(-1)?.seq ?? 0) + 1;
  return [...events, { seq, sessionId, ts: new Date().toISOString(), kind: "error", payload: { message: "", notice: true, handover } satisfies ErrorPayload }];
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

/** Each time that another AI got the session, with its place in the log. */
const handoversIn = (events: readonly EventRecord[]): Array<Handover & { seq: number }> =>
  events.flatMap((event) => {
    const handover = handoverOf(event);
    return handover === undefined ? [] : [{ seq: event.seq, ...handover }];
  });

/**
 * What a record has to know of the AIs that a log is of, and of what their vendors said of a limit. A model of monad's own goes by its name,
 * so another one that somebody chooses for the session is somebody else, from the next message on. Who gave an answer is in the end of
 * that: one of another provider that was chosen after the message has it still, where nobody had begun with it.
 */
function aisIn(events: readonly EventRecord[], handovers: ReturnType<typeof handoversIn>): Pick<StoryOptions, "ais" | "said"> {
  const known = handovers.flatMap(({ from, to }) => [from, to]);
  const nameOf = ({ backend, model }: RunOptions) =>
    known.find((ai) => aiOf(ai.backend, ai.model) === aiOf(backend, model) && modelInId(ai.backend) === modelInId(backend))?.name ?? plainName(backend);
  const ais: StoryAi[] = [{ from: 0, name: known[0]?.name ?? "" }];
  const speaks = (from: number, name: string) => {
    if (ais.at(-1)?.from === from) {
      ais.pop();
    }
    if (ais.at(-1)?.name !== name) {
      ais.push({ from, name });
    }
  };
  let chosen: RunOptions | undefined = known[0];
  let begun: number | undefined; // Where what runs now has the message from.
  for (const event of events) {
    const { kind, payload, seq } = event;
    const handover = handoverOf(event);
    const turn = kind === "turn_ended" || kind === "error" ? (payload as ErrorPayload | TurnEndedPayload).turn : undefined;
    if (kind === "options_changed") {
      chosen = payload as OptionsChangedPayload;
    } else if (chosen && (kind === "prompt" || handover)) {
      chosen = handover?.to ?? chosen;
      begun = seq;
      speaks(seq, nameOf(chosen));
    } else if (turn && begun !== undefined) {
      speaks(begun, nameOf(turn));
    }
  }
  return { ais, said: handovers.flatMap(({ said }) => said ?? []) };
}

/**
 * Who did something in a session since its first AI was left last, by name: of them it hears as it is back. One that reached its limit before
 * it did anything is none of them, and neither is one whose vendor never got the message. `events` is the whole log, without that return.
 */
export function didMeanwhile(events: readonly EventRecord[]): string[] {
  const handovers = handoversIn(events);
  const left = handovers[handovers.findLastIndex(({ why }) => why === "back") + 1];
  return left === undefined ? [] : whoDid(events, left.seq, aisIn(events, handovers));
}

/**
 * What goes before a message to an AI that does not know all of its chat (storyOf), or "" where there is nothing that it has to hear.
 * Undefined where the log has nobody who went on for another one, as far as this monad can read it: that AI was told nothing then.
 * `events` is the whole log.
 */
export function recordFor(events: readonly EventRecord[], { backend, prompt, ...reader }: Reader): string | undefined {
  const handovers = handoversIn(events);
  const last = handovers.at(-1);
  if (last === undefined) {
    return undefined;
  }
  // Either the AI before had begun with this very message, or it is a new one, and then the record ends before it.
  const goesOn = last.why === "limit" && last.seq > prompt;
  const told = goesOn ? events : events.filter(({ seq }) => seq < prompt);
  const before = promptsLetOut(told).findLast(({ seq }) => seq < prompt);
  const unfinished = before !== undefined && !isAnswered(told, before.seq);
  // One that never got the message reached no limit and did nothing here, whoever it was to go on for.
  const had = handovers.filter(({ neverGotIt }) => !neverGotIt);
  const limit = had.findLast(({ why, from }) => why === "limit" && aiOf(from.backend, from.model) === aiOf(last.to.backend, last.to.model));
  const answered = limit && isAnswered(told, limit.seq);
  const story = storyOf(told, {
    ...reader,
    situation: goesOn
      ? { kind: "limit", prompt, unfinished, answered }
      : last.why === "limit"
        ? { kind: "later", unfinished, answered }
        : { kind: "return", answered: answered ?? false, unfinished },
    before: (had.at(-1) ?? last).from.backend,
    ...aisIn(events, handovers),
    room: /^(claude-local|native)$/.test(parseBackendId(backend)?.kind ?? "") ? ROOM_OF_LOCAL : ROOM,
  });
  return story ?? "";
}

/**
 * A session's log for monad's own loop, which keeps no conversation and makes its messages of this at every turn: the prompts that went out
 * and all updates. Where the chat came to it from another AI, all before that is one made-up prompt with the record, and behind it come the
 * message with which the chat came and what was since. So no call, picture or token count of another AI's is among its own.
 *
 * It goes by the last change in the log, and the record is of the log up to there. So it has the same words at every later turn, and the
 * server need not read them again. That change is always one at a limit: the loop reaches none, so nobody brings it back.
 *
 * The change names its message, which need not be the last one before it: another monadd on the same database can have sent one meanwhile,
 * and then the loop goes on there too. `prompt` is the message of the turn that reads the log. Where that stands before the change, the
 * loop goes on with it, and with the one of the change at every other turn. The record has whichever it is not.
 */
export function logForLoop(events: EventRecord[], { prompt, ...reader }: Omit<Reader, "prompt" | "behind"> & { prompt?: number }): EventRecord[] {
  const letOut = new Set(promptsLetOut(events));
  const at = events.findLastIndex((event) => handoverOf(event) !== undefined);
  const before = events.slice(0, at + 1);
  const since = events.slice(at + 1).filter((event) => event.kind === "update" || letOut.has(event));
  const named = before.map(handoverOf).at(-1)?.prompt;
  const waited = before.filter((event) => letOut.has(event));
  const handed = waited.find(({ seq }) => seq === prompt) ?? waited.findLast(({ seq }) => named === undefined || seq === named);
  if (handed === undefined) {
    return since;
  }
  const record = recordFor(before, { ...reader, prompt: handed.seq, behind: 0 });
  const told = { ...handed, payload: { sessionId: handed.sessionId, prompt: [{ type: "text", text: record }] } };
  return [...(record ? [told] : []), handed, ...since];
}

/** The end of the turn that ran at this place of the log. */
const turnEnd = (events: readonly EventRecord[], at: number): EventRecord | undefined =>
  events.find(({ seq, kind, payload }) => seq > at && (kind === "turn_ended" || (kind === "error" && (payload as ErrorPayload).turn !== undefined)));

/** Whether that turn came to an answer, and not to a stop, a failure or the end of monadd. */
function isAnswered(events: readonly EventRecord[], at: number): boolean {
  const end = turnEnd(events, at);
  return end?.kind === "turn_ended" && (end.payload as TurnEndedPayload).stopReason === "end_turn";
}
