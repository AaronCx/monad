import { z } from "zod";
import { displayNameSchema } from "./display-name.ts";

/**
 * photos-v1: pictures in a message from a phone (decision record 0024). The phone sends each one alone, as the body of
 * POST /app/v1/attachments, and the message names it by its hash. photos-examples.json has requests and answers.
 */

/** The largest picture, in bytes. Five of them in base64 are the ten million that opencode still sends on. */
export const ATTACHMENT_MAX_BYTES = 1_500_000;
/** The pictures of one message. */
export const ATTACHMENTS_MAX = 5;
/** The one kind there is: the phone makes a JPEG of whatever a person picks. */
export const ATTACHMENT_KIND = "image/jpeg";

const PictureHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The answer to POST /app/v1/attachments: the SHA-256 of the bytes in lower case, by which everything else names them. */
export const StoredAttachmentSchema = z.strictObject({
  sha256: PictureHashSchema,
  kind: z.literal(ATTACHMENT_KIND),
  size: z.int().positive(),
});
export type StoredAttachment = z.infer<typeof StoredAttachmentSchema>;

/** POST /app/v1/attachments/read, whose answer is the picture itself. */
export const ReadAttachmentSchema = z.strictObject({ sha256: PictureHashSchema });

/** A picture as a message names it. The name is for people to read, and never a path. */
const AttachmentRefSchema = z.strictObject({ sha256: PictureHashSchema, name: displayNameSchema(120) });
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** The pictures of a message, none of them twice. Without any the field is not there. */
export const AttachmentRefsSchema = z
  .array(AttachmentRefSchema)
  .min(1)
  .max(ATTACHMENTS_MAX)
  .refine((all) => new Set(all.map(({ sha256 }) => sha256)).size === all.length, { error: "a message names a picture once" });

/** A picture of a message as monadd tells of it. */
export const AttachmentSchema = StoredAttachmentSchema.extend({ name: z.string() });
export type Attachment = z.infer<typeof AttachmentSchema>;
