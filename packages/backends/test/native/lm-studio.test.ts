import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ChatCount } from "../../src/native/lm-studio.ts";
import { lookForChat, type Ready } from "../../src/native/servers.ts";
import type { FakeLmModel } from "../fixtures/fake-servers.ts";
import { cleanUpServers, failed, LM, lmStudio, on, readme, RESULT, said, until } from "./model-servers.ts";
import { errors, results } from "./scripted.ts";

/**
 * What LM Studio does and nobody else (decision record 0017, "Other model servers"): it leaves messages out of a chat that is too
 * long without a word, and it keeps one model that a chat brought in.
 */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const TOO_LONG = "This chat no longer fits this model. Choose a model with more room.";
const WORDS = "word word word word\n";
/** One token for every two characters, twice what monad's estimate begins with. */
const NUMBERS = "1 2 3 4 5 6 7 8 9 0\n";
const loaded = (size: number, more: Partial<FakeLmModel> = {}) => ({ "qwen3-0.6b": { max: 40_960, tools: true, loaded: { "qwen3-0.6b": size }, ...more } });
/** The first chat is done with, and then something happens before LM Studio gets the next request. */
function afterChat(server: ReturnType<typeof lmStudio>, what: () => void): void {
  const push = server.requests.push.bind(server.requests);
  server.requests.push = (...asked) => {
    if (asked[0]?.path === "/v1/chat/completions" && asked[0].body.stream) {
      setTimeout(what);
    }
    return push(...asked);
  };
}

describe("a chat that is too long is never cut", () => {
  test("where the text is denser than monad takes it to be", async () => {
    const server = lmStudio(loaded(8192));
    const run = await on(LM, { "lm-studio": server.port });
    await run.prompt("hello");
    expect(await failed(run.prompt(NUMBERS.repeat(750)))).toBe(TOO_LONG);
    expect(errors(run.log())).toEqual([TOO_LONG]);
    expect([server.state.cut, server.chats().length]).toEqual([0, 1]);
    // What the tools read is shortened for the next message then, as with a server that refuses a chat.
    const second = await on(LM, { "lm-studio": lmStudio(loaded(8192)).port });
    await second.prompt("hello");
    readme(second, NUMBERS.repeat(540));
    expect(await failed(second.prompt("read it"))).toBe(TOO_LONG);
    expect(await second.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  });

  test("where the model has less room than as the turn began", async () => {
    const server = lmStudio(loaded(32_768));
    afterChat(server, () => {
      (server.state.models["qwen3-0.6b"] as FakeLmModel).loaded = { "qwen3-0.6b": 4096 };
    });
    const run = await on(LM, { "lm-studio": server.port });
    readme(run, WORDS.repeat(900));
    expect(await failed(run.prompt("read it"))).toBe(TOO_LONG);
    expect([server.state.cut, server.chats().length]).toEqual([0, 1]);
  });

  test("and nobody is asked for a number where there is room in any case", async () => {
    const server = lmStudio();
    const run = await on(LM, { "lm-studio": server.port });
    readme(run);
    await run.prompt("read it");
    await run.prompt("hello");
    expect([server.counts().length, server.chats().length]).toEqual([0, 3]);
  });

  test("a large file that fits is no end: LM Studio says how long it is, and has nothing to read for that", async () => {
    const server = lmStudio(loaded(16_384));
    const run = await on(LM, { "lm-studio": server.port });
    readme(run, WORDS.repeat(1000)); // As much as one call reads: 16,000 bytes, and some 5,000 tokens.
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    expect(results(run.log())[0]?.length).toBeGreaterThan(15_000);
    // The text with letters behind it, and once the letters alone. Both are refused, so no model read them.
    expect(server.counts().map(({ body }) => [body.messages.length, body.max_tokens])).toEqual([[1, 1], [1, 1]]);
    await run.prompt("read once more"); // The letters are as long as they were.
    expect(server.counts().filter(({ body }) => !body.messages[0].content.includes("word"))).toHaveLength(1);
    expect(server.chats().map(({ body }) => body.max_tokens)).toEqual([4096, 4096, 4096, 4096]);
    expect(server.state.cut).toBe(0);
  });

  test("the program for MLX says no number: a text that may not fit is read once more to know it", async () => {
    const server = lmStudio(loaded(8192, { format: "mlx" }));
    const run = await on(LM, { "lm-studio": server.port });
    readme(run, WORDS.repeat(400));
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    const asked = server.counts().map(({ body }) => body.messages[0].content.endsWith(" o p"));
    expect(asked.at(-1)).toBe(false);
    const dense = await on(LM, { "lm-studio": server.port });
    expect(await failed(dense.prompt(NUMBERS.repeat(750)))).toBe(TOO_LONG);
    expect(server.state.cut).toBe(0);
    // With room for an answer in any case it is not read twice.
    const large = lmStudio(loaded(32_768, { format: "mlx" }));
    const second = await on(LM, { "lm-studio": large.port });
    await second.prompt(WORDS.repeat(1250));
    expect(large.counts().map(({ body }) => body.messages[0].content.endsWith(" o p"))).toEqual([true]);
    expect(large.chats().at(-1)?.body.max_tokens).toBeLessThan(8192);
    expect(large.chats().at(-1)?.body.max_tokens).toBeGreaterThanOrEqual(2048);
  });

  test("no answer is let run over the end, where the program for MLX would drop the beginning of the chat", async () => {
    const server = lmStudio(loaded(8192));
    const run = await on(LM, { "lm-studio": server.port });
    await run.prompt("hello");
    expect(await run.prompt(NUMBERS.repeat(600))).toMatchObject({ stopReason: "end_turn" });
    const { max_tokens, messages, tools } = server.chats().at(-1)?.body ?? {};
    const sent = [tools, messages].map((part) => JSON.stringify(part).match(/ ?(?:[a-z_]{1,8}|\d|[^a-z_\d ]{1,3})| /gi)?.length ?? 0);
    expect(max_tokens).toBeLessThan(2048);
    expect((sent[0] ?? 0) + (sent[1] ?? 0) * 0.9 + max_tokens).toBeLessThan(8192);
  });

  test("and where it was cut all the same, its own number says so: the turn ends, and nothing that it asked for runs", async () => {
    const server = lmStudio(loaded(32_768));
    const run = await on(LM, { "lm-studio": server.port });
    await run.prompt(WORDS.repeat(1000));
    // Somebody else has it loaded anew in the very moment between the look and the request.
    const push = server.requests.push.bind(server.requests);
    server.requests.push = (...asked) => {
      if (asked[0]?.path === "/v1/chat/completions") {
        (server.state.models["qwen3-0.6b"] as FakeLmModel).loaded = { "qwen3-0.6b": 6000 };
      }
      return push(...asked);
    };
    readme(run);
    expect(await failed(run.prompt("read it"))).toBe(TOO_LONG);
    expect(server.state.cut).toBe(1);
    expect(results(run.log())).toEqual(["The model's tool call was cut off."]);
  });
});

test("around the texts there is room for what the model's own template writes", async () => {
  const server = lmStudio(loaded(4096));
  const count = new ChatCount({ baseURL: `http://127.0.0.1:${server.port}/`, fetch, isDirect: true });
  const model = { id: "qwen3-0.6b", size: 4096 };
  const asked = (text: string) => ({ prompt: [{ role: "user" as const, content: [{ type: "text" as const, text }] }], maxOutputTokens: 1024 });
  const signal = new AbortController().signal;
  expect((await count.roomFor(asked("x".repeat(2700)), model, signal)).longest).toBe(1024);
  expect(server.counts()).toHaveLength(0);
  // It could have as many tokens as characters, and with a template around it not all of the answer would fit.
  expect((await count.roomFor(asked("x".repeat(3000)), model, signal)).longest).toBe(1024);
  expect(server.counts().length).toBeGreaterThan(0);
  const tokens = 3500;
  const { longest } = await count.roomFor(asked("7".repeat(tokens)), model, signal);
  expect(longest).toBeLessThan(4096 - tokens - 200);
  expect(longest).toBeGreaterThan(4096 - tokens - 400);
});

test("a template that writes the tools shorter than they came is no cut", async () => {
  const server = lmStudio(loaded(7500));
  const count = new ChatCount({ baseURL: `http://127.0.0.1:${server.port}/`, fetch, isDirect: true });
  const asked = {
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "7".repeat(3000) }] }],
    tools: [{ type: "function" as const, name: "tool", description: "word ".repeat(600), inputSchema: {} }],
    maxOutputTokens: 1024,
  };
  const { read } = await count.roomFor(asked, { id: "qwen3-0.6b", size: 7500 }, new AbortController().signal);
  expect(server.counts().length).toBeGreaterThan(0);
  expect(() => read(1200)).toThrow("exceeds the context");
  expect(() => read(3050)).not.toThrow();
  // From then on its own number counts.
  const longer = { ...asked, prompt: [...asked.prompt, ...asked.prompt] };
  const next = await count.roomFor(longer, { id: "qwen3-0.6b", size: 7500 }, new AbortController().signal);
  expect(() => next.read(2700)).toThrow("exceeds the context");
});

test("pictures take what LM Studio's count left for them, in any later request that has them", async () => {
  const server = lmStudio(loaded(40_000));
  const count = new ChatCount({ baseURL: `http://127.0.0.1:${server.port}/`, fetch, isDirect: true });
  const message = (text: string, ...pictures: string[]) => ({
    role: "user" as const,
    content: [...pictures.map((data) => ({ type: "file" as const, mediaType: "image/jpeg", data: { type: "data" as const, data } })), { type: "text" as const, text }],
  });
  /** What the pictures of a request are taken for, about: the rest of the room is for the answer. */
  const taken = async (prompt: ReturnType<typeof message>[], tokens?: number) => {
    const { longest, read } = await count.roomFor({ prompt, maxOutputTokens: 40_000 }, { id: "qwen3-0.6b", size: 40_000 }, new AbortController().signal);
    if (tokens !== undefined) {
      read(tokens);
    }
    return Math.round((40_000 - 256 - longest) / 100);
  };
  expect(await taken([message("one", "a", "b")], 1000)).toBe(96);
  expect(await taken([message("another", "a", "b")], 1000)).toBe(10);
  expect(await taken([message("changed", "b")])).toBe(10); // Nobody knows which of them took it.
  expect(await taken([message("changed", "a", "b"), message("the same again", "a")])).toBe(59);
  // One that goes on: what LM Studio counted last is in it, and only what is new comes to that.
  const goesOn = [message("another", "a", "b"), message("two", "c")];
  expect(await taken(goesOn, 1500)).toBe(56);
  expect(await taken([...goesOn, message("three")])).toBe(13);
  expect(await taken([message("changed", "a", "b", "c")])).toBe(15); // The whole request had no more.
  // The texts of an earlier chat say nothing of the pictures in another one.
  await taken([message("word ".repeat(9000))], 9100);
  await taken([message("short", "d")], 1000);
  expect(await taken([message("changed", "d")])).toBe(10);
});

describe("two chats that need two models", () => {
  const OTHER = "native:lm-studio/other";
  const two = () => lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true }, other: { max: 40_960, tools: true } }, { loadMs: 20 });
  const pair = async (server: ReturnType<typeof two>) => [await on(LM, { "lm-studio": server.port }), await on(OTHER, { "lm-studio": server.port })] as const;
  const loads = (server: ReturnType<typeof two>) => server.requests.filter(({ path }) => path === "/api/v1/chat").map(({ body }) => body.model);

  test("the second one waits until the answer of the first has ended, and both are whole", async () => {
    const server = two();
    const [one, other] = await pair(server);
    const first = one.prompt("wait for it");
    await until(() => said(one) === "one");
    const second = other.prompt("hello");
    await until(() => server.paths().length === 12);
    await Bun.sleep(100);
    expect([loads(server), said(other)]).toEqual([["qwen3-0.6b"], ""]);
    server.state.goOn.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
    expect([said(one), said(other), loads(server)]).toEqual(["one two", "echo: hello", ["qwen3-0.6b", "other"]]);
  });

  test("both at once, with nothing loaded, and through several steps", async () => {
    const server = two();
    const [one, other] = await pair(server);
    readme(one);
    readme(other);
    await Promise.all([one.prompt("read it"), other.prompt("read it")]);
    expect([said(one), said(other), errors(one.log()), errors(other.log())]).toEqual([RESULT, RESULT, [], []]);
    expect(server.chats()).toHaveLength(4);
  });

  test("two on one model are answered at once, also when the first one had to load it", async () => {
    const server = two();
    const [one, other] = [await on(LM, { "lm-studio": server.port }), await on(LM, { "lm-studio": server.port })];
    const both = [one.prompt("wait for it"), other.prompt("wait for it")];
    await until(() => said(one) === "one" && said(other) === "one");
    expect(loads(server)).toEqual(["qwen3-0.6b"]);
    server.state.goOn.resolve();
    expect(await Promise.all(both)).toMatchObject([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
    // Who had to load it right before a request lets others in as soon as it is there.
    server.take();
    const at = { baseURL: `http://127.0.0.1:${server.port}/`, fetch, isDirect: true };
    const look = async () => await lookForChat({ model: "qwen3-0.6b", only: "lm-studio", isInFile: false }, at, new AbortController().signal);
    const [first, second] = [await look(), await look()];
    expect([first?.ready, loads(server).length]).toEqual([second?.ready as Ready, 2]);
    first?.leave();
    second?.leave();
  });

  test("a stop ends the wait, and whoever comes after it is not kept", async () => {
    const server = two();
    const [one, other] = await pair(server);
    const third = await on(LM, { "lm-studio": server.port });
    const first = one.prompt("wait for it");
    await until(() => said(one) === "one");
    const second = other.prompt("hello");
    await Bun.sleep(100);
    // It has the same model as the first one, and is behind the second one all the same, or that one could wait for good.
    const last = third.prompt("hello");
    await Bun.sleep(100);
    expect(said(third)).toBe("");
    await other.manager.cancel(other.id);
    expect(await second).toMatchObject({ stopReason: "cancelled" });
    expect(await last).toMatchObject({ stopReason: "end_turn" });
    server.state.goOn.resolve();
    expect(await first).toMatchObject({ stopReason: "end_turn" });
    expect([said(one), said(third), loads(server)]).toEqual(["one two", "echo: hello", ["qwen3-0.6b"]]);
  });

  test("a stop in the middle of an answer, and an answer that fails, let the next one in", async () => {
    const server = two();
    const [one, other] = await pair(server);
    const first = one.prompt("stall it");
    await until(() => said(one) === "one");
    const second = other.prompt("hello");
    await one.manager.cancel(one.id);
    expect(await first).toMatchObject({ stopReason: "cancelled" });
    expect(await second).toMatchObject({ stopReason: "end_turn" });
    expect(await failed(other.prompt("drop it"))).toBe("lm-studio stopped in the middle of its answer. Try again later or choose another model.");
    expect(await one.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
  });

  test("a stop while it loads: LM Studio loads on, and whoever comes next waits for that", async () => {
    for (const next of ["the same", "another"]) {
      const server = two();
      server.state.loadMs = 600;
      const [one, other] = await pair(server);
      const first = one.prompt("hello");
      await until(() => loads(server).length === 1);
      const start = Date.now();
      await one.manager.cancel(one.id);
      expect(await first).toMatchObject({ stopReason: "cancelled" });
      expect(Date.now() - start).toBeLessThan(400);
      const run = next === "another" ? other : one;
      expect(await run.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
      expect([said(run), errors(run.log())]).toEqual(["echo: hello", []]);
      expect(loads(server)).toEqual(next === "another" ? ["qwen3-0.6b", "other"] : ["qwen3-0.6b"]);
    }
  });

  test("a model that somebody takes away in the middle has the sentence for that", async () => {
    for (const words of ["Model unloaded by user or API request.", "Model is unloaded.", "Model does not exist."]) {
      const server = two();
      const [one] = await pair(server);
      const turn = failed(one.prompt("wait for it"));
      await until(() => said(one) === "one");
      server.take(words);
      expect(await turn).toBe("lm-studio stopped in the middle of its answer. Try again later or choose another model.");
    }
  });
});
