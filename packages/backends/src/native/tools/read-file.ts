import { z } from "zod";
import { OUTPUT_LIMIT } from "../output.ts";
import { fileView, locate, readRegular } from "./fs.ts";
import type { NativeTool } from "./index.ts";

const MAX_LINES = 2000;
const MAX_LINE_LENGTH = 2000;

const inputSchema = z.object({
  path: z.string().min(1).describe("File, absolute or relative to the session directory"),
  start_line: z.number().int().min(1).optional().describe("First line to show (default 1)"),
  end_line: z.number().int().min(1).optional().describe("Last line to show (default start_line + 1999)"),
});
type Input = z.infer<typeof inputSchema>;

function range({ start_line: start = 1, end_line: end = start + MAX_LINES - 1 }: Input): [number, number] {
  return [start, end];
}

export const readFile: NativeTool<Input> = {
  modelName: "read_file",
  acpName: "read_file",
  kind: "read",
  description:
    "Read a text file with numbered lines. Give start_line and end_line to read part of a long file. " +
    "To list a directory, use shell with ls.",
  inputSchema,
  view(input, ctx) {
    const at = locate(input.path, ctx, true);
    const { start_line: line, end_line } = input;
    const { title, refuse } = fileView("Read", at);
    return {
      title: line === undefined && end_line === undefined ? title : `${title}:${range(input).join("-")}`,
      locations: [line === undefined ? { path: at.path } : { path: at.path, line }],
      refuse,
    };
  },
  async run(input, ctx) {
    const bytes = readRegular(locate(input.path, ctx, true), `no such file: ${input.path}`);
    if (bytes.subarray(0, 8000).includes(0)) {
      throw new Error(`binary file (${bytes.length} bytes); not shown`);
    }
    // Scrubbed before a long line is cut, so a cut never leaves part of a key.
    const lines = ctx.secrets.scrub(bytes.toString("utf8")).replace(/\n$/, "").split("\n");
    if (bytes.length === 0) {
      return { ok: true, text: "(empty file)" };
    }
    const [start, end] = range(input);
    if (start > lines.length || end < start) {
      throw new Error(`there are no lines ${start} to ${end} in ${input.path}; it has ${lines.length} lines`);
    }
    let text = "";
    let next = start;
    for (const line of lines.slice(start - 1, end)) {
      const cut = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}...[line cut]` : line;
      if (text.length + `${next}\t${cut}\n`.length > OUTPUT_LIMIT) {
        break;
      }
      text += `${next}\t${cut}\n`;
      next += 1;
    }
    if (next <= lines.length) {
      text += `[lines ${start}-${next - 1} of ${lines.length}; continue with start_line=${next}]`;
    }
    return { ok: true, text };
  },
};
