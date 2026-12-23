import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { APICallError } from "ai";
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
  /** Tokens of thinking in each answer, or in the first, the second and so on. */
  thinks?: number | ((answer: number) => number);
  /** Tokens for the answer that are refused too when they do not fit with the request. */
  room?: number;
  refuse?: Refuse;
}
/** A model that reads README.md `reads` times in a turn whose message says so ("read 3", "read 3 by 4"), and then answers. */
function counting({ window, perChar = 0.25, perChinese = 0.8, thinks = 0, room = 0, refuse = promptTooLong }: Counting) {
  const inputs: number[] = [];
  const thinkingOf = typeof thinks === "number" ? () => thinks : thinks;
  const step: Script = ({ prompt, tools }: Request) => {
    const blocks = prompt.flatMap(({ content }) => (typeof content === "string" ? [] : content as { type: string; providerOptions?: { anthropic: { signature: string } } }[]));
    const thoughts = blocks.filter(({ type }) => type === "reasoning");
    const text = JSON.stringify([prompt, tools]);
    const chars = text.length - JSON.stringify(thoughts).length;
    const input = Math.ceil(perChar * chars + (perChinese - perChar) * chineseIn(text)) + thoughts.reduce((sum, { providerOptions }) => sum + Number(providerOptions?.anthropic.signature), 0);
    inputs.push(input);
    if (input + room > window) {
      const { message, body } = refuse(input, window);
      const responseBody = body && JSON.stringify(body);
      throw new APICallError({ message, url: "http://127.0.0.1:9/v1", requestBodyValues: {}, statusCode: 400, responseBody });
    }
    const turn = prompt.slice(prompt.findLastIndex(({ role }) => role === "user"));
    const [said] = (turn[0]?.content ?? []) as { text: string }[];
    const [, reads = 0, atOnce = 1] = /^read (\d+)(?: by (\d+))?/.exec(said?.text ?? "")?.map(Number) ?? [];
    const goesOn = turn.filter(({ role }) => role === "tool").length < reads;
    const tokens = thinkingOf(inputs.length);
    const thought: Part[] = [
      { type: "reasoning-start", id: "r" }, // Hidden, as Claude's is by default: its length is only in the count.
      { type: "reasoning-end", id: "r", providerMetadata: { anthropic: { signature: `${tokens}` } } },
    ];
    const parts = goesOn ? Array.from({ length: atOnce || 1 }, () => call("read_file", { path: "README.md" })).flat() : say("ok");
    return [...(tokens > 0 ? thought : []), ...parts, finish(goesOn ? "tool-calls" : "stop", { input, output: tokens + 10 })];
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

/** The chat goes on in a new monadd, on a model with these settings. */
async function goOn(run: Awaited<ReturnType<typeof session>>, model: NonNullable<Setup["options"]>["model"], config: object) {
  await run.manager.shutdown();
  const next = daemon([], { store: run.store, root: run.root, config, options: { model } });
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
  const run = await session([], { config: settings, options: { model: keepThinking(claude.model) } });
  readme(run, 600);
  expect(await run.prompt(`read ${steps}`)).toMatchObject({ stopReason: "end_turn" });
  expect(Math.max(...claude.inputs)).toBeWithin(100_000, 168_000); // It had its thinking as long as there was room.
  expect(await run.prompt("go on")).toMatchObject({ stopReason: "end_turn" });
  const prompt = await goOn(run, keepThinking(claude.model), settings);
  expect(await prompt("hello?")).toBe("end_turn");
  expect(errors(run.log())).toEqual([]);
  expect(JSON.stringify(claude.model.doStreamCalls.map((sent) => sent.prompt))).not.toContain("[output elided");
});

test("a long message after a turn with much thinking is sent", async () => {
  const claude = counting({ window: 200_000, thinks: 5000 });
  const run = await session([], { config: models(200_000, 32_000), options: { model: keepThinking(claude.model) } });
  readme(run, 60);
  await run.prompt("read 2");
  expect(await run.prompt("a".repeat(63_000))).toMatchObject({ stopReason: "end_turn" });
  expect(claude.inputs.at(-1)).toBeLessThan(20_000);
});

test.each([25_000, 60_000])("a short chat with a thought of %i tokens moves to a small model, and nothing of it is cut", async (thinks) => {
  const claude = counting({ window: 200_000, thinks });
  const run = await session([], { config: models(200_000, 64_000), options: { model: keepThinking(claude.model) } });
  readme(run, 600);
  await run.prompt("read 1");
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, local.model, models(32_768, 8192));
  expect(await prompt("hello")).toBe("end_turn");
  expect(JSON.stringify(local.model.doStreamCalls[0]?.prompt)).not.toContain("[output elided");
  expect(await prompt("hello again")).toBe("end_turn");
});

test("a count from the log ends no turn, even when nothing is left to shorten", async () => {
  const claude = counting({ window: 200_000, thinks: 60_000 });
  const run = await session([], { config: models(200_000, 64_000), options: { model: keepThinking(claude.model) } });
  await run.prompt("a word ".repeat(4000));
  const local = counting({ window: 32_768 });
  const prompt = await goOn(run, local.model, models(32_768, 8192));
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
  const prompt = await goOn(run, local(), settings);
  expect(await prompt("four")).toBe("end_turn");
  expect(await prompt("five")).toBe("end_turn");
});

test.each([
  [0.6, 1],
  [1, 2],
])("at %d tokens a character a chat that a restart made whole again is refused %i times, and then short enough", async (perChar, times) => {
  const local = () => counting({ window: 32_768, perChar });
  const settings = models(32_768, 8192);
  const run = await session([], { config: settings, options: { model: local().model } });
  readme(run, 15_000);
  for (let turn = 1; turn <= 10; turn += 1) {
    expect(await run.prompt("read 1")).toMatchObject({ stopReason: "end_turn" });
  }
  const next = local();
  const prompt = await goOn(run, next.model, settings);
  for (let refused = 0; refused < times; refused += 1) {
    expect(await prompt("and now?")).toBe(TOO_LONG);
  }
  expect([await prompt("and now?"), await prompt("and then?")]).toEqual(["end_turn", "end_turn"]);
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
  const prompt = await goOn(run, counting({ window: 32_768, perChar: 0.6, refuse }).model, settings);
  expect([await prompt("and now?"), await prompt("and now?"), await prompt("and then?")]).toEqual([sentence, "end_turn", "end_turn"]);
});

/** The outputs are denser than what the turn began with, and what the model thinks is little. */
test.each([
  ["Claude before 4.5, whose answer must fit too", 200_000, 32_000, 32_000],
  ["OpenAI's sizes", 128_000, 8192, 0],
])("outputs that are denser than the turn's beginning are no thinking: %s", async (_name, window, answer, room) => {
  const paid = counting({ window, room, thinks: 300 });
  const run = await session([], { config: models(window, answer), options: { model: keepThinking(paid.model) } });
  readme(run, 14_000, CHINESE);
  expect(await run.prompt("read 60 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
  expect(Math.max(...paid.inputs)).toBeGreaterThan(0.8 * (window - answer));
  expect(await run.prompt("go on")).toMatchObject({ stopReason: "end_turn" });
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
  const run = await session([], { config: models(200_000, 32_000), options: { model: keepThinking(claude.model) } });
  readme(run, 60);
  expect(await run.prompt("read 40 by 3").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(errors(run.log())).toEqual([]);
});

test("the thinking of all the steps before is no text either: nothing is shortened for it", async () => {
  const claude = counting({ window: 200_000, thinks: (answer) => (answer <= 5 ? 25_000 : 100) });
  const run = await session([], { config: models(200_000, 32_000), options: { model: keepThinking(claude.model) } });
  readme(run, 15_000);
  expect(await run.prompt("read 14")).toMatchObject({ stopReason: "end_turn" });
  expect(Math.max(...claude.inputs)).toBeGreaterThan(130_000);
  expect(claude.inputs.at(-1)).toBeLessThan(80_000); // It was dropped.
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
});

test("outputs that are lighter than the turn's beginning are not taken for as dense", async () => {
  const claude = counting({ window: 200_000, thinks: 100 });
  const run = await session([], { config: models(200_000, 32_000), options: { model: keepThinking(claude.model) } });
  readme(run, 15_000);
  // About 390,000 characters: some 125,000 tokens, or 310,000 if each counted as those of the message do.
  expect(await run.prompt(`read 25\n${CHINESE.repeat(5000)}`)).toMatchObject({ stopReason: "end_turn" });
  expect(textOf(claude.model.doStreamCalls.at(-1))).not.toContain("[output elided");
  expect(claude.inputs.at(-1)).toBeWithin(120_000, 150_000);
});
