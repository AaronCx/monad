import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { APICallError } from "ai";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import { SECRET } from "./helpers.ts";
import { cleanUpServers, LLAMA, llama, LM, lmStudio, on, started, VLLM, vllm } from "./model-servers.ts";
import { call, errors, finish, type Part, type Request, restart, results, type Script, say, session, type Setup, shape, think, updateOf } from "./scripted.ts";

/**
 * An answer that ends at the output limit before any call (decision record 0011, "After a cut answer"): where the server is known to go on
 * from an answer that was begun for the model, the next request has the cut one at its end. Everywhere else the turn ends.
 */

afterEach(cleanUpServers);

const GOES_ON: Setup = { config: { models: { "openai-compatible/test": { continuesAnswers: true } } } };
/** The same with 6,000 tokens beside the longest answer. */
const SMALL = { models: { "openai-compatible/test": { contextWindow: 9000, maxOutputTokens: 3000, continuesAnswers: true } } };
const write = (path: string) => [...call("write_file", { path, content: "x" }), finish("tool-calls")];
const cut = (...parts: Part[][]): Part[] => [...parts.flat(), finish("length", { input: 100, output: 50 })];
const done = [...say("done"), finish()];
/** What a request says to the model, and all else that it has but for what stops it. */
const sent = (request: Request | undefined) => request?.prompt ?? [];
const rest = ({ prompt: _, abortSignal: __, ...others }: Request) => others;
const begun = (text: string, thought?: string) => ({
  role: "assistant",
  content: [...(thought === undefined ? [] : [{ type: "reasoning", text: thought }]), { type: "text", text }],
});
type Run = Awaited<ReturnType<typeof session>>;
/** The words of the log, by message. */
const said = (run: Pick<Run, "log">, kind = "agent_message_chunk") => {
  const texts = new Map<string, string>();
  for (const update of run.log().filter(({ kind }) => kind === "update").map(updateOf)) {
    if (update.sessionUpdate === kind) {
      const { messageId, content } = update as { messageId: string; content: { text: string } };
      texts.set(messageId, (texts.get(messageId) ?? "") + content.text);
    }
  }
  return [...texts.values()];
};
const asked = (run: Run) => run.model.doStreamCalls;
const refusal = (statusCode: number) => (): never => {
  throw new APICallError({ message: "no", url: "http://127.0.0.1:9/v1", requestBodyValues: {}, statusCode, isRetryable: false });
};

test("the next request is the same one, and behind it the thought and the first words; the model goes on behind these", async () => {
  const run = await session([write("a.txt"), cut(think("A long ", "plan")), [...say(" write", " it."), ...write("b.txt")], done], GOES_ON);
  expect((await run.prompt("go")).stopReason).toBe("end_turn");
  expect(results(run.log())).toEqual(["wrote 1 bytes to a.txt (created)", "wrote 1 bytes to b.txt (created)"]);
  const [, before, next, last] = asked(run) as Request[];
  expect(sent(next)).toEqual([...sent(before), expect.objectContaining(begun("Let me", "A long plan"))]);
  expect(rest(next as Request)).toEqual(rest(before as Request));
  // One whole answer: in the log, and so on every screen, and in what follows. The thought was in that one request.
  expect(said(run)).toEqual(["Let me write it.", "done"]);
  expect(sent(last).slice(sent(before).length)).toMatchObject([
    { role: "assistant", content: [{ type: "text", text: "Let me write it." }, { type: "tool-call", input: { path: "b.txt" } }] },
    { role: "tool" },
  ]);
  expect(JSON.stringify(sent(last))).not.toContain("plan");
  expect(run.stats.at(-1)).toMatchObject({ steps: 4, stop: "end_turn", inputTokens: 400, outputTokens: 80, cut: { answers: 1, first: { input: 200, output: 60 } } });
  // Neither a later turn has it, nor anything on the disk but the thoughts of the log.
  const again = await restart(run, [done]);
  await again.prompt("and now?");
  expect(JSON.stringify(sent(again.model.doStreamCalls[0]))).not.toContain("plan");
  const other = run.log().filter((event) => event.kind !== "update" || updateOf(event).sessionUpdate !== "agent_thought_chunk");
  expect(JSON.stringify(other)).not.toContain("plan");
});

test("a rebuild from the log equals what the loop built", async () => {
  const run = await session([write("a.txt"), cut(think("plan")), cut(say(" look")), [...say(" at it."), ...write("b.txt")], done], GOES_ON);
  await run.prompt("go");
  const live = sent(asked(run)[4]);
  expect(live.at(-2)).toMatchObject({ content: [{ text: "Let me look at it." }, { type: "tool-call" }] });
  const next = await restart(run, [done]);
  await next.prompt("and now?");
  expect(sent(next.model.doStreamCalls[0]).slice(0, live.length)).toEqual(live);
});

test("one that is cut in its text goes on in it, without other words", async () => {
  const run = await session([cut(think("short"), say("I will")), [...say(" stop."), finish()], cut(say("No thought")), [...say(" here."), finish()]], GOES_ON);
  await run.prompt("go");
  await run.prompt("go");
  expect(sent(asked(run)[1]).at(-1)).toMatchObject(begun("I will", "short"));
  expect(sent(asked(run)[3]).at(-1)).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ type: "text", text: "No thought" })]) });
  expect(said(run)).toEqual(["I will stop.", "No thought here."]);
});

test("three times in a row, with one message at the end each time; the fourth ends the turn, and a call begins the count anew", async () => {
  const cuts = [cut(think("plan")), cut(say(" read")), cut(say(" the")), cut(say(" file"))];
  const run = await session(cuts, GOES_ON);
  expect((await run.prompt("go")).stopReason).toBe("max_tokens");
  const [first, ...others] = asked(run);
  expect(others.map((request) => sent(request))).toEqual(
    ["Let me", "Let me read", "Let me read the"].map((text) => [...sent(first), expect.objectContaining(begun(text, "plan"))]),
  );
  expect(said(run)).toEqual(["Let me read the file"]);
  expect(run.stats.at(-1)).toMatchObject({ steps: 4, stop: "max_tokens", cut: { answers: 4, first: { input: 100, output: 50 } } });
  expect(errors(run.log())).toEqual([]);

  const called = await session([...cuts.slice(0, 3), write("a.txt"), ...cuts], GOES_ON);
  expect((await called.prompt("go")).stopReason).toBe("max_tokens");
  expect(called.stats.at(-1)).toMatchObject({ steps: 8, cut: { answers: 7 } });
});

test("the thoughts of an answer that thinks again join those that it began with", async () => {
  const run = await session([cut(think("one")), cut(say(" go"), think(" two")), done], GOES_ON);
  await run.prompt("go");
  expect(sent(asked(run)[2]).at(-1)).toMatchObject(begun("Let me go", "one two"));
});

test("a server that begins a new answer in place of going on is not asked to go on again, and the first words are not in the log", async () => {
  // As llama.cpp with --no-prefill-assistant: behind the begun answer the model thinks anew.
  const run = await session([cut(think("one")), cut(think("Two"), say("I look"))], GOES_ON);
  expect((await run.prompt("go")).stopReason).toBe("max_tokens");
  expect([asked(run).length, said(run)]).toEqual([2, ["I look"]]);
  const ends = await session([cut(think("one")), [...think("Two"), ...say("Done."), finish()]], GOES_ON);
  expect([(await ends.prompt("go")).stopReason, said(ends)]).toEqual(["end_turn", ["Done."]]);
});

test.each<[string, string[], string]>([
  ["1. one\n", ["\n2", ". two"], "1. one\n2. two"],
  ["1. one\n\n", ["\n", "\n2. two"], "1. one\n\n2. two"],
  ["1. one\n\n\n", ["\n\n2. two"], "1. one\n\n\n2. two"],
  // The model's own ones stay, and so does all of a server that sends nothing twice.
  ["1. one\n", ["\n\n2. two"], "1. one\n\n2. two"],
  ["1. one\n\n\n", ["\n\n\n2. two"], "1. one\n\n\n\n2. two"],
  ["1. one", ["\n2. two\n", "\n3. three"], "1. one\n2. two\n\n3. three"],
  ["1. one\n", ["2. two\n", "\n3. three"], "1. one\n2. two\n\n3. three"],
])("line breaks at the end of %j that the server sends once more are there once", async (text, more, whole) => {
  const run = await session([cut(say(text)), [...say(...more), finish()]], GOES_ON);
  await run.prompt("go");
  expect(said(run)).toEqual([whole]);
});

test("where the model has nothing to say behind the first words, the turn ends as cut, and not as done", async () => {
  for (const nothing of [[], say("\n"), think("hm")]) {
    const run = await session([cut(think("plan")), [...nothing, finish()]], GOES_ON);
    expect((await run.prompt("go")).stopReason).toBe("max_tokens");
    expect(run.stats.at(-1)).toMatchObject({ steps: 2, stop: "max_tokens", inputTokens: 200, outputTokens: 60, cut: { answers: 1 } });
  }
  // Behind a text of its own that is a real end.
  const whole = await session([cut(say("It is done.")), [finish()]], GOES_ON);
  expect([(await whole.prompt("go")).stopReason, said(whole)]).toEqual(["end_turn", ["It is done."]]);
});

describe("the turn ends as before, with no word of it in the log", () => {
  const thought = cut(think("plan"));
  test.each<[string, Script[], Setup, number?]>([
    ["where nobody says that the server goes on", [thought], {}],
    ["where the file says that it does not", [thought], { config: { models: { "openai-compatible/test": { continuesAnswers: false } } } }],
    ["with the end of a thought in the thought", [cut(think("so </think> it is"))], GOES_ON],
    ["with a call in the thought", [cut(think("so <tool_", "call> it is"))], GOES_ON],
    ["where the server refuses to go on", [thought, refusal(400)], GOES_ON],
    ["where it does so with another number", [thought, refusal(422)], GOES_ON],
    ["without room for the thought", [[...think("plan"), finish("length", { input: 3500, output: 3000 })]], { config: SMALL }, 6500],
  ])("%s", async (_name, scripts, setup, totalTokens = 150) => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const run = await session(scripts, setup);
    const response = await run.prompt("go");
    // A refusal is in monadd's own log alone.
    expect(log.mock.calls.map(([line]) => line)).toEqual(scripts.slice(1).map(() => expect.stringMatching(/^monad native: no \(HTTP 4\d\d, /)));
    log.mockRestore();
    expect(asked(run)).toHaveLength(scripts.length);
    expect(response).toMatchObject({ stopReason: "max_tokens", usage: { totalTokens } });
    expect(response._meta).toBeUndefined(); // The count is of all that was answered.
    expect(new Set(shape(run.log()))).toEqual(new Set(["session_created", "prompt", "agent_thought_chunk", "usage_update", "turn_ended"]));
    expect(run.stats.at(-1)).toMatchObject({ steps: 1, stop: "max_tokens", cut: { answers: 1 } });
  });
});

test("whether there is room says the server's own count of the cut answer, and an estimate only where it counts nothing", async () => {
  const requests = async (chars: number, tokens: { input?: number; output?: number }) => {
    const run = await session([[...think("x".repeat(chars)), finish("length", tokens)], done], { config: SMALL });
    await run.prompt("go");
    return asked(run).length;
  };
  // By the estimate 26,000 characters are 6,500 tokens. The count is what the next request has before the first words.
  expect(await requests(26_000, { input: 3000, output: 3000 })).toBe(2);
  expect(await requests(4, { input: 3001, output: 3000 })).toBe(1);
  for (const none of [{}, { input: 0, output: 0 }]) {
    expect([await requests(26_000, none), await requests(4, none)]).toEqual([1, 2]);
  }
});

test("what follows is made shorter in time, as without the cut: a thought says nothing of how dense a chat full of numbers is", async () => {
  /** As a server counts them: a digit is a token, and so are four other characters. */
  const tokensOf = ({ prompt, tools }: Request) => {
    const text = JSON.stringify([prompt, tools]);
    const digits = text.match(/\d/g)?.length ?? 0;
    return digits + Math.ceil((text.length - digits) / 4);
  };
  const numbers = (calls: number): Script => (request) => [
    ...Array.from({ length: calls }, () => call("shell", { command: "seq 1 900" })).flat(),
    finish("tool-calls", { input: tokensOf(request), output: 20 }),
  ];
  const plan: Script = (request) => [...think("a plan ".repeat(3000)), finish("length", { input: tokensOf(request), output: 5250 })];
  const config = { models: { "openai-compatible/test": { contextWindow: 30_000, maxOutputTokens: 6000, continuesAnswers: true } } };
  for (const cuts of [[], [plan]]) {
    const run = await session([...[1, 1, 1, 1].map(numbers), ...cuts, numbers(6), done], { config });
    await run.prompt("go");
    const last = asked(run).at(-1) as Request;
    expect([asked(run).length, JSON.stringify(sent(last)).split("[output elided").length - 1]).toEqual([6 + cuts.length, 3]);
    expect(tokensOf(last)).toBeLessThan(24_000); // Without that it has 32,000, which is more than the model can hold.
  }
});

test("nothing is left out of the chat for it, also where any other request would be made shorter", async () => {
  // The server counts the last request at 5,600 of the 6,000 tokens that there are beside the longest answer.
  const reads = [1, 2, 3].map(() => [...call("shell", { command: "seq 1 700" }), finish("tool-calls", { input: 1000, output: 10 })]);
  const run = await session([...reads, [...think("plan"), finish("length", { input: 5600, output: 10 })], [...call("write_file", { path: "a.txt", content: "x" }), finish("tool-calls", { input: 5700, output: 10 })], done], { config: SMALL });
  await run.prompt("go");
  expect(asked(run).map((request) => [sent(request).length, JSON.stringify(sent(request)).includes("elided")])).toEqual([[2, false], [4, false], [6, false], [8, false], [9, false], [10, true]]);
});

test("the thought is not taken for a denser chat, so nothing is left out of what follows", async () => {
  const reads = [1, 2, 3].map(() => [...call("shell", { command: "seq 1 700" }), finish("tool-calls", { input: 1000, output: 10 })]);
  const goesOn = [...call("write_file", { path: "a.txt", content: "x" }), finish("tool-calls", { input: 5500, output: 10 })];
  const run = await session([...reads, [...think("x".repeat(8000)), finish("length", { input: 3400, output: 2000 })], goesOn, done], { config: SMALL });
  await run.prompt("go");
  expect(asked(run)).toHaveLength(6);
  expect(JSON.stringify(sent(asked(run)[5])).includes("elided")).toBe(false);
});

test("half an emoji at the cut is a replacement character in the request", async () => {
  const run = await session([cut(think("so \ud83d"), say("I \ud83d")), done], GOES_ON);
  await run.prompt("go");
  expect(sent(asked(run)[1]).at(-1)).toMatchObject(begun("I \ufffd", "so \ufffd"));
});

test("a server that fails, and does not refuse, fails the turn as in any other step", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const run = await session([cut(think("plan")), refusal(500)], GOES_ON);
  expect(await run.prompt("go").catch(String)).toBe("Error: no");
  log.mockRestore();
});

test("no answer with a call in it is one, not even with half a call, and none that failed or was stopped", async () => {
  const [start, delta] = call("write_file", '{"path": "a.txt", "con', "half");
  const log = spyOn(console, "error").mockImplementation(() => {});
  const half = await session([[...think("plan"), start as never, delta as never, finish("length")], done], GOES_ON);
  await half.prompt("go");
  expect(results(half.log())).toEqual(["The model's tool call was cut off. Your output hit the token limit in the middle of the call; send smaller pieces."]);
  expect(sent(asked(half)[1]).map(({ role }) => role)).toEqual(["system", "user", "assistant", "tool"]);
  const failed = await session([[...think("plan"), { type: "error", error: "down" }, finish("length")]], GOES_ON);
  await failed.prompt("go").catch(() => {});
  const stop: Script = async () => {
    await stopped.manager.cancel(stopped.id);
    return cut(think("plan"));
  };
  const stopped: Run = await session([stop], GOES_ON);
  expect((await stopped.prompt("go")).stopReason).toBe("cancelled");
  log.mockRestore();
  for (const run of [half, failed, stopped]) {
    expect(run.stats.at(-1)?.cut).toBeUndefined();
  }
  expect([asked(failed).length, asked(stopped).length]).toEqual([1, 1]);
});

test("behind a call that nobody can read, the request goes out again without the begun answer", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const broken: Script = [...say(" run"), { type: "error", error: { message: "error parsing tool call: raw='{'" } }, finish("error")];
  const run = await session([cut(think("plan")), broken, done, done], GOES_ON);
  await run.prompt("go");
  log.mockRestore();
  expect(sent(asked(run)[2])).toEqual(sent(asked(run)[0]));
  await run.prompt("and now?");
  expect(sent(asked(run)[3])).toMatchObject([{ role: "system" }, { role: "user" }, { role: "assistant", content: [{ text: "done" }] }, { role: "user" }]);
});

test("the step limit counts as always", async () => {
  const run = await session([cut(think("plan")), done], { ...GOES_ON, options: { limits: { maxSteps: 1 } } });
  expect((await run.prompt("go")).stopReason).toBe("max_turn_requests");
  expect(asked(run)).toHaveLength(1);
});

test("a key goes neither back in a thought nor into the log where the cut goes through it", async () => {
  const config = { providers: { openai: { apiKey: SECRET } }, ...(GOES_ON.config as object) };
  for (const at of [7, 12]) {
    const run = await session([cut(think(`it is ${SECRET}.`), say(`so ${SECRET.slice(0, at)}`)), [...say(`${SECRET.slice(at)} it is`), finish()]], { config });
    await run.prompt("go");
    const shown = at < 8 ? SECRET.slice(0, at) : "[redacted]";
    expect(sent(asked(run)[1]).at(-1)).toMatchObject(begun(`so ${shown}`, "it is [redacted]."));
    expect(said(run)).toEqual([`so ${shown}[redacted] it is`]);
  }
});

/** A server that keeps each request as it came. Each of `answers` has its deltas and why it ends. */
function recorder(answers: [deltas: object[], finish: string][]) {
  const bodies: string[] = [];
  const server = started(
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const [deltas, finish] = answers[bodies.push(await request.text()) - 1] ?? [[{ content: "done" }], "stop"];
        const event = (more: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...more })}\n\n`;
        const choice = (delta: object, finish_reason: string | null = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
        const usage = event({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 } });
        return new Response([...deltas.map((delta) => choice(delta)), choice({}, finish), usage, "data: [DONE]\n\n"].join(""), { headers: { "content-type": "text/event-stream" } });
      },
    }),
  );
  return { bodies, backend: `native:openai-compatible/m@http://127.0.0.1:${server.port}/v1` };
}
const reads = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "shell", arguments: '{"command":"echo 12"}' } }] };
const ANSWERS: Parameters<typeof recorder>[0] = [
  [[{ reasoning_content: "I look." }, { content: "I look first." }, reads], "tool_calls"],
  [[{ reasoning_content: "There is one line: " }, { reasoning_content: "12. I could" }], "length"],
  [[{ content: " write" }, { content: " the sum." }], "stop"],
];
const MODEL = { contextWindow: 49_152, maxOutputTokens: 10_000, providerOptions: { temperature: 1 } };

test("the request as it goes out: until then byte for byte the same, and then with one message of the form that llama.cpp takes", async () => {
  const [old, now] = [recorder(ANSWERS), recorder(ANSWERS)];
  const bodiesOf = async ({ bodies, backend }: typeof old, more: object) => {
    const run = await session([], { backend, config: { models: { "openai-compatible/m": { ...MODEL, ...more } } }, options: { model: undefined } });
    await run.prompt("go");
    // The folder and the ids of the calls are new in every session.
    return bodies.map((body) => body.replaceAll(JSON.stringify(run.cwd).slice(1, -1), "/app").replace(/("(?:tool_call_)?id":")[a-z0-9]{9}"/g, '$1call"'));
  };
  const before = await bodiesOf(old, {});
  const after = await bodiesOf(now, { continuesAnswers: true });
  expect(before).toHaveLength(2);
  expect(after).toHaveLength(3);
  expect(after.slice(0, 2)).toEqual(before);
  const { messages, ...others } = JSON.parse(after[1] as string);
  const last = { role: "assistant", content: "Let me", reasoning_content: "There is one line: 12. I could" };
  expect(JSON.parse(after[2] as string)).toEqual({ ...others, messages: [...messages, last] });
  expect(others).toMatchObject({ model: "m", max_tokens: 10_000, temperature: 1, stream: true, stream_options: { include_usage: true }, tool_choice: "auto" });
  expect(messages.map(({ role }: { role: string }) => role)).toEqual(["system", "user", "assistant", "tool"]);
});

test("an answer over HTTP that has nothing behind the first words: cut, and not done", async () => {
  const { bodies, backend } = recorder([[[{ reasoning_content: "I could" }], "length"], [[{ role: "assistant", content: null }], "stop"]]);
  const run = await session([], { backend, config: { models: { "openai-compatible/m": { ...MODEL, continuesAnswers: true } } }, options: { model: undefined } });
  expect([(await run.prompt("go")).stopReason, bodies.length, said(run)]).toEqual(["max_tokens", 2, []]);
});

describe("on a server that monad recognises", () => {
  const goesOn = async (backend: string, ports: Parameters<typeof on>[1], more: object = {}, text = "cut it"): Promise<unknown[]> => {
    const run = await on(backend, ports, { config: { models: { [backend.slice("native:".length)]: more } } });
    return [(await run.prompt(text)).stopReason, said(run)];
  };
  const YES = ["end_turn", ["Let me write the sum."]];
  const NO = ["max_tokens", []];

  test("only a llama.cpp does, unless the file says otherwise", async () => {
    const server = llama();
    expect(await goesOn(LLAMA, { "llama-cpp": server.port })).toEqual(YES);
    expect(server.chats()[1]?.body.messages.at(-1)).toEqual({ role: "assistant", content: "Let me", reasoning_content: "The sum is 50, so" });
    expect(await goesOn(LLAMA, { "llama-cpp": llama().port }, {}, "list it")).toEqual(["end_turn", ["1. one\n2. two"]]);
    expect(await goesOn(LLAMA, { "llama-cpp": llama().port }, { continuesAnswers: false })).toEqual(NO);
    expect(await goesOn(VLLM, { vllm: vllm().port })).toEqual(NO);
    expect(await goesOn(VLLM, { vllm: vllm().port }, { continuesAnswers: true })).toEqual(YES);
    expect(await goesOn(LM, { "lm-studio": lmStudio().port })).toEqual(NO);
  });

  test("an Ollama does not, whatever the file says", async () => {
    const ollama = started(startFakeOllama());
    const run = await on("native:ollama/qwen3:8b", { ollama: ollama.port }, { config: { models: { "ollama/qwen3:8b": { continuesAnswers: true } } } });
    expect((await run.prompt("length")).stopReason).toBe("max_tokens");
    expect(ollama.chats()).toHaveLength(1);
  });
});
