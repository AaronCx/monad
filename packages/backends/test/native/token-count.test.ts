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

interface Counting {
  window: number;
  perChar?: number;
  /** Tokens of thinking in each answer. */
  thinks?: number;
}
/** A model that reads README.md `reads` times in a turn whose message says so ("read 3"), and then answers. */
function counting({ window, perChar = 0.25, thinks = 0 }: Counting) {
  const inputs: number[] = [];
  const step: Script = ({ prompt, tools }: Request) => {
    const blocks = prompt.flatMap(({ content }) => (typeof content === "string" ? [] : content as { type: string; text?: string }[]));
    const thoughts = blocks.filter(({ type }) => type === "reasoning");
    const chars = JSON.stringify([prompt, tools]).length - JSON.stringify(thoughts).length;
    const input = Math.ceil(perChar * chars) + thinks * thoughts.length;
    inputs.push(input);
    if (input > window) {
      const message = `prompt is too long: ${input} tokens > ${window} maximum`;
      throw new APICallError({ message, url: "http://127.0.0.1:9/v1", requestBodyValues: {}, statusCode: 400 });
    }
    const turn = prompt.slice(prompt.findLastIndex(({ role }) => role === "user"));
    const [said] = (turn[0]?.content ?? []) as { text: string }[];
    const reads = Number(/^read (\d+)/.exec(said?.text ?? "")?.[1] ?? 0);
    const goesOn = turn.filter(({ role }) => role === "tool").length < reads;
    const thought: Part[] = [
      { type: "reasoning-start", id: "r" }, // Hidden, as Claude's is by default: its length is only in the count.
      { type: "reasoning-end", id: "r", providerMetadata: { anthropic: { signature: "sign" } } },
    ];
    const parts = goesOn ? call("read_file", { path: "README.md" }) : say("ok");
    return [...(thinks > 0 ? thought : []), ...parts, finish(goesOn ? "tool-calls" : "stop", { input, output: thinks + 10 })];
  };
  return { inputs, model: scriptedModel(Array(200).fill(step)) };
}

const models = (contextWindow: number, maxOutputTokens: number) => ({
  models: { "openai-compatible/test": { contextWindow, maxOutputTokens } },
});
const readme = (run: { cwd: string }, characters: number) =>
  writeFileSync(join(run.cwd, "README.md"), `${"0123456789".repeat(9)}\n`.repeat(Math.ceil(characters / 91)));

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
  const TOO_LONG = "Error: This chat no longer fits this model. Choose a model with more room.";
  for (let refused = 0; refused < times; refused += 1) {
    expect(await prompt("and now?")).toBe(TOO_LONG);
  }
  expect([await prompt("and now?"), await prompt("and then?")]).toEqual(["end_turn", "end_turn"]);
});
