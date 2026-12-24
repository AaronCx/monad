/**
 * The files of a patch, as opencode 2.6.7 takes it (its util/src/patch.ts), read by monad itself: what a question shows of a patch
 * is made by opencode, and a part that it cannot show takes all others with it. This takes less than opencode does: whatever it
 * does not know to the letter is no patch to it.
 */
export interface PatchPart {
  kind: "add" | "delete" | "update";
  path: string;
  /** Where the file goes, of one that moves. */
  to?: string;
}

const HEADER = /^\*\*\* (Add|Delete|Update) File: (\S|\S.*\S)$/;
const MOVE = /^\*\*\* Move to: (\S|\S.*\S)$/;
/** The lines that can stand under each header. */
const BODY = { add: /^\+/, delete: /(?!)/, update: /^([ +-]|@@( |$)|$|\*\*\* End of File$)/ };

/** Every part in its order, or undefined where the text is not a patch that monad can read. */
export function filesOf(patchText: string): PatchPart[] | undefined {
  const lines = patchText
    .trim()
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") {
    return undefined;
  }
  const parts: PatchPart[] = [];
  let canMove = false;
  for (const line of lines) {
    const [, kind, path] = HEADER.exec(line) ?? [];
    const part = parts.at(-1);
    if (kind !== undefined && path !== undefined) {
      parts.push({ kind: kind.toLowerCase() as PatchPart["kind"], path });
      canMove = kind === "Update";
      continue;
    }
    const [, to] = MOVE.exec(line) ?? [];
    if (part !== undefined && canMove && to !== undefined) {
      part.to = to;
    } else if (part === undefined || !BODY[part.kind].test(line)) {
      return undefined;
    }
    canMove = false;
  }
  return parts.length === 0 ? undefined : parts;
}
