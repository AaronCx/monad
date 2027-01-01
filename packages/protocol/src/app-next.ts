import { z } from "zod";

/**
 * Which AI goes on with a chat where another one has reached its limit: the person's list. Somebody is put on it at the computer alone,
 * with `monad next set`, where the person reads who gets the chats then. A phone with GET and PUT /app/v1/next, and the computer's own
 * token with /v1/app/next, can sort it, take somebody off it and empty it.
 */

/** More than anybody has: the list holds each AI at most once. */
export const NEXT_MAX = 50;
/** Changes of the list by one device within a minute (PUT /app/v1/next); one more is refused. */
export const NEXT_CHANGES_PER_MINUTE = 10;

/** One of the list, and how it stands. */
export const NextEntrySchema = z.strictObject({
  /** By its harness and by whose model it is, since two models of one provider are at their limit together. PUT names it by this. */
  id: z.string(),
  backend: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  /** What a person calls it: "Codex", or a local model by its own name. */
  name: z.string(),
  /** Who gets a chat and what it costs, word for word as the person agreed to it. To be shown as it is. */
  ask: z.string(),
  /** Whether it is paid by use, by what `ask` says. A plan counts as no even though an API key behind it is paid so, which is said there too. */
  paid: z.boolean(),
  /** Whether its model runs on the computer that monadd runs on. */
  here: z.boolean(),
  /** Whether it would go on with a chat now. For a phone by what was last seen of it, and it is looked at again before a chat goes there. */
  ready: z.boolean(),
  /** Why not, as plain text without a path, address or account. */
  hint: z.string().optional(),
});
export type NextEntry = z.infer<typeof NextEntrySchema>;

/** Answer of GET and PUT /app/v1/next: the list in its order. Empty: nobody goes on, and a chat stops at a limit. */
export const NextListSchema = z.strictObject({ entries: z.array(NextEntrySchema) });
export type NextList = z.infer<typeof NextListSchema>;

const ids = z.array(z.string().min(1).max(400)).max(NEXT_MAX);

/**
 * Body of PUT /v1/app/next, for the computer's own token: the ids that stay, in their new order. Who is not named goes, and with none the
 * list is off. One that is not on the list, or is named twice, is `invalid_request`, and the list stays as it is.
 */
export const PutNextRequestSchema = z.strictObject({ entries: ids });
export type PutNextRequest = z.infer<typeof PutNextRequestSchema>;

/**
 * Body of PUT /app/v1/next: the same. `was` (next-v2) are the ids of the list that the phone had shown, in their order. Where the list has
 * others by now, or another order, that is `invalid_request` too, with a sentence of its own, so nobody takes off or sorts what they have
 * not seen. A list that is the wanted one already is the answer whatever `was` says, so a request can be sent again. Without `was` the list
 * is changed whatever it was. A monadd before next-v2 refuses a body that has it.
 */
export const PutPhonesNextRequestSchema = PutNextRequestSchema.extend({ was: ids.optional() });
export type PutPhonesNextRequest = z.infer<typeof PutPhonesNextRequestSchema>;

/** One that can be put on the list at the computer, with what the person agrees to. */
export const NextOfferSchema = NextEntrySchema.extend({
  /** What tells where it leads from where else it could. It is written down with the agreement, and never shown. */
  mark: z.string(),
  /** Whether the list has it as it is here, with this model, sentence and mark: then the person agreed to it already. */
  listed: z.boolean(),
});
export type NextOffer = z.infer<typeof NextOfferSchema>;

/** One of the list with what was written down as the person agreed to it, so that whoever writes the list anew can keep it as it is. */
export const AgreedNextEntrySchema = NextEntrySchema.extend({ mark: z.string(), agreedAt: z.string() });
export type AgreedNextEntry = z.infer<typeof AgreedNextEntrySchema>;

/**
 * Answer of GET and PUT /v1/app/next, for the computer's own token: the list, who can be on it, and the file that monadd has it from. The
 * command line writes there who is on it, because no request does. `claudeDetail` is why nobody can say for certain that Anthropic gets a chat
 * with Claude Code: a file and the setting in it, another program in its place, its sign-in, or that it has not said yet who is signed in.
 * Absent where that is certain. No phone gets any of that, nor what AgreedNextEntry has beside NextEntry.
 */
export const NextControlResponseSchema = z.object({
  entries: z.array(AgreedNextEntrySchema),
  offers: z.array(NextOfferSchema),
  database: z.string(),
  claudeDetail: z.string().optional(),
});
export type NextControlResponse = z.infer<typeof NextControlResponseSchema>;
