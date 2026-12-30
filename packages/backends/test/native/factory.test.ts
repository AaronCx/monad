import { afterEach, expect, test } from "bun:test";
import type { BackendFactory } from "@aaroncx/engine";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import type { SessionRecord } from "@aaroncx/protocol";
import { createBackendFactory } from "../../src/factory.ts";
import { errors } from "./scripted.ts";

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

/** A manager over the dispatch, with backends that only say they were chosen. */
function dispatching() {
  const started: string[] = [];
  const named = (name: string): BackendFactory => (record) => {
    started.push(`${name}: ${record.backend}`);
    return { prompt: async () => ({ stopReason: "end_turn" }), cancel: async () => {}, close: async () => {} };
  };
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  const createBackend = createBackendFactory({ claude: named("claude"), claudeLocal: named("claude-local"), codex: named("codex"), opencode: named("opencode"), native: named("native") });
  return { started, store, manager: new SessionManager({ store, createBackend }) };
}

test("the id on the record chooses the backend", async () => {
  const { started, manager } = dispatching();
  const cwd = process.cwd();
  await manager.create({ cwd });
  await manager.create({ cwd, backend: "claude-local:ollama/qwen3:8b" });
  await manager.create({ cwd, backend: "codex-acp" });
  await manager.create({ cwd, backend: "opencode-acp", model: "anthropic/claude-x" });
  await manager.create({ cwd, backend: "native:openai-compatible/org/m@http://127.0.0.1:8080/v1" });
  expect(started).toEqual([
    "claude: claude-acp",
    "claude-local: claude-local:ollama/qwen3:8b",
    "codex: codex-acp",
    "opencode: opencode-acp",
    "native: native:openai-compatible/org/m@http://127.0.0.1:8080/v1",
  ]);
});

test("shutdown reaches a backend of each kind that is still starting", async () => {
  const stopped: string[] = [];
  // Never hands a backend back by itself, like a vendor that does not answer initialize.
  const hanging = (name: string): BackendFactory => (_record, _hooks, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        stopped.push(name);
        reject(new Error("stopped"));
      });
    });
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  const createBackend = createBackendFactory({ claude: hanging("claude"), claudeLocal: hanging("claude-local"), codex: hanging("codex"), opencode: hanging("opencode"), native: hanging("native") });
  const manager = new SessionManager({ store, createBackend });
  const cwd = process.cwd();
  const starts = [{}, { backend: "claude-local:ollama/qwen3:8b" }, { backend: "codex-acp" }, { backend: "opencode-acp", model: "xai/grok-x" }, { backend: "native:openai-compatible/m@http://127.0.0.1:8080/v1" }].map((more) =>
    manager.create({ cwd, ...more }).catch(() => {}),
  );
  await manager.shutdown();
  await Promise.all(starts);
  expect(stopped.sort()).toEqual(["claude", "claude-local", "codex", "native", "opencode"]);
});

test("an id this monad does not know fails its own session only, and says so", async () => {
  const { started, store, manager } = dispatching();
  const record = manager.createRecord({ cwd: process.cwd() });
  const db = (store as unknown as { db: { run(sql: string, values: string[]): void } }).db;
  db.run("UPDATE sessions SET backend = ? WHERE id = ?", ["native:Gemini/x", record.id]);
  const message = `session ${record.id} names backend "native:Gemini/x", which this monad cannot run`;
  const prompt = { sessionId: record.id, prompt: [{ type: "text" as const, text: "hi" }] };
  expect(await manager.prompt(record.id, prompt).catch(String)).toBe(`Error: ${message}`);
  expect(errors(store.replay(record.id))).toEqual([message]);
  expect(started).toEqual([]);
  expect(manager.list().map(({ backend }) => backend)).toEqual(["native:Gemini/x"]);
});

test("no other id starts anything, least of all Claude under the name of another harness", () => {
  const started: string[] = [];
  const starts = (name: string): BackendFactory => () => {
    started.push(name);
    throw new Error("started");
  };
  const create = createBackendFactory({ claude: starts("claude"), claudeLocal: starts("claude-local"), codex: starts("codex"), opencode: starts("opencode"), native: starts("native") });
  for (const backend of ["Codex-acp", "codex-acp ", "codex", "opencode", "OpenCode-acp", "claude", "Claude-acp", "claude-acp ", "claude-local", "Claude-local:ollama/m", "native", "native:", "toString", ""]) {
    const record = { id: "s", backend } as unknown as SessionRecord;
    expect(() => create(record, {} as never, new AbortController().signal)).toThrow(
      `session s names backend "${backend}", which this monad cannot run`,
    );
  }
  expect(started).toEqual([]);
});
