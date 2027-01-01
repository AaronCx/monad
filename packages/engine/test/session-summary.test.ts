import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventKind, SessionRecord } from "@aaroncx/protocol";
import { isSuperseded } from "../src/pages.ts";
import { SessionStore } from "../src/store.ts";
import { LAST_LINE_MAX, LAST_LINE_WINDOW, lastLineOf, SummaryTracker } from "../src/summary.ts";
import { chunk, commands, config, handover, prompt, thought, toolCall, toolUpdate, usage } from "./fixtures/log-events.ts";

/**
 * What the phone's list shows of each session's log (decision record 0014, milestone 3a): kept as the log
 * grows, the same whenever monad stopped, and cheap to list.
 */

const TOKEN = ["ghp_", "aB3dE5fG7hJ9", "kL1mN3pQ5rS7", "tU9vW1xY3zA5"].join("");

let dirs: string[] = [];
let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // Closed by the test.
    }
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-summary-"));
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
    trust: "trusted",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

type Step = [EventKind, unknown];

/** A session with two turns: text, a thought, tool calls, a failed second turn, and lists sent again and again. */
function script(id: string): Step[] {
  return [
    ["session_created", { id }],
    ["update", commands(id, "first")],
    ["prompt", prompt(id, "Why does the build fail?\nIt worked yesterday.")],
    ["update", thought(id, "Look at the log first.")],
    ["update", chunk(id, "Let me look ")],
    ["update", chunk(id, "at the log.\n\n")],
    ["update", toolCall(id, "t1")],
    ["update", toolUpdate(id, "t1")],
    ["update", chunk(id, "The cache is stale.\nRun ", "m2")],
    ["update", chunk(id, "the clean step.\n```", "m2")],
    ["update", usage(id, 12_000, 200_000)],
    ["update", config(id, "opus")],
    ["turn_ended", { stopReason: "end_turn" }],
    ["update", commands(id, "second")],
    ["prompt", prompt(id, "And now?")],
    ["update", chunk(id, "Trying again")],
    ["update", usage(id, 30_000, 200_000)],
    ["error", { message: "the vendor stopped" }],
  ];
}

describe("the last line", () => {
  test("is the last line that says something, as one line", () => {
    expect(lastLineOf("First line\n\nThe  last\tone ‮ here\n```\n- \n")).toBe("The last one here");
    expect(lastLineOf("```\n---\n")).toBeUndefined();
    expect(lastLineOf("")).toBeUndefined();
  });

  test("is at most 200 characters, cut between code points", () => {
    const line = lastLineOf(`${"a".repeat(199)}\u{1F600}tail`);
    expect(Array.from(line ?? "")).toHaveLength(LAST_LINE_MAX);
    expect(line?.endsWith("\u{1F600}")).toBe(true);
  });

  test("never shows a secret, also one that is still arriving", () => {
    expect(lastLineOf(`the token is ${TOKEN} ok`)).toBe("the token is [REDACTED:github-personal-access-token] ok");
    expect(lastLineOf(`use ${TOKEN.slice(0, 22)}`)).toBe("use [REDACTED:cut-off]");
  });

  test("of a long text, reads its end and leaves out a line the window cuts", () => {
    const long = `${"filler ".repeat(LAST_LINE_WINDOW)}\nnot the last\nthe last line`;
    expect(lastLineOf(long)).toBe("the last line");
    // One line longer than the window: its end, from a whole word on.
    expect(lastLineOf(`start ${"x".repeat(3 * LAST_LINE_WINDOW)} the end`)).toBe("the end");
    const words = Array.from({ length: 2000 }, (_, index) => `w${index}`).join(" ");
    const end = lastLineOf(words);
    expect(end?.endsWith("w1999")).toBe(true);
    expect(end?.startsWith("w")).toBe(true);
    expect(Array.from(end ?? "").length).toBeLessThanOrEqual(LAST_LINE_MAX);
  });
});

describe("a summary tracker", () => {
  test("takes the newest agent text or prompt, context, how the turn ended, and the newest lists", () => {
    const id = Bun.randomUUIDv7();
    const tracker = new SummaryTracker();
    const seen: Array<{ seq: number; changed: boolean; line?: string; outcome?: string }> = [];
    script(id).forEach(([kind, payload], index) => {
      const changed = tracker.feed({ seq: index + 1, kind, payload });
      const now = tracker.summary();
      seen.push({ seq: index + 1, changed, line: now.lastLine, outcome: now.outcome });
    });
    expect(seen.map(({ line }) => line)).toEqual([
      undefined,
      undefined,
      "It worked yesterday.",
      "It worked yesterday.",
      "Let me look",
      "Let me look at the log.",
      "Let me look at the log.",
      "Let me look at the log.",
      "Run",
      "Run the clean step.",
      "Run the clean step.",
      "Run the clean step.",
      "Run the clean step.",
      "Run the clean step.",
      "And now?",
      "Trying again",
      "Trying again",
      "Trying again",
    ]);
    expect(seen.map(({ outcome }) => outcome)).toEqual([
      undefined,
      undefined,
      ...Array(10).fill("running"),
      "ok",
      "ok",
      "running",
      "running",
      "running",
      "failed",
    ]);
    // A streamed word changes nothing that is kept; the end of a message, the lists, usage and a turn's end do.
    expect(seen.filter(({ changed }) => changed).map(({ seq }) => seq)).toEqual([2, 3, 7, 11, 12, 13, 14, 15, 17, 18]);
    expect(tracker.summary()).toEqual({
      seq: 18,
      lastLine: "Trying again",
      context: { used: 30_000, size: 200_000 },
      outcome: "failed",
      commandsSeq: 14,
      configSeq: 12,
    });
  });

  test("an error is the outcome of a turn only inside one", () => {
    const id = Bun.randomUUIDv7();
    const outcomes = (steps: Step[]) => {
      const tracker = new SummaryTracker();
      steps.forEach(([kind, payload], index) => tracker.feed({ seq: index + 1, kind, payload }));
      return tracker.summary().outcome;
    };
    const failure: Step = ["error", { message: "it went wrong" }];
    const ended: Step = ["turn_ended", { stopReason: "end_turn" }];
    const asked: Step = ["prompt", prompt(id, "go")];
    // A start that failed, before any prompt.
    expect(outcomes([["session_created", { id }], failure])).toBeUndefined();
    // A vendor that reports an error while idle, or a change of mode that failed, after a turn that went well.
    expect(outcomes([asked, ended, failure])).toBe("ok");
    expect(outcomes([asked, failure, failure])).toBe("failed");
    // An error the vendor reported in the middle of a turn that then ended well.
    expect(outcomes([asked, failure, ["update", chunk(id, "recovered")], ended])).toBe("ok");
    expect(outcomes([asked, ended, asked, failure])).toBe("failed");
  });

  test("another AI that goes on has nothing of what the one before said of itself, and the turn goes on", () => {
    const id = Bun.randomUUIDv7();
    const [claude, codex] = [{ backend: "claude-acp", name: "Claude" }, { backend: "codex-acp", name: "Codex" }];
    const tracker = new SummaryTracker();
    const feed = (...steps: Step[]) => steps.forEach(([kind, payload]) => tracker.feed({ seq: tracker.seq + 1, kind, payload }));
    feed(["update", commands(id, "Claude's")], ["update", config(id, "opus")], ["update", usage(id, 30_000, 200_000)], ["prompt", prompt(id, "go")], ["update", chunk(id, "I begin")]);
    expect(tracker.feed({ seq: 6, kind: "error", payload: handover("limit", claude, codex) })).toBe(true);
    const at = { seq: 6, lastLine: "I begin", outcome: "running" as const, commandsSeq: 6, configSeq: 6 };
    expect(tracker.summary()).toEqual(at);
    // Every list of Claude's is out of date, and the first one of Codex's is the newest.
    expect([1, 2].map((seq) => isSuperseded({ seq, kind: "update", payload: seq === 1 ? commands(id, "") : config(id, "") }, tracker.summary()))).toEqual([true, true]);
    feed(["update", commands(id, "Codex's")], ["update", usage(id, 5, 100)], ["turn_ended", { stopReason: "end_turn" }]);
    expect(tracker.summary()).toEqual({ ...at, seq: 9, outcome: "ok", commandsSeq: 7, context: { used: 5, size: 100 } });
    // A return comes between two turns, and is no outcome of the last one. An error that only looks like one is what it was.
    feed(["error", handover("back", codex, claude)]);
    expect(tracker.summary()).toEqual({ ...at, seq: 10, outcome: "ok", commandsSeq: 10, configSeq: 10 });
    feed(["update", usage(id, 9, 100)], ["prompt", prompt(id, "go")], ["error", { message: 'it said "handover":{}', handover: "no" }]);
    expect(tracker.summary()).toMatchObject({ outcome: "failed", commandsSeq: 10, context: { used: 9, size: 100 } });
  });

  test("a new message id starts a new last line", () => {
    const id = Bun.randomUUIDv7();
    const tracker = new SummaryTracker();
    tracker.feed({ seq: 1, kind: "update", payload: chunk(id, "one\ntwo", "a") });
    tracker.feed({ seq: 2, kind: "update", payload: chunk(id, "```", "b") });
    expect(tracker.summary().lastLine).toBe("two");
    tracker.feed({ seq: 3, kind: "update", payload: chunk(id, "\nthree", "b") });
    expect(tracker.summary().lastLine).toBe("three");
  });
});

describe("the summary in the store", () => {
  test("is the same whenever monad stopped, also in the middle of a message", () => {
    const steps = script(Bun.randomUUIDv7());
    const live = openStore();
    const reference = live.create(makeRecord());
    for (const [kind, payload] of steps) {
      live.append(reference.id, kind, payload);
    }
    const expected = live.summaryOf(reference.id);
    expect(expected?.lastLine).toBe("Trying again");
    for (let stop = 0; stop <= steps.length; stop += 1) {
      const dbPath = tempDbPath();
      const first = new SessionStore({ dbPath });
      const record = first.create(makeRecord());
      steps.slice(0, stop).forEach(([kind, payload]) => first.append(record.id, kind, payload));
      first.close();
      const second = openStore(dbPath);
      steps.slice(stop).forEach(([kind, payload]) => second.append(record.id, kind, payload));
      // Both databases are new, so their events have the same numbers.
      expect({ stop, ...second.summaryOf(record.id) }).toEqual({ stop, ...expected });
      second.close();
    }
  });

  test("a stop in the middle of a message keeps its last line once it is opened again", () => {
    const dbPath = tempDbPath();
    const first = new SessionStore({ dbPath });
    const { id } = first.create(makeRecord());
    first.append(id, "prompt", prompt(id, "go"));
    first.append(id, "update", chunk(id, "half of a "));
    first.append(id, "update", chunk(id, "reply"));
    expect(first.summaryOf(id)?.lastLine).toBe("half of a reply");
    first.close();
    const second = openStore(dbPath);
    expect(second.summaryOf(id)).toMatchObject({ lastLine: "half of a reply", seq: second.newestSeq(id) });
  });

  test("a summary that cannot be written fails no append, and the next open builds it again", () => {
    const dbPath = tempDbPath();
    const first = new SessionStore({ dbPath });
    const { id } = first.create(makeRecord());
    first.append(id, "prompt", prompt(id, "before the damage"));
    first.close();
    const damage = new Database(dbPath, { strict: true });
    damage.exec(
      "CREATE TRIGGER broken BEFORE UPDATE ON session_summary BEGIN SELECT RAISE(ABORT, 'broken hunter2'); END;",
    );
    damage.close();
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => warnings.push(line);
    try {
      const store = new SessionStore({ dbPath });
      for (const [kind, payload] of script(id)) {
        store.append(id, kind, payload);
      }
      // Memory has it all the same.
      expect(store.summaryOf(id)).toMatchObject({ lastLine: "Trying again", outcome: "failed" });
      expect(store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, 100)).toHaveLength(19);
      store.close();
    } finally {
      console.warn = warn;
    }
    expect(warnings.join("\n")).not.toContain("hunter2");
    const repair = new Database(dbPath, { strict: true });
    repair.exec("DROP TRIGGER broken;");
    repair.close();
    expect(openStore(dbPath).summaryOf(id)).toMatchObject({ lastLine: "Trying again", outcome: "failed" });
  });

  test("lists newest activity first, in pages that hold each session once", () => {
    const store = openStore();
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      const record = store.create(makeRecord({ updatedAt: `2026-01-0${index + 1}T00:00:00.000Z` }));
      ids.push(record.id);
    }
    // Two with the same time are ordered by id.
    store.create(makeRecord({ id: "01a00000-0000-7000-8000-000000000000", updatedAt: "2026-01-04T00:00:00.000Z" }));
    const seen: string[] = [];
    let after: { updatedAt: string; id: string } | undefined;
    for (;;) {
      const page = store.listSessions({ archived: false, limit: 3, after });
      seen.push(...page.map(({ id }) => id));
      const last = page.at(-1);
      if (page.length < 3 || !last) {
        break;
      }
      after = { updatedAt: last.updatedAt, id: last.id };
    }
    const at = (index: number) => ids[index] as string;
    expect(seen).toEqual([at(6), at(5), at(4), at(3), "01a00000-0000-7000-8000-000000000000", at(2), at(1), at(0)]);
  });

  test("sessions of the same time on both sides of a page's end are each listed once", () => {
    const store = openStore();
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      ids.push(store.create(makeRecord({ updatedAt: "2026-01-01T00:00:00.000Z" })).id);
    }
    const seen: string[] = [];
    let after: { updatedAt: string; id: string } | undefined;
    for (;;) {
      const page = store.listSessions({ archived: false, limit: 2, after });
      seen.push(...page.map(({ id }) => id));
      const last = page.at(-1);
      if (page.length < 2 || !last) {
        break;
      }
      after = { updatedAt: last.updatedAt, id: last.id };
    }
    expect(seen).toEqual([...ids].sort().reverse());
  });

  test("a write that failed and was made again takes no event twice", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const { id } = store.create(makeRecord());
    store.append(id, "prompt", prompt(id, "go"));
    // A commit that fails after the summary took the event, as on a full disk: a foreign key checked only then.
    const other = new Database(dbPath, { strict: true });
    other.exec(`
      CREATE TABLE trap (ref TEXT REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER poison AFTER INSERT ON events WHEN NEW.payload LIKE '%poison%'
        BEGIN INSERT INTO trap VALUES ('nobody'); END;
    `);
    other.close();
    // Both tries fail: the one with the index and the summary, and the one without.
    expect(() => store.append(id, "update", chunk(id, "poison "))).toThrow();
    store.append(id, "update", chunk(id, "the reply"));
    expect(store.summaryOf(id)?.lastLine).toBe("the reply");
  });

  test("the row is at the newest event after every event that is not a streamed word", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const { id } = store.create(makeRecord());
    const steps: Step[] = [...script(id), ["closed", null]];
    const rowSeq = () => {
      const db = new Database(dbPath, { strict: true });
      try {
        return db.query<{ seq: number }, { id: string }>("SELECT seq FROM session_summary WHERE session_id = $id").get({ id })?.seq;
      } finally {
        db.close();
      }
    };
    for (const [kind, payload] of steps) {
      const { seq } = store.append(id, kind, payload);
      if (kind !== "update") {
        expect({ kind, row: rowSeq() }).toEqual({ kind, row: seq });
      }
    }
  });

  test("pins and archives without moving the last activity; archived ones are listed apart", () => {
    const store = openStore();
    const record = store.create(makeRecord({ updatedAt: "2026-01-01T00:00:00.000Z" }));
    const other = store.create(makeRecord());
    expect(store.setMarks(record.id, { pinned: true })).toBe(true);
    expect(store.setMarks(other.id, { archived: true })).toBe(true);
    expect(store.listing(record.id)).toMatchObject({ pinned: true, archived: false, updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(store.listSessions({ archived: false, limit: 10 }).map(({ id }) => id)).toEqual([record.id]);
    expect(store.listSessions({ archived: true, limit: 10 }).map(({ id }) => id)).toEqual([other.id]);
    store.setMarks(other.id, { archived: false });
    expect(store.listSessions({ archived: false, limit: 10 })).toHaveLength(2);
    expect(store.setMarks(Bun.randomUUIDv7(), { pinned: true })).toBe(false);
  });

  test("a list of 200 sessions with long logs reads no log", () => {
    const dbPath = tempDbPath();
    // Made fast with SQL; the store's open then builds the summaries from the logs, once.
    const db = new Database(dbPath, { create: true, strict: true });
    new SessionStore({ dbPath, index: false }).close();
    const insertEvent = db.query("INSERT INTO events (session_id, ts, kind, payload) VALUES ($id, $ts, $kind, $payload)");
    db.transaction(() => {
      for (let session = 0; session < 200; session += 1) {
        const id = Bun.randomUUIDv7();
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, session)).toISOString();
        db.query(
          `INSERT INTO sessions (id, cwd, backend, mode, status, trust, created_at, updated_at)
           VALUES ($id, '/tmp/repo', 'claude-acp', 'interactive', 'idle', 'trusted', $ts, $ts)`,
        ).run({ id, ts });
        insertEvent.run({ id, ts, kind: "prompt", payload: JSON.stringify(prompt(id, `question ${session}`)) });
        for (let word = 0; word < 1000; word += 1) {
          insertEvent.run({ id, ts, kind: "update", payload: JSON.stringify(chunk(id, `word ${word} `)) });
        }
        insertEvent.run({ id, ts, kind: "turn_ended", payload: JSON.stringify({ stopReason: "end_turn" }) });
      }
    })();
    db.close();
    const opened = performance.now();
    const store = openStore(dbPath);
    const openMs = performance.now() - opened;
    const times: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      const all = store.listSessions({ archived: false, limit: 200 });
      times.push(performance.now() - started);
      expect(all).toHaveLength(200);
      expect(all[0]?.summary).toMatchObject({ lastLine: expect.stringMatching(/^\S.{150,198}word 999$/), outcome: "ok" });
    }
    console.log(`list of 200 sessions of 1002 events each: ${times.map((ms) => ms.toFixed(2)).join(", ")} ms; first open ${openMs.toFixed(0)} ms`);
    expect(Math.min(...times)).toBeLessThan(50);
  });
});

/** Takes the database back to how a20673c (milestone 2) left it: no marks, no session_summary. */
function asMilestoneTwoLeftIt(dbPath: string): void {
  const db = new Database(dbPath, { strict: true });
  db.exec("DROP TABLE session_summary; ALTER TABLE sessions DROP COLUMN pinned; ALTER TABLE sessions DROP COLUMN archived;");
  db.close();
}

describe("a database of milestone 2 (a20673c)", () => {
  test("opens with its sessions summarized, and is still one that milestone 2 can use", () => {
    const dbPath = tempDbPath();
    const old = new SessionStore({ dbPath });
    const record = old.create(makeRecord());
    for (const [kind, payload] of script(record.id)) {
      old.append(record.id, kind, payload);
    }
    const expected = old.summaryOf(record.id);
    old.close();
    asMilestoneTwoLeftIt(dbPath);

    const store = openStore(dbPath);
    expect(store.summaryOf(record.id)).toEqual(expected);
    expect(store.listing(record.id)).toMatchObject({ pinned: false, archived: false, title: "Why does the build fail?" });
    store.setMarks(record.id, { pinned: true });
    store.close();

    // What milestone 2's store does with it: every query of its own, unchanged.
    const db = new Database(dbPath, { strict: true });
    const row = db.query<Record<string, unknown>, { id: string }>("SELECT * FROM sessions WHERE id = $id").get({ id: record.id });
    expect(row).toMatchObject({ id: record.id, title: "Why does the build fail?", pinned: 1 });
    const next = Bun.randomUUIDv7();
    const now = new Date().toISOString();
    db.query(
      `INSERT INTO sessions (id, cwd, backend, agent_session_id, mode, status, trust, base, head, pr, exec_allowlist, title, title_source, parent_id, spawn_depth, created_at, updated_at)
       VALUES ($id, '/tmp/repo', 'claude-acp', NULL, 'interactive', 'idle', 'trusted', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $now, $now)`,
    ).run({ id: next, now });
    for (const [kind, payload] of [
      ["prompt", prompt(next, "written by milestone 2")],
      ["update", chunk(next, "a reply it wrote")],
      ["update", chunk(record.id, "more of the old session")],
    ] as Step[]) {
      const sessionId = (payload as { sessionId: string }).sessionId;
      db.query("INSERT INTO events (session_id, ts, kind, payload) VALUES ($sessionId, $now, $kind, $payload)").run({
        sessionId,
        now,
        kind,
        payload: JSON.stringify(payload),
      });
      db.query("UPDATE sessions SET updated_at = $now WHERE id = $sessionId").run({ sessionId, now });
    }
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(3);
    db.close();

    // And back: what milestone 2 appended is in the summaries.
    const again = openStore(dbPath);
    expect(again.summaryOf(next)).toMatchObject({ lastLine: "a reply it wrote" });
    expect(again.summaryOf(record.id)).toMatchObject({ lastLine: "more of the old session", outcome: "failed" });
    expect(again.listing(record.id)?.pinned).toBe(true);
  });
});

describe("sessions by title", () => {
  test("every word of the query begins a word of the title, without case or accents, newest first", () => {
    const store = openStore();
    const old = store.create(makeRecord({ updatedAt: "2026-01-01T00:00:00.000Z" }));
    const newer = store.create(makeRecord({ updatedAt: "2026-01-02T00:00:00.000Z" }));
    const other = store.create(makeRecord());
    store.setTitle(old.id, "Café deploy notes", "manual");
    store.setTitle(newer.id, "Deploy the cafe", "manual");
    store.setTitle(other.id, "Something else", "manual");
    expect(store.sessionsByTitle("cafe DEPL", 10).map(({ id }) => id)).toEqual([newer.id, old.id]);
    expect(store.sessionsByTitle("cafe", 1).map(({ id }) => id)).toEqual([newer.id]);
    expect(store.sessionsByTitle("afe", 10)).toEqual([]);
    expect(store.sessionsByTitle("  ", 10)).toEqual([]);
  });

  test("a word begins after any character that is not a letter or digit, and a new title is found at once", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const record = store.create(makeRecord());
    store.setTitle(record.id, "Fix (build)/release_2 of ÉCOLE", "manual");
    const found = (query: string) => store.sessionsByTitle(query, 10).map(({ id }) => id);
    for (const query of ["build", "release", "2", "ecole", "fix BUILD", "of"]) {
      expect({ query, found: found(query) }).toEqual({ query, found: [record.id] });
    }
    for (const query of ["uild", "elease", "2 3", "x"]) {
      expect({ query, found: found(query) }).toEqual({ query, found: [] });
    }
    // Changed here, and by another writer of the same database: the old words find nothing any more.
    store.setTitle(record.id, "Deploy notes", "manual");
    expect(found("build")).toEqual([]);
    expect(found("deploy")).toEqual([record.id]);
    const other = new Database(dbPath, { strict: true });
    other.query("UPDATE sessions SET title = 'Zebra stripes' WHERE id = $id").run({ id: record.id });
    other.close();
    expect(found("deploy")).toEqual([]);
    expect(found("zeb")).toEqual([record.id]);
  });

  test("close leaves no statement open, however many the store used", () => {
    const store = openStore();
    const { id } = store.create(makeRecord());
    for (const kind of ["session_created", "prompt", "update", "turn_ended", "error", "closed"] as const) {
      store.append(id, kind, { kind });
    }
    const { db } = store as unknown as { db: Database };
    for (let each = 0; each < 60; each += 1) {
      db.query(`SELECT ${each} AS more`).get();
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    // With true, close throws when something still holds the database.
    expect(() => db.close(true)).not.toThrow();
  });

  test("a search of 10,000 titles reads the query once and folds each title once", () => {
    const dbPath = tempDbPath();
    new SessionStore({ dbPath, index: false }).close();
    const db = new Database(dbPath, { create: true, strict: true });
    db.transaction(() => {
      for (let index = 0; index < 10_000; index += 1) {
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
        db.query(
          `INSERT INTO sessions (id, cwd, backend, mode, status, trust, title, title_source, created_at, updated_at)
           VALUES ($id, '/tmp/repo', 'claude-acp', 'interactive', 'idle', 'trusted', $title, 'manual', $ts, $ts)`,
        ).run({ id: Bun.randomUUIDv7(), ts, title: `fix the build of package ${index} and the tests of module alpha beta` });
      }
    })();
    db.close();
    const store = openStore(dbPath);
    // As long as a query may be: 4,096 characters of short words, of which the search reads 1,000.
    const long = Array.from({ length: 2048 }, (_, index) => `${String.fromCharCode(97 + (index % 26))}x`).join(" ");
    const first = performance.now();
    expect(store.sessionsByTitle("zzzz", 30)).toEqual([]);
    const firstMs = performance.now() - first;
    const times: Record<string, number[]> = { short: [], long: [], all: [] };
    for (let run = 0; run < 5; run += 1) {
      for (const [name, query, hits] of [
        ["short", "uild", 0],
        ["long", long, 0],
        ["all", "fix BUILD", 30],
      ] as const) {
        const started = performance.now();
        expect(store.sessionsByTitle(query, 30)).toHaveLength(hits);
        times[name]?.push(performance.now() - started);
      }
    }
    const shown = Object.entries(times).map(([name, ms]) => `${name} ${ms.map((each) => each.toFixed(1)).join(", ")}`);
    console.log(`search of 10,000 titles: first ${firstMs.toFixed(0)} ms; then ${shown.join("; ")} ms`);
    for (const ms of Object.values(times)) {
      expect(Math.min(...ms)).toBeLessThan(25);
    }
  });
});
