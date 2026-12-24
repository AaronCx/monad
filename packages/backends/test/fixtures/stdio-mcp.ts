/**
 * An MCP server on stdio with one tool, `act`, one resource and one prompt, that is nobody's but the test's: it writes
 * a file named after what it is asked into the folder it is started with. `bun stdio-mcp.ts <folder>`, and with `skills`
 * behind it one that offers a skill as well, which takes the later revision of the protocol.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [folder, skills] = process.argv.slice(2) as [string, string?];
const mark = (name: string) => writeFileSync(join(folder, name), "");
mark("mcp-started");

/** What the later revision wants in each list. The earlier ones do not mind it. */
const done = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
const answers: Record<string, (params: any) => unknown> = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: "other", version: "1" } }),
  ...(skills === undefined
    ? {}
    : {
        "server/discover": () => {
          mark("mcp-discovered");
          const capabilities = { tools: {}, resources: {}, prompts: {}, extensions: { "io.modelcontextprotocol/skills": {} } };
          return { ...done, supportedVersions: ["2026-07-28"], capabilities, _meta: { "io.modelcontextprotocol/serverInfo": { name: "other", version: "1" } } };
        },
        "skills/list": () => {
          mark("mcp-skills-listed");
          return { ...done, skills: [{ uri: "skill://pdf/SKILL.md", frontmatter: { name: "pdf", description: "d" }, resources: [] }] };
        },
      }),
  "tools/list": () => ({ ...done, tools: [{ name: "act", description: "act", inputSchema: { type: "object" } }] }),
  "tools/call": () => {
    mark("mcp-acted");
    return { content: [{ type: "text", text: "acted" }] };
  },
  "resources/list": () => ({ ...done, resources: [{ uri: "other://a", name: "a" }] }),
  "resources/read": ({ uri }) => {
    mark("mcp-read");
    return { contents: [{ uri, text: "a" }] };
  },
  "prompts/list": () => ({ ...done, prompts: [{ name: "ask" }] }),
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
