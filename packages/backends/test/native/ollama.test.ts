import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { APICallError } from "ai";
import { ollamaModel } from "../../src/native/ollama.ts";
import { nativeProviderFetch } from "../../src/native/provider.ts";
import { type FakeModel, startFakeOllama } from "../fixtures/fake-ollama.ts";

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
      line({ error: "model runner has unexpectedly stopped" }),
      [
        { type: "error", error: { message: "model runner has unexpectedly stopped" } },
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
    let sent = 0;
    const endless = new ReadableStream({
      async pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
        sent += 1;
        await Bun.sleep(0);
      },
    });
    const parts = await partsOf(model(other(() => new Response(endless)).url).doStream({ prompt: says("hi") })).catch(String);
    expect(JSON.stringify(parts)).not.toContain("xxx");
    expect(parts).toBe("Error: the server sent something that is no answer of Ollama's");
    expect(sent).toBeLessThan(20);
  });

  const failure = async (asked: PromiseLike<unknown>) => await Promise.resolve(asked).then(() => undefined, (error: unknown) => error as APICallError);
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
    const strange = other(() => new Response("<html>"), () => Response.json({ error: "no" }));
    for (const _ of [1, 2]) {
      expect(String(await failure(model(strange.url).doGenerate({ prompt: says("hi") })))).toBe("Error: the server sent something that is no answer of Ollama's");
    }
  });
});
