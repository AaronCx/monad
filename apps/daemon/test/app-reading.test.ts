import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import {
  type BackendHooks,
  type SessionBackend,
  type SessionClient,
  SessionManager,
  SessionStore,
  writeAppConfig,
} from "@aaroncx/engine";
import {
  ANSWER_MAX_BYTES,
  type AppEvent,
  EventPageSchema,
  type OpenPairingResponse,
  parseProofPairingLink,
  PROMPT_TEXT_MAX_BYTES,
  type ProofPairingLink,
  QUEUE_MAX,
  QueueSchema,
  SEAL_OVERHEAD_BYTES,
  SessionPageSchema,
  SessionSummarySchema,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { appEvent } from "../src/app/log-stream.ts";
import { type PhoneEventStream, TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * What a paired phone reads (decision record 0014, milestone 3a), through the app listener in this process on a
 * real socket, with sessions of a real SessionManager and backends that write what a test tells them to. The
 * stream of a log must give exactly the log, whatever cuts its connection.
 */

// Streams that are read while they are written take their time on a busy machine; a test past its time goes on
// running beside the next one, so a short limit turns one slow test into several failures.
setDefaultTimeout(60_000);

const ADDRESS = "https://machine.example.ts.net:7443";
const ADDRESS_HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

type Script = (hooks: BackendHooks, params: PromptRequest) => Promise<PromptResponse>;

class ScriptedBackend implements SessionBackend {
  constructor(
    readonly hooks: BackendHooks,
    private readonly script: () => Script,
  ) {}
  prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    return this.script()(this.hooks, params);
  }
  async cancel(): Promise<void> {}
  async close(): Promise<void> {}
}

interface Setup {
  door: AppDoor;
  manager: SessionManager;
  store: SessionStore;
  home: string;
  /** What the next turn of any session does. */
  script: { next: Script };
  backends: ScriptedBackend[];
}

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const endTurn: Script = async () => ({ stopReason: "end_turn" });

function setup(options: { keepaliveMs?: number; feedMs?: number; waitingLimit?: number } = {}): Setup {
  const home = mkdtempSync(join(tmpdir(), "monad-app-reading-"));
  writeAppConfig({ machineId: crypto.randomUUID(), address: ADDRESS }, join(home, "app.json"));
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const script = { next: endTurn };
  const backends: ScriptedBackend[] = [];
  const manager = new SessionManager({
    store,
    createBackend: (_record, hooks) => {
      const backend = new ScriptedBackend(hooks, () => script.next);
      backends.push(backend);
      return backend;
    },
  });
  const door = new AppDoor({
    manager,
    store,
    dbPath: join(home, "monad.db"),
    configPath: join(home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: options.keepaliveMs ?? 60_000,
    machineFeedIntervalMs: options.feedMs,
    streamWaitingLimit: options.waitingLimit,
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown().catch(() => {});
    store.close();
    await removeDir(home);
  });
  return { door, manager, store, home, script, backends };
}

async function pairedPhone(s: Setup, name = "Phone"): Promise<TestPhone> {
  const answer = await s.door.openPairing();
  const opened = answer.body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, keyKind: "secure-enclave", login: LOGIN, host: ADDRESS_HOST });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(s.door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

const text = (sessionId: string, words: string): PromptRequest => ({ sessionId, prompt: [{ type: "text", text: words }] });

/** A reply of `count` chunks, written a few at a time, so that a stream reads it while it is written. */
function longReply(count: number, options: { every?: number; pauseMs?: number; word?: (index: number) => string } = {}): Script {
  return async (hooks, params) => {
    for (let index = 0; index < count; index += 1) {
      hooks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: options.word?.(index) ?? `w${index} ` } },
      });
      if (index % (options.every ?? 5) === 0) {
        await Bun.sleep(options.pauseMs ?? 2);
      }
    }
    return { stopReason: "end_turn" };
  };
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

/** How many watches of a session's log the manager holds. */
function watchers(s: Setup, id: string): number {
  return (s.manager as unknown as { watchers: Map<string, Set<unknown>> }).watchers.get(id)?.size ?? 0;
}

/** The log as the phone must have it at the end: every event, as the store holds it. */
function storedLog(s: Setup, id: string): AppEvent[] {
  return s.store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).map(appEvent);
}

/** Takes the whole events of a stream that came after `last`: each once, in order, its id its number. */
function take(stream: PhoneEventStream, from: number, got: AppEvent[], last: number): number {
  for (const event of stream.events.slice(from)) {
    if (event.name !== "event") {
      continue;
    }
    const data = JSON.parse(event.data) as AppEvent;
    expect(event.id).toBe(String(data.seq));
    expect(data.seq).toBeGreaterThan(last);
    got.push(data);
    last = data.seq;
  }
  return last;
}

/** How many bytes the whole events of a stream were on the wire, where each is sealed and on a line of its own. */
function wireBytes(stream: PhoneEventStream): number {
  return stream
    .text()
    .split("\n\n")
    .slice(0, -1)
    .reduce((sum, event) => {
      const sealed = Buffer.byteLength(`${event}\n\n`) + SEAL_OVERHEAD_BYTES;
      return sum + "data: \n\n".length + Math.ceil((sealed * 4) / 3);
    }, 0);
}

/**
 * A phone that reads a session's stream, cut `rounds` times at a random byte (inside a frame too) and opened
 * again after the last whole event each time, as the phone's ReconnectingStream does; then reads until
 * `done` holds. A refusal for too many streams is waited out, like any other. The log has to be longer than all the
 * cuts together, so that each of them comes.
 */
async function collect(
  phone: TestPhone,
  id: string,
  options: { rounds: number; seed: number; maxCut?: number; done: (got: AppEvent[]) => boolean },
): Promise<{ got: AppEvent[]; cutsInFrames: number }> {
  const next = random(options.seed);
  const got: AppEvent[] = [];
  let last = 0;
  let cutsInFrames = 0;
  for (let round = 0; ; round += 1) {
    const cutAt = round < options.rounds ? 1 + Math.floor(next() * (options.maxCut ?? 4000)) : undefined;
    const stream = await phone.openEvents(`/app/v1/sessions/${id}/events?after=${last}`, { cutAt });
    if (stream.status === 429) {
      await Bun.sleep(20);
      round -= 1;
      continue;
    }
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    if (cutAt !== undefined) {
      await stream.ended;
      last = take(stream, 0, got, last);
      if (wireBytes(stream) < cutAt) {
        cutsInFrames += 1;
      }
      continue;
    }
    let seen = 0;
    await waitFor(() => {
      last = take(stream, seen, got, last);
      seen = stream.events.length;
      return options.done(got);
    }, "the rest of the log", 30_000);
    stream.close();
    return { got, cutsInFrames };
  }
}

describe("the list, the marks, the pages and the search", () => {
  test("the machine says what this version can read", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const machine = await phone.machine();
    expect(machine.json.capabilities).toEqual(expect.arrayContaining(["sessions-v1", "events-v1", "search-v1", "stream-v1"]));
  });

  test("lists sessions newest first in pages, with what the list shows of each", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const record = await s.manager.create({ cwd: s.home });
      ids.push(record.id);
      await s.manager.prompt(record.id, text(record.id, `question ${index}`));
    }
    const native = await s.manager.create({ cwd: s.home, backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1" });
    s.script.next = async (hooks, params) => {
      hooks.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1200, size: 8000 } });
      throw new Error("the model server went away");
    };
    await s.manager.prompt(native.id, text(native.id, "and you?")).catch(() => {});
    const first = await phone.send("GET", "/app/v1/sessions?limit=4");
    expect(first.status).toBe(200);
    const page = SessionPageSchema.parse(first.json);
    const at = (index: number) => ids[index] as string;
    expect(page.sessions.map(({ id }) => id)).toEqual([native.id, at(4), at(3), at(2)]);
    expect(page.sessions[0]).toMatchObject({
      backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1",
      model: "qwen",
      effort: null,
      project: null,
      writable: false,
      state: "error",
      lastLine: "and you?",
      context: { used: 1200, size: 8000 },
      title: "and you?",
    });
    expect(page.sessions[1]).toMatchObject({ state: "idle", lastLine: "question 4", model: null, openQuestions: 0 });
    const second = SessionPageSchema.parse((await phone.send("GET", `/app/v1/sessions?limit=4&cursor=${page.next}`)).json);
    expect(second).toEqual({ sessions: expect.any(Array), next: null });
    expect(second.sessions.map(({ id }) => id)).toEqual([at(1), at(0)]);
    // What the list says holds nothing of a path.
    expect(JSON.stringify(page)).not.toContain(s.home);
  });

  test("refuses a query it does not know, one twice, and a cursor that is not its own", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const failures = spyOn(s.door.limiter, "record");
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    for (const target of [
      "/app/v1/sessions?limit=101",
      "/app/v1/sessions?limit=5&limit=6",
      "/app/v1/sessions?sort=title",
      "/app/v1/sessions?cursor=bm90IG91cnM",
      // A cursor of the right shape whose id is not a session id.
      `/app/v1/sessions?cursor=${cursor(["2026-01-01T00:00:00.000Z", "not-an-id"])}`,
      `/app/v1/sessions?cursor=${cursor(["2026-01-01T00:00:00.000Z", "' OR 1=1 --"])}`,
      "/app/v1/sessions?archived=1",
      // An escape as the proof wants one, of a byte that is no text.
      "/app/v1/sessions?limit=%FF",
      "/app/v1/machine?x=1",
    ]) {
      const answer = await phone.send("GET", target);
      expect({ target, status: answer.status, code: answer.json?.error?.code }).toEqual({ target, status: 400, code: "invalid_request" });
    }
    // The search has its words in its body, and is as strict there.
    for (const body of [undefined, {}, { q: 3 }, { q: "x", limit: 0 }, { q: "x", sort: "title" }, "q=x"]) {
      const answer = await phone.send("POST", "/app/v1/search", { body });
      expect({ body, status: answer.status, code: answer.json?.error?.code }).toEqual({ body, status: 400, code: "invalid_request" });
    }
    // Still paired: those were not failed authentications.
    expect((await phone.machine()).status).toBe(200);
    expect(failures).not.toHaveBeenCalled();
  });

  test("a question asked on a client that is attached shows the session as waiting, until it is answered", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    let answer: (response: RequestPermissionResponse) => void = () => {};
    const client: SessionClient = {
      onEvent: () => {},
      requestPermission: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    };
    s.manager.attach(record.id, client);
    s.script.next = async (hooks, params) => {
      await hooks.requestPermission({
        sessionId: params.sessionId,
        toolCall: { toolCallId: "t1", title: "Run the tests", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      return { stopReason: "end_turn" };
    };
    const turn = s.manager.prompt(record.id, text(record.id, "run the tests"));
    const listed = async () => SessionPageSchema.parse((await phone.send("GET", "/app/v1/sessions")).json).sessions[0];
    await waitFor(() => s.manager.openQuestions(record.id) === 1, "the question");
    // The client is asked, nothing is held: the record's status alone still says "running".
    expect(s.store.get(record.id)?.status).toBe("running");
    expect(await listed()).toMatchObject({ id: record.id, state: "waiting_for_permission", openQuestions: 1 });
    answer({ outcome: { outcome: "selected", optionId: "allow" } });
    await turn;
    expect(await listed()).toMatchObject({ id: record.id, state: "idle", openQuestions: 0 });
  });

  test("a session id is checked before any handler: anything else finds no route", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    for (const target of [
      "/app/v1/sessions/not-an-id/events?before=end",
      `/app/v1/sessions/${record.id.toUpperCase()}/events?before=end`,
      `/app/v1/sessions/${record.id}%2Fevents?before=end`,
      `/app/v1/sessions/${Bun.randomUUIDv7()}/events?before=end`,
      `/app/v1/sessions/${Bun.randomUUIDv7()}/events?after=0`,
    ]) {
      const answer = await phone.send("GET", target);
      expect({ target, status: answer.status, code: answer.json?.error?.code }).toEqual({ target, status: 404, code: "not_found" });
    }
    // No phone signs a target with a second spelling, and none is repaired into the one that was signed: for each of
    // these the proof is the one of what a tidy reader would make of it.
    const events = `/app/v1/sessions/${record.id}/events?before=end`;
    expect((await phone.send("GET", events)).status).toBe(200);
    for (const [signed, sent] of [
      [events, `/app/v1/sessions/${record.id.replaceAll("-", "%2D")}/events?before=end`],
      [events, `/app/v1/sessions/${record.id}/events/?before=end`],
      [events, `/app/v1/sessions/${record.id}/../${record.id}/events?before=end`],
      [events, `/app/v1/sessions/./${record.id}/events?before=end`],
      ["/app/v1/sessions/events?before=end", "/app/v1/sessions//events?before=end"],
      ["/app/v1/events?before=end", "/app/v1/sessions/../events?before=end"],
      ["/app/v1/sessions?limit=5", "/app/v1/sessions?limit=%35"],
      ["/app/v1/sessions?limit=%25ZZ", "/app/v1/sessions?limit=%ZZ"],
    ] as const) {
      const request = phone.prepare("GET", signed);
      const bytes = Buffer.from(request.bytes.toString("latin1").replace(signed, sent), "latin1");
      const answer = await phone.deliver({ ...request, bytes }, { unsigned: true });
      expect({ sent, status: answer.status, code: answer.json?.error?.code }).toEqual({ sent, status: 401, code: "unauthorized" });
    }
    // And without a proof the same routes say nothing about sessions either.
    const stranger = await phone.send("GET", events, { auth: false });
    expect([stranger.status, stranger.json]).toEqual([401, { error: { code: "unauthorized", message: expect.any(String) } }]);
  });

  test("pins, archives and names a session without moving its activity; the machine stream hears of it", async () => {
    const s = setup({ feedMs: 20 });
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    await s.manager.prompt(record.id, text(record.id, "the first prompt"));
    const before = s.store.listing(record.id)?.updatedAt;
    const machine = await phone.openEvents("/app/v1/stream");
    const patch = (body: unknown) => phone.send("PATCH", `/app/v1/sessions/${record.id}`, { body });
    const pinned = await patch({ pinned: true, title: "  A name\nby hand  " });
    expect(pinned.status).toBe(200);
    expect(SessionSummarySchema.parse(pinned.json)).toMatchObject({ pinned: true, title: "A name by hand", lastActiveAt: before });
    await waitFor(() => machine.events.some((event) => event.name === "session" && event.data.includes("A name by hand")), "the new title");
    expect((await patch({ archived: true })).json).toMatchObject({ archived: true });
    await waitFor(() => machine.events.some((event) => event.name === "session-gone"), "the session to leave the list");
    expect(JSON.parse(machine.events.find((event) => event.name === "session-gone")?.data ?? "")).toEqual({ id: record.id });
    expect(SessionPageSchema.parse((await phone.send("GET", "/app/v1/sessions")).json).sessions).toEqual([]);
    const archived = SessionPageSchema.parse((await phone.send("GET", "/app/v1/sessions?archived=true")).json);
    expect(archived.sessions.map(({ id }) => id)).toEqual([record.id]);
    const alone = await phone.send("GET", `/app/v1/sessions/${record.id}`);
    expect(alone.status).toBe(200);
    expect(SessionSummarySchema.parse(alone.json)).toEqual(archived.sessions[0] as (typeof archived.sessions)[0]);
    expect((await phone.send("GET", `/app/v1/sessions/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await patch({ title: null, archived: false })).json).toMatchObject({ title: "the first prompt", archived: false });
    for (const body of [{ title: "‮\u0007" }, { title: 3 }, { cwd: "/" }, "not json"]) {
      expect({ body, status: (await patch(body)).status }).toEqual({ body, status: 400 });
    }
    expect((await phone.send("PATCH", `/app/v1/sessions/${Bun.randomUUIDv7()}`, { body: { pinned: true } })).status).toBe(404);
    expect(s.store.listing(record.id)?.updatedAt).toBe(before);
    machine.close();
  });

  test("pages of a log from the end, with the words of a message joined", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    s.script.next = longReply(400, { every: 1000 });
    for (let turn = 0; turn < 3; turn += 1) {
      await s.manager.prompt(record.id, text(record.id, `turn ${turn}`));
    }
    const pages = [];
    let before = "end";
    for (;;) {
      const answer = await phone.send("GET", `/app/v1/sessions/${record.id}/events?before=${before}&limit=2`);
      expect(answer.status).toBe(200);
      const page = EventPageSchema.parse(answer.json);
      pages.unshift(page);
      const first = page.events[0];
      if (page.isFirst || !first) {
        break;
      }
      before = String(first.firstSeq ?? first.seq);
    }
    // The beginning of the log is a page of its own: what comes before the first prompt is no turn.
    expect(pages.map((page) => page.events.map((event) => event.kind))).toEqual([
      ["session_created"],
      ["prompt", "update", "turn_ended"],
      ["prompt", "update", "turn_ended"],
      ["prompt", "update", "turn_ended"],
    ]);
    expect(pages.map((page) => [page.isFirst, page.startsInTurn])).toEqual([
      [true, false],
      [false, false],
      [false, false],
      [false, false],
    ]);
    const joined = pages[3]?.events[1] as AppEvent;
    expect(joined.seq - (joined.firstSeq as number)).toBe(399);
    expect((joined.payload as { update: { content: { text: string } } }).update.content.text).toStartWith("w0 w1 w2 ");
    expect((await phone.send("GET", `/app/v1/sessions/${record.id}/events?before=end&after=3`)).status).toBe(400);
    expect((await phone.send("GET", `/app/v1/sessions/${record.id}/events?after=3&limit=3`)).status).toBe(400);
  });

  test("finds sessions by what was said and by their titles", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const said = await s.manager.create({ cwd: s.home });
    s.script.next = longReply(3, { word: (index) => ["The ", "zebra ", "crossing"][index] as string });
    await s.manager.prompt(said.id, text(said.id, "tell me about animals"));
    const named = await s.manager.create({ cwd: s.home });
    s.manager.setTitle(named.id, "Zebra stripes");
    const search = (body: unknown) => phone.send("POST", "/app/v1/search", { body });
    const answer = await search({ q: "zebra", limit: 10 });
    expect(answer.status).toBe(200);
    expect(answer.json.hits).toEqual([
      expect.objectContaining({ sessionId: named.id, kind: "title", title: "Zebra stripes", snippet: "«Zebra» stripes" }),
      expect.objectContaining({ sessionId: said.id, kind: "agent", title: "tell me about animals", snippet: "The «zebra» crossing" }),
    ]);
    expect((await search({ q: "zebra", limit: 1 })).json.hits).toEqual(answer.json.hits.slice(0, 1));
    expect((await search({ q: "" })).json).toEqual({ hits: [] });
  });
});

describe("the stream of a log", () => {
  test("a phone cut at random places, also inside frames, during a long reply, ends with exactly the log", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    s.script.next = longReply(6000, { every: 5, pauseMs: 3 });
    const turn = s.manager.prompt(record.id, text(record.id, "write at length"));
    const { got, cutsInFrames } = await collect(phone, record.id, {
      rounds: 50,
      seed: 20261217,
      done: (events) => events.at(-1)?.kind === "turn_ended",
    });
    await turn;
    expect(got).toEqual(storedLog(s, record.id));
    expect(got.length).toBeGreaterThan(6000);
    // Most cuts fell inside a frame, of which the phone then uses nothing.
    expect(cutsInFrames).toBeGreaterThan(25);
  }, 120_000);

  test("two phones at once, each cut at its own places, both end with exactly the log", async () => {
    const s = setup();
    const one = await pairedPhone(s, "One");
    const two = await pairedPhone(s, "Two");
    const record = await s.manager.create({ cwd: s.home });
    s.script.next = longReply(3000, { every: 5, pauseMs: 3 });
    const turn = s.manager.prompt(record.id, text(record.id, "write at length"));
    const done = (events: AppEvent[]) => events.at(-1)?.kind === "turn_ended";
    const [first, second] = await Promise.all([
      collect(one, record.id, { rounds: 20, seed: 1, done }),
      collect(two, record.id, { rounds: 20, seed: 2, maxCut: 20_000, done }),
    ]);
    await turn;
    expect(first.got).toEqual(storedLog(s, record.id));
    expect(second.got).toEqual(first.got);
  }, 60_000);

  test("the events that were there, then live, with nothing replaced in what was there", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const commands = (marker: string) => ({
      sessionId: record.id,
      update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: marker, description: "" }] },
    });
    const old = s.manager.appendEvent(record.id, "update", commands("old"));
    const newer = s.manager.appendEvent(record.id, "update", commands("newer"));
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => stream.events.some((event) => event.name === "live"), "the mark");
    // Without an id of its own: a reader keeps the one before, as the standard says.
    const live = stream.events.find((event) => event.name === "live");
    expect(live?.data).toBe(JSON.stringify({ seq: newer.seq }));
    expect(stream.text()).toContain(`\n\nevent: live\ndata: {"seq":${newer.seq}}\n\n`);
    const seqs = stream.events.filter((event) => event.name === "event").map((event) => Number(event.id));
    expect(seqs).not.toContain(old.seq);
    expect(seqs).toContain(newer.seq);
    // Live, a replaced list is sent all the same: nobody can know yet that it will be.
    const newest = s.manager.appendEvent(record.id, "update", commands("newest"));
    await waitFor(() => stream.events.some((event) => event.id === String(newest.seq)), "the live event");
    // A phone that has everything gets the mark at once, with its own number.
    const caughtUp = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=${newest.seq}`);
    await waitFor(() => caughtUp.events.length > 0, "the mark");
    expect(caughtUp.events).toEqual([{ name: "live", data: JSON.stringify({ seq: newest.seq }) }]);
    stream.close();
    caughtUp.close();
  });

  test("a phone whose number is past the log gets the mark with its own number, then only what comes after it", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    // A number of another database, or of one that was put back.
    const ahead = s.store.newestSeq(record.id) + 2;
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=${ahead}`);
    await waitFor(() => stream.events.length > 0, "the mark");
    expect(stream.events).toEqual([{ name: "live", data: JSON.stringify({ seq: ahead }) }]);
    for (let index = 0; index < 4; index += 1) {
      s.manager.appendEvent(record.id, "update", { sessionId: record.id, update: { sessionUpdate: "plan", entries: [] } });
    }
    await waitFor(() => stream.events.length >= 3, "the events after the number");
    await Bun.sleep(50);
    expect(stream.events.slice(1).map((event) => Number(event.id))).toEqual([ahead + 1, ahead + 2]);
    stream.close();
  });

  test("a half of an emoji in the log goes out as a whole character", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    s.manager.appendEvent(record.id, "update", {
      sessionId: record.id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cut \ud83d here" } },
    });
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => stream.events.some((event) => event.name === "live"), "the mark");
    expect(stream.text()).not.toMatch(/\\ud[89a-f]/i);
    expect(stream.text()).toContain("cut � here");
    const page = await phone.send("GET", `/app/v1/sessions/${record.id}/events?before=end`);
    expect(page.text).toContain("cut � here");
    stream.close();
  });

  test("a phone that stops reading is cut off, and comes back by number", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => stream.events.some((event) => event.name === "live"), "the mark");
    stream.pause();
    s.script.next = longReply(800, { every: 50, pauseMs: 1, word: (index) => `${index} ${"x".repeat(8 * 1024)}\n` });
    await s.manager.prompt(record.id, text(record.id, "a lot of text"));
    await waitFor(() => s.door.logStreams.count(phone.deviceId) === 0, "the stream to be cut off", 20_000);
    // A socket that does not read does not hear of the end either; once it reads, it finds the connection gone.
    stream.resume();
    await stream.ended;
    const had: AppEvent[] = [];
    const last = take(stream, 0, had, 0);
    expect(last).toBeLessThan(s.store.newestSeq(record.id));
    const { got: rest } = await collectFrom(phone, record.id, last, (events) => events.at(-1)?.kind === "turn_ended");
    expect([...had, ...rest]).toEqual(storedLog(s, record.id));
  }, 60_000);

  test("a phone that reads a backlog of large events is not cut off while live events wait behind it", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    for (let index = 0; index < 300; index += 1) {
      s.manager.appendEvent(record.id, "update", {
        sessionId: record.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${index} ${"y".repeat(16 * 1024)}` } },
      });
    }
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    // Live events while the 5 MB of the backlog are on their way.
    for (let index = 0; index < 50; index += 1) {
      s.manager.appendEvent(record.id, "update", {
        sessionId: record.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `live ${index}` } },
      });
      await Bun.sleep(1);
    }
    const got: AppEvent[] = [];
    await waitFor(() => {
      got.length = 0;
      take(stream, 0, got, 0);
      return got.length === storedLog(s, record.id).length;
    }, "the backlog and the live events");
    expect(got).toEqual(storedLog(s, record.id));
    expect(s.door.logStreams.count(phone.deviceId)).toBe(1);
    stream.close();
  });

  test("live events never overtake the backlog on the wire, for a phone that reads slowly", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    for (let index = 0; index < 300; index += 1) {
      s.manager.appendEvent(record.id, "update", {
        sessionId: record.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${index} ${"y".repeat(16 * 1024)}` } },
      });
    }
    // It reads nothing while 50 events come live behind 5 MB of backlog.
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    stream.pause();
    for (let index = 0; index < 50; index += 1) {
      s.manager.appendEvent(record.id, "update", {
        sessionId: record.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `live ${index}` } },
      });
      await Bun.sleep(1);
    }
    stream.resume();
    await waitFor(() => stream.text().includes("live 49"), "the backlog and the live events", 30_000);
    const ids = stream.events.filter((event) => event.name === "event").map((event) => Number(event.id));
    expect(ids).toEqual(storedLog(s, record.id).map((event) => event.seq));
    stream.close();
  });

  test("a closed session's stream ends with its closed event, and stays until the phone leaves", async () => {
    const s = setup({ keepaliveMs: 50 });
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => stream.events.some((event) => event.name === "live"), "the mark");
    await s.manager.close(record.id);
    await waitFor(() => stream.events.some((event) => event.data.includes('"kind":"closed"')), "the closed event");
    const at = stream.text().length;
    await waitFor(() => stream.text().slice(at).includes(": keepalive"), "a sign of life after it");
    expect(s.door.logStreams.count(phone.deviceId)).toBe(1);
    // A new stream of it reads it whole, and stays too.
    const again = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => again.events.some((event) => event.name === "live"), "the mark");
    expect(again.events.filter((event) => event.name === "event").map((event) => JSON.parse(event.data).kind)).toEqual([
      "session_created",
      "closed",
    ]);
    expect(s.door.logStreams.count(phone.deviceId)).toBe(2);
    expect(watchers(s, record.id)).toBe(2);
    stream.close();
    again.close();
    await waitFor(() => s.door.logStreams.count(phone.deviceId) === 0, "both streams to be forgotten");
    // And the session forgets their watches: a phone that comes back again and again leaves nothing behind.
    expect(watchers(s, record.id)).toBe(0);
  });

  test("a backend that dies leaves the stream open, and the next turn's backend is on it", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    s.script.next = async () => {
      throw new Error("the vendor process exited");
    };
    await s.manager.prompt(record.id, text(record.id, "one")).catch(() => {});
    s.script.next = longReply(10);
    await s.manager.prompt(record.id, text(record.id, "two"));
    const got: AppEvent[] = [];
    await waitFor(() => {
      got.length = 0;
      take(stream, 0, got, 0);
      return got.at(-1)?.kind === "turn_ended";
    }, "the second turn");
    expect(got).toEqual(storedLog(s, record.id));
    expect(got.map((event) => event.kind)).toContain("error");
    stream.close();
  });

  test("a device holds at most four log streams: with a fifth its oldest ends, and a revocation ends them all", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const streams = [];
    for (let index = 0; index < 4; index += 1) {
      streams.push(await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`));
    }
    streams.push(await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`));
    await streams[0]?.ended;
    expect([streams[4]?.status, s.door.logStreams.count(phone.deviceId)]).toEqual([200, 4]);
    // The machine stream is counted apart.
    const machine = await phone.openEvents("/app/v1/stream");
    expect(machine.status).toBe(200);
    s.door.revoke(phone.deviceId as string, "computer");
    await Promise.all([...streams, machine].map((stream) => stream.ended));
    expect(s.door.logStreams.count(phone.deviceId)).toBe(0);
  });
});

/** Reads a stream from a number until `done`, without cuts. */
async function collectFrom(phone: TestPhone, id: string, after: number, done: (got: AppEvent[]) => boolean) {
  const stream = await phone.openEvents(`/app/v1/sessions/${id}/events?after=${after}`);
  const got: AppEvent[] = [];
  await waitFor(() => {
    got.length = 0;
    take(stream, 0, got, after);
    return done(got);
  }, "the rest of the log", 30_000);
  stream.close();
  return { got };
}

describe("nothing over 32 MiB", () => {
  test("a log with an event of 33 MiB is read whole in pages and as a stream, but for that payload", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const add = (content: string) =>
      s.manager.appendEvent(record.id, "update", { sessionId: record.id, update: { sessionUpdate: "plan", entries: [{ content }] } }).seq;
    const MiB = 1024 * 1024;
    const tooLarge = new Set<number>();
    add("before");
    // Each letter is two bytes: fewer than 32 Mi characters, and still too much, because the phone counts what is sent.
    tooLarge.add(add("é".repeat(16.5 * MiB)));
    // This one fits, in an answer and in an event of its own.
    add("y".repeat(31 * MiB));
    const newest = add("after");
    const asSent = () => storedLog(s, record.id).map(({ payload, ...event }) => (tooLarge.has(event.seq) ? event : { ...event, payload }));

    const pages: AppEvent[][] = [];
    for (let before = "end"; ; ) {
      const answer = await phone.send("GET", `/app/v1/sessions/${record.id}/events?before=${before}`);
      expect(answer.status).toBe(200);
      expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
      const page = EventPageSchema.parse(answer.json);
      pages.unshift(page.events);
      if (page.isFirst) {
        break;
      }
      before = String(page.events[0]?.seq);
    }
    expect(pages.flat()).toEqual(asSent());

    const stream = await phone.openEvents(`/app/v1/sessions/${record.id}/events?after=0`);
    await waitFor(() => stream.events.some((event) => event.name === "live"), "the mark", 30_000);
    expect(stream.events.at(-1)?.data).toBe(JSON.stringify({ seq: newest }));
    // Live it is the same.
    tooLarge.add(add("\u0001".repeat(6 * MiB)));
    const last = String(add("the end"));
    await waitFor(() => stream.events.some((event) => event.id === last), "the live events", 30_000);
    const got: AppEvent[] = [];
    take(stream, 0, got, 0);
    expect(got).toEqual(asSent());
    stream.close();
  });

  test("a full queue of control characters is answered whole", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    s.script.next = () => new Promise(() => {});
    const words = "\u0001".repeat(PROMPT_TEXT_MAX_BYTES);
    void s.manager.prompt(record.id, text(record.id, "go")).catch(() => {}); // No phone may write in this folder.
    for (let index = 1; index <= QUEUE_MAX; index += 1) {
      s.manager.submit(record.id, { promptId: `p${index}`, text: words, deviceId: phone.deviceId });
    }
    const answer = await phone.send("GET", `/app/v1/sessions/${record.id}/queue`);
    expect(answer.status).toBe(200);
    expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
    const { prompts } = QueueSchema.parse(answer.json);
    expect(prompts.map(({ id }) => id)).toEqual(Array.from({ length: QUEUE_MAX }, (_, index) => `p${index + 1}`));
    expect(prompts.every((prompt) => prompt.text === words)).toBe(true);
  });
});

describe("the machine stream", () => {
  test("hello, every session that is not archived, then changes at most twice a second, the last always", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const quiet = await s.manager.create({ cwd: s.home });
    const busy = await s.manager.create({ cwd: s.home });
    const hidden = await s.manager.create({ cwd: s.home });
    s.manager.setMarks(hidden.id, { archived: true });
    const machine = await phone.openEvents("/app/v1/stream");
    await waitFor(() => machine.events.length >= 3, "the sessions");
    expect(machine.events[0]?.name).toBe("hello");
    expect(machine.events.slice(1, 3).map((event) => [event.name, JSON.parse(event.data).id])).toEqual([
      ["session", busy.id],
      ["session", quiet.id],
    ]);
    const started = Date.now();
    s.script.next = longReply(300, { every: 10, pauseMs: 20, word: (index) => `line ${index}\n` });
    await s.manager.prompt(busy.id, text(busy.id, "go"));
    const took = Date.now() - started;
    await waitFor(
      () => machine.events.some((event) => event.name === "session" && JSON.parse(event.data).lastLine === "line 299"),
      "the last line",
    );
    const news = machine.events.slice(3).filter((event) => event.name === "session").map((event) => JSON.parse(event.data));
    expect(news.every((summary) => summary.id === busy.id)).toBe(true);
    expect(news.length).toBeLessThanOrEqual(Math.ceil(took / 500) + 3);
    expect(news.length).toBeGreaterThan(2);
    expect(news.at(-1)).toMatchObject({ state: "idle", lastLine: "line 299", lastSeq: s.store.newestSeq(busy.id) });
    machine.close();
  }, 30_000);

  test("events that change nothing a list shows but the newest number are no news", async () => {
    const s = setup({ feedMs: 20 });
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const machine = await phone.openEvents("/app/v1/stream");
    await waitFor(() => lastOf(machine, record.id) !== undefined, "the sessions");
    const plan = () =>
      s.manager.appendEvent(record.id, "update", { sessionId: record.id, update: { sessionUpdate: "plan", entries: [] } });
    // The first change of a session since the feed began is told whatever it is: the feed does not know yet
    // what was sent of it.
    const first = plan();
    await waitFor(() => (lastOf(machine, record.id) as { lastSeq?: number }).lastSeq === first.seq, "the first change");
    const before = machine.events.length;
    for (let index = 0; index < 5; index += 1) {
      plan();
      await Bun.sleep(30);
    }
    await Bun.sleep(100);
    expect(machine.events.slice(before).filter((event) => event.name === "session")).toEqual([]);
    // What a list shows is news at once.
    s.manager.setMarks(record.id, { pinned: true });
    await waitFor(() => (lastOf(machine, record.id) as { pinned?: boolean }).pinned === true, "the pin");
    expect(lastOf(machine, record.id)).toMatchObject({ lastSeq: s.store.newestSeq(record.id) });
    machine.close();
  });

  test("a session says who stands in for the AI that it began with, and until when that one is at its limit, and the way back is news", async () => {
    const s = setup({ feedMs: 20 });
    const phone = await pairedPhone(s);
    const [claude, codex] = [{ backend: "claude-acp", model: "opus" }, { backend: "codex-acp" }];
    const { id } = await s.manager.create({ cwd: s.home, ...claude });
    const now = async () => SessionPageSchema.parse((await phone.send("GET", "/app/v1/sessions")).json).sessions.find((each) => each.id === id);
    expect(await now()).not.toHaveProperty("standsIn");
    const machine = await phone.openEvents("/app/v1/stream");
    await waitFor(() => lastOf(machine, id) !== undefined, "the sessions");
    const until = "2026-12-31T20:00:00.000Z";
    for (const more of [{}, { limitedUntil: until }]) {
      const handover = { why: "limit", from: { ...claude, name: "Claude" }, to: { ...codex, name: "Codex" } };
      s.manager.appendEvent(id, "error", { message: "Codex goes on here.", notice: true, handover });
      s.store.next.passOn(id, { was: claude, to: codex, ...more });
      const standsIn = { for: "Claude", name: "Codex", ...("limitedUntil" in more ? { until } : {}) };
      expect(await now()).toMatchObject({ backend: "codex-acp", model: null });
      expect((await now())?.standsIn).toEqual(standsIn);
      // Else both can be over before the stream tells of the first, and then it has nothing to tell: the session is as it was sent before.
      await waitFor(() => (lastOf(machine, id) as { standsIn?: unknown }).standsIn !== undefined, "who stands in");
      expect(SessionSummarySchema.parse(lastOf(machine, id)).standsIn).toEqual(standsIn);
      expect(await s.manager.goBack(id)).toBe(true);
      await waitFor(() => (lastOf(machine, id) as { lastSeq?: number }).lastSeq === s.store.newestSeq(id), "the way back");
      const last = SessionSummarySchema.parse(lastOf(machine, id));
      expect([last.backend, last.model, last.standsIn]).toEqual(["claude-acp", "opus", undefined]);
      expect(await now()).not.toHaveProperty("standsIn");
    }
    machine.close();
  });

  test("a stream that opens while a change waits hears the last state, also when it goes back to what was sent", async () => {
    // A second stream at once: two phones, or one that comes back while its old stream is still open.
    const s = setup({ feedMs: 1000 });
    const phone = await pairedPhone(s);
    const record = await s.manager.create({ cwd: s.home });
    const patch = (body: unknown) => phone.send("PATCH", `/app/v1/sessions/${record.id}`, { body });
    const pinnedOn = (stream: PhoneEventStream) => (lastOf(stream, record.id) as { pinned?: boolean } | undefined)?.pinned;
    const a = await phone.openEvents("/app/v1/stream");
    await waitFor(() => lastOf(a, record.id) !== undefined, "the first stream's sessions");
    await patch({ pinned: true });
    await waitFor(() => pinnedOn(a) === true, "the pin on the first stream");
    // Within the second that follows: unpinned, the second stream opens and sees that, pinned again.
    await patch({ pinned: false });
    const b = await phone.openEvents("/app/v1/stream");
    await waitFor(() => lastOf(b, record.id) !== undefined, "the second stream's sessions");
    expect(pinnedOn(b)).toBe(false);
    await patch({ pinned: true });
    await waitFor(() => pinnedOn(b) === true, "the pin on the second stream", 5000);
    expect(pinnedOn(a)).toBe(true);

    // The same with an archive: archived, back, the third stream opens, archived again.
    await patch({ archived: true });
    await waitFor(() => lastOf(a, record.id) === "gone", "the first stream to hear it is gone");
    await patch({ archived: false });
    b.close();
    await waitFor(() => s.door.streams.count(phone.deviceId) === 1, "the second stream to be forgotten");
    const c = await phone.openEvents("/app/v1/stream");
    await waitFor(() => lastOf(c, record.id) !== undefined, "the third stream's sessions");
    await patch({ archived: true });
    await waitFor(() => lastOf(c, record.id) === "gone", "the third stream to hear it is gone", 5000);
    expect(lastOf(a, record.id)).toBe("gone");
    a.close();
    c.close();
  }, 30_000);
});

/** The last news of session `id` on a machine stream, from its first sessions on: a summary, or "gone". */
function lastOf(stream: PhoneEventStream, id: string): Record<string, unknown> | "gone" | undefined {
  let last: Record<string, unknown> | "gone" | undefined;
  for (const event of stream.events) {
    if (event.name === "session" && JSON.parse(event.data).id === id) {
      last = JSON.parse(event.data);
    } else if (event.name === "session-gone" && JSON.parse(event.data).id === id) {
      last = "gone";
    }
  }
  return last;
}
