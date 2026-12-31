import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { SessionManager, SessionStore, usageOf } from "@aaroncx/engine";
import type { Turn } from "@aaroncx/protocol";
import { createClaudeBackend, resolveClaudeAgentBin } from "../src/index.ts";
import { codexBench } from "./fixtures/codex.ts";
import { codexMonad } from "./fixtures/codex-monad.ts";
import { shell } from "./fixtures/fake-chat.ts";
import { command } from "./fixtures/fake-responses.ts";
import { NOT_HERE, opencodeBench, OpencodeChat, PLAIN } from "./fixtures/opencode.ts";
import { helpers, workflow } from "./fixtures/chat.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { closeVendor, makePlace } from "./fixtures/vendor-turn.ts";

/**
 * What the pinned harnesses say that a turn used, through monad's own session manager (decision record 0014, milestone 5): each
 * against a server on loopback that counts 1115 tokens for a request, 1000 of them read from a cache.
 */

setDefaultTimeout(120_000);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

const turnsOf = (store: SessionStore, id: string) => store.replayKinds(id, ["turn_ended", "error"]).flatMap(({ payload }) => (payload as { turn?: Turn }).turn ?? []);

describe.skipIf(VENDOR === undefined)("Claude Code", () => {
  function setUp(calls: ToolCall[]) {
    const place = makePlace();
    closers.push(() => place.remove());
    const api = fakeModelApi(calls);
    closers.push(() => api.stop());
    api.used = { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10, output_tokens: 5 };
    const begin = () => {
      const store = new SessionStore({ dbPath: join(place.root, "monad.db") });
      const manager = new SessionManager({
        store,
        createBackend: createClaudeBackend({
          command: [process.execPath, resolveClaudeAgentBin()],
          env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: place.vendor },
          stderr: "ignore",
          commandEnvFile: join(place.root, "monad's own.sh"),
        }),
        env: { MONAD_HOME: join(place.root, "monad-home") },
      });
      let isOpen = true;
      const close = async () => {
        if (isOpen) {
          isOpen = false;
          await closeVendor(place, () => manager.shutdown());
          store.close();
        }
      };
      closers.push(close);
      return { store, manager, close };
    };
    return { place, api, begin };
  }

  /** One message, and a yes to whatever it asks. */
  async function say(manager: SessionManager, id: string, text: string) {
    manager.attach(id, {
      onEvent() {},
      requestPermission: async ({ options }) => ({ outcome: { outcome: "selected", optionId: options.find(({ kind }) => kind === "allow_once")?.optionId as string } }),
    });
    manager.submit(id, { promptId: crypto.randomUUID(), text, deviceId: "phone", signed: true });
    while (manager.inTurn(id)) {
      await Bun.sleep(10);
    }
  }

  test("goes on by itself once a command in the background has ended, and that is one turn more that nobody knows", async () => {
    const { place, api, begin } = setUp([{ name: "Bash", input: { command: "sleep 2", description: "d", run_in_background: true } }]);
    const { store, manager } = begin();
    const { id } = await manager.create({ cwd: place.cwd, trust: "trusted" });
    await say(manager, id, "go");
    const now = new Date();
    const used = () => usageOf(store.turnEnds(new Date(now.getTime() - 60_000), new Date(now.getTime() + 60_000)), (id) => store.promptsRunOn(id)).map(({ model, tokens }) => ({ model, ...tokens }));
    const [model, answered] = [api.asked[0]?.model, { input: 2220, cached: 2000, output: 10, turns: 1, unknownTurns: 0 }];
    expect(used()).toEqual([{ model, ...answered }]);
    while (used().reduce((sum, { turns }) => sum + turns, 0) < 2) {
      await Bun.sleep(20);
    }
    expect([api.asked.length, used()]).toEqual([3, [{ model, ...answered, turns: 2, unknownTurns: 1 }]]);
    // The next message is counted as ever, and nothing of that work once more.
    await say(manager, id, "and now?");
    expect(used()).toEqual([{ model, input: 3330, cached: 3000, output: 15, turns: 3, unknownTurns: 1 }]);
  });

  /** One workflow with an agent that asks twice, and one message after it. `hold` says which of the requests come late. */
  async function afterWorkflow(hold: (isAgents: boolean, at: number, now: { asked: () => number; hasAnswered: () => boolean }) => boolean) {
    const { place, api, begin } = setUp([workflow("await agent('HELPER')"), helpers("true")]);
    const { store, manager } = begin();
    const { id } = await manager.create({ cwd: place.cwd, trust: "trusted" });
    // The harness says what the session cost with the end of its answer, and not before.
    const now = { asked: () => api.asked.length, hasAnswered: () => JSON.stringify(store.replay(id)).includes('"cost"') };
    api.hold = async (first, at) => {
      while (hold(first.includes("HELPER"), at, now)) {
        await Bun.sleep(10);
      }
    };
    await say(manager, id, "go");
    await say(manager, id, "and now?");
    return { store, id, api };
  }

  test("says it of a workflow too little: the answer that lasts as long has no word of what its agents use later, nor of what Claude says at its end", async () => {
    const { store, id, api } = await afterWorkflow((isAgents, _at, { hasAnswered }) => isAgents && !hasAnswered());
    // Two requests of the answer, two of the agent, one after its report; and that of the next answer.
    const [now, model] = [new Date(), api.asked[0]?.model];
    expect(api.asked.length).toBe(6);
    const used = usageOf(store.turnEnds(new Date(now.getTime() - 60_000), new Date(now.getTime() + 60_000)), (known) => store.promptsRunOn(known));
    expect(used.map(({ tokens }) => tokens)).toEqual([{ input: 3330, cached: 3000, output: 15, turns: 3, unknownTurns: 1, partialTurns: 1 }]);
    expect(turnsOf(store, id).map(({ tokens, partial }) => ({ tokens, partial }))).toEqual([
      { tokens: [{ model, input: 2220, cached: 2000, cacheWrite: 20, output: 10 }], partial: true },
      { tokens: [{ model, input: 1110, cached: 1000, cacheWrite: 10, output: 5 }], partial: undefined },
    ]);
  });

  test("has what an agent of a workflow used before the answer had its last words, and says all the same that it is too little", async () => {
    // The second request of the agent begins when its first one is over.
    const { store, id, api } = await afterWorkflow((isAgents, at, { asked }) => !isAgents && at > 0 && asked() < 4);
    expect(api.asked.length).toBe(6);
    const [first, next] = turnsOf(store, id);
    expect([first?.partial, next?.partial, next?.tokens?.[0]?.input]).toEqual([true, undefined, 1110]);
    expect([3330, 4440]).toContain(first?.tokens?.[0]?.input as number);
  });

  test("says it by model, helpers included, and that it may lack some the first time after a restart", async () => {
    const words = "PERSONS-WORDS";
    const input = { description: "d", prompt: "say ok", subagent_type: "general-purpose", model: "haiku", run_in_background: false };
    const help: ToolCall = { name: "Agent", input, in: words };
    const { place, api, begin } = setUp([help, help]);
    const first = begin();
    const { id } = await first.manager.create({ cwd: place.cwd, trust: "trusted" });
    await say(first.manager, id, words);
    await first.close();
    const next = begin();
    await say(next.manager, id, words);
    await say(next.manager, id, words);

    const [large, small] = [api.asked[0]?.model, api.asked[1]?.model];
    expect(large).not.toBe(small);
    // Two calls of the helper, which makes one request each, and the end of that turn; then two turns of one request.
    expect(api.asked.map(({ model }) => model)).toEqual([large, small, large, small, large, large, large]);
    const row = (model: string | undefined, requests: number) => ({ model, input: 1110 * requests, cached: 1000 * requests, cacheWrite: 10 * requests, output: 5 * requests });
    const backend = "claude-acp";
    expect(turnsOf(next.store, id)).toEqual([
      { backend, tokens: [row(large, 3), row(small, 2)] },
      { backend, tokens: [row(large, 1)], partial: true },
      { backend, tokens: [row(large, 1)] },
    ]);
  });
});

/** What a server says that a request used: 1000 of its input from a cache, and 2 of its 5 tokens of output thinking. */
const chat = (input: number) => ({ prompt_tokens: input, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 }, total_tokens: input + 5 });
const responses = (input: number) => ({ input_tokens: input, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: input + 5 });
/** So much that the next request has no room, and the vendor shortens the conversation first. */
const TOO_MUCH = 250_000;

test("Codex says it, and not what it used to shorten the conversation", async () => {
  const bench = codexBench();
  closers.push(() => bench.close());
  const monad = codexMonad(bench);
  closers.push(() => monad.stop());
  const id = await monad.open();
  bench.model.used = responses(1110);
  monad.send(id, "one");
  await monad.idle(id);
  bench.model.used = responses(TOO_MUCH);
  bench.model.next.push(command("echo x"));
  monad.send(id, "two");
  await monad.answer(id, "allow_once");
  await monad.idle(id);
  const model = bench.model.requests[0]?.model;
  // One for the first message, and for the second its command, the shortening and the end.
  expect(bench.model.requests.map(({ input }) => input.at(-1)?.type)).toEqual(["message", "message", "compaction_trigger", "compaction"]);
  expect(turnsOf(monad.store, id)).toEqual([
    { backend: "codex-acp", tokens: [{ model, input: 1110, cached: 1000, cacheWrite: 0, output: 5 }] },
    { backend: "codex-acp", tokens: [{ model, input: 2 * TOO_MUCH, cached: 2000, cacheWrite: 0, output: 10 }], partial: true },
  ]);
});

test.skipIf(NOT_HERE)("opencode says it, and not what it used to shorten the conversation", async () => {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  const session = await OpencodeChat.open(bench);
  bench.model.used = chat(1110);
  await session.turn(["hello"], "no", "one");
  // The request after the shortening has room again, as with any server.
  bench.model.instead = () => {
    bench.model.used = chat(bench.model.requests.length > 3 ? 1110 : TOO_MUCH);
    return undefined;
  };
  await session.turn([shell("echo x"), "## Objective\n- to print a letter", "done"], "yes", "two");
  const isShortening = ({ messages }: { messages: Array<Record<string, unknown>> }) => String(messages.at(-1)?.content).startsWith("You MUST summarize");
  expect(bench.model.requests.map(isShortening)).toEqual([false, false, true, false]);
  const on = { backend: "opencode-acp", model: PLAIN };
  expect(turnsOf(session.monad.store, session.id)).toEqual([
    { ...on, tokens: [{ model: PLAIN, input: 1110, cached: 1000, cacheWrite: 0, output: 5 }] },
    { ...on, tokens: [{ model: PLAIN, input: TOO_MUCH + 1110, cached: 2000, cacheWrite: 0, output: 10 }], partial: true },
  ]);
});

test.skipIf(NOT_HERE)("opencode asks a model nothing beside its turns, also where the conversation gets long", async () => {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  const session = await OpencodeChat.open(bench);
  const inputs = [100_000, 150_000, 150_000];
  for (const input of inputs) {
    bench.model.used = chat(input);
    await session.turn(["hello"], "no", `a message at ${input}`);
  }
  expect(bench.model.requests.map(({ messages }) => messages.at(-1)?.content)).toEqual(inputs.map((input) => `a message at ${input}`));
  expect(turnsOf(session.monad.store, session.id).map(({ tokens, partial }) => [tokens?.[0]?.input, partial])).toEqual(inputs.map((input) => [input, undefined]));
});
