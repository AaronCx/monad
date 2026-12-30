import { z } from "zod";
import { BackendIdSchema, StoredBackendIdSchema } from "./backend.ts";
import { MIXED_BACKEND } from "./mixed.ts";

/**
 * Session identifier: an RFC 9562 UUID of any version. monad mints v7 for the
 * sessions it runs (Bun.randomUUIDv7()), but imported Claude Code and Codex
 * logs keep their vendor ids (Claude Code uses v4), so the schema cannot
 * insist on v7. Nothing may therefore assume ids sort by creation time: the
 * store orders by created_at, then id.
 */
export const SessionIdSchema = z.uuid();
export type SessionId = z.infer<typeof SessionIdSchema>;

/**
 * How a session is being driven. interactive is M1's terminal loop; review
 * and fix are M2's PR-review modes (read-only policy, then worktree-scoped
 * edit policy). Stored on the record and switchable via monad attach --mode.
 */
export const SessionModeSchema = z.enum(["interactive", "review", "fix"]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

/**
 * Who says yes to what an agent wants to do (decision record 0018), beside the mode and never mixed with it. `ask`: a
 * person, as the mode's policy has it. `skip`: monad itself, to everything, but only while it answers a message that was
 * signed for that. `auto`: the vendor decides by itself, with a judge of its own, and as well only in the answer to a message
 * that was signed for that. What it asks all the same goes to a person.
 */
export const PermissionsSchema = z.enum(["ask", "auto", "skip"]);
export type Permissions = z.infer<typeof PermissionsSchema>;
/** The two in which not a person says yes. */
export type Unasked = Exclude<Permissions, "ask">;

/**
 * Why a session goes on asking although somebody wanted it to stop that (decision record 0018). The last four (auto-v1) are
 * said of `auto` alone: its harness cannot decide by itself in monad, its model cannot do that, the harness may talk to
 * another address than its vendor's, or runs in a version of which monad does not know that it can.
 */
export const PermissionsRefusalSchema = z.enum([
  "not_available",
  "review",
  "fix",
  "pull_request",
  "chat",
  "mixed",
  "own_copy",
  "picked_folder",
  "not_trusted",
  "not_registered",
  "allow_on_computer",
  "harness_cannot",
  "model_cannot",
  "changed_address",
  "version_too_old",
]);
export type PermissionsRefusal = z.infer<typeof PermissionsRefusalSchema>;

/**
 * One more effort, behind the others that Claude Code has for a model (decision record 0014, "Ultracode"): it runs at ULTRACODE_EFFORT, and
 * Claude Code tells the model to do each larger task with a workflow. Only where a session has workflows.
 */
export const ULTRACODE = "ultracode";
export const ULTRACODE_EFFORT = "xhigh";

/**
 * PR metadata pinned to a review session, resolved once via gh pr view when
 * the review starts. baseSha is the computed merge base, not the branch tip.
 */
export const SessionPrSchema = z.object({
  /** owner/name, e.g. "AaronCx/monad". */
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  headSha: z.string(),
  baseRef: z.string(),
  baseSha: z.string(),
  title: z.string(),
});
export type SessionPr = z.infer<typeof SessionPrSchema>;

/**
 * How much of a session's own worktree monad is willing to obey. `trusted`
 * means the content came from someone who can already run code here (your own
 * repo, a collaborator with write access, or you saying so on the command
 * line); `untrusted` means the worktree is attacker-controlled content that may
 * be read but may never decide what monad executes (decision record 0009).
 * Anything unrecognized reads back as untrusted: default deny.
 */
export const TrustLevelSchema = z.enum(["trusted", "untrusted"]);
export type TrustLevel = z.infer<typeof TrustLevelSchema>;

export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_for_permission",
  "closed",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/**
 * Where a session's title came from. `prompt`: derived from the first prompt's
 * first line. `manual`: set over the control API, and never overwritten by
 * derivation. `import`: taken from an imported vendor log.
 */
export const TitleSourceSchema = z.enum(["prompt", "manual", "import"]);
export type TitleSource = z.infer<typeof TitleSourceSchema>;

/** Timestamps are ISO 8601 UTC strings (new Date().toISOString()). */
export const TimestampSchema = z.iso.datetime();
export type Timestamp = z.infer<typeof TimestampSchema>;

/**
 * One session as stored by the daemon. `id` is monad's own session id, the
 * one clients see. `agentSessionId` is the vendor adapter's session id,
 * stored so the daemon can ask the vendor to restore context after a
 * restart (vendor session/load).
 */
export const SessionRecordSchema = z.object({
  id: SessionIdSchema,
  cwd: z.string(),
  backend: z.union([BackendIdSchema, z.literal(MIXED_BACKEND)]),
  agentSessionId: z.string().optional(),
  mode: SessionModeSchema,
  status: SessionStatusSchema,
  /**
   * Decision record 0018. Absent means ask, and so does anything the enum does not know: a row that cannot be read never
   * makes a session freer.
   */
  permissions: PermissionsSchema.optional().catch(undefined),
  /**
   * Decision record 0009. Absent (an M2 row read back, or any value the enum
   * does not know) means untrusted, so a pre-trust session never gains the
   * trusted path by accident.
   */
  trust: TrustLevelSchema.catch("untrusted").default("untrusted"),
  /**
   * Diff bounds for the session's checks binding. Review sessions (M2 stage
   * 3) pin them to the PR's base and head shas; interactive sessions leave
   * them unset, so run_checks diffs against the default-branch merge-base
   * at call time.
   */
  base: z.string().optional(),
  head: z.string().optional(),
  /** Present on review/fix sessions: the PR under review. */
  pr: SessionPrSchema.optional(),
  /**
   * The fix policy's execute allowlist, frozen once when the session first
   * enters fix mode and never recomputed (decision record 0009). For a
   * trusted session that carries a PR it is derived from the PR BASE
   * commit's package.json, so a fix session cannot widen its own allowlist
   * by editing the worktree's package.json. For an untrusted session it is
   * empty, and the fix policy honors no list there whatever this holds.
   * Absent means nothing was frozen, which the fix policy reads as an empty
   * allowlist: default deny.
   */
  execAllowlist: z.array(z.string()).optional(),
  /**
   * Human-readable title (monad Link). Absent until the first prompt names
   * the session or someone sets one. An unrecognized titleSource reads back
   * as absent rather than failing the whole record.
   */
  title: z.string().optional(),
  titleSource: TitleSourceSchema.optional().catch(undefined),
  /**
   * The session that spawned this one, and how deep in a spawn chain it sits
   * (a root session is 0). Columns exist from Link phase 1; sessions_spawn
   * fills them.
   */
  parentId: SessionIdSchema.optional(),
  spawnDepth: z.number().int().nonnegative().optional(),
  /**
   * The model and effort chosen for the session (decision record 0014, milestone 3b), set again on its backend
   * after every start or wake. Absent means the backend's own default. A native session's model is its backend
   * id's.
   */
  model: z.string().optional(),
  effort: z.string().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

/** A record read back: its backend may be one this monad cannot run. */
export const StoredSessionRecordSchema = SessionRecordSchema.extend({
  backend: StoredBackendIdSchema,
});
