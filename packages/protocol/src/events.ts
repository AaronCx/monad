import { z } from "zod";
import { BackendIdSchema, StoredBackendIdSchema } from "./backend.ts";
import { PermissionsSchema, SessionIdSchema, TimestampSchema } from "./session.ts";

/**
 * Every kind of event the daemon appends to a session's log.
 *
 * Payload contract per kind:
 * - session_created: the SessionRecord at creation time
 * - prompt: the ACP session/prompt request params, verbatim
 * - update: the ACP session/update notification params, verbatim, but for
 *   _meta["monad.sh/decidedBy"] on the end of a call that the vendor decided
 *   about by itself (decision record 0018). This includes non-message kinds such as available_commands_update and
 *   usage_update; the log must never assume message or tool updates only.
 * - permission_requested: the ACP session/request_permission params, verbatim,
 *   with the question's key added as _meta["monad.sh/questionKey"], and
 *   what the SDK could not read of it, if anything, as _meta["monad.sh/unread"]
 * - permission_resolved: the ACP session/request_permission response
 *   (outcome) plus resolution metadata (PermissionResolutionMetaSchema): by,
 *   optionId, toolCallId, requestSeq, deviceId, and an optional message
 *   explaining a policy rejection or a question that nobody answered. M1
 *   events carried the bare response; readers must treat the metadata as
 *   optional.
 * - worktree_ready: review playbook step 1 (WorktreeReadyPayload)
 * - checks: review playbook step 2, the full CheckRunResults
 * - review_report: the parsed ReviewReport, or { structured: false, raw }
 * - turn_ended: { stopReason, turn?, notSent?, becomes? }
 * - error: { message, turn?, notSent?, becomes?, ...context }; one with `turn` ended a turn in place of turn_ended, one with `limit` did
 *   that at a limit where nobody went on (ReachedLimitSchema), and from one with `handover` on another AI has the session (HandoverSchema)
 * - options_changed: what runs from the next prompt on, and who chose it (OptionsChangedPayload)
 * - permissions_changed: who says yes from here on, who chose it, and why (PermissionsChangedPayload)
 * - mixed_cancelled: null, invalidates pending mixed previews across daemons
 * - closed: null
 */
export const EventKindSchema = z.enum([
  "session_created",
  "prompt",
  "update",
  "permission_requested",
  "permission_resolved",
  "worktree_ready",
  "checks",
  "review_report",
  "turn_ended",
  "options_changed",
  "permissions_changed",
  "mixed_cancelled",
  "error",
  "closed",
]);
export type EventKind = z.infer<typeof EventKindSchema>;

/**
 * Payloads are stored and returned verbatim (z.unknown()), never reshaped:
 * vendor updates carry fields monad must not strip or reorder.
 */
export const EventRecordSchema = z.object({
  /** Log-wide sequence number, assigned by SQLite, strictly increasing. */
  seq: z.number().int().positive(),
  sessionId: SessionIdSchema,
  ts: TimestampSchema,
  kind: EventKindSchema,
  payload: z.unknown(),
});
export type EventRecord = z.infer<typeof EventRecordSchema>;

/**
 * Who resolved a permission request, besides a paired device (deviceLabel).
 * Policies stamp policy:interactive, policy:review or
 * policy:fix; anything a human at the computer answered (including forwarded
 * fix-mode executes) is stamped human, and so is a cancel there.
 * policy:sandbox is the allow-everything policy
 * of `monad exec` in a disposable container, never of a daemon session.
 * policy:skip is monad's own yes in a session where a person chose that nothing
 * asks (decision record 0018). A
 * policy never picks allow_always or reject_always; only a human can, at the
 * computer. "agent" is a question that nobody answered: the agent took it back,
 * or its process ended, also as monadd stopped, or the command line that was asked
 * had nobody to ask.
 */
export const PermissionResolvedBySchema = z.enum([
  "human",
  "policy:interactive",
  "policy:review",
  "policy:fix",
  "policy:sandbox",
  "policy:skip",
  "agent",
]);
export type PermissionResolvedBy = z.infer<typeof PermissionResolvedBySchema>;

/** What `by` says for anyone but a device, and "this" and "computer" of AnswerReceipt. */
const RESERVED_BY = new Set(["human", "computer", "this", "agent", "monad"]);

/**
 * How a paired device is named where a question says who answered it: by its name, which the phone chose. A name
 * that means someone else there ("computer", "policy:fix", in any case) is quoted, so no phone passes for one.
 */
export function deviceLabel(name: string): string {
  const folded = name.toLowerCase();
  return RESERVED_BY.has(folded) || folded.startsWith("policy:") ? `phone "${name}"` : name;
}

/**
 * Metadata merged into the permission_resolved event payload beside the ACP
 * response. Optional fields stay absent when unknown (cancelled outcomes
 * have no optionId; some requests carry no toolCall).
 */
export const PermissionResolutionMetaSchema = z.object({
  /** PermissionResolvedBySchema, or the device that answered or cancelled (deviceLabel). */
  by: z.string(),
  optionId: z.string().optional(),
  toolCallId: z.string().optional(),
  /** The seq of the permission_requested this resolves: two requests can name one tool call. */
  requestSeq: z.number().int().positive().optional(),
  /** Set when a paired device answered or cancelled (decision record 0014): its id, which no name can imitate. */
  deviceId: z.string().optional(),
  /** Human-readable reason for a policy rejection, or why nobody answered, for the transcript. */
  message: z.string().optional(),
});
export type PermissionResolutionMeta = z.infer<typeof PermissionResolutionMetaSchema>;

/**
 * In the event that ends a turn (turn_ended or error): the seq of its prompt, when monad never let that out to an agent or
 * a model, whatever the reason. It stands in the log, and is in nothing that is sent later. A message that waits again
 * gets a prompt of its own as it goes out. One that was let out is not named, also when no server took its request.
 */
const notSent = z.number().int().positive().optional();

/**
 * Beside every notSent since details-v1: what becomes of that message, as it was decided in the step that wrote the event.
 * `waits`: it is in the queue again, for a person or for what the event says. `goes_on`: monad sends it now, without anybody.
 * `dropped`: it is out for good, and nothing sends it.
 */
export const UnsentSchema = z.enum(["waits", "goes_on", "dropped"]);
export type Unsent = z.infer<typeof UnsentSchema>;
const becomes = UnsentSchema.optional();

/**
 * details-v1: what a held queue waits for, in the words of OptionRefusedPayload.waits and two more. `message`: a person's
 * message, after a stop, a failure or a restart, and for whatever is not one of the others. `choice`: another choice of the
 * model or effort alone. `asking`: that the session asks again, since nothing asks there and the first message was not signed
 * for that. `switch`: the end of the switch of its mode that runs, if that fails. Where it is not `message`, the queue goes on
 * by itself then; a message lets it try at any time, signed where messages are signed.
 */
export const HeldForSchema = z.enum(["message", "choice", "asking", "switch"]);
export type HeldFor = z.infer<typeof HeldForSchema>;

const tokenCount = z.int().nonnegative();

/**
 * What one model used in a turn. `input` is all that went in, and `cached` (read from a cache) and `cacheWrite` (written to one) are
 * parts of it. `output` is all that came out, thinking included. So input and output together are the whole.
 */
export const TurnTokensSchema = z.object({
  /** As the vendor names it. Absent where nobody said. */
  model: z.string().optional(),
  input: tokenCount,
  cached: tokenCount,
  cacheWrite: tokenCount,
  output: tokenCount,
});
export type TurnTokens = z.infer<typeof TurnTokensSchema>;

/**
 * In the event that ends a turn whose message was let out, and in no other: never beside `notSent`. So of an `error` it says that this
 * one ended a turn. Logs from before usage-v1 do not have it.
 */
export const TurnSchema = z.object({
  /** What the message went out on, whatever the session has since. */
  backend: StoredBackendIdSchema,
  /** The model chosen for it; for a native session its backend's. Absent for the vendor's own. */
  model: z.string().optional(),
  /** One row per model, the largest first. Absent is "not known", which is never the same as none. */
  tokens: z.array(TurnTokensSchema).min(1).optional(),
  /** The turn used more than `tokens` says, or can have. */
  partial: z.literal(true).optional(),
});
export type Turn = z.infer<typeof TurnSchema>;
const turn = TurnSchema.optional();

/** Payload of a turn_ended event. */
export const TurnEndedPayloadSchema = z.object({
  stopReason: z.string(),
  turn,
  notSent,
  becomes,
});
export type TurnEndedPayload = z.infer<typeof TurnEndedPayloadSchema>;

/**
 * Payload of an options_changed event (decision record 0014, "Model and effort"): what the session's next prompt runs
 * with. An absent model or effort is the vendor's own.
 */
export const OptionsChangedPayloadSchema = z.object({
  /** A native session's id names its model and its provider, so it changes with them. Never the harness. */
  backend: BackendIdSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  /**
   * Only where this change was a person's agreement that the provider gets the whole chat: the sentence that was agreed to,
   * word for word (decision record 0017).
   */
  agreed: z.string().optional(),
  /** Who chose it: "human" at the computer, or the device (deviceLabel). */
  by: z.string(),
  deviceId: z.string().optional(),
});
export type OptionsChangedPayload = z.infer<typeof OptionsChangedPayloadSchema>;

/**
 * Why a session changed who says yes (decision record 0018). `person`: somebody chose it, on a phone or at the computer.
 * The others only ever go back to ask: `hour`, an hour without a message; `restart`, its monadd is gone; `computer`, the
 * computer does not allow it any more; `mode`, a switch to review or fix; `closed`, its session was closed. And of `auto`
 * alone (auto-v1): `model`, the model has no automatic mode; `address`, the harness may talk to another address than its
 * vendor's; `harness`, it did not decide by itself in the way that monad counts on. `handover` is of both again: another AI goes on
 * in the session, and nobody chose that one for it.
 */
export const PermissionsReasonSchema = z.enum(["person", "hour", "restart", "computer", "mode", "closed", "model", "address", "harness", "handover"]);
export type PermissionsReason = z.infer<typeof PermissionsReasonSchema>;

/** Payload of a permissions_changed event. */
export const PermissionsChangedPayloadSchema = z.object({
  from: PermissionsSchema,
  to: PermissionsSchema,
  /** "human" at the computer, the device (deviceLabel), or "monad" where it ended by itself. */
  by: z.string(),
  deviceId: z.string().optional(),
  reason: PermissionsReasonSchema,
  /** For a person who reads the log: what is so from here on. */
  message: z.string(),
});
export type PermissionsChangedPayload = z.infer<typeof PermissionsChangedPayloadSchema>;

/** An AI that has a session: what it runs on, and its name for people. An absent model or effort is the vendor's own. */
export const HandoverAiSchema = z.object({
  backend: StoredBackendIdSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  name: z.string(),
});
export type HandoverAi = z.infer<typeof HandoverAiSchema>;

/**
 * In the error event that says so, always with `notice`: from here on another AI has the session. `limit`: the one before reached
 * its limit, and the last message goes out to this one. `back`: the one that had the session first has it again, from the next
 * message on. Nothing else says it: no options_changed is written beside it.
 */
export const HandoverSchema = z.object({
  why: z.enum(["limit", "back"]),
  from: HandoverAiSchema,
  to: HandoverAiSchema,
  /** Until when the one before is at its limit. Absent where its vendor did not say. */
  until: TimestampSchema.optional(),
  /** What its vendor wrote into the chat about the limit, as if the AI had said it. The record for the next one leaves it out. */
  said: z.string().optional(),
  /**
   * With `limit`, where the one before is at none: it was to go on with the last message for another one, and its vendor never got that. Who
   * had begun with the message and reached a limit is in the last of these events before this one that does not say so.
   */
  neverGotIt: z.literal(true).optional(),
  /**
   * With `limit`, the number in the log of the message with which the next one goes on. Another monadd on the same database can have sent
   * one behind it, so it need not be the last prompt before this event.
   */
  prompt: z.number().int().positive().optional(),
});
export type Handover = z.infer<typeof HandoverSchema>;

/**
 * In the error event that ends a turn because its AI is at a limit and no other one went on with the message. An app can offer by it what
 * fits; `message` is the same as without it. It is in no other error, so not in one about a burst, which is no limit, nor in the notice of a
 * takeover, nor where the turn was stopped as the limit came, by a person or as monadd ended. A monadd before next-v2 never says it.
 */
export const ReachedLimitSchema = z.object({
  /** Who is at the limit, as `message` names them and a handover would (HandoverAi.name). */
  name: z.string(),
  /** Until when. Absent where its vendor did not say. */
  until: TimestampSchema.optional(),
  /**
   * Why nobody went on. `off`: nobody but the one at its limit is on the person's list, or there is none. `nobody`: somebody else is, and
   * none of them could. That is so too where the only other one has the chat by then, because its vendor turned out never to have had the
   * message, or because another monadd gave it the chat meanwhile: `message` says that nobody took over, and why. `not_here`: the list is not
   * for this chat, for its folder or its mode or because it belongs to a pull request or a mixed session, or not for this message, a command
   * such as /compact.
   */
  next: z.enum(["off", "nobody", "not_here"]),
});
export type ReachedLimit = z.infer<typeof ReachedLimitSchema>;

/**
 * Payload of an error event. `heldFor` with `promptId` (details-v1) are in the two that say of a message that it waits, though
 * no turn ended over it: `asking`, it is at the front where nothing asks and was not signed for that; `message`, somebody
 * stopped the session before its first message was sent. The word is the queue's as the event was written.
 */
export const ErrorPayloadSchema = z.looseObject({
  message: z.string(),
  turn,
  notSent,
  becomes,
  heldFor: HeldForSchema.optional(),
  /** The id of a phone's message that the event is about, where it says so (also OptionRefusedPayloadSchema). */
  promptId: z.string().optional(),
  /**
   * The event only tells of something, and nothing failed: what a person or monad itself decided and what follows from that (a no
   * that ended the answer, a change that monad refused, a message that waits), or what still goes on (a command that runs). Absent
   * is "not known". It is never on an event that ends a turn in place of turn_ended, nor on one with `notSent`.
   */
  notice: z.literal(true).optional(),
  handover: HandoverSchema.optional(),
  /** Only with `turn`, and never beside `notice` or `handover`. */
  limit: ReachedLimitSchema.optional(),
});
export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;

/**
 * Payload of the error event for a phone's message that the vendor did not get, because it refused the session's model
 * or effort (decision record 0014, "Model and effort"). The message is at the front of the queue again, unless its phone
 * was revoked meanwhile.
 */
export const OptionRefusedPayloadSchema = ErrorPayloadSchema.extend({
  refused: z.enum(["model", "effort"]),
  /** The message's id. */
  promptId: z.string(),
  /**
   * What sends it, as it was at that moment: another choice alone, or a message too, signed where messages are signed. One
   * that waits there without a signature is taken back and sent again. Absent when another choice was made already, and
   * when nothing waits: `becomes` says which. An app reads the summary's signsMessages, and whether the queue is held, beside it.
   */
  waits: z.enum(["choice", "message"]).optional(),
});
export type OptionRefusedPayload = z.infer<typeof OptionRefusedPayloadSchema>;
