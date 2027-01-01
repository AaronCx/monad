import { z } from "zod";

/**
 * What a session's log could say when builds 7 and 8 of the iPhone app were made: the shapes of events.ts and app-sessions.ts at their commits,
 * ac26612d and cfaebf03, where both files say the same of an event. Copied and not imported, so that they stay as they were. These apps
 * are out there, and whatever a monadd writes into a log since then reaches them too.
 */

const SessionIdSchema = z.uuid();
const PermissionsSchema = z.enum(["ask", "auto", "skip"]);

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

export const AppEventSchema = z.strictObject({
  seq: z.int().positive(),
  firstSeq: z.int().positive().optional(),
  sessionId: SessionIdSchema,
  ts: z.string(),
  kind: z.string(),
  payload: z.unknown().optional(),
});

const notSent = z.number().int().positive().optional();
const becomes = z.enum(["waits", "goes_on", "dropped"]).optional();
const tokenCount = z.int().nonnegative();
const turn = z
  .object({
    backend: z.string().min(1),
    model: z.string().optional(),
    tokens: z
      .array(z.object({ model: z.string().optional(), input: tokenCount, cached: tokenCount, cacheWrite: tokenCount, output: tokenCount }))
      .min(1)
      .optional(),
    partial: z.literal(true).optional(),
  })
  .optional();

export const TurnEndedPayloadSchema = z.object({ stopReason: z.string(), turn, notSent, becomes });

export const ErrorPayloadSchema = z.looseObject({
  message: z.string(),
  turn,
  notSent,
  becomes,
  heldFor: z.enum(["message", "choice", "asking", "switch"]).optional(),
  promptId: z.string().optional(),
  notice: z.literal(true).optional(),
});

export const PermissionsReasonSchema = z.enum(["person", "hour", "restart", "computer", "mode", "closed", "model", "address", "harness"]);

/** The app itself takes any word as the reason, and shows `message` (PermissionsChanged in ios/MonadKit/Sources/MonadKit/Model/LogEvent.swift). */
export const PermissionsChangedPayloadSchema = z.object({
  from: PermissionsSchema,
  to: PermissionsSchema,
  by: z.string(),
  deviceId: z.string().optional(),
  reason: z.string().optional(),
  message: z.string(),
});
