import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type { EventRecord, SessionPr } from "@aaroncx/protocol";
import {
  type BackendHooks,
  PROMPT_IN_FLIGHT_ERROR_CODE,
  type SessionBackend,
  type SessionClient,
  SessionManager,
  type SetSessionModeOptions,
} from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { toldBy } from "./fixtures/log-events.ts";

let dirs: string[] = [];
let stores: SessionStore[] = [];

function openStore(): SessionStore {
  const dir = mkdtempSync(join(tmpdir(), "monad-session-"));
  dirs.push(dir);
  const store = new SessionStore({ dbPath: join(dir, "monad.db") });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeBackend implements SessionBackend {
  hooks: BackendHooks;
  pendingTurns: Deferred<PromptResponse>[] = [];
  cancelled = false;
  closed = false;

  constructor(hooks: BackendHooks) {
    this.hooks = hooks;
  }

  prompt(_params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    const turn = deferred<PromptResponse>();
    this.pendingTurns.push(turn);
    return turn.promise;
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function makePrompt(sessionId: string): PromptRequest {
  return { sessionId, prompt: [{ type: "text", text: "hello" }] };
}

function collectorClient(events: EventRecord[]): SessionClient {
  return {
    onEvent: (event) => {
      events.push(event);
    },
    requestPermission: () =>
      Promise.resolve({ outcome: { outcome: "selected" as const, optionId: "allow" } }),
  };
}

function makeManager(env?: Record<string, string | undefined>) {
  const store = openStore();
  const backends: FakeBackend[] = [];
  const manager = new SessionManager({
    store,
    createBackend: (_record, hooks) => {
      const backend = new FakeBackend(hooks);
      backends.push(backend);
      return backend;
    },
    env,
  });
  return { store, manager, backends };
}

describe("SessionManager backend ids", () => {
  test("a session is claude-acp unless the caller names a backend", async () => {
    const { manager } = makeManager();
    const plain = await manager.create({ cwd: "/tmp/repo" });
    expect(plain.backend).toBe("claude-acp");
    const backend = "native:openai-compatible/qwen-coder@http://127.0.0.1:8080/v1";
    const native = await manager.create({ cwd: "/tmp/repo", backend });
    expect(native.backend).toBe(backend);
    expect(manager.activeBackends().map((active) => active.backend)).toEqual(["claude-acp", backend]);
  });

  test("an id that does not parse is refused before anything is stored", () => {
    const { manager, backends } = makeManager();
    for (const backend of ["later:future/x", "native:openai/m@https://h/v1", "gemini-acp", ""]) {
      expect(() => manager.createRecord({ cwd: "/tmp/repo", backend })).toThrow(/unknown backend/);
    }
    expect(manager.list()).toEqual([]);
    expect(backends).toEqual([]);
  });
});

describe("SessionManager prompt", () => {
  test("a second prompt while one is in flight returns a JSON-RPC error", async () => {
    const { manager, backends } = makeManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0]!;

    const first = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1); // Let the first prompt reach the backend.
    expect(backend.pendingTurns).toHaveLength(1);
    expect(manager.get(record.id)?.status).toBe("running");

    const rejection = await manager.prompt(record.id, makePrompt(record.id)).catch((e) => e);
    expect(rejection).toBeInstanceOf(RequestError);
    expect((rejection as RequestError).code).toBe(PROMPT_IN_FLIGHT_ERROR_CODE);

    backend.pendingTurns[0]!.resolve({ stopReason: "end_turn" });
    const response = await first;
    expect(response.stopReason).toBe("end_turn");
    expect(manager.get(record.id)?.status).toBe("idle");

    // The lock is released: a third prompt goes through.
    const third = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    backend.pendingTurns[1]!.resolve({ stopReason: "end_turn" });
    await third;
  });

  test("prompt and turn_ended land in the event log in order", async () => {
    const { store, manager, backends } = makeManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const turn = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    backends[0]!.pendingTurns[0]!.resolve({ stopReason: "end_turn" });
    await turn;

    const kinds = store.replay(record.id).map((e) => e.kind);
    expect(kinds).toEqual(["session_created", "prompt", "turn_ended"]);
    const turnEnded = store.replay(record.id).at(-1);
    expect(turnEnded?.payload).toEqual({ stopReason: "end_turn", turn: { backend: "claude-acp" } });
  });

  test("a failing backend turn appends an error event and frees the lock", async () => {
    const { store, manager, backends } = makeManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const turn = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    backends[0]!.pendingTurns[0]!.reject(new Error("vendor exploded"));
    await expect(turn).rejects.toThrow("vendor exploded");

    const kinds = store.replay(record.id).map((e) => e.kind);
    expect(kinds).toEqual(["session_created", "prompt", "error"]);
    expect(manager.get(record.id)?.status).toBe("idle");

    const retry = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    backends[0]!.pendingTurns[1]!.resolve({ stopReason: "end_turn" });
    await retry;
  });

  test("a message that the log does not take is told as a failure, and the next one goes", async () => {
    const { store, manager, backends } = makeManager();
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const append = spyOn(store, "append").mockImplementationOnce(() => {
      throw new Error("database or disk is full");
    });
    await expect(manager.prompt(id, makePrompt(id))).rejects.toThrow("database or disk is full");
    append.mockRestore();
    expect(store.replay(id).slice(1).map(({ kind, payload }) => ({ kind, payload }))).toEqual([{ kind: "error", payload: { message: "database or disk is full" } }]);
    expect([manager.get(id)?.status, backends[0]!.pendingTurns]).toEqual(["idle", []]);

    const next = manager.prompt(id, makePrompt(id));
    await Bun.sleep(1);
    backends[0]!.pendingTurns[0]!.resolve({ stopReason: "end_turn" });
    await next;
  });
});

describe("SessionManager fan-out", () => {
  test("updates from the backend reach every subscriber and the log", async () => {
    const { store, manager, backends } = makeManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const seenByA: EventRecord[] = [];
    const seenByB: EventRecord[] = [];
    manager.attach(record.id, collectorClient(seenByA));
    manager.attach(record.id, collectorClient(seenByB));

    const update = {
      sessionId: record.id,
      update: { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: "hi" } },
    };
    backends[0]!.hooks.onUpdate(update);

    expect(seenByA).toHaveLength(1);
    expect(seenByA[0]?.kind).toBe("update");
    expect(seenByA[0]?.payload).toEqual(update);
    expect(seenByB).toHaveLength(1);
    expect(store.replay(record.id).at(-1)?.payload).toEqual(update);
  });

  test("attach replays the full log and detach stops the fan-out", async () => {
    const { manager, backends } = makeManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    backends[0]!.hooks.onUpdate({
      sessionId: record.id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before" } },
    });

    const seen: EventRecord[] = [];
    const client = collectorClient(seen);
    const { events } = manager.attach(record.id, client);
    expect(events.map((e) => e.kind)).toEqual(["session_created", "update"]);

    manager.detach(record.id, client);
    backends[0]!.hooks.onUpdate({
      sessionId: record.id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } },
    });
    expect(seen).toHaveLength(0);
  });
});

describe("a vendor mode the session does not allow", () => {
  /** A backend whose vendor mode monad can set, or that refuses to. */
  class ModalBackend extends FakeBackend {
    modesSet: string[] = [];
    refuse = false;

    async setSessionMode(mode: string): Promise<string | undefined> {
      this.modesSet.push(mode);
      if (this.refuse) {
        throw new Error("vendor refused");
      }
      return undefined;
    }
  }

  function makeModalManager(store: SessionStore = openStore()) {
    const backends: ModalBackend[] = [];
    const manager = new SessionManager({
      store,
      createBackend: (_record, hooks) => {
        const backend = new ModalBackend(hooks);
        backends.push(backend);
        return backend;
      },
    });
    return { store, manager, backends };
  }

  function errorPayloads(events: EventRecord[]): Array<{ message: string; reportedModeId?: string; notice?: boolean }> {
    return events
      .filter((event) => event.kind === "error")
      .map((event) => event.payload as { message: string; reportedModeId?: string; notice?: boolean });
  }

  test("monad sets the session's own mode again and says so", async () => {
    const { store, manager, backends } = makeModalManager();
    const record = await manager.create({ cwd: "/tmp/repo", mode: "review", trust: "untrusted" });
    const backend = backends[0]!;

    backend.hooks.onVendorModeChange("default");
    await Bun.sleep(1);
    expect(backend.modesSet).toEqual(["review"]);
    expect(errorPayloads(store.replay(record.id))).toEqual([
      {
        message: `the vendor switched this session to its "default" mode, which monad's review mode does not allow; monad set the session's mode again`,
        reportedModeId: "default",
        notice: true,
      },
    ]);
    expect(backend.closed).toBe(false);
    expect(manager.activeBackends()).toHaveLength(1);
  });

  test("when that fails the backend is stopped, and the next prompt starts a new one", async () => {
    const { store, manager, backends } = makeModalManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0]!;
    backend.refuse = true;

    backend.hooks.onVendorModeChange("auto");
    await Bun.sleep(1);
    expect(backend.closed).toBe(true);
    expect(manager.activeBackends()).toEqual([]);
    const [payload] = errorPayloads(store.replay(record.id));
    expect(payload?.reportedModeId).toBe("auto");
    expect(payload?.message).toContain(
      "setting its mode again failed, so the session's vendor process was stopped: vendor refused",
    );

    const turn = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    expect(backends).toHaveLength(2);
    backends[1]!.pendingTurns[0]!.resolve({ stopReason: "end_turn" });
    expect((await turn).stopReason).toBe("end_turn");
  });

  const SET_AGAIN = `the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow; monad set the session's mode again`;
  const STOPPED = `the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow, after monad had already set the session's mode again 2 times in this turn, so the session's vendor process was stopped`;

  test("past two in one turn, the backend is stopped with one error event instead", async () => {
    // Verify finding FX-5: a vendor that leaves the mode after every
    // set_mode made monad set it again forever.
    const { store, manager, backends } = makeModalManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0]!;

    for (let report = 0; report < 5; report += 1) {
      backend.hooks.onVendorModeChange("auto");
      await Bun.sleep(1);
    }
    expect(backend.modesSet).toEqual(["interactive", "interactive"]);
    expect(backend.closed).toBe(true);
    expect(manager.activeBackends()).toEqual([]);
    expect(errorPayloads(store.replay(record.id))).toEqual([
      { message: SET_AGAIN, reportedModeId: "auto", notice: true },
      { message: SET_AGAIN, reportedModeId: "auto", notice: true },
      { message: STOPPED, reportedModeId: "auto" },
    ]);

    // The next prompt starts a backend of its own, with a count of its own.
    const turn = manager.prompt(record.id, makePrompt(record.id));
    await Bun.sleep(1);
    expect(backends).toHaveLength(2);
    backends[1]!.hooks.onVendorModeChange("auto");
    await Bun.sleep(1);
    expect(backends[1]!.modesSet).toEqual(["interactive"]);
    backends[1]!.pendingTurns[0]!.resolve({ stopReason: "end_turn" });
    expect((await turn).stopReason).toBe("end_turn");
  });

  test("a mode the vendor still reports when monad sets it again is answered after that event", async () => {
    // Verify finding F3-2: the backend raised that report through
    // onVendorModeChange from inside its own set_mode, so the nested answer
    // logged the stop before the outer one logged that it set the mode
    // again: set again, stopped, set again.
    class StillReportingBackend extends ModalBackend {
      override async setSessionMode(mode: string, options?: SetSessionModeOptions): Promise<string | undefined> {
        await super.setSessionMode(mode);
        // The vendor's last report, during every set_mode monad sends to put
        // the session back, still names the mode being left.
        return options?.leavingVendorModeId;
      }
    }
    const store = openStore();
    const backends: StillReportingBackend[] = [];
    const manager = new SessionManager({
      store,
      createBackend: (_record, hooks) => {
        const backend = new StillReportingBackend(hooks);
        backends.push(backend);
        return backend;
      },
    });
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0]!;

    backend.hooks.onVendorModeChange("auto");
    await Bun.sleep(5);
    expect(backend.modesSet).toEqual(["interactive", "interactive"]);
    expect(backend.closed).toBe(true);
    expect(manager.activeBackends()).toEqual([]);
    expect(errorPayloads(store.replay(record.id))).toEqual([
      { message: SET_AGAIN, reportedModeId: "auto", notice: true },
      { message: SET_AGAIN, reportedModeId: "auto", notice: true },
      { message: STOPPED, reportedModeId: "auto" },
    ]);
  });

  test("the count starts again with every turn", async () => {
    const { store, manager, backends } = makeModalManager();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0]!;

    for (let turn = 0; turn < 3; turn += 1) {
      const running = manager.prompt(record.id, makePrompt(record.id));
      await Bun.sleep(1);
      for (let report = 0; report < 2; report += 1) {
        backend.hooks.onVendorModeChange("auto");
        await Bun.sleep(1);
      }
      backend.pendingTurns[turn]!.resolve({ stopReason: "end_turn" });
      await running;
    }
    expect(backend.modesSet).toHaveLength(6);
    expect(backend.closed).toBe(false);
    expect(errorPayloads(store.replay(record.id)).map(toldBy)).toEqual(
      Array(6).fill(`notice: ${SET_AGAIN}`),
    );
  });

  /** A store that cannot write the event saying why a backend is stopped. */
  class StopReasonFailingStore extends SessionStore {
    append(sessionId: string, kind: EventRecord["kind"], payload: unknown): EventRecord {
      const message = (payload as { message?: unknown } | null)?.message;
      if (kind === "error" && String(message).includes("vendor process was stopped")) {
        throw new Error("database or disk is full");
      }
      return super.append(sessionId, kind, payload);
    }
  }

  test("the backend is stopped even when the reason cannot be written", async () => {
    // Verify finding V2-1: the stop waited on that event, so a full disk
    // left the vendor running in a mode monad does not allow.
    const cases = [
      {
        stop: "past the cap",
        refuse: false,
        reports: 3,
        modesSet: ["interactive", "interactive"],
        logged: [`notice: ${SET_AGAIN}`, `notice: ${SET_AGAIN}`],
      },
      { stop: "a failed set_mode", refuse: true, reports: 1, modesSet: ["interactive"], logged: [] },
    ];
    for (const { stop, refuse, reports, modesSet, logged } of cases) {
      const dir = mkdtempSync(join(tmpdir(), "monad-session-"));
      dirs.push(dir);
      const store = new StopReasonFailingStore({ dbPath: join(dir, "monad.db") });
      stores.push(store);
      const { manager, backends } = makeModalManager(store);
      const record = await manager.create({ cwd: "/tmp/repo" });
      const backend = backends[0]!;
      backend.refuse = refuse;

      const daemonLog = spyOn(console, "error").mockImplementation(() => {});
      try {
        for (let report = 0; report < reports; report += 1) {
          backend.hooks.onVendorModeChange("auto");
          await Bun.sleep(1);
        }
        expect([stop, daemonLog.mock.calls.map(([line]) => String(line))]).toEqual([
          stop,
          [expect.stringContaining("database or disk is full")],
        ]);
      } finally {
        daemonLog.mockRestore();
      }
      expect([stop, backend.modesSet]).toEqual([stop, modesSet]);
      expect([stop, backend.closed]).toEqual([stop, true]);
      expect([stop, manager.activeBackends()]).toEqual([stop, []]);
      const messages = errorPayloads(store.replay(record.id)).map(toldBy);
      expect([stop, messages]).toEqual([stop, logged]);
    }
  });

  test("a failed mode switch says why before the running turn's failure, and stops even when it cannot say", async () => {
    // Same order as the two stops above (V1-4, V2-1), for setMode: it
    // stopped the backend first, so the turn the stop ends logged "ACP
    // connection closed" before the reason the vendor process was stopped.
    class ClosingBackend extends ModalBackend {
      override async close(): Promise<void> {
        // Like the real backend: closing the connection fails the turn in
        // flight at once, before the vendor process has exited.
        for (const turn of this.pendingTurns) {
          turn.reject(new Error("ACP connection closed"));
        }
        await Bun.sleep(1);
        await super.close();
      }
    }
    const switchFailed =
      "switching to fix failed, so the session's vendor process was stopped and it stays in interactive mode: vendor refused";
    const cases = [
      { label: "the reason is written", failing: false, rejects: "vendor refused", logged: [switchFailed] },
      { label: "the reason cannot be written", failing: true, rejects: "database or disk is full", logged: [] },
    ];
    for (const { label, failing, rejects, logged } of cases) {
      const dir = mkdtempSync(join(tmpdir(), "monad-session-"));
      dirs.push(dir);
      const store = failing
        ? new StopReasonFailingStore({ dbPath: join(dir, "monad.db") })
        : new SessionStore({ dbPath: join(dir, "monad.db") });
      stores.push(store);
      const backends: ClosingBackend[] = [];
      const manager = new SessionManager({
        store,
        createBackend: (_record, hooks) => {
          const backend = new ClosingBackend(hooks);
          backends.push(backend);
          return backend;
        },
      });
      const record = await manager.create({ cwd: "/tmp/repo" });
      const backend = backends[0]!;
      const turn = manager.prompt(record.id, makePrompt(record.id)).catch((error: Error) => error.message);
      await Bun.sleep(1);
      backend.refuse = true;

      const switched = await manager.setMode(record.id, "fix").catch((error: Error) => error.message);
      expect([label, switched, await turn]).toEqual([label, rejects, "ACP connection closed"]);
      expect([label, backend.closed, manager.activeBackends()]).toEqual([label, true, []]);
      // Whoever was told that it failed must not have the next message change files unasked.
      expect([label, manager.get(record.id)?.mode]).toEqual([label, "interactive"]);
      const messages = errorPayloads(store.replay(record.id)).map(toldBy);
      expect([label, messages]).toEqual([label, [...logged, "ACP connection closed"]]);
    }
  });

  test("a message goes to a vendor session that was opened again, when the one before no longer has the right options", async () => {
    const opened: Array<ModalBackend & { stale?: boolean }> = [];
    const asked: string[] = [];
    const manager = new SessionManager({
      store: openStore(),
      createBackend: (_record, hooks) => {
        const backend: (typeof opened)[number] = new ModalBackend(hooks);
        const needsReopenFor = (mode: string) => {
          asked.push(mode);
          return backend.stale === true;
        };
        opened.push(Object.assign(backend, { needsReopenFor }));
        return backend;
      },
    });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const say = async (to: number) => {
      const turn = manager.prompt(id, makePrompt(id));
      while (!opened[to]?.pendingTurns.length) {
        await Bun.sleep(1);
      }
      opened[to].pendingTurns.pop()?.resolve({ stopReason: "end_turn" });
      await turn;
    };
    await say(0);
    await say(0);
    Object.assign(opened[0] as ModalBackend, { stale: true });
    await say(1);
    expect([opened.map(({ closed }) => closed), asked]).toEqual([[true, false], ["interactive", "interactive", "interactive"]]);
  });

  test("a second switch of the mode is refused while one runs, and when that one fails the mode is the one from before", async () => {
    const held = deferred<string | undefined>();
    class HeldBackend extends ModalBackend {
      override async setSessionMode(mode: string): Promise<string | undefined> {
        this.modesSet.push(mode);
        return await held.promise;
      }
    }
    let backend: HeldBackend | undefined;
    const manager = new SessionManager({
      store: openStore(),
      createBackend: (_record, hooks) => {
        backend = new HeldBackend(hooks);
        return backend;
      },
    });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const fix = manager.setMode(id, "fix").catch((error: Error) => error.message);
    while (backend?.modesSet.length === 0) {
      await Bun.sleep(1);
    }
    const second = await manager.setMode(id, "review").catch((error: Error) => error.message);
    held.reject(new Error("vendor refused"));
    expect(second).toBe(`cannot switch session ${id} to review while another switch of its mode is running: try again when that one has ended`);
    expect([await fix, manager.get(id)?.mode, backend?.modesSet]).toEqual(["vendor refused", "interactive", ["fix"]]);
    // It holds up no later one.
    expect((await manager.setMode(id, "review")).mode).toBe("review");
  });

  test("a message in the moment of a switch to fix finds no session that is in fix mode while its vendor is not", async () => {
    const opened: Array<{ mode: string; backend: ModalBackend }> = [];
    const manager = new SessionManager({
      store: openStore(),
      createBackend: ({ mode }, hooks) => {
        const backend = new ModalBackend(hooks);
        opened.push({ mode, backend });
        return backend;
      },
    });
    const { id } = manager.createRecord({ cwd: "/tmp/repo", mode: "review", trust: "trusted" });
    const switched = manager.setMode(id, "fix");
    const turn = manager.prompt(id, makePrompt(id));
    await switched;
    expect(opened.map(({ mode, backend }) => backend.modesSet.at(-1) ?? mode)).toEqual(["fix"]);
    expect(manager.get(id)?.mode).toBe("fix");
    while (opened[0]?.backend.pendingTurns.length === 0) {
      await Bun.sleep(1);
    }
    opened[0]?.backend.pendingTurns[0]?.resolve({ stopReason: "end_turn" });
    await turn;
  });

  test("a stop while a mode switch and monad's own set_mode both run is logged once, by whichever stopped the backend", async () => {
    // Verify finding R4-2: a review session's vendor left plan mode during a
    // turn, and while monad's set_mode to put it back was in flight, the
    // user switched the session to fix in place. When one of the two failed
    // and stopped the backend, the other then failed on the closed
    // connection and logged a second reason, after the turn's own failure.
    class HeldModeBackend extends ModalBackend {
      heldModes: Deferred<string | undefined>[] = [];

      override async setSessionMode(mode: string): Promise<string | undefined> {
        this.modesSet.push(mode);
        const held = deferred<string | undefined>();
        this.heldModes.push(held);
        return await held.promise;
      }

      override async close(): Promise<void> {
        // Like the real backend: closing the connection fails the turn in
        // flight at once, before the vendor process has exited.
        for (const turn of this.pendingTurns) {
          turn.reject(new Error("ACP connection closed"));
        }
        await Bun.sleep(1);
        await super.close();
      }
    }
    const switchFailed = "switching to fix failed, so the session's vendor process was stopped and it stays in review mode: vendor refused";
    const restoreFailed = `the vendor switched this session to its "default" mode, which monad's review mode does not allow, and setting its mode again failed, so the session's vendor process was stopped: vendor refused`;
    // heldModes[0] is monad setting review's mode again, heldModes[1] the
    // switch to fix. One is refused; settleOther settles the other afterwards.
    const cases: Array<{
      label: string;
      refused: number;
      settleOther: (held: Deferred<string | undefined>) => void;
      switched: string;
      logged: string[];
    }> = [
      {
        label: "the switch is refused, then monad's set_mode fails on the closed connection",
        refused: 1,
        settleOther: (held) => held.reject(new Error("ACP connection closed")),
        switched: "vendor refused",
        logged: [switchFailed, "ACP connection closed"],
      },
      {
        label: "monad's set_mode is refused, then the switch fails on the closed connection",
        refused: 0,
        settleOther: (held) => held.reject(new Error("ACP connection closed")),
        switched: "ACP connection closed",
        logged: [restoreFailed, "ACP connection closed"],
      },
      {
        // A backend whose close does not fail what is in flight.
        label: "the switch is refused, then monad's set_mode succeeds on the stopped backend",
        refused: 1,
        settleOther: (held) => held.resolve(undefined),
        switched: "vendor refused",
        logged: [switchFailed, "ACP connection closed"],
      },
    ];
    for (const { label, refused, settleOther, switched, logged } of cases) {
      const store = openStore();
      const backends: HeldModeBackend[] = [];
      const manager = new SessionManager({
        store,
        createBackend: (_record, hooks) => {
          const backend = new HeldModeBackend(hooks);
          backends.push(backend);
          return backend;
        },
      });
      const record = await manager.create({ cwd: "/tmp/repo", mode: "review", trust: "untrusted" });
      const backend = backends[0]!;
      const turn = manager.prompt(record.id, makePrompt(record.id)).catch((error: Error) => error.message);
      await Bun.sleep(1);
      backend.hooks.onVendorModeChange("default");
      await Bun.sleep(1);
      const switching = manager.setMode(record.id, "fix").then(
        () => "switched",
        (error: Error) => error.message,
      );
      await Bun.sleep(1);
      expect([label, backend.modesSet]).toEqual([label, ["review", "fix"]]);

      backend.heldModes[refused]!.reject(new Error("vendor refused"));
      expect([label, await turn]).toEqual([label, "ACP connection closed"]);
      settleOther(backend.heldModes[1 - refused]!);
      expect([label, await switching]).toEqual([label, switched]);
      await Bun.sleep(5);
      expect([label, backend.closed, manager.activeBackends()]).toEqual([label, true, []]);
      const messages = errorPayloads(store.replay(record.id)).map(toldBy);
      expect([label, messages]).toEqual([label, logged]);
    }
  });

  test("closing the session or stopping the daemon while monad sets the mode adds no reason of its own", async () => {
    // Verify finding R5-1: close and shutdown keep the backend in the live
    // map while it closes, so monad's set_mode for a vendor switch, or an
    // in-place switch, that then failed on the closed connection logged that
    // it had stopped the vendor process, after the turn's own failure.
    class ClosingHeldBackend extends ModalBackend {
      heldModes: Deferred<string | undefined>[] = [];
      /** Like the real connection: closing it fails every request in flight. */
      closeFailsModes = true;
      /** Resolved once it begins to close: a shutdown cancels the running turn first. */
      closing = deferred<void>();

      override async setSessionMode(mode: string): Promise<string | undefined> {
        this.modesSet.push(mode);
        const held = deferred<string | undefined>();
        this.heldModes.push(held);
        return await held.promise;
      }

      override async close(): Promise<void> {
        this.closing.resolve();
        for (const turn of this.pendingTurns) {
          turn.reject(new Error("ACP connection closed"));
        }
        if (this.closeFailsModes) {
          for (const held of this.heldModes) {
            held.reject(new Error("ACP connection closed"));
          }
        }
        // The vendor process takes a while to exit after that.
        await Bun.sleep(5);
        await super.close();
      }
    }
    const stops = [
      {
        stop: "close",
        run: (manager: SessionManager, id: string) => manager.close(id),
        logged: ["ACP connection closed", "closed"],
      },
      { stop: "shutdown", run: (manager: SessionManager) => manager.shutdown(), logged: ["ACP connection closed"] },
    ];
    const inFlight: Array<{
      label: string;
      closeFailsModes: boolean;
      /** Puts something in flight before the stop; returns the switch's outcome, if it starts one. */
      before: (manager: SessionManager, id: string, backend: ClosingHeldBackend) => Promise<string> | undefined;
      /** Runs after the stop has begun and before it ends. */
      during: (backend: ClosingHeldBackend) => void;
      modesSet: string[];
      switched?: string;
    }> = [
      {
        label: "monad's set_mode fails on the closed connection",
        closeFailsModes: true,
        before: (_manager, _id, backend) => {
          backend.hooks.onVendorModeChange("default");
          return undefined;
        },
        during: () => {},
        modesSet: ["review"],
      },
      {
        label: "monad's set_mode succeeds while the backend closes",
        closeFailsModes: false,
        before: (_manager, _id, backend) => {
          backend.hooks.onVendorModeChange("default");
          return undefined;
        },
        during: (backend) => backend.heldModes[0]!.resolve(undefined),
        modesSet: ["review"],
      },
      {
        label: "the vendor's report arrives while the backend closes",
        closeFailsModes: true,
        before: () => undefined,
        during: (backend) => backend.hooks.onVendorModeChange("default"),
        modesSet: [],
      },
      {
        label: "an in-place switch fails on the closed connection",
        closeFailsModes: true,
        before: (manager, id) =>
          manager.setMode(id, "fix").then(
            () => "switched",
            (error: Error) => error.message,
          ),
        during: () => {},
        modesSet: ["fix"],
        switched: "ACP connection closed",
      },
    ];
    for (const { stop, run, logged } of stops) {
      for (const { label, closeFailsModes, before, during, modesSet, switched } of inFlight) {
        const at = `${stop}: ${label}`;
        const store = openStore();
        const backends: ClosingHeldBackend[] = [];
        const manager = new SessionManager({
          store,
          createBackend: (_record, hooks) => {
            const backend = new ClosingHeldBackend(hooks);
            backends.push(backend);
            return backend;
          },
        });
        const record = await manager.create({ cwd: "/tmp/repo", mode: "review", trust: "untrusted" });
        const backend = backends[0]!;
        backend.closeFailsModes = closeFailsModes;
        const turn = manager.prompt(record.id, makePrompt(record.id)).catch((error: Error) => error.message);
        await Bun.sleep(1);
        const switching = before(manager, record.id, backend);
        await Bun.sleep(1);

        const stopped = run(manager, record.id);
        await backend.closing.promise;
        during(backend);
        await stopped;
        expect([at, await turn, await switching]).toEqual([at, "ACP connection closed", switched]);
        await Bun.sleep(5);
        expect([at, backend.modesSet, backend.closed, manager.activeBackends()]).toEqual([at, modesSet, true, []]);
        const messages = store
          .replay(record.id)
          .filter((event) => event.kind === "error" || event.kind === "closed")
          .map((event) => (event.kind === "closed" ? "closed" : (event.payload as { message: string }).message));
        expect([at, messages]).toEqual([at, logged]);
      }
    }
  });

  test("a backend whose close fails is still the live one, and monad still answers its vendor", async () => {
    // Closing a backend takes it out of the answer while it closes. A close
    // that fails leaves it in the session, running for all monad knows, so
    // a mode its vendor leaves for must still be set again.
    class UnclosableBackend extends ModalBackend {
      override async close(): Promise<void> {
        throw new Error("cannot stop");
      }
    }
    const stops = [
      { stop: "close", run: (manager: SessionManager, id: string) => manager.close(id) },
      { stop: "shutdown", run: (manager: SessionManager) => manager.shutdown() },
    ];
    for (const { stop, run } of stops) {
      const store = openStore();
      const backends: UnclosableBackend[] = [];
      const manager = new SessionManager({
        store,
        createBackend: (_record, hooks) => {
          const backend = new UnclosableBackend(hooks);
          backends.push(backend);
          return backend;
        },
      });
      const record = await manager.create({ cwd: "/tmp/repo", mode: "review", trust: "untrusted" });
      const backend = backends[0]!;

      const stopped = await run(manager, record.id).then(
        () => "stopped",
        (error: Error) => error.message,
      );
      backend.hooks.onVendorModeChange("default");
      await Bun.sleep(1);
      expect([stop, stopped, backend.modesSet, manager.activeBackends()]).toEqual([
        stop,
        "cannot stop",
        ["review"],
        [{ sessionId: record.id, backend: "claude-acp" }],
      ]);
      expect([stop, errorPayloads(store.replay(record.id))]).toEqual([
        stop,
        [
          {
            message: `the vendor switched this session to its "default" mode, which monad's review mode does not allow; monad set the session's mode again`,
            reportedModeId: "default",
            notice: true,
          },
        ],
      ]);
    }
  });

  test("a backend a mode switch replaced while monad waited for it to start gets nothing from monad's answer", async () => {
    // The same gap at restoreVendorMode's other wait. Reports raised while
    // the backend was starting resumed after a switch that opens the vendor
    // session again had stopped it and started another: monad set the mode
    // on the stopped backend twice, and the third report logged that monad
    // had stopped it.
    class ReopeningBackend extends ModalBackend {
      needsReopenFor(mode: string): boolean {
        return mode === "review";
      }
    }
    const store = openStore();
    const backends: ReopeningBackend[] = [];
    const firstStart = deferred<void>();
    const manager = new SessionManager({
      store,
      createBackend: async (_record, hooks) => {
        const backend = new ReopeningBackend(hooks);
        backends.push(backend);
        if (backends.length === 1) {
          await firstStart.promise;
        }
        return backend;
      },
    });
    const record = manager.createRecord({ cwd: "/tmp/repo" });
    const activated = manager.activate(record.id);
    await Bun.sleep(1);
    const first = backends[0]!;
    // The switch waits for the starting backend first, then the reports do.
    const switched = manager.setMode(record.id, "review");
    for (let report = 0; report < 3; report += 1) {
      first.hooks.onVendorModeChange("auto");
    }
    firstStart.resolve();
    await activated;
    expect((await switched).mode).toBe("review");
    await Bun.sleep(5);

    expect(first.modesSet).toEqual([]);
    expect(first.closed).toBe(true);
    expect(backends).toHaveLength(2);
    expect(manager.activeBackends()).toHaveLength(1);
    expect(backends[1]!.closed).toBe(false);
    expect(errorPayloads(store.replay(record.id))).toEqual([]);
  });

  /** A store whose record read can be made to fail, and that cannot write "set again". */
  class AnsweringFailsStore extends SessionStore {
    failGet = false;

    override get(id: string) {
      if (this.failGet) {
        throw new Error("database is locked");
      }
      return super.get(id);
    }

    override append(sessionId: string, kind: EventRecord["kind"], payload: unknown): EventRecord {
      const message = (payload as { message?: unknown } | null)?.message;
      if (kind === "error" && String(message).includes("monad set the session's mode again")) {
        throw new Error("database or disk is full");
      }
      return super.append(sessionId, kind, payload);
    }
  }

  test("a store that fails while monad answers the vendor's switch never leaves the vendor in that mode", async () => {
    // A failed read of the record before setting the mode again returned
    // with only a daemon log line, leaving the vendor in the mode it
    // switched to. A failed write of "set again" after a set_mode that took
    // was logged as a failed set_mode.
    const cases = [
      { label: "the record cannot be read", failGet: true, modesSet: [], daemonLog: "database is locked" },
      {
        label: "setting the mode again cannot be written",
        failGet: false,
        modesSet: ["interactive"],
        daemonLog: "database or disk is full",
      },
    ];
    for (const { label, failGet, modesSet, daemonLog } of cases) {
      const dir = mkdtempSync(join(tmpdir(), "monad-session-"));
      dirs.push(dir);
      const store = new AnsweringFailsStore({ dbPath: join(dir, "monad.db") });
      stores.push(store);
      const { manager, backends } = makeModalManager(store);
      const record = await manager.create({ cwd: "/tmp/repo" });
      const backend = backends[0]!;

      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        store.failGet = failGet;
        backend.hooks.onVendorModeChange("auto");
        await Bun.sleep(5);
        store.failGet = false;
        expect([label, log.mock.calls.map(([line]) => String(line))]).toEqual([
          label,
          [expect.stringContaining(daemonLog)],
        ]);
      } finally {
        store.failGet = false;
        log.mockRestore();
      }
      expect([label, backend.modesSet, backend.closed, manager.activeBackends()]).toEqual([
        label,
        modesSet,
        true,
        [],
      ]);
      // Nothing in the log says a set_mode failed: none did.
      expect([label, errorPayloads(store.replay(record.id))]).toEqual([label, []]);
    }
  });
});

/**
 * Decision record 0009: a session whose caller names no trust level is
 * trusted only in a directory monad does not already know holds someone
 * else's code. acp-agent.ts session/new (a `monad run`, or an editor through
 * `monad acp-stdio`) creates sessions exactly this way.
 */
describe("the trust level of a session created without one", () => {
  const PR: SessionPr = {
    repo: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
    headSha: "1111111111111111111111111111111111111111",
    baseRef: "main",
    baseSha: "2222222222222222222222222222222222222222",
    title: "a pull request",
  };

  /** A scratch MONAD_HOME and a manager whose worktrees root lives under it. */
  function managerWithHome() {
    const home = mkdtempSync(join(tmpdir(), "monad-trust-home-"));
    dirs.push(home);
    return { home, ...makeManager({ MONAD_HOME: home }) };
  }

  function scratchDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  test("an interactive session in a plain directory is trusted", async () => {
    const { manager } = managerWithHome();
    const record = await manager.create({ cwd: scratchDir("monad-trust-plain-") });
    expect(record.trust).toBe("trusted");
  });

  test("a session inside monad's worktrees root is untrusted, existing or not", async () => {
    const { home, manager } = managerWithHome();
    const worktree = join(home, "worktrees", "0123456789ab", "session-one");
    mkdirSync(worktree, { recursive: true });
    expect((await manager.create({ cwd: worktree })).trust).toBe("untrusted");
    expect((await manager.create({ cwd: join(worktree, "src") })).trust).toBe("untrusted");
    // Nothing under the root exists yet for this one.
    const missing = join(home, "worktrees", "fedcba987654", "session-two", "deep");
    expect((await manager.create({ cwd: missing })).trust).toBe("untrusted");
  });

  test("a symlink into the worktrees root counts as the worktree", async () => {
    const { home, manager } = managerWithHome();
    const worktree = join(home, "worktrees", "0123456789ab", "session-one");
    mkdirSync(worktree, { recursive: true });
    const link = join(scratchDir("monad-trust-link-"), "looks-like-my-repo");
    symlinkSync(worktree, link);
    expect((await manager.create({ cwd: link })).trust).toBe("untrusted");
    expect((await manager.create({ cwd: join(link, "not-yet") })).trust).toBe("untrusted");
  });

  test("a cwd that is relative or has a . or .. segment is never trusted by default", async () => {
    const { home, manager } = managerWithHome();
    const worktree = join(home, "worktrees", "0123456789ab", "session-one");
    mkdirSync(join(worktree, "src"), { recursive: true });
    // Verify finding FX-2: a symlink into a worktree subdirectory, then up
    // one. Resolved lexically first, the path is the directory beside the
    // link; a POSIX kernel follows the link first and puts the vendor in the
    // worktree itself.
    const link = join(scratchDir("monad-trust-dotdot-"), "link");
    symlinkSync(join(worktree, "src"), link);
    const cwd = `${link}/..`;
    // Asked on POSIX only: Win32 takes ".." out of the path text before it
    // opens anything, so there the vendor starts beside the link. The
    // spelling is untrusted on every OS all the same.
    if (process.platform !== "win32") {
      const kernelCwd = Bun.spawnSync(["/bin/pwd", "-P"], { cwd }).stdout.toString().trim();
      expect(kernelCwd).toBe(realpathSync(worktree));
    }
    expect((await manager.create({ cwd })).trust).toBe("untrusted");

    // A plain directory is trusted spelled plainly, and not spelled oddly.
    const plain = scratchDir("monad-trust-plain-");
    expect((await manager.create({ cwd: plain })).trust).toBe("trusted");
    for (const spelled of [`${plain}/.`, `${plain}/sub/..`, "relative/dir", "."]) {
      expect([spelled, (await manager.create({ cwd: spelled })).trust]).toEqual([spelled, "untrusted"]);
    }
  });

  test("the cwd of a stored session with a pull request, or inside it, is untrusted", async () => {
    const { manager } = managerWithHome();
    const prTree = scratchDir("monad-trust-pr-");
    // Trusted, but it carries a PR: the directory holds the PR's head.
    manager.createRecord({ cwd: prTree, mode: "review", trust: "trusted", pr: PR });
    expect((await manager.create({ cwd: prTree })).trust).toBe("untrusted");
    expect((await manager.create({ cwd: join(prTree, "nested", "dir") })).trust).toBe("untrusted");
    // A symlink to it resolves to it.
    const link = join(scratchDir("monad-trust-link-"), "alias");
    symlinkSync(prTree, link);
    expect((await manager.create({ cwd: link })).trust).toBe("untrusted");
  });

  test("a session made untrusted by a pull request or the root still counts once switched to fix", async () => {
    const { home, manager } = managerWithHome();
    const prTree = scratchDir("monad-trust-pr-");
    manager.createRecord({ cwd: prTree, mode: "review", trust: "trusted", pr: PR });
    const worktree = join(home, "worktrees", "0123456789ab", "session-one");
    mkdirSync(worktree, { recursive: true });
    for (const cwd of [prTree, worktree]) {
      const inside = await manager.create({ cwd });
      expect(inside.trust).toBe("untrusted");
      await manager.setMode(inside.id, "fix");
      await manager.close(inside.id);
      expect((await manager.create({ cwd })).trust).toBe("untrusted");
    }
  });

  test("a stored session without a pull request never counts on its trust alone", async () => {
    // Verify finding V1-2: a session untrusted only because its cwd was
    // spelled with a "." segment, once switched to fix or review, made the
    // real directory, and everything under it, untrusted for good.
    const home = scratchDir("monad-trust-home-");
    const dbPath = join(home, "monad.db");
    const store = new SessionStore({ dbPath });
    stores.push(store);
    const manager = new SessionManager({
      store,
      createBackend: (_record, hooks) => new FakeBackend(hooks),
      env: { MONAD_HOME: home },
    });
    const dotted = scratchDir("monad-trust-dotted-");
    const odd = await manager.create({ cwd: `${dotted}/.` });
    expect(odd.trust).toBe("untrusted");
    await manager.setMode(odd.id, "fix");
    await manager.close(odd.id);

    // An M2 `monad run` switched to fix before the trust field existed: no
    // trust value, which reads back untrusted, and no pull request.
    const legacy = scratchDir("monad-trust-legacy-fix-");
    const legacyRun = manager.createRecord({ cwd: legacy, mode: "fix", trust: "trusted" });
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL WHERE id = ?").run(legacyRun.id);
    db.close();
    expect(store.get(legacyRun.id)?.trust).toBe("untrusted");

    // A review row a caller named untrusted without recording a pull request.
    const named = scratchDir("monad-trust-named-");
    manager.createRecord({ cwd: named, mode: "review", trust: "untrusted" });

    for (const repo of [dotted, legacy, named]) {
      expect([repo, (await manager.create({ cwd: repo })).trust]).toEqual([repo, "trusted"]);
      const nested = join(repo, "packages", "x");
      expect([nested, (await manager.create({ cwd: nested })).trust]).toEqual([nested, "trusted"]);
    }
  });

  test("a pre-trust interactive row does not make its directory untrusted", async () => {
    // Verify finding FX-3: every M1 and M2 row has no trust value, which
    // reads back untrusted. Counted, one old `monad run` in a repository (or
    // one closed session in a home directory) made it, and everything under
    // it, untrusted for good.
    const home = scratchDir("monad-trust-home-");
    const dbPath = join(home, "monad.db");
    const store = new SessionStore({ dbPath });
    stores.push(store);
    const manager = new SessionManager({
      store,
      createBackend: (_record, hooks) => new FakeBackend(hooks),
      env: { MONAD_HOME: home },
    });
    const userHome = scratchDir("monad-trust-user-");
    const repo = join(userHome, "Developer", "repo");
    mkdirSync(repo, { recursive: true });
    const inRepo = manager.createRecord({ cwd: repo, mode: "interactive", trust: "trusted" });
    const inHome = manager.createRecord({ cwd: userHome, mode: "interactive", trust: "trusted" });
    store.setStatus(inHome.id, "closed");
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL").run();
    db.close();
    expect(store.get(inRepo.id)?.trust).toBe("untrusted");

    expect((await manager.create({ cwd: repo })).trust).toBe("trusted");
    expect((await manager.create({ cwd: join(repo, "packages", "x") })).trust).toBe("trusted");
  });

  test("a `monad run` switched to fix keeps its repository trusted", async () => {
    const { manager } = managerWithHome();
    const repo = scratchDir("monad-trust-own-");
    const run = await manager.create({ cwd: repo });
    expect(run.trust).toBe("trusted");
    await manager.setMode(run.id, "fix");
    expect((await manager.create({ cwd: repo })).trust).toBe("trusted");
  });

  test("a trusted session's directory, a parent, and a name-prefix sibling stay trusted", async () => {
    const { manager } = managerWithHome();
    const parent = scratchDir("monad-trust-parent-");
    const prTree = join(parent, "pr");
    const sibling = join(parent, "pr-other");
    const mine = join(parent, "mine");
    for (const dir of [prTree, sibling, mine]) {
      mkdirSync(dir);
    }
    manager.createRecord({ cwd: prTree, mode: "review", trust: "untrusted", pr: PR });
    manager.createRecord({ cwd: mine, mode: "interactive", trust: "trusted" });
    expect((await manager.create({ cwd: mine })).trust).toBe("trusted");
    expect((await manager.create({ cwd: parent })).trust).toBe("trusted");
    expect((await manager.create({ cwd: sibling })).trust).toBe("trusted");
  });

  test("a level the caller names is kept: a trusted review in its own worktree stays trusted", () => {
    const { home, manager } = managerWithHome();
    const worktree = join(home, "worktrees", "0123456789ab", "session-one");
    const record = manager.createRecord({ cwd: worktree, mode: "review", trust: "trusted", pr: PR });
    expect(record.trust).toBe("trusted");
    expect(manager.get(record.id)?.trust).toBe("trusted");
  });

  test("review and fix sessions without a level are untrusted anywhere", () => {
    const { manager } = managerWithHome();
    const plain = scratchDir("monad-trust-plain-");
    expect(manager.createRecord({ cwd: plain, mode: "review" }).trust).toBe("untrusted");
    expect(manager.createRecord({ cwd: plain, mode: "fix" }).trust).toBe("untrusted");
  });
});
