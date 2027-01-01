import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { aiOf, type NextAi, type NextAis } from "@aaroncx/engine";
import { requestId } from "../../src/native/history.ts";
import prompt from "../../src/native/prompt.md" with { type: "text" };
import { offeredTools } from "../../src/native/tools/index.ts";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import { cleanUpServers, failed, on, readme, type Run, started, until } from "./model-servers.ts";
import { daemon, updateOf } from "./scripted.ts";

/**
 * monad's own loop where the next AI of the person's list goes on at a limit. It reads the log and not the message, so what it gets of the
 * chat is seen only in its requests to a server.
 */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const QWEN = "native:ollama/qwen3:8b";
const entry = (backend: string, name: string, mark = "this computer"): NextAi => ({ ai: aiOf(backend), backend, name, ask: `${name} gets this chat.`, mark, agreedAt: "2026-12-31T10:00:00.000Z" });
const LOOP = entry(QWEN, "Qwen");
/** Every one of the list can go on. */
const NEXT: NextAis = { allows: () => true, receiverOf: ({ mark, ask }) => ({ mark, ask }), whyNotNow: async () => undefined, clean: (text) => text };

type Ollama = ReturnType<typeof startFakeOllama>;
const ollama = (options: Parameters<typeof startFakeOllama>[0] = {}) => started(startFakeOllama(options));
/** What the server got of each chat, as it came: JSON keeps the order of the names. */
const sent = (server: Ollama) => server.chats().map(({ body }) => JSON.stringify(body));
const user = (content: string) => ({ role: "user", content });
const says = (content: string) => ({ role: "assistant", content });

/** The same chat on a new monadd. */
function restarted(run: Run, server: Ollama) {
  const next = daemon([], { store: run.store, root: run.root, options: { model: undefined }, env: { MONAD_OLLAMA_PORT: server.port }, next: NEXT });
  return (text: string) => next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] });
}

describe("a chat that nobody passed on", () => {
  /**
   * Whole requests, because any change of them wants a result of the dev suite (decision record 0011). These were written down before the loop
   * could go on for another AI.
   */
  test("has the requests that it always had, also with somebody on the list", async () => {
    const server = ollama();
    const run = await on(QWEN, { ollama: server.port }, { next: NEXT });
    run.store.next.set([LOOP]);
    readme(run);
    await run.prompt("read it");
    // One that the server had and did not answer, and one that it never got.
    server.state.chat = () => Response.json({ error: "not now" }, { status: 400 });
    expect(await failed(run.prompt("lost"))).toBe("not now");
    server.state.chat = undefined;
    server.state.silent = ["/api/version"];
    const kept = run.prompt("never sent");
    await until(() => server.paths().at(-1) === "GET /api/version");
    await run.manager.cancel(run.id);
    expect(await kept).toEqual({ stopReason: "cancelled" });
    server.state.silent = [];
    await run.prompt("and now?");
    await run.manager.shutdown();
    await restarted(run, server)("still there?");

    const [id] = run.log().map(updateOf).flatMap((update) => (update?.sessionUpdate === "tool_call" ? [requestId(update.toolCallId)] : []));
    const looks = { ...says("I look. "), tool_calls: [{ id, function: { name: "read_file", arguments: { path: "README.md" } } }] };
    const result = { role: "tool", content: "1\t# hello\n2\tmore\n", tool_name: "read_file", tool_call_id: id };
    const read = [user("read it"), looks, result, says("result: 1\t# hello")];
    const system = prompt.trim().replace("{{platform}}", process.platform).replace("{{cwd}}", () => run.cwd);
    const tools = offeredTools(undefined).map(({ modelName: name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: z.toJSONSchema(inputSchema, { target: "draft-7" }) } }));
    const request = (...messages: object[]) =>
      JSON.stringify({ model: "qwen3:8b", messages: [{ role: "system", content: system }, ...messages], tools, stream: true, truncate: false, shift: false, options: { num_ctx: 32_768, num_predict: 8192 } });
    expect(sent(server)).toEqual([
      request(...read.slice(0, 1)),
      request(...read.slice(0, 3)),
      request(...read, user("lost")),
      request(...read, user("lost\n\nand now?")),
      request(...read, user("lost\n\nand now?"), says("echo: lost\n\nand now?"), user("still there?")),
    ]);
  });
});
