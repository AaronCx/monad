import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { fileView, locate, writeRegular } from "./fs.ts";
import type { NativeTool } from "./index.ts";

const inputSchema = z.object({
  path: z.string().min(1).describe("File to create or overwrite"),
  content: z.string().describe("The complete new file content"),
});

export const writeFile: NativeTool<z.infer<typeof inputSchema>> = {
  modelName: "write_file",
  acpName: "write_file",
  kind: "edit",
  description: "Create a file, or overwrite it, with the given content. Missing parent directories are created.",
  inputSchema,
  view: (input, ctx) => fileView("Write", locate(input.path, ctx)),
  async run({ path, content }, ctx) {
    const at = locate(path, ctx);
    const done = existsSync(at.real) ? "overwritten" : "created";
    if (at.refuse === undefined) {
      mkdirSync(dirname(at.real), { recursive: true });
    }
    const bytes = Buffer.from(content);
    writeRegular(at, bytes);
    return { ok: true, text: `wrote ${bytes.length} bytes to ${path} (${done})` };
  },
};
