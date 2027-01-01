import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventKind, SessionRecord } from "@aaroncx/protocol";
import { ROW_HARD_LIMIT, ROW_SOFT_LIMIT, WINDOW } from "../src/indexer.ts";
import { RepoResolver } from "../src/repos.ts";
import { INDEX_GENERATION, SessionStore } from "../src/store.ts";
import { zeroBlobs } from "./fixtures/zero-blobs.ts";

/**
 * monad Link phase 1 end to end on a real SQLite file: the FTS5 index fed on
 * append, repo tagging, titles, and the backfill that brings a database
 * written before the index up to date. The brief's three required tests are
 * marked REQUIRED.
 */

let dirs: string[] = [];
let stores: SessionStore[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const connection = (store: SessionStore) => (store as unknown as { db: Database }).db;

function openStore(dbPath: string, home?: string): SessionStore {
  const store = new SessionStore({ dbPath, repoResolver: new RepoResolver({ home }) });
  stores.push(store);
  return store;
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const now = new Date().toISOString();
  return {
    id: Bun.randomUUIDv7(),
    cwd: "/tmp/not-a-repo",
    backend: "claude-acp",
    mode: "interactive",
    status: "idle",
    trust: "trusted",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeRepo(parent: string, name: string): string {
  const root = join(parent, name);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  git(root, "init", "-q", "-b", "main");
  return root;
}

const prompt = (sessionId: string, text: string) => ({
  sessionId,
  prompt: [{ type: "text", text }],
});
const chunk = (sessionId: string, text: string, sessionUpdate = "agent_message_chunk") => ({
  sessionId,
  update: { sessionUpdate, content: { type: "text", text } },
});
const tool = (sessionId: string, fields: Record<string, unknown>, sessionUpdate = "tool_call") => ({
  sessionId,
  update: { sessionUpdate, toolCallId: `t${Math.random()}`, ...fields },
});

// Built at runtime from short pieces so the secrets check never flags this file.
const TOKEN = ["ghp_", "aB3dE5fG7hJ9", "kL1mN3pQ5rS7", "tU9vW1xY3zA5"].join("");

/** Every derived row, in a stable order, for before/after comparisons. */
function derivedSnapshot(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      fts: db
        .query("SELECT session_id, kind, first_seq, last_seq, ts, text FROM search_fts ORDER BY session_id, first_seq, kind, text")
        .all(),
      repos: db.query("SELECT * FROM session_repos ORDER BY session_id, repo_root").all(),
      state: db.query("SELECT * FROM index_state ORDER BY session_id").all(),
      titles: db.query("SELECT id, title, title_source FROM sessions ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
}

/** Every search_fts text of the database, read straight from the file. */
function ftsTexts(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.query<{ text: string }, []>("SELECT text FROM search_fts").all().map((row) => row.text);
  } finally {
    db.close();
  }
}

/** Fails if any text holds 8 or more consecutive characters of `secret`. */
function expectNoFragment(texts: string[], secret: string): void {
  for (const text of texts) {
    for (let start = 0; start + 8 <= secret.length; start += 1) {
      expect(text).not.toContain(secret.slice(start, start + 8));
    }
  }
}

/** One scripted turn: prompt, streamed agent text around a tool call, turn end. */
function scriptTurn(store: SessionStore, id: string, repoFile: string) {
  const seqs: Record<string, number> = {};
  seqs.prompt = store.append(id, "prompt", prompt(id, "What broke with kestrel scrolling?")).seq;
  store.append(id, "update", chunk(id, "Let me look.", "agent_thought_chunk"));
  seqs.firstChunk = store.append(id, "update", chunk(id, "The status row ")).seq;
  store.append(id, "update", tool(id, { title: "Read file", kind: "read", locations: [{ path: repoFile }] }));
  store.append(id, "update", chunk(id, "was not clamped; build 72 ")).seq;
  seqs.lastChunk = store.append(id, "update", chunk(id, "clamps it.")).seq;
  seqs.turnEnded = store.append(id, "turn_ended", { stopReason: "end_turn" }).seq;
  return seqs;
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

describe("a store that is not searched", () => {
  const one = (store: SessionStore) => {
    const { id } = store.create(makeRecord({ cwd: process.cwd() }));
    store.append(id, "prompt", prompt(id, "find the wombat"));
    store.append(id, "update", chunk(id, "the wombat is here"));
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    return id;
  };

  test("in memory there is no index, unless it is asked for", () => {
    const plain = new SessionStore({ dbPath: ":memory:" });
    stores.push(plain);
    const id = one(plain);
    expect(plain.replay(id)).toHaveLength(3);
    expect([plain.search("wombat"), plain.reposFor(id), plain.sessionsForRepo("/x")]).toEqual([[], [], []]);
    expect([plain.backfillIndex(), plain.get(id)?.title]).toEqual([0, undefined]);
    const asked = new SessionStore({ dbPath: ":memory:", index: true });
    stores.push(asked);
    one(asked);
    expect(asked.search("wombat")).toHaveLength(2);
  });

  test("a file written without the index is caught up by the next open with it", () => {
    const path = join(tempDir("monad-fts-"), "monad.db");
    openStore(path).close();
    const without = new SessionStore({ dbPath: path, index: false });
    const id = one(without);
    without.close();
    const store = openStore(path);
    expect(store.search("wombat")).toHaveLength(2);
    expect(store.get(id)?.title).toBe("find the wombat");
  });

  test("without FTS5 the store opens, names sessions and tags repositories; a build that has it then indexes all", () => {
    const path = join(tempDir("monad-fts-"), "monad.db");
    const before = openStore(path);
    const first = one(before);
    before.close();
    // What a build without the module says, for a new table and for one that is there.
    const none = (sql: string) => {
      if (/fts5|search_fts/.test(sql) && !sql.includes("sqlite_master")) {
        throw new Error("no such module: fts5");
      }
    };
    const { exec, query } = Database.prototype;
    const spies = [
      spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args) {
        none(args[0]);
        return exec.apply(this, args);
      }),
      spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
        none(sql);
        return query.call(this, sql);
      } as typeof query),
      spyOn(console, "warn").mockImplementation(() => {}),
    ];
    let second: string;
    try {
      for (const _ of [1, 2]) {
        const store = openStore(path);
        expect(store.search("wombat")).toEqual([]);
        expect(store.get(first)?.title).toBe("find the wombat");
        expect(store.reposFor(first)).toHaveLength(0); // No session_created event in this log.
        store.close();
      }
      const store = openStore(path);
      second = one(store);
      store.append(second, "update", tool(second, { title: "Read", locations: [{ path: "package.json" }] }));
      expect(store.get(second)?.title).toBe("find the wombat");
      expect(store.reposFor(second)).toHaveLength(1);
      expect(spies[2]?.mock.calls.map(([text]) => text)).toEqual(
        Array(3).fill(expect.stringContaining("sessions cannot be searched")),
      );
      store.close();
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    const after = openStore(path);
    expect(new Set(after.search("wombat").map((hit) => hit.sessionId))).toEqual(new Set([first, second]));
  });
});

describe("FTS5 under bun:sqlite", () => {
  test("this SQLite build has FTS5 with the porter tokenizer", () => {
    const db = new Database(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(text, tokenize = 'porter unicode61')");
    db.query("INSERT INTO t (text) VALUES ('scrolled')").run();
    expect(db.query("SELECT count(*) AS n FROM t WHERE t MATCH '\"scrolling\"'").get()).toEqual({ n: 1 });
    db.close();
  });
});

describe("full-text index fed on append", () => {
  test("REQUIRED: an FTS hit resolves to the right seq range", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    const seqs = scriptTurn(store, record.id, "/tmp/nowhere/file.ts");

    const hits = store.search("status row clamped");
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.sessionId).toBe(record.id);
    expect(hit.kind).toBe("agent");
    // Coalesced: the first chunk through the last chunk of the turn, across
    // the tool call in between, as one row.
    expect(hit.firstSeq).toBe(seqs.firstChunk!);
    expect(hit.lastSeq).toBe(seqs.lastChunk!);
    expect(hit.snippet).toContain("«status»");

    // The range replays to exactly the text that matched.
    const span = store
      .replay(record.id, hit.firstSeq)
      .filter((event) => event.seq <= hit.lastSeq && event.kind === "update")
      .map((event) => (event.payload as ReturnType<typeof chunk>).update)
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content.text)
      .join("");
    expect(span).toBe("The status row was not clamped; build 72 clamps it.");

    // The prompt is its own row at its own seq; thoughts are not indexed.
    expect(store.search("kestrel").map((h) => [h.kind, h.firstSeq, h.lastSeq])).toEqual([
      ["prompt", seqs.prompt!, seqs.prompt!],
    ]);
    expect(store.search("look")).toEqual([]);
  });

  test("a new turn starts a new agent row", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    scriptTurn(store, record.id, "/tmp/x");
    store.append(record.id, "prompt", prompt(record.id, "and the other one?"));
    const second = store.append(record.id, "update", chunk(record.id, "The status row is fine now.")).seq;
    // Searchable once its turn has ended, not while it is being said.
    expect(store.search('"status row"', { kinds: ["agent"] })).toHaveLength(1);
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });
    const hits = store.search('"status row"', { kinds: ["agent"] });
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.firstSeq)).toContain(second);
  });

  test("a query no single row matches in full falls back to rows matching any term", () => {
    // A long question in plain words: no single row holds every word of it.
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    const both = store.append(record.id, "prompt", prompt(record.id, "the wombat clamp is deferred")).seq;
    const one = store.append(record.id, "error", { message: "wombat only" }).seq;
    // All terms present somewhere in one row: no fallback, the strict hit alone.
    expect(store.search("wombat clamp").map((h) => h.firstSeq)).toEqual([both]);
    // No row holds all of them: rows with any term, more terms ranked first.
    const loose = store.search("wombat clamp deferred kangaroo").map((h) => h.firstSeq);
    expect(loose[0]).toBe(both);
    expect(loose).toContain(one);
    expect(store.search("kangaroo platypus")).toEqual([]);
  });

  test("tool titles and paths are searchable, errors too", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    const toolSeq = store.append(
      record.id,
      "update",
      tool(record.id, { title: "Edit TerminalView.swift", locations: [{ path: "/src/TerminalView.swift" }] }),
    ).seq;
    const errorSeq = store.append(record.id, "error", { message: "vendor session/load failed" }).seq;
    expect(store.search("TerminalView").map((h) => [h.kind, h.firstSeq])).toEqual([["tool", toolSeq]]);
    expect(store.search("session/load").map((h) => [h.kind, h.firstSeq])).toEqual([["error", errorSeq]]);
  });

  test("a long agent turn is several rows, whose seq ranges cover it", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, "go"));
    const words = "lorem ipsum dolor sit amet ".repeat(10);
    const seqs: number[] = [];
    for (let written = 0; written < ROW_SOFT_LIMIT * 3.5; written += words.length) {
      seqs.push(store.append(record.id, "update", chunk(record.id, words)).seq);
    }
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });
    const rows = store.search("lorem", { kinds: ["agent"], limit: 50 }).sort((a, b) => a.firstSeq - b.firstSeq);
    expect(rows).toHaveLength(3);
    expect([rows[0]!.firstSeq, rows[2]!.lastSeq]).toEqual([seqs[0]!, seqs.at(-1)!]);
    for (const [index, row] of rows.slice(1).entries()) {
      // A chunk that a row ends in belongs to both.
      expect(row.firstSeq - rows[index]!.lastSeq).toBeOneOf([0, 1]);
    }
  });

  test("redaction keeps a planted ghp_ token out of the index, even split across chunks", () => {
    const dir = tempDir("monad-fts-");
    const dbPath = join(dir, "monad.db");
    const store = openStore(dbPath);
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, `push with ${TOKEN} please`));
    store.append(record.id, "update", chunk(record.id, `I will use ${TOKEN.slice(0, 18)}`));
    store.append(record.id, "update", chunk(record.id, `${TOKEN.slice(18)} to push.`));
    store.append(record.id, "update", tool(record.id, { title: `git push https://x:${TOKEN}@github.com/o/r` }));
    store.append(record.id, "error", { message: `auth failed for ${TOKEN}` });
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });

    const db = new Database(dbPath, { readonly: true });
    const texts = db.query<{ text: string }, []>("SELECT text FROM search_fts").all().map((r) => r.text);
    const title = db.query<{ title: string }, []>("SELECT title FROM sessions").get()?.title;
    db.close();
    expect(texts.length).toBe(4);
    for (const text of [...texts, title ?? ""]) {
      expect(text).not.toContain(TOKEN.slice(4, 16));
      expect(text).not.toContain(TOKEN.slice(18, 30));
    }
    expect(texts.join("\n")).toContain("[REDACTED:github-personal-access-token]");
    // Nor can it be found by searching for it.
    expect(store.search(TOKEN)).toEqual([]);
    expect(store.search(TOKEN.slice(0, 12))).toEqual([]);
  });

  test("a token is in no row wherever a long turn cuts its rows", () => {
    for (const limit of [ROW_SOFT_LIMIT, ROW_HARD_LIMIT, WINDOW]) {
      const dbPath = join(tempDir("monad-fts-"), "monad.db");
      const store = openStore(dbPath);
      const { id } = store.create(makeRecord());
      store.append(id, "prompt", prompt(id, "go"));
      store.append(id, "update", chunk(id, "status, row,".repeat(limit / 12).slice(0, limit - 24)));
      store.append(id, "update", chunk(id, ` the token ${TOKEN.slice(0, 18)}`));
      store.append(id, "update", chunk(id, `${TOKEN.slice(18)} was used. ${"and more ".repeat(1000)}`));
      store.append(id, "turn_ended", { stopReason: "end_turn" });
      const texts = ftsTexts(dbPath);
      expectNoFragment(texts, TOKEN.slice(4));
      expect(texts.filter((text) => text.includes("[REDACTED:github-personal-access-token]"))).toHaveLength(1);
      expect([store.search(TOKEN.slice(0, 22)), store.search(TOKEN.slice(18))]).toEqual([[], []]);
      expect(store.search("used", { kinds: ["agent"] })).toHaveLength(1);
      store.close();
    }
  });

  test("text that waited when the process stopped comes back from the log, once, and stays redacted", () => {
    const dbPath = join(tempDir("monad-fts-"), "monad.db");
    const first = openStore(dbPath);
    const { id } = first.create(makeRecord());
    first.append(id, "prompt", prompt(id, "go"));
    // More than a window, so that some rows are in the index before the turn ends.
    const opened = first.append(id, "update", chunk(id, `wombat ${"so many words ".repeat(WINDOW / 10)}`)).seq;
    const tool1 = first.append(id, "update", tool(id, { title: "Read zebra.ts" })).seq;
    first.append(id, "update", chunk(id, `streaming ${TOKEN.slice(0, 18)}`));
    expect(first.search("streaming")).toEqual([]);
    first.close();

    const second = openStore(dbPath);
    expect(second.search("wombat").map((hit) => hit.firstSeq)).toEqual([opened]);
    expect(second.search("zebra").map((hit) => hit.firstSeq)).toEqual([tool1]);
    expect(second.search("streaming")).toHaveLength(1);
    // If the same turn goes on all the same, the rest of the token is seen with its beginning, also after more stops.
    second.append(id, "update", chunk(id, TOKEN.slice(18, 30)));
    second.close();
    openStore(dbPath).close();
    const third = openStore(dbPath);
    third.append(id, "update", chunk(id, `${TOKEN.slice(30)} done`));
    third.append(id, "turn_ended", { stopReason: "end_turn" });
    expectNoFragment(ftsTexts(dbPath), TOKEN.slice(4));
    expect([third.search("done").length, third.search("wombat").length, third.search("zebra").length]).toEqual([1, 1, 1]);
    const once = derivedSnapshot(dbPath);
    third.close();
    openStore(dbPath).close();
    expect(derivedSnapshot(dbPath)).toEqual(once);
  });

  test("hostile query text is searched literally and never errors", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, 'say "hello" OR NEAR the café (日本) - done'));
    for (const query of ['"hello', 'he"llo', "*", "-", "NEAR(", "OR", "a OR", "(", ")", "^", "col:x", "\0", '""']) {
      expect(() => store.search(query)).not.toThrow();
    }
    expect(store.search("café")).toHaveLength(1);
    expect(store.search("日本")).toHaveLength(1);
    expect(store.search('"hello"')).toHaveLength(1);
    expect(store.search("OR NEAR")).toHaveLength(1);
    expect(store.search("(日本)")).toHaveLength(1);
    expect(store.search("-done")).toHaveLength(1);
    // Prefix on the last bare term: search as you type.
    expect(store.search("caf")).toHaveLength(1);
  });

  test("fuzzed queries, lone surrogates included, never throw", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, 'say "hello" OR NEAR the café (日本) - done x'));
    // A lone surrogate swallowed the closing quote: this was a SQLiteError.
    expect(store.search("x\ud800")).toHaveLength(1);
    expect(store.search("abc\udc00")).toEqual([]);
    const pieces = ['"', "*", "-", "(", ")", ":", "^", "+", "NEAR", "OR", "AND", "NOT", " ", "x", "é", "日",
      "\ud800", "\udbff", "\udc00", "\udfff", "\u{1F600}", "\0", "\n", "{", "}", ",", "'"];
    // A fixed linear congruential sequence: deterministic, so a failure
    // reproduces.
    let state = 12345;
    const next = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state;
    };
    for (let i = 0; i < 3000; i += 1) {
      let query = "";
      const length = 1 + (next() % 8);
      for (let j = 0; j < length; j += 1) {
        query += pieces[next() % pieces.length];
      }
      expect(() => store.search(query)).not.toThrow();
    }
  });

  test("a search takes no time worth noticing, whatever the rows and the query", () => {
    // SQLite's snippet() needed 26 s for one such row of 300 KB, and minutes for more.
    const store = openStore(join(tempDir("monad-fts-"), "monad.db"));
    for (let session = 0; session < 5; session += 1) {
      const { id } = store.create(makeRecord());
      store.append(id, "prompt", prompt(id, "the ".repeat(100_000)));
      store.append(id, "update", chunk(id, "a b ".repeat(100_000)));
      store.append(id, "turn_ended", { stopReason: "end_turn" });
    }
    const started = performance.now();
    expect(store.search("the", { limit: 200 }).length).toBeGreaterThan(100);
    expect(store.search("the", { limit: 200, maxPerSession: 3 })).toHaveLength(15);
    for (const query of ["a", "the a b", "a.".repeat(10_000), `"${"a b ".repeat(5000)}"`, "zzz the a"]) {
      store.search(query, { maxPerSession: 3 });
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("filters: repo, since, kinds, session ids, limit", () => {
    const parent = tempDir("monad-filters-");
    const repo = makeRepo(parent, "alpha");
    const store = openStore(join(parent, "monad.db"));
    const inRepo = store.create(makeRecord({ cwd: repo }));
    const elsewhere = store.create(makeRecord());
    store.append(inRepo.id, "session_created", inRepo);
    store.append(inRepo.id, "prompt", prompt(inRepo.id, "scroll bug"));
    store.append(elsewhere.id, "prompt", prompt(elsewhere.id, "scroll bug too"));
    expect(store.search("scroll")).toHaveLength(2);
    expect(store.search("scroll", { repo }).map((h) => h.sessionId)).toEqual([inRepo.id]);
    expect(store.search("scroll", { sessionIds: [elsewhere.id] }).map((h) => h.sessionId)).toEqual([elsewhere.id]);
    expect(store.search("scroll", { sessionIds: [] })).toEqual([]);
    expect(store.search("scroll", { kinds: ["agent"] })).toEqual([]);
    expect(store.search("scroll", { since: "2999-01-01T00:00:00.000Z" })).toEqual([]);
    expect(store.search("scroll", { limit: 1 })).toHaveLength(1);
  });

  test("maxPerSession keeps one session's many short rows from crowding out the others", () => {
    // Short tool rows (the same file path edited over and over) outrank a long
    // discussion under bm25, so one busy session would fill every hit slot.
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const busy = store.create(makeRecord());
    const worker = store.create(makeRecord());
    for (let i = 0; i < 12; i += 1) {
      store.append(
        busy.id,
        "update",
        tool(busy.id, { title: "Edit ScrollBelief.swift", locations: [{ path: "/kestrel/ScrollBelief.swift" }] }),
      );
    }
    // The worker's one row is a tool row too (prose would rank above every
    // tool row; see the next test), but a long one, so bm25 ranks it last.
    store.append(
      worker.id,
      "update",
      tool(worker.id, {
        title: "Read the kestrel scroll divergence audit notes for the reconnect and alt screen work",
        locations: [{ path: "/kestrel/docs/qa/scroll-divergence-audit-notes-for-the-reconnect-work.md" }],
      }),
    );
    const uncapped = store.search("kestrel scroll", { limit: 10 });
    expect(new Set(uncapped.map((h) => h.sessionId))).toEqual(new Set([busy.id]));
    const capped = store.search("kestrel scroll", { limit: 10, maxPerSession: 3 });
    expect(capped.filter((h) => h.sessionId === busy.id)).toHaveLength(3);
    expect(capped.map((h) => h.sessionId)).toContain(worker.id);
    // Best ranked first within the cap, and the limit still applies after it.
    expect(store.search("kestrel scroll", { limit: 2, maxPerSession: 3 })).toHaveLength(2);
    expect(store.search("kestrel scroll", { maxPerSession: Number.NaN })).toHaveLength(13);
    expect(store.search("kestrel scroll", { limit: 20, maxPerSession: 0 })).toHaveLength(2);
  });

  test("what a session said ranks above tool call rows that name the same words", () => {
    // bm25 normalizes by row length, so short tool rows (a Read of a brief
    // whose file name holds both words) would come before the session whose
    // prompts reported the bug.
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const readers = [store.create(makeRecord()), store.create(makeRecord()), store.create(makeRecord())];
    for (const reader of readers) {
      store.append(
        reader.id,
        "update",
        tool(reader.id, { title: "Read kestrel-scroll-brief.md", locations: [{ path: "/cc/kestrel-scroll-brief.md" }] }),
      );
    }
    const worker = store.create(makeRecord());
    store.append(
      worker.id,
      "prompt",
      prompt(
        worker.id,
        "scrolling in tmux over kestrel still does nothing on my phone, and now the status bar flashes yellow " +
          "with no previous window; over ssh it is fine. this is the fourth time I have reported the kestrel scroll bug",
      ),
    );
    store.append(
      worker.id,
      "update",
      chunk(
        worker.id,
        "Found it: the wheel lands on tmux's status row, which tmux binds to previous and next window, so the " +
          "kestrel scroll bridge now clamps wheel rows off the bottom row. Two divergences stay deferred.",
      ),
    );
    store.append(worker.id, "turn_ended", { stopReason: "end_turn" });
    const hits = store.search("kestrel scroll", { limit: 10 });
    expect(hits.slice(0, 2).map((h) => h.sessionId)).toEqual([worker.id, worker.id]);
    expect(hits.slice(0, 2).map((h) => h.kind).sort()).toEqual(["agent", "prompt"]);
    expect(hits.slice(2).every((h) => h.kind === "tool")).toBe(true);
    expect(new Set(hits.slice(2).map((h) => h.sessionId))).toEqual(new Set(readers.map((r) => r.id)));
    // The same order holds under the per-session cap Link applies.
    expect(store.search("kestrel scroll", { limit: 1, maxPerSession: 3 })[0]?.sessionId).toBe(worker.id);
    // A query only tool rows match still finds them.
    expect(store.search("brief", { limit: 10 }).map((h) => h.kind)).toEqual(["tool", "tool", "tool"]);
  });

  test("a non-finite or out-of-range limit falls back or clamps instead of throwing", () => {
    const dir = tempDir("monad-fts-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    for (let i = 0; i < 25; i += 1) {
      store.append(record.id, "prompt", prompt(record.id, `pipeline run ${i}`));
    }
    expect(store.search("pipeline", { limit: Number.NaN })).toHaveLength(20);
    expect(store.search("pipeline", { limit: Number("abc") })).toHaveLength(20);
    expect(store.search("pipeline", { limit: Number.POSITIVE_INFINITY })).toHaveLength(20);
    expect(store.search("pipeline", { limit: 0 })).toHaveLength(1);
    expect(store.search("pipeline", { limit: -5 })).toHaveLength(1);
    expect(store.search("pipeline", { limit: 2.9 })).toHaveLength(2);
    expect(store.search("pipeline", { limit: 10_000 })).toHaveLength(25);
  });
});

describe("repos touched", () => {
  test("REQUIRED: a session started in ~ that edits files in two repos is tagged with both, not with ~", () => {
    const home = tempDir("monad-home-");
    const kestrel = makeRepo(join(home, "Developer"), "kestrel");
    const monad = makeRepo(join(home, "Developer"), "monad");
    const store = openStore(join(home, "monad.db"), home);
    const record = store.create(makeRecord({ cwd: home }));
    const created = store.append(record.id, "session_created", record).seq;
    store.append(record.id, "prompt", prompt(record.id, "fix both"));
    // An ACP edit with a diff in kestrel (absolute path).
    const firstEdit = store.append(
      record.id,
      "update",
      tool(record.id, {
        title: "Edit TerminalView.swift",
        kind: "edit",
        content: [{ type: "diff", path: join(kestrel, "src", "TerminalView.swift"), oldText: "a", newText: "b" }],
        locations: [{ path: join(kestrel, "src", "TerminalView.swift") }],
      }),
    ).seq;
    // A shell command that cds into monad via ~.
    const shell = store.append(
      record.id,
      "update",
      tool(record.id, { title: "bun test", kind: "execute", rawInput: { command: "cd ~/Developer/monad && bun test" } }),
    ).seq;
    // A relative read resolved against the cwd (home): ~/Developer/monad/src/main.ts.
    const lastEdit = store.append(
      record.id,
      "update",
      tool(record.id, { title: "Read", kind: "read", rawInput: { file_path: "Developer/kestrel/src/main.ts" } }, "tool_call_update"),
    ).seq;

    const repos = store.reposFor(record.id);
    expect(repos.map((r) => r.repoRoot).sort()).toEqual([kestrel, monad].sort());
    expect(repos.find((r) => r.repoRoot === kestrel)).toEqual({ repoRoot: kestrel, firstSeq: firstEdit, lastSeq: lastEdit });
    expect(repos.find((r) => r.repoRoot === monad)).toEqual({ repoRoot: monad, firstSeq: shell, lastSeq: shell });
    // The cwd was ~, which is not a repo: session_created recorded nothing.
    expect(repos.some((r) => r.repoRoot === home)).toBe(false);
    expect(repos.every((r) => r.firstSeq > created)).toBe(true);
    expect(store.sessionsForRepo(kestrel)).toEqual([record.id]);
    expect(store.sessionsForRepo(home)).toEqual([]);
  });

  test("a cwd that is a repo is recorded at session_created", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const store = openStore(join(parent, "monad.db"));
    const record = store.create(makeRecord({ cwd: join(repo, "src") }));
    const created = store.append(record.id, "session_created", record).seq;
    expect(store.reposFor(record.id)).toEqual([{ repoRoot: repo, firstSeq: created, lastSeq: created }]);
  });

  test("prompts and agent prose that mention a repo do not tag it", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const store = openStore(join(parent, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, `look at ${repo}/src/main.ts`));
    store.append(record.id, "update", chunk(record.id, `${repo} is a repo`));
    expect(store.reposFor(record.id)).toEqual([]);
  });

  test("a project scaffolded before its git init is tagged from the init on", () => {
    const parent = tempDir("monad-repos-");
    const proj = join(parent, "proj");
    mkdirSync(proj, { recursive: true });
    const store = openStore(join(parent, "monad.db"));
    const record = store.create(makeRecord({ cwd: parent }));
    const edit = (path: string) =>
      store.append(record.id, "update", tool(record.id, { title: "Write", kind: "edit", locations: [{ path }] })).seq;
    edit(join(proj, "package.json"));
    expect(store.reposFor(record.id)).toEqual([]);
    git(proj, "init", "-q", "-b", "main");
    const tagged = edit(join(proj, "src", "index.ts"));
    expect(store.reposFor(record.id)).toEqual([{ repoRoot: proj, firstSeq: tagged, lastSeq: tagged }]);
    // Another session in the same daemon resolves it too.
    const other = store.create(makeRecord());
    store.append(other.id, "update", tool(other.id, { title: "Read", locations: [{ path: join(proj, "package.json") }] }));
    expect(store.sessionsForRepo(proj).sort()).toEqual([record.id, other.id].sort());
  });

  test("two sessions that spell one repo two ways are tagged with the same root", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const links = tempDir("monad-links-");
    const link = join(links, "parent-link");
    symlinkSync(parent, link, "junction");
    const store = openStore(join(parent, "monad.db"));
    const direct = store.create(makeRecord());
    const viaLink = store.create(makeRecord());
    store.append(direct.id, "update", tool(direct.id, { title: "Edit", locations: [{ path: join(repo, "src", "main.ts") }] }));
    store.append(
      viaLink.id,
      "update",
      tool(viaLink.id, { title: "Edit", locations: [{ path: join(link, "alpha", "src", "main.ts") }] }),
    );
    expect(store.reposFor(viaLink.id).map((r) => r.repoRoot)).toEqual([repo]);
    expect(store.sessionsForRepo(repo).sort()).toEqual([direct.id, viaLink.id].sort());
    store.append(viaLink.id, "prompt", prompt(viaLink.id, "symlinked scroll"));
    expect(store.search("symlinked", { repo }).map((h) => h.sessionId)).toEqual([viaLink.id]);
  });

  test("sessionsForRepo lists the most recently touching session first", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const store = openStore(join(parent, "monad.db"));
    const older = store.create(makeRecord());
    const newer = store.create(makeRecord());
    const touch = (id: string) =>
      store.append(id, "update", tool(id, { title: "Read", locations: [{ path: join(repo, "src", "main.ts") }] }));
    touch(older.id);
    touch(newer.id);
    expect(store.sessionsForRepo(repo)).toEqual([newer.id, older.id]);
    touch(older.id);
    expect(store.sessionsForRepo(repo)).toEqual([older.id, newer.id]);
  });
});

describe("titles", () => {
  test("the first prompt names the session, later prompts do not rename it", () => {
    const dir = tempDir("monad-titles-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, "\n  Fix the scroll clamp  \nwith details"));
    store.append(record.id, "prompt", prompt(record.id, "something else"));
    expect(store.get(record.id)).toMatchObject({ title: "Fix the scroll clamp", titleSource: "prompt" });
  });

  test("a manual title is never overwritten, and reset re-derives from the first prompt", () => {
    const dir = tempDir("monad-titles-");
    const dbPath = join(dir, "monad.db");
    const store = openStore(dbPath);
    const record = store.create(makeRecord());
    store.setTitle(record.id, "my name", "manual");
    store.append(record.id, "prompt", prompt(record.id, "first ask"));
    expect(store.get(record.id)).toMatchObject({ title: "my name", titleSource: "manual" });

    // Not even by a backfill from scratch.
    const db = new Database(dbPath);
    db.exec("DELETE FROM index_state; DELETE FROM search_fts; DELETE FROM session_repos;");
    db.close();
    store.backfillIndex();
    expect(store.get(record.id)?.title).toBe("my name");

    store.resetTitle(record.id);
    expect(store.get(record.id)).toMatchObject({ title: "first ask", titleSource: "prompt" });
  });

  test("setting a title does not count as activity", () => {
    const dir = tempDir("monad-titles-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord({ updatedAt: "2026-01-01T00:00:00.000Z" }));
    store.setTitle(record.id, "renamed", "manual");
    expect(store.get(record.id)?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(() => store.setTitle(Bun.randomUUIDv7(), "x", "manual")).toThrow(/unknown session/);
  });
});

/**
 * The M2 schema exactly as a pre-Link monadd left it: no title columns, no
 * index tables, user_version 0.
 */
function writePreLinkDatabase(dbPath: string, sessions: Array<{ id: string; cwd: string; events: Array<[EventKind, unknown]> }>) {
  const db = new Database(dbPath, { create: true, strict: true });
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, backend TEXT NOT NULL, agent_session_id TEXT,
      mode TEXT NOT NULL, status TEXT NOT NULL, trust TEXT, base TEXT, head TEXT, pr TEXT,
      exec_allowlist TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
      ts TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  for (const session of sessions) {
    db.query(
      `INSERT INTO sessions (id, cwd, backend, mode, status, trust, created_at, updated_at)
       VALUES ($id, $cwd, 'claude-acp', 'interactive', 'idle', 'trusted', $now, $now)`,
    ).run({ id: session.id, cwd: session.cwd, now });
    for (const [kind, payload] of session.events) {
      db.query("INSERT INTO events (session_id, ts, kind, payload) VALUES ($id, $now, $kind, $payload)").run({
        id: session.id,
        now,
        kind,
        payload: JSON.stringify(payload),
      });
    }
  }
  db.close();
}

describe("backfill", () => {
  function preLinkFixture(home: string) {
    const kestrel = makeRepo(join(home, "Developer"), "kestrel");
    const a = Bun.randomUUIDv7();
    const b = Bun.randomUUIDv7();
    const events = (id: string): Array<[EventKind, unknown]> => [
      ["session_created", { id, cwd: home }],
      ["prompt", prompt(id, "what broke with kestrel scrolling?")],
      ["update", chunk(id, "Four reports; ")],
      ["update", tool(id, { title: "Edit", locations: [{ path: join(kestrel, "src", "main.ts") }] })],
      ["update", chunk(id, "the status-row clamp landed in build 72.")],
      ["turn_ended", { stopReason: "end_turn" }],
      ["prompt", prompt(id, "and what is left?")],
      ["update", chunk(id, "Two deferred divergences.")],
    ];
    writePreLinkDatabase(join(home, "monad.db"), [
      { id: a, cwd: home, events: events(a) },
      { id: b, cwd: home, events: events(b) },
    ]);
    return { kestrel, a, b };
  }

  test("REQUIRED: backfill indexes a pre-Link database and is idempotent", () => {
    const home = tempDir("monad-backfill-");
    const dbPath = join(home, "monad.db");
    const { kestrel, a, b } = preLinkFixture(home);

    const store = openStore(dbPath, home);
    expect(store.search("clamp").map((h) => h.sessionId).sort()).toEqual([a, b].sort());
    expect(store.reposFor(a).map((r) => r.repoRoot)).toEqual([kestrel]);
    expect(store.get(a)?.title).toBe("what broke with kestrel scrolling?");
    const once = derivedSnapshot(dbPath);

    // Running it again (explicitly, and by reopening) changes nothing.
    expect(store.backfillIndex()).toBe(0);
    store.close();
    const reopened = openStore(dbPath, home);
    expect(reopened.backfillIndex()).toBe(0);
    expect(derivedSnapshot(dbPath)).toEqual(once);

    // What the unfinished second turn said is there. Should it go on, it is still one row.
    expect(reopened.search("deferred", { sessionIds: [a] })).toHaveLength(1);
    const next = reopened.append(a, "update", chunk(a, " Both are tracked."));
    reopened.append(a, "turn_ended", { stopReason: "end_turn" });
    const hit = reopened.search("tracked", { sessionIds: [a] })[0];
    expect(hit?.lastSeq).toBe(next.seq);
    expect(reopened.search("deferred", { sessionIds: [a] }).map(({ firstSeq }) => firstSeq)).toEqual([hit!.firstSeq]);
  });

  test.each([1, 5])("any log gives the same index live, in one go, and with a stop at every event in %d", (every) => {
    const random = (() => {
      let state = 99;
      return (n: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * n);
      };
    })();
    const id = Bun.randomUUIDv7();
    const said = ["The wheel ", "lands. ", "\n", "x".repeat(9000), "and more ".repeat(900), "many words ".repeat(9000)];
    const made: ((seq: number) => [EventKind, unknown][])[] = [
      () => [["update", chunk(id, said[random(said.length)]!)]],
      () => [["update", chunk(id, said[random(said.length)]!)]],
      () => [TOKEN.slice(0, 18), TOKEN.slice(18, 25), TOKEN.slice(25)].map((text) => ["update", chunk(id, text)]),
      (seq) => [["update", tool(id, { toolCallId: `t${seq}`, title: `Read ${seq}`, locations: [{ path: "/nowhere/a.ts" }] })]],
      (seq) => [["prompt", prompt(id, `ask ${seq} ${TOKEN}`)]],
      () => [["turn_ended", { stopReason: "end_turn" }]],
      () => [["error", { message: "boom" }]],
      () => [["update", { sessionId: id, update: { sessionUpdate: "usage_update", used: 1 } }]],
    ];
    const events = Array.from({ length: 40 }, (_, seq) => made[random(made.length)]!(seq)).flat();
    events.push(["turn_ended", { stopReason: "end_turn" }]);
    const write = (stops: (index: number) => boolean) => {
      const dbPath = join(tempDir("monad-same-"), "monad.db");
      let store = openStore(dbPath);
      store.create(makeRecord({ id }));
      for (const [index, [kind, payload]] of events.entries()) {
        store.append(id, kind, payload);
        if (stops(index)) {
          // As after a process that died: what waited in its memory is gone.
          store = openStore(dbPath);
        }
      }
      store.close();
      return { rows: rowsIn(dbPath), dbPath };
    };
    const rowsIn = (dbPath: string) =>
      (derivedSnapshot(dbPath).fts as Record<string, unknown>[]).map(({ kind, text, first_seq, last_seq }) => [kind, text, first_seq, last_seq]);
    const live = write(() => false);
    const db = new Database(live.dbPath);
    db.exec("DELETE FROM search_fts; DELETE FROM session_repos; DELETE FROM index_state;");
    db.close();
    openStore(live.dbPath).close();
    expect(rowsIn(live.dbPath)).toEqual(live.rows);
    expect(live.rows.length).toBeGreaterThan(25);
    expectNoFragment(live.rows.map(([, text]) => text as string), TOKEN.slice(4));
    expect(write((index) => index % every === 0).rows).toEqual(live.rows);
  });

  test("an event that cannot be read is left out, and stops neither the open nor the rest", () => {
    const home = tempDir("monad-backfill-");
    const dbPath = join(home, "monad.db");
    const { a, b } = preLinkFixture(home);
    const db = new Database(dbPath);
    const add = db.query("INSERT INTO events (session_id, ts, kind, payload) VALUES (?, ?, ?, ?)");
    const now = new Date().toISOString();
    add.run(a, now, "from_a_newer_monad", "{}");
    add.run(a, now, "prompt", '{"hunter2secret');
    add.run(a, "yesterday", "prompt", JSON.stringify(prompt(a, "bad time")));
    add.run(a, now, "prompt", JSON.stringify(prompt(a, "after the bad ones")));
    db.close();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = openStore(dbPath, home);
      expect(store.search('"after the bad ones"')).toHaveLength(1);
      expect(store.search("clamp").map((hit) => hit.sessionId).sort()).toEqual([a, b].sort());
      expect(warn.mock.calls).toEqual([[`monad: 3 events of session ${a} cannot be read and are not searchable`]]);
      store.close();
      openStore(dbPath, home);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("backfill produces exactly what live indexing produced", () => {
    const home = tempDir("monad-backfill-");
    const dbPath = join(home, "monad.db");
    const repo = makeRepo(home, "alpha");
    const store = openStore(dbPath, home);
    const record = store.create(makeRecord({ cwd: repo }));
    store.append(record.id, "session_created", record);
    scriptTurn(store, record.id, join(repo, "src", "main.ts"));
    store.append(record.id, "prompt", prompt(record.id, "again"));
    store.append(record.id, "update", chunk(record.id, `open row with ${TOKEN.slice(0, 18)}`));
    store.append(record.id, "update", chunk(record.id, `${TOKEN.slice(18)} split`));
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });
    const live = derivedSnapshot(dbPath);
    store.close();

    const db = new Database(dbPath);
    db.exec("DELETE FROM search_fts; DELETE FROM session_repos; DELETE FROM index_state;");
    db.close();
    openStore(dbPath, home);
    expect(derivedSnapshot(dbPath)).toEqual(live);
  });

  test("a database from an older index generation is rebuilt from the log", () => {
    const home = tempDir("monad-backfill-");
    const dbPath = join(home, "monad.db");
    const store = openStore(dbPath, home);
    const record = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, "rebuild me"));
    store.close();

    // Simulate stale derived rows from a previous generation.
    const db = new Database(dbPath);
    db.query(
      "INSERT INTO search_fts (text, session_id, kind, first_seq, last_seq, ts) VALUES ('stale row', $id, 'agent', 1, 1, 'x')",
    ).run({ id: record.id });
    db.exec(`PRAGMA user_version = ${INDEX_GENERATION - 1};`);
    db.close();

    const reopened = openStore(dbPath, home);
    expect(reopened.search("stale")).toEqual([]);
    expect(reopened.search("rebuild")).toHaveLength(1);
    const check = new Database(dbPath, { readonly: true });
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: INDEX_GENERATION });
    check.close();
  });

  test("a database of the first Link index loses its old rows and titles, which may hold part of a token", () => {
    const home = tempDir("monad-backfill-");
    const dbPath = join(home, "monad.db");
    const store = openStore(dbPath, home);
    const record = store.create(makeRecord());
    const named = store.create(makeRecord());
    store.append(record.id, "prompt", prompt(record.id, "rebuild me"));
    store.setTitle(named.id, "my own name", "manual");
    store.close();
    const db = new Database(dbPath);
    db.exec(`
      DROP TABLE index_state;
      CREATE TABLE index_state (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        last_indexed_seq INTEGER NOT NULL DEFAULT 0,
        open_rowid INTEGER,
        open_bytes INTEGER NOT NULL DEFAULT 0
      );
      PRAGMA user_version = 1;
    `);
    db.query("UPDATE sessions SET title = 'use ghp_leaked' WHERE id = $id").run({ $id: record.id });
    db.query(
      "INSERT INTO search_fts (text, session_id, kind, first_seq, last_seq, ts) VALUES ('leaked fragment', ?, 'agent', 1, 1, 'x')",
    ).run(record.id);
    db.close();

    const reopened = openStore(dbPath, home);
    expect(reopened.search("leaked")).toEqual([]);
    expect([reopened.get(record.id)?.title, reopened.get(named.id)?.title]).toEqual(["rebuild me", "my own name"]);
    reopened.append(record.id, "prompt", prompt(record.id, "still indexing"));
    expect(reopened.search("indexing")).toHaveLength(1);
  });
});

describe("an index that is broken", () => {
  function filled() {
    const dbPath = join(tempDir("monad-broken-"), "monad.db");
    const store = openStore(dbPath);
    const { id } = store.create(makeRecord());
    for (let turn = 0; turn < 30; turn += 1) {
      store.append(id, "prompt", prompt(id, `turn ${turn} of the wombat ${"and some words ".repeat(40)}`));
    }
    store.close();
    return { dbPath, id };
  }

  const bySql = (sql: string) => (dbPath: string) => {
    const db = new Database(dbPath);
    db.exec(sql);
    db.close();
  };
  const byBytes = (table: string, ids: (id: number) => boolean) => (dbPath: string) => {
    expect(zeroBlobs(dbPath, table, ids)).toBeGreaterThan(0);
  };

  const onState = (body: string) =>
    ["INSERT", "UPDATE"].map((what) => `CREATE TRIGGER on_${what} AFTER ${what} ON index_state BEGIN ${body}; END;`).join(" ");
  test.each([
    ["its blocks are zeroed", byBytes("search_fts_data", (id) => id > 10)],
    ["its structure is zeroed", byBytes("search_fts_data", (id) => id === 10)],
    ["the lengths of its rows are zeroed", byBytes("search_fts_docsize", () => true)],
    ["its state has other columns", bySql("ALTER TABLE index_state RENAME COLUMN seen_seq TO before")],
    ["its state is gone", bySql("DROP TABLE index_state")],
    ["writing it fails", bySql(onState("SELECT RAISE(ABORT, 'broken')"))],
    [
      "only the commit fails",
      bySql(
        `CREATE TABLE trap (id TEXT REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED); ${onState("INSERT INTO trap VALUES ('nobody')")}`,
      ),
    ],
  ])("%s: no append fails, the log has every event, and the next open builds it again", (_, damage) => {
    const { dbPath, id } = filled();
    damage(dbPath);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = openStore(dbPath);
      for (let turn = 0; turn < 20; turn += 1) {
        store.append(id, "prompt", prompt(id, `zebra ${turn} hunter2secret`));
        store.append(id, "update", chunk(id, "said the zebra"));
        store.append(id, "turn_ended", { stopReason: "end_turn" });
      }
      expect(store.replay(id)).toHaveLength(30 + 60);
      expect(() => store.search("zebra")).not.toThrow();
      store.close();
      // Once broken it is built anew; at the latest by the open after that.
      openStore(dbPath).close();
      const repaired = openStore(dbPath);
      expect(repaired.search("zebra", { limit: 200 })).toHaveLength(40);
      expect(repaired.search("wombat", { limit: 200 })).toHaveLength(30);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("hunter2");
      expect(warn.mock.calls.length).toBeLessThan(5);
    } finally {
      warn.mockRestore();
    }
  });

  test("a search that meets the damage finds nothing, and the next open builds the index again", () => {
    const { dbPath } = filled();
    // Its totals, which every search needs. Not every SQLite notices that other blocks are empty.
    zeroBlobs(dbPath, "search_fts_data", (id) => id === 1);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = openStore(dbPath);
      expect([store.search("wombat"), store.search("wombat")]).toEqual([[], []]);
      store.close();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(openStore(dbPath).search("wombat", { limit: 200 })).toHaveLength(30);
    } finally {
      warn.mockRestore();
    }
  });

  test("another program that holds the database fails an append, as before, and not the index", () => {
    const dbPath = join(tempDir("monad-broken-"), "monad.db");
    const store = openStore(dbPath);
    const { id } = store.create(makeRecord());
    store.append(id, "update", chunk(id, "the zebra "));
    connection(store).exec("PRAGMA busy_timeout = 20;");
    const other = new Database(dbPath);
    other.exec("BEGIN IMMEDIATE;");
    expect(() => store.append(id, "update", chunk(id, "never said "))).toThrow("locked");
    other.exec("ROLLBACK;");
    other.close();
    store.append(id, "update", chunk(id, "is here"));
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    expect(store.replay(id)).toHaveLength(3);
    expect(store.search("zebra").map(({ snippet }) => snippet)).toEqual(["the «zebra» is here"]);
  });

  test("a title made anew skips a prompt that cannot be read, and does not quote it", () => {
    const dbPath = join(tempDir("monad-broken-"), "monad.db");
    const store = openStore(dbPath);
    const { id } = store.create(makeRecord());
    store.append(id, "prompt", prompt(id, "first"));
    store.append(id, "prompt", prompt(id, "second"));
    connection(store).exec(`UPDATE events SET payload = '{"hunter2secret' WHERE payload LIKE '%first%'`);
    store.setTitle(id, "mine", "manual");
    store.resetTitle(id);
    expect(store.get(id)?.title).toBe("second");
  });

  test("an append that fails for its own reasons still fails, and does not end the index", () => {
    const store = openStore(join(tempDir("monad-broken-"), "monad.db"));
    const { id } = store.create(makeRecord());
    expect(() => store.append(Bun.randomUUIDv7(), "prompt", prompt(id, "no such session"))).toThrow();
    store.append(id, "prompt", prompt(id, "the zebra"));
    expect(store.search("zebra")).toHaveLength(1);
  });

  test("two events of one step that is rolled back leave no gap in the index, though it is tried twice", () => {
    const store = openStore(join(tempDir("monad-index-"), "monad.db"));
    const { id } = store.create(makeRecord());
    store.append(id, "prompt", prompt(id, "Where is the heron?"));
    store.append(id, "update", chunk(id, "It stands"));
    const both = () =>
      store.append(id, "error", { message: "It flew away." }, () => {
        store.append(id, "prompt", prompt(id, "And the egret?"));
        throw new Error("the disk is full");
      });
    expect(both).toThrow("the disk is full");
    store.append(id, "update", chunk(id, " by the water."));
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    expect(["stands", "water", "egret"].map((word) => store.search(word).length)).toEqual([1, 1, 0]);
  });

  test("a newer monad's database: its index is left alone, and everything else works", () => {
    const { dbPath, id } = filled();
    const db = new Database(dbPath);
    db.exec(`PRAGMA user_version = ${INDEX_GENERATION + 1}; DROP TABLE index_state; CREATE TABLE index_state (other TEXT);`);
    db.close();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = openStore(dbPath);
      store.append(id, "prompt", prompt(id, "the zebra"));
      expect([store.replay(id).length, store.search("zebra"), store.reposFor(id)]).toEqual([31, [], []]);
      expect(warn).toHaveBeenCalledTimes(1);
      store.close();
      const check = new Database(dbPath);
      expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: INDEX_GENERATION + 1 });
      expect(check.query("SELECT count(*) AS n FROM search_fts").get()).toEqual({ n: 30 });
      check.close();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("session ordering", () => {
  test("list orders by created_at then id, so imported v4 ids sort by time", () => {
    const dir = tempDir("monad-order-");
    const store = openStore(join(dir, "monad.db"));
    const later = store.create(
      makeRecord({ id: "00000000-0000-4000-8000-000000000001", createdAt: "2026-02-01T00:00:00.000Z" }),
    );
    const earlier = store.create(
      makeRecord({ id: "ffffffff-ffff-4fff-bfff-ffffffffffff", createdAt: "2026-01-01T00:00:00.000Z" }),
    );
    expect(store.list().map((r) => r.id)).toEqual([earlier.id, later.id]);
  });

  test("lastEventOfKind returns the newest event of that kind", () => {
    const dir = tempDir("monad-order-");
    const store = openStore(join(dir, "monad.db"));
    const record = store.create(makeRecord());
    store.append(record.id, "turn_ended", { stopReason: "end_turn" });
    const newest = store.append(record.id, "turn_ended", { stopReason: "cancelled" });
    expect(store.lastEventOfKind(record.id, "turn_ended")).toEqual(newest);
    expect(store.lastEventOfKind(record.id, "error")).toBeUndefined();
  });
});
