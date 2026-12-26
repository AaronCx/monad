import { z } from "zod";
import { StoredBackendIdSchema } from "./backend.ts";
import { SessionIdSchema } from "./session.ts";

/**
 * What the sessions of a computer used, as a paired phone reads it (decision record 0014, milestone 5). The names are those of the
 * phone's own code (ios/MonadKit, API/Shapes.swift).
 */

/** The most days that one answer has. */
export const USAGE_DAYS_MAX = 31;

/**
 * What an entry counts. The tokens are those of the turns that said what they used. `unknownTurns` did not, so with any of them the
 * tokens are less than what was used; `partialTurns` said it, and used more or can have.
 */
export const TokenCountSchema = z.strictObject({
  /** All that went in. `cached` is the part that was read from a cache. */
  input: z.int().nonnegative(),
  cached: z.int().nonnegative(),
  /** Thinking included. */
  output: z.int().nonnegative(),
  /** 0 in the entry of a model that a turn used beside another one: such a turn counts where it used the most. */
  turns: z.int().nonnegative(),
  /** A part of `turns`. */
  unknownTurns: z.int().nonnegative(),
  /** A part of `turns`, and absent for none. */
  partialTurns: z.int().positive().optional(),
});
export type TokenCount = z.infer<typeof TokenCountSchema>;

/** One day, one backend, one model and one session. The phone adds them up, so that a total is always the sum of its parts. */
export const UsageEntrySchema = z.strictObject({
  /** As in "2026-12-26": the day on which the turns ended, where the computer is. */
  day: z.iso.date(),
  backend: StoredBackendIdSchema,
  /** As the vendor names it, else the one chosen for the session. Absent where nobody said. */
  model: z.string().optional(),
  /** The folder of the session, as SessionSummary.project has it. Absent for a plain chat, and for a folder that nobody registered or picked. */
  projectId: z.string().optional(),
  sessionId: SessionIdSchema,
  tokens: TokenCountSchema,
});
export type UsageEntry = z.infer<typeof UsageEntrySchema>;

/** GET /app/v1/usage: the ordinary sessions of the computer, closed and archived ones too. Of a mixed session nothing is in it. */
export const UsageSchema = z.strictObject({
  /** The computer's, by which the days are. */
  timeZone: z.string(),
  entries: z.array(UsageEntrySchema),
  /** The names of the folders in the entries by id, of one that was taken off the list too. */
  projects: z.record(z.string(), z.string()),
  /** The titles of the sessions in the entries by id. One without a title is not in it. */
  sessions: z.record(z.string(), z.string()),
});
export type Usage = z.infer<typeof UsageSchema>;

/** GET /app/v1/usage?from=2026-12-20&to=2026-12-26: whole days where the computer is, both included, at most USAGE_DAYS_MAX. */
export const UsageQuerySchema = z
  .strictObject({ from: z.iso.date(), to: z.iso.date() })
  .refine(({ from, to }) => from <= to, { error: "from is after to" })
  .refine(({ from, to }) => (Date.parse(to) - Date.parse(from)) / 86_400_000 < USAGE_DAYS_MAX, { error: `at most ${USAGE_DAYS_MAX} days` });
export type UsageQuery = z.infer<typeof UsageQuerySchema>;
