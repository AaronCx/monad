import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { type Turn, TurnSchema, type UsageEntry } from "@aaroncx/protocol";
import { type BackendHooks, type SessionBackend, SessionManager, SessionOptionError } from "../src/session.ts";
import { type LoggedEvent, type RunOptions, SessionStore } from "../src/store.ts";
import { dayOf, ENDS_A_TURN, shortensUnsaid, startOfDay, turnOf, usageOf } from "../src/usage.ts";
import { handover } from "./fixtures/log-events.ts";

/** What a turn used, in the event that ends it, and what the turns of some days used (decision record 0014, milestone 5). */

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-usage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const NATIVE = "native:anthropic/claude-x";
const answerOf = (answer: unknown) => ({ stopReason: "end_turn", ...(answer as object) }) as PromptResponse;
/** An answer of Claude Code: its rows, and beside them what it says of the main conversation alone. */
const claude = (...rows: Array<[model: string, input: number, cached: number, written: number, output: number]>) => ({
  usage: { inputTokens: 100, outputTokens: 5, cachedReadTokens: 1000, cachedWriteTokens: 10, totalTokens: 1115 },
  _meta: {
    quota: {
      token_count: {},
      model_usage: rows.map(([model, inputTokens, cachedInputTokens, cachedWriteTokens, outputTokens]) => ({
        model,
        token_count: { totalTokens: inputTokens + cachedInputTokens + cachedWriteTokens + outputTokens, inputTokens, cachedInputTokens, cachedWriteTokens, outputTokens, reasoningOutputTokens: 0 },
      })),
    },
  },
});
const codex = {
  usage: { totalTokens: 1115, inputTokens: 100, cachedReadTokens: 1000, cachedWriteTokens: 10, outputTokens: 5, thoughtTokens: 2 },
  _meta: { quota: { model_usage: [{ model: "gpt-x", token_count: {} }] } },
};
const opencode = { usage: { inputTokens: 110, outputTokens: 3, totalTokens: 1115, thoughtTokens: 2, cachedReadTokens: 1000 } };
const native = { usage: { inputTokens: 2220, outputTokens: 10, cachedReadTokens: 2000, cachedWriteTokens: 20, totalTokens: 2230 } };

describe("what an answer says that its turn used", () => {
  // Answers as each harness gave them, with 1115 tokens for a request.
  test.each<[string, RunOptions, unknown, Turn]>([
    ["Claude Code, by model", { backend: "claude-acp" }, claude(["claude-x", 100, 1000, 10, 5]), {
      backend: "claude-acp",
      tokens: [{ model: "claude-x", input: 1110, cached: 1000, cacheWrite: 10, output: 5 }],
    }],
    ["Claude Code with a helper on another model, the largest first", { backend: "claude-acp", model: "opus" }, claude(["claude-small", 70, 0, 0, 11], ["claude-x", 200, 2000, 20, 10]), {
      backend: "claude-acp",
      model: "opus",
      tokens: [
        { model: "claude-x", input: 2220, cached: 2000, cacheWrite: 20, output: 10 },
        { model: "claude-small", input: 70, cached: 0, cacheWrite: 0, output: 11 },
      ],
    }],
    ["Codex, with its thinking in the output", { backend: "codex-acp" }, codex, {
      backend: "codex-acp",
      tokens: [{ model: "gpt-x", input: 1110, cached: 1000, cacheWrite: 10, output: 5 }],
    }],
    ["Codex on the model that was chosen, whatever it has by now", { backend: "codex-acp", model: "gpt-y" }, codex, {
      backend: "codex-acp",
      model: "gpt-y",
      tokens: [{ model: "gpt-y", input: 1110, cached: 1000, cacheWrite: 10, output: 5 }],
    }],
    ["opencode, with its thinking beside the output", { backend: "opencode-acp", model: "anthropic/x" }, opencode, {
      backend: "opencode-acp",
      model: "anthropic/x",
      tokens: [{ model: "anthropic/x", input: 1110, cached: 1000, cacheWrite: 0, output: 5 }],
    }],
    ["monad's own loop, with the cache in the input", { backend: NATIVE }, native, {
      backend: NATIVE,
      model: "claude-x",
      tokens: [{ model: "claude-x", input: 2220, cached: 2000, cacheWrite: 20, output: 10 }],
    }],
  ])("%s", (_name, runsOn, answer, turn) => {
    expect(turnOf(runsOn, answerOf(answer))).toEqual(turn);
    expect(TurnSchema.parse(turn)).toEqual(turn);
    // Its input and its output are all that the harness itself counts.
    const said = answer as { usage: { totalTokens: number }; _meta?: { quota: { model_usage: Array<{ token_count: { totalTokens?: number } }> } } };
    const rows = turn.tokens ?? [];
    const all = runsOn.backend === "claude-acp" ? said._meta?.quota.model_usage.reduce((sum, { token_count }) => sum + (token_count.totalTokens ?? 0), 0) : said.usage.totalTokens;
    expect(rows.reduce((sum, { input, output }) => sum + input + output, 0)).toBe(all as number);
  });

  const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  test.each<[string, string, unknown]>([
    ["no answer", "claude-acp", undefined],
    ["Claude Code without rows, whatever it says of the main conversation", "claude-acp", claude()],
    ["Claude Code with rows of nothing", "claude-acp", claude(["claude-x", 0, 0, 0, 0])],
    ["Claude Code with a row that cannot be read beside one that can", "claude-acp", claude(["claude-x", 1, 0, 0, 1], ["claude-y", -1, 0, 0, 1])],
    ["Claude Code with something else for rows", "claude-acp", { _meta: { quota: { model_usage: "none" } } }],
    ["Claude Code with an empty row", "claude-acp", { _meta: { quota: { model_usage: [null] } } }],
    ["nothing", "codex-acp", {}],
    ["null", "codex-acp", { usage: null, _meta: null }],
    ["0 of everything", "opencode-acp", { usage: zero }],
    ["0 of everything", NATIVE, { usage: zero }],
    ["half a token", "codex-acp", { usage: { ...codex.usage, inputTokens: 0.5 } }],
    ["a count that is a text", "opencode-acp", { usage: { ...opencode.usage, outputTokens: "3" } }],
    ["no input", "codex-acp", { usage: { outputTokens: 3 } }],
  ])("is not known and never 0: %s (%s)", (_name, backend, answer) => {
    const turn = turnOf({ backend }, answer === undefined ? undefined : answerOf(answer), true);
    expect(turn).toEqual({ backend, ...(backend === NATIVE ? { model: "claude-x" } : {}) });
  });

  test("a turn that used more, or can have, says so", () => {
    const partial = (more: object, lacksSome = false) => turnOf({ backend: NATIVE }, answerOf({ ...native, ...more }), lacksSome).partial;
    expect([partial({}), partial({}, true), partial({ stopReason: "cancelled" }), partial({ _meta: { "monad.sh/usagePartial": true } })]).toEqual([undefined, true, true, true]);
  });

  test("a vendor that shortens the conversation by itself is noticed where its answer does not count that", () => {
    const update = (update: unknown) => ({ sessionId: "s", update }) as SessionNotification;
    const [step, call, note] = [
      update({ sessionUpdate: "compaction_update", compactionId: "c", status: "in_progress" }),
      update({ sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", kind: "think", status: "in_progress" }),
      update({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } }),
    ];
    const saw = (backend: string) => [step, call, note].map((params) => shortensUnsaid(backend, params));
    expect([saw("codex-acp"), saw("opencode-acp"), saw("claude-acp"), saw(NATIVE)]).toEqual([
      [true, true, false], [true, false, true], [false, false, false], [false, false, false],
    ]);
    // A command that has that name is none.
    expect(shortensUnsaid("codex-acp", update({ sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", kind: "execute" }))).toBe(false);
    expect(shortensUnsaid("opencode-acp", update({ sessionUpdate: "session_info_update", title: "a title" }))).toBe(false);
  });
});

interface Asked {
  end: (answer: unknown) => void;
  fail: (error: Error) => void;
}

/** A session manager with a backend whose answers the test gives. */
function monad(dbPath = join(newDir(), "monad.db"), { refuses, ...options }: { pid?: number; processAlive?: (pid: number) => boolean; refuses?: () => boolean } = {}) {
  const store = new SessionStore({ dbPath, index: false });
  const backends: Array<SessionBackend & { hooks: BackendHooks; turns: Asked[] }> = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    ...options,
    createBackend: (_record, hooks) => {
      if (refuses?.()) {
        throw new SessionOptionError("model", "it does not have this model");
      }
      const turns: Asked[] = [];
      const backend = {
        hooks,
        turns,
        prompt: (_params: PromptRequest, beforeSend: () => void) => {
          beforeSend();
          return new Promise<PromptResponse>((resolve, reject) => turns.push({ end: (answer) => resolve(answerOf(answer)), fail: reject }));
        },
        cancel: async () => {},
        close: async () => {},
      };
      backends.push(backend);
      return backend;
    },
  });
  let isClosed = false;
  const close = () => {
    if (!isClosed) {
      isClosed = true;
      store.close();
    }
  };
  cleanups.push(close);
  /** Sends a message, and gives back its turn once the backend has it. */
  const ask = async (id: string): Promise<Asked> => {
    const before = backends.reduce((count, { turns }) => count + turns.length, 0);
    manager.submit(id, { promptId: crypto.randomUUID(), text: "say something", deviceId: "device-1" });
    await until(() => backends.reduce((count, { turns }) => count + turns.length, 0) > before, "the turn");
    return backends.findLast(({ turns }) => turns.length > 0)?.turns.at(-1) as Asked;
  };
  const idle = (id: string) => until(() => !manager.inTurn(id), "the end of the turn");
  const say = async (id: string, answer: unknown) => {
    const turn = await ask(id);
    answer instanceof Error ? turn.fail(answer) : turn.end(answer);
    await idle(id);
  };
  const turns = (id: string) => store.replayKinds(id, ["turn_ended", "error"]).map(({ payload }) => (payload as { turn?: Turn }).turn);
  return { dbPath, store, manager, backends, close, ask, idle, say, turns };
}

/** What a statement gives, asked from outside of the store. */
function sql<Row>(dbPath: string, statement: string, ...values: string[]): Row[] {
  const db = new Database(dbPath);
  try {
    return db.query<Row, string[]>(statement).all(...values);
  } finally {
    db.close();
  }
}

/** Everything of some days, or of today, as the phone's route has it but for the folders. */
function usage(store: SessionStore, from = dayOf(new Date()), to = from): UsageEntry[] {
  return usageOf(store.turnEnds(startOfDay(from), startOfDay(to, 1)), (id) => store.promptsRunOn(id));
}
const summed = (entries: UsageEntry[]) =>
  entries.reduce(
    (sum, { tokens }) => ({
      input: sum.input + tokens.input, cached: sum.cached + tokens.cached, output: sum.output + tokens.output,
      turns: sum.turns + tokens.turns, unknown: sum.unknown + tokens.unknownTurns, partial: sum.partial + (tokens.partialTurns ?? 0),
    }),
    { input: 0, cached: 0, output: 0, turns: 0, unknown: 0, partial: 0 },
  );

describe("the end of a turn", () => {
  test("every one of a day is counted once, and the day is the sum of what the log says of each", async () => {
    const { store, manager, ask, idle, say, turns } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const other = (await manager.create({ cwd: "/tmp/repo" })).id;
    await say(id, claude(["claude-x", 100, 1000, 10, 5]));
    await say(id, claude(["claude-small", 70, 0, 0, 11], ["claude-x", 200, 2000, 20, 10]));
    await say(id, { ...claude(["claude-x", 1, 0, 0, 1]), stopReason: "cancelled" });
    await say(id, new Error("the vendor failed"));
    await say(id, { stopReason: "cancelled" });
    // One that a close ends, one that never goes out, and one that still runs.
    await ask(other);
    await manager.close(other);
    const running = (await manager.create({ cwd: "/tmp/repo" })).id;
    const last = await ask(running);
    manager.submit(running, { promptId: "waits", text: "one more", deviceId: "device-1" });

    expect(turns(id)).toEqual([
      { backend: "claude-acp", tokens: [{ model: "claude-x", input: 1110, cached: 1000, cacheWrite: 10, output: 5 }] },
      { backend: "claude-acp", tokens: [
        { model: "claude-x", input: 2220, cached: 2000, cacheWrite: 20, output: 10 },
        { model: "claude-small", input: 70, cached: 0, cacheWrite: 0, output: 11 },
      ] },
      { backend: "claude-acp", tokens: [{ model: "claude-x", input: 1, cached: 0, cacheWrite: 0, output: 1 }], partial: true },
      { backend: "claude-acp" },
      { backend: "claude-acp" },
    ]);
    expect(turns(other)).toEqual([{ backend: "claude-acp" }]);
    const day = dayOf(new Date());
    const entry = { day, backend: "claude-acp", sessionId: id };
    expect(usage(store)).toEqual([
      { ...entry, model: "claude-x", tokens: { input: 3331, cached: 3000, output: 16, turns: 3, unknownTurns: 0, partialTurns: 1 } },
      // The turn of both counts where it used the most.
      { ...entry, model: "claude-small", tokens: { input: 70, cached: 0, output: 11, turns: 0, unknownTurns: 0 } },
      { ...entry, tokens: { input: 0, cached: 0, output: 0, turns: 2, unknownTurns: 2 } },
      { ...entry, sessionId: other, tokens: { input: 0, cached: 0, output: 0, turns: 1, unknownTurns: 1 } },
    ]);
    const rows = [...turns(id), ...turns(other)].flatMap((turn) => turn?.tokens ?? []);
    const total = (count: "input" | "cached" | "output") => rows.reduce((sum, row) => sum + row[count], 0);
    expect(summed(usage(store))).toEqual({ input: total("input"), cached: total("cached"), output: total("output"), turns: 6, unknown: 3, partial: 1 });

    last.end({});
    await until(() => turns(running).length === 1, "the end of the running turn");
    expect(summed(usage(store))).toMatchObject({ turns: 7, unknown: 4 });
    await manager.close(running);
    await idle(running);
  });

  test("a message that was never let out is no turn, however that ended", async () => {
    const { store, manager, turns } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    store.append(id, "prompt", { sessionId: id, prompt: [] });
    store.append(id, "error", { message: "it waits", notSent: 2, becomes: "waits" });
    store.append(id, "turn_ended", { stopReason: "cancelled", notSent: 2, becomes: "dropped" });
    // Something that failed beside a turn, or before a turn's end said more, ended none.
    store.append(id, "error", { message: "the vendor could not read a file" });
    expect([turns(id), usage(store)]).toEqual([[undefined, undefined, undefined], []]);
  });

  test("a turn stays with what its message went out on, and one from before with what the session had then", async () => {
    const { dbPath, store, manager, ask, idle, say, turns } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: "native:ollama/small" });
    await say(id, native);
    const running = await ask(id);
    manager.setOptions(id, { backend: "native:ollama/large" });
    running.end(native);
    await idle(id);
    await say(id, native);
    expect(turns(id).map((turn) => turn?.tokens?.[0]?.model)).toEqual(["small", "small", "large"]);
    expect(usage(store).map(({ backend, model, tokens: { turns } }) => [backend, model, turns])).toEqual([["native:ollama/small", "small", 2], ["native:ollama/large", "large", 1]]);

    // The same log as an older monad left it.
    sql(dbPath, "UPDATE events SET payload = json_remove(payload, '$.turn') WHERE kind = 'turn_ended'");
    expect(usage(store).map(({ backend, model, tokens }) => [backend, model, tokens.turns, tokens.unknownTurns])).toEqual([["native:ollama/small", "small", 2, 2], ["native:ollama/large", "large", 1, 1]]);
  });

  test("Claude Code's first count after it took up a conversation is not all of it, and the next one is", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = monad(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.backends[0]?.hooks.setAgentSessionId("the vendor's own");
    await first.say(id, claude(["claude-x", 1, 0, 0, 1]));
    first.close();
    const next = monad(dbPath);
    // One that says nothing changes nothing of that.
    for (const answer of [new Error("the vendor failed"), claude(["claude-x", 2, 0, 0, 1]), claude(["claude-x", 3, 0, 0, 1])]) {
      await next.say(id, answer);
    }
    expect(next.turns(id).map((turn) => [turn?.tokens?.[0]?.input, turn?.partial])).toEqual([[1, undefined], [undefined, undefined], [2, true], [3, undefined]]);
  });

  test("it counts like that with a local model in its place, too", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = monad(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: "claude-local:ollama/qwen3:8b" });
    first.backends[0]?.hooks.setAgentSessionId("the vendor's own");
    await first.say(id, claude(["qwen3:8b", 1, 0, 0, 1]));
    first.close();
    const next = monad(dbPath);
    await next.say(id, claude(["qwen3:8b", 2, 0, 0, 1]));
    expect(next.turns(id).map((turn) => [turn?.tokens?.[0]?.input, turn?.partial])).toEqual([[1, undefined], [2, true]]);
  });

  test("a conversation that was not there any more, so that a new one began, is counted whole", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = monad(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.backends[0]?.hooks.setAgentSessionId("the vendor's own");
    first.close();
    const next = monad(dbPath);
    const turn = await next.ask(id);
    next.backends[0]?.hooks.setAgentSessionId("another one");
    turn.end(claude(["claude-x", 1, 0, 0, 1]));
    await next.idle(id);
    expect(next.turns(id).map((turn) => [turn?.tokens?.[0]?.input, turn?.partial])).toEqual([[1, undefined]]);
  });

  test("only Claude Code counts like that", async () => {
    for (const [backend, answer] of [["codex-acp", codex], ["opencode-acp", opencode]] as const) {
      const dbPath = join(newDir(), "monad.db");
      const first = monad(dbPath);
      const { id } = await first.manager.create({ cwd: "/tmp/repo", backend, model: "a/b" });
      first.backends[0]?.hooks.setAgentSessionId("the vendor's own");
      await first.say(id, answer);
      first.close();
      const next = monad(dbPath);
      await next.say(id, answer);
      expect([backend, next.turns(id).map((turn) => turn?.partial)]).toEqual([backend, [undefined, undefined]]);
    }
  });

  test("a turn in which the vendor shortened the conversation used more than it says, and the one after it does not", async () => {
    const { manager, backends, ask, idle, say, turns } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: "codex-acp" });
    const turn = await ask(id);
    backends[0]?.hooks.onUpdate({ sessionId: id, update: { sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", kind: "think", status: "in_progress" } });
    turn.end(codex);
    await idle(id);
    await say(id, codex);
    expect(turns(id).map((turn) => turn?.partial)).toEqual([true, undefined]);
  });
});

describe("a turn that a monadd left behind", () => {
  const abandon = async (after: (store: SessionStore, id: string) => void = () => {}) => {
    const dbPath = join(newDir(), "monad.db");
    const first = monad(dbPath, { pid: 4242 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: "native:ollama/small" });
    await first.say(id, native);
    await first.ask(id);
    // Chosen while it ran, so for the next one.
    first.manager.setOptions(id, { backend: "native:ollama/large" });
    after(first.store, id);
    first.close();
    return { ...monad(dbPath, { pid: 5151, processAlive: () => false }), id };
  };

  test("is one that nobody knows, on what it ran on, when the next one finds it", async () => {
    const { store, manager, turns, id } = await abandon();
    expect(manager.recoverStates()).toBe(1);
    expect(turns(id).at(-1)).toEqual({ backend: "native:ollama/small", model: "small" });
    expect(summed(usage(store))).toMatchObject({ turns: 2, unknown: 1 });
  });

  test("is the one's that went on with it at a limit, and every turn before stays with who had it", async () => {
    const [small, codex] = [{ backend: "native:ollama/small" }, { backend: "codex-acp", model: "gpt-x" }];
    const { dbPath, store, manager, turns, id } = await abandon((store, id) => {
      store.append(id, "error", handover("limit", { ...small, name: "small" }, { ...codex, name: "Codex" }), () => store.next.passOn(id, { was: small, to: codex }));
    });
    expect(store.promptsRunOn(id).map(({ runsOn }) => runsOn)).toEqual([small, codex]);
    expect(manager.recoverStates()).toBe(1);
    expect(turns(id)).toEqual([expect.objectContaining(small), undefined, codex]);
    // After a return it is the next message that runs on another one.
    store.append(id, "error", handover("back", { ...codex, name: "Codex" }, { ...small, name: "small" }), () => store.next.goBack(id, codex));
    store.append(id, "prompt", { sessionId: id, prompt: [] });
    expect(store.promptsRunOn(id).map(({ runsOn }) => runsOn)).toEqual([small, codex, small]);
    sql(dbPath, "UPDATE events SET payload = json_remove(payload, '$.turn') WHERE kind = 'turn_ended'");
    expect(usage(store).map(({ backend, tokens }) => [backend, tokens.turns])).toEqual([["native:ollama/small", 1], ["codex-acp", 1]]);
  });

  test("and when somebody stops it", async () => {
    const { store, manager, id } = await abandon();
    await manager.cancel(id);
    expect(store.replayKinds(id, ["turn_ended", "error"]).at(-1)).toMatchObject({
      kind: "turn_ended", payload: { stopReason: "cancelled", turn: { backend: "native:ollama/small", model: "small" } },
    });
    expect(summed(usage(store))).toMatchObject({ turns: 2, unknown: 1 });
  });

  test.each<[string, string[]]>([
    ["closes the session", ["prompt", "turn_ended", "closed"]],
    ["writes at the computer", ["prompt", "turn_ended", "prompt", "turn_ended"]],
    ["writes on the phone", ["prompt", "turn_ended", "prompt", "turn_ended"]],
    ["takes back one of two that wait", ["prompt", "turn_ended", "prompt", "turn_ended"]],
  ])("and when somebody at another monadd %s", async (what, kinds) => {
    const { store, manager, backends, id, ask, idle } = await abandon((store, id) => {
      for (const promptId of what.startsWith("takes back") ? ["back", "stays"] : []) {
        store.writing.enqueue(id, { promptId, text: promptId, deviceId: "device-1", permissions: "ask" });
      }
    });
    const from = store.lastEventOfKind(id, "prompt")?.seq as number;
    const next = async () => {
      await until(() => backends.length === 1 && backends[0]?.turns.length === 1, "the next turn");
      backends[0]?.turns[0]?.end(native);
      await idle(id);
    };
    if (what === "closes the session") {
      await manager.close(id);
    } else if (what === "writes at the computer") {
      const answer = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go on" }] });
      await next();
      expect((await answer).stopReason).toBe("end_turn");
    } else if (what === "writes on the phone") {
      (await ask(id)).end(native);
      await idle(id);
    } else {
      manager.withdraw(id, "back");
      await next();
    }
    const log = store.replayKinds(id, ["prompt", "turn_ended", "error", "closed"]).filter(({ seq }) => seq >= from);
    expect(log.map(({ kind }) => kind as string)).toEqual(kinds);
    expect(log[1]?.payload).toEqual({ stopReason: "cancelled", turn: { backend: "native:ollama/small", model: "small" } });
    expect(summed(usage(store))).toMatchObject({ turns: kinds.length === 3 ? 2 : 3, unknown: 1 });
    expect(manager.queue(id)).toEqual({ held: false, prompts: [] });
  });

  test("and when what waits at another monadd could go on: then it waits for a person", async () => {
    const dbPath = join(newDir(), "monad.db");
    const [first, state] = [monad(dbPath, { pid: 4242 }), { refuses: true, isAlive: true }];
    const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: "claude-acp" });
    const { store, manager, backends } = monad(dbPath, { pid: 5151, processAlive: () => state.isAlive, refuses: () => state.refuses });
    manager.submit(id, { promptId: "one", text: "one", deviceId: "device-1" });
    await until(() => manager.queue(id).held, "the message that waits for another model");
    expect(manager.queue(id).heldFor).toBe("choice");
    // The first one takes it over with another message, and dies in that turn.
    first.manager.submit(id, { promptId: "two", text: "two", deviceId: "device-1" });
    await until(() => first.backends[0]?.turns.length === 1, "the turn of the first one");
    first.close();
    Object.assign(state, { refuses: false, isAlive: false });
    manager.setOptions(id, { backend: "claude-acp", model: "another" });
    await Bun.sleep(50);
    expect(backends).toEqual([]);
    expect(manager.queue(id)).toMatchObject({ held: true, heldFor: "message", prompts: [{ promptId: "two" }] });
    expect(store.replayKinds(id, ["prompt", "turn_ended"]).slice(-2)).toMatchObject([{ kind: "prompt" }, { kind: "turn_ended", payload: { stopReason: "cancelled", turn: { backend: "claude-acp" } } }]);
    expect(summed(usage(store))).toMatchObject({ turns: 1, unknown: 1 });
  });

  test("but not while that monadd is there", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = monad(dbPath, { pid: 4242 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: "native:ollama/small" });
    const running = await first.ask(id);
    const next = monad(dbPath, { pid: 5151, processAlive: () => true });
    await next.manager.cancel(id);
    await next.manager.close(id);
    expect(next.store.replayKinds(id, ["turn_ended", "error"])).toEqual([]);
    running.end(native);
    await until(() => first.turns(id).length === 1, "the end of the turn");
    expect(first.turns(id).map((turn) => turn?.tokens?.length)).toEqual([1]);
  });

  test.each<[string, string, object]>([
    ["had ended", "turn_ended", { stopReason: "end_turn", turn: { backend: "native:ollama/small" } }],
    ["had ended for an older monad", "turn_ended", { stopReason: "end_turn" }],
    ["had failed", "error", { message: "it failed", turn: { backend: "native:ollama/small" } }],
  ])("is not counted once more where it %s and only its claim was left", async (_name, kind, payload) => {
    for (const end of ["recover", "cancel"]) {
      const { store, manager, id } = await abandon((store, id) => store.append(id, kind as "error", payload));
      end === "recover" ? manager.recoverStates() : await manager.cancel(id);
      expect([end, store.get(id)?.status, summed(usage(store))]).toEqual([end, "idle", expect.objectContaining({ turns: 2 })]);
    }
  });

  test("nor where its message had not gone out", async () => {
    const { store, manager, id } = await abandon((store, id) => {
      store.append(id, "error", { message: "it waits", notSent: store.lastEventOfKind(id, "prompt")?.seq, becomes: "waits" });
    });
    manager.recoverStates();
    expect(summed(usage(store))).toMatchObject({ turns: 1, unknown: 0 });
  });
});

describe("the work that Claude Code does by itself", () => {
  const update = (more: object) => ({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 9, size: 10, ...more } });
  /** The update that ends something: whose it was, and what the conversation has cost so far. */
  const done = (kind: string | undefined, amount: number) => ["update", update({ cost: { amount, currency: "USD" }, _meta: { ...(kind ? { "_claude/origin": { kind } } : {}), "_claude/model": "claude-x" } })] as const;
  const [answered, itself, byClock] = [(amount: number) => done("human", amount), (amount: number) => done("task-notification", amount), (amount: number) => done(undefined, amount)];
  const prompt = ["prompt", { sessionId: "s", prompt: [] }] as const;
  const turn = { backend: "claude-acp", model: "claude-x" };
  const ended = ["turn_ended", { stopReason: "end_turn", turn: { ...turn, tokens: [{ input: 5, cached: 0, cacheWrite: 0, output: 1 }] } }] as const;
  const failed = ["error", { message: "it failed", turn }] as const;

  // The orders in which the pinned adapter was seen to send them.
  test.each<[string, Array<readonly [string, unknown]>, turns: number, unknown: number]>([
    ["nothing", [prompt, answered(1), ended, prompt, answered(2), ended], 2, 0],
    ["after an answer, with updates on the way that have no cost", [prompt, answered(1), ended, ["update", update({ _meta: { "_claude/origin": { kind: "task-notification" } } })], itself(2)], 2, 1],
    ["twice", [prompt, answered(1), ended, itself(2), itself(3)], 3, 2],
    ["once for two commands that ended together: the first says no new cost", [prompt, answered(1), ended, itself(1), itself(2)], 2, 1],
    ["by its own clock", [prompt, answered(1), ended, byClock(2), prompt, answered(3), ended], 3, 1],
    ["before the first answer of these days", [itself(4), prompt, answered(5), ended], 2, 1],
    ["and a message is taken into it, so that its end is the turn's", [prompt, answered(1), ended, prompt, itself(3), ended], 2, 0],
    ["and one is taken into the second piece of it", [prompt, answered(1), ended, itself(2), prompt, itself(3), itself(4), ended], 4, 2],
    ["and ends in the next turn, which goes on by itself", [prompt, answered(1), ended, prompt, itself(2), answered(3), ended], 3, 1],
    ["before a turn whose answer has no such update, as for a shortening", [prompt, answered(1), ended, itself(2), prompt, ended], 3, 1],
    ["and the turn after it fails", [prompt, answered(1), ended, prompt, itself(2), failed], 3, 2],
    ["by its own clock, and answers a message with that before its own answer comes", [prompt, answered(1), ended, prompt, ended, answered(3), prompt, answered(4), ended], 4, 1],
    ["not in a turn that fails after one whose answer had no such update", [prompt, ended, prompt, answered(2), failed], 2, 1],
    ["after its program was killed, and the cost went back", [prompt, answered(9), ended, itself(1)], 2, 1],
  ])("%s", async (_name, events, turns, unknown) => {
    const { store, manager } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    // Another one at the same time has nothing to do with it.
    const other = (await manager.create({ cwd: "/tmp/repo" })).id;
    for (const [kind, payload] of events) {
      store.append(id, kind as "update", payload);
      store.append(other, ...(answered(7) as ["update", object]));
    }
    expect(summed(usage(store))).toEqual({ input: 5 * (turns - unknown), cached: 0, output: turns - unknown, turns, unknown, partial: 0 });
    expect(new Set(usage(store).map(({ backend, model, sessionId }) => [backend, model, sessionId].join()))).toEqual(new Set([`claude-acp,claude-x,${id}`]));
  });

  test("is its own also in a turn that another AI ended, whose tokens say nothing of it", async () => {
    const { store, manager } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const line = handover("limit", { backend: "claude-acp", name: "Claude" }, { backend: "codex-acp", name: "Codex" });
    const byCodex = ["turn_ended", { stopReason: "end_turn", turn: { backend: "codex-acp", tokens: [{ input: 7, cached: 0, cacheWrite: 0, output: 2 }] } }] as const;
    for (const [kind, payload] of [prompt, answered(1), ended, prompt, itself(2), ["error", line], byCodex] as const) {
      store.append(id, kind as "update", payload);
    }
    expect(usage(store).map(({ backend, tokens: { input, turns, unknownTurns } }) => [backend, input, turns, unknownTurns])).toEqual([["claude-acp", 5, 2, 1], ["codex-acp", 7, 1, 0]]);
  });

  test("is of the day on which it was done", async () => {
    const { dbPath, store, manager } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    for (const [at, [kind, payload]] of [["2026-05-01T12:00:00Z", itself(1)], ["2026-05-02T12:00:00Z", prompt], ["2026-05-02T12:00:01Z", answered(2)], ["2026-05-02T12:00:02Z", ended]] as const) {
      const { seq } = store.append(id, kind as "update", payload);
      sql(dbPath, `UPDATE events SET ts = '${new Date(at).toISOString()}' WHERE seq = ${seq}`);
    }
    expect(usage(store, "2026-05-01", "2026-05-02").map(({ day, tokens }) => [day, tokens.turns, tokens.unknownTurns])).toEqual(expect.arrayContaining([["2026-05-01", 1, 1], ["2026-05-02", 1, 0]]));
  });

  test("and nothing else is taken for it", async () => {
    const { store, manager } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const cost = { amount: 0.5, currency: "USD" };
    for (const payload of [
      update({ cost }), // As opencode says it.
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `"cost":{ and "task-notification"` } } },
      { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "t", rawInput: { kind: "task-notification", cost } } },
      { sessionId: "s", update: null },
    ]) {
      store.append(id, "update", payload as never);
    }
    expect(usage(store)).toEqual([]);
  });
});

describe("the days", () => {
  /** What a program in that time zone says: a change of TZ in one that runs is not seen everywhere. */
  function there(zone: string, code: string): unknown {
    const file = join(import.meta.dir, "../src/usage.ts");
    const { stdout, stderr, exitCode } = Bun.spawnSync(
      [process.execPath, "-e", `const { dayOf, startOfDay, usageOf } = await import(${JSON.stringify(file)}); console.log(JSON.stringify(${code}))`],
      { env: { ...process.env, TZ: zone } },
    );
    expect([exitCode, stderr.toString()]).toEqual([0, ""]);
    return JSON.parse(stdout.toString());
  }

  test("are the computer's, also where one has 23 or 25 hours", () => {
    const hours = (day: string) => `(startOfDay("${day}", 1) - startOfDay("${day}")) / 3600000`;
    expect(there("America/New_York", `[${["2026-03-08", "2026-11-01", "2026-12-31"].map(hours)}, startOfDay("2026-12-31", 1)]`)).toEqual([23, 25, 24, "2027-01-01T05:00:00.000Z"]);
    const at = ["2026-03-08T04:59:59.999Z", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z", "2026-11-02T04:59:59.999Z", "2026-11-02T05:00:00.000Z"];
    expect(there("America/New_York", `${JSON.stringify(at)}.map((at) => dayOf(new Date(at)))`)).toEqual(["2026-03-07", "2026-03-08", "2026-03-08", "2026-11-01", "2026-11-02"]);
    // Where a day begins at one o'clock, because the clocks go forward at midnight.
    expect(there("Africa/Cairo", `[${hours("2026-04-24")}, dayOf(startOfDay("2026-04-24")), dayOf(startOfDay("2026-04-23", 1))]`)).toEqual([23, "2026-04-24", "2026-04-24"]);
  });

  test("a turn is of the day on which it ended", () => {
    const event = (seq: number, ts: string) => ({ seq, sessionId: "s", ts, kind: "turn_ended", payload: { stopReason: "end_turn", turn: { backend: "claude-acp" } } });
    const events = [event(1, "2026-12-26T04:59:59.999Z"), event(2, "2026-12-26T05:00:00.000Z"), event(3, "2026-12-27T04:59:59.999Z")];
    expect(there("America/New_York", `usageOf(${JSON.stringify(events)}, () => undefined).map(({ day, tokens }) => [day, tokens.turns])`)).toEqual([["2026-12-25", 1], ["2026-12-26", 2]]);
  });

  test("have what ended from their first moment to before the next day's", async () => {
    const { dbPath, store, manager } = monad();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const [from, until] = [startOfDay("2026-12-20"), startOfDay("2026-12-21")];
    const at = [new Date(from.getTime() - 1), from, new Date(until.getTime() - 1), until];
    at.forEach((ts, n) => {
      sql(dbPath, "INSERT INTO events (session_id, ts, kind, payload) VALUES (?, ?, 'turn_ended', ?)", id, ts.toISOString(), JSON.stringify({ stopReason: `${n}` }));
    });
    expect(store.turnEnds(from, until).map(({ payload }) => (payload as { stopReason: string }).stopReason)).toEqual(["1", "2"]);
  });
});

describe("a log from before", () => {
  const hasIndex = (dbPath: string) => sql(dbPath, "SELECT 1 FROM sqlite_master WHERE name = 'idx_turn_ends'").length > 0;
  /** A log as a monad without the index left it, with ends that say nothing, or that nobody can read. */
  async function older(): Promise<{ dbPath: string; id: string }> {
    const dbPath = join(newDir(), "monad.db");
    const { store, manager, close } = monad(dbPath);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    store.append(id, "prompt", { sessionId: id, prompt: [] });
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    store.append(id, "prompt", { sessionId: id, prompt: [] });
    store.append(id, "error", { message: "it failed, and did not say whether a turn" });
    store.append(id, "prompt", { sessionId: id, prompt: [] });
    store.append(id, "turn_ended", null);
    close();
    sql(dbPath, "UPDATE events SET payload = ? WHERE seq = (SELECT MAX(seq) FROM events)", '{"stopReason": "end_');
    sql(dbPath, "DROP INDEX idx_turn_ends");
    expect(hasIndex(dbPath)).toBe(false);
    return { dbPath, id };
  }

  test("has its turns, and nobody knows what they used", async () => {
    const { dbPath, id } = await older();
    const { store } = monad(dbPath);
    expect(hasIndex(dbPath)).toBe(true);
    expect(usage(store)).toEqual([{ day: dayOf(new Date()), backend: "claude-acp", sessionId: id, tokens: { input: 0, cached: 0, output: 0, turns: 2, unknownTurns: 2 } }]);
  });

  test("gets the index also while another program writes, and opens without it where that does not end", async () => {
    const { dbPath } = await older();
    const open = `const { SessionStore } = await import(${JSON.stringify(join(import.meta.dir, "../src/store.ts"))}); const store = new SessionStore({ dbPath: process.argv[1], index: false }); console.log(store.list().length); store.close();`;
    const start = () => Bun.spawn([process.execPath, "-e", open, dbPath], { stdout: "pipe", stderr: "pipe" });
    const writer = new Database(dbPath);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const patient = start();
      await Bun.sleep(1500);
      expect(patient.exitCode).toBeNull(); // It waits.
      writer.exec("ROLLBACK");
      expect([await patient.exited, await new Response(patient.stdout).text(), hasIndex(dbPath)]).toEqual([0, "1\n", true]);

      writer.exec("DROP INDEX idx_turn_ends");
      writer.exec("BEGIN IMMEDIATE");
      const given = start();
      expect([await given.exited, await new Response(given.stdout).text(), await new Response(given.stderr).text()]).toEqual([
        0, "1\n", "monadd: the index for the usage of the sessions could not be made: database is locked\n",
      ]);
      writer.exec("ROLLBACK");
      expect(hasIndex(dbPath)).toBe(false);
    } finally {
      writer.close();
    }
  }, 60_000);

  test("is not read as a whole for some days", () => {
    const plan = sql<{ detail: string }>(monad().dbPath, `EXPLAIN QUERY PLAN SELECT seq, session_id, ts, kind, payload FROM events WHERE ${ENDS_A_TURN} AND ts >= ? AND ts < ? ORDER BY ts, seq`, "a", "b");
    expect(plan.map(({ detail }) => detail)).toEqual(["SEARCH events USING INDEX idx_turn_ends (ts>? AND ts<?)"]);
  });

  test("an end that a newer monad wrote in a form of its own is one that is not known", () => {
    const event = (payload: unknown): LoggedEvent => ({ seq: 1, sessionId: "s", ts: new Date().toISOString(), kind: "turn_ended", payload });
    const entries = usageOf([event({ stopReason: "end_turn", turn: { backend: "claude-acp", tokens: "many" } })], () => []);
    expect(entries.map(({ tokens }) => tokens)).toEqual([{ input: 0, cached: 0, output: 0, turns: 1, unknownTurns: 1 }]);
  });
});
