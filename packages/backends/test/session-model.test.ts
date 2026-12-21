import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { type BackendHooks, SessionManager, SessionOptionError, SessionStore } from "@aaroncx/engine";
import { createBackendFactory, createClaudeBackend } from "../src/index.ts";

/**
 * The model and effort a session keeps (decision record 0014, milestone 3b): set through the vendor's own config
 * options at every start and every restore, before any prompt; a value the vendor does not offer stops the start
 * with SessionOptionError and is never replaced by another; what the vendor offers is noted for the phone's list.
 * A native session's model is its id's, and it has no effort.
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
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE, `--log=${log}`, ...flags] }),
  });
  cleanups.push(() => manager.shutdown());
  return { manager, log };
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
    const factory = createBackendFactory({
      claude: () => {
        throw new Error("not this one");
      },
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
