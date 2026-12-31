import { closeSync, constants, fstatSync, lstatSync, lutimesSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { ATTACHMENT_KIND, ATTACHMENT_MAX_BYTES, type Attachment, type AttachmentRef, sha256Hex, type StoredAttachment } from "@aaroncx/protocol";
import { createOwnFile } from "./own-file.ts";

/**
 * The pictures that phones sent (decision record 0024). A folder of monad's state is all there is of them: a file's name is the
 * SHA-256 of its bytes, and its size and age are the file's own. A session's log names a picture by that hash and never holds its
 * bytes, so one can be gone while the log still tells of it.
 */

/** What the folder holds at most. */
const STORE_MAX_BYTES = 2_000_000_000;
/** What an upload that did not come to its end left behind is older than this. */
const LEFT_BEHIND_MS = 60_000;

/** A picture, or what createOwnFile writes before one gets its name. Nothing else in the folder is monad's to remove. */
const OWN_NAME = /^[0-9a-f]{64}(\.[0-9a-f-]{36}\.tmp)?$/;

export class Attachments {
  constructor(
    private readonly folder: string,
    private readonly maxBytes = STORE_MAX_BYTES,
  ) {}

  /** Keeps a picture, for which the oldest ones go where there is no room. The same bytes again are the same picture, and new. */
  keep(bytes: Uint8Array): StoredAttachment {
    const sha256 = sha256Hex(bytes);
    // More than once: another monadd can be at the same one in this moment, and Windows removes no file that a program has open.
    let refused: unknown;
    for (let left = 5; !this.renew(sha256); left -= 1) {
      if (left === 0) {
        throw refused ?? new Error("something else has the picture's place");
      }
      try {
        mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        // Whatever has the name without being this picture: half of one, a link, a folder. First, so that no other goes for nothing.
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
    return { sha256, kind: ATTACHMENT_KIND, size: bytes.length };
  }

  /** The bytes of a picture, or undefined where they are not there any more, or are not those that a phone sent. */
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

  /** The pictures that a message names, each with its size and from now on the newest; undefined as soon as one is not there. */
  take(named: readonly AttachmentRef[]): Attachment[] | undefined {
    const taken = named.flatMap(({ sha256, name }) => {
      const size = this.renew(sha256);
      return size === undefined ? [] : [{ sha256, name, kind: ATTACHMENT_KIND, size } as const];
    });
    return taken.length === named.length ? taken : undefined;
  }

  /**
   * A prompt as the log has it with the bytes of its pictures, for an agent that gets them in its message. This is the one place
   * where they are put in. One that went since the message was taken becomes a sentence, and the answer goes on without it.
   */
  forAgent(prompt: ContentBlock[]): ContentBlock[] {
    return prompt.map((block) => {
      const picture = attachmentOf(block);
      if (picture === undefined) {
        return block;
      }
      const bytes = this.read(picture.sha256);
      return bytes === undefined
        ? { type: "text", text: pictureGone(picture) }
        : { type: "image", mimeType: picture.kind, data: bytes.toString("base64") };
    });
  }

  private pathOf(sha256: string): string {
    return join(this.folder, sha256);
  }

  /** Makes a picture the newest, and says how large it is; undefined where it is not there. */
  private renew(sha256: string): number | undefined {
    const size = this.read(sha256)?.length;
    if (size !== undefined) {
      try {
        const now = new Date();
        lutimesSync(this.pathOf(sha256), now, now);
      } catch {
        // It is as old as before then, and goes earlier.
      }
    }
    return size;
  }

  /** Removes the oldest pictures until one of `size` bytes fits, and what a crash left of others. */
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

/** A picture as a session's log has it. */
export const attachmentLink = ({ sha256, name, kind, size }: Attachment): ContentBlock => ({ type: "resource_link", uri: `${SCHEME}${sha256}`, name, mimeType: kind, size });

/** The picture that a block of a prompt in the log stands for; undefined for every other block. */
export function attachmentOf(block: unknown): Attachment | undefined {
  const { type, uri, name, size } = (block ?? {}) as { type?: unknown; uri?: unknown; name?: unknown; size?: unknown };
  const sha256 = type === "resource_link" && typeof uri === "string" && uri.startsWith(SCHEME) ? uri.slice(SCHEME.length) : "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    return undefined;
  }
  return { sha256, name: String(name), kind: ATTACHMENT_KIND, size: Number(size ?? 0) };
}

/** What stands for a picture that the computer does not have any more. */
export const pictureGone = ({ name }: Pick<Attachment, "name">): string => `[The picture ${name} is not on the computer any more.]`;
