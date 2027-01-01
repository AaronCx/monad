import { describe, expect, test } from "bun:test";
import {
  AppEventSchema,
  AppSearchHitSchema,
  AppSearchRequestSchema,
  AppUpdateSessionRequestSchema,
  EventPageSchema,
  EventsQuerySchema,
  LiveMarkSchema,
  SearchResponseSchema,
  SessionGoneSchema,
  SessionPageSchema,
  SessionsQuerySchema,
  SessionSummarySchema,
  StreamHelloSchema,
  USAGE_DAYS_MAX,
  UsageQuerySchema,
  UsageSchema,
} from "../src/index.ts";

/**
 * The bodies of milestone 3a's routes, and of milestone 5's for the tokens, against the phone's own types: ios/MonadKit/Sources/MonadKit/API/Shapes.swift
 * and Model/LogEvent.swift (branch app/kit). Swift's JSONDecoder needs every field that is not optional there,
 * not null, and ignores what it does not know; a name that differs is a field the phone never sees.
 */

/**
 * Each field of a Swift type: true when it is not optional there, so it must be there and not null; "null" when
 * it is not optional and its type reads a null (JSONValue), so it must be there.
 */
type SwiftFields = Record<string, boolean | "null">;

const SWIFT: Record<string, SwiftFields> = {
  SessionSummary: {
    id: true,
    title: false,
    project: false,
    backend: true,
    model: false,
    effort: false,
    mode: true,
    permissions: false,
    state: true,
    openQuestions: true,
    lastLine: false,
    context: false,
    createdAt: true,
    lastActiveAt: true,
    pinned: true,
    archived: true,
    writable: true,
    signsMessages: false,
    lastSeq: true,
  },
  ProjectName: { id: true, name: true },
  ContextUse: { used: true, size: true },
  SessionPage: { sessions: true, next: false },
  EventPage: { events: true, isFirst: true, startsInTurn: false },
  LogEvent: { seq: true, firstSeq: false, ts: true, kind: true, payload: "null" },
  SearchHit: { sessionId: true, title: false, kind: true, firstSeq: true, lastSeq: true, ts: true, snippet: true },
  Usage: { timeZone: true, entries: true, projects: true, sessions: true },
  "Usage.Entry": { day: true, backend: true, model: false, projectId: false, sessionId: true, tokens: true },
  TokenCount: { input: true, output: true, cached: true, turns: true, unknownTurns: true, estimatedCost: false },
  /** MachineEvent's: hello, session-gone. */
  Hello: { machineId: true },
  Gone: { id: true },
};

/** The fields monad sends that the phone does not read, by type. Each is named here so that none is a typo. */
const EXTRA: Record<string, string[]> = {
  LogEvent: ["sessionId"],
  Hello: ["deviceId"],
  // Until its build that shows them (modes-v1, next-v1).
  SessionSummary: ["permissionsBy", "permissionsUntil", "folder", "picked", "standsIn"],
  // Until its build that shows them (usage-v1).
  TokenCount: ["partialTurns"],
};

/** Whether a JSON value decodes as the Swift type: every field it needs, no name it does not know. */
function expectSwiftReads(type: string, value: unknown): void {
  const fields = SWIFT[type] as SwiftFields;
  const object = value as Record<string, unknown>;
  for (const [name, needed] of Object.entries(fields)) {
    if (needed !== false) {
      const present = object[name] !== undefined && (needed === "null" || object[name] !== null);
      expect({ type, name, present }).toEqual({ type, name, present: true });
    }
  }
  for (const name of Object.keys(object)) {
    expect({ type, name, known: name in fields || (EXTRA[type] ?? []).includes(name) }).toEqual({ type, name, known: true });
  }
}

const SESSION = "01a2828f-ee81-7000-82f0-a9a7b63225da";

const summary = {
  id: SESSION,
  title: "Why does the build fail?",
  project: null,
  backend: "native:openai-compatible/qwen",
  model: "qwen",
  effort: null,
  mode: "interactive",
  permissions: "ask",
  state: "error",
  openQuestions: 0,
  lastLine: "Trying again",
  context: { used: 30_000, size: 200_000 },
  createdAt: "2026-12-17T10:00:00.000Z",
  lastActiveAt: "2026-12-17T10:05:00.000Z",
  pinned: false,
  archived: false,
  writable: false,
  signsMessages: false,
  lastSeq: 18,
};

const joined = {
  seq: 6,
  firstSeq: 5,
  sessionId: SESSION,
  ts: "2026-12-17T10:01:00.000Z",
  kind: "update",
  payload: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look at the log." } } },
};

describe("the shapes of milestone 3a, as the phone reads them", () => {
  test("a session, and a page of them", () => {
    expectSwiftReads("SessionSummary", SessionSummarySchema.parse(summary));
    expectSwiftReads("ContextUse", summary.context);
    const project = { ...summary, project: { id: "p1", name: "monad" } };
    expectSwiftReads("ProjectName", SessionSummarySchema.parse(project).project);
    const page = SessionPageSchema.parse({ sessions: [summary], next: "MjAyNi0xMi0xNw" });
    expectSwiftReads("SessionPage", page);
    expectSwiftReads("SessionPage", SessionPageSchema.parse({ sessions: [], next: null }));
    // details-v1: where the folder is in an area, and that nobody registered it. Never a path, and `picked` is there or not.
    const folder = { areaId: "a1b2c3d4-0000-4000-8000-000000000001", path: ["github", "monad"] };
    for (const more of [{ folder }, { folder, picked: true }, { picked: true }]) {
      const placed = { ...project, ...more };
      expect(SessionSummarySchema.parse(placed)).toEqual(placed as never);
      expectSwiftReads("SessionSummary", placed);
    }
    for (const wrong of [{ folder: "/home/someone/github" }, { folder: { ...folder, cwd: "/" } }, { folder: null }, { picked: false }]) {
      expect({ wrong, ok: SessionSummarySchema.safeParse({ ...project, ...wrong }).success }).toEqual({ wrong, ok: false });
    }
    // next-v1: who has it in place of the AI that it began with. An app from before reads past it.
    for (const standsIn of [{ for: "Claude", name: "Codex" }, { for: "Claude", name: "Codex", until: "2026-12-17T14:00:00.000Z" }]) {
      expect(SessionSummarySchema.parse({ ...summary, standsIn })).toEqual({ ...summary, standsIn } as never);
      expectSwiftReads("SessionSummary", { ...summary, standsIn });
    }
    for (const standsIn of [null, { name: "Codex" }, { for: "Claude", name: "Codex", backend: "codex-acp" }]) {
      expect({ standsIn, ok: SessionSummarySchema.safeParse({ ...summary, standsIn }).success }).toEqual({ standsIn, ok: false });
    }
    // A field too many is caught here, before a phone ignores it.
    expect(SessionSummarySchema.safeParse({ ...summary, cwd: "/home/someone" }).success).toBe(false);
  });

  test("a page of a log, and the events of a stream", () => {
    const closed = { seq: 19, sessionId: SESSION, ts: "2026-12-17T10:06:00.000Z", kind: "closed", payload: null };
    const page = EventPageSchema.parse({ events: [joined, closed], isFirst: false, startsInTurn: true });
    expectSwiftReads("EventPage", page);
    for (const event of page.events) {
      expectSwiftReads("LogEvent", event);
    }
    // A null payload is there, as JSON null: the phone reads it as such.
    expect(JSON.parse(JSON.stringify(closed))).toHaveProperty("payload", null);
    // One that cannot be read keeps its number, which is all the phone needs of it.
    const unreadable = AppEventSchema.parse({ seq: 7, sessionId: SESSION, ts: "", kind: "update" });
    expect(Object.keys(unreadable)).not.toContain("payload");
    expect(LiveMarkSchema.parse({ seq: 19 })).toEqual({ seq: 19 });
  });

  test("the machine stream and the search", () => {
    expectSwiftReads("Hello", StreamHelloSchema.parse({ machineId: "a8b0c2a4-3f1e-4b7a-9a51-2c4d1d5e6f70", deviceId: "01a2828f-ee81-7000-82f0-a9a7b63225db" }));
    expectSwiftReads("Gone", SessionGoneSchema.parse({ id: SESSION }));
    const hits = SearchResponseSchema.parse({
      hits: [
        { sessionId: SESSION, title: null, kind: "agent", firstSeq: 5, lastSeq: 6, ts: joined.ts, snippet: "the «log»" },
        { sessionId: SESSION, title: "Why does the build fail?", kind: "title", firstSeq: 18, lastSeq: 18, ts: joined.ts, snippet: "«build»" },
      ],
    });
    for (const hit of hits.hits) {
      expectSwiftReads("SearchHit", AppSearchHitSchema.parse(hit));
    }
  });
});

describe("the queries, and two bodies", () => {
  test("of the list", () => {
    expect(SessionsQuerySchema.parse({})).toEqual({});
    expect(SessionsQuerySchema.parse({ cursor: "abc", limit: "100", archived: "true" })).toEqual({
      cursor: "abc",
      limit: 100,
      archived: true,
    });
    for (const refused of [{ limit: "101" }, { limit: "0" }, { limit: "01" }, { archived: "yes" }, { other: "1" }, { cursor: "" }]) {
      expect({ refused, ok: SessionsQuerySchema.safeParse(refused).success }).toEqual({ refused, ok: false });
    }
  });

  test("of a log: exactly one of after and before, numbers as digits only", () => {
    expect(EventsQuerySchema.parse({ after: "0" })).toEqual({ after: 0 });
    expect(EventsQuerySchema.parse({ before: "end", limit: "300" })).toEqual({ before: "end", limit: 300 });
    expect(EventsQuerySchema.parse({ before: "9007199254740991" })).toEqual({ before: Number.MAX_SAFE_INTEGER });
    for (const refused of [
      {},
      { after: "1", before: "2" },
      { after: "1", limit: "10" },
      { after: "-1" },
      { after: "+1" },
      { after: "1e3" },
      { after: "01" },
      { after: " 1" },
      { before: "9007199254740992" },
      { before: "END" },
      { before: "end", limit: "1001" },
      { after: "1", tail: "1" },
    ]) {
      expect({ refused, ok: EventsQuerySchema.safeParse(refused).success }).toEqual({ refused, ok: false });
    }
  });

  test("the search, and the marks", () => {
    expect(AppSearchRequestSchema.parse({ q: "build fail", limit: 30 })).toEqual({ q: "build fail", limit: 30 });
    expect(AppSearchRequestSchema.parse({ q: "x".repeat(4096) }).limit).toBeUndefined();
    for (const refused of [{ limit: 3 }, { q: "x".repeat(4097) }, { q: "x", limit: "30" }, { q: "x", limit: 101 }, { q: "x", limit: 0 }, { q: "x", cwd: "/" }]) {
      expect({ refused, ok: AppSearchRequestSchema.safeParse(refused).success }).toEqual({ refused, ok: false });
    }
    expect(AppUpdateSessionRequestSchema.parse({ title: null, pinned: true })).toEqual({ title: null, pinned: true });
    expect(AppUpdateSessionRequestSchema.parse({})).toEqual({});
    for (const refused of [{ title: "" }, { title: "   " }, { pinned: "yes" }, { archived: 1 }, { cwd: "/" }, { title: "x".repeat(201) }]) {
      expect({ refused, ok: AppUpdateSessionRequestSchema.safeParse(refused).success }).toEqual({ refused, ok: false });
    }
  });
});

describe("the tokens of the sessions, as the phone reads them", () => {
  const tokens = { input: 1200, cached: 1000, output: 30, turns: 2, unknownTurns: 0 };
  const entry = { day: "2026-12-26", backend: "claude-acp", model: "claude-opus-5-6", projectId: "p1", sessionId: SESSION, tokens };
  const usage = { timeZone: "Europe/Berlin", entries: [entry], projects: { p1: "monad" }, sessions: { [SESSION]: "Why does the build fail?" } };
  const reads = (value: unknown) => UsageSchema.safeParse(value).success;

  test("an answer with all there can be, and one with the least", () => {
    const { model: _model, projectId: _projectId, ...plain } = entry;
    for (const each of [entry, { ...entry, tokens: { ...tokens, partialTurns: 1 } }, plain]) {
      const answer = { ...usage, entries: [each] };
      expect(UsageSchema.parse(answer)).toEqual(answer);
      expectSwiftReads("Usage", answer);
      expectSwiftReads("Usage.Entry", each);
      expectSwiftReads("TokenCount", each.tokens);
    }
    expect(reads({ timeZone: "UTC", entries: [], projects: {}, sessions: {} })).toBe(true);
  });

  test("nothing in it is less than none, half a token, or a field too many", () => {
    const wrongTokens = [{ input: -1 }, { cached: 0.5 }, { output: null }, { turns: undefined }, { partialTurns: 0 }, { cacheWrite: 1 }];
    const wrong = [...wrongTokens.map((more) => ({ tokens: { ...tokens, ...more } })), { day: "2026-02-30" }, { day: "today" }, { cwd: "/home/someone" }, { model: null }];
    expect(wrong.filter((more) => reads({ ...usage, entries: [{ ...entry, ...more }] }))).toEqual([]);
  });

  test("a question is for whole days that exist, in their order, and not too many", () => {
    const asks = (from: string, to: string) => UsageQuerySchema.safeParse({ from, to }).success;
    expect(USAGE_DAYS_MAX).toBe(31);
    expect([asks("2026-12-26", "2026-12-26"), asks("2026-12-01", "2026-12-31"), asks("2026-03-15", "2026-04-14")]).toEqual([true, true, true]);
    expect([asks("2026-12-01", "2027-01-01"), asks("2026-12-26", "2026-12-25"), asks("2026-02-30", "2026-03-01"), asks("2026-12-26T00:00:00Z", "2026-12-26")]).toEqual([false, false, false, false]);
    for (const query of [{}, { from: "2026-12-26" }, { from: "2026-12-26", to: "2026-12-26", days: "7" }]) {
      expect({ query, ok: UsageQuerySchema.safeParse(query).success }).toEqual({ query, ok: false });
    }
  });
});
