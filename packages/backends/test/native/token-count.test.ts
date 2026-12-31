import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentLink } from "@aaroncx/engine";
import { APICallError } from "ai";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { PICTURE_TOKENS } from "../../src/native/pictures.ts";
import { keepThinking } from "../../src/native/thinking.ts";
import { call, cleanUpDaemons, client, daemon, errors, finish, type Part, type Request, type Script, say, scriptedModel, session, type Setup } from "./scripted.ts";

/**
 * The size of the next request is an estimate (decision record 0011, Limits). A wrong one may cost a turn or shorten too
 * much, but it must not end the chat: it is only corrected by a request that is sent. The models here count as their
 * servers do, by the characters of the request and with what they thought in full, and refuse what is over their window.
 */

setDefaultTimeout(60_000);
afterEach(cleanUpDaemons);

/** The words of a server that refuses a request as too long. */
type Refuse = (input: number, window: number) => { message: string; body?: object };
const promptTooLong: Refuse = (input, window) => ({ message: `prompt is too long: ${input} tokens > ${window} maximum` });
const chineseIn = (text: string) => text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;

interface Counting {
  window: number;
  perChar?: number;
  /** What a Chinese character counts for, whatever the others do. */
  perChinese?: number;
  /** What a picture counts for, however long it is as a text, or by that. */
  perPicture?: number | ((letters: number) => number);
  /** Tokens of thinking in each answer, or in the first, the second and so on. */
  thinks?: number | ((answer: number) => number);
  /** Whether the server says how many tokens of an answer were thinking, as Anthropic and OpenAI do. */
  reports?: boolean;
  /** Characters of a file in Chinese that the model writes in each step of a turn whose message begins with "write". */
  writes?: number;
  /** Tokens for the answer that are refused too when they do not fit with the request. */
  room?: number;
  refuse?: Refuse;
}
/** A model that reads README.md `reads` times in a turn whose message says so ("read 3", "read 3 by 4"), and then answers. */
function counting({ window, perChar = 0.25, perChinese = 0.8, perPicture = 0, thinks = 0, reports = false, writes = 0, room = 0, refuse = promptTooLong }: Counting) {
  const inputs: number[] = [];
  const thinkingOf = typeof thinks === "number" ? () => thinks : thinks;
  const step: Script = ({ prompt, tools }: Request) => {
    const blocks = prompt.flatMap(({ content }) => (typeof content === "string" ? [] : content as { type: string; providerOptions?: { anthropic: { signature: string } } }[]));
    const thoughts = blocks.filter(({ type }) => type === "reasoning");
    const pictures = blocks.filter(({ type }) => type === "file");
    const text = JSON.stringify([prompt, tools]);
    const chars = text.length - JSON.stringify(thoughts).length - (pictures.length > 0 ? JSON.stringify(pictures).length : 0);
    const seen = pictures.map((picture) => (typeof perPicture === "number" ? perPicture : perPicture(JSON.stringify(picture).length)));
    const input = seen.reduce((sum, tokens) => sum + tokens, 0) + Math.ceil(perChar * chars + (perChinese - perChar) * chineseIn(text)) + thoughts.reduce((sum, { providerOptions }) => sum + Number(providerOptions?.anthropic.signature), 0);
    inputs.push(input);
    if (input + room > window) {
      const { message, body } = refuse(input, window);
      const responseBody = body && JSON.stringify(body);
      throw new APICallError({ message, url: "http://127.0.0.1:9/v1", requestBodyValues: {}, statusCode: 400, responseBody });
    }
    const turn = prompt.slice(prompt.findLastIndex(({ role }) => role === "user"));
    const said = ((turn[0]?.content ?? []) as { type: string; text: string }[]).find(({ type }) => type === "text");
    const [, writing = "0", reads = "0", atOnce = "1"] = /^(?:write (\d+), )?read (\d+)(?: by (\d+))?/.exec(said?.text ?? "") ?? [];
    const done = turn.filter(({ role }) => role === "tool").length;
    const isWriting = done < Number(writing);
    const goesOn = done < Number(writing) + Number(reads);
    const tokens = thinkingOf(inputs.length);
    const thought: Part[] = [
      { type: "reasoning-start", id: "r" }, // Hidden, as Claude's is by default: its length is only in the count.
      { type: "reasoning-end", id: "r", providerMetadata: { anthropic: { signature: `${tokens}` } } },
    ];
    const read = () => Array.from({ length: Number(atOnce) }, () => call("read_file", { path: "README.md" })).flat();
    const write = () => call("write_file", { path: "own.txt", content: CHINESE.repeat(writes / 10) });
    const parts = goesOn ? (isWriting ? write() : read()) : say("ok");
    const output = tokens + 10 + (isWriting ? Math.ceil(perChinese * writes) : 0);
    return [...(tokens > 0 ? thought : []), ...parts, finish(goesOn ? "tool-calls" : "stop", { input, output, reasoning: reports ? tokens : undefined })];
  };
  return { inputs, model: scriptedModel(Array(200).fill(step)) };
}

const models = (contextWindow: number, maxOutputTokens: number) => ({
  models: { "openai-compatible/test": { contextWindow, maxOutputTokens } },
});
const readme = (run: { cwd: string }, characters: number, ten = "0123456789") =>
  writeFileSync(join(run.cwd, "README.md"), `${ten.repeat(9)}\n`.repeat(Math.ceil(characters / 91)));
const CHINESE = "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341";
const TOO_LONG = "Error: This chat no longer fits this model. Choose a model with more room.";
const NO_ROOM =
  "Error: This chat and the room that monad keeps for an answer do not fit this model together. Choose a model with more room, or check contextWindow and maxOutputTokens in providers.json on the computer.";
const textOf = (request: Request | undefined) => JSON.stringify(request?.prompt);

const fivePictures = (run: Awaited<ReturnType<typeof session>>) =>
  ["a", "b", "c", "d", "e"].map((mark) => attachmentLink({ ...run.manager.attachments.keep(jpeg(mark)), name: `${mark}.jpg` }));

/** The chat goes on in a new monadd, on a model with these settings. */
async function goOn(run: Awaited<ReturnType<typeof session>>, options: Setup["options"], config: object) {
  await run.manager.shutdown();
  const next = daemon([], { store: run.store, root: run.root, config, options });
  const attached = client();
  next.manager.attach(run.id, attached);
  return async (text: string) => {
    const answer = next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] }, attached);
    return await answer.then(({ stopReason }) => stopReason, String);
  };
}

test.each([
  ["34 steps of 5,000", 34, 5000],
  ["12 steps of 15,000", 12, 15_000],
  ["7 steps of 30,000", 7, 30_000],
])("a turn whose thinking fills the window goes on without it, and so does the chat: %s", async (_name, steps, thinks) => {
  const claude = counting({ window: 200_000, thinks });
  const settings = models(200_000, 32_000);
  const run = await session([], { config: settings, options: keepThinking(claude.model) });
  readme(run, 600);
  expect(await run.prompt(`read ${steps}`)).toMatchObject({ stopReason: "end_turn" });
  expect(Math.max(...claude.inputs)).toBeWithin(100_000, 168_000); // It had its thinking as long as there was room.
  expect(await run.prompt("go on")).toMatchObject({ stopReason: "end_turn" });
  const prompt = await goOn(run, keepThinking(claude.model), settings);
  expect(await prompt("hello?")).toBe("end_turn");
  expect(errors(run.log())).toEqual([]);
  expect(JSON.stringify(claude.model.doStreamCalls.map((sent) => sent.prompt))).not.toContain("[output elided");
});

test("pictures are neither thinking nor text: a turn with five keeps its thinking, and a new monadd shortens nothing", async () => {
  const claude = counting({ window: 60_000, thinks: 2000, perPicture: PICTURE_TOKENS });
  const config = { models: { "openai-compatible/test": { contextWindow: 60_000, maxOutputTokens: 10_000, seesPictures: true } } };
  const run = await session([], { config, options: keepThinking(claude.model) });
  readme(run, 4000);
  await run.manager.prompt(run.id, { sessionId: run.id, prompt: [...fivePictures(run), { type: "text", text: "read 5" }] }, run.client);
  const holds = (request: Request | undefined) => ["file", "reasoning"].map((kind) => textOf(request).split(`"type":"${kind}"`).length - 1);
  expect(holds(claude.model.doStreamCalls.at(-1))).toEqual([5, 5]);
  const prompt = await goOn(run, keepThinking(claude.model), config);
  expect(await prompt("hello?")).toBe("end_turn");
  expect(holds(claude.model.doStreamCalls.at(-1))).toEqual([5, 0]);
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
});

test.each([
  ["with thinking, where the text was counted before", { thinks: 2000, reports: true }, ["read 1", ""]],
  ["without, in the first request of the chat", {}, ["", "read 1"]],
])("a server that counts a picture for little leaves dense text as dense as it is: %s", async (_name, counts, [before, beside]) => {
  const server = counting({ window: 60_000, perChar: 1, perPicture: 256, ...counts });
  const config = { models: { "openai-compatible/test": { contextWindow: 60_000, maxOutputTokens: 10_000, seesPictures: true } } };
  const run = await session([], { config, options: keepThinking(server.model) });
  readme(run, 25_000);
  if (before) {
    await run.prompt(before);
  }
  await run.manager.prompt(run.id, { sessionId: run.id, prompt: [...fivePictures(run), { type: "text", text: beside || "Look" }] }, run.client);
  expect(errors(run.log())).toEqual([]);
  // What it holds is more than the window now, and monad has to know that by itself.
  expect(await run.prompt("a".repeat(42_000))).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
});

test("a turn does not end for pictures that take far more than they were taken for, where the server took them", async () => {
  const server = counting({ window: 122_000, perPicture: 12_000 });
  const config = { models: { "openai-compatible/test": { contextWindow: 122_000, maxOutputTokens: 10_000, seesPictures: true } } };
  const run = await session([], { config, options: { model: server.model } });
  readme(run, 15_000);
  const prompt = [...fivePictures(run), { type: "text" as const, text: "read 9" }];
  expect(await run.manager.prompt(run.id, { sessionId: run.id, prompt }, run.client)).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(server.model.doStreamCalls.at(-1))).not.toContain("[output elided");
});

test("a picture that the server refused for its size stays out, whatever a later one is taken for", async () => {
  const server = counting({ window: 60_000, perPicture: (letters) => (letters > 100_000 ? 70_000 : 100) });
  const config = { models: { "openai-compatible/test": { contextWindow: 60_000, maxOutputTokens: 10_000, seesPictures: true } } };
  const run = await session([], { config, options: { model: server.model } });
  const send = (text: string, bytes: number) =>
    run.manager.prompt(run.id, { sessionId: run.id, prompt: [attachmentLink({ ...run.manager.attachments.keep(jpeg(text.slice(0, 1), bytes)), name: "Photo 1.jpg" }), { type: "text", text }] }, run.client);
  await run.prompt("hello");
  expect(await send("large", 200_000)).toMatchObject({ stopReason: "end_turn" });
  // With the size of a picture that nobody counted the chat is near its end, and without it not.
  expect(await send("a".repeat(155_000), 1000)).toMatchObject({ stopReason: "end_turn" });
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  expect(server.model.doStreamCalls.map((request) => textOf(request).split('"type":"file"').length - 1)).toEqual([0, 1, 0, 1, 1]);
});

test("a refusal beside pictures that the model has counted is for the text, so the next message finds room", async () => {
  const server = counting({ window: 60_000, perPicture: 256 });
  const config = { models: { "openai-compatible/test": { contextWindow: 60_000, maxOutputTokens: 10_000, seesPictures: true } } };
  const run = await session([], { config, options: { model: server.model } });
  readme(run, 15_000);
  await run.manager.prompt(run.id, { sessionId: run.id, prompt: [...fivePictures(run), { type: "text", text: "read 8" }] }, run.client);
  expect(await run.prompt(CHINESE.repeat(4000)).then(String, String)).toBe(TOO_LONG);
  expect(await run.prompt("hello?")).toMatchObject({ stopReason: "end_turn" });
});

test("a long message after a turn with much thinking is sent", async () => {
  const claude = counting({ window: 200_000, thinks: 5000 });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 60);
  await run.prompt("read 2");
  expect(await run.prompt("a".repeat(63_000))).toMatchObject({ stopReason: "end_turn" });
  expect(claude.inputs.at(-1)).toBeLessThan(20_000);
});

test.each([25_000, 60_000])("a short chat with a thought of %i tokens moves to a small model, and nothing of it is cut", async (thinks) => {
  const claude = counting({ window: 200_000, thinks });
  const run = await session([], { config: models(200_000, 64_000), options: keepThinking(claude.model) });
  readme(run, 600);
  await run.prompt("read 1");
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, models(32_768, 8192));
  expect(await prompt("hello")).toBe("end_turn");
  expect(JSON.stringify(local.model.doStreamCalls[0]?.prompt)).not.toContain("[output elided");
  expect(await prompt("hello again")).toBe("end_turn");
});

test("a count from the log ends no turn, even when nothing is left to shorten", async () => {
  const claude = counting({ window: 200_000, thinks: 60_000 });
  const run = await session([], { config: models(200_000, 64_000), options: keepThinking(claude.model) });
  await run.prompt("a word ".repeat(4000));
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, models(32_768, 8192));
  expect(await prompt("hello")).toBe("end_turn");
  expect(local.inputs).toEqual([expect.any(Number)]);
});

test("a small model that thinks answers after a restart", async () => {
  const local = () => counting({ window: 8192, thinks: 4000 }).model;
  const settings = models(8192, 4096);
  const run = await session([], { config: settings, options: { model: local() } });
  for (const text of ["one", "two", "three"]) {
    expect(await run.prompt(text)).toMatchObject({ stopReason: "end_turn" });
  }
  const prompt = await goOn(run, { model: local() }, settings);
  expect(await prompt("four")).toBe("end_turn");
  expect(await prompt("five")).toBe("end_turn");
});

test.each([0.6, 1])("at %d tokens a character a chat that a restart made whole again is refused once, and then short enough", async (perChar) => {
  const local = () => counting({ window: 32_768, perChar });
  const settings = models(32_768, 8192);
  const run = await session([], { config: settings, options: { model: local().model } });
  readme(run, 15_000);
  for (let turn = 1; turn <= 10; turn += 1) {
    expect(await run.prompt("read 1")).toMatchObject({ stopReason: "end_turn" });
  }
  const next = local();
  const prompt = await goOn(run, { model: next.model }, settings);
  expect([await prompt("and now?"), await prompt("and now?"), await prompt("and then?")]).toEqual([TOO_LONG, "end_turn", "end_turn"]);
});

test("a text of more than a token a character is as dense as the model counts it", async () => {
  const server = counting({ window: 60_000, perChar: 1.5 });
  const run = await session([], { config: models(60_000, 10_000), options: { model: server.model } });
  readme(run, 3000);
  for (let turn = 1; turn <= 15; turn += 1) {
    expect(await run.prompt("read 1")).toMatchObject({ stopReason: "end_turn" });
  }
  expect(Math.max(...server.inputs)).toBeWithin(40_000, 50_000);
});

/** Each as provider.test.ts has it, with where it comes from. */
const refusals: [string, Refuse, string][] = [
  ["OpenRouter's own code", () => ({ message: "Provider returned error", body: { error: { code: 400, metadata: { error_type: "context_length_exceeded" } } } }), TOO_LONG],
  ["a provider's words behind OpenRouter", (input, window) => ({ message: "Provider returned error", body: { error: { code: 400, metadata: { raw: JSON.stringify({ error: promptTooLong(input, window) }) } } } }), TOO_LONG],
  ["Claude before 4.5", (input, window) => ({ message: `input length and \`max_tokens\` exceed context limit: ${input} + 8192 > ${window}, decrease input length or \`max_tokens\` and try again` }), NO_ROOM],
  ["LM Studio", () => ({ message: "Bad Request", body: { error: "The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input." } }), TOO_LONG],
];
test.each(refusals)("whatever form a refusal as too long has, the next message finds the chat shorter: %s", async (_name, refuse, sentence) => {
  const settings = models(32_768, 8192);
  const run = await session([], { config: settings, options: { model: counting({ window: 32_768, perChar: 0.6 }).model } });
  readme(run, 15_000);
  for (let turn = 1; turn <= 10; turn += 1) {
    await run.prompt("read 1");
  }
  const prompt = await goOn(run, { model: counting({ window: 32_768, perChar: 0.6, refuse }).model }, settings);
  expect([await prompt("and now?"), await prompt("and now?"), await prompt("and then?")]).toEqual([sentence, "end_turn", "end_turn"]);
});

test("a server that says in the middle of an answer that it is too long: the next message finds the chat shorter", async () => {
  // LM Studio's words for it, with a call already made.
  const error = { message: "Reached context length of 7000 tokens with model (arch: x) that does not currently support mid-generation context overflow." };
  const read = () => call("read_file", { path: "README.md" });
  const more = [...read(), finish("tool-calls", {})];
  const failed = [{ type: "error", error } as const, finish("error", {})];
  const run = await session([more, more, more, more, [...read(), ...failed], failed, [...say("ok"), finish("stop", {})]], { config: models(12_000, 1000) });
  readme(run, 3000);
  expect(await run.prompt("go").catch(String)).toBe(TOO_LONG);
  const requests = run.model.doStreamCalls;
  // The turn itself goes on after a whole call as if the server had only failed: a one-shot run sends what it always did.
  expect(textOf(requests[5])).not.toContain("[output elided");
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(requests[6])).toContain("[output elided");
});

/** The outputs are denser than what the turn began with, and what the model thinks is little. */
test.each([
  ["Claude before 4.5, whose answer must fit too", 200_000, 32_000, 32_000],
  ["OpenAI's sizes", 128_000, 8192, 0],
])("outputs that are denser than the turn's beginning are no thinking: %s", async (_name, window, answer, room) => {
  const paid = counting({ window, room, thinks: 300 });
  const run = await session([], { config: models(window, answer), options: keepThinking(paid.model) });
  readme(run, 14_000, CHINESE);
  expect(await run.prompt("read 60 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
  expect(Math.max(...paid.inputs)).toBeGreaterThan(0.8 * (window - answer));
  expect(await run.prompt("go on")).toMatchObject({ stopReason: "end_turn" });
});

test("what the model writes in a dense text is no thinking where the server says how much was", async () => {
  const claude = counting({ window: 200_000, room: 32_000, thinks: 300, reports: true, writes: 9000 });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 14_000, CHINESE);
  expect(await run.prompt("write 15, read 20 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
});

test("where it does not say so, the turn's first count is still the least that a character is", async () => {
  const claude = counting({ window: 200_000, room: 32_000, perChar: 0.5, thinks: 300, writes: 9000, perChinese: 0.5 });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 14_000);
  expect(await run.prompt("write 15, read 20 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
});

test("a request that its thinking made too long says nothing about the text", async () => {
  const claude = counting({ window: 100_000, thinks: 30_000 });
  // The settings have a larger window than the server, so nothing is dropped before it refuses.
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 9000);
  expect(await run.prompt("read 6").catch(String)).toBe(TOO_LONG);
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
});

test("what is cut while thinking makes the count uncertain is whole again at the next message", async () => {
  const claude = counting({ window: 200_000, thinks: 7000 });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 15_000);
  expect(await run.prompt(`read 12\n${CHINESE.repeat(5000)}`)).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(claude.model.doStreamCalls.at(-1))).toContain("[output elided");
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
  expect(claude.inputs.at(-1)).toBeLessThan(0.9 * 168_000);
});

test("nor are they once much thinking has been dropped", async () => {
  const claude = counting({
    window: 200_000,
    room: 32_000,
    thinks: (answer) => {
      if (answer === 8) {
        readme(run, 14_000, CHINESE);
      }
      return answer < 8 ? 28_000 : 300;
    },
  });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 60);
  expect(await run.prompt("read 40 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
});

test("the thinking of all the steps before is no text either: nothing is shortened for it", async () => {
  const claude = counting({ window: 200_000, thinks: (answer) => (answer <= 5 ? 25_000 : 100) });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 15_000);
  expect(await run.prompt("read 14")).toMatchObject({ stopReason: "end_turn" });
  expect(Math.max(...claude.inputs)).toBeGreaterThan(130_000);
  expect(claude.inputs.at(-1)).toBeLessThan(80_000); // It was dropped.
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
});

test("outputs that are lighter than the turn's beginning are not taken for as dense", async () => {
  const claude = counting({ window: 200_000, thinks: 100 });
  const run = await session([], { config: models(200_000, 32_000), options: keepThinking(claude.model) });
  readme(run, 15_000);
  // About 390,000 characters: some 125,000 tokens, or 310,000 if each counted as those of the message do.
  expect(await run.prompt(`read 25\n${CHINESE.repeat(5000)}`)).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
  expect(claude.inputs.at(-1)).toBeWithin(120_000, 150_000);
});

test("what the log's count had shortened is whole again once the model has counted itself", async () => {
  const claude = counting({ window: 200_000, thinks: 20_000 });
  const run = await session([], { config: models(200_000, 64_000), options: keepThinking(claude.model) });
  readme(run, 3000);
  await run.prompt("read 10");
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, models(32_768, 8192));
  const requests = local.model.doStreamCalls;
  expect(await prompt("read 1")).toBe("end_turn");
  expect(textOf(requests[0])).toContain("[output elided");
  expect(requests[1]?.prompt.slice(0, -2)).toEqual(requests[0]?.prompt as never); // Not within a turn.
  expect(await prompt("and now?")).toBe("end_turn");
  expect(textOf(requests[2])).not.toContain("[output elided");
  expect(local.inputs.at(-1)).toBeLessThan(0.9 * 24_576);
  // What the model's own count shortens stays so, which keeps what the server has read.
  readme(run, 15_000);
  await prompt("read 6");
  await prompt("and then?");
  const [last, before] = [requests.at(-1)?.prompt, requests.at(-2)?.prompt];
  expect(textOf(requests.at(-1))).toContain("[output elided");
  expect(last?.slice(0, before?.length)).toEqual(before as never);
});

test("a server that counts nothing: what the log's count had shortened stays so", async () => {
  const claude = counting({ window: 200_000, thinks: 2000 });
  const run = await session([], { config: models(200_000, 64_000), options: keepThinking(claude.model) });
  readme(run, 3000);
  await run.prompt("read 10");
  const local = scriptedModel(Array(2).fill([...say("ok"), finish("stop", {})]));
  const prompt = await goOn(run, { model: local }, models(32_768, 8192));
  await prompt("hello");
  await prompt("a word ".repeat(500));
  const [first, second] = local.doStreamCalls;
  expect(textOf(first)).toContain("[output elided");
  expect(second?.prompt.slice(0, first?.prompt.length)).toEqual(first?.prompt as never);
});

test("the answers that the log's count had cut are whole again too", async () => {
  const answer = "a word ".repeat(1000);
  const claude = scriptedModel(Array(8).fill([...say(answer), finish("stop", { input: 100_000, output: 1000 })]));
  const run = await session([], { config: models(200_000, 64_000), options: { model: claude } });
  for (let turn = 1; turn <= 8; turn += 1) {
    await run.prompt("tell me");
  }
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, models(32_768, 8192));
  expect([await prompt("hello"), await prompt("and now?")]).toEqual(["end_turn", "end_turn"]);
  const whole = local.model.doStreamCalls.map((request) => textOf(request).split(answer).length - 1);
  expect(whole).toEqual([0, 8]);
});

test("a refusal takes half of the chat, where that much can go, so the next one is short enough", async () => {
  // Two dense outputs and dense answers, which are cut to half their length again and again until the request fits.
  const model = scriptedModel([
    ...Array(2).fill([...call("read_file", { path: "README.md" }), finish("tool-calls", { input: 5000, output: 10 })]),
    ...Array(8).fill([...say(CHINESE.repeat(800)), finish("stop", { input: 10_000, output: 1000 })]),
  ]);
  const run = await session([], { config: models(200_000, 32_000), options: { model } });
  readme(run, 15_000, CHINESE);
  for (let turn = 1; turn <= 8; turn += 1) {
    await run.prompt("tell me");
  }
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, models(32_768, 8192));
  const endings = [];
  for (let turn = 1; turn <= 5; turn += 1) {
    endings.push(await prompt("and now?"));
  }
  expect(endings).toEqual([TOO_LONG, ...Array(4).fill("end_turn")]);
});

test("so is a chat whose server has a much smaller window than the settings say", async () => {
  const local = counting({ window: 4096, perChar: 0.3 });
  const run = await session([], { config: models(32_768, 8192), options: { model: local.model } });
  readme(run, 3000);
  const endings = [];
  for (let turn = 1; turn <= 12; turn += 1) {
    endings.push(await run.prompt("read 1").then(({ stopReason }) => stopReason, String));
  }
  const refused = endings.map((ending) => ending === TOO_LONG);
  expect(refused).toContain(true);
  expect(refused.some((isRefused, turn) => isRefused && refused[turn + 1])).toBe(false);
});

test.each([
  ["", 15_000, "read 2"],
  [", also where most of it cannot be cut", 9000, "a".repeat(40_000)],
])("what a refusal had shortened stays so, or the whole chat would be refused at every second message%s", async (_name, dense, light) => {
  const settings = models(32_768, 8192);
  // The other model counts a Chinese character like any other, so its count says nothing about this one's.
  const run = await session([], { config: settings, options: { model: counting({ window: 200_000, perChinese: 0.25 }).model } });
  readme(run, dense, CHINESE);
  await run.prompt("read 3");
  readme(run, 15_000);
  await run.prompt(light);
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, { model: local.model }, settings);
  const endings = [];
  for (let turn = 1; turn <= 6; turn += 1) {
    endings.push(await prompt("and now?"));
  }
  expect(endings).toEqual([TOO_LONG, ...Array(5).fill("end_turn")]);
});

test("a dense message does not end the chat for a light one behind it", async () => {
  const local = counting({ window: 32_768 });
  const run = await session([], { config: models(32_768, 8192), options: { model: local.model } });
  readme(run, 3000);
  await run.prompt("read 1");
  expect(await run.prompt(CHINESE.repeat(1600))).toMatchObject({ stopReason: "end_turn" });
  // Some 23,000 tokens in all, and about 40,000 if each character counted as those of the message before do.
  expect(await run.prompt("a line of a log\n".repeat(2100))).toMatchObject({ stopReason: "end_turn" });
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
  expect(textOf(local.model.doStreamCalls.at(-1))).not.toContain("[output elided"); // It was for that number alone.
});

test("a chat that is too long gets the server's own word at every message, and shorter ones an answer", async () => {
  const local = counting({ window: 32_768 });
  const run = await session([], { config: models(32_768, 8192), options: { model: local.model } });
  await run.prompt(CHINESE.repeat(2500));
  const long = CHINESE.repeat(2000);
  const endings = [];
  for (const text of [long, "and now?", "and then?"]) {
    endings.push(await run.prompt(text).catch(String));
  }
  expect(endings).toEqual([TOO_LONG, TOO_LONG, TOO_LONG]);
  expect(local.inputs).toHaveLength(4);
});
