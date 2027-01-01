import type { ContentBlock } from "@agentclientprotocol/sdk";
import { type EventRecord, type HandoverAi, modelInId, PICTURE_KIND, type SessionMode } from "@aaroncx/protocol";
import { attachmentOf } from "./attachments.ts";
import { plainName } from "./gated-harness.ts";
import { aiOf, type NextAi, type SessionAi } from "./next-tables.ts";
import type { Receiver } from "./session.ts";
import type { RunOptions } from "./store.ts";
import { sessionUpdateOf, textChunkOf } from "./summary.ts";
import { dayOf, startOfDay } from "./usage.ts";
import { beginsWithCommand, refusesCommand } from "./vendor-commands.ts";

/**
 * The words in which a chat says that another AI goes on at a limit, or why none does, and what of that is read from its log and from
 * the person's list. Who goes on, and when, is SessionManager's.
 */

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Of each of these days its name says which one it is: in a week the same name comes again. */
const DAYS_BY_NAME = 7;

/** A moment as a person at this computer names it: "16:20" today, "Thursday 14:00" in the days after it, and with the date from then on. */
export function momentOf(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const clock = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  const [day, today] = [dayOf(at), dayOf(now)];
  const later = Array.from({ length: DAYS_BY_NAME }, (_, n) => n).find((n) => dayOf(startOfDay(today, n)) === day);
  return later === 0 ? clock : `${later === undefined ? day : WEEKDAYS[at.getDay()]} ${clock}`;
}

/** What a sentence says of an AI at its limit. */
export const atItsLimit = (until: string | undefined): string =>
  until === undefined ? "is at its limit and did not say until when" : `is at its limit until ${momentOf(until)}`;

/** Why an AI does not go on, where its model is too small for what it would have to read. */
export const hasNoRoom = (name: string): string => `${name} has no room for this chat`;

/**
 * The chat's line for a person: who goes on with their message. `limit` is absent where the one before was at none, and `passed` says why
 * each before this one in the list could not.
 */
export function goesOn(limit: string | undefined, passed: string[], name: string): string {
  const who = `${passed.length === 0 ? "" : `${passed.join(", ")}, so `}${name} goes on here with your message.`;
  return limit === undefined ? who : `${limit}. ${who}`;
}

/** The error that ends the turn where nobody of the list could go on. `back` is what it takes beside that, or "" (shouldWorkAgain, bringsBack). */
export const nobodyCould = (limit: string, passed: string[], back: string): string =>
  `${limit}. Nobody could take over: ${passed.join(", ")}. Your message is not finished. Send it again when one of them works.${back}`;

/** The same where nobody was to go on any more. `when` is when the person can send the message again. */
export const nobodyMay = (limit: string, why: string, when = "when you want"): string =>
  `${limit}. No other AI took over: ${why}. Your message is not finished. Send it again ${when}.`;

/** How the chat's first AI gets it again, where that one is past its limit by now. */
export const shouldWorkAgain = (name: string, id: string): string => ` ${name} should work again: monad back ${id}`;

/** The same for those who were at their limit in this chat before: without it nobody passes the chat on to them, also once they work. */
export const bringsBack = (names: string[], id: string): string => ` For ${names.join(" or ")} run this first: monad back ${id}`;

/**
 * The chat's line for a person as its first AI has it again, to whom nothing was sent yet. `others` is who did something meanwhile, if anybody,
 * and `ends` the mode that is over with it (endsMode).
 */
export const comesBack = (first: string, others: string[], ends?: SessionMode): string =>
  [
    `${first} goes on here from your next message.`,
    ...(others.length === 0 ? [] : [`It hears what ${new Intl.ListFormat("en-GB").format(others)} did.`]),
    ...(ends === undefined ? [] : [endsMode(first, ends)]),
  ].join(" ");

/** What becomes of a review or a fix in a chat whose first AI is only for a session that a person talks with. */
export const endsMode = (first: string, mode: SessionMode): string => `${first} has no ${mode} mode, so that has ended, and it asks before it does something.`;

/** What somebody can do who wants something of the first AI of a chat while another one stands in for it. */
export const toGoBack = (id: string, first: string): string => `To go back to ${first}, on the computer: monad back ${id}`;

/** What somebody hears who chooses another harness for a chat in which `now` stands in for `first`. */
export const standsInHere = (id: string, now: string, first: string): string =>
  `${now} stands in for ${first} in this chat, and no other agent can be chosen for it. ${toGoBack(id, first)}`;

/** The vendor's own words, as a sentence that another one can follow. */
export const asSentence = (said: string): string => `${said}${/[.!?]$/.test(said) ? "" : "."}`;

/** A folder as the shell of this computer takes it for one word, in a command that a person types. */
function asOneWord(folder: string): string {
  if (process.platform === "win32") {
    return /^[\w:.\\/-]+$/.test(folder) ? folder : `"${folder}"`; // No name has such a quote there.
  }
  return /^[\w:./-]+$/.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`;
}

/** The vendor's own words, and behind them what would have had another AI go on. Only the top of a git repository can be registered. */
export const onlyRegistered = (said: string, folder: string, isTop: boolean): string =>
  isTop
    ? `${asSentence(said)} Another AI takes over only in a registered folder: monad project add ${asOneWord(folder)}`
    : `${asSentence(said)} Another AI takes over only in a chat that was started in a registered folder, and that is always the top of a git repository.`;

/**
 * Why an AI does not go on, as a clause of such a sentence, from what its backend tells a person of it (BackendSetupError.shown, or the words
 * of a RequestError). That is a sentence too, mostly one that begins with the AI's name, and what to do is a second one: so the first is the
 * clause by itself then, and behind `what` in every other case.
 */
export function clauseOf(name: string, what: string, shown: string): string {
  const [first = shown] = shown.split(/\.(?:\s|$)|\n/, 1);
  return first.startsWith(`${name} `) ? first : `${name} ${what} (${first})`;
}

/** What an AI runs on and what people call it: by the list, where that has this very model, and otherwise by its harness or its own name. */
function named({ backend, model, effort }: RunOptions, list: readonly NextAi[]): HandoverAi {
  const modelOf = (on: RunOptions) => modelInId(on.backend) ?? on.model;
  const listed = list.find((each) => each.ai === aiOf(backend, model) && modelOf(each) === modelOf({ backend, model }));
  return {
    backend,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    name: listed?.name ?? plainName(backend),
  };
}

/** What a chat calls everybody in its sentences: the list with such names, and a name for what the chat runs on or ran on. */
export interface Names {
  list: NextAi[];
  nameOf: (on: RunOptions) => HandoverAi;
}

/**
 * Two can have one name: a model in monad's own loop and in Claude Code, one that two servers have, and opencode with two providers. Each of
 * these has its id behind it, or a sentence would say of one name that it cannot go on and that it does. `others` are those that the chat
 * has or had, which need not be on the list.
 */
export function namesIn(list: readonly NextAi[], others: readonly RunOptions[]): Names {
  const nameOf = (on: RunOptions): HandoverAi => {
    const [ai, its] = [aiOf(on.backend, on.model), named(on, list)];
    const isShared = [...list, ...others].some((other) => aiOf(other.backend, other.model) !== ai && named(other, list).name === its.name);
    return isShared ? { ...its, name: `${its.name} (${ai})` } : its;
  };
  return { list: list.map((entry) => ({ ...entry, name: nameOf(entry).name })), nameOf };
}

/**
 * Why one of the list does not go on here, as far as monad knows it by itself, or undefined. `had` is what the session had with it
 * before, and `receiver` who gets the chat as the computer is set up now.
 */
export function whyPassedOver(entry: NextAi, had: SessionAi | undefined, receiver: Receiver | undefined, prompt: readonly ContentBlock[]): string | undefined {
  if (had?.limitedUntil !== undefined && Date.parse(had.limitedUntil) > Date.now()) {
    return atItsLimit(had.limitedUntil);
  }
  if (had?.leftAt !== undefined) {
    return "reached its limit in this chat before";
  }
  if (receiver === undefined) {
    return "is not set up any more";
  }
  if (receiver.mark !== entry.mark) {
    return "is set up in another way than you agreed to";
  }
  // `/ word` is one to Codex and to nobody else.
  return beginsWithCommand(entry.backend, prompt) || refusesCommand(entry.backend, prompt) ? "would take your message for a command" : undefined;
}

export const hasPicture = (prompt: readonly ContentBlock[]): boolean => prompt.some((block) => block.type === "image" || attachmentOf(block)?.kind === PICTURE_KIND);

/** The calls in these events that nobody said the end of, each with the vendor's word for the session. */
export function callsWithoutEnd(events: readonly EventRecord[]): Array<{ sessionId: string; toolCallId: string }> {
  const open = new Map<string, string>();
  for (const event of events) {
    const { sessionUpdate, toolCallId, status } = sessionUpdateOf(event) ?? {};
    if ((sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") || typeof toolCallId !== "string") {
      continue;
    }
    if (status === "completed" || status === "failed") {
      open.delete(toolCallId);
    } else if (sessionUpdate === "tool_call" || open.has(toolCallId)) {
      open.set(toolCallId, (event.payload as { sessionId: string }).sessionId);
    }
  }
  return [...open].map(([toolCallId, sessionId]) => ({ sessionId, toolCallId }));
}

/**
 * What of the words of an error the vendor wrote into the chat as well, as if the AI had said it (Handover.said), or undefined. What
 * Codex says of a conversation that it was making shorter has an introduction in the error, "Error running remote compact task: ", that
 * the chat need not have.
 */
export function saidInChat(events: readonly EventRecord[], message: string): string | undefined {
  const chat = events.flatMap((event) => textChunkOf(event) ?? []).filter(({ kind }) => kind === "agent_message_chunk");
  const text = chat.map(({ text }) => text).join("").trimEnd();
  const introduced = message.indexOf(": ");
  return [message, introduced === -1 ? "" : message.slice(introduced + 2)].map((words) => words.trim()).find((words) => words !== "" && text.endsWith(words));
}
