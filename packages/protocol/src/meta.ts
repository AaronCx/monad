import { z } from "zod";

/**
 * ACP extension surface monad adds on top of the protocol: _meta keys and
 * one custom notification. ACP reserves _meta for extension metadata and
 * underscore-prefixed method names for extension methods; SDK-based clients
 * silently drop notifications they have no handler for, so editors that do
 * not know monad are unaffected.
 */

/**
 * The HTTP transport gives no cross-stream ordering between a session/load
 * response (connection stream) and the replayed session/update notifications
 * (session stream), so the load response alone cannot mean "replay done".
 * monad's session/load response carries the number of updates it replayed
 * under this key; clients count incoming updates and treat the boundary
 * between replay and live at that count (decision record 0004).
 */
export const REPLAY_COUNT_META_KEY = "monad.sh/replayCount";

/**
 * _meta key on each session/list SessionInfo carrying monad's session status
 * (idle, running, waiting_for_permission, closed).
 */
export const SESSION_STATUS_META_KEY = "monad.sh/status";

/**
 * _meta key on session/new naming the session's backend id (BackendIdSchema). Absent = claude-acp. monadd's
 * answer names the backend it opened: one that predates this key ignores it and names none. In its answer to session/load it is the
 * backend that the replay begins with, which another one may have taken over from since: each such change is in the replay.
 */
export const BACKEND_META_KEY = "monad.sh/backend";

/**
 * _meta key on session/new naming the model that the session begins with, as its backend names it: "anthropic/claude-sonnet-5-6"
 * with opencode, which needs one (decision record 0021). A native backend's id has it already. monadd's answer names the model
 * back: one that predates this key ignores it.
 */
export const MODEL_META_KEY = "monad.sh/model";

/**
 * _meta key monadd refuses on session/new. Sessions monadd serves always get
 * the mode-aware policy; the sandbox policy exists only inside `monad exec`.
 */
export const POLICY_META_KEY = "monad.sh/policy";

/**
 * Extension notification the daemon sends to attached clients when an error
 * event is appended to a session's log (for example a failed vendor context
 * restore after a daemon restart). ACP has no error update kind, and these
 * must never be silent, so they ride their own extension method.
 */
export const ERROR_NOTIFICATION_METHOD = "_monad.sh/error";

export const MonadErrorNotificationSchema = z.looseObject({
  sessionId: z.string(),
  message: z.string(),
});
export type MonadErrorNotification = z.infer<typeof MonadErrorNotificationSchema>;

/**
 * Extension notification the daemon sends to attached clients when who says yes in a session changes (decision record
 * 0018), live and in the replay: the payload of the event permissions_changed, and the session. Nobody at the computer did
 * that, and from then on it matters to whoever watches there.
 */
export const PERMISSIONS_NOTIFICATION_METHOD = "_monad.sh/permissions_changed";

export const PermissionsNotificationSchema = z.looseObject({
  sessionId: z.string(),
  message: z.string(),
});
export type PermissionsNotification = z.infer<typeof PermissionsNotificationSchema>;

/**
 * Extension notification the daemon sends to attached clients when somebody chose another model or effort for a session, live and in
 * the replay: the payload of the event options_changed, and the session. It holds from the next message on. A client that names who
 * speaks needs it where a model of monad's own stands in for an AI at its limit. `replayed` marks one of the replay: nothing else
 * says where the replay ends, and a client's first own message can be out before that one is in. It holds for that message too.
 */
export const OPTIONS_NOTIFICATION_METHOD = "_monad.sh/options_changed";

export const OptionsNotificationSchema = z.looseObject({
  sessionId: z.string(),
  backend: z.string(),
  replayed: z.boolean().optional(),
});
export type OptionsNotification = z.infer<typeof OptionsNotificationSchema>;

/**
 * _meta key of a permission request's params, in the log and on the request monadd sends its clients: the
 * question's key (QuestionKeySchema), unique across restarts (decision record 0014, milestone 4).
 */
export const QUESTION_KEY_META_KEY = "monad.sh/questionKey";

/**
 * _meta key of a permission request's params, beside the question's key: what of the request monad could not read and
 * left out, in words ("1 part of its content, its kind, its field cwd"). Absent when nothing was.
 */
export const UNREAD_META_KEY = "monad.sh/unread";

/**
 * _meta key of a permission request's params: true when the call may run in a git worktree of the session's folder
 * and not in the folder itself. The agent does not say which. Absent when it runs in the folder.
 */
export const WORKTREE_META_KEY = "monad.sh/worktree";

/**
 * _meta key of a permission request's params: what monad itself says that the call would start, its folder and then the
 * exact command lines. On a run of monad's own checks tool that a person is asked about; the same text is in the call's
 * content, for a client that does not know this key.
 */
export const COMMANDS_META_KEY = "monad.sh/commands";

/**
 * _meta key of a permission request's params: true where a no to it ends the agent's whole answer, as monad knows of this agent. Of
 * Codex a no to a change of files does, of opencode every no. Absent everywhere else, which is "not known" and never "it goes on".
 */
export const NO_ENDS_ANSWER_META_KEY = "monad.sh/noEndsAnswer";

/**
 * _meta key of a permission request's params: the paths of the diffs in the call's content that show one place of a file, with some
 * lines around it, and not all of the file. monad says so where it made the diff itself or looked at the file, or where the agent's
 * diffs always have this form. Of a file that is not named here nothing is said.
 */
export const PARTS_META_KEY = "monad.sh/parts";

/**
 * _meta key of a tool call's update in the log, where that ends the call (`completed`, `failed`): who decided whether it runs,
 * when nobody asked monad about it in an answer in which the vendor decides by itself (decision record 0018). "claude" is Claude
 * Code: its judge, its own rules, or what the person's settings of it allow or deny, which it does not say apart. Absent on every
 * other call: of one that monad was asked about, permission_resolved says who answered.
 */
export const DECIDED_BY_META_KEY = "monad.sh/decidedBy";

/**
 * _meta key of a tool call's update in the log that monad wrote itself, as `failed`, because the agent that made the call was ended
 * before it said how the call went: true. Nothing is known of such a call. It can have had its effect, whole or in part.
 */
export const CUT_OFF_META_KEY = "monad.sh/cutOff";

/**
 * _meta key of a permission request's answer: true when the client cancelled because it has nobody to ask, as a
 * `monad run -p` in a script. The log, the other windows and a native session's model then hear that, and not that
 * a person cancelled.
 */
export const NOBODY_TO_ASK_META_KEY = "monad.sh/nobodyToAsk";

/**
 * Extension notification to a client that was asked a permission question which someone else settled: another
 * client, a paired phone, a cancel, or the agent that took it back. The request itself is then cancelled the way
 * ACP has it (`$/cancel_request`), which is all that a client which does not know this method gets.
 */
export const QUESTION_SETTLED_METHOD = "_monad.sh/question_settled";

export const QuestionSettledNotificationSchema = z.looseObject({
  sessionId: z.string(),
  questionKey: z.string(),
  /** "computer", a device's name, or null when nobody answered. */
  by: z.string().nullable(),
  /** The option that was chosen; absent when none was. */
  optionId: z.string().optional(),
  /** Why nobody chose one, in words. */
  message: z.string().optional(),
});
export type QuestionSettledNotification = z.infer<typeof QuestionSettledNotificationSchema>;

/**
 * _meta key of a prompt's answer, beside its `usage`: true when something of the turn is not in that. In monad's own loop a step that was
 * stopped or failed before its server said what it used, or whose server did not say it; in Claude Code the agents of a workflow.
 */
export const USAGE_PARTIAL_META_KEY = "monad.sh/usagePartial";
