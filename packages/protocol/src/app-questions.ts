import { z } from "zod";
import { PROMPT_TEXT_MAX_BYTES } from "./app-writing.ts";
import { SessionIdSchema } from "./session.ts";

/**
 * The questions that wait for a person, as a paired phone reads and answers them (decision record 0014, milestone
 * 4). Names are those of the phone's own code (ios/MonadKit, API/Shapes.swift): `QuestionList`, `Question`,
 * `QuestionCard`, `Answer`, `AnswerReceipt`, and the machine stream's `question` and `question-settled`.
 */

// ---------------------------------------------------------------- limits

/** The most UTF-8 bytes of one card, the JSON text that the phone shows and signs. */
export const QUESTION_CARD_MAX_BYTES = 256 * 1024;
/** How long the number that came with a question answers it: time to read a long change. */
export const QUESTION_NONCE_TTL_MS = 15 * 60_000;
/** Numbers of one question that one device may hold: its two machine streams, and a list or two. */
export const QUESTION_NONCES_PER_DEVICE = 4;
/** Cancels of one device within a minute (POST /app/v1/sessions/:id/cancel); one more is refused. */
export const CANCELS_PER_MINUTE = 10;

// ---------------------------------------------------------------- the question

/**
 * A question's key: a UUID in lower case that monadd makes for each permission request, so it never comes again,
 * also after a restart. It stands in the log's permission_requested as `_meta["monad.sh/questionKey"]`.
 */
export const QuestionKeySchema = z.uuid().regex(/^[0-9a-f-]+$/, { error: "expected a UUID in lower case" });

/** One way to answer. `kind` is ACP's: allow_once, allow_always, reject_once, reject_always. */
export const QuestionChoiceSchema = z.strictObject({ id: z.string(), name: z.string(), kind: z.string() });
export type QuestionChoice = z.infer<typeof QuestionChoiceSchema>;

/** A file before and after; `old` is absent where the agent gave none. */
export const QuestionChangeSchema = z.strictObject({
  path: z.string(),
  old: z.string().optional(),
  new: z.string(),
  /**
   * This is one place of the file, with some whole lines around what changes, and there can be more of the file before and after it.
   * Several entries can then have the same path. Such an entry always has an `old`, "" where lines only come in at a place without any
   * around it, and where the file is written as it was: then `new` is "" too. Absent is "not known": what Claude Code and monad's own loop send is as much of a file as the model chose.
   */
  part: z.literal(true).optional(),
});
export type QuestionChange = z.infer<typeof QuestionChangeSchema>;

/** What `Question.card` says. The phone allows only what it knows every field of, so a new field needs its app. */
export const QuestionCardSchema = z.strictObject({
  title: z.string(),
  tool: z.string().optional(),
  kind: z.string().optional(),
  /** A shell command as it would run; for any other call without a change, its arguments. */
  command: z.string().optional(),
  folder: z.string(),
  reason: z.string().optional(),
  changes: z.array(QuestionChangeSchema).optional(),
  paths: z.array(z.string()).optional(),
  choices: z.array(QuestionChoiceSchema),
  /** A no to this ends the agent's whole answer. Absent is "not known". */
  noEndsAnswer: z.literal(true).optional(),
  /** The question was too large for a card, and this is a part of it. */
  cut: z.literal(true).optional(),
  /** What is not on the card, in words. */
  missing: z.string().optional(),
});
export type QuestionCard = z.infer<typeof QuestionCardSchema>;

/** A question that waits for a person. */
export const QuestionSchema = z.strictObject({
  key: QuestionKeySchema,
  sessionId: SessionIdSchema,
  sessionTitle: z.string().nullable(),
  /** The number of its permission_requested in the log. */
  seq: z.int().nonnegative(),
  askedAt: z.string(),
  /** QuestionCardSchema as JSON: the exact text that the phone shows, and whose SHA-256 an answer names. */
  card: z.string(),
  /** For one signed answer of this device to this question, within QUESTION_NONCE_TTL_MS. */
  nonce: z.string(),
});
export type Question = z.infer<typeof QuestionSchema>;

/** GET /app/v1/permissions: every open question of this machine, oldest first. */
export const QuestionListSchema = z.strictObject({ questions: z.array(QuestionSchema) });
export type QuestionList = z.infer<typeof QuestionListSchema>;

// ---------------------------------------------------------------- the answer

/** POST /app/v1/sessions/:id/permissions/:key, signed with the number of that question. */
export const AnswerSchema = z.strictObject({
  choiceId: z.string().max(4096),
  /** Of the UTF-8 bytes of `Question.card`, in lower case hex. */
  cardSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Why not, as the session's next message. Only with a denial. */
  note: z
    .string()
    .min(1)
    .refine((text) => Buffer.byteLength(text, "utf8") <= PROMPT_TEXT_MAX_BYTES, {
      error: `a note holds at most ${PROMPT_TEXT_MAX_BYTES} bytes`,
    })
    .nullable()
    .optional(),
});
export type Answer = z.infer<typeof AnswerSchema>;

export const AnswerReceiptSchema = z.strictObject({
  /** False when the question was settled before, or otherwise. */
  accepted: z.boolean(),
  /** Who settled it: "this" device, "computer", another device's name, or null when nobody answered. */
  by: z.string().nullable(),
});
export type AnswerReceipt = z.infer<typeof AnswerReceiptSchema>;

// ---------------------------------------------------------------- the machine stream

/** The machine stream's events for questions: all open ones after "hello", then each as it is asked or settled. */
export const MACHINE_STREAM_QUESTION = "question";
export const MACHINE_STREAM_QUESTION_SETTLED = "question-settled";

/** Data of "question-settled": by whom, as in AnswerReceipt, but a device always by its name. */
export const QuestionSettledNewsSchema = z.strictObject({ key: QuestionKeySchema, by: z.string().nullable() });
export type QuestionSettledNews = z.infer<typeof QuestionSettledNewsSchema>;
