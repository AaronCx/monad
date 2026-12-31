import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentLink } from "@aaroncx/engine";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { createClaudeDoor, type DoorChat, type DoorOptions } from "../../src/native/claude-door.ts";
import { claudeRequest, eventsOf, wholeOf } from "../fixtures/claude-request.ts";
import { NOT_LOADED, startFakeOllama } from "../fixtures/fake-ollama.ts";
import { forgetServers } from "../fixtures/forget-servers.ts";
import { temporaryFolders } from "../fixtures/temporary-folders.ts";
import { cleanUpServers, FILE, llama, LLAMA, LM, lmStudio, on, started, until, VLLM, vllm } from "./model-servers.ts";

/** Pictures on their way from Claude Code to a local model through the door (decision record 0025, "Pictures"). */

setDefaultTimeout(60_000);

const folder = temporaryFolders();
afterEach(async () => {
  await cleanUpServers();
  forgetServers();
});

type Json = Record<string, any>;
const QWEN = "native:ollama/qwen3:8b";
const SEES = { "qwen3:8b": { context: 131_072, capabilities: ["completion", "tools", "vision"] } };
const ollama = (models: Parameters<typeof startFakeOllama>[0] = {}) => started(startFakeOllama({ models: SEES, ...models }));

/** One chat of Claude Code's behind the door of a monadd that has these ports and this providers.json, and what the person was told in it. */
function chatWith(ports: Json, { config, ...options }: DoorOptions & { config?: object } = {}) {
  const home = folder("monad-claude-pictures-");
  if (config) {
    writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
  }
  const door = createClaudeDoor({ env: { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1", ...ports }, ...options });
  const open = () => {
    const told: string[] = [];
    const chat: DoorChat = { tell: (message) => told.push(message) };
    const events = async (messages: Json[], backend = QWEN) => await eventsOf(door(backend, claudeRequest(messages), new AbortController().signal, chat));
    return { told, events, ask: async (messages: Json[], backend = QWEN) => wholeOf(await events(messages, backend)) };
  };
  return { ...open(), another: open };
}

/** What each kind of picture begins with. The client tells them apart by it, and nothing on the way reads the rest. */
const BEGINS: Record<string, string> = { png: "\x89PNG\r\n\x1a\n", gif: "GIF89a", webp: "RIFF\x24\0\0\0WEBPVP8 " };
const base64 = (mark: string, kind = "jpeg", size?: number) => (kind === "jpeg" ? jpeg(mark, size) : Buffer.from(`${BEGINS[kind]}${mark}`, "latin1")).toString("base64");
/** A picture as Claude Code sends it. */
const image = (mark: string, kind = "jpeg", size?: number) => ({ type: "image", source: { type: "base64", media_type: `image/${kind}`, data: base64(mark, kind, size) } });
const text = (words: string) => ({ type: "text", text: words });
const user = (...content: Json[]) => ({ role: "user", content });
const ok = { role: "assistant", content: [text("ok")] };
const read = (...ids: string[]) => ({ role: "assistant", content: ids.map((id) => ({ type: "tool_use", id, name: "Read", input: { file_path: `/${id}` } })) });
const result = (id: string, ...content: Json[]) => ({ type: "tool_result", tool_use_id: id, content });

const BLIND = "[A picture. This model cannot see pictures.]";
const DOCUMENT = "[A document. This model cannot open documents.]";
const COMES = "[A picture. It is in the next message of the user.]";
const GIVEN = "(The picture comes next.)";
const OLDER = "[An older picture was here. It is not sent again.]";
const REFUSED = "[A picture was here. The server refused a request with it.]";

/** A chat with a picture from the person, one that Claude Code read, and a document. */
const CHAT = [
  user(image("a"), text("what is it?")),
  read("one", "two"),
  user(result("one", image("b", "png")), result("two", text("PDF file read"), { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }), text("<system-reminder>\nMind the time.\n</system-reminder>")),
];
/** What a server got without the instructions, as who said what with which pictures. Each is shown by its mark, behind its kind where the server is told that. */
const heard = (server: { chats: () => { body: Json }[] }, at = -1) =>
  server.chats().at(at)?.body.messages.slice(1).map(({ role, content, images = [], tool_calls = [] }: Json) => {
    const parts = (typeof content === "string" ? [text(content)] : (content ?? [])).map((part: Json) => (part.type === "text" ? part.text : nameOf(part.image_url.url)));
    return [role, ...parts.filter((part: string) => part !== ""), ...images.map(nameOf), ...tool_calls.map(() => "call")];
  });
const MARKS = [..."abcdefghijklm"];
const nameOf = (data: string) => {
  const [, kind = "", letters = ""] = /^(?:data:image\/(\w+);base64,)?(.*)$/s.exec(data) as RegExpExecArray;
  return `${kind}<${MARKS.find((mark) => ["jpeg", ...Object.keys(BEGINS)].some((each) => (kind === "" || kind === each) && base64(mark, each) === letters))}>`;
};
/** The pictures of each request, by their marks. */
const sent = (server: { chats: () => { body: Json }[] }) =>
  server.chats().map((_, at) => heard(server, at).flat().flatMap((part: string) => /^\w*<(\w)>$/.exec(part)?.[1] ?? []).join(""));

describe("a model that sees gets", () => {
  test.each([
    ["llama-cpp", LLAMA, () => llama({ [FILE]: { size: 65_536, tools: true, vision: true } }), "MONAD_LLAMA_CPP_PORT", {}],
    ["LM Studio", LM, () => lmStudio({ "qwen3-0.6b": { max: 65_536, tools: true, vision: true } }), "MONAD_LM_STUDIO_PORT", {}],
    // It says nothing of pictures, so the person has to.
    ["vLLM", VLLM, () => vllm({ models: { "ibm-granite/granite-4.0-350m": 65_536 } }), "MONAD_VLLM_PORT", { models: { "vllm/ibm-granite/granite-4.0-350m": { seesPictures: true } } }],
  ] as const)("the picture of a message and one that Claude Code read, in the form of %s, and a line for a document", async (_name, backend, start, variable, config) => {
    const server = start();
    const { ask, told } = chatWith({ [variable]: server.port }, { config });
    expect((await ask(CHAT, backend)).error).toBeUndefined();
    const chat = heard(server);
    expect(chat[0]).toEqual(["user", "jpeg<a>", "what is it?"]);
    expect(chat.filter(([role]: string[]) => role === "tool")).toEqual([["tool", COMES], ["tool", `PDF file read\n${DOCUMENT}`]]);
    expect(chat.slice(-2)).toEqual([["assistant", GIVEN], ["user", "png<b>", "<system-reminder>\nMind the time.\n</system-reminder>"]]);
    expect(told).toEqual([]);
  });

  test("both in the form of Ollama, beside the text", async () => {
    const server = ollama();
    expect((await chatWith({ MONAD_OLLAMA_PORT: server.port }).ask(CHAT)).error).toBeUndefined();
    expect(heard(server)).toEqual([
      ["user", "what is it?", "<a>"],
      ["assistant", "call"],
      ["tool", COMES],
      ["assistant", "call"],
      ["tool", `PDF file read\n${DOCUMENT}`],
      ["assistant", GIVEN],
      ["user", "<system-reminder>\nMind the time.\n</system-reminder>", "<b>"],
    ]);
  });

  test("a PNG, a GIF and a WebP as what they are, and those of several results in their order", async () => {
    const server = llama({ [FILE]: { size: 65_536, tools: true, vision: true } });
    await chatWith({ MONAD_LLAMA_CPP_PORT: server.port }).ask([user(text("read them")), read("one", "two"), user(result("one", image("a", "png"), image("b", "gif")), result("two", image("c", "webp")))], LLAMA);
    expect(heard(server).at(-1)).toEqual(["user", "png<a>", "gif<b>", "webp<c>"]);
    expect(heard(server).filter(([role]: string[]) => role === "tool")).toEqual([["tool", `${COMES}\n${COMES}`], ["tool", COMES]]);
  });

  test("a line for what is no such picture, and nobody is asked for one that has only an address", async () => {
    const server = ollama();
    const asked: string[] = [];
    const elsewhere = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch({ url }) {
        asked.push(url);
        return new Response(jpeg());
      },
    });
    started({ stop: () => elsewhere.stop(true) });
    const address = `${elsewhere.url}a.jpg`;
    const { source } = image("a");
    const others = [{ type: "url", url: address }, { ...source, data: address }, { ...source, data: "" }, { ...source, data: "not base64" }, { ...source, media_type: "image/svg+xml" }];
    for (const [at, other] of others.entries()) {
      const { error } = await chatWith({ MONAD_OLLAMA_PORT: server.port }).ask([user({ type: "image", source: other }, text("look"))]);
      expect([error, server.chats().length, heard(server)]).toEqual([undefined, at + 1, [["user", `${BLIND}\n\nlook`]]]);
    }
    expect(asked).toEqual([]);
  });

  test("the newest ten of a chat, and a line for each older one", async () => {
    const server = ollama();
    const chat = [user(image("a"), image("b"), text("one")), ok, user(...MARKS.slice(2, 11).map((mark) => image(mark))), read("one"), user(result("one", image("l")))];
    await chatWith({ MONAD_OLLAMA_PORT: server.port }).ask(chat);
    expect(sent(server)).toEqual(["cdefghijkl"]);
    expect(heard(server)[0]).toEqual(["user", `${OLDER}\n\n${OLDER}\n\none`]);
  });
});

describe("a model that does not see gets a line for each, as before", () => {
  test.each([
    ["its server says that it does not", QWEN, () => started(startFakeOllama({ models: { "qwen3:8b": { context: 65_536 } } })), "MONAD_OLLAMA_PORT", {}],
    ["its server says so and the file says another thing", QWEN, () => started(startFakeOllama({ models: { "qwen3:8b": { context: 65_536 } } })), "MONAD_OLLAMA_PORT", { models: { "ollama/qwen3:8b": { seesPictures: true } } }],
    ["nobody says it", VLLM, () => vllm({ models: { "ibm-granite/granite-4.0-350m": 65_536 } }), "MONAD_VLLM_PORT", {}],
  ] as const)("where %s", async (_name, backend, start, variable, config) => {
    const server = start();
    const { ask, told } = chatWith({ [variable]: server.port }, { config });
    const whole = await ask(CHAT, backend);
    expect(whole.error).toBeUndefined();
    const chat = heard(server);
    expect(chat[0]).toEqual(["user", `${BLIND}\n\nwhat is it?`]);
    expect(chat.at(-1)).toEqual(["tool", `PDF file read\n${DOCUMENT}\n\n<system-reminder>\nMind the time.\n</system-reminder>`]);
    expect([sent(server), told]).toEqual([[""], []]);
  });
});

describe("a picture has a size of its own", () => {
  /** What Claude Code counts by: at the beginning of an answer, and at its end where the server says no number. */
  const sizes = (events: Json[]) => [events[0]?.message.usage.input_tokens, events.find(({ type }) => type === "message_delta")?.usage.input_tokens];
  const uncounted = () => new Response(`${JSON.stringify({ model: "qwen3:8b", message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" })}\n`);

  test("in what Claude Code hears of the chat, whatever its letters are, and none once it is left out", async () => {
    const server = ollama();
    server.state.chat = uncounted;
    const { events } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const [alone] = sizes(await events([user(text("look"))]));
    const [small, end] = sizes(await events([user(image("a"), text("look"))]));
    const [large] = sizes(await events([user(image("a", "jpeg", 1_000_000), image("b"), text("look"))]));
    expect(end).toBe(small);
    expect([small, large].map((size, at) => Math.round((size - alone) / 4800) === at + 1 && Math.abs(size - alone - 4800 * (at + 1)) < 100)).toEqual([true, true]);
    server.state.chat = (messages) => (messages.some(({ images }) => images) ? Response.json({ error: "no" }, { status: 400 }) : uncounted());
    const [begin, without] = sizes(await events([user(image("c"), text("look"))]));
    expect([begin > 4800, without < 1000]).toEqual([true, true]);
  });

  test("in the room that LM Studio has for the chat, which nobody measures by its letters", async () => {
    const server = lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true, vision: true } });
    const { ask, told } = chatWith({ MONAD_LM_STUDIO_PORT: server.port });
    expect(await ask([user(image("a", "jpeg", 1_000_000), text("look"))], LM)).toMatchObject({ blocks: [{ text: expect.stringContaining("look") }], stop: "end_turn" });
    expect(told).toEqual([]);
  });

  test("and once LM Studio has counted it that is its size for the rest of the chat, as in monad's own loop, which has room for all in a chat that is half full", async () => {
    const [server, own] = [0, 1].map(() => lmStudio({ "qwen3-0.6b": { max: 49_152, tools: true, vision: true } })) as [ReturnType<typeof lmStudio>, ReturnType<typeof lmStudio>];
    const { ask, told } = chatWith({ MONAD_LM_STUDIO_PORT: server.port });
    const run = await on(LM, { "lm-studio": own.port }, { config: { models: { "lm-studio/qwen3-0.6b": { contextWindow: 49_152 } } } });
    const chat: Json[] = [];
    for (const [at, mark] of MARKS.slice(0, 12).entries()) {
      const words = at === 0 ? "word ".repeat(10_000) : "look"; // The answer has them once more.
      chat.push(user(image(mark), text(words)));
      const { blocks, stop } = await ask(chat, LM);
      expect(stop).toBe("end_turn");
      chat.push({ role: "assistant", content: blocks.map((block) => text(block.text)) });
      const photo = attachmentLink({ ...run.manager.attachments.keep(jpeg(mark)), name: "Photo.jpg" });
      await run.manager.prompt(run.id, { sessionId: run.id, prompt: [photo, { type: "text", text: words }] }, run.client);
    }
    expect(sent(server)).toEqual(["a", "ab", "abc", "abcd", "abcde", "abcdef", "abcdefg", "abcdefgh", "abcdefghi", "abcdefghij", "bcdefghijk", "cdefghijkl"]);
    expect(sent(own)).toEqual(sent(server));
    expect([told, run.log().filter(({ kind }) => kind === "error"), server.state.cut, own.state.cut]).toEqual([[], [], 0, 0]);
  });

  test("and where it has counted none yet, as after a restart of monadd, only the oldest wait, for one request, and nobody is told", async () => {
    const server = lmStudio({ "qwen3-0.6b": { max: 49_152, tools: true, vision: true } });
    const { ask, told } = chatWith({ MONAD_LM_STUDIO_PORT: server.port });
    const chat = [user(text("word ".repeat(20_000))), ok, ...MARKS.slice(0, 10).flatMap((mark) => [user(image(mark), text("look")), ok])];
    for (const messages of [chat.slice(0, -1), [...chat, user(text("and now?"))]]) {
      expect((await ask(messages, LM)).stop).toBe("end_turn");
    }
    expect(sent(server)).toEqual(["fghij", "abcdefghij"]);
    expect(heard(server, 0).slice(2, 5)).toEqual([["user", `${OLDER}\n\nlook`], ["assistant", "ok"], ["user", `${OLDER}\n\nlook`]]);
    expect([told, server.state.cut]).toEqual([[], 0]);
  });

  test("a new one for which LM Studio may have no room is never sent there, and the person hears why", async () => {
    const server = lmStudio({ "qwen3-0.6b": { max: 49_152, tools: true, vision: true } });
    const { ask, told } = chatWith({ MONAD_LM_STUDIO_PORT: server.port });
    expect((await ask([user(image("a"), text("word ".repeat(45_000)))], LM)).stop).toBe("end_turn");
    expect([sent(server), told]).toEqual([[""], ["The model gets this chat without its pictures, because it has no room for them."]]);
  });

  test("a count is of one server: another one in its place is asked itself", async () => {
    const [first, second] = [0, 1].map(() => lmStudio({ "qwen3-0.6b": { max: 49_152, tools: true, vision: true } })) as [ReturnType<typeof lmStudio>, ReturnType<typeof lmStudio>];
    const env = { MONAD_HOME: folder("monad-claude-pictures-"), MONAD_OLLAMA_PORT: "1", MONAD_LM_STUDIO_PORT: first.port };
    const door = createClaudeDoor({ env });
    const chat: DoorChat = {};
    const ask = async () => wholeOf(await eventsOf(door(LM, claudeRequest([user(text("word ".repeat(20_000)))]), new AbortController().signal, chat)));
    expect((await ask()).stop).toBe("end_turn");
    const before = first.requests.length;
    env.MONAD_LM_STUDIO_PORT = second.port;
    expect((await ask()).stop).toBe("end_turn");
    expect([first.requests.length, second.counts().length]).toEqual([before, first.counts().length]);
    expect(first.counts().length).toBeGreaterThan(0);
  });
});

describe("a server that refuses a picture does not end the chat", () => {
  const without = (which: string, why: string) => `The model gets this chat without ${which} pictures, because a request with them was refused: ${why}`;
  const noRoom = (which: string) => `The model gets this chat without ${which} pictures, because it has no room for them.`;
  /** The client waits seconds before it tries again, unless the server says less. */
  const SOON = { headers: { "retry-after-ms": "1" } };
  const refuse = (error: string, status = 400) => Response.json({ error }, { status, ...SOON });
  const has = (messages: Json[], mark: string) => messages.some(({ images = [] }) => images.some((data: string) => nameOf(data) === `<${mark}>`));
  const many = (messages: Json[]) => messages.flatMap(({ images = [] }) => images).length;
  const line = (value: Json) => `${JSON.stringify(value.error ? value : { model: "qwen3:8b", message: { role: "assistant", content: "" }, done: false, ...value })}\n`;
  const lines = (...values: Json[]) => new Response(values.map(line).join(""));

  test.each(["Could not process image", "no", "json: cannot unmarshal"])("in whatever words (%s): the same request goes out again without it, it stays out, and the person hears it once", async (words) => {
    const server = ollama();
    server.state.chat = (messages) => (has(messages, "a") ? refuse(words) : undefined);
    const { ask, told, another } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    expect(await ask(chat)).toMatchObject({ blocks: [{ text: expect.stringContaining("look") }], stop: "end_turn" });
    expect(sent(server)).toEqual(["a", ""]);
    expect(heard(server)).toEqual([["user", `${REFUSED}\n\nlook`]]);
    expect(server.chats()[1]?.body).toEqual({ ...server.chats()[0]?.body, messages: expect.any(Array) });
    chat.push(ok, user(text("and now?")));
    expect((await ask(chat)).stop).toBe("end_turn");
    expect([sent(server).slice(2), told]).toEqual([[""], [without("its", words)]]);
    // What one chat has learned is nothing to another, whose server can be another one by now.
    await another().ask(chat);
    expect(sent(server).slice(3)).toEqual(["a", ""]);
  });

  test("but a call of the model that nobody can read is no refusal: the same is asked again, with the picture", async () => {
    const server = ollama();
    const error = "error parsing tool call: raw='*** Begin Patch: prompt is too long', err=invalid character '*'";
    const broken = () => lines({ message: { content: "", thinking: "hm" } }, { error });
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const answers = [broken(), undefined];
    server.state.chat = () => answers.shift();
    const chat = [user(image("a"), text("look"))];
    const log = spyOn(console, "error").mockImplementation(() => {});
    expect(await ask(chat)).toMatchObject({ blocks: [{ thinking: "hm\n\n" }, { text: expect.stringContaining("look") }], stop: "end_turn" });
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining("error parsing tool call")]); // For monadd's own log alone.
    log.mockRestore();
    for (const reply of [broken, () => refuse(error, 500)]) {
      server.state.chat = reply;
      expect(JSON.stringify((await ask(chat)).error)).toContain("The model wrote a tool call that cannot be read. Send the message again, or start a new chat with another model.");
    }
    expect([sent(server), told]).toEqual([Array(8).fill("a"), []]);
  });

  test("nor does such a call count a refusal of the same answer twice", async () => {
    const server = ollama();
    const broken = () => lines({ message: { content: "I look." } }, { error: "error parsing tool call: unexpected end of JSON input" });
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    let answers = [broken(), undefined];
    server.state.chat = (messages) => (has(messages, "a") ? refuse("model runner has unexpectedly stopped", 500) : answers.shift());
    expect(await ask(chat)).toMatchObject({ blocks: [{ text: expect.stringMatching(/^I look\.\n\n.*look/s) }], stop: "end_turn" });
    // The server only said that it failed, so the next message has the picture once more.
    server.state.chat = undefined;
    await ask([...chat, ok, user(text("and now?"))]);
    expect([sent(server), told]).toEqual([["a", "a", "a", "", "", "a"], [expect.stringContaining("without its pictures")]]);
    answers = [broken(), undefined];
    const other = chatWith({ MONAD_OLLAMA_PORT: server.port });
    server.state.chat = (messages) => (has(messages, "a") ? refuse("Could not process image") : answers.shift());
    await other.ask(chat);
    expect(other.told).toEqual([without("its", "Could not process image")]);
  });

  test("one in the result of a call that it cannot read: those that it took before are back in the next request", async () => {
    const server = ollama();
    server.state.chat = (messages) => (has(messages, "b") || has(messages, "c") ? refuse("Could not process image") : undefined);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look")), read("one"), user(result("one", image("b", "webp"))), read("two"), user(result("two", image("c", "webp"))), read("three"), user(result("three", image("d")))];
    for (const length of [1, 3, 5, 7]) {
      expect((await ask(chat.slice(0, length))).stop).toBe("end_turn");
    }
    expect(sent(server)).toEqual(["a", "ab", "b", "", "ac", "c", "", "ad"]);
    expect(heard(server).filter(([role]: string[]) => role === "tool")).toEqual([["tool", REFUSED], ["tool", REFUSED], ["tool", COMES]]);
    expect(told).toEqual(Array(2).fill(without("its", "Could not process image")));
  });

  test("one that takes only so many: the earlier ones go, so the model sees every new one, also where that is the same as before", async () => {
    const server = ollama();
    const why = "At most 2 image(s) may be provided in one prompt.";
    server.state.chat = (messages) => (many(messages) > 2 ? refuse(why) : undefined);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = ["a", "b", "a", "c", "d"].flatMap((mark) => [user(image(mark), text("look")), ok]);
    for (const length of [1, 3, 5, 7, 9]) {
      expect((await ask(chat.slice(0, length))).stop).toBe("end_turn");
    }
    expect(sent(server)).toEqual(["a", "ab", "aba", "a", "ac", "acd", "d"]);
    expect(heard(server).filter(([role]: string[]) => role === "user").map((each: string[]) => each[1]?.startsWith(REFUSED))).toEqual([true, true, true, true, false]);
    expect(told).toEqual(Array(2).fill(without("the earlier", why)));
  });

  test("one that says only that it failed: behind the tries that each request has, and for good the second time, of which the person hears once", async () => {
    const server = ollama();
    server.state.chat = (messages) => (has(messages, "a") ? refuse("Failed to create new sequence", 500) : undefined);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look")), read("one"), user(result("one", text("hello"))), ok, user(text("and now?")), ok, user(text("and then?"))];
    const summary = user(text("Your task is to create a detailed summary of the conversation so far."));
    for (const messages of [chat.slice(0, 1), chat.slice(0, 3), [...chat.slice(0, 4), summary], chat.slice(0, 5), chat]) {
      expect((await ask(messages)).stop).toBe("end_turn");
    }
    // Not in a further step of the same answer or for a summary, but with what the person says next, and never after that.
    expect(sent(server)).toEqual(["a", "a", "a", "", "", "", "a", "a", "a", "", ""]);
    expect(told).toEqual([without("its", "Failed to create new sequence")]);
  });

  test("after a 500 it is back with what the person says next, also where that stands behind the result of a stopped call, and not with what Claude Code says there itself", async () => {
    const server = ollama();
    let trouble = 3;
    server.state.chat = () => (trouble-- > 0 ? refuse("Failed to create new sequence", 500) : undefined);
    const { ask, another } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look")), read("one"), user(result("one", text("hello")), text("<system-reminder>\nMind the time.\n</system-reminder>"), text("[Image: original 3000x2500, displayed at 2000x1667.]"))];
    const stopped = [...chat, read("two"), user(result("two", text("rejected")), text("[Request interrupted by user for tool use]\n"), text("look at it again"))];
    for (const messages of [chat.slice(0, 1), chat, stopped]) {
      expect((await ask(messages)).stop).toBe("end_turn");
    }
    expect(sent(server)).toEqual(["a", "a", "a", "", "", "a"]);
    // A message with nothing but a picture is one of the person's too.
    trouble = 3;
    const other = another();
    for (const messages of [chat.slice(0, 1), [...chat.slice(0, 1), ok, user(image("b"))]]) {
      expect((await other.ask(messages)).stop).toBe("end_turn");
    }
    expect(sent(server).slice(6)).toEqual(["a", "a", "a", "", "ab"]);
  });

  test("one that was in trouble for a moment has refused nothing", async () => {
    const server = ollama();
    let trouble = 1;
    server.state.chat = () => (trouble-- > 0 ? refuse("Internal server error", 500) : undefined);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    await ask(chat);
    expect([sent(server), told]).toEqual([["a", "a"], []]);
    // For longer than the tries: this answer goes without the earlier ones, and the next has them again, each time.
    for (const mark of ["b", "c"]) {
      trouble = 3;
      for (const next of [user(image(mark), text("look")), user(text("and now?"))]) {
        chat.push(ok, next);
        await ask(chat);
      }
    }
    expect(sent(server).slice(2)).toEqual(["ab", "ab", "ab", "b", "ab", "abc", "abc", "abc", "c", "abc"]);
    expect(told).toEqual(Array(2).fill(without("the earlier", "Internal server error")));
  });

  test("one that says it in the answer itself, before a word of it, and lets the connection stand", async () => {
    const server = ollama();
    server.state.chat = (messages) =>
      has(messages, "a") ? new Response(new ReadableStream({ start: (out) => out.enqueue(line({ error: "an error was encountered while running the model: unexpected EOF" })) })) : undefined;
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    expect((await ask([user(image("a"), text("look"))])).stop).toBe("end_turn");
    expect(sent(server)).toEqual(["a", ""]);
    expect(told).toEqual([without("its", "ollama could not run this model. It may need more memory than there is. Try again later or start a new chat with another model.")]);
    await until(() => server.chats()[0]?.aborted === true);
  });

  test.each([["a word", { message: { role: "assistant", content: "I" } }], ["a thought", { message: { role: "assistant", content: "", thinking: "hm" } }]])("and none that has begun an answer, with %s, gets the request again", async (_name, first) => {
    const server = ollama();
    server.state.chat = () => lines(first, { error: "Could not process image" });
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    expect((await ask(chat)).error).toBe("Could not process image");
    // It has taken the picture, so what it refuses with that one alone, it refuses for another reason.
    server.state.chat = () => refuse("not now");
    expect((await ask(chat.concat(ok, user(text("and now?"))))).error).toBe("not now");
    expect([sent(server), told]).toEqual([["a", "a"], []]);
  });

  test("an answer without a word is an answer too", async () => {
    const server = ollama();
    server.state.chat = () => lines({ done: true, done_reason: "stop", prompt_eval_count: 5000, eval_count: 0 });
    const { ask } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    await ask([user(image("a"), text("look"))]);
    server.state.chat = () => refuse("not now");
    expect((await ask([user(image("a"), text("look")), ok, user(text("and now?"))])).error).toBe("not now");
    expect(sent(server)).toEqual(["a", "a"]);
  });

  test.each([["a failure", () => refuse("not now", 401)], ["one in the answer itself", () => lines({ error: NOT_LOADED })], ["an end without a word", () => lines({})]])("%s is no answer, so a picture that was in such a request can be the reason later", async (_name, first) => {
    const server = ollama();
    server.state.chat = first;
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    expect((await ask(chat)).error).toEqual(expect.any(String));
    server.state.chat = (messages) => (has(messages, "a") ? refuse("Could not process image") : undefined);
    expect((await ask(chat)).stop).toBe("end_turn");
    expect([sent(server), told]).toEqual([["a", "a", ""], [without("its", "Could not process image")]]);
  });

  test.each([[401, 1], [402, 1], [403, 1], [404, 1], [429, 3], [503, 3]])("a failure that has another reason (%d) is said, and the picture stays", async (status, tries) => {
    const server = ollama();
    server.state.chat = () => refuse("not now", status);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    expect((await ask(chat)).error).toEqual(expect.any(String));
    server.state.chat = undefined;
    await ask(chat);
    expect([sent(server), told]).toEqual([Array(tries + 1).fill("a"), []]);
  });

  test("one that refuses the request without them too: the person hears that reason alone, and the next request has them again", async () => {
    const server = ollama();
    server.state.chat = (messages) => refuse(has(messages, "a") ? "Could not process image" : "not now");
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    const chat = [user(image("a"), text("look"))];
    expect(await ask(chat)).toEqual({ blocks: [], error: "not now" });
    server.state.chat = undefined;
    expect((await ask(chat)).stop).toBe("end_turn");
    expect([sent(server), told]).toEqual([["a", "", "a"], []]);
  });

  test("a chat that is too long with its new pictures goes without them, and one that is too long by itself is shortened by Claude Code", async () => {
    const server = ollama({ models: { "qwen3:8b": { ...SEES["qwen3:8b"], context: 4000 } }, pictureTokens: 3500 });
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
    expect((await ask([user(image("a"), text("x ".repeat(1500)))])).stop).toBe("end_turn");
    expect(told).toEqual([noRoom("its")]);
    expect((await ask([user(image("b"), text("x ".repeat(10_000)))])).error).toBe("prompt is too long");
    expect([sent(server), told.length]).toEqual([["a", "", "b", ""], 1]);
  });

  describe("what stays out is the picture at its place, and not each with these bytes", () => {
    const summary = user(text("Your task is to create a detailed summary of the conversation so far."));
    const shortened = user(text("<system-reminder>\nMind the time.\n</system-reminder>"), text("This session is being continued from a previous conversation."));

    test("one that is read again after the chat was shortened is a new one", async () => {
      const server = ollama();
      server.state.chat = (messages) => (many(messages) > 2 ? refuse("At most 2") : undefined);
      const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      const chat = [user(text("look")), ...["a", "b", "c"].flatMap((mark) => [read(mark), user(result(mark, image(mark)))])];
      const later = [shortened, ok, user(text("a again")), read("four"), user(result("four", image("a")))];
      for (const messages of [chat.slice(0, 5), chat, [...chat, ok, summary], later.slice(0, 3), later]) {
        expect((await ask(messages)).stop).toBe("end_turn");
      }
      expect(sent(server)).toEqual(["ab", "abc", "c", "c", "", "a"]);
      expect(told).toEqual([without("the earlier", "At most 2")]);
    });

    test("and so is one that comes with the first message after that, for which there was no room before", async () => {
      const server = ollama({ models: { "qwen3:8b": { ...SEES["qwen3:8b"], context: 4000 } }, pictureTokens: 3000 });
      const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      const chat = [user(text("x ".repeat(2500))), ok, user(image("a"), text("look"))];
      for (const messages of [chat, [shortened, ok, user(image("a"), text("look"))]]) {
        expect((await ask(messages)).stop).toBe("end_turn");
      }
      expect([sent(server), told]).toEqual([["a", "", "a"], [noRoom("its")]]);
    });

    test("one that stays while an older one with its bytes leaves the chat is still itself, whatever Claude Code reminds of, and a request for a summary can have fewer", async () => {
      const server = ollama();
      server.state.chat = (messages) => (many(messages) > 2 ? refuse("At most 2") : undefined);
      const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      const chat = ["a", "b", "c", "a"].flatMap((mark) => [user(image(mark), text("look")), ok]);
      const without = (...left: number[]) => chat.map((message, at) => (left.includes(at / 2) ? user(text("look")) : message));
      const requests = [chat.slice(0, 3), chat.slice(0, 5), chat.slice(0, 7), [...without(0, 1), summary], [...chat, user(text("and now?"))], [...without(0), user(text("and now?"))]];
      for (const [at, [first, ...rest]] of requests.entries()) {
        const reminder = text(`<system-reminder>\nIt is ${at} o'clock.\n</system-reminder>`);
        expect((await ask([user(reminder, ...(first as Json).content), ...rest])).stop).toBe("end_turn");
      }
      expect(sent(server)).toEqual(["ab", "abc", "c", "ca", "c", "ca", "ca"]);
      expect(told).toHaveLength(1);
    });
  });

  describe("after a restart of monadd, which knows no more what the server took, all but the newest are the earlier ones", () => {
    const chat = ["a", "b", "c"].flatMap((mark) => [user(image(mark), text("look")), ok]);

    test.each([["with the newest", 5], ["with words after it", 7]])("one that it cannot read, %s, takes no other with it for good", async (_name, length) => {
      const server = ollama();
      server.state.chat = (messages) => (has(messages, "c") ? refuse("Could not process image") : undefined);
      const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      const messages = [...chat, user(text("and now?")), ok, user(text("and then?"))];
      for (const each of [messages.slice(0, length), messages]) {
        expect((await ask(each)).stop).toBe("end_turn");
      }
      expect([sent(server), told]).toEqual([["abc", "c", "", "ab"], [without("its", "Could not process image")]]);
    });

    test("one that takes only so many shows the newest", async () => {
      const server = ollama();
      server.state.chat = (messages) => (many(messages) > 2 ? refuse("At most 2") : undefined);
      const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      for (const length of [5, 6]) {
        expect((await ask([...chat.slice(0, length), ...(length === 6 ? [user(text("and now?"))] : [])])).stop).toBe("end_turn");
      }
      expect([sent(server), told]).toEqual([["abc", "c", "c"], [without("the earlier", "At most 2")]]);
    });

    test("and where it does know, no request goes out more than three times", async () => {
      const server = ollama();
      server.state.chat = (messages) => (has(messages, "b") || has(messages, "c") ? refuse("no", many(messages) < 3 && !has(messages, "c") ? 500 : 400) : undefined);
      const { ask } = chatWith({ MONAD_OLLAMA_PORT: server.port });
      for (const length of [1, 3, 5]) {
        expect((await ask(chat.slice(0, length))).stop).toBe("end_turn");
      }
      expect(sent(server)).toEqual(["a", "ab", "ab", "ab", "b", "b", "b", "", "abc", "bc", ""]);
    });
  });

  test("its words are cut, and have no key and no address in them", async () => {
    const server = ollama();
    server.state.chat = (messages) => (has(messages, "a") ? refuse(`my-made-up-key http://10.1.2.3/ ${"x ".repeat(5000)}`) : undefined);
    const { ask, told } = chatWith({ MONAD_OLLAMA_PORT: server.port }, { config: { providers: { ollama: { apiKey: "my-made-up-key" } } } });
    await ask([user(image("a"), text("look"))]);
    expect(told).toHaveLength(1);
    expect(told[0]?.length).toBeLessThan(700);
    expect(told[0]).not.toMatch(/made-up|10\.1/);
  });
});
