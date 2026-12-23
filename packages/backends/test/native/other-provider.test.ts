import { afterEach, beforeEach, describe, expect, type Mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionStore } from "@aaroncx/engine";
import { requestId } from "../../src/native/history.ts";
import { divert, startClaude, startGateway, startLlama, startNemo, startOpenAI, type StrictServer } from "../fixtures/strict-servers.ts";
import { SECRET, until } from "./helpers.ts";
import { call, cleanUpDaemons, daemon, errors, finish, type Script, say, session, type Setup, updateOf } from "./scripted.ts";

/**
 * The conversation of a session at another provider than the one it was made with, against servers that refuse what
 * the real ones refuse by their documentation (decision record 0011). The engine moves no session to another provider
 * yet, so these write it into the session's record; from there it goes the way of any other change of the model.
 */

setDefaultTimeout(60_000);

let nemo: StrictServer;
let claude: StrictServer;
let openai: StrictServer;
let gateway: StrictServer;
let diverted: Mock<typeof fetch>;

beforeEach(() => {
  [nemo, claude, openai, gateway] = [startNemo(), startClaude(), startOpenAI(), startGateway()];
  diverted = divert({ "https://api.anthropic.com": claude, "https://api.openai.com": openai });
});
afterEach(async () => {
  diverted.mockRestore();
  await cleanUpDaemons();
  for (const server of [nemo, claude, openai, gateway]) {
    server.stop();
  }
});

const CLAUDE = "native:anthropic/claude-x";
const nemoAt = ({ url }: StrictServer) => `native:openai-compatible/nemo@${url}/v1`;
const OPENAI = "native:openai/gpt-x";
const gatewayAt = ({ url }: StrictServer) => `native:openai-compatible/gemini-x@${url}/v1`;
const KEYS = { providers: { anthropic: { apiKey: "sk-ant-test-0123456789" }, openai: { apiKey: "sk-test-openai-0123456789" } } };
/** The loop with the models that the ids name, in place of a scripted one. */
const real = (more: Setup = {}): Setup => ({ config: KEYS, options: { model: undefined }, ...more });
/** The next turn runs on this one. */
const move = ({ store, id }: { store: SessionStore; id: string }, backend: string) => store.setOptions(id, store.get(id)?.backend ?? "", { backend });
const readme = (run: { cwd: string }, text = "the readme\n") => writeFileSync(join(run.cwd, "README.md"), text);
/** The messages of the person in the last request, as each server got them. */
const heard = (server: StrictServer): string[] =>
  [server.requests.at(-1)?.body].flatMap((body) => body?.messages ?? body?.input).flatMap(({ role, content }) => {
    const blocks = Array.isArray(content) ? content : [{ text: content }];
    return role === "user" ? blocks.flatMap(({ text }) => text ?? []) : []; // A result has none.
  });

test("a turn with a call, on a server with Mistral's chat template", async () => {
  const run = await session([], real({ backend: nemoAt(nemo) }));
  readme(run);
  expect(await run.prompt("read twice").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(await run.prompt("read again").catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect([nemo.refusals, nemo.requests.length]).toEqual([[], 5]);
});

test("one chat goes from a local server to Claude, back, to OpenAI, to a gateway and home, with calls in every turn", async () => {
  const run = await session([], real({ backend: nemoAt(nemo) }));
  readme(run);
  const stops = [nemoAt(nemo), CLAUDE, nemoAt(nemo), OPENAI, gatewayAt(gateway), nemoAt(nemo)];
  for (const [at, backend] of stops.entries()) {
    move(run, backend);
    expect(await run.prompt(`read twice ${at}`).catch(String)).toMatchObject({ stopReason: "end_turn" });
  }
  const servers = [nemo, claude, openai, gateway];
  expect(servers.map(({ refusals, requests }) => [refusals, requests.length])).toEqual([[[], 9], [[], 3], [[], 3], [[], 3]]);
  const all = stops.map((_, at) => `read twice ${at}`);
  expect([claude, openai, gateway, nemo].map(heard)).toEqual([all.slice(0, 2), all.slice(0, 4), all.slice(0, 5), all]);
  // The last one has every answer and every result, each under the id that its call has.
  const { messages } = nemo.requests.at(-1)?.body as { messages: { role: string; content: string; tool_call_id?: string }[] };
  expect(messages.filter(({ role }) => role === "tool").map(({ content }) => content)).toEqual(Array(12).fill("1\tthe readme\n"));
  const answers = messages.filter(({ content }) => content?.includes(" got: ")).map(({ content }) => content.split(" ", 1)[0]);
  expect(answers).toEqual(["nemo", "claude", "nemo", "openai", "gateway"]);
  const ids = run.log().map(updateOf).flatMap((update) => (update?.sessionUpdate === "tool_call" ? [requestId(update.toolCallId)] : []));
  expect(messages.flatMap(({ tool_call_id }) => tool_call_id ?? [])).toEqual(ids);
  // What Claude and OpenAI thought came back to them in their own turn, and went to nobody else.
  const has = (server: StrictServer, marks: string[]) => server.requests.map(({ raw }) => marks.some((mark) => raw.includes(mark)));
  expect([has(claude, claude.marks), has(openai, openai.marks)]).toEqual(Array(2).fill([false, true, true]));
  const others = [has(nemo, claude.marks), has(nemo, openai.marks), has(gateway, claude.marks), has(gateway, openai.marks), has(openai, claude.marks)];
  expect(others.flat()).not.toContain(true);
  // Each server got its own key alone.
  expect(claude.requests[0]?.headers.get("x-api-key")).toBe(KEYS.providers.anthropic.apiKey);
  expect(openai.requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEYS.providers.openai.apiKey}`);
  expect([...nemo.requests, ...gateway.requests].some(({ headers }) => headers.has("authorization"))).toBe(false);
});

test("calls that a model made at once stand one by one for a server that takes no two, and stay together for the others", async () => {
  const llama = startLlama();
  try {
    const run = await session([], real({ backend: CLAUDE }));
    readme(run);
    await run.prompt("read both");
    move(run, nemoAt(llama));
    for (const text of ["read it", "and now?"]) {
      expect(await run.prompt(text).catch(String)).toMatchObject({ stopReason: "end_turn" });
    }
    expect(llama.refusals).toEqual([]);
    const messages = llama.requests[0]?.body.messages as { role: string; content: string; tool_calls?: { id: string }[]; tool_call_id?: string }[];
    expect(messages.slice(1).map(({ role, content }) => `${role}: ${content?.trim() ?? ""}`)).toEqual([
      "user: read both",
      "assistant: claude looks.",
      "tool: 1\tthe readme",
      "assistant: ",
      "tool: 1\tthe readme",
      "assistant: claude got: 1\tthe readme",
      "user: read it",
    ]);
    const [one, first, two, second] = messages.slice(2);
    expect([first?.tool_call_id, second?.tool_call_id]).toEqual([one?.tool_calls?.[0]?.id, two?.tool_calls?.[0]?.id]);
    move(run, CLAUDE);
    await run.prompt("and you?");
    const blocks = claude.requests.at(-1)?.body.messages.slice(1, 3).map(({ content }: { content: { type: string }[] }) => content.map(({ type }) => type));
    expect(blocks).toEqual([["text", "tool_use", "tool_use"], ["tool_result", "tool_result"]]);
    expect(claude.refusals).toEqual([]);
  } finally {
    llama.stop();
  }
});

describe("after a turn that ended without an answer", () => {
  type Run = Awaited<ReturnType<typeof session>>;
  interface Ending {
    script: Script;
    /** Brings the turn to its end, if it does not come to it by itself. */
    end?: (run: Run) => Promise<unknown>;
    limits?: { maxSteps: number };
    /** What the next request has between the two messages of the person; nothing makes them one. */
    between: string[];
  }
  const stopAt = (kind: string) => async (run: Run) => {
    await until(() => run.log().some((event) => updateOf(event)?.sessionUpdate === kind), `${kind} is logged`);
    await run.manager.cancel(run.id);
  };
  const ENDINGS: Record<string, Ending> = {
    "it failed": { script: [{ type: "error", error: "down" }], between: [] },
    "it was stopped in a call": {
      script: [...call("shell", { command: "sleep 30" }), finish("tool-calls")],
      end: stopAt("tool_call_update"),
      between: ["assistant", "tool", "assistant"],
    },
    "it was stopped in the text": {
      script: [...say("half an ans"), "hang"],
      end: stopAt("agent_message_chunk"),
      between: ["assistant"],
    },
    "it came to the step limit": {
      script: [...call("shell", { command: "echo hello" }), finish("tool-calls")],
      limits: { maxSteps: 1 },
      between: ["assistant", "tool", "assistant"],
    },
  };
  const other = { nemo: () => ({ server: nemo, backend: nemoAt(nemo) }), claude: () => ({ server: claude, backend: CLAUDE }) };
  const cases = Object.keys(ENDINGS).flatMap((ending) => (["nemo", "claude"] as const).map((name) => [ending, name] as const));

  test.each(cases)("%s: %s takes the next message", async (name, target) => {
    const { script, end, limits, between } = ENDINGS[name] as Ending;
    const { server, backend } = other[target]();
    const run = await session([script], { backend, config: KEYS, options: { limits } });
    readme(run);
    const turn = run.prompt("one").catch(() => {});
    await end?.(run);
    await turn;
    await run.manager.shutdown();
    const next = daemon([], { ...real(), store: run.store, root: run.root });
    const prompt = [{ type: "text" as const, text: "read two" }];
    expect(await next.manager.prompt(run.id, { sessionId: run.id, prompt }).catch(String)).toMatchObject({ stopReason: "end_turn" });
    expect(server.refusals).toEqual([]);
    const { messages } = server.requests[0]?.body as { messages: { role: string }[] };
    if (target === "nemo") {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user", ...between, ...(between.length > 0 ? ["user"] : [])]);
    }
    expect(heard(server).join("\n\n")).toBe("one\n\nread two");
  });

  test("monadd died in a call: the next message is taken", async () => {
    const run = await session([], real({ backend: nemoAt(nemo) }));
    readme(run);
    run.store.append(run.id, "prompt", { sessionId: run.id, prompt: [{ type: "text", text: "one" }] });
    const announced = { sessionUpdate: "tool_call", toolCallId: `call_${"0".repeat(32)}`, title: "x", name: "shell", kind: "execute", rawInput: {} };
    run.store.append(run.id, "update", { sessionId: run.id, update: announced });
    expect(await run.prompt("read two").catch(String)).toMatchObject({ stopReason: "end_turn" });
    move(run, CLAUDE);
    expect(await run.prompt("read three").catch(String)).toMatchObject({ stopReason: "end_turn" });
    expect([nemo.refusals, claude.refusals]).toEqual([[], []]);
  });
});

test("what a small window had no room for is shortened there, and whole again on the way back", async () => {
  const models = { "openai-compatible/nemo": { contextWindow: 32_768 } };
  const run = await session([], real({ backend: CLAUDE, config: { ...KEYS, models } }));
  readme(run, `${"0123456789".repeat(9)}\n`.repeat(200));
  for (let turn = 1; turn <= 12; turn += 1) {
    await run.prompt("read it");
  }
  /** How many results the last request had whole, and how many as a line. */
  const got = ({ requests }: StrictServer) =>
    ["1\\\\t0123456789[^\"]{9000}", "\\[output elided"].map((text) => requests.at(-1)?.raw.match(new RegExp(text, "g"))?.length ?? 0);
  expect(claude.requests.at(-1)?.raw.length).toBeGreaterThan(180_000);
  move(run, nemoAt(nemo));
  expect(await run.prompt("and now?").catch(String)).toMatchObject({ stopReason: "end_turn" });
  const [whole, lines] = got(nemo) as [number, number];
  expect([whole + lines, whole >= 2, lines >= 6]).toEqual([12, true, true]);
  move(run, CLAUDE);
  await run.prompt("and now?");
  expect(got(claude)).toEqual([12, 0]);
  expect(errors(run.log())).toEqual([]);
});

test("half an emoji, whoever left it, is in no request", async () => {
  const half = "\ud83d";
  const input = { path: "a.txt", content: `smile ${half}`, more: [{ [half]: half }], path2: "C:\\ud83d" };
  const run = await session([[...say(`so ${half}`), ...call("nope", input), finish("tool-calls")], [...say("ok 😀"), finish()]], { backend: nemoAt(nemo), config: KEYS });
  readme(run);
  await run.prompt(`look: ${half} and 😀`);
  await run.manager.shutdown();
  const next = daemon([], { ...real(), store: run.store, root: run.root });
  move(run, CLAUDE);
  const prompt = [{ type: "text" as const, text: "read it" }];
  expect(await next.manager.prompt(run.id, { sessionId: run.id, prompt }).catch(String)).toMatchObject({ stopReason: "end_turn" });
  expect(claude.refusals).toEqual([]);
  const { raw } = claude.requests[0] as { raw: string };
  for (const text of ["look: \ufffd and 😀", "so \ufffd", '"content":"smile \ufffd","more":[{"\ufffd":"\ufffd"}],"path2":"C:\\\\ud83d"', "ok 😀"]) {
    expect(raw).toContain(text);
  }
  expect(JSON.stringify(run.model.doStreamCalls[1]?.prompt)).not.toMatch(/(?<!\\)\\ud/);
});

test("a key that monad learned only after it was said is in no request", async () => {
  const run = await session(
    [[...say(`You said ${SECRET}.`), ...call("shell", { command: `echo ${SECRET}` }), finish("tool-calls")], [...say("ok"), finish()]],
    { backend: nemoAt(nemo), config: KEYS },
  );
  readme(run);
  await run.prompt(`my key is ${SECRET}`);
  expect(JSON.stringify(run.model.doStreamCalls[1])).toContain(SECRET);
  await run.manager.shutdown();
  const providers = { ...KEYS.providers, "openai-compatible": { baseURL: "https://models.example/v1", apiKey: SECRET } };
  const next = daemon([], { ...real({ config: { providers } }), store: run.store, root: run.root });
  const prompt = (text: string) => next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] });
  await prompt(`read it with ${SECRET}`);
  expect(heard(nemo)).toEqual(["my key is [redacted]", "read it with [redacted]"]);
  move(run, CLAUDE);
  await prompt("read it");
  for (const { raw } of [...nemo.requests, ...claude.requests]) {
    expect(raw).not.toContain(SECRET);
  }
  expect([nemo.requests.length, claude.requests.length]).toEqual([2, 2]);
});

test("a key that was set up while the session was open is known to its next turn", async () => {
  const run = await session([], real({ backend: nemoAt(nemo) }));
  readme(run, `the key is ${SECRET}\n`);
  await run.prompt(`my key is ${SECRET}`);
  expect(nemo.requests[0]?.raw).toContain(SECRET);
  const file = join(run.root, "home", "providers.json");
  const before = run.log().length;
  const providers = { ...KEYS.providers, "openai-compatible": { baseURL: "https://models.example/v1", apiKey: SECRET } };
  writeFileSync(file, JSON.stringify({ providers }));
  await run.prompt("read it");
  expect(heard(nemo)).toEqual(["my key is [redacted]", "read it"]);
  const later = [...nemo.requests.slice(1).map(({ raw }) => raw), JSON.stringify(run.log().slice(before))];
  expect(later.map((text) => text.includes(SECRET))).toEqual([false, false, false]);
  expect(nemo.requests.at(-1)?.raw).toContain("the key is [redacted]");
  // While it cannot be read nobody knows which keys are new in it, or what was taken out: nothing is sent. The session stays.
  writeFileSync(file, "{");
  const asked = nemo.requests.length;
  expect(await run.prompt("and now?").catch(String)).toContain("providers.json is not valid JSON");
  expect(nemo.requests).toHaveLength(asked);
  writeFileSync(file, "{}");
  expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
});

test("a word that a local server was given for a key stays in what the person says", async () => {
  const url = `${nemo.url}/v1`;
  const config = { providers: { "openai-compatible": { baseURL: url, apiKey: "placeholder" } } };
  const run = await session([], real({ backend: "native:openai-compatible/nemo", config }));
  await run.prompt("add a placeholder to the form");
  expect(nemo.requests[0]?.headers.get("authorization")).toBe("Bearer placeholder");
  expect(heard(nemo)).toEqual(["add a placeholder to the form"]);
});

test("a one-shot run on a local model sends what it sent before the ids were changed", async () => {
  const run = await session([], real({ backend: nemoAt(nemo) }));
  readme(run);
  await run.prompt("read twice");
  const raw = nemo.requests.map((request) => request.raw);
  const log = run.log().map(updateOf).flatMap((update) => (update?.sessionUpdate === "tool_call" ? [update.toolCallId] : []));
  expect(log).toEqual([expect.stringMatching(/^call_[0-9a-f]{32}$/), expect.stringMatching(/^call_[0-9a-f]{32}$/)]);
  // The bodies, byte for byte: written down from the commit before the change, with the ids that it sent.
  const { messages, tools } = nemo.requests[0]?.body as { messages: unknown[]; tools: unknown[] };
  const round = (id: string) =>
    `,{"role":"assistant","content":"nemo looks.","tool_calls":[{"id":"${id}","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"README.md\\"}"}}]}` +
    `,{"role":"tool","tool_call_id":"${id}","content":"1\\tthe readme\\n"}`;
  const body = (rounds: string) =>
    `{"model":"nemo","max_tokens":8192,"messages":[${JSON.stringify(messages[0])},{"role":"user","content":"read twice"}${rounds}],` +
    `"tools":${JSON.stringify(tools)},"tool_choice":"auto","stream":true,"stream_options":{"include_usage":true}}`;
  const [first, second] = log.map(requestId) as [string, string];
  expect(raw).toEqual([body(""), body(round(first)), body(round(first) + round(second))]);
});
