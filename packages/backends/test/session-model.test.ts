import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { type BackendHooks, type QueueVerdict, type SessionBackend, SessionManager, SessionOptionError, SessionStore } from "@aaroncx/engine";
import { createBackendFactory, createClaudeBackend } from "../src/index.ts";

/**
 * The model and effort a session keeps (decision record 0014, milestone 3b): set through the vendor's own config
 * options at every start and every restore, before any prompt; a value the vendor does not offer stops the start
 * with SessionOptionError and is never replaced by another; what the vendor offers is noted for the phone's list.
 * Another choice for a session that is there reaches the vendor before the next prompt, and a prompt whose model the
 * vendor refuses never does. A native session's model is its id's, and it has no effort.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-model-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Logged {
  pid: number;
  method: string;
  configId?: string;
  value?: string;
  model?: string;
  effort?: string;
}

function logged(file: string): Logged[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Logged);
}

function setup(dir: string, store: SessionStore, ...flags: string[]) {
  const log = join(dir, "vendor.jsonl");
  const start = createClaudeBackend({ command: [process.execPath, FIXTURE, `--log=${log}`, ...flags] });
  const backends: SessionBackend[] = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    createBackend: async (...args) => {
      const backend = await start(...args);
      backends.push(backend);
      return backend;
    },
  });
  cleanups.push(() => manager.shutdown());
  return { manager, log, backends };
}

function fileStore(dir: string): SessionStore {
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  cleanups.push(() => store.close());
  return store;
}

const say = (id: string, text: string) => ({ sessionId: id, prompt: [{ type: "text" as const, text }] });

describe("Claude's model and effort", () => {
  test("are set before the first prompt, and again after a restore", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const first = setup(dir, store);
    const record = await first.manager.create({ cwd: dir, model: "opus", effort: "high" });
    await first.manager.prompt(record.id, say(record.id, "hello"));
    await first.manager.shutdown();
    const again = setup(dir, store);
    await again.manager.prompt(record.id, say(record.id, "after a restart"));
    const calls = logged(first.log);
    const pids = [...new Set(calls.map((call) => call.pid))];
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      const own = calls.filter((call) => call.pid === pid && call.method !== "start");
      // The model first, then the effort, then the prompt, which runs on both.
      expect(own.map((call) => [call.method, call.configId ?? call.model])).toEqual([
        [own[0]?.method, undefined],
        ["session/set_config_option", "model"],
        ["session/set_config_option", "effort"],
        ["session/prompt", "opus"],
      ]);
      expect(own.at(-1)).toMatchObject({ effort: "high" });
    }
    expect(calls.filter((call) => call.method === "session/load")).toHaveLength(1);
    // What the vendor offers is noted, the efforts of the model it had.
    expect(store.writing.catalog("claude-acp")).toMatchObject({
      models: expect.arrayContaining([{ id: "haiku", name: "Haiku" }, expect.objectContaining({ id: "opus", efforts: ["default", "low", "medium", "high"] })]),
    });
  });

  test("a model or effort the vendor does not offer stops the start, and nothing runs on another", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log } = setup(dir, store);
    const wrongModel = manager.createRecord({ cwd: dir, model: "gpt-9" });
    let error: unknown;
    try {
      await manager.activate(wrongModel.id);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(SessionOptionError);
    expect((error as SessionOptionError).option).toBe("model");
    const wrongEffort = manager.createRecord({ cwd: dir, model: "haiku", effort: "high" });
    await expect(manager.activate(wrongEffort.id)).rejects.toMatchObject({ option: "effort" });
    expect(logged(log).filter((call) => call.method === "session/prompt")).toEqual([]);
    // The offer was noted all the same.
    expect(store.writing.catalog("claude-acp")).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: "sonnet" })]) });
  });

  test("are set again before a prompt when the vendor changed them on its own, so the model shown is the one that runs", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log } = setup(dir, store);
    const record = await manager.create({ cwd: dir, model: "opus", effort: "high" });
    await manager.prompt(record.id, say(record.id, "one"));
    // The vendor switches to another model by itself during this turn, and says so.
    await manager.prompt(record.id, say(record.id, "two fake-agent:switch-model=haiku"));
    await manager.prompt(record.id, say(record.id, "three"));
    const prompts = logged(log).filter((call) => call.method === "session/prompt");
    expect(prompts.map((call) => [call.model, call.effort])).toEqual([
      ["opus", "high"],
      ["opus", "high"],
      ["opus", "high"],
    ]);
    expect(store.get(record.id)).toMatchObject({ model: "opus", effort: "high" });
  });

  test("another choice reaches the vendor before the next prompt, and an effort left out is its own again", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log } = setup(dir, store);
    const { id } = await manager.create({ cwd: dir, model: "opus", effort: "high" });
    const choose = (model: string, effort?: string) => manager.setOptions(id, { backend: "claude-acp", model, effort });
    await manager.prompt(id, say(id, "one"));
    choose("haiku");
    await manager.prompt(id, say(id, "two"));
    choose("sonnet", "low");
    await manager.prompt(id, say(id, "three"));
    // The vendor takes an effort along to the next model that has it, also when the session does not.
    choose("opus");
    await manager.prompt(id, say(id, "four"));
    await manager.prompt(id, say(id, "five"));
    const calls = logged(log).filter((call) => ["session/prompt", "session/set_config_option"].includes(call.method));
    expect(calls.map(({ configId, value, model, effort }) => (configId ? `${configId}=${value}` : `runs ${model}, ${effort}`))).toEqual([
      "model=opus",
      "effort=high",
      "runs opus, high",
      "model=haiku",
      "runs haiku, default",
      "model=sonnet",
      "effort=low",
      "runs sonnet, low",
      "model=opus",
      "effort=default",
      "runs opus, default",
      "runs opus, default",
    ]);
    // The efforts of each model are known from when it ran.
    expect(store.writing.catalog("claude-acp")).toMatchObject({
      models: [
        { id: "default", efforts: ["default", "low", "medium", "high"] },
        { id: "opus", efforts: ["default", "low", "medium", "high"] },
        { id: "sonnet", efforts: ["default", "low", "medium", "high"] },
        { id: "haiku", efforts: ["default"] },
      ],
    });
    expect(new Set(calls.map(({ pid }) => pid)).size).toBe(1);
  }, 60_000);

  test("a model that the vendor drops, as it runs or as it starts again, keeps the message until another is chosen", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const first = setup(dir, store);
    const { id } = await first.manager.create({ cwd: dir, model: "opus" });
    const listed = (key: string) => (store.writing.catalog(key) as { models: Array<{ id: string }> }).models.map((model) => model.id);
    const models = () => listed(id);
    const refused = async (manager: SessionManager, promptId: string) => {
      const failed = Promise.withResolvers<unknown>();
      const watch = manager.watch(id, store.newestSeq(id), ({ kind, payload }) => {
        if (kind === "error") failed.resolve(payload);
      });
      manager.submit(id, { promptId, text: promptId });
      const payload = await failed.promise;
      watch.close();
      expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId }] });
      return payload;
    };
    const goesOn = async (manager: SessionManager, model: string) => {
      const ended = Promise.withResolvers<void>();
      const watch = manager.watch(id, store.newestSeq(id), ({ kind }) => {
        if (kind === "turn_ended") ended.resolve();
      });
      manager.setOptions(id, { backend: "claude-acp", model });
      await ended.promise;
      watch.close();
    };

    await first.manager.prompt(id, say(id, "fake-agent:drop-model=opus"));
    expect(models()).toEqual(["default", "sonnet", "haiku"]);
    expect(await refused(first.manager, "while-it-runs")).toEqual({
      message:
        'the vendor does not offer model "opus" (offered: default, sonnet, haiku). The message waits: choose another model, and it is sent.',
      refused: "model",
      promptId: "while-it-runs",
      waits: "choice",
      notSent: store.lastEventOfKind(id, "prompt")?.seq,
      becomes: "waits",
    });
    // Another folder may have it still, so the list for starts keeps it.
    expect(listed("claude-acp")).toEqual(["default", "opus", "sonnet", "haiku"]);
    await goesOn(first.manager, "sonnet");
    await first.manager.shutdown();

    const second = setup(dir, store, "--drop-model=sonnet");
    await refused(second.manager, "as-it-starts");
    expect(models()).toEqual(["default", "opus", "haiku"]);
    await goesOn(second.manager, "opus");

    const prompts = logged(first.log).filter((call) => call.method === "session/prompt") as Array<Logged & { text: string }>;
    expect(prompts.map(({ text, model }) => [text, model])).toEqual([
      ["fake-agent:drop-model=opus", "opus"],
      ["while-it-runs", "sonnet"],
      ["as-it-starts", "opus"],
    ]);
  }, 60_000);

  test("a vendor whose process died is started again for the next message, and no model is blamed for it", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log, backends } = setup(dir, store);
    const { id } = await manager.create({ cwd: dir, model: "opus" });
    const prompts = () => logged(log).filter((call) => call.method === "session/prompt") as Array<Logged & { text: string }>;
    const dies = async () => {
      process.kill(prompts().at(-1)?.pid as number, "SIGKILL");
      while (!backends.at(-1)?.ended) {
        await Bun.sleep(5);
      }
    };
    await manager.prompt(id, say(id, "one"));
    await dies();
    manager.setOptions(id, { backend: "claude-acp", model: "sonnet" });
    await manager.prompt(id, say(id, "two"));
    await dies();
    await manager.prompt(id, say(id, "three"));
    expect(prompts().map(({ text, model }) => [text, model])).toEqual([
      ["one", "opus"],
      ["two", "sonnet"],
      ["three", "sonnet"],
    ]);
    expect(new Set(prompts().map(({ pid }) => pid)).size).toBe(3);
    // Each new process has the conversation of the last one.
    expect(logged(log).filter((call) => call.method === "session/load")).toHaveLength(2);
    expect(store.replay(id).filter(({ kind }) => kind === "error")).toEqual([]);
  }, 60_000);

  test("a vendor that dies as it is asked for a model is not said to have refused it", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager } = setup(dir, store, "--exit-at-config=haiku");
    const { id } = await manager.create({ cwd: dir, model: "opus" });
    manager.setOptions(id, { backend: "claude-acp", model: "haiku" });
    const failed = Promise.withResolvers<unknown>();
    manager.watch(id, store.newestSeq(id), ({ kind, payload }) => {
      if (kind === "error") failed.resolve(payload);
    });
    manager.submit(id, { promptId: "p1", text: "one" });
    expect(await failed.promise).toEqual({ message: "ACP connection closed", notSent: store.lastEventOfKind(id, "prompt")?.seq, becomes: "dropped" });
    expect(manager.queue(id)).toEqual({ held: false, prompts: [] });
  }, 60_000);

  test("a cancel while they are set again keeps the message from the vendor", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log } = setup(dir, store);
    const record = await manager.create({ cwd: dir, model: "opus", effort: "high" });
    await manager.prompt(record.id, say(record.id, "one fake-agent:switch-model=haiku fake-agent:hold-next-config"));
    const before = logged(log).length;
    // The agent reports the model change, but cannot finish the request before it sees the cancel.
    const resetting = Promise.withResolvers<SessionNotification["update"]>();
    const watch = manager.watch(record.id, store.newestSeq(record.id), (event) => {
      if (event.kind !== "update") return;
      const { update } = event.payload as SessionNotification;
      if (update.sessionUpdate === "config_option_update") resetting.resolve(update);
    });
    try {
      const turn = manager.prompt(record.id, say(record.id, "two"));
      expect(await Promise.race([resetting.promise, turn])).toMatchObject({ sessionUpdate: "config_option_update" });
      await manager.cancel(record.id);
      expect((await turn).stopReason).toBe("cancelled");
    } finally {
      watch.close();
    }
    const calls = logged(log).slice(before);
    expect(calls[0]).toMatchObject({ method: "session/set_config_option", configId: "model", value: "opus" });
    expect(calls[1]?.method).toBe("session/cancel");
    expect(calls.some((call) => call.method === "session/prompt")).toBe(false);
  });

  // The model is set right before the message, and the vendor may take its time for that. What the message was judged by as
  // its turn began is old by then.
  test.each([
    ["its phone is revoked", false],
    ["its phone may not write there any more", true],
    ["the computer switches the session to fix mode, and it has no signature", true],
    ["another monadd closes the session", false],
    ["monadd ends", true],
  ])("a message does not go out when, while they are set, %s (it waits then: %p)", async (what, waits) => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log, backends } = setup(dir, store);
    let verdict: QueueVerdict = "start";
    manager.gateQueue(() => verdict);
    // As a session that a phone began: this vendor takes fix mode in place, also while a turn runs.
    const { id } = await manager.create({ cwd: dir, model: "opus", trust: "untrusted" });
    await manager.prompt(id, say(id, "one fake-agent:switch-model=haiku fake-agent:hold-next-config"));
    const setting = Promise.withResolvers<void>();
    const watch = manager.watch(id, store.newestSeq(id), ({ kind, payload }) => {
      kind === "update" && (payload as SessionNotification).update.sessionUpdate === "config_option_update" && setting.resolve();
    });
    manager.submit(id, { promptId: "p1", text: "two", deviceId: "device-1" });
    await setting.promise;
    watch.close();

    if (what.startsWith("its phone")) {
      verdict = what.endsWith("revoked") ? "withdraw" : "hold";
    } else if (what.startsWith("the computer")) {
      expect((await manager.setMode(id, "fix")).mode).toBe("fix");
    } else if (what.startsWith("another")) {
      store.setStatus(id, "closed");
    } else {
      await manager.shutdown();
    }
    writeFileSync(join(dir, "config"), "");
    while (manager.inTurn(id)) {
      await Bun.sleep(5);
    }
    const prompts = logged(log).filter((call) => call.method === "session/prompt") as Array<Logged & { text: string }>;
    expect(prompts.map(({ text }) => text)).toEqual([expect.stringContaining("one")]);
    expect(manager.queue(id)).toMatchObject({ held: waits, prompts: waits ? [{ promptId: "p1" }] : [] });
    expect(backends).toHaveLength(1);
  }, 60_000);

  // The refusal stops the vendor, which has the model to take and not the message yet.
  test.each([false, true])("a message on its way while the vendor refuses fix mode goes out once, to the next one (signed: %p)", async (signed) => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log, backends } = setup(dir, store, "--refuse-mode-after=1");
    const { id } = await manager.create({ cwd: dir, model: "opus", trust: "untrusted" }); // It takes fix mode in place.
    await manager.prompt(id, say(id, "one fake-agent:switch-model=haiku fake-agent:hold-next-config"));
    const setting = Promise.withResolvers<void>();
    const watch = manager.watch(id, store.newestSeq(id), ({ kind, payload }) => {
      kind === "update" && (payload as SessionNotification).update.sessionUpdate === "config_option_update" && setting.resolve();
    });
    manager.submit(id, { promptId: "p1", text: "two", signed });
    manager.submit(id, { promptId: "p2", text: "three", signed });
    await setting.promise;
    watch.close();
    // Not with `rejects`: Bun waits for that in place, here in the vendor's own output, and on Windows no more of it comes then.
    const refused = await manager.setMode(id, "fix").then(() => undefined, (error: Error) => error.message);
    expect(refused).toContain("refusing set_mode");
    while (manager.inTurn(id)) {
      await Bun.sleep(5);
    }
    const prompts = logged(log).filter((call) => call.method === "session/prompt") as Array<Logged & { text: string }>;
    expect(prompts.map(({ text }) => text)).toEqual([expect.stringContaining("one"), "two", "three"]);
    expect(new Set(prompts.map(({ pid }) => pid)).size).toBe(2);
    expect([store.get(id)?.mode, backends.length, manager.queue(id)]).toEqual(["interactive", 2, { held: false, prompts: [] }]);
  }, 60_000);

  test("a vendor that answers a choice and keeps its own value stops the start", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager, log } = setup(dir, store, "--ignore-config-values");
    const record = manager.createRecord({ cwd: dir, model: "opus" });
    let error: unknown;
    try {
      await manager.activate(record.id);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(SessionOptionError);
    expect((error as SessionOptionError).option).toBe("model");
    expect(logged(log).filter((call) => call.method === "session/set_config_option")).toHaveLength(1);
    expect(logged(log).filter((call) => call.method === "session/prompt")).toEqual([]);
  });

  test("a vendor without config options refuses any choice, and takes none", async () => {
    const dir = tempDir();
    const store = fileStore(dir);
    const { manager } = setup(dir, store, "--no-config-options");
    const record = manager.createRecord({ cwd: dir, model: "opus" });
    await expect(manager.activate(record.id)).rejects.toBeInstanceOf(SessionOptionError);
    const plain = await manager.create({ cwd: dir });
    expect(plain.status).toBe("idle");
  });
});

describe("a native session", () => {
  test("runs the model its id names, and has no effort", async () => {
    let started = 0;
    const notThisOne = () => {
      throw new Error("not this one");
    };
    const factory = createBackendFactory({
      claude: notThisOne,
      claudeLocal: notThisOne,
      codex: notThisOne,
      opencode: notThisOne,
      native: () => {
        started += 1;
        return { prompt: async () => ({ stopReason: "end_turn" }), cancel: async () => {}, close: async () => {} };
      },
    });
    const base = {
      id: Bun.randomUUIDv7(),
      cwd: "/tmp",
      backend: "native:openai-compatible/qwen",
      mode: "interactive" as const,
      status: "idle" as const,
      trust: "trusted" as const,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };
    const hooks = {} as BackendHooks;
    const signal = new AbortController().signal;
    await factory({ ...base, model: "qwen" }, hooks, signal);
    expect(() => factory({ ...base, model: "llama" }, hooks, signal)).toThrow(SessionOptionError);
    expect(() => factory({ ...base, effort: "high" }, hooks, signal)).toThrow(SessionOptionError);
    expect(started).toBe(1);
  });
});
