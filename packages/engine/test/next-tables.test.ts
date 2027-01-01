import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { aiOf, type NextAi, NextListChangedError, writeNextAis } from "../src/next-tables.ts";
import { BackendChangedError, SessionStore } from "../src/store.ts";

/**
 * The list of the AIs that may go on at a limit, and what monad keeps of the ones that had a session: the two tables alone. What a
 * message then brings along: next-record.test.ts.
 */

const dirs: string[] = [];
const stores: SessionStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-next-"));
  dirs.push(dir);
  return join(dir, "monad.db");
}

function openStore(dbPath = tempDbPath()): SessionStore {
  const store = new SessionStore({ dbPath });
  stores.push(store);
  return store;
}

const ADDRESS = "native:openai-compatible/qwen3:8b@http://127.0.0.1:8080/v1";
const CLAUDE = { backend: "claude-acp", model: "opus", effort: "high" };
const CODEX = { backend: "codex-acp", effort: "medium" };
const OPENCODE = { backend: "opencode-acp", model: "openai/gpt-x" };

/** A session with Claude that has a conversation and some events. */
function session(store: SessionStore, runsOn: Partial<SessionRecord> = CLAUDE, agreed: Array<[string, string]> = []) {
  const now = new Date().toISOString();
  const { id } = store.create({
    id: Bun.randomUUIDv7(), cwd: "/tmp/repo", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now, ...CLAUDE, ...runsOn,
  }, agreed);
  store.setAgentSessionId(id, "claude-1");
  const append = () => store.append(id, "error", { message: "a line" }).seq;
  append();
  return {
    id,
    append,
    ais: () => store.next.ofSession(id),
    runs: () => {
      const { backend, model, effort, agentSessionId } = store.get(id) as SessionRecord;
      return { backend, model, effort, agentSessionId };
    },
  };
}

describe("the name of an AI", () => {
  test("is its harness with whose model it is", () => {
    const names: Array<[string, string | undefined, string]> = [
      ["claude-acp", "opus", "claude-acp"],
      ["claude-acp", undefined, "claude-acp"],
      ["codex-acp", "gpt-x", "codex-acp"],
      ["opencode-acp", "openai/gpt-x", "opencode-acp:openai"],
      ["opencode-acp", "anthropic/claude-x", "opencode-acp:anthropic"],
      ["native:ollama/qwen3:8b", undefined, "native:ollama"],
      ["native:ollama/llama", "llama", "native:ollama"],
      ["claude-local:ollama/qwen3:8b", undefined, "claude-local:ollama"],
      [ADDRESS, undefined, "native:openai-compatible@http://127.0.0.1:8080/v1"],
      ["later:future/x", "m", "later:future/x"],
    ];
    expect(names.map(([backend, model]) => aiOf(backend, model))).toEqual(names.map(([, , name]) => name));
  });
});

describe("the list", () => {
  const entry = (runsOn: Omit<Partial<NextAi>, "ai"> & { backend: string }, name: string) => ({
    ...runsOn, name, ask: `${name} gets the chat.`, mark: `mark of ${name}`, agreedAt: "2026-12-31T20:00:00.000Z",
  });
  const claude = entry(CLAUDE, "Claude");
  const codex = entry({ backend: "codex-acp" }, "Codex");
  const local = entry({ backend: "native:ollama/qwen3:8b" }, "qwen3:8b");
  const listed = { claude: { ...claude, ai: "claude-acp" }, codex: { ...codex, ai: "codex-acp" }, local: { ...local, ai: "native:ollama" } };

  test("is empty until the computer writes one, which then has its order and every sentence, also at the next start", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    expect(store.next.list()).toEqual([]);
    store.next.set([claude, codex, local]);
    expect(store.next.list()).toEqual([listed.claude, listed.codex, listed.local]);
    store.next.set([local, claude]);
    expect(openStore(dbPath).next.list()).toEqual([listed.local, listed.claude]);
    store.next.set([]);
    expect(store.next.list()).toEqual([]);
  });

  test("is written by the command line beside a monadd that has the file open, which has it at once", () => {
    const dbPath = tempDbPath();
    const { next } = openStore(dbPath);
    next.set([claude]);
    writeNextAis(dbPath, [local, codex]);
    expect(next.list()).toEqual([listed.local, listed.codex]);
    expect(() => writeNextAis(dbPath, [codex, codex])).toThrow("codex-acp is there twice");
    expect(next.list()).toEqual([listed.local, listed.codex]);
    // A wrong path is no reason to begin a new database there.
    const nowhere = join(dirs[0] as string, "other.db");
    expect(() => writeNextAis(nowhere, [codex])).toThrow();
    expect(existsSync(nowhere)).toBe(false);
  });

  test("has no AI twice, by whatever model, and one that would stays as it was", () => {
    const { next } = openStore();
    next.set([codex]);
    expect(() => next.set([claude, { ...claude, model: "sonnet" }])).toThrow("claude-acp is there twice");
    expect(next.list()).toEqual([listed.codex]);
    next.set([entry(OPENCODE, "GPT"), entry({ backend: "opencode-acp", model: "anthropic/x" }, "Claude in opencode")]);
    expect(next.list().map(({ ai }) => ai)).toEqual(["opencode-acp:openai", "opencode-acp:anthropic"]);
  });

  test("is sorted, shortened and emptied by a phone, which adds nobody", () => {
    const { next } = openStore();
    next.set([claude, codex, local]);
    for (const wrong of [["claude-acp", "opencode-acp:openai"], ["codex-acp", "codex-acp"], ["native:ollama/qwen3:8b"], [""]]) {
      expect([wrong, next.keep(wrong), next.list().length]).toEqual([wrong, false, 3]);
    }
    expect([next.keep(["native:ollama", "claude-acp", "codex-acp"]), next.list()]).toEqual([true, [listed.local, listed.claude, listed.codex]]);
    expect([next.keep(["codex-acp"]), next.list()]).toEqual([true, [listed.codex]]);
    expect([next.keep(["claude-acp"]), next.keep([]), next.list()]).toEqual([false, true, []]);
  });

  test("is left alone by a phone that had shown another one: with others, or with the same in another order", () => {
    const { next } = openStore();
    next.set([claude, codex, local]);
    const ids = ["claude-acp", "codex-acp", "native:ollama"];
    for (const was of [[], ["claude-acp", "codex-acp"], [...ids, "opencode-acp:openai"], [...ids].reverse(), ["claude-acp", "codex-acp", "codex-acp"]]) {
      // Also where nobody would be lost by it.
      for (const wanted of [["codex-acp"], [], [...ids].reverse(), ["opencode-acp:openai"]]) {
        expect(() => next.keep(wanted, was)).toThrow(NextListChangedError);
      }
      // What is there already is no change, whatever the phone had shown: it may ask again because no answer reached it.
      expect(next.keep(ids, was)).toBe(true);
      expect(next.list()).toEqual([listed.claude, listed.codex, listed.local]);
    }
    expect([next.keep(["opencode-acp:openai"], ids), next.keep(["native:ollama", "codex-acp"], ids), next.list()]).toEqual([false, true, [listed.local, listed.codex]]);
    expect([next.keep([], ["native:ollama", "codex-acp"]), next.keep([], []), next.list()]).toEqual([true, true, []]);
  });
});

describe("a takeover", () => {
  test("puts the session on the next one, and keeps where the first one was", () => {
    const store = openStore();
    const s = session(store, {}, [["ollama", "1"]]);
    store.writing.setCatalog(s.id, { models: ["opus"] });
    store.writing.setCatalog("claude-acp", { models: ["opus"] });
    const last = s.append();
    expect(s.ais()).toEqual([]);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX, limitedUntil: "2027-01-07T13:00:00.000Z", agreed: [["openai", "2"]] });
    expect(s.runs()).toEqual({ ...CODEX, model: undefined, agentSessionId: undefined });
    expect(s.ais()).toEqual([
      { ai: "claude-acp", ...CLAUDE, agentSessionId: "claude-1", behind: last, leftAt: expect.any(String), limitedUntil: "2027-01-07T13:00:00.000Z", first: true },
      { ai: "codex-acp", ...CODEX, behind: 0, first: false },
    ]);
    // The models of Claude are not Codex's, and only the session's own list goes.
    expect([store.writing.catalog(s.id), store.writing.catalog("claude-acp")]).toEqual([undefined, { models: ["opus"] }]);
    expect([...store.agreed(s.id)]).toEqual([["ollama", "1"], ["openai", "2"]]);
  });

  test("is in the database with its event, or neither is", () => {
    const store = openStore();
    const s = session(store);
    const before = store.newestSeq(s.id);
    const line = { message: "Codex goes on here.", notice: true };
    const { seq } = store.append(s.id, "error", line, () => store.next.passOn(s.id, { was: CLAUDE, to: CODEX }));
    // The line itself is news for Claude.
    expect([s.ais()[0]?.behind, seq > before, s.runs().backend]).toEqual([before, true, "codex-acp"]);
    const [ais, runs, newest] = [s.ais(), s.runs(), store.newestSeq(s.id)];
    // Another monadd moved the session since this one judged it.
    expect(() => store.append(s.id, "error", line, () => store.next.passOn(s.id, { was: CLAUDE, to: OPENCODE }))).toThrow(BackendChangedError);
    expect(() => store.append(s.id, "error", line, () => {
      store.next.passOn(s.id, { was: CODEX, to: OPENCODE });
      throw new Error("the caller's own step failed");
    })).toThrow("own step");
    expect([s.ais(), s.runs(), store.newestSeq(s.id)]).toEqual([ais, runs, newest]);
  });

  test("is written once where the event is written again without its index", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const s = session(store);
    const before = store.newestSeq(s.id);
    const other = new Database(dbPath);
    other.exec("DROP TABLE search_fts; DROP TABLE index_state;");
    other.close();
    let steps = 0;
    store.append(s.id, "error", { message: "Codex goes on here." }, () => {
      steps += 1;
      store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    });
    expect([steps, s.ais().map(({ ai, behind }) => [ai, behind]), s.runs().backend]).toEqual([2, [["claude-acp", before], ["codex-acp", 0]], "codex-acp"]);
  });

  test("of another model of the same AI that was chosen meanwhile keeps that one", () => {
    const store = openStore();
    const s = session(store);
    store.setOptions(s.id, "claude-acp", { backend: "claude-acp", model: "sonnet" });
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    expect(s.ais()[0]).toMatchObject({ ai: "claude-acp", model: "sonnet" });
    expect(s.ais()[0]).not.toHaveProperty("effort");
  });

  test("by a third one leaves the first as it is, and the second with all that it does not know", () => {
    const store = openStore();
    const s = session(store);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    const claude = s.ais()[0];
    store.setAgentSessionId(s.id, "codex-1");
    s.append();
    store.next.passOn(s.id, { was: CODEX, to: OPENCODE });
    expect(s.ais()).toEqual([
      claude as never,
      // It never answered a message that had the record.
      { ai: "codex-acp", ...CODEX, agentSessionId: "codex-1", behind: 0, leftAt: expect.any(String), first: false },
      { ai: "opencode-acp:openai", ...OPENCODE, behind: 0, first: false },
    ]);
  });

  test("of a session that is not there says so", () => {
    expect(() => openStore().next.passOn(Bun.randomUUIDv7(), { was: CLAUDE, to: CODEX })).toThrow("unknown session");
  });
});

describe("what an AI does not know", () => {
  test("is nothing once it has answered with the record, and all again with a new conversation", () => {
    const store = openStore();
    const s = session(store);
    const behind = () => s.ais().map((each) => each.behind);
    const claudes = store.newestSeq(s.id);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    store.next.caughtUp(s.id, "codex-acp", 7); // The record of something else.
    expect(behind()).toEqual([claudes, 0]);
    store.next.caughtUp(s.id, "codex-acp", 0);
    expect(behind()).toEqual([claudes, undefined]);
    store.setAgentSessionId(s.id, "codex-2");
    expect(behind()).toEqual([claudes, 0]);
  });

  test("is nothing to write down in a session that nobody took over, and the others keep theirs", () => {
    const store = openStore();
    const [alone, other] = [session(store), session(store)];
    store.next.passOn(other.id, { was: CLAUDE, to: CODEX });
    store.next.caughtUp(other.id, "codex-acp", 0);
    store.setAgentSessionId(alone.id, "claude-2");
    expect([alone.ais(), alone.runs().agentSessionId, other.ais()[1]?.behind]).toEqual([[], "claude-2", undefined]);
    expect(() => store.setAgentSessionId(Bun.randomUUIDv7(), "x")).toThrow("unknown session");
  });
});

describe("a return", () => {
  test("gives the session back to its first AI, with its conversation, and any of them may take over again", () => {
    const store = openStore();
    const s = session(store);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX, limitedUntil: "2027-01-07T13:00:00.000Z" });
    const behind = s.ais()[0]?.behind;
    store.setAgentSessionId(s.id, "codex-1");
    store.next.passOn(s.id, { was: CODEX, to: OPENCODE, limitedUntil: "2027-01-01T16:20:00.000Z" });
    store.next.caughtUp(s.id, "opencode-acp:openai", 0);
    store.setAgentSessionId(s.id, "opencode-1");
    store.next.caughtUp(s.id, "opencode-acp:openai", 0);
    store.writing.setCatalog(s.id, { models: ["gpt-x"] });
    const last = s.append();
    store.next.goBack(s.id, OPENCODE);
    expect(s.runs()).toEqual({ ...CLAUDE, agentSessionId: "claude-1" });
    expect(s.ais()).toEqual([
      { ai: "claude-acp", ...CLAUDE, agentSessionId: "claude-1", behind, first: true },
      // Codex is still at its limit until then.
      { ai: "codex-acp", ...CODEX, agentSessionId: "codex-1", behind: 0, limitedUntil: "2027-01-01T16:20:00.000Z", first: false },
      { ai: "opencode-acp:openai", ...OPENCODE, agentSessionId: "opencode-1", behind: last, first: false },
    ]);
    expect(store.writing.catalog(s.id)).toBeUndefined();

    // The same one takes over once more, in the conversation that it had here.
    store.next.passOn(s.id, { was: CLAUDE, to: { ...OPENCODE, model: "openai/gpt-y" } });
    expect(s.runs()).toEqual({ backend: "opencode-acp", model: "openai/gpt-y", effort: undefined, agentSessionId: "opencode-1" });
    expect(s.ais()[2]).toEqual({ ai: "opencode-acp:openai", backend: "opencode-acp", model: "openai/gpt-y", agentSessionId: "opencode-1", behind: last, first: false });
    // Claude has not heard of the first time yet, and now there is more.
    expect(s.ais()[0]?.behind).toBe(behind as number);
  });

  test("where nobody stands in, or another monadd was faster, changes nothing, and neither does its event", () => {
    const store = openStore();
    const s = session(store);
    const back = (was: typeof CLAUDE | typeof CODEX) => () => store.append(s.id, "error", { message: "Claude goes on here." }, () => store.next.goBack(s.id, was));
    const newest = store.newestSeq(s.id);
    expect(back(CLAUDE)).toThrow(BackendChangedError);
    expect([s.ais(), store.newestSeq(s.id)]).toEqual([[], newest]);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    store.next.goBack(s.id, CODEX);
    const [ais, runs] = [s.ais(), s.runs()];
    for (const was of [CLAUDE, CODEX]) {
      expect(back(was)).toThrow(BackendChangedError);
    }
    expect([s.ais(), s.runs(), store.newestSeq(s.id)]).toEqual([ais, runs, newest]);
  });
});

test("a takeover and a return wait with their event for another program that is writing", async () => {
  const dbPath = tempDbPath();
  const store = openStore(dbPath);
  const s = session(store);
  const steps = [
    ["codex-acp", () => store.next.passOn(s.id, { was: CLAUDE, to: CODEX })],
    ["claude-acp", () => store.next.goBack(s.id, CODEX)],
  ] as const;
  for (const [backend, moves] of steps) {
    const writer = Bun.spawn([
      process.execPath, "--no-env-file", "--no-install", "-e", `
        import { Database } from "bun:sqlite";
        const db = new Database(process.env.DB);
        db.exec("BEGIN IMMEDIATE");
        console.log("writing");
        Bun.sleepSync(300);
        db.exec("COMMIT");
        db.close();
      `,
    ], { env: { ...process.env, DB: dbPath }, stdout: "pipe" });
    await writer.stdout.getReader().read();
    // A transaction that has read already does not wait for a writer: "database is locked", at once.
    const { seq } = store.append(s.id, "error", { message: "Another AI goes on here.", notice: true }, moves);
    expect([s.runs().backend, store.newestSeq(s.id), await writer.exited]).toEqual([backend, seq, 0]);
  }
}, 20_000);

describe("with other versions of monad", () => {
  test("a database of before opens, and its sessions are as they were", () => {
    const dbPath = tempDbPath();
    const old = openStore(dbPath);
    const s = session(old);
    const before = [old.get(s.id), old.replay(s.id)];
    stores.splice(0).forEach((store) => store.close());
    const db = new Database(dbPath);
    db.exec("DROP TABLE next_ais; DROP TABLE session_ais;");
    db.close();
    const store = openStore(dbPath);
    expect([[store.get(s.id), store.replay(s.id)], store.next.list(), store.next.ofSession(s.id)] as unknown[]).toEqual([before, [], []]);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    expect(store.next.ofSession(s.id)).toHaveLength(2);
  });

  test("an older monadd goes on with whoever has the session, and this one after it", () => {
    const dbPath = tempDbPath();
    const store = openStore(dbPath);
    const s = session(store);
    store.next.passOn(s.id, { was: CLAUDE, to: CODEX });
    // What it writes, in its own words: the conversation, another effort and an event.
    const db = new Database(dbPath, { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    const now = new Date().toISOString();
    db.query("UPDATE sessions SET agent_session_id = $agentSessionId, updated_at = $now WHERE id = $id").run({ id: s.id, agentSessionId: "codex-1", now });
    db.query("UPDATE sessions SET backend = $backend, model = $model, effort = $effort WHERE id = $id AND backend = $was").run({
      id: s.id, was: "codex-acp", backend: "codex-acp", model: null, effort: "low",
    });
    const { seq } = db
      .query<{ seq: number }, Record<string, string>>("INSERT INTO events (session_id, ts, kind, payload) VALUES ($id, $now, 'error', $payload) RETURNING seq")
      .get({ id: s.id, now, payload: JSON.stringify({ message: "x" }) }) as { seq: number };
    db.close();
    store.next.caughtUp(s.id, "codex-acp", 0);
    store.next.goBack(s.id, CODEX);
    expect(s.runs()).toEqual({ ...CLAUDE, agentSessionId: "claude-1" });
    expect(s.ais()[1]).toEqual({ ai: "codex-acp", backend: "codex-acp", effort: "low", agentSessionId: "codex-1", behind: seq, first: false });
  });
});
