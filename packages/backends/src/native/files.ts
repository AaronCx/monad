import { attachmentOf, noWords } from "@aaroncx/engine";
import { type Attachment, type EventRecord, TEXT_KIND } from "@aaroncx/protocol";

/** The text files of a phone in the messages of monad's own loop (decision records 0017 and 0024): text like the person's own, but one that can go. */

/** What stands for a file of an earlier message for which there is no room. */
const olderFile = ({ name }: Attachment): string => `[The file ${JSON.stringify(name)} was here. There is no room for it any more, so it is not sent again.]`;

/** The log with the text of each file in the place of its name. */
export interface Filled {
  log: EventRecord[];
  /** Of each file of the chat, the oldest first, how many characters shorter a request is with only the sentence for it. */
  files: number[];
  /** How many of them the last message brought. */
  newFiles: number;
}

/** `read` gives the text of a file, or a sentence that is no longer than the one here, which then stays. `leftOut` has the places of those that are out. */
export function withFiles(log: EventRecord[], leftOut: { has(at: number): boolean }, read: (file: Attachment) => string): Filled {
  const files: number[] = [];
  let before = 0;
  const filled = log.map((event) => {
    const { prompt } = (event.payload ?? {}) as { prompt?: unknown };
    if (event.kind !== "prompt" || !Array.isArray(prompt)) {
      return event;
    }
    before = files.length;
    const blocks = prompt.map((block) => {
      const file = attachmentOf(block);
      if (file?.kind !== TEXT_KIND) {
        return block;
      }
      const [text, short] = [read(file), olderFile(file)];
      const saves = Math.max(0, JSON.stringify(text).length - JSON.stringify(short).length);
      const at = files.push(saves) - 1;
      return { type: "text", text: saves > 0 && leftOut.has(at) ? short : text };
    });
    return { ...event, payload: { ...(event.payload as object), prompt: [...blocks, ...noWords(prompt)] } };
  });
  return { log: filled, files, newFiles: files.length - before };
}
