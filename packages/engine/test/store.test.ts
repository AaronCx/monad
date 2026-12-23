import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { SessionStore } from "../src/store.ts";

let dirs: string[] = [];
let stores: SessionStore[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-store-"));
  dirs.push(dir);
  return join(dir, "monad.db");
}

function openStore(dbPath = tempDbPath()): SessionStore {
  const store = new SessionStore({ dbPath });
  stores.push(store);
  return store;
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const now = new Date().toISOString();
  return {
    id: Bun.randomUUIDv7(),
    cwd: "/tmp/repo",
    backend: "claude-acp",
    mode: "interactive",
    status: "idle",
    // M2 records had no trust level; the column and the default arrived with
    // decision record 0009, so the fixture states one explicitly.
    trust: "trusted",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

describe("SessionStore trust column", () => {
  test("a row written before decision record 0009 reads back as untrusted", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const record = store.create(makeRecord({ mode: "review" }));
    // Simulate an M2 row: the column exists after the migration but holds
    // NULL, which is exactly what ALTER TABLE ADD COLUMN leaves behind.
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL WHERE id = $id").run({ id: record.id });
    db.close();

    expect(store.get(record.id)?.trust).toBe("untrusted");
    expect(store.list().find((r) => r.id === record.id)?.trust).toBe("untrusted");
  });

  test("a trust level survives a round trip", () => {
    const store = openStore();
    const trusted = store.create(makeRecord({ trust: "trusted" }));
    const untrusted = store.create(makeRecord({ trust: "untrusted" }));
    expect(store.get(trusted.id)?.trust).toBe("trusted");
    expect(store.get(untrusted.id)?.trust).toBe("untrusted");
  });
});

describe("SessionStore backend column", () => {
  /** Inserts a row the way an M1 monad wrote it: no trust, diff or PR columns set. */
  function insertRaw(dbPath: string, backend: string): string {
    const id = Bun.randomUUIDv7();
    const now = new Date().toISOString();
    const db = new Database(dbPath, { strict: true });
    db.query(
      `INSERT INTO sessions (id, cwd, backend, mode, status, created_at, updated_at)
       VALUES ($id, '/tmp/repo', $backend, 'interactive', 'idle', $now, $now)`,
    ).run({ id, backend, now });
    db.close();
    return id;
  }

  test("a row an M1 monad wrote reads back unchanged", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const id = insertRaw(dbPath, "claude-acp");
    expect(store.get(id)?.backend).toBe("claude-acp");
    expect(store.list().map((r) => r.id)).toEqual([id]);
  });

  test("a native id survives a round trip", () => {
    const store = openStore();
    const backend = "native:openai-compatible/Qwen/Qwen3.5-9B@http://127.0.0.1:8080/v1";
    const record = store.create(makeRecord({ backend }));
    expect(store.get(record.id)?.backend).toBe(backend);
  });

  test("a backend this monad cannot run still reads and lists, but is never created", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const known = store.create(makeRecord());
    const id = insertRaw(dbPath, "later:future/x");
    expect(store.get(id)?.backend).toBe("later:future/x");
    expect(store.list().map((r) => r.id)).toEqual([known.id, id]);
    expect(() => store.create(makeRecord({ backend: "later:future/x" }))).toThrow(/backend/);
    expect(store.list()).toHaveLength(2);
  });
});

describe("SessionStore events", () => {
  // Every append is its own transaction, synced to disk before it returns: 6 ms
  // each on GitHub's Windows runner, so 6.3 s for this test there (0.1 s on a
  // Mac mini), past bun's default timeout of 5 s.
  test("append then replay keeps ordering across 1000 events", () => {
    const store = openStore();
    const record = store.create(makeRecord());
    for (let i = 0; i < 1000; i++) {
      store.append(record.id, "update", { i });
    }
    const events = store.replay(record.id);
    expect(events).toHaveLength(1000);
    for (let i = 0; i < 1000; i++) {
      expect(events[i]?.payload).toEqual({ i });
      if (i > 0) {
        expect(events[i]!.seq).toBeGreaterThan(events[i - 1]!.seq);
      }
    }
  }, 60_000);

  test("replay from a sequence number is inclusive", () => {
    const store = openStore();
    const record = store.create(makeRecord());
    const appended = [];
    for (let i = 0; i < 10; i++) {
      appended.push(store.append(record.id, "update", { i }));
    }
    const fromSeq = appended[6]!.seq;
    const events = store.replay(record.id, fromSeq);
    expect(events.map((e) => e.seq)).toEqual(appended.slice(6).map((e) => e.seq));
    expect(events[0]?.payload).toEqual({ i: 6 });
  });

  test("replay only returns the requested session's events, in order", () => {
    const store = openStore();
    const a = store.create(makeRecord());
    const b = store.create(makeRecord());
    for (let i = 0; i < 20; i++) {
      store.append(i % 2 === 0 ? a.id : b.id, "update", { i });
    }
    const eventsA = store.replay(a.id);
    const eventsB = store.replay(b.id);
    expect(eventsA).toHaveLength(10);
    expect(eventsB).toHaveLength(10);
    expect(eventsA.every((e) => e.sessionId === a.id)).toBe(true);
    expect(eventsA.map((e) => (e.payload as { i: number }).i)).toEqual([
      0, 2, 4, 6, 8, 10, 12, 14, 16, 18,
    ]);
  });

  test("payloads round trip verbatim, vendor _meta included", () => {
    const store = openStore();
    const record = store.create(makeRecord());
    const payload = {
      sessionId: "vendor-id",
      update: { sessionUpdate: "usage_update", tokens: { input: 10, output: 3 } },
      _meta: { "vendor/extra": [1, 2, 3] },
    };
    store.append(record.id, "update", payload);
    expect(store.replay(record.id)[0]?.payload).toEqual(payload);
  });

  test("events survive close and reopen (daemon restart)", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", { text: "hello" });
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });
    store.close();

    const reopened = openStore(dbPath);
    const events = reopened.replay(record.id);
    expect(events.map((e) => e.kind)).toEqual(["prompt", "turn_ended"]);
    expect(reopened.get(record.id)?.cwd).toBe("/tmp/repo");
  });
});

describe("what waits for the disk", () => {
  const FULL = 2;
  const NORMAL = 1;

  test("every commit but that of a streamed update", () => {
    const store = openStore();
    const db = (store as unknown as { db: Database }).db;
    const { query } = db;
    const level = () => (query.call(db, "PRAGMA synchronous").get() as { synchronous: number }).synchronous;
    const seen: [string, number][] = [];
    const spy = spyOn(db, "query").mockImplementation(((sql: string) => {
      const written = /^\s*(INSERT INTO (?:events|sessions)|UPDATE sessions SET \w+)/.exec(sql)?.[1];
      if (written !== undefined) {
        seen.push([written, level()]);
      }
      return query.call(db, sql);
    }) as typeof query);
    try {
      const { id } = store.create(makeRecord());
      store.append(id, "update", { update: {} });
      store.append(id, "permission_resolved", { outcome: "selected" });
      store.append(id, "update", { update: {} });
      store.setMode(id, "review");
      store.setExecAllowlist(id, ["bun test"]);
      expect(() => store.append(Bun.randomUUIDv7(), "update", { update: {} })).toThrow();
      store.append(id, "prompt", {});
    } finally {
      spy.mockRestore();
    }
    // updated_at is written in the transaction of the append it belongs to.
    expect(seen.filter(([what]) => what !== "UPDATE sessions SET updated_at")).toEqual([
      ["INSERT INTO sessions", FULL],
      ["INSERT INTO events", NORMAL],
      ["INSERT INTO events", FULL],
      ["INSERT INTO events", NORMAL],
      ["UPDATE sessions SET mode", FULL],
      ["UPDATE sessions SET exec_allowlist", FULL],
      // One that fails, tried with the index and without, and the level is back after it.
      ["INSERT INTO events", NORMAL],
      ["INSERT INTO events", NORMAL],
      ["INSERT INTO events", FULL],
    ]);
    expect(level()).toBe(FULL);
  });
});

test.each(["ordinary", "mixed"])("opening an %s database that has its tables waits for no writer", (kind) => {
  const dbPath = tempDbPath();
  const mixed = kind === "mixed";
  const open = () => {
    const store = new SessionStore({ dbPath, mixed });
    stores.push(store);
    return store;
  };
  open().close();
  const writer = new Database(dbPath);
  try {
    writer.exec("BEGIN IMMEDIATE");
    // It failed with "database is locked" once its 5 s wait was over.
    expect(open().list()).toEqual([]);
  } finally {
    writer.close();
  }
}, 20_000);

test.each([["sessions", "permissions"], ["prompt_queue", "with_denial"]])("a database of before whose %s cannot get the column %s now is not opened, and is whole at the next start", (table, column) => {
  const dbPath = tempDbPath();
  openStore(dbPath).close();
  const writer = new Database(dbPath);
  writer.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  const { exec } = Database.prototype;
  let failed: Database | undefined;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
    failed = this;
    return exec.call(this, sql.replace("busy_timeout = 5000", "busy_timeout = 20"));
  });
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(() => openStore(dbPath)).toThrow("database is locked");
  } finally {
    spy.mockRestore();
    writer.close();
  }
  expect(() => failed?.exec("SELECT 1")).toThrow("closed"); // On Windows its folder could not be removed otherwise.
  const store = openStore(dbPath);
  const { id } = store.create(makeRecord());
  store.writing.enqueue(id, { promptId: "p1", text: "p1", withDenial: true });
  store.setPermissions(id, undefined, { permissions: "skip", deviceId: "d", pid: process.pid });
  expect([store.writing.queue(id), store.get(id)]).toMatchObject([[{ promptId: "p1", withDenial: true }], { permissions: "skip" }]);
});

test("a new database is made after the process that writes to it, and gets every table", async () => {
  const dbPath = tempDbPath();
  // Two monads that open the same new file: the second one finds no tables while the first one makes them.
  const writer = Bun.spawn([
    process.execPath, "--no-env-file", "--no-install", "-e", `
      import { Database } from "bun:sqlite";
      const db = new Database(process.env.DB, { create: true });
      db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; CREATE TABLE other (id INTEGER)");
      console.log("writing");
      Bun.sleepSync(500);
      db.exec("COMMIT");
      db.close();
    `,
  ], { env: { ...process.env, DB: dbPath }, stdout: "pipe" });
  await writer.stdout.getReader().read();
  // A transaction that has read already does not wait for a writer: without the write lock from its start this fails.
  const store = openStore(dbPath);
  const record = store.create(makeRecord());
  store.append(record.id, "prompt", {});
  expect(store.list().map(({ id }) => id)).toEqual([record.id]);
  expect(await writer.exited).toBe(0);
}, 20_000);

test("what the sessions run on and agreed to counts until they are closed, each thing once", () => {
  const store = openStore();
  expect(store.providersInUse()).toEqual({ backends: [], providers: [] });
  const add = (backend: string, agreed: [string, string][] = [], status: SessionRecord["status"] = "idle") =>
    store.create(makeRecord({ backend, status }), agreed);
  add("claude-acp");
  const chat = add("native:ollama/qwen3:8b", [["ollama", "1"]]);
  add("native:ollama/qwen3:8b", [["ollama", "1"], ["anthropic", "company"]], "running");
  add("native:ollama/qwen3:8b", [["ollama", "1"]], "waiting_for_permission");
  add("native:pc/old", [["pc", "2"]], "closed");
  add("native:mini/from-before");
  const { backends, providers } = store.providersInUse();
  expect([backends.sort(), providers.sort()]).toEqual([["native:mini/from-before", "native:ollama/qwen3:8b"], ["anthropic", "ollama"]]);
  store.setOptions(chat.id, chat.backend, { backend: "native:pc/m" }, [["pc", "2"]]);
  expect(store.providersInUse().providers.sort()).toEqual(["anthropic", "ollama", "pc"]);
});

describe("SessionStore sessions", () => {
  test("create, get, list", () => {
    const store = openStore();
    const first = store.create(makeRecord());
    const second = store.create(makeRecord());
    expect(store.get(first.id)).toEqual(first);
    expect(store.list().map((s) => s.id)).toEqual([first.id, second.id]);
    expect(store.get(Bun.randomUUIDv7())).toBeUndefined();
  });

  test("setStatus and setAgentSessionId update the record", () => {
    const store = openStore();
    const record = store.create(makeRecord());
    store.setStatus(record.id, "waiting_for_permission");
    store.setAgentSessionId(record.id, "vendor-session-1");
    const updated = store.get(record.id);
    expect(updated?.status).toBe("waiting_for_permission");
    expect(updated?.agentSessionId).toBe("vendor-session-1");
  });

  test("setStatus on an unknown session throws", () => {
    const store = openStore();
    expect(() => store.setStatus(Bun.randomUUIDv7(), "idle")).toThrow(/unknown session/);
  });
});
