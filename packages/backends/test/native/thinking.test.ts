import { afterEach, describe, expect, type Mock, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError } from "ai";
import { keepThinking } from "../../src/native/thinking.ts";
import { divert, startClaude, startGateway, startOpenAI, type StrictServer } from "../fixtures/strict-servers.ts";
import { SECRET } from "./helpers.ts";
import { call, cleanUpDaemons, errors, finish, type Part, type Script, say, scriptedModel, session, type Setup } from "./scripted.ts";

/**
 * What a model thought in the running turn goes back to it, and nowhere else (decision record 0011). The servers refuse
 * what the real ones refuse by their documentation. Google's own address is one of the compatible ones, which get
 * nothing new, so for it the wrapper is put around the SDK's model here.
 */

setDefaultTimeout(60_000);

let server: StrictServer;
let diverted: Mock<typeof fetch> | undefined;
afterEach(async () => {
  diverted?.mockRestore();
  diverted = undefined;
  await cleanUpDaemons();
  server?.stop();
});

type Form = "claude" | "openai" | "gemini" | "openrouter";
const FORMS: Form[] = ["claude", "openai", "gemini", "openrouter"];
/** How many marks a step with calls has. */
const PER_STEP = { claude: 3, openai: 2, gemini: 1, openrouter: 4 };

/** A session on a server of this form, with a file to read. */
async function at(form: Form, model: object = {}, text = "the readme\n") {
  let setup: Setup;
  if (form !== "gemini") {
    server = form === "claude" ? startClaude() : form === "openai" ? startOpenAI() : startGateway(form);
    diverted = divert({ "https://api.anthropic.com": server, "https://api.openai.com": server, "https://openrouter.ai": server });
    const name = { claude: "anthropic/x", openai: "openai/x", openrouter: "openrouter/anthropic/x" }[form];
    const config = { providers: { [name.split("/", 1)[0] as string]: { apiKey: "sk-test-0123456789" } }, models: { [name]: model } };
    setup = { backend: `native:${name}`, config, options: { model: undefined } };
  } else {
    server = startGateway(form);
    const { chatModel } = createOpenAICompatible({ name: "local", baseURL: `${server.url}/v1`, includeUsage: true });
    const backend = `native:openai-compatible/x@${server.url}/v1`;
    setup = { backend, config: { models: { "openai-compatible/x": model } }, options: keepThinking(chatModel("x")) };
  }
  const run = await session([], setup);
  writeFileSync(join(run.cwd, "README.md"), text);
  return run;
}

/** The marks of the server in each request, in the order in which they stand there. */
const marksIn = ({ requests, marks }: StrictServer) =>
  requests.map(({ raw }) => marks.filter((mark) => raw.includes(mark)).sort((a, b) => raw.indexOf(a) - raw.indexOf(b)));

describe.each(FORMS)("%s", (form) => {
  test("what it thought comes back in the running turn, whole and in its order, and in no later one", async () => {
    const run = await at(form);
    expect(await run.prompt("read both twice").catch(String)).toMatchObject({ stopReason: "end_turn" });
    const [one, two] = [server.marks.slice(0, PER_STEP[form]), server.marks.slice(0, 2 * PER_STEP[form])];
    expect(marksIn(server)).toEqual([[], one, two]);
    expect(await run.prompt("read again").catch(String)).toMatchObject({ stopReason: "end_turn" });
    expect(marksIn(server)[3]).toEqual([]);
    expect(marksIn(server)[4]?.length).toBe(one.length);
    expect([server.refusals, errors(run.log())]).toEqual([[], []]);
    // The log has the thought itself, as before, and no mark.
    const log = JSON.stringify(run.log());
    expect(server.marks.filter((mark) => log.includes(mark))).toEqual([]);
  });

  test("a turn without a call: nothing of it is in the next one", async () => {
    const run = await at(form);
    await run.prompt("hello");
    await run.prompt("hello again");
    expect([marksIn(server), server.refusals]).toEqual([[[], []], []]);
  });
});

test.each(["claude", "openai", "openrouter"] as const)("%s: a result shortened in the turn, and all before it is dropped", async (form) => {
  const run = await at(form, { contextWindow: 32_768 }, `${"0123456789".repeat(9)}\n`.repeat(200));
  expect(await run.prompt("read 8 times").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect([server.refusals, server.requests.length]).toEqual([[], 9]);
  const counts = server.requests.map(({ raw }) => raw.match(/\[output elided/g)?.length ?? 0);
  const shortened = counts.flatMap((count, index) => (index > 0 && count !== counts[index - 1] ? [index] : []));
  expect(shortened.length).toBeGreaterThan(0);
  for (const [index, marks] of marksIn(server).entries()) {
    expect([index, marks.length > 0]).toEqual([index, index > 0 && !shortened.includes(index)]);
  }
});

test("OpenAI: the owner had it store the answers, and what it thought is named by its id", async () => {
  const run = await at("openai", { providerOptions: { store: true } });
  expect(await run.prompt("read twice").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(server.refusals).toEqual([]);
  expect(server.requests[1]?.body.input.slice(2).map(({ type }: { type: string }) => type)).toEqual([
    ...Array(3).fill("item_reference"), // Two thoughts and the text between them.
    "function_call",
    "function_call_output",
  ]);
});

test.each(["claude", "openai"] as const)("%s: what it thought before a text of blanks comes back too", async (form) => {
  const run = await at(form);
  expect(await run.prompt("read quietly twice").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(marksIn(server).map(({ length }) => length)).toEqual([0, PER_STEP[form], 2 * PER_STEP[form]]);
  expect(server.refusals).toEqual([]);
});

test("a gateway behind a company's name gets nothing of it", async () => {
  server = startClaude();
  const config = { providers: { anthropic: { apiKey: "sk-test-0123456789", baseURL: `${server.url}/v1` } } };
  const run = await session([], { backend: "native:anthropic/x", config, options: { model: undefined } });
  writeFileSync(join(run.cwd, "README.md"), "the readme\n");
  await run.prompt("read twice");
  expect([marksIn(server), server.refusals]).toEqual([[[], [], []], []]);
});

test("Claude: its thinking counts for no more than it is, also where the model is asked over the wire", async () => {
  const read = (path: string) => ({ name: "read_file", input: { path } });
  server = startClaude({
    thinks: 10_000,
    step: (_name, _said, { length }) =>
      length === 0 ? { text: "One first.", calls: [read("small.txt")] } : length === 1 ? { text: "Now all.", calls: Array(6).fill(read("large.txt")) } : { text: "done", calls: [] },
  });
  diverted = divert({ "https://api.anthropic.com": server });
  const config = { providers: { anthropic: { apiKey: "sk-test-0123456789" } }, models: { "anthropic/x": { contextWindow: 200_000, maxOutputTokens: 32_000 } } };
  const run = await session([], { backend: "native:anthropic/x", config, options: { model: undefined } });
  writeFileSync(join(run.cwd, "small.txt"), "small\n");
  writeFileSync(join(run.cwd, "large.txt"), `${"0123456789".repeat(9)}\n`.repeat(170));
  expect(await run.prompt("go").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect([server.requests.length, server.refusals, errors(run.log())]).toEqual([3, [], []]);
  // All of it was there at the last request, in full: about 50,000 of 200,000 tokens.
  expect(server.requests[2]?.raw).not.toContain("[output elided");
  expect(marksIn(server)[2]?.length).toBe(2 * PER_STEP.claude);
});

describe("which steps are kept", () => {
  const thought = (text: string): Part[] => [
    { type: "reasoning-start", id: "r" },
    { type: "reasoning-delta", id: "r", delta: text },
    { type: "reasoning-delta", id: "r", delta: "", providerMetadata: { anthropic: { signature: `sign-${text}` } } },
    { type: "reasoning-end", id: "r" },
  ];
  const step = (text: string, ...more: Part[]): Part[] => [...thought(text), ...more, ...call("shell", { command: "true" }), finish("tool-calls")];
  const DONE = [...say("done"), finish()];

  /** The thoughts in each request of a turn on these scripts, and the content of the last step in the last one. */
  async function thoughts(scripts: Script[]) {
    const model = scriptedModel(scripts);
    const config = { providers: { anthropic: { apiKey: SECRET } } };
    const run = await session([], { config, options: keepThinking(model) });
    await run.prompt("go");
    const prompts = model.doStreamCalls.map(({ prompt }) => prompt);
    const said = (prompt: (typeof prompts)[number] = []) =>
      prompt.flatMap(({ role, content }) => (role === "assistant" ? content : []));
    const kept = prompts.map((prompt) => said(prompt).flatMap((part) => (part.type === "reasoning" ? [part.text] : [])));
    return { kept, said: said(prompts.at(-1)), results: prompts.at(-1)?.filter(({ role }) => role === "tool"), log: run.log() };
  }

  test("a request that is sent again after an error has them too", async () => {
    let failed = false;
    const once: Script = () => {
      if (failed) return DONE;
      failed = true;
      throw new APICallError({ message: "overloaded", url: "x", requestBodyValues: {}, statusCode: 529, isRetryable: true });
    };
    expect((await thoughts([step("a"), once, once])).kept).toEqual([[], ["a"], ["a"]]);
  });

  test("a step whose answer failed ends it for all before it, and the next one begins anew", async () => {
    const failing = [...step("b").slice(0, -1), { type: "error", error: "down" } as const, finish("tool-calls")];
    expect((await thoughts([step("a"), failing, step("c"), DONE])).kept).toEqual([[], ["a"], [], ["c"]]);
    const cutOff = [...step("b").slice(0, -1), finish("interrupted")];
    expect((await thoughts([step("a"), cutOff, step("c"), DONE])).kept).toEqual([[], ["a"], [], ["c"]]);
  });

  test.each(["length", "stop"] as const)("a step with a whole call that ended with %s is one like the others", async (reason) => {
    const ended = [...step("b").slice(0, -1), finish(reason)];
    expect((await thoughts([step("a"), ended, DONE])).kept).toEqual([[], ["a"], ["a", "b"]]);
  });

  test("two calls under one id cannot be told apart: all is dropped, and the calls keep the loop's ids", async () => {
    const twice = [...thought("a"), ...call("shell", { command: "echo 1" }, "same"), ...call("shell", { command: "echo 2" }, "same"), finish("tool-calls")];
    const { kept, said } = await thoughts([twice, DONE]);
    expect(kept).toEqual([[], []]);
    expect(said).toMatchObject([{ input: { command: "echo 1" } }, { input: { command: "echo 2" } }]);
    expect(new Set(said.map((part) => "toolCallId" in part && part.toolCallId)).size).toBe(2);
  });

  test("a text that the loop changed: all is dropped, and the change stands", async () => {
    const { kept, said } = await thoughts([step("a", ...say(`the key is ${SECRET}`)), DONE]);
    expect(kept).toEqual([[], []]);
    expect(said).toMatchObject([{ type: "text", text: "the key is [redacted]" }, { type: "tool-call" }]);
  });

  test("a text of blanks is left out, and so is thinking that came without a mark", async () => {
    const plain: Part[] = [{ type: "reasoning-start", id: "p" }, { type: "reasoning-delta", id: "p", delta: "plain" }, { type: "reasoning-end", id: "p" }];
    const { said, results } = await thoughts([[...plain, ...step("a", ...say("\n\n"))], DONE]);
    expect(said).toMatchObject([{ type: "reasoning", text: "a" }, { type: "tool-call", toolName: "shell", input: { command: "true" } }]);
    const [, asked] = said as { toolCallId: string }[];
    expect(results).toMatchObject([{ content: [{ toolCallId: asked?.toolCallId, output: { type: "text" } }] }]);
  });
});
