import { z } from "zod";
import { displayNameSchema } from "./display-name.ts";

/**
 * photos-v1 and files-v1: pictures and text files in a message from a phone (decision record 0024). The phone sends each one alone, as
 * the body of POST /app/v1/attachments, and the message names it by its hash. photos-examples.json and files-examples.json have requests
 * and answers.
 */

/**
 * The largest picture, in bytes. Five of them in base64 are the ten million that opencode still sends on. The text files of a message
 * and its words have PROMPT_TEXT_MAX_BYTES together.
 */
export const ATTACHMENT_MAX_BYTES = 1_500_000;
/** The pictures and files of one message. */
export const ATTACHMENTS_MAX = 5;
/** The phone makes a JPEG of whatever picture a person picks. */
export const PICTURE_KIND = "image/jpeg";
/** files-v1: UTF-8 without a zero byte, whatever is in it. The phone makes one of a PDF's text. */
export const TEXT_KIND = "text/plain";
/** monadd knows which it is by the bytes. Before files-v1 there were only pictures. */
const AttachmentKindSchema = z.enum([PICTURE_KIND, TEXT_KIND]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

const AttachmentHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The answer to POST /app/v1/attachments: the SHA-256 of the bytes in lower case, by which everything else names them. */
export const StoredAttachmentSchema = z.strictObject({
  sha256: AttachmentHashSchema,
  kind: AttachmentKindSchema,
  size: z.int().positive(),
});
export type StoredAttachment = z.infer<typeof StoredAttachmentSchema>;

/** POST /app/v1/attachments/read, whose answer is the picture or the file itself. */
export const ReadAttachmentSchema = z.strictObject({ sha256: AttachmentHashSchema });

/** A picture or a file as a message names it. The name is for people and the agent to read, and never a path. */
const AttachmentRefSchema = z.strictObject({ sha256: AttachmentHashSchema, name: displayNameSchema(120) });
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** The pictures and files of a message, none of them twice. Without any the field is not there. */
export const AttachmentRefsSchema = z
  .array(AttachmentRefSchema)
  .min(1)
  .max(ATTACHMENTS_MAX)
  .refine((all) => new Set(all.map(({ sha256 }) => sha256)).size === all.length, { error: "a message names an attachment once" });

/** A picture or a file of a message as monadd tells of it. */
export const AttachmentSchema = StoredAttachmentSchema.extend({ name: z.string() });
export type Attachment = z.infer<typeof AttachmentSchema>;
