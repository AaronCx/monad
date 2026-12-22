import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMixedResolver } from "../../src/native/index.ts";
import { cleanUpDaemons, errors, session } from "./scripted.ts";

/**
 * The fetch of Bun 1.3.10 sends a POST again by itself when a connection it kept open drops before the answer is
 * whole (1.3.14 does not). These tests answer one request on a raw socket, leave the connection open, and drop it
 * once the next was read.
 */

let server: Server | undefined;
let home: string | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  server = undefined;
  await cleanUpDaemons();
  if (home) {
    rmSync(home, { recursive: true, force: true });
    home = undefined;
  }
});

/** Reads whole requests, however the socket cut them, and hands each body to `answer` with its connection. */
async function listen(answer: (body: string, socket: Socket) => void): Promise<string> {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let received: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      for (;;) {
        const head = received.indexOf("\r\n\r\n");
        const length = Number(/content-length: (\d+)/i.exec(received.subarray(0, head).toString())?.[1]);
        if (head === -1 || received.length < head + 4 + length) {
          return;
        }
        const body = received.subarray(head + 4, head + 4 + length).toString();
        received = received.subarray(head + 4 + length);
        answer(body, socket);
      }
    });
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
}

const reply = (type: string, body: string) =>
  `HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: keep-alive\r\n\r\n${body}`;
const chat = (content: string) =>
  reply("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
const event = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const stream = (content: string) => reply("text/event-stream", `${event({ content })}${event({}, "stop")}data: [DONE]\n\n`);

test.each(["end", "resetAndDestroy"] as const)("a mixed turn whose kept connection drops is sent once: %s", async (drop) => {
  const posts: string[] = [];
  const url = await listen((body, socket) => {
    const instruction = ["FIRST", "SECOND"].find((word) => body.includes(word)) ?? "?";
    posts.push(instruction);
    // A repeat would be answered, and the turn would look as if nothing had happened.
    if (instruction === "SECOND" && posts.length === 2) {
      socket[drop]();
    } else {
      socket.write(chat("ok"));
    }
  });
  home = mkdtempSync(join(tmpdir(), "monad-one-post-"));
  const config = { mixedModels: { local: `native:openai-compatible/fixture@${url}` } };
  writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
  const target = createMixedResolver({ MONAD_HOME: home })("local");
  const turn = (instruction: string) => target?.prepare({ role: "drafter", instruction })(new AbortController().signal);
  expect(await turn("FIRST")).toMatchObject({ text: "ok" });
  await expect(turn("SECOND")).rejects.toThrow("the connection broke before the answer was complete; the endpoint may have the text");
  expect(posts).toEqual(["FIRST", "SECOND"]);
});

test.each(["anthropic", "openai", "openai-compatible"])("an answer of %s that breaks off in its body says that the endpoint may have the text", async (provider) => {
  let posts = 0;
  const url = await listen((_body, socket) => {
    posts += 1;
    const head = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n";
    socket.write(`${head}{"content":[{"type":"text","te`, () => setTimeout(() => socket.destroy(), 50));
  });
  home = mkdtempSync(join(tmpdir(), "monad-one-post-"));
  const config = {
    providers: { [provider]: { baseURL: url, apiKey: "synthetic-key-0" } },
    mixedModels: { broken: `native:${provider}/fixture` },
  };
  writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
  const turn = createMixedResolver({ MONAD_HOME: home })("broken")?.prepare({ role: "drafter", instruction: "FIRST" });
  await expect(turn?.(new AbortController().signal)).rejects.toThrow(
    "the connection broke before the answer was complete; the endpoint may have the text",
  );
  expect(posts).toBe(1);
});

test("an ordinary native turn whose answer breaks off is sent once, and neither answer is glued to the other", async () => {
  const posts: string[] = [];
  const url = await listen((body, socket) => {
    const word = body.includes("SECOND") ? "SECOND" : "FIRST";
    posts.push(word);
    if (word === "SECOND" && posts.length === 2) {
      const begun = event({ content: "BROKEN" });
      const head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n";
      socket.write(`${head}${Buffer.byteLength(begun).toString(16)}\r\n${begun}\r\n`, () => setTimeout(() => socket.destroy(), 50));
    } else {
      socket.write(stream("ok"));
    }
  });
  const run = await session([], { backend: `native:openai-compatible/fixture@${url}`, options: { model: undefined } });
  await run.prompt("FIRST");
  await expect(run.prompt("SECOND")).rejects.toThrow();
  expect(posts).toEqual(["FIRST", "SECOND"]);
  expect(errors(run.log())).toHaveLength(1);
  expect(JSON.stringify(run.log())).not.toContain("BROKENok");
});
