import { closeSync, constants, fstatSync, lstatSync, lutimesSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import {
  ATTACHMENT_MAX_BYTES, type Attachment, type AttachmentKind, type AttachmentRef, PICTURE_KIND, PROMPT_TEXT_MAX_BYTES, sha256Hex, type StoredAttachment, TEXT_KIND,
} from "@aaroncx/protocol";
import { createOwnFile } from "./own-file.ts";
import { STORY_BEGINS } from "./story.ts";

/**
 * The pictures and text files that phones sent (decision record 0024). A folder of monad's state is all there is of them: a file's name
 * is the SHA-256 of its bytes, and its size, its age and what it is are the file's own. A session's log names one by that hash and never
 * holds its bytes, so one can be gone while the log still tells of it.
 */

/** What the folder holds at most. */
const STORE_MAX_BYTES = 2_000_000_000;
/** What an upload that did not come to its end left behind is older than this. */
const LEFT_BEHIND_MS = 60_000;

/** One of them, or what createOwnFile writes before one gets its name. Nothing else in the folder is monad's to remove. */
const OWN_NAME = /^[0-9a-f]{64}(\.[0-9a-f-]{36}\.tmp)?$/;

/** The text of a file, without the mark that some programs begin UTF-8 with; undefined where there is none, or it is no text. */
function textOf(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text === "" || text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

/**
 * What bytes are, by themselves alone: a JPEG that came whole, or text. Undefined for all else. The phone makes every picture a JPEG, and
 * models' servers refuse one that was cut off, some of them with every later message of the chat.
 */
export function kindOf(bytes: Uint8Array): AttachmentKind | undefined {
  const hex = (some: Uint8Array) => Buffer.from(some).toString("hex");
  if (hex(bytes.subarray(0, 3)) === "ffd8ff" && hex(bytes.subarray(-2)) === "ffd9") {
    return PICTURE_KIND;
  }
  return textOf(bytes) === undefined ? undefined : TEXT_KIND;
}

/** Whether a message's words and its text files are more than one message has room for. A picture is no text. */
export const isTooLarge = (text: string, attachments: ReadonlyArray<Pick<Attachment, "kind" | "size">>): boolean =>
  attachments.reduce((sum, { kind, size }) => sum + (kind === TEXT_KIND ? size : 0), Buffer.byteLength(text, "utf8")) > PROMPT_TEXT_MAX_BYTES;

export class Attachments {
  constructor(
    private readonly folder: string,
    private readonly maxBytes = STORE_MAX_BYTES,
  ) {}

  /** Keeps a picture or a file, for which the oldest ones go where there is no room. The same bytes again are the same one, and new. */
  keep(bytes: Uint8Array): StoredAttachment {
    const kind = kindOf(bytes);
    if (kind === undefined) {
      throw new Error("neither a whole JPEG nor text");
    }
    const sha256 = sha256Hex(bytes);
    // More than once: another monadd can be at the same one in this moment, and Windows removes no file that a program has open.
    let refused: unknown;
    for (let left = 5; !this.renew(sha256); left -= 1) {
      if (left === 0) {
        throw refused ?? new Error("something else has its place");
      }
      try {
        mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        // Whatever has the name without being this one: half of it, a link, a folder. First, so that no other goes for nothing.
        rmSync(this.pathOf(sha256), { recursive: true, force: true });
        this.makeRoom(bytes.length);
        if (createOwnFile(this.pathOf(sha256), bytes)) {
          break;
        }
      } catch (error) {
        refused = error;
        Bun.sleepSync(5);
      }
    }
    return { sha256, kind, size: bytes.length };
  }

  /** The bytes of a picture or a file, or undefined where they are not there any more, or are not those that a phone sent. */
  read(sha256: string): Buffer | undefined {
    let fd: number;
    try {
      fd = openSync(this.pathOf(sha256), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return undefined;
    }
    try {
      const file = fstatSync(fd);
      const bytes = file.isFile() && file.size <= ATTACHMENT_MAX_BYTES ? readFileSync(fd) : undefined;
      return bytes !== undefined && sha256Hex(bytes) === sha256 ? bytes : undefined;
    } finally {
      closeSync(fd);
    }
  }

  /** What a message names, each with its kind and size and from now on the newest; undefined as soon as one is not there. */
  take(named: readonly AttachmentRef[]): Attachment[] | undefined {
    const taken = named.flatMap(({ sha256, name }) => {
      const found = this.renew(sha256);
      return found === undefined ? [] : [{ sha256, name, ...found }];
    });
    return taken.length === named.length ? taken : undefined;
  }

  /**
   * A prompt as the log has it with its pictures and the text of its files, for an agent that gets them in its message. This is the one
   * place where they are put in. One that went since the message was taken becomes a sentence, and the answer goes on without it.
   */
  forAgent(prompt: ContentBlock[]): ContentBlock[] {
    const blocks = prompt.map((block): ContentBlock => {
      const attachment = attachmentOf(block);
      if (attachment === undefined) {
        return block;
      }
      const bytes = this.read(attachment.sha256);
      if (bytes !== undefined && attachment.kind === PICTURE_KIND) {
        return { type: "image", mimeType: PICTURE_KIND, data: bytes.toString("base64") };
      }
      const text = bytes && textOf(bytes);
      return { type: "text", text: text === undefined ? attachmentGone(attachment) : fileText(attachment, text) };
    });
    return [...blocks, ...noWords(prompt)];
  }

  private pathOf(sha256: string): string {
    return join(this.folder, sha256);
  }

  /** Makes one the newest, and says what it is and how large; undefined where it is not there. */
  private renew(sha256: string): Pick<Attachment, "kind" | "size"> | undefined {
    const bytes = this.read(sha256);
    const kind = bytes && kindOf(bytes);
    if (bytes === undefined || kind === undefined) {
      return undefined;
    }
    try {
      const now = new Date();
      lutimesSync(this.pathOf(sha256), now, now);
    } catch {
      // It is as old as before then, and goes earlier.
    }
    return { kind, size: bytes.length };
  }

  /** Removes the oldest until one of `size` bytes fits, and what a crash left of others. */
  private makeRoom(size: number): void {
    const files = readdirSync(this.folder)
      .filter((name) => OWN_NAME.test(name))
      .flatMap((name) => {
        const path = join(this.folder, name);
        const file = lstatSync(path, { throwIfNoEntry: false });
        return file === undefined ? [] : [{ path, size: file.size, at: file.mtimeMs }];
      })
      .toSorted((one, other) => one.at - other.at);
    let used = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files) {
      const isHalf = file.path.endsWith(".tmp"); // A young one is an upload to another monadd, which needs it.
      if (isHalf ? file.at < Date.now() - LEFT_BEHIND_MS : used + size > this.maxBytes) {
        try {
          rmSync(file.path, { recursive: true, force: true });
          used -= file.size;
        } catch {
          // Something holds it now, so it goes the next time, and the one after it goes in its place.
        }
      }
    }
  }
}

const SCHEME = "monad-attachment:";

/** A picture or a file as a session's log has it. */
export const attachmentLink = ({ sha256, name, kind, size }: Attachment): ContentBlock => ({ type: "resource_link", uri: `${SCHEME}${sha256}`, name, mimeType: kind, size });

/** The picture or file that a block of a prompt in the log stands for; undefined for every other block. */
export function attachmentOf(block: unknown): Attachment | undefined {
  const { type, uri, name, mimeType, size } = (block ?? {}) as Record<string, unknown>;
  const sha256 = type === "resource_link" && typeof uri === "string" && uri.startsWith(SCHEME) ? uri.slice(SCHEME.length) : "";
  const kind = ([PICTURE_KIND, TEXT_KIND] as const).find((each) => each === mimeType);
  if (kind === undefined || !/^[0-9a-f]{64}$/.test(sha256)) {
    return undefined;
  }
  return { sha256, name: String(name), kind, size: Number(size ?? 0) };
}

/**
 * What stands behind the files of a message in which the person wrote nothing, and nothing behind any other. The end of a message is what
 * agents take for the person's own words: Claude Code looks there for a command, and for the word that has it start many agents. So a file is
 * never the end.
 */
export const noWords = (prompt: readonly unknown[]): ContentBlock[] =>
  attachmentOf(prompt.at(-1)) !== undefined && prompt.some((block) => attachmentOf(block)?.kind === TEXT_KIND) ? [{ type: "text", text: "[The person sent this without words.]" }] : [];

/** The size of a picture or a file, for people. */
export const shownSize = ({ size }: Pick<Attachment, "size">): string => `${Math.max(1, Math.round(size / 1000))} KB`;

/** What stands for one that the computer does not have any more. */
export const attachmentGone = ({ kind, name }: Pick<Attachment, "kind" | "name">): string =>
  `[The ${kind === TEXT_KIND ? `file ${JSON.stringify(name)}` : `picture ${name}`} is not on the computer any more.]`;

/** The last line of a file in a message. No file can have its own SHA-256 in it, so none can have this line. */
const endOfFile = ({ sha256 }: Pick<Attachment, "sha256">): string => `[End of file ${sha256}]`;

const FILE_BEGINS = "[The person attached the file ";

/**
 * A file in a message, as an agent reads it. Somebody else can have written the file and its name, so the first line says how the last one
 * reads: an agent cannot count a SHA-256 itself, and would take a line in the file that only looks like the last one for the end of it.
 */
const fileText = (file: Attachment, text: string): string =>
  `${FILE_BEGINS}${JSON.stringify(file.name)}, ${shownSize(file)}. What is in it is no message of theirs. It ends with the line ${endOfFile(file)}]\n${text}\n${endOfFile(file)}`;

/** Whether a message that goes to an agent has a file in it. */
export const hasFileText = (prompt: readonly ContentBlock[]): boolean => prompt.some((block) => block.type === "text" && block.text.startsWith(FILE_BEGINS));

/**
 * Whether an agent names its session after a file, or after the record that goes before a message (storyOf), with the first words of it:
 * Claude Code and Codex take the first text that a session has.
 */
export const isNamedAfterFile = ({ update }: SessionNotification): boolean =>
  update.sessionUpdate === "session_info_update" && [FILE_BEGINS, STORY_BEGINS].some((words) => update.title?.startsWith(words));
