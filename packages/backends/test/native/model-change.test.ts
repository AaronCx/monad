import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeOpenAI } from "../fixtures/fake-openai.ts";
import { cleanUpDaemons, daemon, errors, results, session, type Setup, updateOf } from "./scripted.ts";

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

test("an address that providers.json has only since then gets the whole conversation from the next change of the model on", async () => {
  const run = await session([], real({ config: providers(fake.url) }));
  await run.prompt("one");
  const other = startFakeOpenAI();
  try {
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(other.url, NEW_KEY)), { mode: 0o600 });
    // A session that runs goes on with the server that it has.
    await run.prompt("two");
    expect([texts().at(-1), other.requests.length]).toEqual(["user: two", 0]);
    const before = fake.requests.length;
    run.manager.setOptions(run.id, { backend: LLAMA });
    await run.prompt("three");
    expect(fake.requests).toHaveLength(before);
    expect(other.requests).toMatchObject([{ model: "llama", authorization: `Bearer ${NEW_KEY}` }]);
    const got = other.requests[0]?.messages.flatMap(({ role, content }) => (role === "user" ? [content] : []));
    expect(got).toEqual(["one", "two", "three"]);
  } finally {
    other.stop();
  }
});

test("a choice looks the settings up again, also when it comes back to the model that the session had", async () => {
  const other = startFakeOpenAI();
  try {
    const run = await session([], real({ config: providers(fake.url) }));
    await run.prompt("one");
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(other.url, NEW_KEY)), { mode: 0o600 });
    const before = fake.requests.length;
    run.manager.setOptions(run.id, { backend: LLAMA });
    run.manager.setOptions(run.id, { backend: QWEN });
    await run.prompt("two");
    expect(fake.requests).toHaveLength(before);
    expect(other.requests).toMatchObject([{ model: "qwen", authorization: `Bearer ${NEW_KEY}` }]);
    // Once: what is written after it counts from the next choice on.
    writeFileSync(join(run.home, "providers.json"), "{");
    await run.prompt("three");
    expect(other.requests).toHaveLength(2);
    // A choice that cannot be looked up ends the message with the reason, and goes nowhere else.
    run.manager.setOptions(run.id, { backend: QWEN });
    await expect(run.prompt("four")).rejects.toThrow("providers.json is not valid JSON");
    expect([fake.requests.length, other.requests.length]).toEqual([before, 2]);
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(providers(fake.url)), { mode: 0o600 });
    await run.prompt("five");
    expect([fake.requests.length, other.requests.length]).toEqual([before + 1, 2]);
  } finally {
    other.stop();
  }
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
