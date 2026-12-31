import { type BackendHooks, promptAttachments } from "@aaroncx/engine";
import { type ErrorPayload, type EventRecord, type OptionsChangedPayload, PICTURE_KIND, type TurnEndedPayload } from "@aaroncx/protocol";

const payloadOf = (event?: EventRecord) => (event?.payload ?? {}) as Partial<ErrorPayload & TurnEndedPayload & OptionsChangedPayload>;

/**
 * What stands behind the sentence that an answer failed, where it can have been for a picture (decision record 0024). opencode and Codex
 * send the whole chat again with every message, so a picture that the model's server refuses is the end of it, and neither says so. Where
 * the model has answered since the last one came, it takes them all, and the reason is another. `unread` is what the log says of a message
 * that the agent did not take for its picture: it has none of that.
 */
export function orAPicture(hooks: BackendHooks, unread = ""): string {
  const events = hooks.replayTurns?.() ?? [];
  const isUnread = (at: number) => payloadOf(events.slice(at + 1).find((event) => payloadOf(event).turn !== undefined)).message === unread;
  const picture = events.findLastIndex(({ kind, payload }, at) => kind === "prompt" && promptAttachments(payload).some((each) => each.kind === PICTURE_KIND) && !isUnread(at));
  if (picture === -1) {
    return "";
  }
  /** All before the message whose answer failed. A model that somebody chose since then is for the next one. */
  const before = events.slice(0, events.findLastIndex(({ kind }) => kind === "prompt"));
  const models = before.flatMap((event) => (event.kind === "options_changed" ? [payloadOf(event)] : (payloadOf(event).turn ?? [])));
  const isTaken = before
    .slice(picture)
    .some((event) => event.kind === "turn_ended" && payloadOf(event).stopReason !== "cancelled" && payloadOf(event).turn?.model === models.at(-1)?.model);
  return isTaken ? "" : " If it was a picture, start a new chat: this one sends it again with every message.";
}
