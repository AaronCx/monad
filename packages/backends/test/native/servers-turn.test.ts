import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeGguf, type FakeLmModel, startFakeLlama, startFakeLmStudio, startFakeVllm } from "../fixtures/fake-servers.ts";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import { wordsAlone } from "../../src/native/history.ts";
import { cleanUpDaemons, errors, results, session, updateOf } from "./scripted.ts";

/**
 * A turn on LM Studio, llama.cpp and vLLM (decision record 0017, "Other model servers"): the look before it, the size that each
 * says, what becomes of a chat that is too long, and models that only talk.
 */

setDefaultTimeout(60_000);

const servers: { stop: () => unknown }[] = [];
afterEach(async () => {
  await cleanUpDaemons();
  for (const server of servers.splice(0)) {
    server.stop();
  }
});
function started<S extends { stop: () => unknown }>(server: S): S {
  servers.push(server);
  return server;
}
const lmStudio = (models?: Record<string, FakeLmModel>, more: object = {}) => started(startFakeLmStudio({ ...(models && { models }), ...more }));
const FILE = "/Users/somebody/models/Qwen3-0.6B-Q4_K_M.gguf";
const llama = (models?: Record<string, FakeGguf>, router = false) => started(startFakeLlama({ ...(models && { models }), router }));
const vllm = (options: Parameters<typeof startFakeVllm>[0] = {}) => started(startFakeVllm(options));

const LM = "native:lm-studio/qwen3-0.6b";
const LLAMA = "native:llama-cpp/Qwen3-0.6B-Q4_K_M.gguf";
const VLLM = "native:vllm/ibm-granite/granite-4.0-350m";
const VARIABLES = { "lm-studio": "MONAD_LM_STUDIO_PORT", "llama-cpp": "MONAD_LLAMA_CPP_PORT", "llama-cpp-2": "MONAD_LLAMA_CPP_2_PORT", vllm: "MONAD_VLLM_PORT", ollama: "MONAD_OLLAMA_PORT" };
/** Nothing in the file, and the port of each that is there: every other one would be the one of whoever runs this. */
const on = (backend: string, ports: Partial<Record<keyof typeof VARIABLES, string>>, setup: Parameters<typeof session>[1] = {}) =>
  session([], {
    backend,
    env: { MONAD_OLLAMA_PORT: "1", ...Object.fromEntries(Object.entries(ports).map(([name, port]) => [VARIABLES[name as keyof typeof VARIABLES], port])) },
    options: { model: undefined },
    ...setup,
  });
type Run = Awaited<ReturnType<typeof on>>;
const failed = async (turn: Promise<unknown>) => await turn.then(() => undefined, (error: Error) => error.message);
const said = (run: Run) =>
  run.log().flatMap((event) => {
    const update = event.kind === "update" ? updateOf(event) : undefined;
    return update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
  }).join("");
async function until(is: () => boolean) {
  for (const start = Date.now(); !is(); await Bun.sleep(5)) {
    if (Date.now() - start > 20_000) {
      throw new Error("it did not come");
    }
  }
}
const RESULT = "result: 1\t# hello";
const readme = (run: Run, text = "# hello\nmore\n") => writeFileSync(join(run.cwd, "README.md"), text);

describe("a turn with a tool", () => {
  test("on LM Studio: the model is loaded with enough room first, by a chat of one word, and then left as it is", async () => {
    const server = lmStudio();
    const run = await on(LM, { "lm-studio": server.port });
    readme(run);
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    expect(said(run)).toBe(RESULT);
    expect(server.paths()).toEqual([
      "GET /lmstudio-greeting",
      "GET /api/v1/models",
      "POST /api/v1/chat",
      "GET /lmstudio-greeting",
      "GET /api/v1/models",
      "POST /v1/chat/completions",
      "POST /v1/chat/completions",
    ]);
    expect(server.requests[2]?.body).toEqual({ model: "qwen3-0.6b", input: "Hi", context_length: 32_768, max_output_tokens: 1, store: false });
    // Nine tenths of the size less the answer is the most of a chat, and a quarter is the longest answer.
    expect(server.chats()[0]?.body).toMatchObject({ model: "qwen3-0.6b", max_tokens: 8192, stream: true });
    expect(server.requests.every(({ authorization }) => authorization === null)).toBe(true);
    await run.prompt("hello");
    expect(server.paths().slice(7)).toEqual(["GET /lmstudio-greeting", "GET /api/v1/models", "POST /v1/chat/completions"]);
  });

  test("on llama.cpp: the request has the path of the file, and nobody else sees it", async () => {
    const server = llama();
    const run = await on(LLAMA, { "llama-cpp": server.port });
    readme(run);
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    expect(said(run)).toBe(RESULT);
    expect(server.paths()).toEqual(["GET /props", "GET /v1/models", "POST /v1/chat/completions", "POST /v1/chat/completions"]);
    // n_keep: one that shifts its text would else drop the beginning of the chat in the middle of an answer.
    expect(server.chats()[0]?.body).toMatchObject({ model: FILE, max_tokens: 2048, n_keep: -1 });
    expect(JSON.stringify(run.log())).not.toContain("somebody");
  });

  test("on llama.cpp as a router: the model is loaded before the chat, with the size that it then has", async () => {
    const server = llama({ one: { size: 8192, tools: true }, "Qwen3-0.6B-Q4_K_M": { size: 40_960, tools: true, status: "unloaded" } }, true);
    const run = await on("native:llama-cpp-2/Qwen3-0.6B-Q4_K_M", { "llama-cpp-2": server.port });
    readme(run);
    await run.prompt("read it");
    expect(said(run)).toBe(RESULT);
    expect(server.paths().slice(0, 5)).toEqual([
      "GET /props",
      "GET /v1/models",
      "GET /props?model=one&autoload=false",
      "GET /props?model=Qwen3-0.6B-Q4_K_M",
      "POST /v1/chat/completions",
    ]);
    expect(server.chats()[0]?.body).toMatchObject({ model: "Qwen3-0.6B-Q4_K_M", max_tokens: 8192 });
  });

  test("on vLLM", async () => {
    const server = vllm({ models: { "/models/granite": 8192 } });
    const run = await on("native:vllm/granite", { vllm: server.port });
    readme(run);
    await run.prompt("read it");
    expect(said(run)).toBe(RESULT);
    expect(server.paths()).toEqual(["GET /v1/models", "GET /version", "POST /v1/chat/completions", "POST /v1/chat/completions"]);
    expect(server.chats()[0]?.body).toMatchObject({ model: "/models/granite", max_tokens: 2048 });
  });

  test("on a server of the owner's with a name of its own: what it is is found out once, and its size holds there too", async () => {
    for (const [server, model, id] of [
      [lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } }), "qwen3-0.6b", "qwen3-0.6b"],
      [llama({ [FILE]: { size: 4096, tools: true } }), "Qwen3-0.6B-Q4_K_M.gguf", FILE],
      [vllm({ models: { "/models/granite": 4096 } }), "granite", "/models/granite"],
    ] as const) {
      const run = await on(`native:pc/${model}`, {}, { config: { providers: { pc: { baseURL: server.url } } } });
      readme(run);
      await run.prompt("read it");
      expect(said(run)).toBe(RESULT);
      expect(server.paths()[0]).toBe("GET /api/version");
      expect(server.chats()[0]?.body).toMatchObject({ model: id, max_tokens: 1024 });
      const before = server.paths().length;
      await run.prompt("hello");
      expect(server.paths().slice(before)).not.toContain("GET /api/version");
    }
  });
});

describe("a chat that is too long", () => {
  const long = (chars: number) => "word word word word\n".repeat(chars / 20);

  test("is made shorter for the size that the server says, and never cut by it", async () => {
    for (const [backend, name, server] of [
      [LM, "lm-studio", lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true, loaded: { "qwen3-0.6b": 8192 } } })],
      [LLAMA, "llama-cpp", llama()],
      [VLLM, "vllm", vllm({ models: { "ibm-granite/granite-4.0-350m": 8192 } })],
    ] as const) {
      const run = await on(backend, { [name]: server.port });
      readme(run, long(12_000));
      for (const each of ["read one", "read two", "read three", "read four"]) {
        expect(await run.prompt(each)).toMatchObject({ stopReason: "end_turn" });
      }
      const sent = server.chats().map(({ body }) => JSON.stringify([body.messages, body.tools]).length / 4);
      expect(Math.max(...sent)).toBeLessThan(8192 * 0.9 - 2048);
      expect(JSON.stringify(server.chats().at(-1)?.body.messages)).toContain("output elided to save context");
      expect(JSON.stringify(server.chats().at(-1)?.body.messages)).toContain("read one");
      expect(errors(run.log())).toEqual([]);
    }
  });

  test("ends with its sentence where nothing can be left out", async () => {
    const server = llama();
    const run = await on(LLAMA, { "llama-cpp": server.port });
    expect(await run.prompt(long(60_000))).toMatchObject({ stopReason: "max_tokens" });
    expect(errors(run.log())).toEqual([expect.stringMatching(/^the conversation no longer fits in the model's context window \(\d+ tokens\)$/)]);
    expect(server.chats()).toEqual([]);
  });

  test("and where the server counts more than monad did, its refusal has the same sentence with each", async () => {
    // Every character of this is a token to a real one. The fakes count a quarter, so they get a smaller size after the look.
    const TOO_LONG = "This chat no longer fits this model. Choose a model with more room.";
    const lm = lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true, loaded: { "qwen3-0.6b": 8192 } } });
    const one = llama();
    const v = vllm({ models: { "ibm-granite/granite-4.0-350m": 8192 } });
    const shrinks: [string, string, { port: string; requests: unknown[] }, () => void][] = [
      [LM, "lm-studio", lm, () => { (lm.state.models["qwen3-0.6b"] as FakeLmModel).loaded = { "qwen3-0.6b": 100 }; }],
      [LLAMA, "llama-cpp", one, () => { (one.state.models[FILE] as FakeGguf).size = 100; }],
      [VLLM, "vllm", v, () => { v.state.models["ibm-granite/granite-4.0-350m"] = 100; }],
    ];
    for (const [backend, name, server, shrink] of shrinks) {
      const run = await on(backend, { [name]: server.port });
      const push = server.requests.push.bind(server.requests);
      server.requests.push = (...asked: { path: string }[]) => {
        if (asked[0]?.path === "/v1/chat/completions") shrink();
        return push(...asked);
      };
      expect(await failed(run.prompt("hello"))).toBe(TOO_LONG);
    }
  });
});

describe("what a server does with a chat that it cannot answer", () => {
  test("another program on the port gets nothing of a chat", async () => {
    const paths: string[] = [];
    const stranger = started(Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { paths.push(`${request.method} ${new URL(request.url).pathname}`); return new Response("<html>"); } }));
    for (const [backend, name, kind] of [[LM, "lm-studio", "LM Studio"], [LLAMA, "llama-cpp", "llama.cpp"], [VLLM, "vllm", "vLLM"]] as const) {
      const run = await on(backend, { [name]: String(stranger.port) });
      expect(await failed(run.prompt("a secret"))).toBe(`${name} does not answer like ${kind} does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.`);
    }
    expect(paths.every((path) => path.startsWith("GET "))).toBe(true);
  });

  test("another model than the one of the chat never answers it", async () => {
    // LM Studio takes what is loaded for a name that it may not load, and a llama.cpp looks at no name at all.
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true, loaded: { "qwen3-0.6b": 4096 } }, other: { max: 4096, tools: true } }, { jit: false });
    const run = await on("native:lm-studio/other", { "lm-studio": lm.port });
    expect(await failed(run.prompt("hello"))).toBe("lm-studio does not load models by itself, as it is set up there. Load this one in LM Studio, or switch Just in Time Model Loading on in its server settings.");
    const one = llama();
    const second = await on("native:llama-cpp/other.gguf", { "llama-cpp": one.port });
    expect(await failed(second.prompt("hello"))).toBe("llama-cpp runs another model now. Choose that one, or start it with this one again.");
    expect([...lm.chats(), ...one.chats()]).toEqual([]);
    // One that is there as the turn begins and gone a moment later: the answer says who gives it.
    const { requests } = lm;
    const push = requests.push.bind(requests);
    requests.push = (...asked) => {
      if (asked[0]?.path === "/v1/chat/completions") {
        (lm.state.models["qwen3-0.6b"] as FakeLmModel).loaded = {};
        (lm.state.models.other as FakeLmModel).loaded = { other: 4096 };
      }
      return push(...asked);
    };
    const third = await on(LM, { "lm-studio": lm.port });
    expect(await failed(third.prompt("hello"))).toBe("lm-studio answered with another model than the one of this chat. Load that one there again, or choose another model.");
    expect(said(third)).toBe("");
  });

  test("one that another company would run, and one that is for no chat, get none", async () => {
    const server = lmStudio({ far: { max: 8192, tools: true, format: null }, words: { max: 8192, type: "embedding" } });
    for (const [model, why] of [
      ["far", "runs this model at another company, and nobody agreed that it gets this chat. Choose another model."],
      ["words", "says that this model is not for a chat. Choose another model."],
    ] as const) {
      const run = await on(`native:lm-studio/${model}`, { "lm-studio": server.port });
      expect(await failed(run.prompt("hello"))).toBe(`lm-studio ${why}`);
    }
    expect(server.requests.every(({ method }) => method === "GET")).toBe(true);
  });

  test("a model in the file of a llama.cpp that calls it otherwise is still that one model", async () => {
    const server = llama();
    const run = await on("native:pc/my-model", {}, { config: { providers: { pc: { baseURL: server.url } }, models: { "pc/my-model": { contextWindow: 4096 } } } });
    await run.prompt("hello");
    expect(said(run)).toBe("echo: hello");
    expect(server.chats()[0]?.body).toMatchObject({ max_tokens: 1024 });
  });

  test("too little memory for the usual size is no end: LM Studio then takes its own", async () => {
    const server = lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true, most: 8192 }, large: { max: 40_960, tools: true, most: 1 } });
    const run = await on(LM, { "lm-studio": server.port });
    await run.prompt("hello");
    expect(said(run)).toBe("echo: hello");
    expect(server.chats()[0]?.body).toMatchObject({ max_tokens: 2048 });
    const second = await on("native:lm-studio/large", { "lm-studio": server.port });
    expect(await failed(second.prompt("hello"))).toBe("lm-studio could not run this model. It may need more memory than there is. Try again later or choose another model.");
  });

  test("a router that cannot load says why in the same words", async () => {
    const server = llama({ broken: { size: 4096, tools: true, status: "unloaded", broken: true } }, true);
    const run = await on("native:llama-cpp/broken", { "llama-cpp": server.port });
    expect(await failed(run.prompt("hello"))).toBe("llama-cpp could not run this model. It may need more memory than there is. Try again later or choose another model.");
    server.state.autoload = false;
    expect(await failed(run.prompt("hello"))).toBe("llama-cpp does not load models by itself, as it was started there. Load this one there, or choose another model.");
  });

  test("while a llama.cpp loads, the chat waits, and a stop ends that", async () => {
    for (const [name, backend] of [["llama-cpp", LLAMA], ["pc", "native:pc/Qwen3-0.6B-Q4_K_M.gguf"]] as const) {
      const server = llama();
      server.state.loading = true;
      const run = await on(backend, name === "pc" ? {} : { [name]: server.port }, name === "pc" ? { config: { providers: { pc: { baseURL: server.url } } } } : {});
      const turn = run.prompt("hello");
      await until(() => server.requests.length > 3);
      server.state.loading = false;
      expect(await turn).toMatchObject({ stopReason: "end_turn" });
      server.state.loading = true;
      const before = server.requests.length;
      const second = run.prompt("again");
      await until(() => server.requests.length > before + 1);
      await run.manager.cancel(run.id);
      expect(await second).toMatchObject({ stopReason: "cancelled" });
      expect(server.chats()).toHaveLength(1);
    }
  });

  test("one that is too old, or wants a key, gets no chat", async () => {
    const server = llama();
    Object.assign(server.state, { caps: false, build: "b6100-65c797c4" });
    const old = "is too old for monad: it is b6100-65c797c4. Update llama.cpp there, or choose another model.";
    const run = await on(LLAMA, { "llama-cpp": server.port });
    expect(await failed(run.prompt("hello"))).toBe(`llama-cpp ${old}`);
    const named = await on("native:pc/any", {}, { config: { providers: { pc: { baseURL: server.url } }, models: { "pc/any": {} } } });
    expect(await failed(named.prompt("hello"))).toBe(`pc ${old}`);
    server.state.key = "word";
    expect(await failed(run.prompt("hello"))).toBe("llama-cpp wants a key. Give it a name of its own on the computer, with: monad model add <name> --url <address>");
    expect(server.chats()).toEqual([]);
  });

  test("a vLLM without a parser for tools, and a llama.cpp that several chats filled, have sentences that help", async () => {
    const v = vllm({ parser: false });
    const run = await on(VLLM, { vllm: v.port });
    expect(await failed(run.prompt("hello"))).toBe("vllm was started without tools for this model. Start vLLM there with --enable-auto-tool-choice and a --tool-call-parser, or choose another model.");
    for (const [backend, name, server] of [[LM, "lm-studio", lmStudio()], [LLAMA, "llama-cpp", llama()]] as const) {
      const filled = await on(backend, { [name]: server.port });
      expect(await failed(filled.prompt("crowd it"))).toBe(`${name} has no room left for all the chats that it has at once. Try again in a moment or choose another model.`);
    }
  });

  test("a stop closes the request, and one that ends in the middle says so", async () => {
    for (const [backend, name, server] of [[LM, "lm-studio", lmStudio()], [LLAMA, "llama-cpp", llama()], [VLLM, "vllm", vllm()]] as const) {
      const run = await on(backend, { [name]: server.port });
      const turn = run.prompt("stall it");
      await until(() => said(run) === "one");
      await run.manager.cancel(run.id);
      expect(await turn).toMatchObject({ stopReason: "cancelled" });
      await until(() => server.chats()[0]?.aborted === true);
      expect(await failed(run.prompt("drop it"))).toBe(`${name} stopped in the middle of its answer. Try again later or choose another model.`);
      expect(await run.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
    }
    // One that is told to stop says it itself, inside the answer.
    for (const [backend, name, server] of [[LM, "lm-studio", lmStudio()], [LLAMA, "llama-cpp", llama()]] as const) {
      const run = await on(backend, { [name]: server.port });
      expect(await failed(run.prompt("quit it"))).toBe(`${name} stopped in the middle of its answer. Try again later or choose another model.`);
    }
  });
});

describe("a model that only talks", () => {
  const TALK = "native:lm-studio/small";
  const both = () => lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true }, small: { max: 8192 } });

  test("gets no tools and a short text of its own, and of the earlier turns the words and the names of the tools", async () => {
    const server = both();
    const run = await on(LM, { "lm-studio": server.port });
    readme(run);
    await run.prompt("read it");
    run.manager.setOptions(run.id, { backend: TALK });
    await run.prompt("and now?");
    const { messages, tools } = server.chats().at(-1)?.body ?? {};
    expect(tools).toBeUndefined();
    expect(messages).toEqual([
      { role: "system", content: expect.stringContaining("You have no tools") },
      { role: "user", content: "read it" },
      { role: "assistant", content: "result: 1\t# hello\n\n[Tools used for this answer: read_file]" },
      { role: "user", content: "and now?" },
    ]);
    expect(messages[0].content.length).toBeLessThan(600);
    // Back on a model with tools everything is there again.
    run.manager.setOptions(run.id, { backend: LM });
    await run.prompt("read again");
    const again = server.chats().at(-2)?.body ?? {};
    expect(again.tools.length).toBeGreaterThan(3);
    expect(again.messages.filter(({ role }: { role: string }) => role === "tool")).toHaveLength(1);
    expect(JSON.stringify(again.messages)).toContain("# hello");
    expect(JSON.stringify(again.messages)).not.toContain("Tools used for this answer");
  });

  test("a call of a tool that nobody has is not named to it", () => {
    const call = (toolName: string) => ({ type: "tool-call" as const, toolCallId: toolName, toolName, input: {} });
    expect(
      wordsAlone([
        { role: "user", content: "one" },
        { role: "assistant", content: [{ type: "text", text: "I look." }, call("unknown_tool"), call("shell")] },
        { role: "user", content: "two" },
        { role: "assistant", content: [call("unknown_tool")] },
        { role: "user", content: "three" },
      ]),
    ).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: [{ type: "text", text: "I look.\n\n[Tools used for this answer: shell]" }] },
      { role: "user", content: "two" },
      { role: "user", content: "three" },
    ]);
  });

  test("with any server that says so, and with an Ollama", async () => {
    const one = llama({ [FILE]: { size: 8192 } });
    const ollama = started(startFakeOllama({ models: { "small:1b": { context: 8192, capabilities: ["completion"] } } }));
    for (const [backend, name, port] of [[LLAMA, "llama-cpp", one.port], ["native:ollama/small:1b", "ollama", ollama.port]] as const) {
      const run = await on(backend, { [name]: port });
      await run.prompt("hello");
      expect(said(run)).toBe("echo: hello");
    }
    expect(one.chats()[0]?.body.tools).toBeUndefined();
  });

  test("in a mode that works on files it is refused with a sentence, also after the mode has changed", async () => {
    const REFUSED = "lm-studio has this model only to talk with: it cannot read files or run commands, and this session has to. Choose a model that can use tools.";
    for (const mode of ["fix", "review"] as const) {
      const server = both();
      const run = await on(TALK, { "lm-studio": server.port }, { mode });
      expect(await failed(run.prompt("hello"))).toBe(REFUSED);
      await run.manager.setMode(run.id, "interactive");
      expect(await run.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
      await run.manager.setMode(run.id, mode);
      expect(await failed(run.prompt("hello"))).toBe(REFUSED);
      expect(server.chats()).toHaveLength(1);
    }
  });

  test("a call that it writes all the same runs nothing and ends the turn", async () => {
    const calls = [
      { delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] }, finish_reason: null },
      { delta: {}, finish_reason: "tool_calls" },
    ];
    const server = both();
    const { state } = server;
    (state.models.small as FakeLmModel).loaded = { small: 8192 };
    let asked = 0;
    const front = started(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const { pathname } = new URL(request.url);
          if (pathname !== "/v1/chat/completions") {
            return await fetch(`http://127.0.0.1:${server.port}${pathname}`);
          }
          asked += 1;
          return new Response(calls.map((choice) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "small", choices: [{ index: 0, ...choice }] })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
        },
      }),
    );
    const run = await on(TALK, { "lm-studio": String(front.port) });
    readme(run);
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    expect(asked).toBe(1);
    expect(results(run.log())).toEqual(["This model only talks, so nothing ran."]);
  });
});

test("what a phone reads of a failure has no path and no address, whatever the server says", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const server = llama();
    server.state.trouble = `cannot use ${FILE}`;
    const run = await on(LLAMA, { "llama-cpp": server.port });
    expect(await failed(run.prompt("hello"))).toBe("A request to llama-cpp failed (HTTP 400). monad's log on the computer has the words.");
    expect(log.mock.calls.flat().join("\n")).toContain(FILE);
  } finally {
    log.mockRestore();
  }
});
