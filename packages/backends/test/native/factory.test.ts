import { afterEach, expect, test } from "bun:test";
import type { BackendFactory } from "@aaroncx/engine";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { createBackendFactory } from "../../src/factory.ts";
import { errors } from "./scripted.ts";

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

/** A manager over the dispatch, with two backends that only say they were chosen. */
function dispatching() {
  const started: string[] = [];
  const named = (name: string): BackendFactory => (record) => {
    started.push(`${name}: ${record.backend}`);
    return { prompt: async () => ({ stopReason: "end_turn" }), cancel: async () => {}, close: async () => {} };
  };
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  const createBackend = createBackendFactory({ claude: named("claude"), native: named("native") });
  return { started, store, manager: new SessionManager({ store, createBackend }) };
}

test("the id on the record chooses the backend", async () => {
  const { started, manager } = dispatching();
  const cwd = process.cwd();
  await manager.create({ cwd });
  await manager.create({ cwd, backend: "native:openai-compatible/org/m@http://127.0.0.1:8080/v1" });
  expect(started).toEqual([
    "claude: claude-acp",
    "native: native:openai-compatible/org/m@http://127.0.0.1:8080/v1",
  ]);
});

test("an id this monad does not know fails its own session only, and says so", async () => {
  const { started, store, manager } = dispatching();
  const record = manager.createRecord({ cwd: process.cwd() });
  const db = (store as unknown as { db: { run(sql: string, values: string[]): void } }).db;
  db.run("UPDATE sessions SET backend = ? WHERE id = ?", ["native:gemini/x", record.id]);
  const message = `session ${record.id} names backend "native:gemini/x", which this monad cannot run`;
  const prompt = { sessionId: record.id, prompt: [{ type: "text" as const, text: "hi" }] };
  expect(await manager.prompt(record.id, prompt).catch(String)).toBe(`Error: ${message}`);
  expect(errors(store.replay(record.id))).toEqual([message]);
  expect(started).toEqual([]);
  expect(manager.list().map(({ backend }) => backend)).toEqual(["native:gemini/x"]);
});
