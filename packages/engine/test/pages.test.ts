import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_MAX_BYTES, type EventKind, type SessionRecord } from "@aaroncx/protocol";
import { MixedSessions } from "../src/mixed.ts";
import { joinLog, PAGE_BYTES, PAGE_EVENTS, PAGE_HARD_FACTOR, type PagedEvent, readEventPage } from "../src/pages.ts";
import { SessionStore } from "../src/store.ts";
import {
  chunk,
  commands,
  config,
  permissionRequested,
  permissionResolved,
  prompt,
  thought,
  toolCall,
  toolUpdate,
  usage,
} from "./fixtures/log-events.ts";

// The logs here have thousands of events, and each waits for the disk: 5 ms on Windows, more on a busy runner.
setDefaultTimeout(60_000);

/**
 * Pages of a session's log for the phone's chat (decision record 0014, milestone 3a): words of one message
 * joined, a page that starts where a turn does, and nothing cut in two.
 */

let dirs: string[] = [];
let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    store.close();
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function openStore(): SessionStore {
  const dir = mkdtempSync(join(tmpdir(), "monad-pages-"));
  dirs.push(dir);
  // The index is not what is tested, and costs time with long logs.
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  stores.push(store);
  return store;
}

function newSession(store: SessionStore): string {
  const now = new Date().toISOString();
  const record: SessionRecord = {
    id: Bun.randomUUIDv7(),
    cwd: "/tmp/repo",
    backend: "claude-acp",
    mode: "interactive",
    status: "idle",
    trust: "trusted",
    createdAt: now,
    updatedAt: now,
  };
  return store.create(record).id;
}

/** A seeded generator, so that a failure can be made again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** A log of `turns` turns of every kind of event, in the order an agent sends them. */
function writeLog(store: SessionStore, id: string, turns: number, seed: number): void {
  const next = random(seed);
  const pick = (n: number) => Math.floor(next() * n);
  store.append(id, "session_created", { id });
  store.append(id, "update", commands(id, "start"));
  let call = 0;
  for (let turn = 0; turn < turns; turn += 1) {
    store.append(id, "prompt", prompt(id, `turn ${turn}`));
    const steps = 1 + pick(40);
    for (let step = 0; step < steps; step += 1) {
      switch (pick(9)) {
        case 0:
        case 1:
        case 2: {
          const messageId = next() < 0.5 ? `m${turn}-${step}` : undefined;
          for (let word = pick(20); word >= 0; word -= 1) {
            store.append(id, "update", chunk(id, `w${word} `, messageId));
          }
          break;
        }
        case 3:
          for (let word = pick(5); word >= 0; word -= 1) {
            store.append(id, "update", thought(id, `t${word} `));
          }
          break;
        case 4: {
          call += 1;
          store.append(id, "update", toolCall(id, `c${call}`));
          if (next() < 0.3) {
            store.append(id, "permission_requested", permissionRequested(id, `c${call}`));
            store.append(id, "update", chunk(id, "while it waits "));
            store.append(id, "permission_resolved", permissionResolved(`c${call}`));
          }
          for (let update = pick(4); update >= 0; update -= 1) {
            store.append(id, "update", toolUpdate(id, `c${call}`, `out ${update}`));
          }
          break;
        }
        case 5:
          store.append(id, "update", usage(id, step * 100, 200_000));
          break;
        case 6:
          store.append(id, "update", next() < 0.5 ? commands(id, `t${turn}`) : config(id, `model-${step}`));
          break;
        case 7:
          // The kind of chunk that is not text is passed on as it is, never joined.
          store.append(id, "update", { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "AA==" } } });
          break;
        default:
          store.append(id, "update", { sessionId: id, update: { sessionUpdate: "plan", entries: [] } });
      }
    }
    store.append(id, ...((next() < 0.1 ? ["error", { message: "failed" }] : ["turn_ended", { stopReason: "end_turn" }]) as [EventKind, unknown]));
  }
}

function wholeLog(store: SessionStore, id: string): PagedEvent[] {
  return joinLog(store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), store.summaryOf(id));
}

/** Every page from the end back to the beginning, oldest first, and the pages themselves. */
function allPages(store: SessionStore, id: string, limit: number) {
  const pages = [];
  let before: number | undefined;
  for (;;) {
    const page = readEventPage(store, id, { before, limit });
    pages.unshift(page);
    const first = page.events[0];
    if (page.isFirst || first === undefined) {
      break;
    }
    before = first.firstSeq ?? first.seq;
  }
  return { pages, events: pages.flatMap((page) => page.events) };
}

describe("joined text", () => {
  test("joins the words of one message, numbered by the last, and never across another event", () => {
    const store = openStore();
    const id = newSession(store);
    const seqs = [
      store.append(id, "prompt", prompt(id, "go")),
      store.append(id, "update", chunk(id, "Hel")),
      store.append(id, "update", chunk(id, "lo")),
      store.append(id, "update", thought(id, "hm")),
      store.append(id, "update", thought(id, "m")),
      store.append(id, "update", chunk(id, "one", "a")),
      store.append(id, "update", chunk(id, "two", "b")),
      store.append(id, "update", commands(id, "old")),
      store.append(id, "update", chunk(id, "three", "b")),
      store.append(id, "update", commands(id, "new")),
      store.append(id, "update", chunk(id, "four", "b")),
    ].map((event) => event.seq);
    const seq = (index: number) => seqs[index] as number;
    const page = readEventPage(store, id, { limit: 300 });
    const shown = page.events.map((event) => {
      const update = (event.payload as { update?: { sessionUpdate: string; content?: { text?: string } } }).update;
      return [event.firstSeq ?? null, event.seq, update?.sessionUpdate ?? event.kind, update?.content?.text ?? null];
    });
    expect(shown).toEqual([
      [null, seq(0), "prompt", null],
      [seq(1), seq(2), "agent_message_chunk", "Hello"],
      [seq(3), seq(4), "agent_thought_chunk", "hmm"],
      [null, seq(5), "agent_message_chunk", "one"],
      [null, seq(6), "agent_message_chunk", "two"],
      // The list that a later one replaced is left out, and still keeps the words apart.
      [null, seq(8), "agent_message_chunk", "three"],
      [null, seq(9), "available_commands_update", null],
      [null, seq(10), "agent_message_chunk", "four"],
    ]);
    expect(page).toMatchObject({ isFirst: true, startsInTurn: false });
    expect(store.eventsAfter(id, 0, seq(10), 100)).toHaveLength(11);
  });

  test("an empty log is one page, and the first", () => {
    const store = openStore();
    expect(readEventPage(store, newSession(store), { limit: 10 })).toEqual({ events: [], isFirst: true, startsInTurn: false });
  });
});

describe("pages", () => {
  test("from the end back to the beginning, put together, are the whole log joined the same way", () => {
    const store = openStore();
    const id = newSession(store);
    writeLog(store, id, 120, 7);
    const whole = wholeLog(store, id);
    for (const limit of [1, 5, 37, 300, 5000]) {
      const { pages, events } = allPages(store, id, limit);
      expect({ limit, events }).toEqual({ limit, events: whole });
      pages.forEach((page, index) => {
        // Each starts at a prompt, or the beginning of the log...
        expect(page.events[0]?.kind === "prompt" || index === 0).toBe(true);
        expect(page.startsInTurn).toBe(false);
        // ...and has at least `limit` events when there are as many before it.
        const before = pages.slice(0, index).reduce((sum, each) => sum + each.events.length, 0);
        expect(page.events.length).toBeGreaterThanOrEqual(Math.min(limit, page.events.length + before));
      });
      expect(pages[0]?.isFirst).toBe(true);
      expect(pages.slice(1).every((page) => !page.isFirst)).toBe(true);
    }
  });

  test("a turn of more than 2,000 events is cut between whole tool calls", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "do everything"));
    for (let call = 0; call < 3000; call += 1) {
      store.append(id, "update", toolCall(id, `c${call}`));
      store.append(id, "update", chunk(id, `between ${call}`));
      store.append(id, "update", toolUpdate(id, `c${call}`));
      if (call % 50 === 0) {
        store.append(id, "permission_requested", permissionRequested(id, `c${call}`));
        store.append(id, "permission_resolved", permissionResolved(`c${call}`));
        store.append(id, "update", toolUpdate(id, `c${call}`, "after the answer"));
      }
    }
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(wholeLog(store, id));
    expect(pages.length).toBeGreaterThan(4);
    for (const [index, page] of pages.entries()) {
      // The cut waits for the end of a tool call: here at most its six events.
      expect(page.events.length).toBeLessThanOrEqual(PAGE_EVENTS + 6);
      expect(page.startsInTurn).toBe(index > 0);
      // Every tool call is on one page.
      const calls = new Set(
        page.events.flatMap((event) => {
          const callId = (event.payload as { update?: { toolCallId?: string }; toolCall?: { toolCallId?: string }; toolCallId?: string })
            ?.update?.toolCallId;
          return callId ? [callId] : [];
        }),
      );
      for (const other of pages.filter((each) => each !== page)) {
        for (const event of other.events) {
          const payload = event.payload as { update?: { toolCallId?: string }; toolCall?: { toolCallId?: string }; toolCallId?: string };
          const callId = payload?.update?.toolCallId ?? payload?.toolCall?.toolCallId ?? payload?.toolCallId;
          expect(callId === undefined || !calls.has(callId)).toBe(true);
        }
      }
    }
  });

  test("a tool call whose start never comes does not keep a long turn whole", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "go"));
    for (let step = 0; step < 12_000; step += 1) {
      store.append(id, "update", { sessionId: id, update: { sessionUpdate: "plan", entries: [] } });
    }
    store.append(id, "update", toolUpdate(id, "never-started"));
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(wholeLog(store, id));
    expect(Math.max(...pages.map((page) => page.events.length))).toBeLessThanOrEqual(PAGE_HARD_FACTOR * PAGE_EVENTS + 1);
    expect(pages.length).toBeGreaterThan(1);
  });

  test("a turn of more than 2 MB is cut, and one message larger than that stays whole", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "read the big files"));
    const output = "x".repeat(200 * 1024);
    for (let call = 0; call < 40; call += 1) {
      store.append(id, "update", toolCall(id, `c${call}`));
      store.append(id, "update", toolUpdate(id, `c${call}`, output));
    }
    const words = "y".repeat(64 * 1024);
    for (let piece = 0; piece < 48; piece += 1) {
      store.append(id, "update", chunk(id, words));
    }
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(wholeLog(store, id));
    const sizes = pages.map((page) => JSON.stringify(page).length);
    // The newest page is the one message of 3 MB alone.
    expect(pages.at(-1)?.events).toHaveLength(1);
    expect(sizes.at(-1)).toBeGreaterThan(3 * 1024 * 1024);
    for (const size of sizes.slice(0, -1)) {
      expect(size).toBeLessThanOrEqual(PAGE_BYTES + 256 * 1024);
    }
    expect(pages.slice(1).every((page) => page.startsInTurn)).toBe(true);
  });

  test("the first page of a log of 40,000 chunks: time and size", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "write a long reply"));
    const started = performance.now();
    for (let word = 0; word < 40_000; word += 1) {
      store.append(id, "update", chunk(id, `word${word} `));
      if (word % 100 === 99) {
        store.append(id, "update", toolCall(id, `c${word}`));
        store.append(id, "update", toolUpdate(id, `c${word}`));
      }
    }
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    const written = performance.now() - started;
    const one = newSession(store);
    store.append(one, "prompt", prompt(one, "write one message"));
    for (let word = 0; word < 40_000; word += 1) {
      store.append(one, "update", chunk(one, `word${word} `));
    }
    store.append(one, "turn_ended", { stopReason: "end_turn" });
    for (const [what, session] of [
      ["400 messages with tool calls between them", id],
      ["one message", one],
    ] as const) {
      const times: number[] = [];
      let page = readEventPage(store, session, { limit: 300 });
      for (let run = 0; run < 3; run += 1) {
        const before = performance.now();
        page = readEventPage(store, session, { limit: 300 });
        times.push(performance.now() - before);
      }
      const bytes = Buffer.byteLength(JSON.stringify(page));
      console.log(
        `first page of 40,000 chunks in ${what}: ${page.events.length} events, ${bytes} bytes, ${times.map((ms) => ms.toFixed(1)).join(", ")} ms (log written in ${written.toFixed(0)} ms)`,
      );
      expect(page.isFirst).toBe(true);
      expect(Math.min(...times)).toBeLessThan(1000);
    }
  }, 60_000);
});

const MiB = 1024 * 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The events with those left without a payload that no answer could hold. */
function asSent(events: PagedEvent[]): PagedEvent[] {
  return events.map((event) => {
    const { payload, ...rest } = event;
    return jsonBytes(event) > ANSWER_MAX_BYTES ? rest : { ...rest, payload };
  });
}

describe("nothing over 32 MiB", () => {
  test("a page of many large turns ends sooner and its cursor leaves out nothing", () => {
    const store = openStore();
    const id = newSession(store);
    // 0.4 MiB as characters and 1.1 MiB as it is sent: two bytes for each letter, six for each control character.
    const output = "\u00fc".repeat(300 * 1024) + "\u0001".repeat(85 * 1024);
    for (let turn = 0; turn < 40; turn += 1) {
      store.append(id, "prompt", prompt(id, `turn ${turn}`));
      store.append(id, "update", toolCall(id, `c${turn}`));
      store.append(id, "update", toolUpdate(id, `c${turn}`, output));
      store.append(id, "turn_ended", { stopReason: "end_turn" });
    }
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(wholeLog(store, id));
    expect(pages).toHaveLength(2);
    for (const [index, page] of pages.entries()) {
      expect(jsonBytes(page)).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
      expect(page.isFirst).toBe(index === 0);
      expect(page.startsInTurn).toBe(page.events[0]?.kind !== "prompt");
    }
    // It ends only where one more event would have been too much.
    const [older, newer] = pages as [(typeof pages)[0], (typeof pages)[0]];
    expect(jsonBytes({ ...newer, events: [older.events.at(-1), ...newer.events] })).toBeGreaterThan(ANSWER_MAX_BYTES);
  });

  test("an event that no page can hold goes without its payload, and takes no room from its turn", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "read the picture"));
    store.append(id, "update", toolCall(id, "c1"));
    for (let step = 0; step < 12; step += 1) {
      store.append(id, "update", thought(id, "y".repeat(200 * 1024)));
      store.append(id, "update", usage(id, step, 200_000));
    }
    const large = store.append(id, "update", toolUpdate(id, "c1", "x".repeat(33 * MiB)));
    store.append(id, "update", chunk(id, "There it is."));
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(asSent(wholeLog(store, id)));
    expect(events.find(({ seq }) => seq === large.seq)).toEqual({ seq: large.seq, sessionId: id, ts: large.ts, kind: "update" });
    // The end of a tool call without its payload still keeps the call whole, and with it more than 2 MB of its turn.
    expect(pages.map((page) => [page.events.length, page.startsInTurn])).toEqual([
      [1, false],
      [28, true],
    ]);
  });

  test("a message that is too large only once it is joined, or only once it is escaped, keeps its numbers", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "write a book"));
    const pieces = Array.from({ length: 34 }, () => store.append(id, "update", chunk(id, "z".repeat(MiB))));
    const control = store.append(id, "update", thought(id, "\u0001".repeat(6 * MiB)));
    store.append(id, "turn_ended", { stopReason: "end_turn" });
    const { events } = allPages(store, id, 300);
    expect(events).toEqual(asSent(wholeLog(store, id)));
    expect(events.slice(1, 3)).toEqual([
      { seq: pieces.at(-1)?.seq as number, firstSeq: pieces[0]?.seq as number, sessionId: id, ts: pieces.at(-1)?.ts as string, kind: "update" },
      { seq: control.seq, sessionId: id, ts: control.ts, kind: "update" },
    ]);
  });

  test("large prompts one after another: each page starts at a prompt, or says that it does not", () => {
    const store = openStore();
    const id = newSession(store);
    store.append(id, "prompt", prompt(id, "first"));
    for (let step = 0; step < 10; step += 1) {
      store.append(id, "update", toolCall(id, `c${step}`));
      store.append(id, "update", toolUpdate(id, `c${step}`, "x".repeat(150 * 1024)));
    }
    store.append(id, "prompt", prompt(id, "p".repeat(31 * MiB)));
    store.append(id, "prompt", prompt(id, "q".repeat(20 * MiB)));
    const { pages, events } = allPages(store, id, 300);
    expect(events).toEqual(wholeLog(store, id));
    expect(pages.every((page) => jsonBytes(page) <= ANSWER_MAX_BYTES)).toBe(true);
    // The second page has room for some of the turn before its prompt, and says that it starts inside it.
    expect(pages.map(({ events: [first], startsInTurn }) => [first?.kind, startsInTurn])).toEqual([
      ["prompt", false],
      ["update", true],
      ["prompt", false],
    ]);
  });

  test("a page of a mixed session keeps to the limit, forwards and backwards", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-pages-mixed-"));
    dirs.push(dir);
    const store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
    stores.push(store);
    const sessions = new MixedSessions(store, Object.assign(() => undefined, { list: () => [] }));
    const { id } = sessions.start("phone");
    for (let turn = 0; turn < 14; turn += 1) {
      store.append(id, "prompt", prompt(id, turn === 9 ? "x".repeat(33 * MiB) : "\u0001".repeat(512 * 1024)));
      store.append(id, "turn_ended", { stopReason: "end_turn" });
    }
    const whole = asSent(
      store.replay(id).map(({ seq, sessionId, ts, kind, payload }) => ({ seq, sessionId, ts, kind, payload: kind === "session_created" ? { id } : payload })),
    );
    expect(whole.filter(({ payload }) => payload === undefined)).toHaveLength(1);

    const back: PagedEvent[][] = [];
    for (let before: number | undefined; ; ) {
      const page = sessions.appEvents(id, "phone", before);
      expect(jsonBytes(page)).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
      back.unshift(page.events);
      before = page.before;
      if (before === undefined) {
        break;
      }
      expect(before).toBe(page.events[0]?.seq as number);
    }
    expect(back.flat()).toEqual(whole);

    const on: PagedEvent[][] = [];
    for (let after: number | undefined = 0; after !== undefined; ) {
      const page = sessions.appEvents(id, "phone", undefined, after);
      expect(jsonBytes(page)).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
      on.push(page.events);
      after = page.nextAfter;
    }
    expect(on.flat()).toEqual(whole);
    // 29 events, so one page if it were not for the 39 MiB in them.
    expect([back.length, on.length]).toEqual([2, 2]);
  });
});
