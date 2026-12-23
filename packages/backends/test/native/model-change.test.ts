import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeOpenAI } from "../fixtures/fake-openai.ts";
import { divert } from "../fixtures/strict-servers.ts";
import { cleanUpDaemons, daemon, errors, results, session, type Setup, shape, updateOf } from "./scripted.ts";

/**
 * Another model of the same provider for a session of monad's own loop (decision records 0011 and 0014). The loop
 * keeps no conversation, so the next model gets all of it from the log.
 */

setDefaultTimeout(60_000);

const OLD_KEY = "sk-old-0123456789abcdef";
const NEW_KEY = "sk-new-fedcba9876543210";
const [QWEN, LLAMA, GONE] = ["qwen", "llama", "gone"].map((model) => `native:openai-compatible/${model}`) as [string, string, string];

const fake = startFakeOpenAI();
/** Before the fake: it has no model "gone". */
let front: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = await request.text();
      if ((JSON.parse(body) as { model: string }).model === "gone") {
        return Response.json({ error: { message: 'model "gone" not found' } }, { status: 404 });
      }
      return await fetch(new URL(new URL(request.url).pathname, fake.url), { method: "POST", headers: request.headers, body });
    },
  });
});
afterEach(cleanUpDaemons);
afterAll(() => {
  front.stop(true);
  fake.stop();
});

/** The base URL of a server, with a key and what each model may write. */
const providers = (baseURL: string, apiKey = OLD_KEY) => ({
  providers: { "openai-compatible": { baseURL, apiKey } },
  models: { "openai-compatible/qwen": { maxOutputTokens: 1111 }, "openai-compatible/llama": { maxOutputTokens: 2222 } },
});
/** The loop with the models of its settings, in place of a scripted one. */
const real = (more: Setup = {}): Setup => ({ backend: QWEN, options: { model: undefined }, ...more });
const lastRequest = () => fake.requests.at(-1) as (typeof fake.requests)[number] & { max_tokens?: number };
const texts = () => lastRequest().messages.map(({ role, content }) => `${role}: ${content ?? ""}`);

test("the next model gets the whole conversation, and what the session left running runs on", async () => {
  const run = await session([], real({ config: providers(fake.url) }));
  await run.prompt("background now");
  await run.prompt("shell echo from the shell");
  expect(lastRequest()).toMatchObject({ model: "qwen", max_tokens: 1111 });
  const pid = Number(/pid (\d+)/.exec(results(run.log())[0] ?? "")?.[1]);
  expect(() => process.kill(pid, 0)).not.toThrow();

  run.manager.setOptions(run.id, { backend: LLAMA });
  await run.prompt("and now?");
  expect(lastRequest()).toMatchObject({ model: "llama", max_tokens: 2222 });
  const got = texts();
  expect(got.filter((text) => text.startsWith("user:"))).toEqual([
    "user: background now",
    "user: shell echo from the shell",
    "user: and now?",
  ]);
  expect(got.some((text) => text.startsWith("tool:") && text.includes("from the shell"))).toBe(true);
  expect(got.at(-2)).toStartWith("assistant: result: ");
  expect(run.backends).toHaveLength(1);
  expect(() => process.kill(pid, 0)).not.toThrow();

  // And after a restart of monadd.
  await run.manager.shutdown();
  const next = daemon([], real({ store: run.store, root: run.root }));
  await next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "after the restart" }] });
  expect(lastRequest().model).toBe("llama");
  expect(texts()).toContain("user: background now");
});

test("a message that the server had no model for is in the conversation of the next one", async () => {
  const run = await session([], real({ backend: GONE, config: providers(`http://127.0.0.1:${front.port}/v1`) }));
  await expect(run.prompt("hello")).rejects.toThrow();
  expect(errors(run.log())).toEqual(['model "gone" not found']);
  run.manager.setOptions(run.id, { backend: QWEN });
  await run.prompt("anybody there?");
  expect(lastRequest().model).toBe("qwen");
  const asked = texts().filter((text) => text.startsWith("user:")).join("\n");
  expect(asked).toContain("hello");
  expect(asked).toContain("anybody there?");
});

test("a key that providers.json has only since then is used, and never shown", async () => {
  const run = await session([], real({ config: providers(fake.url) }));
  await run.prompt("one");
  expect(lastRequest().authorization).toBe(`Bearer ${OLD_KEY}`);
  writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(fake.url, NEW_KEY)), { mode: 0o600 });
  run.manager.setOptions(run.id, { backend: LLAMA });
  await run.prompt(`say ${NEW_KEY} and ${OLD_KEY}`);
  expect(lastRequest().authorization).toBe(`Bearer ${NEW_KEY}`);
  const said = run.log().flatMap((event) => {
    const update = event.kind === "update" ? updateOf(event) : undefined;
    return update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
  });
  expect(said.join("")).toEndWith("say [redacted] and [redacted]");
});

test("the key of any entry is one that nobody sees, whatever its name and whichever provider the session is on", async () => {
  const config = { ...providers(fake.url), providers: { "openai-compatible": { baseURL: fake.url }, studio: { apiKey: OLD_KEY, baseURL: "http://127.0.0.1:9/v1" } } };
  const run = await session([], real({ config }));
  await run.prompt(`say ${OLD_KEY} and ${NEW_KEY}`);
  // The second is stored only after it was said: from then on it is in no answer and in no request.
  const more = { ...config.providers, pc: { apiKey: NEW_KEY, baseURL: "https://models.example/v1" } };
  writeFileSync(join(run.home, "providers.json"), JSON.stringify({ ...config, providers: more }), { mode: 0o600 });
  await run.prompt(`shell echo ${NEW_KEY}`);
  const said = run.log().filter(({ kind }) => kind === "update").map((event) => JSON.stringify(updateOf(event)));
  expect(said.filter((text) => text.includes(OLD_KEY))).toEqual([]);
  expect(results(run.log()).at(-1)).toStartWith("[redacted]\n");
  expect(JSON.stringify(lastRequest().messages.slice(1))).not.toContain(NEW_KEY);
  expect(fake.requests.slice(-3).map(({ authorization }) => authorization)).toEqual([null, null, null]);
});

test("every message goes to the address, and with the key, that providers.json has as it is sent", async () => {
  const run = await session([], real({ config: providers(fake.url) }));
  await run.prompt("one");
  const other = startFakeOpenAI();
  try {
    const before = fake.requests.length;
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(other.url, NEW_KEY)), { mode: 0o600 });
    await run.prompt("two");
    run.manager.setOptions(run.id, { backend: LLAMA });
    await run.prompt("three");
    expect(fake.requests).toHaveLength(before);
    expect(other.requests.map(({ model, authorization }) => [model, authorization])).toEqual([["qwen", `Bearer ${NEW_KEY}`], ["llama", `Bearer ${NEW_KEY}`]]);
    const got = other.requests[0]?.messages.flatMap(({ role, content }) => (role === "user" ? [content] : []));
    expect(got).toEqual(["one", "two"]);
    // Back to what the file said at first.
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(fake.url)), { mode: 0o600 });
    await run.prompt("four");
    expect([fake.requests.length, other.requests.length, lastRequest().authorization]).toEqual([before + 1, 2, `Bearer ${OLD_KEY}`]);
  } finally {
    other.stop();
  }
});

test("a server whose entry was taken out gets nothing more, nor does any while the file cannot be read", async () => {
  const run = await session([], real({ config: providers(fake.url) }));
  await run.prompt("one");
  const before = fake.requests.length;
  const write = (text: string) => writeFileSync(join(run.home, "providers.json"), text, { mode: 0o600 });
  write(JSON.stringify({ models: { "openai-compatible/qwen": {} } }));
  expect(await run.prompt("two").catch(String)).toContain("openai-compatible");
  write("{");
  expect(await run.prompt("three").catch(String)).toContain("providers.json is not valid JSON");
  expect(fake.requests).toHaveLength(before);
  expect(errors(run.log())).toEqual([
    "monad cannot use openai-compatible as it is set up now. On the computer run: monad harness",
    "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness",
  ]);
  write(JSON.stringify(providers(fake.url)));
  await run.prompt("four");
  expect(fake.requests).toHaveLength(before + 1);
});

test("a session whose id has an address that the file names no more: no choice is offered, because none would help", async () => {
  const [at, elsewhere] = ["https://models.example/v1", "https://other.example/v1"];
  const run = await session([], real({ backend: `${QWEN}@${at}`, config: providers(at) }));
  writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(elsewhere)), { mode: 0o600 });
  run.manager.submit(run.id, { promptId: "p1", text: "hello", deviceId: "device-1" });
  while (run.manager.inTurn(run.id)) {
    await Bun.sleep(2);
  }
  const { seq } = run.store.lastEventOfKind(run.id, "prompt") as { seq: number };
  const message =
    "monad cannot use openai-compatible as it is set up now. On the computer run: monad harness. The message was not sent. It waits: send a message, and both are sent.";
  expect(run.log().at(-1)?.payload).toEqual({ message, notSent: seq });
  expect(run.manager.queue(run.id)).toMatchObject({ held: true, prompts: [{ promptId: "p1" }] });
  // What the sentence says holds once the file names the address again.
  writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(at)), { mode: 0o600 });
  const diverted = divert({ "https://models.example": { url: new URL(fake.url).origin } });
  try {
    run.manager.submit(run.id, { promptId: "p2", text: "and now?", deviceId: "device-1" });
    while (run.manager.inTurn(run.id)) {
      await Bun.sleep(2);
    }
  } finally {
    diverted.mockRestore();
  }
  expect(run.manager.queue(run.id)).toEqual({ held: false, prompts: [] });
  expect(texts().slice(1)).toEqual(["user: hello", "assistant: echo: hello", "user: and now?"]);
});

test("a key that was put right helps the chat whose request was refused for it, without another choice", async () => {
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      return request.headers.get("authorization") === `Bearer ${NEW_KEY}`
        ? await fetch(new URL(new URL(request.url).pathname, fake.url), { method: "POST", headers: request.headers, body: await request.text() })
        : Response.json({ error: { message: "wrong key" } }, { status: 401 });
    },
  });
  try {
    const at = `http://127.0.0.1:${gate.port}/v1`;
    const run = await session([], real({ config: providers(at) }));
    expect(await run.prompt("one").catch(String)).toContain("openai-compatible does not accept the API key");
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(at, NEW_KEY)), { mode: 0o600 });
    expect(await run.prompt("two").catch(String)).toMatchObject({ stopReason: "end_turn" });
    expect(texts().at(-1)).toBe("user: one\n\ntwo");
  } finally {
    gate.stop(true);
  }
});

describe("a chat that goes to another provider while its message is on the way", () => {
  /** "busy" answers as `answers` says, one request after the other, and "pc" is the fake server. */
  async function between(answers: Array<() => Promise<Response>>) {
    const asked: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        asked.push(((await request.json()) as { messages: Array<{ role: string }> }).messages.at(-1)?.role ?? "");
        return (await answers.shift()?.()) ?? new Response("no more", { status: 500 });
      },
    });
    const config = { providers: { busy: { baseURL: `http://127.0.0.1:${server.port}/v1` }, pc: { baseURL: fake.url } } };
    const run = await session([], real({ backend: "native:busy/big", config }));
    return { ...run, asked, stop: () => server.stop(true) };
  }
  const overloaded = (ms: number) => new Response("overloaded", { status: 503, headers: { "retry-after-ms": `${ms}` } });
  const until = async (ready: () => boolean) => {
    while (!ready()) {
      await Bun.sleep(2);
    }
  };

  test.each(["while the server has the request", "in the wait before the next one"])("it goes there: %s", async (when) => {
    const gate = Promise.withResolvers<void>();
    const run = await between([
      async () => {
        await gate.promise;
        return overloaded(300);
      },
    ]);
    try {
      const before = fake.requests.length;
      const sent = run.prompt("hello");
      await until(() => run.asked.length === 1);
      if (when.startsWith("in the wait")) {
        gate.resolve();
        await Bun.sleep(100);
      }
      run.manager.setOptions(run.id, { backend: "native:pc/qwen" }, { kind: "computer" }, run.receiverOf("native:pc/qwen"));
      gate.resolve();
      expect((await sent).stopReason).toBe("end_turn");
      expect(run.asked).toEqual(["user"]);
      expect(fake.requests).toHaveLength(before + 1);
      expect([lastRequest().model, texts().slice(1)]).toEqual(["qwen", ["user: hello"]]);
      expect(shape(run.log())).toEqual(["session_created", "prompt", "options_changed", "agent_message_chunk", "agent_message_chunk", "usage_update", "turn_ended"]);
    } finally {
      run.stop();
    }
  });

  test("a turn that a model began to answer ends there, also where one of its requests has to be sent again", async () => {
    const gate = Promise.withResolvers<void>();
    const events = (...choices: object[]) =>
      new Response(`${choices.map((choice) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, ...choice }] })}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    const call = { index: 0, id: "one", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } };
    const run = await between([
      async () => events({ delta: { tool_calls: [call] } }, { delta: {}, finish_reason: "tool_calls" }),
      async () => {
        await gate.promise;
        return overloaded(10);
      },
      async () => events({ delta: { content: "done" } }, { delta: {}, finish_reason: "stop" }),
    ]);
    try {
      const before = fake.requests.length;
      const sent = run.prompt("read it");
      await until(() => run.asked.length === 2);
      run.manager.setOptions(run.id, { backend: "native:pc/qwen" }, { kind: "computer" }, run.receiverOf("native:pc/qwen"));
      gate.resolve();
      expect((await sent).stopReason).toBe("end_turn");
      expect([run.asked, fake.requests.length]).toEqual([["user", "tool", "tool"], before]);
      await run.prompt("and now?");
      expect([run.asked.length, texts().slice(-2)]).toEqual([3, ["assistant: done", "user: and now?"]]);
    } finally {
      run.stop();
    }
  });
});

test("what was shortened to fit a small model is whole for the next one", async () => {
  const small = { contextWindow: 7000, maxOutputTokens: 1000 };
  const models = { "openai-compatible/qwen": small, "openai-compatible/llama": {} };
  const run = await session([], real({ config: { ...providers(fake.url), models } }));
  writeFileSync(join(run.cwd, "README.md"), `${"0123456789".repeat(9)}\n`.repeat(33));
  const shortened = () => texts().some((text) => text.startsWith("tool: [output elided"));
  let reads = 0;
  while (reads < 20 && (reads === 0 || !shortened())) {
    await run.prompt("read it");
    reads += 1;
  }
  expect(shortened()).toBe(true);
  run.manager.setOptions(run.id, { backend: LLAMA });
  await run.prompt("and now?");
  expect(shortened()).toBe(false);
  expect(texts().filter((text) => text.startsWith("tool: "))).toHaveLength(reads);
});
