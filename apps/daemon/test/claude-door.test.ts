import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeDoor } from "@aaroncx/backends/native";
import { deriveClaudeDoorToken, deriveMountToken, SessionManager, SessionStore } from "@aaroncx/engine";
import { type AcpHttpServer, createAcpHttpServer } from "@aaroncx/engine/transport";
import { claudeRequest, eventsOf, wholeOf } from "../../../packages/backends/test/fixtures/claude-request.ts";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { forgetServers } from "../../../packages/backends/test/fixtures/forget-servers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { createClaudeDoorRoute, doorChats, isClaudeDoorPath } from "../src/claude-door.ts";
import { waitFor } from "./helpers.ts";

/** /claude/<sessionId> on monadd's own listener (decision record 0025), in front of a made-up Ollama. */

setDefaultTimeout(30_000);

const DAEMON_TOKEN = "d".repeat(64);
const QWEN = "native:ollama/qwen3:8b";
let ollama: ReturnType<typeof startFakeOllama>;
let server: AcpHttpServer;
let port: number;
let home: string;
let chats: Record<string, { backend: string; isAgreed: boolean }>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-claude-route-"));
  ollama = startFakeOllama();
  chats = { one: { backend: QWEN, isAgreed: true }, two: { backend: QWEN, isAgreed: true } };
  const door = createClaudeDoor({ env: { MONAD_HOME: home, MONAD_OLLAMA_PORT: ollama.port } });
  const route = createClaudeDoorRoute({
    daemonToken: DAEMON_TOKEN,
    chatOf: (id) => chats[id],
    answer: (backend, body, signal) => door(backend, body, signal),
  });
  const agent = () => {
    throw new Error("no session");
  };
  server = createAcpHttpServer(agent, {
    authToken: DAEMON_TOKEN,
    selfAuthenticated: isClaudeDoorPath,
    fallback: (req, res) => void (route(req, res) || res.writeHead(418).end()),
  });
  ({ port } = await server.listen(0));
});
afterEach(async () => {
  await server.close();
  ollama.stop();
  forgetServers();
  await removeDir(home);
});

const token = (id: string) => deriveClaudeDoorToken(DAEMON_TOKEN, id);
const post = async (path: string, bearer: string | undefined, body: unknown = claudeRequest("hello"), method = "POST") =>
  await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });

test("a request with the token of its session is answered by the model of that session", async () => {
  const response = await post("/claude/one/v1/messages?beta=true", token("one"));
  expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/event-stream"]);
  expect(wholeOf(await eventsOf(response))).toMatchObject({ blocks: [{ text: "echo: hello" }], stop: "end_turn" });
  expect(ollama.chats()[0]?.body.model).toBe("qwen3:8b");
});

test("no other token opens it, not even monadd's own, and a sign-in that comes in its place goes no further", async () => {
  const others = [undefined, DAEMON_TOKEN, deriveMountToken(DAEMON_TOKEN, "one"), token("two"), "sk-ant-oat01-made-up-sign-in"];
  for (const path of ["/claude/one/v1/messages", "/claude/one/v1/messages/count_tokens", "/claude/one", "/claude/nobody/v1/messages"]) {
    for (const other of others) {
      const response = await post(path, other);
      expect([response.status, await response.json()]).toEqual([401, { type: "error", error: { type: "authentication_error", message: "unauthorized" } }]);
    }
  }
  expect(ollama.requests).toEqual([]);
  // What a stranger sends is thrown away as it comes, however long it is.
  const parse = spyOn(JSON, "parse");
  try {
    expect((await post("/claude/one/v1/messages", token("two"), "from a stranger")).status).toBe(401);
    expect(parse.mock.calls.filter(([text]) => text.includes("from a stranger"))).toEqual([]);
  } finally {
    parse.mockRestore();
  }
});

test("only an open session on a local model has one, and it has one page", async () => {
  for (const [path, id, method] of [["/claude/nobody/v1/messages", "nobody", "POST"], ["/claude/one/v1/messages/count_tokens", "one", "POST"], ["/claude/one/v1/messages", "one", "GET"], ["/claude/one", "one", "GET"]] as const) {
    expect((await post(path, token(id), undefined, method)).status).toBe(404);
  }
  expect(ollama.requests).toEqual([]);
});

test("a server that the chat did not agree to gets nothing, from the very next request on", async () => {
  const ask = async () => await post("/claude/one/v1/messages", token("one"));
  expect(wholeOf(await eventsOf(await ask())).stop).toBe("end_turn");
  (chats.one as { isAgreed: boolean }).isAgreed = false;
  const before = ollama.requests.length;
  const response = await ask();
  expect([response.status, await response.json()]).toEqual([
    400,
    { type: "error", error: { type: "invalid_request_error", message: "The server of this model is another one now than the one that this chat agreed to, so monad sent it nothing." } },
  ]);
  expect(ollama.requests).toHaveLength(before);
});

test("a refusal comes with its status, and what is no request at all too", async () => {
  const secret = await post("/claude/one/v1/messages", token("one"), claudeRequest("it is sk-ant-ort01-made-up"));
  expect([secret.status, JSON.stringify(await secret.json())]).toEqual([400, expect.not.stringContaining("sk-ant-ort01")]);
  expect((await post("/claude/one/v1/messages", token("one"), "hello")).status).toBe(400);
  expect(ollama.requests).toEqual([]);
});

test("a request that is too large is called too long, so that Claude Code leaves old pictures out and goes on", async () => {
  const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(32 * 1024 * 1024) } };
  const response = await post("/claude/one/v1/messages", token("one"), claudeRequest([{ role: "user", content: [picture] }]));
  expect([response.status, await response.json()]).toEqual([400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long" } }]);
  expect(ollama.requests).toEqual([]);
  expect((await post("/claude/one/v1/messages", token("one"))).status).toBe(200);
});

test("what the door knows of a chat is of that chat alone, for as long as it is open, and what it says is in its log", async () => {
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  try {
    const never = () => Promise.reject(new Error("no turn"));
    const manager = new SessionManager({ store, idleEndMs: 0, createBackend: () => ({ prompt: never, cancel: never, close: async () => {} }) });
    const chatOf = doorChats(manager);
    const [one, two] = [manager.createRecord({ cwd: home }).id, manager.createRecord({ cwd: home }).id];
    const chat = chatOf(one);
    expect([chatOf(one) === chat, chatOf(two) === chat]).toEqual([true, false]);
    chat.tell?.("a word");
    const errors = () => store.replay(one).filter(({ kind }) => kind === "error").map(({ payload }) => payload);
    expect(errors()).toEqual([{ message: "a word", notice: true }]);
    await manager.close(one);
    chat.tell?.("too late");
    expect([errors().length, chatOf(one) === chat]).toEqual([1, false]);
  } finally {
    store.close();
  }
});

test("a Claude Code whose connection breaks takes its request with it", async () => {
  const body = JSON.stringify(claudeRequest("stall it"));
  const socket = connect(port, "127.0.0.1");
  let got = "";
  socket.on("data", (data) => {
    got += String(data);
  });
  socket.on("error", () => {});
  socket.write(`POST /claude/one/v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token("one")}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  await waitFor(() => got.includes('"text":"one"'), "the first word");
  expect(ollama.chats()[0]?.aborted).toBe(false);
  socket.destroy();
  await waitFor(() => ollama.chats()[0]?.aborted === true, "the end of the request");
});
