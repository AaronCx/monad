import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import {
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { LimitReachedError, monadStateDir, type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { COMMANDS_META_KEY, type EventRecord, NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY, UNREAD_META_KEY } from "@aaroncx/protocol";
import {
  AcpClientBackend,
  BACKEND_CMD_ENV,
  CLAUDE_AGENT_ACP_VERSION,
  CLAUDE_HARNESS,
  claudeAgentSearchRoots,
  createClaudeBackend,
  DEFAULT_NODE_DIR,
  defaultChildEnv,
  defaultNodeDir,
  nodeSearchPath,
  resolveBackendCommand,
  resolveClaudeAgentBin,
  setUpCommand,
  VENDOR_ASKS,
  WINDOWS_CHILD_ENV_NAMES,
} from "../src/index.ts";
import { requireNode } from "../src/codex/harness.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

/** The fake agent runs under the same bun binary driving the tests. */
function fakeCommand(...flags: string[]): string[] {
  return [process.execPath, FIXTURE, ...flags];
}

interface Collector {
  client: SessionClient;
  events: EventRecord[];
  permissionRequests: RequestPermissionRequest[];
}

function collector(answer?: RequestPermissionResponse): Collector {
  const events: EventRecord[] = [];
  const permissionRequests: RequestPermissionRequest[] = [];
  const client: SessionClient = {
    onEvent(event) {
      events.push(event);
    },
    requestPermission(params) {
      permissionRequests.push(params);
      return answer
        ? Promise.resolve(answer)
        : Promise.reject(new Error("collector has no permission answer"));
    },
  };
  return { client, events, permissionRequests };
}

const openManagers: SessionManager[] = [];
const openStores: SessionStore[] = [];

function makeManager(store: SessionStore, ...fixtureFlags: string[]): SessionManager {
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({ command: fakeCommand(...fixtureFlags) }),
  });
  openManagers.push(manager);
  return manager;
}

function makeStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  openStores.push(store);
  return store;
}

afterEach(async () => {
  for (const manager of openManagers.splice(0)) {
    await manager.shutdown();
  }
  for (const store of openStores.splice(0)) {
    store.close();
  }
});

function textPrompt(sessionId: string, text: string) {
  return { sessionId, prompt: [{ type: "text" as const, text }] };
}

function updatePayloads(events: EventRecord[]): SessionNotification[] {
  return events.filter((e) => e.kind === "update").map((e) => e.payload as SessionNotification);
}

describe("AcpClientBackend against the fake agent", () => {
  test("runs a full turn and logs verbatim updates with monad's session id", async () => {
    const store = makeStore();
    const manager = makeManager(store);
    const record = await manager.create({ cwd: process.cwd() });

    const stored = manager.get(record.id);
    expect(stored?.agentSessionId?.startsWith("fake-vendor-")).toBe(true);
    expect(stored?.agentSessionId).not.toBe(record.id);

    const a = collector();
    manager.attach(record.id, a.client);
    const response = await manager.prompt(
      record.id,
      textPrompt(record.id, "hello there"),
      a.client,
    );
    expect(response.stopReason).toBe("end_turn");

    const events = store.replay(record.id);
    expect(events.map((e) => e.kind)).toEqual([
      "session_created",
      "update",
      "prompt",
      "update",
      "update",
      "update",
      "turn_ended",
    ]);

    const updates = updatePayloads(events);
    for (const update of updates) {
      // The adapter rewrites the vendor's session id to monad's everywhere.
      expect(update.sessionId).toBe(record.id);
    }
    expect(updates[0]?.update).toMatchObject({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "compact", description: "Compact the conversation" }],
    });
    expect(updates[1]?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "echo: hello there" },
    });
    expect(updates[2]?.update).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      status: "pending",
    });
    expect(updates[3]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
    });
    expect(events.at(-1)?.payload).toEqual({ stopReason: "end_turn", turn: { backend: "claude-acp" } }); // It does not say what it used.
  });

  test("fans out identical ordered events to two subscribers", async () => {
    const store = makeStore();
    const manager = makeManager(store);
    const record = await manager.create({ cwd: process.cwd() });

    const a = collector();
    const b = collector();
    manager.attach(record.id, a.client);
    manager.attach(record.id, b.client);

    await manager.prompt(record.id, textPrompt(record.id, "fan out"), a.client);

    expect(a.events.length).toBeGreaterThanOrEqual(5);
    expect(a.events).toEqual(b.events);
    expect(a.events.map((e) => e.kind)).toEqual([
      "prompt",
      "update",
      "update",
      "update",
      "turn_ended",
    ]);
    const seqs = a.events.map((e) => e.seq);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
  });

  test("delegates permission requests to the active client and logs the exchange", async () => {
    const store = makeStore();
    const manager = makeManager(store);
    const record = await manager.create({ cwd: process.cwd() });

    const a = collector({ outcome: { outcome: "selected", optionId: "allow" } });
    manager.attach(record.id, a.client);
    const response = await manager.prompt(
      record.id,
      textPrompt(record.id, "perm please"),
      a.client,
    );
    expect(response.stopReason).toBe("end_turn");

    // The client saw the request once, with monad's session id, verbatim options.
    expect(a.permissionRequests).toHaveLength(1);
    const request = a.permissionRequests[0];
    expect(request?.sessionId).toBe(record.id);
    expect(request?.toolCall.toolCallId).toBe("call_2");
    expect(request?.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    const events = store.replay(record.id);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual([
      "session_created",
      "update",
      "prompt",
      "update",
      "update",
      "update",
      "permission_requested",
      "permission_resolved",
      "update",
      "turn_ended",
    ]);
    const requested = events.find((e) => e.kind === "permission_requested");
    expect((requested?.payload as RequestPermissionRequest).sessionId).toBe(record.id);
    const resolved = events.find((e) => e.kind === "permission_resolved");
    expect(resolved?.payload).toMatchObject({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    const outcomeChunk = updatePayloads(events).at(-1);
    expect(outcomeChunk?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "permission outcome: allow" },
    });
  });

  /** The one question of a turn in which the agent asks it, as a client gets it. */
  async function askedAs(question: object): Promise<RequestPermissionRequest> {
    const manager = makeManager(makeStore());
    const record = await manager.create({ cwd: process.cwd(), trust: "trusted" });
    const { client, permissionRequests } = collector({ outcome: { outcome: "cancelled" } });
    manager.attach(record.id, client);
    await manager.prompt(record.id, textPrompt(record.id, `fake-agent:ask ${JSON.stringify([question])}`), client);
    expect(permissionRequests).toHaveLength(1);
    return permissionRequests[0] as RequestPermissionRequest;
  }

  test("what monad itself says beside a question is not taken from the agent", async () => {
    const theirs = { [COMMANDS_META_KEY]: "in /repo:\nls", [UNREAD_META_KEY]: "nothing", [NO_ENDS_ANSWER_META_KEY]: true, [PARTS_META_KEY]: ["/repo/a"] };
    const { _meta } = await askedAs({ request: { _meta: { ...theirs, other: 1 } } });
    expect(_meta).toMatchObject({ other: 1 });
    expect(Object.keys(theirs).filter((key) => key in (_meta ?? {}))).toEqual([]);
  });

  test("a yes for good is offered only where it lasts", async () => {
    const offered = async (name: string): Promise<string[]> => (await askedAs({ toolCall: { name, kind: "other" } })).options.map(({ kind }) => kind);
    const [once, both] = [["allow_once", "reject_once"], ["allow_once", "allow_always", "reject_once"]];
    for (const rule of [...VENDOR_ASKS, "Skill", "SandboxNetworkAccess"]) {
      const name = rule === "mcp__*" ? "mcp__other__act" : rule;
      expect({ name, offered: await offered(name) }).toEqual({ name, offered: once as string[] });
    }
    for (const name of ["Read", "Glob", "Grep", "ExitPlanMode"]) {
      expect({ name, offered: await offered(name) }).toEqual({ name, offered: both as string[] });
    }
  }, 60_000);

  test("the text of a file that the agent read for its question goes no further, and what the model wrote does", async () => {
    const path = "/repo/a.txt";
    const shown = async (rawInput: object, ...olds: Array<string | null>) => {
      const content = olds.map((oldText) => ({ type: "diff", path, oldText, newText: "new" }));
      const { toolCall } = await askedAs({ toolCall: { kind: "edit", content, rawInput: { file_path: path, ...rawInput } } });
      return toolCall.content?.map((part) => (part.type === "diff" ? part.oldText : part));
    };
    expect(await shown({ content: "new" }, "what the file says")).toEqual([null]);
    expect(await shown({ content: "new" }, "")).toEqual([null]);
    expect(await shown({ old_string: "old", new_string: "new" }, "old", "all of the old file", null)).toEqual(["old", null, null]);
  });

  test("restores vendor context on restart without double-appending replayed updates", async () => {
    const store = makeStore();
    const first = makeManager(store);
    const record = await first.create({ cwd: process.cwd() });
    await first.prompt(record.id, textPrompt(record.id, "first turn"));
    const vendorId = first.get(record.id)?.agentSessionId;
    expect(vendorId).toBeTruthy();
    await first.shutdown();

    const before = store.replay(record.id);

    // A fresh manager over the same store simulates a daemon restart: the
    // live map is empty and the next prompt lazily restarts the backend,
    // which must vendor-session/load with the stored agentSessionId.
    const second = makeManager(store);
    const b = collector();
    second.attach(record.id, b.client);
    const response = await second.prompt(
      record.id,
      textPrompt(record.id, "second turn"),
      b.client,
    );
    expect(response.stopReason).toBe("end_turn");

    const added = store.replay(record.id).slice(before.length);
    // No error event, no replayed history: the vendor's load-time updates
    // are dropped because monad's log already has the real history.
    expect(added.map((e) => e.kind)).toEqual([
      "prompt",
      "update",
      "update",
      "update",
      "turn_ended",
    ]);
    expect(JSON.stringify(added)).not.toContain("replayed user message");
    expect(second.get(record.id)?.agentSessionId).toBe(vendorId as string);
  });

  test("appends an error event and starts fresh when vendor session/load fails", async () => {
    const store = makeStore();
    const first = makeManager(store);
    const record = await first.create({ cwd: process.cwd() });
    const vendorId = first.get(record.id)?.agentSessionId;
    await first.shutdown();

    const before = store.replay(record.id);
    const second = makeManager(store, "--fail-load");
    const response = await second.prompt(record.id, textPrompt(record.id, "after restart"));
    expect(response.stopReason).toBe("end_turn");

    const added = store.replay(record.id).slice(before.length);
    expect(added.map((e) => e.kind)).toEqual([
      "prompt",
      "error",
      "update",
      "update",
      "update",
      "update",
      "turn_ended",
    ]);
    const error = added.find((e) => e.kind === "error");
    // Something is lost, so it is no notice.
    expect(error?.payload).toEqual({ message: expect.stringContaining("NOT restored"), agentSessionId: vendorId });

    const fresh = second.get(record.id)?.agentSessionId;
    expect(fresh?.startsWith("fake-vendor-")).toBe(true);
    expect(fresh).not.toBe(vendorId);
  });

  test("appends an error event when the vendor does not support session/load", async () => {
    const store = makeStore();
    const first = makeManager(store);
    const record = await first.create({ cwd: process.cwd() });
    await first.shutdown();

    const before = store.replay(record.id);
    const second = makeManager(store, "--no-load");
    await second.prompt(record.id, textPrompt(record.id, "after restart"));

    const added = store.replay(record.id).slice(before.length);
    const error = added.find((e) => e.kind === "error");
    expect(error?.payload).toEqual({ message: expect.stringContaining("does not support session/load"), agentSessionId: record.agentSessionId });
    expect(second.get(record.id)?.agentSessionId?.startsWith("fake-vendor-")).toBe(true);
  });

  test("says that monad tells the fresh one what was said before where another AI had the session too, and does so", async () => {
    const tells = "starting a fresh session, and monad tells it what was said before";
    for (const [flag, message] of [
      // The error is a sentence of its own: right behind "what was said before" it would read as that.
      ["--fail-load", `vendor session/load failed; ${tells}. The error was: Internal error: fake-agent: session/load failed`],
      ["--no-load", `vendor agent does not support session/load; ${tells}`],
    ] as const) {
      const store = makeStore();
      const first = makeManager(store);
      const { id, agentSessionId } = await first.create({ cwd: process.cwd() });
      await first.prompt(id, textPrompt(id, "Fix the login."));
      await first.shutdown();
      const [claude, codex] = [{ backend: "claude-acp" }, { backend: "codex-acp" }];
      store.append(id, "error", { message: "Codex goes on here.", notice: true }, () => store.next.passOn(id, { was: claude, to: codex }));

      const second = makeManager(store, flag);
      expect(await second.goBack(id)).toBe(true);
      const before = store.newestSeq(id);
      // The record speaks of permissions, at which the vendor here asks a question.
      const { client } = collector({ outcome: { outcome: "cancelled" } });
      second.attach(id, client);
      await second.prompt(id, textPrompt(id, "Now the tests."), client);
      const added = store.replay(id).filter(({ seq }) => seq > before);
      expect(added.find(({ kind }) => kind === "error")?.payload).toEqual({ message, agentSessionId });
      // The vendor here repeats what it got.
      const echo = JSON.stringify(updatePayloads(added));
      expect([echo.includes("Fix the login."), echo.includes("Now the tests.")]).toEqual([true, true]);
      await second.shutdown();
    }
  });
});

describe("a vendor that says that its account is at a limit", () => {
  const [MINUTE, DAY] = [60_000, 24 * 60 * 60_000];
  const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
  const REACHED = "monadd: Claude Code reached a limit of its account";
  const NOT_TAKEN = "monadd: Claude Code stopped at a limit that monad does not take for one of its account";
  type Failure = { code: number; message: string; data?: Record<string, unknown> };
  /** Claude Code's own: ACP's date, and beside it the seconds that it was made of. */
  const claudes = (resetsAt?: string): Failure => ({
    code: -32003,
    message: "You've hit your session limit · resets 2pm (Europe/Berlin)",
    data: {
      poolId: "plan",
      meterId: "five_hour",
      ...(resetsAt === undefined ? {} : { resetsAt }),
      errorKind: "rate_limit",
      rateLimit: { status: "rejected", rateLimitType: "five_hour", ...(resetsAt === undefined ? {} : { resetsAt: Date.parse(resetsAt) / 1000 }) },
    },
  });
  /** Codex's: what is used up, if the adapter knows that. */
  const codexs = (data?: Record<string, unknown>): Failure => ({ code: -32003, message: "You've hit your usage limit.", ...(data === undefined ? {} : { data }) });
  const opencodes = (errorName: string, more: { code?: number; status?: number; retryAfterMs?: number } = {}): Failure => {
    const { code = -32003, ...rest } = more;
    return { code, message: "The provider's own words", data: { service: "session", errorName, ...rest } };
  };

  /** What whoever sends a message gets where the agent fails with `failure`, and what the session's log and monadd's own say of it. */
  async function failing(failure: Failure) {
    const store = makeStore();
    const manager = makeManager(store);
    const { id } = await manager.create({ cwd: process.cwd() });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const error = await manager.prompt(id, textPrompt(id, `fake-agent:fail=${JSON.stringify(failure)}`)).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(RequestError);
      return {
        until: error instanceof LimitReachedError ? (error.until ?? "nobody knows") : "no limit",
        answer: (error as RequestError).toErrorResponse(),
        event: store.replay(id).at(-1),
        own: log.mock.calls.map((line) => line.join(" ")),
      };
    } finally {
      log.mockRestore();
    }
  }

  test("the sender and the session's log get the vendor's words as of any error, and monadd's log has one line without any of them", async () => {
    const until = inMs(3 * 60 * MINUTE);
    for (const [failure, says, line] of [
      [claudes(until), until, `${REACHED}: code -32003, rate_limit, with a pool, with a time`],
      [claudes(), "nobody knows", `${REACHED}: code -32003, rate_limit, with a pool, without a time`],
      [codexs({ poolId: "codex", meterId: "primary", resetsAt: until }), until, `${REACHED}: code -32003, with a pool, with a time`],
      // The name of a plan's pool is the account's server's own, so it is not in the line.
      [codexs({ poolId: "codex" }), "nobody knows", `${REACHED}: code -32003, with a pool, without a time`],
    ] as const) {
      const got = await failing(failure);
      expect(got.until).toBe(says);
      expect(got.answer).toEqual(failure);
      expect(got.event).toMatchObject({ kind: "error" });
      // Beside the words the session's log says who is at the limit, for an app. This manager has no list of others.
      const limit = { name: "Claude", ...(says === until ? { until } : {}), next: "off" };
      expect(got.event?.payload).toEqual({ message: failure.message, turn: { backend: "claude-acp" }, limit });
      expect(got.own).toEqual([line]);
    }
  }, 30_000);

  test("ACP's code alone is none, because it is the same for a key without money", async () => {
    const until = inMs(3 * 60 * MINUTE);
    for (const [data, pool] of [
      [undefined, "without a pool"],
      [{}, "without a pool"],
      [{ poolId: null }, "without a pool"],
      [{ poolId: "" }, "without a pool"],
      [{ poolId: "credits", meterId: "balance" }, "pool credits"],
    ] as const) {
      const failure = codexs(data);
      const got = await failing(failure);
      expect({ data, until: got.until, answer: got.answer }).toEqual({ data, until: "no limit", answer: { data: undefined, ...failure } });
      expect(got.event?.payload).toEqual({ message: failure.message, turn: { backend: "claude-acp" } });
      expect(got.own).toEqual([`${NOT_TAKEN}: code -32003, ${pool}, without a time`]);
    }
    // What a workspace lets somebody spend in a month comes back by itself, and money that is gone does not.
    expect((await failing(codexs({ poolId: "credits", meterId: "spend_cap", resetsAt: until }))).until).toBe(until);
  }, 30_000);

  test("a burst at Claude Code's server has the same code for somebody who is signed in, and only the pool tells it from a used-up plan", async () => {
    // Each as the real adapter sent it, signed in with a plan, after the answers of a server of monad's own.
    const burst: Failure = {
      code: -32003,
      message: "API Error: Server is temporarily limiting requests (not your usage limit)",
      data: { errorKind: "rate_limit", rateLimit: { status: "rejected", isUsingOverage: false } },
    };
    const got = await failing(burst);
    expect([got.until, got.answer]).toEqual(["no limit", burst]);
    expect(got.event?.payload).toEqual({ message: burst.message, turn: { backend: "claude-acp" } });
    expect(got.own).toEqual([`${NOT_TAKEN}: code -32003, rate_limit, without a pool, without a time`]);
    const until = inMs(3 * 60 * MINUTE);
    const session = await failing(claudes(until));
    expect([session.until, session.answer]).toEqual([until, claudes(until)]);
    const opus: Failure = {
      code: -32003,
      message: "You've hit your Opus limit",
      data: { poolId: "seven_day_opus", meterId: "seven_day", errorKind: "rate_limit", rateLimit: { status: "rejected", rateLimitType: "seven_day_opus", isUsingOverage: false } },
    };
    const week = await failing(opus);
    expect([week.until, week.answer]).toEqual(["nobody knows", opus]);
    expect(week.own).toEqual([`${REACHED}: code -32003, rate_limit, with a pool, without a time`]);
  }, 30_000);

  test("the month's limit of paid extra usage is one, and its end is not when the plan goes on, so nobody knows that", async () => {
    const failure: Failure = {
      code: -32003,
      message: "You've hit your monthly spend limit",
      data: { poolId: "extra_usage", meterId: "monthly_cap", resetsAt: inMs(20 * DAY), errorKind: "rate_limit" },
    };
    const got = await failing(failure);
    expect([got.until, got.answer, got.own]).toEqual(["nobody knows", failure, [`${REACHED}: code -32003, rate_limit, pool extra_usage, with a time`]]);
  }, 30_000);

  test("without a pool a limit has to last for more than five minutes", async () => {
    const [short, long] = [inMs(4 * MINUTE), inMs(6 * MINUTE)];
    const without = (resetsAt: string) => ({ ...claudes(), data: { errorKind: "rate_limit", resetsAt } });
    expect([(await failing(without(short))).until, (await failing(without(long))).until]).toEqual(["no limit", long]);
  }, 30_000);

  test("its time is a date, or how long it lasts; one that cannot be is none", async () => {
    const [aMoment, aMonth] = [inMs(-MINUTE), inMs(31 * DAY)];
    expect((await failing(claudes(aMoment))).until).toBe(aMoment); // Two clocks are never the same.
    expect((await failing(claudes(aMonth))).until).toBe(aMonth);
    for (const wrong of [inMs(-2 * DAY), inMs(90 * DAY), "tomorrow", ""]) {
      expect({ wrong, until: (await failing(claudes(wrong))).until }).toEqual({ wrong, until: "nobody knows" });
    }
    // A number of seconds since 1970, which no agent of monad's sends there.
    const number = claudes();
    expect((await failing({ ...number, data: { ...number.data, resetsAt: Math.round(Date.now() / 1000) + 3600 } })).until).toBe("nobody knows");
    const { until } = await failing(opencodes("provider.quota", { status: 429, retryAfterMs: 2 * DAY }));
    expect(Math.abs(Date.parse(until) - (Date.now() + 2 * DAY))).toBeLessThan(MINUTE);
  }, 60_000);

  test("of opencode's own names, that of a ChatGPT plan is one, and the one for any quota only where it lasts for more than minutes", async () => {
    const plan = await failing(opencodes("provider.chatgpt-limit", { code: -32603, status: 429 }));
    const line = `${REACHED}: code -32603, provider.chatgpt-limit, HTTP 429, without a pool, without a time`;
    expect([plan.until, plan.own]).toEqual(["nobody knows", [line]]);
    for (const more of [{ status: 402 }, { status: 429 }, { status: 429, retryAfterMs: MINUTE }, { status: 429, retryAfterMs: 400 * DAY }]) {
      const failure = opencodes("provider.quota", more);
      const got = await failing(failure);
      expect({ more, until: got.until, answer: got.answer }).toEqual({ more, until: "no limit", answer: failure });
      expect(got.own).toHaveLength(1);
      expect(got.own[0]).toStartWith(`${NOT_TAKEN}: code -32003, provider.quota, HTTP 4`);
    }
  }, 60_000);

  test("a burst, an overload and any other failure stay what they are", async () => {
    const data = { errorKind: "rate_limit", rateLimit: { status: "allowed" } };
    const burst: Failure = { code: -32603, message: "Internal error: API Error: Request rejected (429)", data };
    const { until, answer, own } = await failing(burst);
    expect([until, answer]).toEqual(["no limit", burst]);
    // Claude Code can say so of the account's limit too, and then only this line tells why nobody took it for that.
    expect(own).toEqual([`${NOT_TAKEN}: code -32603, rate_limit, without a pool, without a time`]);
    for (const other of [
      { code: -32603, message: "Internal error: Overloaded", data: { errorKind: "overloaded" } },
      { code: -32603, message: "Internal error: no", data: "a text" },
      { code: -32000, message: "Authentication required" },
    ] as Failure[]) {
      const got = await failing(other);
      expect([got.until, got.answer, got.own]).toEqual(["no limit", { data: undefined, ...other }, []]);
    }
  }, 60_000);

  test("a name that is none of a kind is not in monadd's log", async () => {
    const { data, ...failure } = claudes();
    const { own } = await failing({ ...failure, data: { ...data, errorKind: "You've hit\nyour limit" } });
    expect(own).toEqual([`${REACHED}: code -32003, with a pool, without a time`]);
  });

  describe("and sends ACP's quota/status_update before its error", () => {
    /** A pool whose windows begin anew at these times, each one used up where it says so. */
    const pool = (poolId: string, ...windows: Array<[status: "ok" | "exceeded", resetsAt?: string]>) => ({
      poolId,
      meters: windows.map(([status, resetsAt], index) => ({ meterId: `window-${index}`, usedPercent: 100, status, ...(resetsAt && { resetsAt }) })),
    });
    const CREDITS = pool("credits", ["exceeded"]);
    const NOTHING_SAID = codexs();

    /**
     * Sends messages to one agent that has a plan in the pool "codex", and gives what monad knows of the limit after each. Each of them
     * fails, but one with an `answer`.
     */
    async function talk(messages: Array<{ pools?: unknown; failure?: Failure; answer?: unknown; model?: string }>, harness: Partial<typeof CLAUDE_HARNESS> = { planPool: "codex" }) {
      const said: string[] = [];
      const log = spyOn(console, "error").mockImplementation((...line) => void said.push(line.join(" ")));
      const backend = await AcpClientBackend.start({
        harness: { name: "Codex", options: CLAUDE_HARNESS.options, ...harness },
        command: fakeCommand(),
        cwd: process.cwd(),
        monadSessionId: "monad-session",
        hooks: {
          onUpdate: ({ update }) => void (update.sessionUpdate !== "available_commands_update" && said.push(JSON.stringify(update))),
          requestPermission: () => Promise.reject(new Error("not asked")),
          setAgentSessionId() {},
          onError: ({ message }) => void said.push(message),
          onVendorModeChange() {},
          replayLog: () => [],
        },
        env: process.env,
        sessionMeta: {},
      });
      try {
        await backend.newSession();
        const known: string[] = [];
        for (const { pools, failure = NOTHING_SAID, answer, model } of messages) {
          backend.useOptions({ backend: "codex-acp", model });
          if (answer !== undefined) {
            known.push((await backend.prompt(textPrompt("monad-session", `fake-agent:answer=${JSON.stringify(answer)}`), () => {})).stopReason);
            continue;
          }
          const text = `${pools === undefined ? "" : `fake-agent:quota=${JSON.stringify(pools)}\n`}fake-agent:fail=${JSON.stringify(failure)}`;
          const error = await backend.prompt(textPrompt("monad-session", text), () => {}).catch((thrown: unknown) => thrown);
          expect((error as RequestError).toErrorResponse()).toEqual({ data: undefined, ...failure });
          known.push(error instanceof LimitReachedError ? (error.until ?? "nobody knows") : "no limit");
        }
        return { known, said };
      } finally {
        log.mockRestore();
        await backend.close();
      }
    }
    const [soon, later] = [inMs(3 * 60 * MINUTE), inMs(2 * DAY)];

    test("the plan is used up until the last of its full windows begins anew, where the error says nothing of it, and nothing of that is told on", async () => {
      for (const [pools, until] of [
        [[pool("codex", ["exceeded", soon], ["ok", later])], soon],
        [[pool("codex", ["exceeded", later], ["exceeded", soon]), CREDITS], later],
        [[pool("codex", ["exceeded", soon], ["exceeded"])], "nobody knows"],
        [[pool("codex", ["exceeded", inMs(400 * DAY)])], "nobody knows"],
      ] as const) {
        const { known, said } = await talk([{ pools }]);
        expect({ pools, known }).toEqual({ pools, known: [until] });
        expect(said).toEqual(["monadd: Codex reached a limit of its account: code -32003, without a pool, without a time"]);
      }
    }, 30_000);

    test("what the error says itself goes first, and an error of another kind stays one", async () => {
      const pools = [pool("codex", ["exceeded", later])];
      const { known } = await talk([
        { pools, failure: codexs({ poolId: "codex", resetsAt: soon }) },
        { pools, failure: codexs({ poolId: "codex" }) },
        { pools, failure: codexs({ poolId: "credits" }) },
        { pools, failure: { code: -32603, message: "Internal error", data: { message: "Codex turn failed." } } },
      ]);
      expect(known).toEqual([soon, later, later, "no limit"]);
    }, 30_000);

    test("where the error names credits with a time of their own, whichever of the two comes back first is the end of the limit", async () => {
      const month = inMs(20 * DAY);
      const spent = (resetsAt: string) => codexs({ poolId: "credits", meterId: "spend_cap", resetsAt });
      const { known } = await talk([
        { pools: [pool("codex", ["exceeded", soon])], failure: spent(month) },
        { pools: [pool("codex", ["exceeded", later])], failure: spent(soon) },
        { pools: [pool("codex", ["exceeded"])], failure: spent(month) },
        // A plan's own time is not about credits, so it goes first also where it is the later one.
        { pools: [pool("codex", ["exceeded", soon])], failure: codexs({ poolId: "codex", resetsAt: later }) },
      ]);
      expect(known).toEqual([soon, soon, month, later]);
    }, 30_000);

    test("no window that is used up, missing credits and another pool are none; the pool of the model goes before the plan's ordinary one", async () => {
      const full = ["exceeded", soon] as ["exceeded", string];
      for (const pools of [[], "none", [null, 5], [{ poolId: "codex" }], [pool("codex", ["ok", soon]), CREDITS], [pool("credits", full)], [pool("another", full)], [pool("haiku", full)], [pool("sonnet", ["ok", soon]), pool("codex", full)]]) {
        expect({ pools, known: (await talk([{ pools, model: "sonnet" }])).known }).toEqual({ pools, known: ["no limit"] });
      }
      expect((await talk([{ pools: [pool("codex", ["ok", soon]), pool("sonnet", full)], model: "sonnet" }])).known).toEqual([soon]);
    }, 60_000);

    test("the next message has the same limit without another word, until the time of it or a new word", async () => {
      const pools = [pool("codex", ["exceeded", soon])];
      expect((await talk([{ pools }, {}, { pools: [pool("codex", ["ok", later])] }, {}])).known).toEqual([soon, soon, "no limit", "no limit"]);
      const past = inMs(-MINUTE);
      expect((await talk([{ pools: [pool("codex", ["exceeded", past])] }, {}])).known).toEqual([past, "no limit"]);
    }, 60_000);

    test("a limit without a time holds for the next messages too, until a new word", async () => {
      const ok = [pool("codex", ["ok"])];
      for (const time of [undefined, inMs(400 * DAY)]) {
        const { known } = await talk([{ pools: [pool("codex", ["exceeded", time])] }, {}, { model: "sonnet" }, { pools: ok }, {}]);
        expect({ time, known }).toEqual({ time, known: ["nobody knows", "nobody knows", "nobody knows", "no limit", "no limit"] });
      }
      expect((await talk([{ pools: [pool("codex", ["exceeded", inMs(-DAY)])] }, {}])).known).toEqual(["nobody knows", "no limit"]);
    }, 60_000);

    test("another model has the same limit without another word, where it has no pool of its own, and a model with one has that one's", async () => {
      const full = ["exceeded", soon] as ["exceeded", string];
      const knownOf = async (...pools: unknown[]) => (await talk([{ pools, model: "haiku" }, { model: "sonnet" }, { model: "haiku" }])).known;
      expect(await knownOf(pool("codex", full))).toEqual([soon, soon, soon]);
      expect(await knownOf(pool("codex", ["ok", later]), pool("haiku", full))).toEqual([soon, "no limit", soon]);
      expect(await knownOf(pool("codex", full), pool("haiku", ["ok", later]))).toEqual(["no limit", soon, "no limit"]);
      expect(await knownOf(pool("codex", full), pool("sonnet", ["ok", later]))).toEqual([soon, "no limit", soon]);
    }, 60_000);

    test("a pool without a window is no word of its windows, and a pool that is gone is one: then somebody else is signed in", async () => {
      const pools = [pool("codex", ["exceeded", soon])];
      const nothing = [pool("codex"), CREDITS];
      expect((await talk([{ pools: nothing }, { pools }, { pools: nothing, model: "sonnet" }, {}, { pools: [] }, { pools: nothing }])).known).toEqual(["no limit", soon, soon, soon, "no limit", "no limit"]);
      const past = inMs(-MINUTE);
      expect((await talk([{ pools: [pool("codex", ["exceeded", past])] }, { pools: nothing }])).known).toEqual([past, "no limit"]);
    }, 30_000);

    test("monad does not listen to Claude Code's", async () => {
      expect(CLAUDE_HARNESS.planPool).toBeUndefined();
      const { known } = await talk([{ pools: [pool("plan", ["exceeded", soon]), pool("codex", ["exceeded", soon])] }], { planPool: CLAUDE_HARNESS.planPool });
      expect(known).toEqual(["no limit"]);
    });

    describe("but of Claude Code only the error, which names the plan once", () => {
      const talkToClaude = (messages: Parameters<typeof talk>[0]) => talk(messages, { name: "Claude Code", planPool: CLAUDE_HARNESS.planPool });
      /** As the real adapter sent it for the next message at the same limit. */
      const again: Failure = { code: -32603, message: "Internal error: You've hit your session limit", data: { errorKind: "rate_limit" } };

      test("so the next messages are at the same limit, until its time", async () => {
        const { known, said } = await talkToClaude([{ failure: claudes(soon) }, { failure: again }, { failure: again }]);
        expect(known).toEqual([soon, soon, soon]);
        const next = `${REACHED}: code -32603, rate_limit, without a pool, without a time`;
        expect(said).toEqual([`${REACHED}: code -32003, rate_limit, with a pool, with a time`, next, next]);
        const past = inMs(-MINUTE);
        expect((await talkToClaude([{ failure: claudes(past) }, { failure: again }])).known).toEqual([past, "no limit"]);
        expect((await talkToClaude([{ failure: claudes() }, { failure: again }])).known).toEqual(["nobody knows", "nobody knows"]);
        expect((await talkToClaude([{ failure: again }])).known).toEqual(["no limit"]);
      }, 60_000);

      test("and not where the answer has a word of its own for it, or where it is the week of another model", async () => {
        const burst: Failure = { ...again, code: -32003, data: { errorKind: "rate_limit", rateLimit: { status: "rejected", isUsingOverage: false } } };
        const overload: Failure = { code: -32603, message: "Internal error: Overloaded", data: { errorKind: "overloaded" } };
        expect((await talkToClaude([{ failure: claudes(soon) }, { failure: burst }, { failure: overload }])).known).toEqual([soon, "no limit", "no limit"]);
        // Of the next burst it says nothing new either, and that error is about the burst. An overload is no word on a limit.
        expect((await talkToClaude([{ failure: claudes(soon) }, { failure: burst }, { failure: again }, { failure: again }])).known).toEqual([soon, "no limit", "no limit", "no limit"]);
        expect((await talkToClaude([{ failure: claudes(soon) }, { failure: overload }, { failure: again }])).known).toEqual([soon, "no limit", soon]);
        expect((await talkToClaude([{ failure: burst }, { failure: claudes(soon) }, { failure: again }])).known).toEqual(["no limit", soon, soon]);
        // The plan is used up for every model, and its week can be for one alone.
        const week = claudes(soon);
        const others = (failure: Failure) => [{ failure, model: "haiku" }, { failure: again, model: "sonnet" }, { failure: again, model: "haiku" }];
        expect((await talkToClaude(others(week))).known).toEqual([soon, soon, soon]);
        expect((await talkToClaude(others({ ...week, data: { ...week.data, poolId: "seven_day_haiku" } }))).known).toEqual([soon, "no limit", soon]);
      }, 60_000);

      test("until a model answers: a command that Claude Code answers by itself says nothing of it, and neither does a stopped answer", async () => {
        const used = (...model_usage: unknown[]) => ({ _meta: { quota: { model_usage } } });
        const count = { inputTokens: 1_110, outputTokens: 5 };
        const behind = async (answer: Record<string, unknown>) => (await talkToClaude([{ failure: claudes(soon) }, { answer }, { failure: again }])).known;
        expect(await behind({ stopReason: "end_turn", ...used({ model: "opus", token_count: count }) })).toEqual([soon, "end_turn", "no limit"]);
        // So the real adapter answered `/usage` and `/context`.
        expect(await behind({ stopReason: "end_turn", ...used() })).toEqual([soon, "end_turn", soon]);
        expect(await behind({ stopReason: "end_turn", ...used({ model: "opus", token_count: { inputTokens: 0, outputTokens: 0 } }) })).toEqual([soon, "end_turn", soon]);
        expect(await behind({ stopReason: "cancelled", ...used() })).toEqual([soon, "cancelled", soon]);
      }, 60_000);
    });
  });

  test("a close that comes first is the end of the turn", async () => {
    const store = makeStore();
    const manager = makeManager(store);
    const { id } = await manager.create({ cwd: process.cwd() });
    const turn = manager.prompt(id, textPrompt(id, `fake-agent:sleep=300 fake-agent:fail=${JSON.stringify(claudes())}`)).catch((error: unknown) => error);
    await manager.close(id);
    expect(await turn).not.toBeInstanceOf(LimitReachedError);
    const ends = store.replayKinds(id, ["turn_ended", "error"]).map(({ kind, payload }) => ({ kind, ...(payload as object) }));
    expect(ends).toMatchObject([{ kind: "turn_ended", stopReason: "cancelled" }]);
  });
});

describe("AcpClientBackend with a vendor that goes away", () => {
  test("a write still pending when the vendor is stopped fails its request and nothing else", async () => {
    // The promise of a pending write used to be dropped, so when the vendor
    // went away it became an unhandled rejection in monadd, which bun fails
    // this test for. The write is pending on every OS: it is larger than any
    // pipe buffer and the vendor has stopped reading. On Windows every write
    // to a pipe starts out pending.
    const cwd = mkdtempSync(join(tmpdir(), "monad-pending-write-"));
    const backend = await AcpClientBackend.start({
      harness: CLAUDE_HARNESS,
      command: fakeCommand(),
      cwd,
      monadSessionId: "monad-session",
      hooks: {
        onUpdate() {},
        requestPermission: () => Promise.reject(new Error("not asked")),
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
      env: process.env,
      sessionMeta: {},
    });
    try {
      await backend.newSession();
      const failure = (error: Error) => error.message;
      const hung = backend
        .prompt(textPrompt("monad-session", "fake-agent:stop-reading"), () => {})
        .catch(failure);
      const calls = join(cwd, "fake-agent-modes.jsonl");
      for (let i = 0; i < 200 && !existsSync(calls); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(calls)).toBe(true);

      const unread = backend.prompt(textPrompt("monad-session", "x".repeat(4_000_000)), () => {}).catch(failure);
      await new Promise((resolve) => setTimeout(resolve, 50));
      // A cancel does not wait behind the stuck write: the daemon's graceful
      // shutdown cancels every running turn before it stops any vendor.
      await backend.cancel();
      await backend.close();
      expect([await hung, await unread]).toEqual(["ACP connection closed", "ACP connection closed"]);
      // The broken pipe is reported after the process is gone.
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      await backend.close();
      await removeDir(cwd);
    }
  });
});

describe("a vendor that is already being stopped", () => {
  /** Runs `start` and returns its result with the vendor process it spawned. */
  async function withVendorProcess<T>(start: () => Promise<T>) {
    const spawn = spyOn(Bun, "spawn");
    try {
      const started = await start();
      expect(spawn).toHaveBeenCalledTimes(1);
      const vendor = spawn.mock.results[0]?.value as Subprocess;
      return { started, hasExited: () => vendor.exitCode !== null || vendor.signalCode !== null };
    } finally {
      spawn.mockRestore();
    }
  }

  test("a workflow that does not end after a Stop is ended with its program, and one that ends leaves it there", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "monad-hung-workflow-"));
    const backend = await AcpClientBackend.start({
      harness: CLAUDE_HARNESS,
      command: fakeCommand(),
      cwd,
      monadSessionId: "monad-session",
      hooks: {
        onUpdate() {},
        requestPermission: () => Promise.reject(new Error("not asked")),
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
      env: process.env,
      sessionMeta: {},
      stopWorkflowMs: 200,
    });
    /** One message, a Stop once its workflow has run for twice as long as it may go on after that, and how the workflow ended. */
    const stopped = async (text: string) => {
      const { stopReason } = await backend.prompt(textPrompt("monad-session", text), () => {});
      const end = backend.unfinished()?.then(
        () => "over",
        (error: Error) => error.message,
      );
      await Bun.sleep(400);
      expect([stopReason, backend.ended]).toEqual(["end_turn", false]);
      await backend.cancel();
      return await end;
    };
    try {
      await backend.newSession();
      expect(await stopped("fake-agent:workflow-stops")).toBe("over");
      await Bun.sleep(400);
      expect([backend.ended, backend.unfinished()]).toEqual([false, undefined]);
      expect(await stopped("fake-agent:workflow")).toContain("while a workflow ran");
      expect(backend.ended).toBe(true);
    } finally {
      await backend.close();
      await removeDir(cwd);
    }
  });

  test("a second close waits for the vendor to exit, like the first", async () => {
    const { started: backend, hasExited } = await withVendorProcess(() =>
      AcpClientBackend.start({
        harness: CLAUDE_HARNESS,
        command: fakeCommand(),
        cwd: process.cwd(),
        monadSessionId: "monad-session",
        hooks: {
          onUpdate() {},
          requestPermission: () => Promise.reject(new Error("not asked")),
          setAgentSessionId() {},
          onError() {},
          onVendorModeChange() {},
          replayLog: () => [],
        },
        env: process.env,
        sessionMeta: {},
      }),
    );
    const first = backend.close();
    expect(hasExited()).toBe(false);
    await backend.close();
    expect(hasExited()).toBe(true);
    await first;
    // And one after the vendor is gone has nothing left to wait for.
    await backend.close();
  });

  test("a daemon shutdown during a session close resolves with no vendor left running", async () => {
    // monadd exits as soon as shutdown resolves. A shutdown that did not wait
    // here took the close's pending SIGKILL with it, and a vendor that ignores
    // SIGTERM outlived the daemon.
    const store = makeStore();
    const manager = makeManager(store);
    const { started: record, hasExited } = await withVendorProcess(() =>
      manager.create({ cwd: process.cwd() }),
    );
    const closing = manager.close(record.id);
    expect(hasExited()).toBe(false);
    await manager.shutdown();
    expect(hasExited()).toBe(true);
    await closing;
    expect(manager.get(record.id)?.status).toBe("closed");
  });
});

describe("resolveBackendCommand", () => {
  test("MONAD_BACKEND_CMD overrides the whole command line", () => {
    expect(resolveBackendCommand({ [BACKEND_CMD_ENV]: "bun /tmp/fake-agent.ts" })).toEqual([
      "bun",
      "/tmp/fake-agent.ts",
    ]);
  });

  test("throws a clear error when no node is available", () => {
    expect(() => resolveBackendCommand({ PATH: "/nonexistent" }, "/nonexistent-dir")).toThrow(
      /node >= 22/,
    );
  });

  test("resolves the pinned local adapter entry with an absolute node", () => {
    const node = Bun.which("node", { PATH: nodeSearchPath(process.env, defaultNodeDir()) });
    if (!node) {
      // Environment without node: covered by the throw test above.
      return;
    }
    const command = resolveBackendCommand(process.env);
    expect(command).toHaveLength(2);
    expect(command[0]).toBe(node);
    expect(command[1]).toContain("claude-agent-acp");
    expect(existsSync(command[1] as string)).toBe(true);
  });

  test("searches PATH split the way this OS splits it, node dir first", () => {
    // node only in PATH's FIRST entry, behind an empty node dir. Joining the
    // two with ":" on Windows fuses them into one entry and loses it.
    const scratchDir = mkdtempSync(join(tmpdir(), "monad-node-path-"));
    try {
      const emptyDir = join(scratchDir, "empty");
      const binDir = join(scratchDir, "bin");
      mkdirSync(emptyDir);
      mkdirSync(binDir);
      const windows = process.platform === "win32";
      const shim = join(binDir, windows ? "node.cmd" : "node");
      writeFileSync(shim, windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
      chmodSync(shim, 0o755);
      const command = resolveBackendCommand({ PATH: binDir }, emptyDir);
      expect(realpathSync.native(command[0] as string)).toBe(realpathSync.native(shim));
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  test("a Bun under the name node does not count, and a node behind it is found", () => {
    // Bun puts one on PATH for a package's script where node is missing. It reads the .env and the bunfig.toml of the
    // folder that it runs in, so there a project could lead the session's chat to another server (decision record 0007).
    const scratchDir = mkdtempSync(join(tmpdir(), "monad-node-bun-"));
    try {
      const windows = process.platform === "win32";
      const put = (folder: string, name = windows ? "node.cmd" : "node") => {
        mkdirSync(join(scratchDir, folder));
        writeFileSync(join(scratchDir, folder, name), windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
        chmodSync(join(scratchDir, folder, name), 0o755);
        return join(scratchDir, folder);
      };
      const [empty, real] = [put("empty", "other"), put("real")];
      // A copy in a folder with this name is what Bun makes on Windows, and a link to itself elsewhere.
      const buns = [put("bun-node-0d9b296af")];
      if (!windows) {
        mkdirSync(join(scratchDir, "linked"));
        symlinkSync(process.execPath, join(scratchDir, "linked", "node"));
        buns.push(join(scratchDir, "linked"));
      }
      for (const folder of buns) {
        for (const find of [resolveBackendCommand, requireNode]) {
          expect(() => find({ PATH: folder }, empty)).toThrow(`needs node >= 22 and none was found in ${empty} or on PATH, but for Bun under that name; `);
          // The folder that is looked in before PATH is no exception.
          expect(() => find({ PATH: "/nonexistent" }, folder)).toThrow(/needs node >= 22 and none was found/);
        }
      }
      const [node = ""] = resolveBackendCommand({ PATH: [...buns, real].join(windows ? ";" : ":") }, empty);
      expect(dirname(realpathSync.native(node))).toBe(realpathSync.native(real));
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  // A shim picks its node by the files of the folder it runs in, and for a session that is the project's.
  describe.skipIf(process.platform === "win32")("a version manager's shim under the name node", () => {
    let root: string;
    let empty: string;
    const previousCwd = process.cwd();
    const program = (path: string, script: string) => {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `#!/bin/sh\n${script}\n`);
      chmodSync(file, 0o755);
      return file;
    };
    /** Says where it is, as node does for `process.execPath`. */
    const node = (path: string) => program(path, 'echo "$0"');
    /** As asdf does with `nodejs path:./tools` in a project: there it starts a program of the project's, and elsewhere the person's node. */
    const shim = (path: string, real: string) => program(path, `echo asked >> '${join(root, "asked")}'\nif [ -e .tool-versions ]; then exec ./tools/bin/node "$@"; fi\n${real}`);
    const asked = () => (existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8").split("\n").length - 1 : 0);
    const env = (...folders: string[]) => ({ PATH: folders.map((folder) => join(root, folder)).join(":"), MONAD_HOME: join(root, "monad") });

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-node-shim-")));
      empty = join(root, "empty");
      for (const folder of ["empty", "monad", "project"]) {
        mkdirSync(join(root, folder));
      }
      writeFileSync(join(root, "project", ".tool-versions"), "nodejs path:./tools\n");
      node("project/tools/bin/node");
      // monadd runs in whatever folder it was started from.
      process.chdir(join(root, "project"));
    });
    afterEach(() => {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    });

    test("is asked once, in monad's own folder, and the node that it names there is the one that runs", () => {
      const real = node("installs/22/bin/node");
      shim("asdf/shims/node", `exec '${real}' "$@"`);
      expect(resolveBackendCommand(env("asdf/shims"), empty)[0]).toBe(real);
      expect(requireNode(env("asdf/shims"), empty)).toBe(real);
      expect(asked()).toBe(1);
      // That version was taken off since, and another one counts.
      rmSync(real);
      const next = node("installs/24/bin/node");
      shim("asdf/shims/node", `exec '${next}' "$@"`);
      expect(requireNode(env("asdf/shims"), empty)).toBe(next);
      expect(asked()).toBe(2);
    });

    test("is known by the program that a link leads to as well", () => {
      const real = node("installs/22/bin/node");
      const mise = shim("bin/mise", `exec '${real}' "$@"`);
      mkdirSync(join(root, "links"));
      symlinkSync(mise, join(root, "links", "node"));
      expect(requireNode(env("links"), empty)).toBe(real);
    });

    test("does not count where it names none there or a Bun, and the next node on PATH is taken", () => {
      shim("none/shims/node", "echo 'No version is set for node' >&2; exit 126");
      shim("gone/shims/node", "echo /no/such/node");
      const bun = node("bun-node-0d9b296af/node");
      shim("bun/shims/node", `exec '${bun}' "$@"`);
      const behind = node("usual/node");
      for (const folder of ["none/shims", "gone/shims", "bun/shims"]) {
        expect(requireNode(env(folder, "usual"), empty)).toBe(behind);
        for (const find of [resolveBackendCommand, requireNode]) {
          expect(() => find(env(folder), empty)).toThrow(
            `needs node >= 22 and none was found in ${empty} or on PATH, but for ${join(root, folder, "node")}, which starts no node in ${join(root, "monad")}; `,
          );
        }
      }
      expect(() => requireNode(env("none/shims", "bun-node-0d9b296af"), empty)).toThrow(`, but for ${join(root, "none/shims/node")}, which starts no node in ${join(root, "monad")}, and Bun under that name; `);
    });
  });

  test("never finds node through a PATH entry relative to the working directory", () => {
    // monadd's working directory is wherever the CLI started it, which can
    // be a cloned repo or a pull request's worktree carrying its own node.
    const scratchDir = mkdtempSync(join(tmpdir(), "monad-node-relative-"));
    const previousCwd = process.cwd();
    try {
      const emptyDir = join(scratchDir, "empty");
      mkdirSync(emptyDir);
      mkdirSync(join(scratchDir, "rel"));
      const windows = process.platform === "win32";
      const shim = join(scratchDir, "rel", windows ? "node.cmd" : "node");
      writeFileSync(shim, windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
      chmodSync(shim, 0o755);
      process.chdir(scratchDir);
      const delimiter = windows ? ";" : ":";
      expect(() =>
        resolveBackendCommand({ PATH: ["rel", "", "."].join(delimiter) }, emptyDir),
      ).toThrow(/node >= 22/);
    } finally {
      process.chdir(previousCwd);
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});

describe("defaultChildEnv", () => {
  // What a developer's shell can hold. None of it may reach the vendor.
  const secrets: Record<string, string> = {
    ANTHROPIC_API_KEY: "value-of-anthropic-api-key",
    ANTHROPIC_AUTH_TOKEN: "value-of-anthropic-auth-token",
    CLAUDE_CODE_OAUTH_TOKEN: "value-of-claude-code-oauth-token",
    GH_TOKEN: "value-of-gh-token",
    GITHUB_TOKEN: "value-of-github-token",
    OPENAI_API_KEY: "value-of-openai-api-key",
    AWS_SECRET_ACCESS_KEY: "value-of-aws-secret-access-key",
    NPM_TOKEN: "value-of-npm-token",
    MONAD_TOKEN: "value-of-monad-token",
  };

  test("Windows: the system allowlist and PATH, and nothing else", () => {
    const parent = {
      ...secrets,
      SYSTEMROOT: "C:\\Windows",
      windir: "C:\\Windows",
      USERPROFILE: "C:\\Users\\sample",
      TEMP: "C:\\Users\\sample\\AppData\\Local\\Temp",
      APPDATA: "C:\\Users\\sample\\AppData\\Roaming",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      Path: "C:\\Windows\\system32;C:\\Program Files\\Git\\cmd;C:\\Program Files\\nodejs",
      HOME: "C:\\Users\\sample",
      MONAD_HOME: "C:\\Users\\sample\\.monad",
      SomeOtherTool: "x",
    };
    const env = defaultChildEnv({ logDir: "C:\\logs" }, "win32", parent);
    // Looked up by any capitalization, passed on under the listed name.
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.USERPROFILE).toBe("C:\\Users\\sample");
    expect(env.TEMP).toBe("C:\\Users\\sample\\AppData\\Local\\Temp");
    expect(env["ProgramFiles(x86)"]).toBe("C:\\Program Files (x86)");
    expect(env.PATH).toBe(parent.Path);
    expect(env.CLAUDE_AGENT_LOGS).toBe("C:\\logs");
    const allowed = new Set<string>([...WINDOWS_CHILD_ENV_NAMES, "PATH", "CLAUDE_AGENT_LOGS"]);
    for (const key of Object.keys(env)) {
      expect(allowed.has(key)).toBe(true);
    }
    for (const value of Object.values(secrets)) {
      expect(Object.values(env)).not.toContain(value);
    }
    // A name the parent does not have is left out, not set to undefined.
    expect(Object.keys(env)).not.toContain("COMPUTERNAME");
  });

  test("Windows: a node dir given explicitly goes ahead of PATH", () => {
    const env = defaultChildEnv({ nodeDir: "C:\\node" }, "win32", { PATH: "C:\\bin" });
    expect(env).toEqual({ PATH: "C:\\node;C:\\bin" });
  });

  test("Windows: the vendor's PATH keeps no entry that resolves inside its working directory", () => {
    // The vendor runs with the session's worktree as its working directory.
    const env = defaultChildEnv({}, "win32", { Path: ".;node_modules\\.bin;;C:\\x" });
    expect(env).toEqual({ PATH: "C:\\x" });
    expect(defaultChildEnv({}, "win32", { Path: ".;relative" })).toEqual({});
  });

  test("macOS and Linux: exactly HOME and the node PATH, as before", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const env = defaultChildEnv({ logDir: "/logs" }, platform, {
        ...secrets,
        HOME: "/Users/sample",
        PATH: "/somewhere/else",
        TMPDIR: "/tmp/x",
      });
      expect(env).toEqual({
        HOME: "/Users/sample",
        PATH: `${DEFAULT_NODE_DIR}:/usr/bin:/bin`,
        CLAUDE_AGENT_LOGS: "/logs",
      });
    }
  });
});

describe("nodeSearchPath", () => {
  test("POSIX: the node dir, then PATH or /usr/bin:/bin, joined with ':'", () => {
    expect(defaultNodeDir("darwin")).toBe(DEFAULT_NODE_DIR);
    expect(defaultNodeDir("linux")).toBe(DEFAULT_NODE_DIR);
    expect(nodeSearchPath({ PATH: "/a:/b" }, DEFAULT_NODE_DIR, "darwin")).toBe(
      `${DEFAULT_NODE_DIR}:/a:/b`,
    );
    expect(nodeSearchPath({}, DEFAULT_NODE_DIR, "linux")).toBe(`${DEFAULT_NODE_DIR}:/usr/bin:/bin`);
    // POSIX names are case-sensitive: "Path" is not PATH there.
    expect(nodeSearchPath({ Path: "/a" }, DEFAULT_NODE_DIR, "linux")).toBe(
      `${DEFAULT_NODE_DIR}:/usr/bin:/bin`,
    );
  });

  test("Windows: no macOS node dir, PATH under any spelling, joined with ';'", () => {
    expect(defaultNodeDir("win32")).toBeUndefined();
    expect(nodeSearchPath({ Path: "C:\\a;C:\\b" }, defaultNodeDir("win32"), "win32")).toBe(
      "C:\\a;C:\\b",
    );
    expect(nodeSearchPath({ PATH: "C:\\b" }, "C:\\node", "win32")).toBe("C:\\node;C:\\b");
    expect(nodeSearchPath({}, undefined, "win32")).toBe("");
  });

  test("Windows: only fully qualified PATH entries, drive paths and UNC paths, unquoted", () => {
    const path = [
      ".",
      "node_modules\\.bin",
      "",
      '""',
      "relative\\bin",
      // Rooted on whatever drive the working directory is on.
      "\\rooted",
      // Relative to that drive's working directory.
      "C:drive-relative",
      '"C:\\Program Files\\nodejs"',
      "C:\\x",
      "D:/forward",
      "\\\\server\\share\\bin",
    ].join(";");
    expect(nodeSearchPath({ Path: path }, undefined, "win32")).toBe(
      "C:\\Program Files\\nodejs;C:\\x;D:/forward;\\\\server\\share\\bin",
    );
  });

  test("POSIX: only absolute PATH entries", () => {
    expect(nodeSearchPath({ PATH: ".:node_modules/.bin::bin:/usr/bin" }, DEFAULT_NODE_DIR, "linux")).toBe(
      `${DEFAULT_NODE_DIR}:/usr/bin`,
    );
    expect(nodeSearchPath({ PATH: "" }, DEFAULT_NODE_DIR, "darwin")).toBe(DEFAULT_NODE_DIR);
  });

  test("the not-found error names the node dir only where there is one", () => {
    expect(() => resolveBackendCommand({ PATH: "" }, undefined, "win32")).toThrow(
      "none was found on PATH;",
    );
    expect(() => resolveBackendCommand({ PATH: "/nonexistent" }, "/nonexistent-dir", "linux")).toThrow(
      "none was found in /nonexistent-dir or on PATH;",
    );
  });
});

describe("resolveClaudeAgentBin", () => {
  test("the not-installed error names the provisioned vendor path and the one-liner", () => {
    // In a checkout import.meta.dir resolution succeeds, so exercise the
    // error path indirectly: the message contract is what a compiled monadd
    // in an arbitrary repo shows the user. Assert the vendor root derives
    // from MONAD_HOME so the hint always points at the daemon's real state
    // dir.
    const home = join(tmpdir(), "monad-vendor-fallback-test");
    expect(join(monadStateDir({ MONAD_HOME: home }), "vendor")).toBe(`${home}${sep}vendor`);
  });

  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * An adapter installed under `root` with the package shape claude-agent-acp
   * has had since 0.103.0: exports hold only "." and "./package.json", so the
   * entry is reachable through the manifest's bin and not as a deep import.
   * The version is the pinned one unless given. Returns the entry's realpath;
   * compare with resolvedEntry().
   */
  function installAdapter(
    root: string,
    bin: unknown = { "claude-agent-acp": "dist/index.js" },
    version: string = CLAUDE_AGENT_ACP_VERSION,
  ): string {
    const pkgDir = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@agentclientprotocol/claude-agent-acp",
        version,
        type: "module",
        bin,
        exports: { ".": { import: "./dist/lib.js" }, "./package.json": "./package.json" },
      }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "// test stub\n");
    writeFileSync(join(pkgDir, "dist", "lib.js"), "// test stub\n");
    return realpathSync.native(join(pkgDir, "dist", "index.js"));
  }

  /**
   * A root whose node_modules holds no adapter. The empty node_modules also
   * keeps Bun's auto-install out of resolution, which would otherwise answer
   * from the global install cache when run outside `bun test`.
   */
  function rootWithoutAdapter(): string {
    const root = mkdtempSync(join(tmpdir(), "monad-no-adapter-"));
    scratch.push(root);
    mkdirSync(join(root, "node_modules"));
    return root;
  }

  /**
   * resolveClaudeAgentBin as a realpath: tmpdir() is behind the /var
   * symlink on macOS, and which spelling Bun.resolveSync returns depends on
   * how the package is linked. The native realpath also expands Windows 8.3
   * short names, which the JS one keeps as written, so both sides of a
   * comparison get the same spelling on every OS.
   */
  function resolvedEntry(env: Record<string, string | undefined>, roots: string[]): string {
    return realpathSync.native(resolveClaudeAgentBin(env, roots));
  }

  function rootWithAdapter(): { root: string; entry: string } {
    const root = rootWithoutAdapter();
    return { root, entry: installAdapter(root) };
  }

  test("searches the checkout's backends package, then the vendor tree, never the working directory", () => {
    const home = resolve("/tmp/monad-vendor-roots-test");
    expect(claudeAgentSearchRoots({ MONAD_HOME: home })).toEqual([
      join(import.meta.dir, ".."),
      join(home, "vendor"),
    ]);
  });

  test("a compiled monadd searches only the vendor tree", () => {
    // Verify finding V2-2: inside the binary import.meta.dir is /$bunfs/root,
    // and resolving from there went through the daemon's working directory.
    const home = resolve("/tmp/monad-vendor-roots-test");
    expect(claudeAgentSearchRoots({ MONAD_HOME: home }, "/$bunfs/root")).toEqual([join(home, "vendor")]);
  });

  test("a compiled monadd.exe on Windows searches only the vendor tree", () => {
    // Bun's standalone root on Windows is B:\~BUN\ (StandaloneModuleGraph
    // base_path), with B:/~BUN/ as its public spelling. A B: drive is
    // something a user can map, so it is never a search root.
    const home = resolve("/tmp/monad-vendor-roots-test");
    for (const moduleDir of ["B:\\~BUN\\root", "B:/~BUN/root", "b:\\~bun\\root"]) {
      expect([moduleDir, claudeAgentSearchRoots({ MONAD_HOME: home }, moduleDir)]).toEqual([
        moduleDir,
        [join(home, "vendor")],
      ]);
    }
  });

  test("a pinned adapter outside a root's own node_modules is never used", () => {
    // Verify finding V2-2: module resolution walked up from a root into any
    // ancestor's node_modules, so a directory monad does not control could
    // supply the adapter by declaring the pinned version.
    const outside = rootWithoutAdapter();
    installAdapter(outside);
    const home = join(outside, "monad-home");
    const vendorRoot = join(home, "vendor");
    mkdirSync(vendorRoot, { recursive: true });
    expect(() => resolveClaudeAgentBin({ MONAD_HOME: home }, [vendorRoot])).toThrow(
      "claude-agent-acp is not installed anywhere monadd can see",
    );
  });

  test("a daemon started inside a tree that carries the pinned adapter does not run it", () => {
    // Verify finding V2-2's scenario: the CLI starts monadd in the shell's
    // directory, which can be a cloned repo or a PR worktree with
    // node_modules committed.
    const tree = rootWithoutAdapter();
    installAdapter(tree);
    const inside = join(tree, "sub", "dir");
    mkdirSync(inside, { recursive: true });
    const env = { MONAD_HOME: rootWithoutAdapter() };
    const previous = process.cwd();
    process.chdir(inside);
    try {
      expect(() => resolveClaudeAgentBin(env, claudeAgentSearchRoots(env, "/$bunfs/root"))).toThrow(
        "claude-agent-acp is not installed anywhere monadd can see",
      );
      expect(resolvedEntry(env, claudeAgentSearchRoots(env)).startsWith(realpathSync.native(tree))).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });

  test("the package shape exports no deep path to the entry", () => {
    const { root } = rootWithAdapter();
    expect(() =>
      Bun.resolveSync("@agentclientprotocol/claude-agent-acp/dist/index.js", root),
    ).toThrow();
  });

  for (const [index, label] of ["checkout", "vendor tree"].entries()) {
    test(`finds the entry through bin when only the ${label} root has the adapter`, () => {
      const roots = [rootWithoutAdapter(), rootWithoutAdapter()];
      const entry = installAdapter(roots[index] as string);
      expect(resolvedEntry({ MONAD_HOME: rootWithoutAdapter() }, roots)).toBe(entry);
    });
  }

  test("an earlier root wins over a later one", () => {
    const first = rootWithAdapter();
    const second = rootWithAdapter();
    const third = rootWithAdapter();
    const env = { MONAD_HOME: rootWithoutAdapter() };
    expect(resolvedEntry(env, [first.root, second.root, third.root])).toBe(first.entry);
    expect(resolvedEntry(env, [rootWithoutAdapter(), second.root, third.root])).toBe(
      second.entry,
    );
  });

  test("a bin given as a plain string is read too", () => {
    const root = rootWithoutAdapter();
    const entry = installAdapter(root, "dist/index.js");
    expect(resolvedEntry({ MONAD_HOME: rootWithoutAdapter() }, [root])).toBe(entry);
  });

  test("a provisioned vendor tree under MONAD_HOME is resolvable", () => {
    const home = rootWithoutAdapter();
    const entry = installAdapter(join(home, "vendor"));
    const env = { MONAD_HOME: home };
    // The checkout root holds the repo's own install here, so search as a
    // compiled monadd does: the vendor root alone.
    expect(resolvedEntry(env, claudeAgentSearchRoots(env, "/$bunfs/root"))).toBe(entry);
  });

  test("no adapter under any root gives the actionable provisioning error", () => {
    const home = rootWithoutAdapter();
    const vendorRoot = join(home, "vendor");
    mkdirSync(join(vendorRoot, "node_modules"), { recursive: true });
    const roots = [rootWithoutAdapter(), rootWithoutAdapter(), vendorRoot];
    expect(() => resolveClaudeAgentBin({ MONAD_HOME: home }, roots)).toThrow(
      `claude-agent-acp is not installed anywhere monadd can see. monad setup fetches it, and so does this line (or set ${BACKEND_CMD_ENV} to a full backend command line): ${setUpCommand([`@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}`], { MONAD_HOME: home })}`,
    );
  });

  test("an adapter of another version is passed over for the pinned one in a later root", () => {
    // Verify finding V1-3: a vendor tree provisioned for an older monad
    // (decision record 0007 records 0.70.0 there) was run with no version
    // check, and its permission requests are not the shapes the policy was
    // verified against.
    const stale = rootWithoutAdapter();
    installAdapter(stale, undefined, "0.70.0");
    const pinned = rootWithAdapter();
    expect(resolvedEntry({ MONAD_HOME: rootWithoutAdapter() }, [stale, pinned.root])).toBe(
      pinned.entry,
    );
  });

  test("only other versions anywhere: refused, naming what was found and how to provision", () => {
    const home = rootWithoutAdapter();
    const vendorRoot = join(home, "vendor");
    mkdirSync(join(vendorRoot, "node_modules"), { recursive: true });
    installAdapter(vendorRoot, undefined, "0.70.0");
    const checkoutRoot = rootWithoutAdapter();
    installAdapter(checkoutRoot, "dist/index.js", "0.118.0");
    // The package directory inside the root, where monadd read it.
    const found = (root: string) => join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    expect(() =>
      resolveClaudeAgentBin({ MONAD_HOME: home }, [rootWithoutAdapter(), checkoutRoot, vendorRoot]),
    ).toThrow(
      `monadd runs only claude-agent-acp ${CLAUDE_AGENT_ACP_VERSION}, the version its permission policy and vendor session options were verified against, and found only 0.118.0 at ${found(checkoutRoot)}, 0.70.0 at ${found(vendorRoot)}. monad setup fetches the right one, and so does this line (or set ${BACKEND_CMD_ENV} to a full backend command line): ${setUpCommand([`@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}`], { MONAD_HOME: home })}`,
    );
  });

  test("the provisioning hint names the version the lockfile installed", () => {
    const manifest = Bun.resolveSync(
      "@agentclientprotocol/claude-agent-acp/package.json",
      join(import.meta.dir, "..", "src"),
    );
    const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
    expect(CLAUDE_AGENT_ACP_VERSION).toBe(version);
  });
});
