import { afterAll } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeBackend } from "../src/index.ts";
import { createNativeBackend } from "../src/native/index.ts";
import { describeBackendContract } from "./contract.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
describeBackendContract(
  "the vendor's agent over ACP",
  () => createClaudeBackend({ command: [process.execPath, FAKE_AGENT] }),
  "claude-acp",
);

/** A model server that does what the fake agent does: an echo, here of all that the person said, or for "perm" one call that needs an answer. */
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { messages } = (await request.json()) as { messages: Array<{ role: string; content: unknown }> };
    const last = messages.at(-1);
    const asks = last?.role === "user" && JSON.stringify(last.content).includes("perm");
    const input = JSON.stringify({ path: "a.txt", content: "x" });
    const said = messages.filter(({ role }) => role === "user").map(({ content }) => JSON.stringify(content));
    const delta = asks ? { tool_calls: [{ index: 0, id: "c", function: { name: "write_file", arguments: input } }] } : { content: `echo: ${said.join(" ")}` };
    const parts = [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: asks ? "tool_calls" : "stop" },
    ];
    const lines = parts.map((part) => `data: ${JSON.stringify({ choices: [{ index: 0, ...part }] })}\n\n`);
    return new Response(`${lines.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});
afterAll(() => server.stop(true));
describeBackendContract(
  "monad's own loop",
  (dir) =>
    createNativeBackend({
      scratchRoot: join(dir, "scratch"),
      shellEnv: "minimal",
      backgroundOnClose: "kill",
      idBaseUrl: "loopback-or-configured",
      env: { PATH: process.env.PATH, MONAD_HOME: join(dir, "home") },
    }),
  `native:openai-compatible/test@http://127.0.0.1:${server.port}/v1`,
);
