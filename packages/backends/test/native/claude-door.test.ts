import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FilePart } from "ai";
import { createClaudeDoor, type DoorOptions } from "../../src/native/claude-door.ts";
import { askedByClaude } from "../../src/native/claude-messages.ts";
import { claudeRequest, eventsOf, wholeOf } from "../fixtures/claude-request.ts";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import { forgetServers } from "../fixtures/forget-servers.ts";
import { temporaryFolders } from "../fixtures/temporary-folders.ts";
import { cleanUpServers, FILE, llama, LLAMA, LM, lmStudio, started, until, VLLM, vllm } from "./model-servers.ts";

/**
 * The door through which Claude Code reaches a local server (decision record 0025): its requests go to the client that monad's own
 * loop has for that server. What the pinned Claude Code itself does with the answers is in test/claude-local.test.ts.
 */

setDefaultTimeout(60_000);

const folder = temporaryFolders();
afterEach(async () => {
  await cleanUpServers();
  forgetServers();
});

type Json = Record<string, any>;
const QWEN = "native:ollama/qwen3:8b";
const ollama = (options: Parameters<typeof startFakeOllama>[0] = {}) => started(startFakeOllama(options));
/** A door of a monadd that has these ports and this providers.json, and nothing else. */
function doorTo(ports: Json, { config, ...options }: DoorOptions & { config?: object } = {}) {
  const home = folder("monad-claude-door-");
  if (config) {
    writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
  }
  const door = createClaudeDoor({ env: { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1", ...ports }, ...options });
  return async (body: unknown, backend = QWEN, signal = new AbortController().signal) => door(backend, body, signal);
}
const answered = async (response: Response) => wholeOf(await eventsOf(response));
const refusal = async (response: Response) => [response.status, ((await response.json()) as Json).error];
const wrong = (message: string) => [400, { type: "invalid_request_error", message }];
const result = (id: string, content: unknown, more: Json = {}) => ({ type: "tool_result", tool_use_id: id, content, ...more });
const call = (id: string, input: Json = {}) => ({ type: "tool_use", id, name: "Bash", input });

describe("what the server gets", () => {
  test("the chat in its own form, with a size that is enough and nothing that a local server has no use for", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 131_072 } } });
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    expect(await answered(await ask(claudeRequest("hello")))).toEqual({
      blocks: [{ text: "echo: hello" }],
      stop: "end_turn",
      usage: { input_tokens: expect.any(Number), cache_read_input_tokens: 0, output_tokens: 7 },
    });
    // Who answers is asked before each request.
    expect(server.paths()).toEqual(["GET /api/version", "POST /api/show", "POST /api/chat"]);
    const body = server.chats()[0]?.body as Json;
    expect(body.messages).toEqual([
      { role: "system", content: "You are a Claude agent.\n\nBe brief." },
      { role: "user", content: "hello" },
    ]);
    expect(body.tools.map((tool: Json) => tool.function.name)).toEqual(["Bash", "Read"]);
    expect(body).toMatchObject({ model: "qwen3:8b", truncate: false, shift: false, options: { num_ctx: 65_536, num_predict: 10_000 } });
    expect(Object.keys(body).sort()).toEqual(["messages", "model", "options", "shift", "stream", "tools", "truncate"]);
  });

  test("a smaller model gets the size that it holds, and the person's own number counts", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 50_000 }, big: { context: 131_072 } } });
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port }, { config: { models: { "ollama/big": { contextWindow: 100_000 } } } });
    await answered(await ask(claudeRequest("hi")));
    await answered(await ask(claudeRequest("hi"), "native:ollama/big"));
    // One that holds less now than when Claude Code was told its longest answer: more than half of it is left for the chat.
    server.state.models["qwen3:8b"] = { context: 16_000 };
    forgetServers();
    await answered(await ask(claudeRequest("hi")));
    expect(server.chats().map(({ body: { options } }) => [options.num_ctx, options.num_predict])).toEqual([[50_000, 10_000], [100_000, 10_000], [16_000, 7200]]);
  });

  test("calls with their results behind them, one at a time, and what Claude Code says beside them", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    const chat = [
      { role: "user", content: "go" },
      { role: "system", content: "# Environment\nA folder." },
      { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "" }, { type: "text", text: "I look." }, call("toolu_1", { command: "ls" }), call("toolu_2", { command: "pwd" })] },
      { role: "user", content: [result("toolu_2", "/repo"), result("toolu_1", [{ type: "text", text: "a" }, { type: "text", text: "b" }]), { type: "text", text: "<system-reminder>\nMind the time.\n</system-reminder>" }] },
      { role: "assistant", content: [call("toolu_3", { command: "false" })] },
      { role: "user", content: [result("toolu_3", "Exit code 1", { is_error: true }), { type: "text", text: "never mind" }] },
      { role: "user", content: [{ type: "text", text: "and now?" }] },
    ];
    await answered(await ask(claudeRequest(chat)));
    const body = server.chats()[0]?.body as Json;
    const seen = body.messages.slice(1).map(({ role, content, tool_calls = [] }: Json) => [role, content, ...tool_calls.map((each: Json) => each.function.arguments.command)]);
    expect(seen).toEqual([
      ["user", "go\n\n<system-reminder>\n# Environment\nA folder.\n</system-reminder>"],
      ["assistant", "I look.", "ls"],
      ["tool", "a\nb"],
      ["assistant", "", "pwd"],
      ["tool", "/repo\n\n<system-reminder>\nMind the time.\n</system-reminder>"],
      ["assistant", "", "false"],
      ["tool", "Exit code 1"],
      ["assistant", "(The turn ended here.)"],
      ["user", "never mind\n\nand now?"],
    ]);
    const ids = body.messages.flatMap(({ tool_calls = [], tool_call_id }: Json) => [...tool_calls.map(({ id }: Json) => id), ...(tool_call_id ? [tool_call_id] : [])]);
    expect(ids.every((id: string) => /^[a-z\d]{9}$/.test(id))).toBe(true);
    expect(ids.filter((_: string, at: number) => at % 2 === 0)).toEqual(ids.filter((_: string, at: number) => at % 2 === 1));
  });

  test("a line in the place of every picture and document, also in the result of a call", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    const source = { type: "base64", media_type: "image/png", data: "iVBORw0KGgo" };
    const chat = [
      { role: "user", content: [{ type: "image", source }, { type: "text", text: "what is it?" }] },
      { role: "assistant", content: [call("toolu_1")] },
      { role: "user", content: [result("toolu_1", [{ type: "image", source }, { type: "document", source }])] },
    ];
    await answered(await ask(claudeRequest(chat)));
    const text = JSON.stringify(server.chats()[0]?.body.messages);
    expect(text).not.toContain("iVBORw0KGgo");
    expect(server.chats()[0]?.body.messages.map(({ content }: Json) => content).slice(1)).toEqual([
      "[A picture. This model cannot see pictures.]\n\nwhat is it?",
      "",
      "[A picture. This model cannot see pictures.]\n[A document. This model cannot open documents.]",
    ]);
  });

  test("nothing of where a picture lies, which no local model may open, and all else that looks like it", async () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const words = (text: string) => ({ type: "text", text });
    const lies = (nth: number, more = "") => words(`[Image: source: /tmp/claude-501/a-chat/images/${nth}.jpg${more}]`);
    const [mine, own] = ["[Image: source: a.png] or [b]", "[Image: source: /mine/a.png]"];
    // Claude Code puts what comes behind a stopped message into one with it, and these words in the place of a picture for which it has no room.
    const gone = "[media removed: request limit. Ask the user to attach it again.]";
    const asked = [
      { role: "user", content: [image, words(mine), lies(1), image, words(own), lies(2, ", original 3000x40, displayed at 2000x27.")] },
      { role: "assistant", content: "A cat." },
      { role: "user", content: [words(gone), words("And what is this?"), lies(3)] },
      { role: "assistant", content: [call("toolu_1")] },
      { role: "user", content: [result("toolu_1", [image])] },
      { role: "user", content: [words("[Image: original 3000x40, displayed at 2000x27. Multiply coordinates by 1.50 to map to original image.]")] },
    ];
    const { chat, pictures } = askedByClaude(claudeRequest(asked), true);
    const got = (...without: number[]) =>
      chat(new Map(without.map((at) => [pictures[at] as FilePart, "[-]"]))).messages.map(({ content }) => (typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : part.type)).join("|")));
    expect(got(0, 1, 2)).toEqual([`[-]\n\n${mine}\n\n[-]\n\n${own}`, "A cat.", `${gone}\n\nAnd what is this?`, "tool-call", "tool-result"]);
    // The scale of one that Claude Code made smaller is for a model that gets it.
    expect(got()[0]).toBe(`file|${mine}|file|${own}\n\n[Image 2: original 3000x40, displayed at 2000x27.]`);
    expect(got().at(-1)).toContain("displayed at 2000x27");
  });

  const SUMMARY = "CRITICAL: Respond with TEXT ONLY.\n\nYour task is to create a detailed summary of the conversation so far.";
  test("no more than half of an answer for thoughts where a server can be told so, and none for a summary", async () => {
    const [local, gguf, other] = [ollama(), llama({ [FILE]: { size: 65_536, tools: true } }), vllm({ models: { "ibm-granite/granite-4.0-350m": 65_536 } })];
    const ask = doorTo({ MONAD_OLLAMA_PORT: local.port, MONAD_LLAMA_CPP_PORT: gguf.port, MONAD_VLLM_PORT: other.port });
    for (const backend of [QWEN, LLAMA, VLLM]) {
      for (const words of ["hello", SUMMARY]) {
        expect((await answered(await ask(claudeRequest(words), backend))).error).toBeUndefined();
      }
    }
    const told = (server: { chats: () => { body: Json }[] }) => server.chats().map(({ body }) => [body.think, body.thinking_budget_tokens, body.chat_template_kwargs]);
    const none = { enable_thinking: false };
    expect([told(local), told(gguf), told(other)]).toEqual([
      [[undefined, undefined, undefined], [false, undefined, undefined]],
      [[undefined, 5000, undefined], [undefined, 5000, none]],
      [[undefined, undefined, undefined], [undefined, undefined, none]],
    ]);
  });

  test("the person's own options stand above the half", async () => {
    const server = llama({ [FILE]: { size: 65_536, tools: true } });
    const ask = doorTo({ MONAD_LLAMA_CPP_PORT: server.port }, { config: { models: { "llama-cpp/Qwen3-0.6B-Q4_K_M.gguf": { providerOptions: { thinking_budget_tokens: 100 } } } } });
    await answered(await ask(claudeRequest("hello"), LLAMA));
    expect(server.chats()[0]?.body).toMatchObject({ model: FILE, max_tokens: 10_000, thinking_budget_tokens: 100 });
  });

  test("LM Studio loads a model with the size for it, and no more than the model holds", async () => {
    for (const [max, size] of [[131_072, 65_536], [50_000, 50_000]] as const) {
      const server = lmStudio({ "qwen3-0.6b": { max, tools: true } });
      const ask = doorTo({ MONAD_LM_STUDIO_PORT: server.port });
      expect((await answered(await ask(claudeRequest("hello"), LM))).blocks).toEqual([{ text: "echo: hello" }]);
      expect(server.requests.find(({ path }) => path === "/api/v1/chat")?.body.context_length).toBe(size);
    }
  });
});

describe("what Claude Code gets", () => {
  test("thoughts, words and calls as blocks, each call under an id of its own", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    expect((await answered(await ask(claudeRequest("think it")))).blocks).toEqual([{ thinking: "hm, so" }, { text: "echo: think it" }]);
    const first = await eventsOf(await ask(claudeRequest("both files")));
    const second = await eventsOf(await ask(claudeRequest("both files")));
    const read = { name: "read_file", input: { path: "README.md" } };
    expect(wholeOf(first)).toMatchObject({ blocks: [{ text: "I look. " }, read, read], stop: "tool_use" });
    const ids = [...first, ...second].flatMap(({ content_block }) => (content_block?.type === "tool_use" ? [content_block.id] : []));
    expect(new Set(ids).size).toBe(4);
    expect(first[0]).toMatchObject({ type: "message_start", message: { role: "assistant", model: "qwen3:8b" } });
    expect(first.at(-1)).toEqual({ type: "message_stop" });
  });

  test("an answer that reached its longest says so", async () => {
    const server = ollama();
    expect(await answered(await doorTo({ MONAD_OLLAMA_PORT: server.port })(claudeRequest("length")))).toMatchObject({ blocks: [{ text: "one" }], stop: "max_tokens" });
  });

  test("what the server counted, and what of it was in its memory", async () => {
    const server = llama({ [FILE]: { size: 65_536, tools: true } });
    const { usage } = await answered(await doorTo({ MONAD_LLAMA_CPP_PORT: server.port })(claudeRequest("hello"), LLAMA));
    expect(usage).toEqual({ input_tokens: expect.any(Number), cache_read_input_tokens: 0, output_tokens: 7 });
    expect(usage?.input_tokens).toBeGreaterThan(50);
  });

  test("the header and signs of life at once, while the server says nothing", async () => {
    const server = ollama();
    const stop = new AbortController();
    const response = await doorTo({ MONAD_OLLAMA_PORT: server.port }, { pingMs: 20 })(claudeRequest("load it"), QWEN, stop.signal);
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/event-stream"]);
    const reader = response.body?.getReader();
    let text = "";
    while (text.split("event: ping").length < 6) {
      const { value } = (await reader?.read()) as { value: Uint8Array };
      text += new TextDecoder().decode(value);
    }
    expect(server.chats()).toHaveLength(1);
    stop.abort();
    await until(() => server.chats()[0]?.aborted === true);
    // The first does not wait for its turn: the header alone can stay in a pipe.
    const { value } = (await (await doorTo({ MONAD_OLLAMA_PORT: server.port }, { pingMs: 60_000 })(claudeRequest("stall"))).body?.getReader().read()) as { value: Uint8Array };
    expect(new TextDecoder().decode(value)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
  });

  test("a server that falls silent is given up", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port }, { silenceMs: 300 });
    const error = "the model server sent nothing for 0.3 s";
    expect(await answered(await ask(claudeRequest("stall")))).toMatchObject({ blocks: [{ text: "one" }], error });
    // One that says nothing from the beginning too, as while it loads a model.
    expect(await answered(await ask(claudeRequest("load it")))).toMatchObject({ blocks: [], error });
    await until(() => server.chats().every(({ aborted }) => aborted));
  });

  const LONG = "x".repeat(65_536);
  const TINY = [{ content: "x".repeat(4 * 1024 * 1024 - 65_536) }, ...Array(20_000).fill({ content: "y" })];
  test.each([
    ["words", Array(80).fill({ content: LONG })],
    ["thoughts", Array(80).fill({ thinking: LONG })],
    ["calls", Array(80).fill({ tool_calls: [{ function: { name: "Bash", arguments: { command: LONG } } }] })],
    ["words, one letter at a time", TINY],
  ])("a model that does not come to an end is stopped after 4 MiB of %s", async (_name, pieces: Json[]) => {
    const server = ollama();
    server.state.chat = () => {
      const line = (message: Json, done: boolean) => `${JSON.stringify({ model: "qwen3:8b", created_at: "2026-12-23T10:00:00Z", message: { role: "assistant", content: "", ...message }, done })}\n`;
      const start = async (out: ReadableStreamDefaultController<string>) => {
        out.enqueue(pieces.map((message) => line(message, false)).join(""));
        await Bun.sleep(3000); // It would go on. Whoever waits for its end gets one.
        out.enqueue(line({}, true));
        out.close();
      };
      return new Response(new ReadableStream({ start }));
    };
    const response = await doorTo({ MONAD_OLLAMA_PORT: server.port })(claudeRequest("go"));
    const events = await eventsOf(response);
    expect(wholeOf(events).error).toBe("The model wrote more than 4 MiB in one answer and came to no end, so monad stopped it. Ask for a smaller step, or start a new chat with another model.");
    // None of its calls runs: they go out with the end of an answer.
    expect(events.filter(({ content_block }) => content_block?.type === "tool_use")).toEqual([]);
    expect(events.reduce((size, { delta }) => size + (delta?.text ?? delta?.thinking ?? "").length, 0)).toBeLessThanOrEqual(4 * 1024 * 1024);
    await until(() => server.chats()[0]?.aborted === true);
  });

  test("whoever stops reading ends the request", async () => {
    const server = ollama();
    const response = await doorTo({ MONAD_OLLAMA_PORT: server.port })(claudeRequest("stall"));
    const reader = response.body?.getReader();
    await until(() => server.chats().length === 1);
    await reader?.cancel();
    await until(() => server.chats()[0]?.aborted === true);
  });
});

describe("what goes wrong", () => {
  const failure = async (response: Response) => [response.status, (await answered(response)).error];
  const TOO_LONG = "prompt is too long";

  test("a server that is off, one without the model and one that is another program", async () => {
    const server = ollama({ models: { other: { context: 65_536 } } });
    const stranger = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello") });
    started({ stop: () => stranger.stop(true) });
    expect(await failure(await doorTo({})(claudeRequest("hi")))).toEqual([200, "ollama does not answer. It may be off or asleep. Try again later or start a new chat with another model."]);
    expect(await failure(await doorTo({ MONAD_OLLAMA_PORT: server.port })(claudeRequest("hi")))).toEqual([
      200,
      "ollama does not have this model. Fetch it there with: ollama pull qwen3:8b. Or start a new chat with another model.",
    ]);
    expect(await failure(await doorTo({ MONAD_OLLAMA_PORT: String(stranger.port) })(claudeRequest("hi")))).toEqual([
      200,
      "ollama does not answer like Ollama does. Another program may be in its place. Check it on the computer that it runs on, or start a new chat with another model.",
    ]);
  });

  test("a model that runs at another company, or has no tools, gets no chat", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 65_536, remote: "https://ollama.com" }, talker: { context: 65_536, capabilities: ["completion"] } } });
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    expect(await failure(await ask(claudeRequest("hi")))).toEqual([200, "ollama runs this model at another company, and nobody agreed that it gets this chat. Start a new chat with another model."]);
    expect((await failure(await ask(claudeRequest("hi"), "native:ollama/talker")))[1]).toContain("cannot read files or run commands");
    expect(server.chats()).toEqual([]);
  });

  test("a chat that is too long is said in the words by which Claude Code shortens it, and nothing of it is left out", async () => {
    const [local, gguf, lm] = [ollama({ charsPerToken: 0.01 }), llama({ [FILE]: { size: 100, tools: true } }), lmStudio({ "qwen3-0.6b": { max: 65_536, tools: true, loaded: { "qwen3-0.6b": 100 } } })];
    const ask = doorTo({ MONAD_OLLAMA_PORT: local.port, MONAD_LLAMA_CPP_PORT: gguf.port, MONAD_LM_STUDIO_PORT: lm.port });
    for (const backend of [QWEN, LLAMA, LM]) {
      expect(await failure(await ask(claudeRequest("x ".repeat(2000)), backend))).toEqual([200, TOO_LONG]);
    }
    expect([local.state.cut, lm.state.cut]).toEqual([0, 0]);
  });

  test("an answer that breaks off", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    expect(await answered(await ask(claudeRequest("drop")))).toEqual({ blocks: [{ text: "one" }], error: "the model's answer was cut off before it was complete" });
    expect((await answered(await ask(claudeRequest("crash")))).error).toBe("ollama could not run this model. It may need more memory than there is. Try again later or start a new chat with another model.");
  });

  test("a sign-in or a key of Anthropic's in the text goes nowhere, and is not repeated", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    const sentence = "A sign-in of Claude Code or a key of Anthropic's is in the text of this chat, so monad did not send it to ollama. Start a new chat.";
    for (const secret of ["sk-ant-oat01-made-up", "sk-ant-ort01-made-up", "sk-ant-api03-made-up"]) {
      const chat = [{ role: "user", content: "go" }, { role: "assistant", content: [call("toolu_1")] }, { role: "user", content: [result("toolu_1", `{"accessToken":"${secret}"}`)] }];
      expect(await refusal(await ask(claudeRequest(chat)))).toEqual(wrong(sentence));
      expect(await refusal(await ask(claudeRequest([{ role: "user", content: `the key is ${secret}` }])))).toEqual(wrong(sentence));
    }
    expect(server.requests).toEqual([]);
    // The name of such a key alone is in many a program.
    expect((await answered(await ask(claudeRequest("if (/^sk-ant-oat|^eyJ/.test(key))")))).error).toBeUndefined();
  });

  test("a request that is none of the chat itself, and one that monad does not know", async () => {
    const server = ollama();
    const ask = doorTo({ MONAD_OLLAMA_PORT: server.port });
    expect(await refusal(await ask(claudeRequest("a title, please", { tools: undefined })))).toEqual(wrong("monad gives a local model only the requests of the chat itself."));
    for (const body of [claudeRequest("hi", { stream: false }), claudeRequest([]), "hi", null]) {
      expect(await refusal(await ask(body))).toEqual(wrong("monad does not know this kind of request, so no model got it."));
    }
    expect(await refusal(await ask(claudeRequest("hi"), "claude-acp"))).toEqual(wrong("This chat does not run on a local model."));
    expect(server.requests).toEqual([]);
  });

  test("a providers.json that cannot be read, or an entry that is gone from it", async () => {
    const sentence = (provider: string) => wrong(`monad cannot reach ${provider} as it is set up now. On the computer run: monad harness`);
    expect(await refusal(await doorTo({}, { config: { modles: {} } })(claudeRequest("hi")))).toEqual(sentence("ollama"));
    expect(await refusal(await doorTo({})(claudeRequest("hi"), "native:mine/qwen"))).toEqual(sentence("mine"));
  });
});
