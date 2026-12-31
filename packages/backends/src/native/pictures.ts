import type { Attachment } from "@aaroncx/protocol";
import type { FilePart, ModelMessage } from "ai";

/** The pictures of a phone in the messages of monad's own loop (decision records 0017 and 0024). */

/** What each counts for in the size of a request. Nobody says it before, and a large one is hardly more to any model. */
export const PICTURE_TOKENS = 4800;
/** So many pictures of a chat a request has at the most, the newest ones: every request has the whole chat. */
export const MOST_PICTURES = 10;

/** What stands for a picture where the model cannot see, for one that is older than the newest ones, and for one that went for a refusal. */
export const UNSEEN_PICTURE = "[A picture was here. This model cannot see pictures.]";
export const OLDER_PICTURE = "[An older picture was here. It is not sent again.]";
export const REFUSED_PICTURE = "[A picture was here. The server refused a request with it.]";

/** What a model that sees gets of a chat's pictures. */
export interface Pictures {
  /** So many of the oldest are left out, and more where the chat has more than MOST_PICTURES beside them. */
  leftOut: number;
  /** Whether one is left out because a request with it was refused, by its place in the chat. */
  refused: (at: number) => boolean;
  /** One that is not there any more is a sentence. */
  read: (picture: Attachment) => FilePart | string;
}

export const picturesIn = (messages: ModelMessage[]): number =>
  messages.reduce((sum, { role, content }) => sum + (role === "user" && typeof content !== "string" ? content.filter(({ type }) => type === "file").length : 0), 0);

/** The same messages with the sentence for an older one in the place of `picture`. */
export const withoutPicture = (messages: ModelMessage[], picture: FilePart | undefined): ModelMessage[] =>
  messages.map((message) =>
    message.role === "user" && typeof message.content !== "string"
      ? { ...message, content: message.content.map((part) => (part === picture ? { type: "text", text: OLDER_PICTURE } : part)) }
      : message,
  );
