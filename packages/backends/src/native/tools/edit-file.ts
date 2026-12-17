import { z } from "zod";
import { fileView, locate, readRegular, writeRegular } from "./fs.ts";
import type { NativeTool } from "./index.ts";

const inputSchema = z.object({
  path: z.string().min(1).describe("File to edit"),
  old_string: z.string().min(1).describe("Exact text to replace, copied without line numbers"),
  new_string: z.string().describe("Replacement text"),
});

/** One character per byte, so an edit leaves every other byte alone, valid UTF-8 or not. */
const bytesOf = (text: string) => Buffer.from(text).toString("latin1");
const newlines = (text: string) => text.split("\n").length - 1;

export const editFile: NativeTool<z.infer<typeof inputSchema>> = {
  modelName: "edit_file",
  acpName: "edit_file",
  kind: "edit",
  description:
    "Replace exactly one occurrence of old_string in a file with new_string. Fails if old_string is missing " +
    "or occurs more than once; then include more surrounding text so it is unique. Copy text from read_file " +
    "without the line numbers.",
  inputSchema,
  view: (input, ctx) => fileView("Edit", locate(input.path, ctx)),
  async run({ path, old_string, new_string }, ctx) {
    const at = locate(path, ctx);
    const content = readRegular(at, `${path} does not exist; use write_file to create it`).toString("latin1");
    const parts = content.split(bytesOf(old_string));
    const count = parts.length - 1;
    if (count === 0) {
      throw new Error(
        `old_string was not found in ${path}; read the file again and copy the text exactly, including whitespace`,
      );
    }
    const lineOf = (index: number) => 1 + newlines(parts.slice(0, index + 1).join(bytesOf(old_string)));
    if (count > 1) {
      const lines = parts.slice(0, Math.min(count, 5)).map((_, index) => lineOf(index));
      throw new Error(
        `old_string occurs ${count} times in ${path} (lines ${lines.join(", ")}${count > 5 ? ", ..." : ""}); include more surrounding lines so it occurs once`,
      );
    }
    writeRegular(at, Buffer.from(parts.join(bytesOf(new_string)), "latin1"));
    const last = lineOf(0) + newlines(new_string.replace(/\n$/, ""));
    return { ok: true, text: `edited ${path}: lines ${lineOf(0)}-${last}` };
  },
};
