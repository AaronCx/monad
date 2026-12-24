import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBackendId } from "@aaroncx/protocol";
import { APICallError } from "ai";
import { ollamaModel } from "../../src/native/ollama.ts";
import {
  addressMark,
  buildNativeModel,
  loadProvidersConfig,
  nativeProviderFetch,
  type NativeSpec,
  nativeSetup,
  type ProviderPlace,
  providerPlace,
  secretKeys,
} from "../../src/native/provider.ts";
import { type FakeModel, RUNNER_GONE, startFakeOllama } from "../fixtures/fake-ollama.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

/** Ollama through its own interface (decision record 0011, "Ollama"), against fake servers on ports of their own. */

setDefaultTimeout(60_000);

const servers: { stop: () => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});
/** A fake Ollama that ends with the test. */
function ollama(options: Parameters<typeof startFakeOllama>[0] = {}) {
  const server = startFakeOllama(options);
  servers.push(server);
  return server;
}
/** The same for a server that is none: it answers each request with the next reply. */
function other(...replies: ((request: Request) => Response | Promise<Response>)[]) {
  let asked = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request) => {
      asked += 1;
      return (replies[asked - 1] ?? (() => new Response("no more replies", { status: 400 })))(request);
    },
  });
  servers.push({ stop: () => server.stop(true) });
  return { url: `http://127.0.0.1:${server.port}/`, asked: () => asked };
}

type Model = ReturnType<typeof ollamaModel>;
type Asked = Parameters<Model["doStream"]>[0];
type Part = Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
const model = (baseURL: string, apiKey?: string) => ollamaModel("qwen3:8b", { baseURL, apiKey, fetch: nativeProviderFetch });
const says = (text: string): Asked["prompt"] => [
  { role: "system", content: "Be brief." },
  { role: "user", content: [{ type: "text", text }] },
];
const READ = { type: "function" as const, name: "read_file", description: "Reads.", inputSchema: { type: "object" as const, properties: { path: { type: "string" as const } } } };
async function partsOf(asked: ReturnType<Model["doStream"]>): Promise<Part[]> {
  const parts: Part[] = [];
  for await (const part of (await asked).stream) {
    parts.push(part);
  }
  return parts;
}
const failure = async (asked: PromiseLike<unknown>) => await Promise.resolve(asked).then(() => undefined, (error: unknown) => error as APICallError);
const usage = (input?: number, output?: number, raw?: Record<string, number>) => ({
  inputTokens: { total: input, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: undefined, reasoning: undefined },
  ...(raw ? { raw } : {}),
});

describe("the model for POST /api/chat", () => {
  test("a chat with calls and their results, in Ollama's form, with nothing cut and the size of its text", async () => {
    const server = ollama();
    const prompt: Asked["prompt"] = [
      ...says("read it"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "I look." },
          { type: "tool-call", toolCallId: "abcdefgh1", toolName: "read_file", input: { path: "a.txt" } },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "abcdefgh1", toolName: "read_file", output: { type: "text", value: "1\thi" } }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "abcdefgh2", toolName: "read_file", input: {} }],
      },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "abcdefgh2", toolName: "read_file", output: { type: "error-text", value: "no" } }] },
    ];
    const providerOptions = { ollama: { num_ctx: 32_768, think: false, keep_alive: "30m", temperature: 0.2, top_k: 20 }, local: { seed: 1 } };
    await partsOf(model(server.url).doStream({ prompt, tools: [READ], maxOutputTokens: 8192, providerOptions }));
    expect(server.paths()).toEqual(["POST /api/chat"]);
    expect(server.requests[0]?.authorization).toBeNull();
    expect(server.requests[0]?.body).toEqual({
      model: "qwen3:8b",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "read it" },
        { role: "assistant", content: "I look.", tool_calls: [{ id: "abcdefgh1", function: { name: "read_file", arguments: { path: "a.txt" } } }] },
        { role: "tool", content: "1\thi", tool_name: "read_file", tool_call_id: "abcdefgh1" },
        { role: "assistant", content: "", tool_calls: [{ id: "abcdefgh2", function: { name: "read_file", arguments: {} } }] },
        { role: "tool", content: "no", tool_name: "read_file", tool_call_id: "abcdefgh2" },
      ],
      tools: [{ type: "function", function: { name: "read_file", description: "Reads.", parameters: READ.inputSchema } }],
      stream: true,
      truncate: false,
      shift: false,
      think: false,
      keep_alive: "30m",
      options: { temperature: 0.2, top_k: 20, num_ctx: 32_768, num_predict: 8192 },
    });
    expect(server.loaded).toEqual({ "qwen3:8b": 32_768 });
  });

  test("a chat without tools says nothing of tools, and a key goes along where there is one", async () => {
    const server = ollama({ key: "sk-test", models: { "qwen3:8b": { context: 8192, capabilities: ["completion"] } } });
    await partsOf(model(`${server.url}`, "sk-test").doStream({ prompt: says("hello") }));
    expect(server.requests[0]).toMatchObject({ authorization: "Bearer sk-test", body: { messages: [{ role: "system" }, { role: "user" }], options: {} } });
    expect(Object.keys(server.requests[0]?.body ?? {}).sort()).toEqual(["messages", "model", "options", "shift", "stream", "truncate"]);
  });

  test("the answer as it comes: a thought, the words, whole calls, the counts, also where a character comes in two pieces", async () => {
    const server = ollama();
    const over = (text: string) => partsOf(model(server.url).doStream({ prompt: says(text), tools: [READ] }));
    const counts = (n: number) => usage(n, 7, { prompt_eval_count: n, eval_count: 7 });
    expect(await over("think é")).toEqual([
      { type: "stream-start", warnings: [] },
      { type: "reasoning-start", id: "thought" },
      { type: "reasoning-delta", id: "thought", delta: "hm, " },
      { type: "reasoning-delta", id: "thought", delta: "so" },
      { type: "reasoning-end", id: "thought" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "echo: " },
      { type: "text-delta", id: "text", delta: "think é" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: counts(expect.any(Number) as unknown as number) },
    ]);
    expect(await over("both of them")).toEqual([
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "I look. " },
      { type: "text-end", id: "text" },
      ...["call_0", "call_1"].flatMap((id): Part[] => [
        { type: "tool-input-start", id, toolName: "read_file" },
        { type: "tool-input-delta", id, delta: '{"path":"README.md"}' },
        { type: "tool-input-end", id },
        { type: "tool-call", toolCallId: id, toolName: "read_file", input: '{"path":"README.md"}' },
      ]),
      { type: "finish", finishReason: { unified: "tool-calls", raw: "stop" }, usage: counts(expect.any(Number) as unknown as number) },
    ]);
    // Wherever the two pieces of a line meet, one of these has a character there.
    for (const text of ["é".repeat(400), `x${"é".repeat(400)}`]) {
      const said = (await over(text)).flatMap((part) => (part.type === "text-delta" ? [part.delta] : []));
      expect(said.join("")).toBe(`echo: ${text}`);
    }
  });

  const line = (fields: object) => `${JSON.stringify({ model: "qwen3:8b", done: false, ...fields })}\n`;
  const lines = (text: string) => () => new Response(text, { headers: { "content-type": "application/x-ndjson" } });
  const ends = async (text: string) => (await partsOf(model(other(lines(text)).url).doStream({ prompt: says("hi") }))).slice(1);

  test("an answer from an older one: no ids of calls, no counts, no line end after the last line", async () => {
    const call = { function: { name: "read_file", arguments: { path: "a" } } };
    const parts = await ends(`${line({ message: { role: "assistant", content: "", tool_calls: [call, call] } })}\n${line({ message: { content: "" }, done: true }).trim()}`);
    const ids = parts.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : []));
    expect(new Set(ids).size).toBe(2);
    expect(parts.at(-1)).toEqual({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: usage(undefined, undefined, {}) });
  });

  test.each<[string, string, Part[]]>([
    ["cut at the limit of the answer", line({ message: { content: "" }, done: true, done_reason: "length" }), [{ type: "finish", finishReason: { unified: "length", raw: "length" }, usage: usage(undefined, undefined, {}) }]],
    ["that stops without its last line", "", [{ type: "finish", finishReason: { unified: "interrupted", raw: undefined }, usage: usage(undefined, undefined, {}) }]],
    [
      "with an error in the middle",
      line({ error: RUNNER_GONE }),
      [
        { type: "error", error: { message: RUNNER_GONE } },
        { type: "finish", finishReason: { unified: "error", raw: undefined }, usage: usage(undefined, undefined, {}) },
      ],
    ],
    [
      "with lines that are none of Ollama's",
      "<html>\n<body>\n",
      [
        { type: "error", error: new Error("the server sent something that is no answer of Ollama's") },
        { type: "finish", finishReason: { unified: "error", raw: undefined }, usage: usage(undefined, undefined, {}) },
      ],
    ],
  ])("an answer %s", async (_name, last, expected) => {
    const parts = await ends(`${line({ message: { role: "assistant", content: "so" } })}${last}`);
    const ofText = parts.filter(({ type }) => type.startsWith("text"));
    expect(ofText).toEqual([{ type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: "so" }, { type: "text-end", id: "text" }]);
    expect(parts.filter(({ type }) => !type.startsWith("text"))).toEqual(expected);
  });

  test("a line without an end is given up on, and not kept in memory for ever", async () => {
    const { promise: closed, resolve: close } = Promise.withResolvers<void>();
    const endless = new ReadableStream({
      async pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
        await Bun.sleep(0);
      },
      cancel: () => close(),
    });
    const parts = await partsOf(model(other(() => new Response(endless)).url).doStream({ prompt: says("hi") })).catch(String);
    expect(JSON.stringify(parts)).not.toContain("xxx");
    expect(parts).toBe("Error: the server sent something that is no answer of Ollama's");
    await closed; // How much the server has sent by then depends on how busy the computer is.
  });

  test("an answer is over with its last line or an error, and its connection closes then and wherever somebody leaves it", async () => {
    const last = line({ message: { content: "" }, done: true, done_reason: "stop" });
    const over = '{"error":"out of memory"}\n';
    const chat = async (at: string) => await partsOf(model(at).doStream({ prompt: says("hi") }));
    const whole = async (at: string) => await model(at).doGenerate({ prompt: says("hi") });
    const cases: [string, (at: string) => Promise<unknown>, number?][] = [
      [last, chat],
      [over, chat],
      ["<html>\n", chat],
      [`${line({ message: { content: "so" }, remote_host: "https://ollama.com:443" })}`, chat],
      ["x".repeat(9 * 1024 * 1024), chat],
      ["x".repeat(9 * 1024 * 1024), whole],
      ["x".repeat(100 * 1024), whole, 500],
    ];
    for (const [text, asks, status = 200] of cases) {
      let isLeft = false;
      // It has more to say, and never says that it is done.
      const body = new ReadableStream({
        start: (out) => out.enqueue(new TextEncoder().encode(`${text}${text === last || text === over ? line({ message: { content: "and on" } }) : ""}`)),
        cancel: () => {
          isLeft = true;
        },
      });
      const parts = await asks(other(() => new Response(body, { status })).url).catch(String);
      expect(JSON.stringify(parts)).not.toContain("and on");
      for (let tries = 0; !isLeft && tries < 200; tries += 1) {
        await Bun.sleep(10);
      }
      expect([text.slice(0, 40), isLeft]).toEqual([text.slice(0, 40), true]);
    }
  });

  test("an answer comes as it is: one that was packed small, and is a thousand times as long, is not unpacked", async () => {
    const asked: (string | null)[] = [];
    const packed = Bun.gzipSync(line({ message: { content: "so" }, done: true }).repeat(1000));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: ({ headers }) => {
        asked.push(headers.get("accept-encoding"));
        return new Response(packed, { headers: { "content-encoding": "gzip" } });
      },
    });
    servers.push({ stop: () => server.stop(true) });
    const at = `http://127.0.0.1:${server.port}/`;
    const strange = new Error("the server sent something that is no answer of Ollama's");
    expect((await partsOf(model(at).doStream({ prompt: says("hi") })))[1]).toEqual({ type: "error", error: strange });
    expect((await failure(model(at).doGenerate({ prompt: says("hi") })))?.message).toBe(strange.message);
    expect(asked).toEqual(["identity", "identity"]);
  });

  test("a refusal has the server's words and its status, and says whether to ask again", async () => {
    const at = other(
      () => Response.json({ error: "the input length exceeds the context length" }, { status: 400 }),
      () => Response.json({ error: { message: "not today" } }, { status: 503, headers: { "retry-after-ms": "10" } }),
      () => new Response("<html>no</html>", { status: 502 }),
    );
    const ask = () => failure(model(at.url).doStream({ prompt: says("a secret of the person's") }));
    const tooLong = await ask();
    expect(APICallError.isInstance(tooLong)).toBe(true);
    expect(tooLong).toMatchObject({
      message: "the input length exceeds the context length",
      statusCode: 400,
      isRetryable: false,
      url: `${at.url}api/chat`,
      responseBody: '{"error":"the input length exceeds the context length"}',
    });
    expect(JSON.stringify(tooLong)).not.toContain("a secret");
    expect(await ask()).toMatchObject({ message: "not today", statusCode: 503, isRetryable: true, responseHeaders: { "retry-after-ms": "10" } });
    expect(await ask()).toMatchObject({ message: "Bad Gateway", statusCode: 502, isRetryable: true });
  });

  test("nobody there is no answer, which may be asked for again; a redirect is not followed", async () => {
    const gone = ollama();
    gone.stop();
    const nobody = await failure(model(gone.url).doStream({ prompt: says("hi") }));
    expect(APICallError.isInstance(nobody)).toBe(true);
    expect(nobody).toMatchObject({ statusCode: undefined, isRetryable: true });
    const target = ollama();
    const elsewhere = other(() => Response.redirect(`${target.url}api/chat`, 307));
    expect(String(await failure(model(elsewhere.url).doStream({ prompt: says("hi") })))).toContain("UnexpectedRedirect");
    expect(target.requests).toEqual([]);
  });

  test("a stop ends the wait, while a model is loaded and in the middle of an answer", async () => {
    const server = ollama();
    for (const text of ["load it", "stall now"]) {
      const stop = new AbortController();
      const asked = failure(partsOf(model(server.url).doStream({ prompt: says(text), abortSignal: stop.signal })));
      while (server.requests.at(-1)?.body.messages?.at(-1).content !== text) {
        await Bun.sleep(5);
      }
      await Bun.sleep(20);
      stop.abort();
      expect((await asked)?.name).toBe("AbortError");
      while (!server.requests.at(-1)?.aborted) {
        await Bun.sleep(5);
      }
    }
  });

  test("one answer that is no stream, for a turn that is one call", async () => {
    const models: Record<string, FakeModel> = { "qwen3:8b": { context: 40_960 } };
    const server = ollama({ models });
    const whole = await model(server.url).doGenerate({ prompt: says("think hard"), maxOutputTokens: 100, providerOptions: { ollama: { num_ctx: 8192 } } });
    expect(server.requests[0]?.body).toMatchObject({ stream: false, truncate: false, shift: false, options: { num_ctx: 8192, num_predict: 100 } });
    const input = whole.usage.inputTokens.total as number;
    expect(whole).toMatchObject({
      content: [{ type: "reasoning", text: "hm, so" }, { type: "text", text: "echo: think hard" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: usage(input, 7, { prompt_eval_count: input, eval_count: 7 }),
      warnings: [],
    });
    const calls = await model(server.url).doGenerate({ prompt: says("read it"), tools: [READ] });
    expect(calls.content.at(-1)).toEqual({ type: "tool-call", toolCallId: "call_0", toolName: "read_file", input: '{"path":"README.md"}' });
    server.state.models = { "qwen3:8b": { context: 40_960, remote: "https://ollama.com:443" } };
    expect((await failure(model(server.url).doGenerate({ prompt: says("hi") })))?.message).toStartWith("runs this model at another company");
    const strange = other(() => new Response("<html>"), () => Response.json({ error: "no" }));
    for (const _ of [1, 2]) {
      // With its status, as the SDK has it for an answer that it cannot read.
      expect(await failure(model(strange.url).doGenerate({ prompt: says("hi") }))).toMatchObject({
        message: "the server sent something that is no answer of Ollama's",
        statusCode: 200,
        isRetryable: false,
      });
    }
  });
});

describe("the name ollama", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "monad-ollama-"));
  });
  afterEach(async () => {
    await removeDir(home);
  });
  const write = (content: object) => writeFileSync(join(home, "providers.json"), JSON.stringify(content), { mode: 0o600 });
  const env = (more: Record<string, string> = {}) => ({ MONAD_HOME: home, ...more });
  const place = (more: Record<string, string> = {}) => providerPlace("ollama", env(more)) as ProviderPlace;
  const build = (id: string, more: Record<string, string> = {}, fetch?: typeof globalThis.fetch) =>
    buildNativeModel(parseBackendId(id) as NativeSpec, loadProvidersConfig(env(more)), env(more), { idBaseUrl: "loopback-or-configured", fetch });

  test("it needs no address: it leads to Ollama's own port on this computer, and a test can name another port", () => {
    const own: ProviderPlace = { id: "ollama", baseURL: "http://127.0.0.1:11434/", builtIn: true, here: true, paid: false, keyed: false };
    expect(place()).toEqual(own);
    write({ models: { "ollama/qwen3:8b": {}, "ollama/hf.co/someone/some-GGUF:Q4_K_M": {} } });
    expect(place()).toEqual(own);
    expect(nativeSetup(env())).toEqual({
      models: [
        { id: "native:ollama/qwen3:8b", model: "qwen3:8b" },
        { id: "native:ollama/hf.co/someone/some-GGUF:Q4_K_M", model: "hf.co/someone/some-GGUF:Q4_K_M" },
      ],
      providers: [own],
    });
    expect(place({ MONAD_OLLAMA_PORT: "4711" })).toEqual({ ...own, baseURL: "http://127.0.0.1:4711/" });
    // No other computer can be named that way.
    for (const port of ["", "1@models.example", "80/../x", " 9", "65536"]) {
      expect(place({ MONAD_OLLAMA_PORT: port })).toEqual(own);
    }
  });

  test("an address in the file wins, and is the same with the end that the other interface has", () => {
    const at = (baseURL: string, entry = {}) => {
      write({ providers: { ollama: { baseURL, ...entry } } });
      return place();
    };
    const pc = { id: "ollama", baseURL: "http://192.0.2.7:11434/", here: false, paid: false, keyed: false };
    expect(["", "v1", "v1/"].map((end) => at(`http://192.0.2.7:11434/${end}`))).toEqual([pc, pc, pc]);
    // As people write it: an address without a path does not need its slash. Nothing else is put right.
    expect(at("http://192.0.2.7:11434")).toEqual(pc);
    for (const wrong of ["http://192.0.2.7:11434?x", "HTTP://192.0.2.7:11434", "http://me:pw@192.0.2.7:11434", "192.0.2.7:11434", "http://192.0.2.7:80"]) {
      write({ providers: { ollama: { baseURL: wrong } } });
      expect(() => loadProvidersConfig(env())).toThrow("providers.ollama.baseURL (custom)");
    }
    expect(at("https://gateway.example/ollama/v1", { apiKey: "sk-0123456789abcdef" })).toEqual({
      id: "ollama", baseURL: "https://gateway.example/ollama/", here: false, paid: true, keyed: true,
    });
    expect(at("http://127.0.0.1:11434/v1", { apiKey: "ollama" })).toMatchObject({ builtIn: true, paid: false, keyed: false });
  });

  test("its own address has one mark, which stays when monadd has another token; any other address has a keyed one", () => {
    const marks = () => ["one", "two"].map((secret) => addressMark(place(), secret));
    const [own, again] = marks();
    expect(own).toMatch(/^[0-9a-f]{16}$/);
    expect(again).toBe(own as string);
    write({ providers: { ollama: { baseURL: "http://127.0.0.1:11434/v1" } } });
    expect(marks()).toEqual([own as string, own as string]);
    write({ providers: { ollama: { baseURL: "http://192.0.2.7:11434/v1" } } });
    const [pc, other] = marks();
    expect(new Set([own, pc, other]).size).toBe(3);
    // The same address under another name is one of the owner's servers.
    write({ providers: { mine: { baseURL: "http://127.0.0.1:11434/v1" } } });
    expect(addressMark(providerPlace("mine", env()) as ProviderPlace, "one")).not.toBe(own as string);
  });

  test("a request goes to Ollama's own interface, with nine tenths of the size for the loop and a quarter for the answer", async () => {
    const server = ollama();
    const sizes = (model: string) => build(`native:ollama/${model}`, { MONAD_OLLAMA_PORT: server.port }).settings;
    expect(sizes("qwen3:8b")).toEqual({ contextWindow: 29_491, maxOutputTokens: 8192, providerOptions: { ollama: { num_ctx: 32_768 } } });
    write({
      models: {
        "ollama/qwen3:8b": { contextWindow: 20_480, providerOptions: { temperature: 0.6, think: false } },
        "ollama/long": { contextWindow: 20_480, maxOutputTokens: 9000 },
        "ollama/longer": { contextWindow: 20_480, maxOutputTokens: 20_000 },
      },
    });
    const { model, settings, oneCallEach } = build("native:ollama/qwen3:8b", { MONAD_OLLAMA_PORT: server.port, OLLAMA_API_KEY: "sk-0123456789abcdef" });
    expect(settings).toEqual({ contextWindow: 18_432, maxOutputTokens: 5120, providerOptions: { ollama: { num_ctx: 20_480, temperature: 0.6, think: false } } });
    expect(oneCallEach).toBe(true);
    // The person's own number for the answer counts, up to half of the size: no question would fit beside more.
    expect([sizes("long").maxOutputTokens, sizes("longer").maxOutputTokens]).toEqual([9000, 10_240]);
    await partsOf((model as Model).doStream({ prompt: says("hi"), maxOutputTokens: settings.maxOutputTokens, providerOptions: settings.providerOptions as Asked["providerOptions"] }));
    expect(server.paths()).toEqual(["POST /api/chat"]);
    expect(server.requests[0]).toMatchObject({
      authorization: null, // A key for Ollama's paid service in the environment is not for the one here.
      body: { model: "qwen3:8b", truncate: false, shift: false, think: false, options: { num_ctx: 20_480, num_predict: 5120, temperature: 0.6 } },
    });
  });

  test("a key of its entry goes along, and is one that nobody sees; a word is none", async () => {
    const KEY = "sk-0123456789abcdef";
    const server = ollama({ key: KEY });
    write({ providers: { ollama: { baseURL: `${server.url}v1`, apiKey: KEY } } });
    await partsOf((build("native:ollama/qwen3:8b").model as Model).doStream({ prompt: says("hi") }));
    expect(server.requests.map(({ path, authorization }) => [path, authorization])).toEqual([["/api/chat", `Bearer ${KEY}`]]);
    expect(secretKeys(loadProvidersConfig(env()), env())).toEqual([KEY]);
    write({ providers: { ollama: { apiKey: "ollama" } } });
    expect(secretKeys(loadProvidersConfig(env()), env())).toEqual([]);
    write({ providers: { ollama: { baseURL: "http://192.0.2.7:11434/", apiKey: KEY } } });
    expect(() => build("native:ollama/qwen3:8b")).toThrow("refusing to send the native:ollama API key over plain http");
  });

  test("the size and the length of an answer are settings of monad's own: under Ollama's names they are refused, for Ollama alone", () => {
    const refusal = (provider: string, name: string) => {
      write({ models: { [`${provider}/m`]: { providerOptions: { top_k: 20, [name]: 4096 } } } });
      try {
        loadProvidersConfig(env());
        return undefined;
      } catch (error) {
        return (error as Error).message.replace(/^.* does not understand: /, "");
      }
    };
    expect(refusal("ollama", "num_ctx")).toBe("models.<name>.providerOptions.num_ctx (use the model's contextWindow)");
    expect(refusal("ollama", "numCtx")).toBe("models.<name>.providerOptions.numCtx (use the model's contextWindow)");
    expect(refusal("ollama", "num_predict")).toBe("models.<name>.providerOptions.num_predict (use the model's maxOutputTokens)");
    // Another server can have a use for them, and an old file goes on.
    expect([refusal("openai-compatible", "num_ctx"), refusal("pc", "num_predict")]).toEqual([undefined, undefined]);
  });

  test("a server of another name is asked as any other until a look says that it is an Ollama", async () => {
    write({ providers: { pc: { baseURL: "http://127.0.0.1:9/v1" } } });
    const asked: string[] = [];
    const fetch = (async (url: string) => {
      asked.push(url);
      return new Response("no", { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    for (const id of ["native:pc/qwen3:8b", "native:openai-compatible/qwen3:8b@http://127.0.0.1:9/v1"]) {
      await failure((build(id, {}, fetch).model as Model).doStream({ prompt: says("hi") }));
    }
    expect(asked).toEqual(Array(2).fill("http://127.0.0.1:9/v1/chat/completions"));
  });
});
