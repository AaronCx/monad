/**
 * An MCP server on stdio with one tool, `act`, one resource and one prompt, that is nobody's but the test's: it writes
 * a file named after what it is asked into the folder it is started with. `bun stdio-mcp.ts <folder>`.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const folder = process.argv[2] as string;
const mark = (name: string) => writeFileSync(join(folder, name), "");
mark("mcp-started");

const answers: Record<string, (params: any) => unknown> = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: "other", version: "1" } }),
  "tools/list": () => ({ tools: [{ name: "act", description: "act", inputSchema: { type: "object" } }] }),
  "tools/call": () => {
    mark("mcp-acted");
    return { content: [{ type: "text", text: "acted" }] };
  },
  "resources/list": () => ({ resources: [{ uri: "other://a", name: "a" }] }),
  "resources/read": ({ uri }) => {
    mark("mcp-read");
    return { contents: [{ uri, text: "a" }] };
  },
  "prompts/list": () => ({ prompts: [{ name: "ask" }] }),
  "prompts/get": () => {
    mark("mcp-prompted");
    return { messages: [{ role: "user", content: { type: "text", text: "a" } }] };
  },
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method]?.(params) ?? {} }));
  }
});
