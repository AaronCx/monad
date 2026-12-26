import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdtempSync, openSync,
  readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { QUEUE_MAX, type SessionMode } from "@aaroncx/protocol";
import {
  type BackendHooks,
  type QueueVerdict,
  type SessionBackend,
  type SessionChange,
  SessionManager,
  SessionWriteError,
  type SubmitResult,
} from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { toldBy } from "./fixtures/log-events.ts";

/**
 * A phone's writing in the engine (decision record 0014, milestone 3b): messages with an id of the phone's making
 * that never run twice, the queue of messages that wait for a turn, its hold after a cancel, a failure or a
 * restart, the states a crash leaves, and the end of an idle vendor process.
 */

let dirs: string[] = [];
let closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.reverse()) {
    try {
      close();
    } catch {
      // Closed by the test already.
    }
  }
  closers = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

interface Turn {
  params: PromptRequest;
  end: (stopReason?: PromptResponse["stopReason"]) => void;
  fail: (error: Error) => void;
}

class Backend implements SessionBackend {
  turns: Turn[] = [];
  cancels = 0;
  closed = false;
  /** When set, close() waits for it. */
  closing?: Promise<void>;
  /** When set, a switch of mode opens the vendor session again (SessionBackend.needsReopenFor). */
  needsReopenFor?: (mode: SessionMode) => boolean;
  constructor(readonly hooks: BackendHooks) {
    this.gone.promise.catch(() => {});
  }
  private readonly gone = Promise.withResolvers<never>();
  /**
   * When set, a prompt waits for it before it sends its message, as for a model that the vendor is to take. close() fails
   * that wait at once, as the end of the connection does.
   */
  setting?: Promise<void>;
  /** When set, a prompt that may not send its message says so only after it. */
  refusing?: Promise<void>;
  setSessionMode?: (mode: string) => Promise<undefined>;
  async prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    await (this.setting && Promise.race([this.setting, this.gone.promise]));
    try {
      beforeSend();
    } catch (error) {
      await this.refusing;
      throw error;
    }
    return await new Promise((resolve, reject) =>
      this.turns.push({ params, end: (stopReason = "end_turn") => resolve({ stopReason }), fail: reject }),
    );
  }
  async cancel(): Promise<void> {
    this.cancels += 1;
  }
  async close(): Promise<void> {
    this.gone.reject(new Error("ACP connection closed"));
    await this.closing;
    this.closed = true;
  }
}

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-writing-"));
  dirs.push(dir);
  return dir;
}

function open(
  dbPath: string,
  options: {
    idleEndMs?: number;
    backend?: string;
    pid?: number;
    processAlive?: (pid: number) => boolean;
    /** Every backend needs a reopen to switch modes. */
    reopen?: boolean;
    /** How long every start after the first takes. */
    laterStartMs?: number;
    /** The same, until the test lets them come. */
    laterStart?: Promise<void>;
    /** Whether an abort ends such a start, as it does each of monad's own. */
    heedsAbort?: boolean;
    /** How long the end of monadd waits for such a start. */
    shutdownStartWaitMs?: number;
    /** Sets up each backend as it is made. */
    made?: (backend: Backend) => void;
  } = {},
) {
  const store = new SessionStore({ dbPath, index: false });
  closers.push(() => store.close());
  const backends: Backend[] = [];
  closers.push(() => void manager.shutdown().catch(() => {}));
  let starts = 0;
  const manager = new SessionManager({
    store,
    idleEndMs: options.idleEndMs ?? 0,
    shutdownStartWaitMs: options.shutdownStartWaitMs,
    ...(options.pid === undefined ? {} : { pid: options.pid }),
    ...(options.processAlive === undefined ? {} : { processAlive: options.processAlive }),
    createBackend: (_record, hooks, signal) => {
      starts += 1;
      const make = () => {
        const backend = new Backend(hooks);
        if (options.reopen) {
          backend.needsReopenFor = () => true;
        }
        options.made?.(backend);
        backends.push(backend);
        return backend;
      };
      const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      aborted.catch(() => {});
      const { laterStart, laterStartMs, heedsAbort } = options;
      return starts > 1 && (laterStart !== undefined || laterStartMs !== undefined)
        ? Promise.race([laterStart ?? Bun.sleep(laterStartMs ?? 0), ...(heedsAbort ? [aborted] : [])]).then(make)
        : make();
    },
  });
  const changes: SessionChange[] = [];
  manager.observe((change) => changes.push(change));
  return { store, manager, backends, changes, starts: () => starts };
}

/** Waits until `ready` is true; the turns here run on promises, so a few turns of the event loop do. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const message = (promptId: string, text = `say ${promptId}`, deviceId = "device-1") => ({ promptId, text, deviceId });

function promptsOf(store: SessionStore, id: string): Array<{ id: unknown; text: unknown }> {
  return store.replayKinds(id, ["prompt"]).map((event) => {
    const payload = event.payload as { prompt: Array<{ text: string }>; _meta?: Record<string, unknown> };
    return { id: payload._meta?.["monad.sh/promptId"], text: payload.prompt[0]?.text };
  });
}

describe("a message with an id", () => {
  test("starts a turn, keeps its id and device in the log, and the vendor gets neither", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    expect(manager.submit(record.id, message("p1", "hello"))).toEqual({ state: "started" });
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    expect(backend.turns[0]?.params).toEqual({ sessionId: record.id, prompt: [{ type: "text", text: "hello" }] });
    const prompt = store.replayKinds(record.id, ["prompt"])[0]?.payload;
    expect(prompt).toMatchObject({ _meta: { "monad.sh/promptId": "p1", "monad.sh/device": "device-1" } });
    expect(store.get(record.id)?.status).toBe("running");
    backend.turns[0]?.end();
    await until(() => store.get(record.id)?.status === "idle", "the end of the turn");
  });

  test("sent ten times at once runs once; another text under the same id is refused", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const answers = await Promise.all(Array.from({ length: 10 }, async () => manager.submit(record.id, message("same", "once"))));
    expect(answers).toEqual(Array.from({ length: 10 }, () => ({ state: "started" })));
    await until(() => (backends[0]?.turns.length ?? 0) === 1, "the turn");
    expect(() => manager.submit(record.id, message("same", "another text"))).toThrow(SessionWriteError);
    backends[0]?.turns[0]?.end();
    await until(() => store.get(record.id)?.status === "idle", "the end");
    expect(manager.submit(record.id, message("same", "once"))).toEqual({ state: "started" });
    expect(promptsOf(store, record.id)).toEqual([{ id: "same", text: "once" }]);
    expect(backends[0]?.turns).toHaveLength(1);
  });

  test("sent again after a restart, waiting or sent, it does not run twice", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath);
    const record = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(record.id, message("a"));
    first.manager.submit(record.id, message("b"));
    expect(first.manager.queue(record.id).prompts.map((entry) => entry.promptId)).toEqual(["b"]);
    first.store.close();

    const second = open(dbPath);
    expect(second.manager.recoverStates()).toBe(1);
    const answers = Array.from({ length: 10 }, () => [
      second.manager.submit(record.id, message("a")),
      second.manager.submit(record.id, message("b")),
    ]);
    const expected: SubmitResult[] = Array.from({ length: 10 }, (): SubmitResult[] => [{ state: "started" }, { state: "queued" }]).flat();
    expect(answers.flat()).toEqual(expected);
    expect(second.starts()).toBe(0);
    expect(promptsOf(second.store, record.id)).toEqual([{ id: "a", text: "say a" }]);
  });
});

describe("the queue", () => {
  test("messages during a turn wait, in order, and each starts when the one before ended well", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("1"));
    expect(manager.submit(record.id, message("2"))).toEqual({ state: "queued" });
    expect(manager.submit(record.id, message("3"))).toEqual({ state: "queued" });
    expect(manager.submit(record.id, message("2"))).toEqual({ state: "queued" });
    const backend = backends[0] as Backend;
    for (const done of [1, 2, 3]) {
      await until(() => backend.turns.length === done, `turn ${done}`);
      backend.turns[done - 1]?.end();
    }
    await until(() => store.get(record.id)?.status === "idle" && manager.queue(record.id).prompts.length === 0, "the end");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["1", "2", "3"]);
    expect(manager.submit(record.id, message("2"))).toEqual({ state: "started" });
  });

  test(`holds at most ${QUEUE_MAX} messages`, async () => {
    const { manager } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("running"));
    for (let index = 0; index < QUEUE_MAX; index += 1) {
      expect(manager.submit(record.id, message(`q${index}`))).toEqual({ state: "queued" });
    }
    let refused: unknown;
    try {
      manager.submit(record.id, message("one-too-many"));
    } catch (error) {
      refused = error;
    }
    expect((refused as SessionWriteError).code).toBe("queue_full");
    // Refused, it left no trace: sent again once there is room, it is taken.
    expect(manager.submit(record.id, message("q0"))).toEqual({ state: "queued" });
  });

  test("a message that arrives in the moment a turn ends goes behind the queue, and nothing runs twice", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("first"));
    manager.submit(record.id, message("waiting"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the first turn");
    const answers: unknown[] = [];
    // The turn's end and the message are handed out in one turn of the event loop, the message right after.
    backend.turns[0]?.end();
    queueMicrotask(() => answers.push(manager.submit(record.id, message("late"))));
    await Promise.resolve();
    answers.push(manager.submit(record.id, message("late")));
    await until(() => backend.turns.length === 2, "the second turn");
    expect(answers).toEqual([{ state: "queued" }, { state: "queued" }]);
    backend.turns[1]?.end();
    await until(() => backend.turns.length === 3, "the third turn");
    backend.turns[2]?.end();
    await until(() => store.get(record.id)?.status === "idle" && manager.queue(record.id).prompts.length === 0, "the end");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["first", "waiting", "late"]);
  });

  test("a cancel holds the queue until a person sends something; then the oldest goes first", async () => {
    const { store, manager, backends, changes } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("long"));
    manager.submit(record.id, message("next"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    await manager.cancel(record.id);
    expect(backend.cancels).toBe(1);
    expect(manager.queue(record.id).held).toBe(true);
    // The vendor ends the turn as it would after a cancel, or finished it anyway: either way it holds.
    backend.turns[0]?.end("end_turn");
    await until(() => store.get(record.id)?.status === "idle", "the end of the cancelled turn");
    await Bun.sleep(20);
    expect(backend.turns).toHaveLength(1);
    expect(manager.queue(record.id)).toMatchObject({ held: true, prompts: [{ promptId: "next" }] });
    expect(changes.some((change) => change.kind === "queue")).toBe(true);
    expect(manager.submit(record.id, message("after"))).toEqual({ state: "queued" });
    await until(() => backend.turns.length === 2, "the held message");
    expect(manager.queue(record.id)).toMatchObject({ held: false, prompts: [{ promptId: "after" }] });
    backend.turns[1]?.end();
    await until(() => backend.turns.length === 3, "the new message");
    backend.turns[2]?.end();
    await until(() => store.get(record.id)?.status === "idle" && manager.queue(record.id).prompts.length === 0, "the end");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["long", "next", "after"]);
  });

  test("a message sent after a cancel, while the cancelled turn still ends, is the person deciding: the queue goes on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("long"));
    manager.submit(record.id, message("waiting"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    await manager.cancel(record.id);
    expect(manager.queue(record.id).held).toBe(true);
    expect(manager.submit(record.id, message("after the cancel"))).toEqual({ state: "queued" });
    expect(manager.queue(record.id).held).toBe(false);
    backend.turns[0]?.end("cancelled");
    await until(() => backend.turns.length === 2, "the queue going on");
    backend.turns[1]?.end();
    await until(() => backend.turns.length === 3, "the message sent after the cancel");
    backend.turns[2]?.end();
    await until(() => store.get(record.id)?.status === "idle" && manager.queue(record.id).prompts.length === 0, "the end");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["long", "waiting", "after the cancel"]);
  });

  test("a slow cancel acknowledgement respects a message sent while it was pending", async () => {
    const { manager, store, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    manager.submit(id, message("first"));
    manager.submit(id, message("next"));
    await until(() => backend.turns.length === 1, "the first turn");
    let acknowledge = () => {};
    backend.cancel = () => new Promise((resolve) => {
      acknowledge = resolve;
    });
    const cancel = manager.cancel(id);
    expect(manager.queue(id).held).toBe(true);
    expect(manager.submit(id, message("last"))).toEqual({ state: "queued" });
    expect(manager.queue(id).held).toBe(false);
    acknowledge();
    await cancel;
    expect(manager.queue(id).held).toBe(false);
    backend.turns[0]?.end("cancelled");
    await until(() => backend.turns.length === 2, "the waiting message");
    backend.turns[1]?.end();
    await until(() => backend.turns.length === 3, "the last message");
    backend.turns[2]?.end();
    await until(() => store.get(id)?.status === "idle", "the last turn ending");
    expect(promptsOf(store, id).map((prompt) => prompt.id)).toEqual(["first", "next", "last"]);
  });

  test("a failed turn holds the queue; taking a message back lets the rest go on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("fails"));
    manager.submit(record.id, message("unwanted"));
    manager.submit(record.id, message("wanted"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.fail(new Error("the vendor went away"));
    await until(() => manager.queue(record.id).held, "the hold");
    expect(() => manager.withdraw(record.id, "fails")).toThrow(SessionWriteError);
    manager.withdraw(record.id, "unwanted");
    await until(() => backend.turns.length === 2, "the rest");
    expect(manager.submit(record.id, message("unwanted"))).toEqual({ state: "withdrawn" });
    backend.turns[1]?.end();
    await until(() => store.get(record.id)?.status === "idle", "the end");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["fails", "wanted"]);
  });

  test("a close takes every waiting message back", async () => {
    const { store, manager } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("running"));
    manager.submit(record.id, message("waits"));
    await manager.close(record.id);
    expect(manager.queue(record.id).prompts).toEqual([]);
    expect(manager.submit(record.id, message("waits"))).toEqual({ state: "withdrawn" });
    expect(() => manager.submit(record.id, message("new"))).toThrow(SessionWriteError);
    expect(store.get(record.id)?.status).toBe("closed");
  });

  test("a turn that ends with a refusal, without a cancel, holds the queue", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("refused"));
    manager.submit(record.id, message("next"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.end("refusal");
    await until(() => manager.queue(record.id).held, "the hold");
    await Bun.sleep(20);
    expect(backend.turns).toHaveLength(1);
  });

  test("the ACP path still refuses a second prompt, and a prompt of its own releases a held queue", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const acp = manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "from the CLI" }] });
    await expect(manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "again" }] })).rejects.toThrow(
      "already in flight",
    );
    manager.submit(record.id, message("phone"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the CLI turn");
    await manager.cancel(record.id);
    backend.turns[0]?.end("cancelled");
    await acp;
    expect(manager.queue(record.id).held).toBe(true);
    const second = manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "the CLI again" }] });
    await until(() => backend.turns.length === 2, "the second CLI turn");
    expect(manager.queue(record.id).held).toBe(false);
    backend.turns[1]?.end();
    await second;
    await until(() => backend.turns.length === 3, "the phone's message");
    backend.turns[2]?.end();
    await until(() => store.get(record.id)?.status === "idle" && manager.queue(record.id).prompts.length === 0, "the end");
  });
});

const NOT_SENT =
  "When the message was about to be sent, a phone could not write to this session any more: its folder changed or was taken off the list, its mode was changed at the computer, or monad could not check it. So the message was not sent.";

const NOT_SIGNED =
  "Somebody at the computer switched this session to fix mode before the message was sent. There a message needs a signature, and this one has none. So it was not sent.";

describe("a waiting message, judged again as it starts", () => {
  test("one that was not signed never starts in fix mode: the queue holds at its turn", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("running"));
    expect(manager.submit(record.id, message("unsigned"))).toEqual({ state: "queued" });
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    // The computer switches the session to fix mode while the message waits.
    await manager.setMode(record.id, "fix");
    backend.turns[0]?.end();
    await until(() => manager.queue(record.id).held, "the hold");
    await Bun.sleep(20);
    expect(backend.turns).toHaveLength(1);
    // A signed message is the person, and the queue goes on: yet the unsigned one still does not start.
    expect(manager.submit(record.id, { ...message("signed"), signed: true })).toEqual({ state: "queued" });
    await Bun.sleep(20);
    expect(backend.turns).toHaveLength(1);
    expect(manager.queue(record.id)).toMatchObject({ held: true, prompts: [{ promptId: "unsigned" }, { promptId: "signed" }] });
    // Taken back with a signature, the signed one runs.
    manager.withdraw(record.id, "unsigned", { signed: true });
    await until(() => backend.turns.length === 2, "the signed message");
    expect(backend.turns[1]?.params.prompt).toEqual([{ type: "text", text: "say signed" }]);
  });

  test("one of a revoked device is taken back at its turn all the same, and what another one sent goes on", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"));
    manager.gateQueue((_record, { deviceId }) => (deviceId === "device-1" ? "withdraw" : "start"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(id, message("running", "say running", "device-2"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    manager.submit(id, message("unsigned"));
    await manager.setMode(id, "fix");
    manager.submit(id, { ...message("signed", "say signed", "device-2"), signed: true });
    backend.turns[0]?.end();
    await until(() => backend.turns.length === 2 || manager.queue(id).held, "the other device's message");
    expect(backend.turns[1]?.params.prompt).toEqual([{ type: "text", text: "say signed" }]);
    expect(manager.submit(id, message("unsigned"))).toEqual({ state: "withdrawn" });
  });

  test("nor in a picked folder that is no repository, whatever put it into the queue", async () => {
    const { manager, store, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/things" });
    store.writing.setOrigin({ sessionId: record.id, kind: "folder", path: "/tmp/things" });
    manager.submit(record.id, { ...message("running"), signed: true });
    store.writing.enqueue(record.id, message("unsigned")); // The door asks for the signature before it takes one.
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.end();
    await until(() => manager.queue(record.id).held, "the hold");
    expect([backend.turns.length, manager.queue(record.id).prompts.map(({ promptId }) => promptId)]).toEqual([1, ["unsigned"]]);
  });

  test("in fix mode, taking a message back without a signature does not let a held queue go on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo", mode: "fix" });
    for (const id of ["long", "q1", "q2"]) {
      manager.submit(record.id, { ...message(id), signed: true });
    }
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    await manager.cancel(record.id);
    backend.turns[0]?.end("cancelled");
    await until(() => store.get(record.id)?.status === "idle", "the end of the cancelled turn");
    manager.withdraw(record.id, "q1");
    await Bun.sleep(20);
    expect(backend.turns).toHaveLength(1);
    expect(manager.queue(record.id)).toMatchObject({ held: true, prompts: [{ promptId: "q2" }] });
    manager.submit(record.id, { ...message("q3"), signed: true });
    await until(() => backend.turns.length === 2, "the queue going on");
    expect(promptsOf(store, record.id).map((prompt) => prompt.id)).toEqual(["long", "q2"]);
  });

  test("a queue that a withdrawal empties is held no more, also when a revocation empties it", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo", mode: "fix" });
    manager.submit(record.id, { ...message("long"), signed: true });
    manager.submit(record.id, { ...message("q1"), signed: true });
    manager.submit(record.id, { ...message("q2", "say q2", "device-2"), signed: true });
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    await manager.cancel(record.id);
    backend.turns[0]?.end("cancelled");
    await until(() => store.get(record.id)?.status === "idle", "the end of the cancelled turn");
    manager.withdraw(record.id, "q1");
    expect(manager.queue(record.id)).toMatchObject({ held: true, prompts: [{ promptId: "q2" }] });
    manager.withdrawDevice("device-2");
    expect(manager.queue(record.id)).toEqual({ held: false, prompts: [] });
  });

  test("taking a message back after a restart lets the rest go on", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath);
    const record = await first.manager.create({ cwd: "/tmp/repo" });
    for (const id of ["working", "b", "c"]) {
      first.manager.submit(record.id, message(id));
    }
    await until(() => (first.backends[0]?.turns.length ?? 0) === 1, "the turn");
    // monadd dies here.
    first.store.close();

    const second = open(dbPath);
    second.manager.recoverStates();
    expect(second.manager.queue(record.id).held).toBe(true);
    second.manager.withdraw(record.id, "b");
    await until(() => (second.backends[0]?.turns.length ?? 0) === 1, "the rest");
    expect(second.backends[0]?.turns[0]?.params.prompt).toEqual([{ type: "text", text: "say c" }]);
    expect(second.manager.queue(record.id)).toEqual({ held: false, prompts: [] });
  });

  test("the daemon's gate holds the queue, or takes the message back, and a person lets it go on", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"));
    let verdict: QueueVerdict = "start";
    const judged: string[] = [];
    manager.gateQueue((_record, entry) => {
      judged.push(entry.promptId);
      return entry.promptId === "revoked" ? "withdraw" : verdict;
    });
    const record = await manager.create({ cwd: "/tmp/repo" });
    for (const id of ["running", "revoked", "kept"]) {
      manager.submit(record.id, message(id));
    }
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    verdict = "hold";
    backend.turns[0]?.end();
    await until(() => manager.queue(record.id).held, "the hold");
    expect(judged).toEqual(["running", "revoked", "kept"]); // The first one as it went out.
    expect(manager.submit(record.id, message("revoked"))).toEqual({ state: "withdrawn" });
    expect(backend.turns).toHaveLength(1);
    verdict = "start";
    manager.submit(record.id, message("later"));
    await until(() => backend.turns.length === 2, "the kept message");
    expect(backend.turns[1]?.params.prompt).toEqual([{ type: "text", text: "say kept" }]);
  });

  // The vendor's process stands in the folder as it was when it started, so the look before that start is too old.
  test.each(["starts", "is opened again"])("a message whose folder changes while the vendor %s for it waits, and the next goes to a new process", async (how) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 50 });
    let verdict: QueueVerdict = "start";
    const judged: string[] = [];
    manager.gateQueue((record, entry) => {
      judged.push(`${entry.promptId} ${record.mode}`);
      return verdict;
    });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    // Nobody hears of the message in a queue that seems to go on.
    const unheld: string[][] = [];
    manager.observe(({ kind }) => {
      const queue = manager.queue(id);
      if (kind === "queue" && verdict === "hold" && !queue.held) {
        unheld.push(queue.prompts.map(({ promptId }) => promptId));
      }
    });
    const first = backends[0] as Backend;
    if (how === "starts") {
      Object.assign(first, { ended: true });
    } else {
      first.needsReopenFor = () => true;
    }
    expect(manager.submit(id, message("p1"))).toEqual({ state: "started" });
    manager.submit(id, message("p2"));
    verdict = "hold";
    await until(() => store.get(id)?.status === "idle", "the end of the turn");
    expect(judged).toEqual(["p1 interactive", "p1 interactive"]); // As it was to go out, once the vendor had started, and as the message goes back.
    expect(backends.map(({ closed, turns }) => [closed, turns.length])).toEqual([[true, 0], [true, 0]]);
    expect(store.replay(id).at(-1)).toMatchObject({
      kind: "error",
      payload: { message: expect.stringContaining(`${NOT_SENT} It waits: once a phone may write here again, send a message, and both are sent.`) },
    });
    expect([manager.queue(id).held, manager.queue(id).prompts.map(({ promptId }) => promptId)]).toEqual([true, ["p1", "p2"]]);
    expect(manager.submit(id, message("p1"))).toEqual({ state: "queued" });
    expect(unheld).toEqual([]);

    verdict = "start";
    manager.submit(id, message("p3"));
    for (const [turn, promptId] of ["p1", "p2", "p3"].entries()) {
      await until(() => (backends[2]?.turns.length ?? 0) > turn, promptId);
      expect(backends[2]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text: `say ${promptId}` }]);
      backends[2]?.turns[turn]?.end();
    }
    expect(backends).toHaveLength(3);
  });

  test("a message whose folder changes while its running vendor takes a model waits too, and that vendor stays", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"));
    let verdict: QueueVerdict = "start";
    manager.gateQueue(() => verdict);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const { promise: setting, resolve: set } = Promise.withResolvers<void>();
    const backend = Object.assign(backends[0] as Backend, { setting });
    manager.submit(id, message("p1"));
    await Bun.sleep(5);
    verdict = "hold";
    set();
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect([backend.turns, backend.closed, manager.queue(id)]).toMatchObject([[], false, { held: true, prompts: [{ promptId: "p1" }] }]);
  });

  // The look before the start is too old for the signature too: it was not needed when the phone sent the message.
  test.each(["the last vendor ends", "the next one starts"])("a message that was not signed does not go out in fix mode, to which the computer switches while %s", async (when) => {
    const { store, manager, backends, starts } = open(join(newDir(), "monad.db"), { laterStartMs: 50 });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const { promise: left, resolve: leave } = Promise.withResolvers<void>();
    Object.assign(backends[0] as Backend, { ended: true, closing: left });
    expect(manager.submit(id, message("p1"))).toEqual({ state: "started" });
    if (when === "the next one starts") {
      leave();
      await until(() => starts() === 2, "the start");
    }
    const switched = manager.setMode(id, "fix");
    leave();
    expect((await switched).mode).toBe("fix");
    await until(() => !manager.inTurn(id) || backends[1]?.turns.length === 1, "the end of the turn");
    expect([backends[1]?.turns, manager.queue(id)]).toMatchObject([[], { held: true, prompts: [{ promptId: "p1", signed: false }] }]);
    expect(store.replay(id).at(-1)).toMatchObject({ kind: "error", payload: { message: `${NOT_SIGNED} It waits: take it back and send it again.` } });
    // Its vendor stands in the right folder, and the switch may still be asking it for the mode.
    expect([backends[1]?.closed, store.get(id)?.mode]).toEqual([false, "fix"]);

    // As the event says.
    manager.withdraw(id, "p1");
    expect(manager.submit(id, { ...message("p1-again"), signed: true })).toEqual({ state: "started" });
    await until(() => backends[1]?.turns.length === 1, "the message");
    expect([backends[1]?.turns[0]?.params.prompt, starts()]).toEqual([[{ type: "text", text: "say p1-again" }], 2]);
  });

  test.each(["cancel", "close"] as const)("a %s while the vendor of a changed folder ends drops the message, and the log does not say that it waits", async (act) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 20 });
    let gone = () => {};
    manager.gateQueue(() => {
      (backends[1] as Backend).closing = new Promise((resolve) => {
        gone = resolve;
      });
      return "hold";
    });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, message("p1"));
    await until(() => backends[1]?.closing !== undefined, "the end of the second vendor");
    const acted = manager[act](id);
    gone();
    await acted;
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([{ message: NOT_SENT, notSent: store.replayKinds(id, ["prompt"])[0]?.seq, becomes: "dropped" }]);
    expect([manager.queue(id), backends[1]?.turns]).toEqual([{ held: false, prompts: [] }, []]);
  });

  test("a message whose device is revoked while the vendor starts for it is not sent, and a prompt of the computer's is not judged", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 50 });
    let verdict: QueueVerdict = "start";
    manager.gateQueue(() => verdict);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, message("p1"));
    verdict = "withdraw";
    await until(() => store.get(id)?.status === "idle", "the end of the turn");
    expect(store.replay(id).at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "cancelled" } });
    expect([backends[1]?.turns, manager.queue(id)]).toEqual([[], { held: false, prompts: [] }]);

    Object.assign(backends[1] as Backend, { ended: true });
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "here" }] });
    await until(() => backends[2]?.turns.length === 1, "the computer's prompt");
  });

  // What the event asks for has to send it, also where the session is in fix mode by then.
  test.each([["interactive", false], ["fix", false], ["interactive", true], ["fix", true]] as const)("a message that waits since a switch to review goes on in %s mode as its event says (signed: %p)", async (mode, signed) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    manager.gateQueue((record) => (record.mode === "review" ? "hold" : "start"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const { promise: left, resolve: leave } = Promise.withResolvers<void>();
    Object.assign(backends[0] as Backend, { ended: true, closing: left });
    manager.submit(id, { ...message("p1"), signed });
    await manager.setMode(id, "review");
    leave();
    await until(() => !manager.inTurn(id), "the end of the turn");
    const send = `${NOT_SENT} It waits: once a phone may write here again, send a message, and both are sent.`;
    const again = `${send} In fix mode take it back instead and send it again: it has no signature.`;
    expect(store.replay(id).at(-1)).toMatchObject({ kind: "error", payload: { message: signed ? send : again } });

    await manager.setMode(id, mode);
    manager.submit(id, { ...message("p2"), signed: mode === "fix" });
    let texts = ["say p1", "say p2"];
    if (mode === "fix" && !signed) {
      await Bun.sleep(10);
      expect([backends.length, manager.queue(id)]).toMatchObject([2, { held: true, prompts: [{ promptId: "p1" }, { promptId: "p2" }] }]);
      manager.withdraw(id, "p1");
      manager.submit(id, { ...message("p1-again"), signed: true });
      texts = ["say p2", "say p1-again"];
    }
    for (const [turn, text] of texts.entries()) {
      await until(() => (backends[2]?.turns.length ?? 0) > turn, text);
      expect(backends[2]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text }]);
      backends[2]?.turns[turn]?.end();
    }
  });

  test("a message whose device is revoked while the vendor of its changed folder ends does not wait, and another device's goes on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 20 });
    const { promise: left, resolve: leave } = Promise.withResolvers<void>();
    const revoked = new Set<string | undefined>();
    let verdict: QueueVerdict = "hold";
    manager.gateQueue((_record, { deviceId }) => {
      if (verdict === "hold") {
        (backends[1] as Backend).closing = left;
      }
      return revoked.has(deviceId) ? "withdraw" : verdict;
    });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const queued: string[][] = [];
    manager.observe(({ kind }) => kind === "queue" && queued.push(manager.queue(id).prompts.map(({ promptId }) => promptId)));
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, message("p1"));
    manager.submit(id, message("p2", "say p2", "device-2"));
    await until(() => backends[1]?.closing !== undefined, "the end of the second vendor");
    // As a revocation does: it takes back what waits, and this message is with the vendor that ends.
    revoked.add("device-1");
    expect(manager.withdrawDevice("device-1")).toBe(0);
    verdict = "start";
    leave();
    await until(() => backends[2]?.turns.length === 1 || manager.queue(id).held, "the other device's message");
    expect(backends[2]?.turns.map(({ params }) => params.prompt)).toEqual([[{ type: "text", text: "say p2" }]]);
    expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([{ message: NOT_SENT, notSent: store.replayKinds(id, ["prompt"])[0]?.seq, becomes: "dropped" }]);
    expect(queued).toEqual([["p2"], []]);
  });

  test("a message that is held while monadd stops waits for the next monadd", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { laterStartMs: 20 });
    const { promise: left, resolve: leave } = Promise.withResolvers<void>();
    let looks = 0;
    first.manager.gateQueue(() => {
      looks += 1;
      (first.backends[1] as Backend).closing = left;
      return looks === 1 ? "hold" : "start"; // Its folder is back by the time that the vendor has ended.
    });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    Object.assign(first.backends[0] as Backend, { ended: true });
    first.manager.submit(id, message("p1"));
    await until(() => first.backends[1]?.closing !== undefined, "the end of the second vendor");
    const stopped = first.manager.shutdown();
    leave();
    await stopped;
    await until(() => first.store.replayKinds(id, ["error"]).length === 1, "the end of the turn");
    expect(first.store.replayKinds(id, ["error"])[0]?.payload).toMatchObject({
      message: expect.stringContaining(`${NOT_SENT} It waits: once a phone may write here again, send a message, and both are sent.`),
    });
    expect(first.manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p1" }] });
    first.store.close();

    const second = open(dbPath);
    second.manager.recoverStates();
    second.manager.submit(id, message("p2"));
    for (const [turn, text] of ["say p1", "say p2"].entries()) {
      await until(() => (second.backends[0]?.turns.length ?? 0) > turn, text);
      expect(second.backends[0]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text }]);
      second.backends[0]?.turns[turn]?.end();
    }
  });

  test("a message that is taken back once its vendor started leaves the queue of another device to go on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 50 });
    const revoked = new Set<string | undefined>();
    manager.gateQueue((_record, { deviceId }) => (revoked.has(deviceId) ? "withdraw" : "start"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, message("p1"));
    manager.submit(id, message("p2", "say p2", "device-2"));
    revoked.add("device-1");
    await until(() => backends[1]?.turns.length === 1 || manager.queue(id).held, "the other device's message");
    expect(backends[1]?.turns.map(({ params }) => params.prompt)).toEqual([[{ type: "text", text: "say p2" }]]);
    expect(manager.queue(id)).toEqual({ held: false, prompts: [] });
    expect(store.replayKinds(id, ["prompt", "turn_ended"]).map(({ kind }) => kind)).toEqual(["prompt", "turn_ended", "prompt"]);
  });

  test("a cancel while the vendor starts still holds what waits", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 50 });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, message("p1"));
    manager.submit(id, message("p2", "say p2", "device-2"));
    await manager.cancel(id);
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect(backends[1]?.turns).toEqual([]);
    expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p2" }] });
  });

  test("a command that acts without a question neither starts nor waits, whoever sends it, and changes nothing", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const codeOf = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof SessionWriteError ? [error.code, error.message] : error;
      }
      return "taken";
    };
    const refused = ["command_refused", "This command works only in Claude's own terminal."];
    expect(codeOf(() => manager.submit(record.id, message("idle", "/plugin install x")))).toEqual(refused);
    await expect(manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: " /config a=b" }] })).rejects.toMatchObject({
      message: refused[1],
      code: -32602,
    });
    expect(store.replayKinds(record.id, ["prompt", "error", "turn_ended"])).toEqual([]);
    manager.submit(record.id, message("running"));
    expect(codeOf(() => manager.submit(record.id, message("waiting", "/remote-control")))).toEqual(refused);
    expect(codeOf(() => manager.submit(record.id, { ...message("words", "/mcp enable all"), withDenial: true }))).toEqual(refused);
    manager.submit(record.id, message("next"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.end();
    await until(() => backend.turns.length === 2, "the next");
    expect(promptsOf(store, record.id).map(({ id }) => id)).toEqual(["running", "next"]);
  });

  test("nor does the log offer such a command, so that no client does", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("p1"));
    await until(() => backends.length === 1, "the vendor");
    const offer = (...names: string[]) => ({
      sessionId: record.id,
      update: { sessionUpdate: "available_commands_update" as const, availableCommands: names.map((name) => ({ name, description: name })) },
    });
    backends[0]?.hooks.onUpdate(offer("compact", "plugin", "mcp"));
    expect(store.replayKinds(record.id, ["update"]).map(({ payload }) => payload)).toEqual([offer("compact")]);
  });

  test("one that waited since before monad refused it is taken back, which the log says, and the next goes on", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("running"));
    store.writing.enqueue(record.id, message("old", "/plugin"));
    manager.submit(record.id, message("next"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.end();
    await until(() => backend.turns.length === 2, "the next");
    expect(backend.turns[1]?.params.prompt).toEqual([{ type: "text", text: "say next" }]);
    expect(manager.queue(record.id)).toEqual({ held: false, prompts: [] });
    expect(manager.submit(record.id, message("old", "/plugin"))).toEqual({ state: "withdrawn" });
    expect(store.replayKinds(record.id, ["error"]).map(({ payload }) => payload)).toEqual([
      { message: "A waiting message was not sent. This command works only in Claude's own terminal." },
    ]);
  });

  test("a revoked device's waiting messages are taken back at once, and the queue says so", async () => {
    const { manager, backends, changes } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(record.id, message("running"));
    manager.submit(record.id, message("theirs", "say theirs", "device-2"));
    manager.submit(record.id, message("mine"));
    const before = changes.length;
    expect(manager.withdrawDevice("device-2")).toBe(1);
    expect(manager.queue(record.id).prompts.map((entry) => entry.promptId)).toEqual(["mine"]);
    expect(changes.slice(before)).toContainEqual({ sessionId: record.id, kind: "queue" });
    expect(manager.submit(record.id, message("theirs", "say theirs", "device-2"))).toEqual({ state: "withdrawn" });
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    backend.turns[0]?.end();
    await until(() => backend.turns.length === 2, "the next");
    expect(backend.turns[1]?.params.prompt).toEqual([{ type: "text", text: "say mine" }]);
  });
});

/** A message that is kept back for a switch to fix mode while that runs, which can fail. */
describe("a switch to fix mode", () => {
  const SWITCHING =
    "Somebody at the computer is switching this session to fix mode. There a message needs a signature, and this one has none. So it was not sent. It waits: take it back and send it again. If the switch fails, monad sends it.";
  const errorsOf = (store: SessionStore, id: string) => store.replayKinds(id, ["error"]).map(({ payload }) => toldBy(payload));
  const gate = () => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    promise.catch(() => {});
    return { promise, open: () => resolve(undefined), fail: () => reject(new Error("no such mode")) };
  };

  /** A message on its way to a vendor that takes a model for it, and then the switch, which waits for that vendor too. */
  async function switching(first: { signed?: boolean } = {}) {
    const monad = open(join(newDir(), "monad.db"));
    const { manager, backends } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const [model, mode] = [gate(), gate()];
    Object.assign(backends[0] as Backend, { setting: model.promise, setSessionMode: () => mode.promise });
    manager.submit(id, { ...message("p1"), ...first });
    const switched = manager.setMode(id, "fix").then(({ mode }) => mode, String);
    await until(() => monad.store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
    return { ...monad, id, model, mode, switched };
  }

  test.each([["not signed", {}, SWITCHING], [
    "signed, where a phone may not write in fix mode",
    { signed: true },
    "Somebody at the computer is switching this session to fix mode, where a phone cannot write to it. So the message was not sent. It waits: once a phone may write here again, send a message, and both are sent. If the switch fails, monad sends it.",
  ]])("that the vendor refuses gives back the message that it held: %s", async (_name, first: { signed?: boolean }, said) => {
    const { store, manager, backends, id, model, mode, switched } = await switching(first);
    if (first.signed) {
      manager.gateQueue((record) => (record.mode === "fix" ? "hold" : "start"));
    }
    model.open();
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect(errorsOf(store, id)).toEqual([said]);
    // The switch still asks that vendor for the mode.
    expect([backends[0]?.closed, manager.queue(id)]).toMatchObject([false, { held: true, prompts: [{ promptId: "p1" }] }]);
    manager.submit(id, { ...message("p2"), ...first });
    expect(manager.queue(id).held).toBe(true);
    mode.fail();
    expect([await switched, store.get(id)?.mode]).toEqual(["Error: no such mode", "interactive"]);
    for (const [turn, text] of ["say p1", "say p2"].entries()) {
      await until(() => (backends[1]?.turns.length ?? 0) > turn, text);
      expect(backends[1]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text }]);
      backends[1]?.turns[turn]?.end();
    }
  });

  // The switch stops its vendor then, which still takes a model for the message.
  test.each([
    ["fix", false],
    ["fix", true],
    ["interactive", true],
  ] as const)("to %s that the vendor refuses takes no message along that this vendor never got (signed: %p)", async (to, signed) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const from = to === "fix" ? "interactive" : "fix";
    const { id } = await manager.create({ cwd: "/tmp/repo", mode: from });
    const [model, mode] = [gate(), gate()];
    Object.assign(backends[0] as Backend, { setting: model.promise, setSessionMode: () => mode.promise });
    manager.submit(id, { ...message("p1"), signed });
    manager.submit(id, { ...message("p2"), signed });
    const switched = manager.setMode(id, to).catch(String);
    await until(() => store.get(id)?.mode === to, "the vendor's turn to take the mode");
    mode.fail();
    expect([await switched, store.get(id)?.mode]).toEqual(["Error: no such mode", from]);
    for (const [turn, text] of ["say p1", "say p2"].entries()) {
      await until(() => (backends[1]?.turns.length ?? 0) > turn, text);
      expect(backends[1]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text }]);
      backends[1]?.turns[turn]?.end();
    }
    await until(() => !manager.inTurn(id), "the end of the last turn");
    expect([backends.length, backends[0]?.turns.length, backends[1]?.turns.length]).toEqual([2, 0, 2]);
    expect(errorsOf(store, id)).toEqual([
      `switching to ${to} failed, so the session's vendor process was stopped and it stays in ${from} mode: no such mode`,
      "The message was not sent while the mode of this session was being switched. It is sent now.",
    ]);
  });

  test("does not try a message again whose vendor died by itself meanwhile", async () => {
    const { store, manager, backends, id, model, mode, switched } = await switching({ signed: true });
    model.fail(); // The fake's words for any end of that wait.
    (backends[0] as Backend).setting = undefined; // Another try would go out.
    await until(() => store.lastEventOfKind(id, "error") !== undefined, "the end of the turn");
    await Bun.sleep(5);
    mode.open();
    expect(await switched).toBe("fix");
    expect([backends.length, backends[0]?.turns, manager.queue(id)]).toEqual([1, [], { held: false, prompts: [] }]);
    expect(errorsOf(store, id)).toEqual(["no such mode"]);
  });

  test("does not try a message again whose model has settings that cannot be used", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const mode = gate();
    let tries = 0;
    const useOptions = () => {
      tries += 1;
      if (tries < 3) {
        throw new Error("no such model"); // The third try would go out.
      }
    };
    Object.assign(backends[0] as Backend, { setSessionMode: () => mode.promise, useOptions });
    const switched = manager.setMode(id, "fix");
    await until(() => store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
    manager.submit(id, { ...message("p1"), signed: true });
    await until(() => store.lastEventOfKind(id, "error") !== undefined, "the end of the turn");
    await Bun.sleep(5);
    mode.open();
    await switched;
    await Bun.sleep(5);
    expect([tries, errorsOf(store, id), manager.queue(id)]).toEqual([1, ["no such model"], { held: false, prompts: [] }]);
  });

  // The next one could leave it as well, and so on without an end.
  test.each(["no switch runs", "a switch waits for git", "a switch waits for that vendor"])(
    "does not try a message again whose vendor monad stopped because it left the mode, while %s",
    async (how) => {
      const { store, manager, backends } = open(join(newDir(), "monad.db"));
      const { id } = await manager.create({ cwd: "/tmp/repo" });
      const backend = backends[0] as Backend;
      const held = gate();
      const setSessionMode = (mode: string) => (mode === "fix" && how !== "no switch runs" ? held.promise : Promise.reject(new Error("no such mode")));
      Object.assign(backend, { setting: new Promise(() => {}), setSessionMode });
      if (how === "a switch waits for git") {
        Object.assign(manager, { freezeExecAllowlist: () => held.promise });
      }
      manager.submit(id, { ...message("p1"), signed: true });
      const switched = how === "no switch runs" ? undefined : manager.setMode(id, "fix");
      await Bun.sleep(5);
      if (how === "a switch waits for that vendor") {
        expect(store.get(id)?.mode).toBe("fix");
        backend.setSessionMode = () => Promise.reject(new Error("no such mode"));
      }
      backend.hooks.onVendorModeChange("auto");
      await until(() => backend.closed, "the stop");
      await Bun.sleep(20);
      expect([backends.length, manager.inTurn(id), manager.queue(id)]).toEqual([1, false, { held: false, prompts: [] }]);
      expect(errorsOf(store, id)).toEqual([expect.stringContaining("setting its mode again failed"), "ACP connection closed"]);
      held.open();
      await switched;
    },
  );

  test("does not try a message again whose vendor could not start", async () => {
    const monad = open(join(newDir(), "monad.db"), {
      laterStartMs: 20,
      made: () => {
        if (monad?.starts() === 2) {
          throw new Error("no such program");
        }
      },
    });
    const { store, manager, backends, starts } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, { ...message("p1"), signed: true });
    await until(() => starts() === 2, "the start");
    await manager.setMode(id, "fix");
    await until(() => !manager.inTurn(id), "the end of the turn");
    await Bun.sleep(5);
    expect([starts(), manager.queue(id)]).toEqual([2, { held: false, prompts: [] }]);
    expect(errorsOf(store, id)).toEqual(["no such program"]);
  });

  test("asks the vendor that was started for the message that it holds, which stays for it", async () => {
    const mode = gate();
    const { store, manager, backends, starts } = open(join(newDir(), "monad.db"), {
      laterStartMs: 20,
      made: (backend) => {
        backend.setSessionMode = () => mode.promise;
      },
    });
    manager.gateQueue((record) => (record.mode === "fix" ? "hold" : "start"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    Object.assign(backends[0] as Backend, { ended: true });
    manager.submit(id, { ...message("p1"), signed: true });
    await until(() => starts() === 2, "the start");
    const switched = manager.setMode(id, "fix");
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect([manager.queue(id).held, backends[1]?.closed, errorsOf(store, id).length]).toEqual([true, false, 1]);
    mode.open();
    expect((await switched).mode).toBe("fix");
    expect(backends[1]?.closed).toBe(false);
  });

  // No phone may write in a review. The record is in fix mode already, so the door takes a signed message.
  test.each([true, false])("from a review counts as done for a message, which goes out where it is right (signed: %p)", async (signed) => {
    const mode = gate();
    const { store, manager, backends } = open(join(newDir(), "monad.db"), {
      made: (backend) => {
        backend.setSessionMode = () => mode.promise;
      },
    });
    manager.gateQueue((record) => (record.mode === "review" ? "hold" : "start"));
    const { id } = await manager.create({ cwd: "/tmp/repo", mode: "review", trust: "untrusted" });
    const switched = manager.setMode(id, "fix");
    await until(() => store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
    manager.submit(id, { ...message("p1"), signed });
    await until(() => backends[0]?.turns.length === 1 || !manager.inTurn(id), "what became of it");
    expect([backends[0]?.turns.length, manager.queue(id).held]).toEqual(signed ? [1, false] : [0, true]);
    expect(errorsOf(store, id)).toEqual(
      signed
        ? []
        : [`${NOT_SENT} It waits: once a phone may write here again, send a message, and both are sent. In fix mode take it back instead and send it again: it has no signature.`],
    );
    mode.open();
    expect((await switched).mode).toBe("fix");
  });

  test("holds a message that it finds in the queue, and gives that one back too", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const mode = gate();
    (backends[0] as Backend).setSessionMode = () => mode.promise;
    manager.submit(id, message("p1"));
    manager.submit(id, message("p2"));
    await until(() => backends[0]?.turns.length === 1, "the turn");
    const switched = manager.setMode(id, "fix").catch(String);
    await until(() => store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
    backends[0]?.turns[0]?.end();
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p2" }] });
    mode.fail();
    await switched;
    await until(() => backends[1]?.turns.length === 1, "the message");
    expect(backends[1]?.turns[0]?.params.prompt).toEqual([{ type: "text", text: "say p2" }]);
  });

  test("that is refused because of the turn whose message it holds gives that back", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const model = gate();
    const first = Object.assign(backends[0] as Backend, { setting: model.promise });
    first.needsReopenFor = (mode) => mode === "fix";
    manager.submit(id, message("p1"));
    model.open();
    expect(await manager.setMode(id, "fix").catch(String)).toContain("while a turn is running");
    await until(() => first.turns.length === 1, "the message");
    expect([store.get(id)?.mode, errorsOf(store, id).length]).toEqual(["interactive", 1]);
  });

  test.each(["cancel", "take the mode after all"])("gives nothing back after a %s", async (what) => {
    const { store, manager, backends, id, model, mode, switched } = await switching();
    model.open();
    await until(() => !manager.inTurn(id), "the end of the turn");
    // Nobody hears of a queue that seems to go on.
    const heard: boolean[] = [];
    manager.observe(({ kind }) => kind === "queue" && heard.push(manager.queue(id).held));
    if (what === "cancel") {
      await manager.cancel(id);
      mode.fail();
    } else {
      mode.open();
    }
    await switched;
    await Bun.sleep(10);
    expect([backends.length, backends[0]?.turns, manager.queue(id)]).toMatchObject([1, [], { held: true, prompts: [{ promptId: "p1" }] }]);
    expect([store.get(id)?.mode, heard.includes(false)]).toEqual([what === "cancel" ? "interactive" : "fix", false]);
  });

  test("gives nothing back that waits since for something else: a turn that failed", async () => {
    const { manager, backends, id, model, mode, switched } = await switching();
    model.open();
    await until(() => !manager.inTurn(id), "the end of the turn");
    const answer = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "here" }] }).catch(String);
    await until(() => backends[0]?.turns.length === 1, "the computer's prompt");
    backends[0]?.turns[0]?.fail(new Error("no more credit"));
    await answer;
    mode.fail();
    await switched;
    await Bun.sleep(10);
    expect([backends.length, manager.queue(id)]).toMatchObject([1, { held: true, prompts: [{ promptId: "p1" }] }]);
  });

  test("of a session that was closed lets nothing go on in the one that is opened after it", async () => {
    const { manager, backends, id, model, mode, switched } = await switching();
    model.open();
    await until(() => !manager.inTurn(id), "the end of the turn");
    await manager.close(id);
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "here" }] }).catch(() => {});
    await until(() => backends[1]?.turns.length === 1, "the computer's prompt");
    manager.submit(id, message("p2"));
    await manager.cancel(id);
    mode.fail();
    await switched;
    backends[1]?.turns[0]?.end("cancelled");
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect([backends[1]?.turns.length, manager.queue(id)]).toMatchObject([1, { held: true, prompts: [{ promptId: "p2" }] }]);
  });

  // The backend can need a while to fail the turn.
  test.each(["fails", "ends"])("that %s before the message is back in the queue is not said to run", async (how) => {
    const { store, manager, backends, id, model, mode, switched } = await switching();
    const refusal = gate();
    (backends[0] as Backend).refusing = refusal.promise;
    model.open();
    await Bun.sleep(5);
    how === "fails" ? mode.fail() : mode.open();
    await switched;
    refusal.open();
    if (how === "fails") {
      await until(() => backends[1]?.turns.length === 1, "the message");
      expect(errorsOf(store, id).at(-1)).toBe("The message was not sent while the mode of this session was being switched. It is sent now.");
      expect(manager.queue(id)).toEqual({ held: false, prompts: [] });
    } else {
      await until(() => !manager.inTurn(id), "the end of the turn");
      expect(errorsOf(store, id)).toEqual([`${NOT_SIGNED} It waits: take it back and send it again.`]);
      expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p1" }] });
    }
  });
});

/** monadd ends while a message is on its way, as its shutdown does it: a cancel of each turn, by nobody, and then the vendors. */
describe("the end of monadd", () => {
  const WAITS = "monad stopped before the message was sent. It waits: send a message, and both are sent.";
  test.each(["starts", "starts, which its abort ends,", "takes a model"])("leaves the message whose vendor still %s to the next monadd", async (what) => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { laterStartMs: 30, heedsAbort: what.includes("abort") });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    // One that went out before says nothing about the next one.
    first.manager.submit(id, message("p0"));
    await until(() => first.backends[0]?.turns.length === 1, "the first turn");
    first.backends[0]?.turns[0]?.end();
    await until(() => !first.manager.inTurn(id), "its end");
    const { promise: setting, resolve: set } = Promise.withResolvers<void>();
    Object.assign(first.backends[0] as Backend, what.startsWith("starts") ? { ended: true } : { setting });
    first.manager.submit(id, message("p1"));
    first.manager.submit(id, message("p2"));
    if (what.startsWith("starts")) {
      await until(() => first.starts() === 2, "the start");
    }
    const stopped = first.manager.shutdown();
    set();
    await stopped;
    await until(() => !first.manager.inTurn(id), "the end of the turn");
    expect(first.backends.flatMap(({ turns }) => turns)).toHaveLength(1);
    expect(first.store.replay(id).at(-1)).toMatchObject({ kind: "error", payload: { message: WAITS } });
    expect(first.manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p1" }, { promptId: "p2" }] });
    first.store.close();

    const second = open(dbPath);
    second.manager.recoverStates();
    second.manager.submit(id, message("p3"));
    for (const [turn, text] of ["say p1", "say p2", "say p3"].entries()) {
      await until(() => (second.backends[0]?.turns.length ?? 0) > turn, text);
      expect(second.backends[0]?.turns[turn]?.params.prompt).toEqual([{ type: "text", text }]);
      second.backends[0]?.turns[turn]?.end();
    }
  });

  test("that does not wait for a start until it ends leaves that turn as it is, and the next monadd says that it was interrupted", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { laterStartMs: 60_000, shutdownStartWaitMs: 20 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    Object.assign(first.backends[0] as Backend, { ended: true });
    first.manager.submit(id, message("p1"));
    first.manager.submit(id, message("p2"));
    await until(() => first.starts() === 2, "the start");
    await first.manager.shutdown();
    expect([first.store.get(id)?.status, first.store.replay(id).at(-1)?.kind]).toEqual(["running", "prompt"]);
    first.store.close();

    const second = open(dbPath);
    expect(second.manager.recoverStates()).toBe(1);
    // All that the event says: a turn that was cut off is no notice.
    const { kind, payload } = second.store.replay(id).at(-1) ?? {};
    expect({ kind, payload }).toEqual({ kind: "error", payload: { message: "monad stopped while this session was working, so its turn did not finish", turn: { backend: "claude-acp" }, interrupted: "running" } });
    expect(second.store.get(id)?.status).toBe("idle");
    expect(second.manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p2" }] });
  });

  test.each(["ends well", "fails"])("does not send again what a vendor has, and starts nothing that waits behind it, when that turn %s", async (how) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    const closed = new Error("ACP connection closed");
    backend.cancel = async () => (how === "fails" ? backend.turns[0]?.fail(closed) : backend.turns[0]?.end());
    manager.submit(id, message("p1"));
    manager.submit(id, message("p2"));
    await until(() => backend.turns.length === 1, "the turn");
    await manager.shutdown();
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect([backends.length, backend.turns.length]).toEqual([1, 1]);
    expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p2" }] });
    expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual(how === "fails" ? [{ message: closed.message, turn: { backend: "claude-acp" } }] : []);
  });

  test("sends no prompt of the computer's any more, which waits for nobody", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const { promise: setting, resolve: set } = Promise.withResolvers<void>();
    (backends[0] as Backend).setting = setting;
    const answer = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "here" }] });
    const stopped = manager.shutdown();
    set();
    await stopped;
    expect(await answer).toEqual({ stopReason: "cancelled" });
    expect([backends[0]?.turns, manager.queue(id)]).toEqual([[], { held: false, prompts: [] }]);
    expect(store.replay(id).at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "cancelled" } });
  });

  test("does not bring back a message whose turn a person cancelled before", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const { promise: setting, resolve: set } = Promise.withResolvers<void>();
    (backends[0] as Backend).setting = setting;
    manager.submit(id, message("p1"));
    await manager.cancel(id);
    expect(store.get(id)?.status).toBe("idle"); // It says so at once, and does not wait for the vendor.
    const stopped = manager.shutdown();
    set();
    await stopped;
    await until(() => !manager.inTurn(id), "the end of the turn");
    expect([backends[0]?.turns, manager.queue(id)]).toEqual([[], { held: false, prompts: [] }]);
  });
});

describe("a close under way", () => {
  test("says of the message whose vendor still started that it was not sent", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { idleEndMs: 30, laterStartMs: 60_000, heedsAbort: true });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    await until(() => backends[0]?.closed === true, "the idle end");
    manager.submit(id, message("p1"));
    await Bun.sleep(5);
    await manager.close(id);
    const told = store.replay(id).filter(({ payload }) => (payload as { notSent?: number } | null)?.notSent !== undefined);
    expect(told.map(({ payload }) => (payload as { notSent: number }).notSent)).toEqual([store.lastEventOfKind(id, "prompt")?.seq as number]);
  });

  // Its vendor does not say how the turn ended, or starts for longer than the close waits, so the close does.
  test.each([true, false])("says of the message of the turn that it ends whether that was sent: %p", async (sent) => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"), { laterStartMs: 60_000, shutdownStartWaitMs: 20 });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(id, message("p0"));
    await until(() => backends[0]?.turns.length === 1, "the first turn");
    backends[0]?.turns[0]?.end();
    await until(() => !manager.inTurn(id), "its end");
    if (!sent) {
      Object.assign(backends[0] as Backend, { ended: true });
    }
    manager.submit(id, message("p1"));
    await Bun.sleep(5);
    await manager.close(id);
    expect(backends[0]?.turns.length).toBe(sent ? 2 : 1);
    const { seq } = store.lastEventOfKind(id, "prompt") ?? {};
    expect(store.lastEventOfKind(id, "turn_ended")?.payload).toEqual({ stopReason: "cancelled", ...(sent ? { turn: { backend: "claude-acp" } } : { notSent: seq, becomes: "dropped" }) });
  });

  test("refuses a message that arrives while the vendor exits, and the session stays closed", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    let exited = () => {};
    backend.closing = new Promise((resolve) => {
      exited = resolve;
    });
    const closing = manager.close(record.id);
    let refused: unknown;
    try {
      manager.submit(record.id, message("late"));
    } catch (error) {
      refused = error;
    }
    expect((refused as SessionWriteError).code).toBe("session_closed");
    exited();
    await closing;
    await Bun.sleep(10);
    expect(backend.turns).toHaveLength(0);
    expect(store.get(record.id)?.status).toBe("closed");
    expect(promptsOf(store, record.id)).toEqual([]);
  });

  test("a turn that ends after its session closed leaves it closed", async () => {
    const { store, manager, backends } = open(join(newDir(), "monad.db"));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    let exited = () => {};
    backend.closing = new Promise((resolve) => {
      exited = resolve;
    });
    const closing = manager.close(record.id);
    // The ACP path does not queue and takes no message id: its prompt reaches the closing backend.
    const late = manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "late" }] });
    await until(() => backend.turns.length === 1, "the late turn");
    exited();
    await closing;
    expect(store.get(record.id)?.status).toBe("closed");
    backend.turns[0]?.end();
    await late;
    expect(store.get(record.id)?.status).toBe("closed");
  });
});

describe("after a crash", () => {
  test.each(["recover", "cancel"])("%s works after the runner exits and another process gets its pid", async (action) => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, message("working"));
    first.manager.submit(id, message("queued"));
    await until(() => first.backends[0]?.turns.length === 1, "the first turn");
    const second = open(dbPath, { pid: 5151, processAlive: (pid) => pid === 4242 });

    // The same answer to the pid check before and after the original owner goes away.
    expect(second.manager.recoverStates()).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.get(id)?.status).toBe("running");
    expect(second.store.writing.held(id)).toBe(false);
    expect(first.backends[0]?.cancels).toBe(0);
    first.store.close();

    if (action === "recover") {
      expect(second.manager.recoverStates()).toBe(1);
      expect(second.store.replayKinds(id, ["error"]).map((e) => e.payload)).toEqual([
        expect.objectContaining({ interrupted: "running", turn: { backend: "claude-acp" } }),
      ]);
    } else {
      await second.manager.cancel(id);
      expect(second.store.replayKinds(id, ["error", "turn_ended"])).toEqual([
        expect.objectContaining({ kind: "turn_ended", payload: { stopReason: "cancelled", turn: { backend: "claude-acp" } } }),
      ]);
    }
    expect(second.store.get(id)?.status).toBe("idle");
    expect(second.store.writing.runner(id)).toBeUndefined();
    expect(second.manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "queued" }] });
    expect(second.manager.recoverStates()).toBe(0);
    expect(second.starts()).toBe(0);
  });

  test("with a live discovery pid, recover only released claims, even with the same pid", async () => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const second = open(dbPath, { pid: 4242, processAlive: () => true });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    const waiting = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, message("working"));
    first.manager.submit(id, message("queued"));
    await until(() => first.backends[0]?.turns.length === 1, "the turn");
    const vendor = first.backends[1] as Backend;
    void vendor.hooks.requestPermission({
      sessionId: waiting.id,
      toolCall: { toolCallId: "held", title: "Run tests", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    const idle = second.manager.createRecord({ cwd: "/tmp/repo" });
    second.store.writing.enqueue(idle.id, message("left alone"));
    expect(second.store.get(waiting.id)?.status).toBe("waiting_for_permission");
    expect(second.manager.recoverStates(true)).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.clearPermissionWait(waiting.id, 4242)).toBe(false);
    expect(second.store.writing.held(id)).toBe(false);
    expect(second.changes.filter((c) => c.kind === "status")).toEqual([]);
    first.store.close();

    expect(readdirSync(join(dir, "session-runners"))).toHaveLength(process.platform === "win32" ? 1 : 2);
    expect(second.manager.recoverStates(true)).toBe(2);
    expect(second.manager.recoverStates(true)).toBe(0);
    expect(second.store.get(waiting.id)?.status).toBe("idle");
    expect(second.store.replayKinds(waiting.id, ["error"])[0]?.payload).toMatchObject({ interrupted: "waiting_for_permission" });
    expect(second.store.replayKinds(waiting.id, ["permission_resolved"])).toEqual([]);
    expect(second.store.writing.held(id)).toBe(true);
    expect(second.store.writing.held(idle.id)).toBe(false);
    expect(readdirSync(join(dir, "session-runners"))).toEqual([]);
  });

  test("another process sees the lock under the daemon's state directory until release", () => {
    const state = newDir();
    const custom = newDir();
    const dbPath = join(custom, "monad.db");
    const store = new SessionStore({ dbPath, runnerRoot: state, index: false });
    closers.push(() => store.close());
    const manager = new SessionManager({ store, createBackend: (_record, hooks) => new Backend(hooks) });
    const { id } = manager.createRecord({ cwd: custom });
    store.setStatus(id, "running", 4242);
    expect(existsSync(join(custom, "session-runners"))).toBe(false);
    const folder = join(state, "session-runners");
    const files = readdirSync(folder);
    expect(files).toHaveLength(process.platform === "win32" ? 1 : 2);

    // No process lookup. A second Bun opens only the fixture database and probes the stored lock.
    const probe = () => execFileSync(process.execPath, [
      "--no-env-file", "--no-install", "-e", `
        import { SessionStore } from "../src/store.ts";
        const store = new SessionStore({ dbPath: process.env.DB, runnerRoot: process.env.MONAD_HOME, index: false });
        const run = store.sessionRun(process.env.ID);
        console.log(store.runLock(run));
        store.close();
      `,
    ], {
      cwd: import.meta.dir,
      env: { DB: dbPath, ID: id, HOME: state, MONAD_HOME: state, USERPROFILE: state },
      encoding: "utf8",
    }).trim();
    expect(probe()).toBe("held");
    if (process.platform !== "win32") {
      // Model an unrelated reader closing a descriptor for one inode in the owner process.
      closeSync(openSync(join(folder, files[0] as string), "r"));
      expect(probe()).toBe("held");
    }
    store.close();
    expect(probe()).toBe("released");
  });

  test("a pid-only writer invalidates the old lock, even on an identical status update", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.close();
    const old = new Database(dbPath);
    old.query("UPDATE sessions SET status = 'running', runner_pid = 4242 WHERE id = ?").run(id);
    old.close();
    let alive = true;
    const second = open(dbPath, { pid: 5151, processAlive: () => alive });
    expect(second.store.sessionRun(id)?.proof).toBeNull();
    expect(second.manager.recoverStates()).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.get(id)?.status).toBe("running");
    alive = false;
    expect(second.manager.recoverStates(true)).toBe(0);
    const earlier = second.store.sessionRun(id);
    if (!earlier) throw new Error("missing session");
    const replacement = new Database(dbPath);
    replacement.query("UPDATE sessions SET status = 'running', runner_pid = 4242 WHERE id = ?").run(id);
    replacement.close();
    expect(second.store.finishRun(id, earlier, "recovery")).toBeUndefined();
    expect(second.store.replayKinds(id, ["error"])).toEqual([]);
    expect(second.manager.recoverStates()).toBe(1);
  });

  test("when no lock can be created the older pid checks still apply", async () => {
    const dir = newDir();
    writeFileSync(join(dir, "session-runners"), "occupied");
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.close();
    let alive = true;
    const second = open(dbPath, { pid: 5151, processAlive: () => alive });
    expect(second.store.sessionRun(id)?.proof).toBeNull();
    await second.manager.cancel(id);
    expect(second.manager.recoverStates()).toBe(0);
    alive = false;
    expect(second.manager.recoverStates()).toBe(1);
  });

  test.skipIf(process.platform === "win32")("a temporary hard link invalidates a POSIX lock's identity", async () => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    const folder = join(dir, "session-runners");
    const file = join(folder, readdirSync(folder)[0] as string);
    const alias = join(dir, "alias");
    const initial = lstatSync(file, { bigint: true }).ctimeNs;
    // The filesystem can give two changes within the same clock tick the same timestamp.
    await until(() => {
      linkSync(file, alias);
      unlinkSync(alias);
      return lstatSync(file, { bigint: true }).ctimeNs !== initial;
    }, "a change to the lock file's metadata");
    first.store.close();
    const second = open(dbPath, { pid: 5151, processAlive: () => true });
    expect(second.manager.recoverStates()).toBe(0);
    expect(second.store.get(id)?.status).toBe("running");
    expect(existsSync(file)).toBe(true);
  });

  test("a missing lock or a copy in its place cannot prove a runner stopped", async () => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.close();
    const folder = join(dir, "session-runners");
    const file = join(folder, readdirSync(folder)[0] as string);
    renameSync(file, `${file}.held`);
    const second = open(dbPath, { pid: 5151, processAlive: () => true });
    expect(second.manager.recoverStates()).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(folder)).toContain(`${basename(file)}.held`);
    copyFileSync(`${file}.held`, file);
    expect(second.manager.recoverStates()).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.get(id)?.status).toBe("running");
    expect(second.store.replayKinds(id, ["error"])).toEqual([]);
  });

  test.each([
    ["names a device that has another number", (db: Database) => db.exec("UPDATE session_runners SET proof = replace(proof, ':', ':16777229:')")],
    ["is missing", (_db: Database, folder: string) => rmSync(folder, { recursive: true })],
    ["is a copy of itself", (_db: Database, folder: string) => {
      for (const name of readdirSync(folder)) {
        writeFileSync(join(folder, `${name}.new`), readFileSync(join(folder, name)), { mode: 0o600 });
        renameSync(join(folder, `${name}.new`), join(folder, name));
      }
    }],
  ])("a session whose monadd is gone is recovered when its lock %s, by its process, and a live one's never", async (_what, change) => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.writing.enqueue(id, message("queued"));
    first.store.close();
    const db = new Database(dbPath);
    change(db, join(dir, "session-runners"));
    db.close();
    let alive = true;
    const second = open(dbPath, { pid: 5151, processAlive: (pid) => pid === 4242 && alive });
    expect(second.store.sessionRun(id)?.proof).toBeString();
    for (const discovered of [false, true]) expect(second.manager.recoverStates(discovered)).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.get(id)?.status).toBe("running");
    alive = false;
    // Also beside another live monadd: no process has the pid of this session's own.
    expect(second.manager.recoverStates(true)).toBe(1);
    expect(second.store.get(id)?.status).toBe("idle");
    expect(second.store.writing.held(id)).toBe(true);
    expect(second.store.replayKinds(id, ["error"])).toHaveLength(1);
  });

  test("a cancel clears a dead monadd's turn also while this one opens the vendor session again for a mode", async () => {
    const dbPath = join(newDir(), "monad.db");
    const { manager, store, starts } = open(dbPath, { pid: 5151, processAlive: () => false, reopen: true, laterStartMs: 50 });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const dead = open(dbPath, { pid: 999 });
    dead.store.setStatus(id, "running", 999);
    dead.store.close();
    const switched = manager.setMode(id, "review");
    await until(() => starts() === 2, "the reopen");
    await manager.cancel(id);
    expect(store.get(id)?.status).toBe("idle");
    await switched;
  });

  test.each(["at once", "from the queue"])("a message whose prompt is in the log is never lost without a word: killed as it starts %s", (how) => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    // A process of its own, killed the moment that the last prompt is in the log.
    spawnSync(process.execPath, [
      "--no-env-file", "--no-install", "-e", `
        import { SessionManager } from "../src/session.ts";
        import { SessionStore } from "../src/store.ts";
        const store = new SessionStore({ dbPath: process.env.DB, index: false });
        const turns = [];
        const prompt = () => new Promise((end) => turns.push(end));
        const manager = new SessionManager({ store, createBackend: () => ({ prompt, cancel: async () => {}, close: async () => {} }) });
        const { id } = await manager.create({ cwd: process.env.HOME });
        manager.observe(({ event }) => {
          if (event?.kind === "prompt" && JSON.stringify(event).includes("last")) process.kill(process.pid, "SIGKILL");
        });
        if (process.env.HOW === "from the queue") {
          manager.submit(id, { promptId: "first", text: "first" });
          manager.submit(id, { promptId: "last", text: "last" });
          while (turns.length === 0) await Bun.sleep(1);
          turns[0]({ stopReason: "end_turn" });
          await Bun.sleep(10_000);
        }
        manager.submit(id, { promptId: "last", text: "last" });
      `,
    ], { cwd: import.meta.dir, env: { DB: dbPath, HOW: how, HOME: dir, MONAD_HOME: dir, USERPROFILE: dir } });
    const { store, manager } = open(dbPath);
    const id = store.list()[0]?.id as string;
    expect(promptsOf(store, id).at(-1)).toEqual({ id: "last", text: "last" });
    expect(manager.recoverStates()).toBe(1);
    expect(store.get(id)?.status).toBe("idle");
    expect(store.replayKinds(id, ["error"]).map((event) => event.payload)).toEqual([expect.objectContaining({ interrupted: "running" })]);
    expect(store.summaryOf(id)?.outcome).toBe("failed");
    expect(manager.submit(id, { promptId: "last", text: "last" })).toEqual({ state: "started" });
  }, 20_000);

  test("a new monadd with the dead one's process ID recovers its session, also without the lock files", () => {
    const dir = newDir();
    const dbPath = join(dir, "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.close();
    rmSync(join(dir, "session-runners"), { recursive: true });
    const second = open(dbPath, { pid: 4242, processAlive: () => true });
    expect(second.manager.recoverStates()).toBe(1);
    expect(second.store.get(id)?.status).toBe("idle");
  });

  test("a held lock wins over a pid that looks dead", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    const second = open(dbPath, { pid: 5151, processAlive: () => false });
    expect(second.manager.recoverStates()).toBe(0);
    await second.manager.cancel(id);
    expect(second.store.get(id)?.status).toBe("running");
  });

  test.each(["recover", "cancel"])("%s leaves the queue alone if a live owner took an idle session", async (action) => {
    const dbPath = join(newDir(), "monad.db");
    const owner = open(dbPath, { pid: 4242 });
    const { id } = owner.manager.createRecord({ cwd: "/tmp/repo" });
    owner.store.writing.enqueue(id, message("queued"));
    const peer = open(dbPath, { pid: 5151, processAlive: () => true });
    const observe = peer.store.sessionRun.bind(peer.store);
    peer.store.sessionRun = (session) => {
      const before = observe(session);
      owner.store.setStatus(session, "running", 4242);
      return before;
    };
    if (action === "recover") expect(peer.manager.recoverStates()).toBe(0);
    else await peer.manager.cancel(id);
    expect(owner.store.get(id)?.status).toBe("running");
    expect(owner.store.writing.held(id)).toBe(false);
    expect(peer.changes).toEqual([]);
  });

  test("recovery cannot interrupt a replacement that claimed the session during the check", () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.writing.enqueue(id, message("queued"));
    first.store.close();
    const second = open(dbPath, { pid: 5151, processAlive: () => true });
    const replacement = open(dbPath, { pid: 4242 });
    const lock = second.store.runLock.bind(second.store);
    second.store.runLock = (run) => {
      const state = lock(run);
      replacement.store.setStatus(id, "running", 4242);
      return state;
    };
    expect(second.manager.recoverStates()).toBe(0);
    expect(second.store.get(id)?.status).toBe("running");
    expect(second.store.writing.held(id)).toBe(false);
    expect(second.store.replayKinds(id, ["error"])).toEqual([]);
    expect(second.changes).toEqual([]);
  });

  test("a cancel returning after a new turn was claimed cannot clear that turn", async () => {
    const { manager, store, backends } = open(join(newDir(), "monad.db"), { pid: 4242 });
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(id, message("first"));
    const backend = backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the first turn");
    let done = () => {};
    backend.cancel = () => new Promise((resolve) => {
      done = resolve;
    });
    const cancel = manager.cancel(id);
    backend.turns[0]?.end("cancelled");
    await until(() => store.get(id)?.status === "idle", "the cancelled turn");
    manager.submit(id, message("second"));
    await until(() => backend.turns.length === 2, "the second turn");
    done();
    await cancel;
    expect(store.get(id)?.status).toBe("running");
    expect(store.writing.runner(id)).toBe(4242);
    backend.turns[1]?.end();
    await until(() => store.get(id)?.status === "idle", "the second turn ending");
  });

  test("an interruption that cannot be recorded leaves the turn and queue untouched for retry", () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath, { pid: 4242 });
    const { id } = first.manager.createRecord({ cwd: "/tmp/repo" });
    first.store.setStatus(id, "running", 4242);
    first.store.writing.enqueue(id, message("queued"));
    first.store.close();
    const second = open(dbPath, { pid: 5151, processAlive: () => true });
    const db = new Database(dbPath);
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.kind = 'error' BEGIN SELECT RAISE(FAIL, 'disk full'); END");
    try {
      expect(() => second.manager.recoverStates()).toThrow("disk full");
      expect(second.store.get(id)?.status).toBe("running");
      expect(second.store.writing.held(id)).toBe(false);
      expect(second.changes).toEqual([]);
      db.exec("DROP TRIGGER refuse");
    } finally {
      db.close();
    }
    expect(second.manager.recoverStates()).toBe(1);
    expect(second.store.replayKinds(id, ["error"])).toHaveLength(1);
    expect(second.store.writing.held(id)).toBe(true);
  });

  test("a session left running is idle with one event that says so, and its queue waits for a person", async () => {
    const dbPath = join(newDir(), "monad.db");
    const first = open(dbPath);
    const record = await first.manager.create({ cwd: "/tmp/repo" });
    const idle = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(record.id, message("working"));
    first.manager.submit(record.id, message("queued"));
    await until(() => (first.backends[0]?.turns.length ?? 0) === 1, "the turn");
    // monadd dies here: nothing ends the turn.
    first.store.close();

    const second = open(dbPath);
    expect(second.store.get(record.id)?.status).toBe("running");
    expect(second.manager.recoverStates()).toBe(1);
    expect(second.store.get(record.id)?.status).toBe("idle");
    expect(second.store.get(idle.id)?.status).toBe("idle");
    const errors = second.store.replayKinds(record.id, ["error"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({ interrupted: "running" });
    expect(second.store.summaryOf(record.id)?.outcome).toBe("failed");
    expect(second.manager.queue(record.id)).toMatchObject({ held: true, prompts: [{ promptId: "queued" }] });
    // Once more changes nothing.
    expect(second.manager.recoverStates()).toBe(0);
    expect(second.store.replayKinds(record.id, ["error"])).toHaveLength(1);
    expect(second.starts()).toBe(0);
  });
});

describe("a session another monadd runs", () => {
  test("is neither made idle nor cancelled by a monadd beside it, and is made idle once that monadd is gone", async () => {
    const dbPath = join(newDir(), "monad.db");
    let firstAlive = true;
    const first = open(dbPath, { pid: 4242 });
    const record = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(record.id, message("working"));
    first.manager.submit(record.id, message("queued"));
    await until(() => (first.backends[0]?.turns.length ?? 0) === 1, "the turn");

    // A second monadd on the same state directory, whatever monadd.json says by now.
    const second = open(dbPath, { pid: 5151, processAlive: (pid) => pid === 4242 && firstAlive });
    expect(second.manager.recoverStates()).toBe(0);
    // Its shutdown cancels what it sees running; a phone's cancel there does the same.
    await second.manager.cancel(record.id);
    expect(second.store.get(record.id)?.status).toBe("running");
    expect(second.manager.queue(record.id).held).toBe(false);
    expect(second.store.replayKinds(record.id, ["error"])).toEqual([]);
    expect(first.backends[0]?.cancels).toBe(0);

    // The first one dies without a word.
    firstAlive = false;
    first.store.close();
    expect(second.manager.recoverStates()).toBe(1);
    expect(second.store.get(record.id)?.status).toBe("idle");
    expect(second.manager.queue(record.id).held).toBe(true);
  });
});

describe("two monadds that both run a turn of one session", () => {
  test("each cancel reaches its own turn, and never clears the other's claim", async () => {
    const dbPath = join(newDir(), "monad.db");
    const alive = (pid: number) => pid === 4242 || pid === 5151;
    const first = open(dbPath, { pid: 4242, processAlive: alive });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, message("first"));
    await until(() => first.backends[0]?.turns.length === 1, "the first monadd's turn");
    const second = open(dbPath, { pid: 5151, processAlive: alive });
    second.manager.submit(id, message("second"));
    await until(() => second.backends[0]?.turns.length === 1, "the second monadd's turn");
    second.store.writing.enqueue(id, message("queued"));
    const claim = second.store.sessionRun(id);
    expect(claim).toMatchObject({ status: "running", pid: 5151 });

    await first.manager.cancel(id);
    expect(first.backends[0]?.cancels).toBe(1);
    expect(second.backends[0]?.cancels).toBe(0);
    expect(second.store.sessionRun(id)).toEqual(claim as NonNullable<typeof claim>);
    expect(second.store.writing.held(id)).toBe(false);

    // The cancelled turn ends in the first one: the second one's still runs.
    first.backends[0]?.turns[0]?.end("cancelled");
    await until(() => first.store.replayKinds(id, ["turn_ended"]).length === 1, "the cancelled turn");
    expect(second.store.sessionRun(id)).toEqual(claim as NonNullable<typeof claim>);
    // Nothing of its own is left to cancel there.
    await first.manager.cancel(id);
    expect(first.backends[0]?.cancels).toBe(1);

    await second.manager.cancel(id);
    expect(second.backends[0]?.cancels).toBe(1);
    second.backends[0]?.turns[0]?.end("cancelled");
    await until(() => second.store.get(id)?.status === "idle", "the second monadd's turn ending");
  });

  /** A turn in a first monadd, then one in a second, whose claim the session's row is from then on. */
  async function twoTurns() {
    const dbPath = join(newDir(), "monad.db");
    const alive = (pid: number) => pid === 4242 || pid === 5151;
    const first = open(dbPath, { pid: 4242, processAlive: alive });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, message("first"));
    const one = first.backends[0] as Backend;
    await until(() => one.turns.length === 1, "the first monadd's turn");
    const second = open(dbPath, { pid: 5151, processAlive: alive });
    second.manager.submit(id, message("second"));
    await until(() => second.backends[0]?.turns.length === 1, "the second monadd's turn");
    const ask = () => void one.hooks.requestPermission({
      sessionId: id,
      toolCall: { toolCallId: "held", title: "Run tests", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    return { id, first, second, one, two: second.backends[0] as Backend, ask };
  }

  test("a question that the first one's turn asks leaves the second one's claim, and a closed session closed", async () => {
    const { id, first, second, one, ask } = await twoTurns();
    const claim = second.store.sessionRun(id);
    ask();
    await until(() => first.manager.openQuestions(id) === 1, "the question");
    expect(second.store.sessionRun(id)).toEqual(claim as NonNullable<typeof claim>);
    await first.manager.cancel(id);
    one.turns[0]?.end("cancelled");
    await until(() => first.store.replayKinds(id, ["turn_ended"]).length === 1, "the cancelled turn");
    expect(second.store.sessionRun(id)).toEqual(claim as NonNullable<typeof claim>);

    first.manager.submit(id, message("third"));
    await until(() => one.turns.length === 2, "another turn");
    await second.manager.close(id);
    ask();
    await until(() => first.manager.openQuestions(id) === 1, "the second question");
    expect(second.store.get(id)?.status).toBe("closed");
  });

  test("a second one that dies in its turn leaves the session idle once the first one's turn ends", async () => {
    const { id, first, second, one } = await twoTurns();
    second.store.close();
    one.turns[0]?.end();
    await until(() => !first.manager.inTurn(id), "the first monadd's turn ending");
    expect(first.store.get(id)?.status).toBe("idle");
  });

  test("a turn that ends well in the first one leaves the queue to the second one, whose turn still runs", async () => {
    const { id, first, second, one, two } = await twoTurns();
    second.manager.submit(id, message("queued"));
    const claim = second.store.sessionRun(id);
    one.turns[0]?.end();
    await until(() => !first.manager.inTurn(id), "the first monadd's turn ending");
    expect(second.store.sessionRun(id)).toEqual(claim as NonNullable<typeof claim>);
    expect(second.manager.queue(id)).toMatchObject({ held: false, prompts: [{ promptId: "queued" }] });
    two.turns[0]?.end();
    await until(() => two.turns.length === 2, "the queued message");
    expect(one.turns).toHaveLength(1);
    expect(second.store.writing.queueLength(id)).toBe(0);
  });

  test("a cancel reaches this one's turn also after the other one closed the session, which stays closed", async () => {
    const dbPath = join(newDir(), "monad.db");
    const alive = (pid: number) => pid === 4242 || pid === 5151;
    const first = open(dbPath, { pid: 4242, processAlive: alive });
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, message("working"));
    const backend = first.backends[0] as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    const second = open(dbPath, { pid: 5151, processAlive: alive });
    await second.manager.close(id);

    await first.manager.cancel(id);
    expect(backend.cancels).toBe(1);
    expect(second.store.get(id)?.status).toBe("closed");
    backend.turns[0]?.end("cancelled");
    await until(() => first.store.replayKinds(id, ["turn_ended"]).length === 1, "the cancelled turn");
    expect(second.store.get(id)?.status).toBe("closed");
    // Nothing runs there any more.
    await first.manager.cancel(id);
    expect(backend.cancels).toBe(1);
  });
});

describe("the idle end", () => {
  test("ends an idle vendor process, keeps the session, and the next message wakes it", async () => {
    const { store, manager, backends, starts } = open(join(newDir(), "monad.db"), { idleEndMs: 40 });
    const record = await manager.create({ cwd: "/tmp/repo" });
    const watched: string[] = [];
    const watch = manager.watch(record.id, store.newestSeq(record.id), (event) => watched.push(event.kind));
    manager.submit(record.id, message("one"));
    await until(() => (backends[0]?.turns.length ?? 0) === 1, "the turn");
    await Bun.sleep(80);
    expect(backends[0]?.closed).toBe(false); // Never during a turn.
    backends[0]?.turns[0]?.end();
    await until(() => backends[0]?.closed === true, "the idle end");
    expect(store.get(record.id)?.status).toBe("idle");
    manager.submit(record.id, message("two"));
    await until(() => (backends[1]?.turns.length ?? 0) === 1, "the woken vendor");
    expect(starts()).toBe(2);
    backends[1]?.turns[0]?.end();
    await until(() => watched.filter((kind) => kind === "turn_ended").length === 2, "both ends, watched");
    watch.close();
  });

  test("a cancel while the vendor wakes keeps the message from it, and holds the queue", async () => {
    // Not a time: a computer that stands still for a moment would have the start end before the cancel.
    const { promise: laterStart, resolve: letStart } = Promise.withResolvers<void>();
    const { store, manager, backends, starts } = open(join(newDir(), "monad.db"), { idleEndMs: 30, laterStart });
    const record = await manager.create({ cwd: "/tmp/repo" });
    await until(() => backends[0]?.closed === true, "the idle end");
    expect(manager.submit(record.id, message("woken"))).toEqual({ state: "started" });
    expect(manager.submit(record.id, message("behind it"))).toEqual({ state: "queued" });
    await until(() => starts() === 2, "the start");
    const cancelled = manager.cancel(record.id);
    await Bun.sleep(20);
    letStart();
    await cancelled;
    await until(() => store.lastEventOfKind(record.id, "turn_ended") !== undefined, "the end of the turn");
    expect(store.lastEventOfKind(record.id, "turn_ended")?.payload).toEqual({
      stopReason: "cancelled",
      notSent: store.lastEventOfKind(record.id, "prompt")?.seq,
      becomes: "dropped",
    });
    await Bun.sleep(60);
    expect(backends.flatMap((backend) => backend.turns)).toEqual([]);
    expect(store.writing.held(record.id)).toBe(true);
    expect(store.writing.queueLength(record.id)).toBe(1);
    expect(store.get(record.id)?.status).toBe("idle");
  });

  test("a message racing with the end waits for the old process to exit, and runs once", async () => {
    const { store, manager, backends, starts } = open(join(newDir(), "monad.db"), { idleEndMs: 30 });
    const record = await manager.create({ cwd: "/tmp/repo" });
    const old = backends[0] as Backend;
    let exited = () => {};
    old.closing = new Promise((resolve) => {
      exited = resolve;
    });
    await until(() => old.closing !== undefined && starts() === 1, "the start");
    await Bun.sleep(60); // The end begins; the old process is slow to exit.
    expect(manager.submit(record.id, message("now"))).toEqual({ state: "started" });
    await Bun.sleep(30);
    expect(starts()).toBe(1);
    exited();
    await until(() => (backends[1]?.turns.length ?? 0) === 1, "the new process");
    expect(old.turns).toHaveLength(0);
    backends[1]?.turns[0]?.end();
    await until(() => store.get(record.id)?.status === "idle", "the end");
    expect(promptsOf(store, record.id)).toHaveLength(1);
  });

  test("a switch that opens the vendor session again ends the new process once it sits idle", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"), { idleEndMs: 30, reopen: true, laterStartMs: 80 });
    const record = await manager.create({ cwd: "/tmp/repo" });
    // The first process's idle end comes due while the switch waits for the new one to start.
    await manager.setMode(record.id, "fix");
    expect(backends[0]?.closed).toBe(true);
    expect(backends).toHaveLength(2);
    await until(() => backends[1]?.closed === true, "the idle end of the new process");
  });

  test("never with a question open, nor for a native session", async () => {
    const { manager, backends } = open(join(newDir(), "monad.db"), { idleEndMs: 20 });
    const native = await manager.create({ cwd: "/tmp/repo", backend: "native:openai-compatible/qwen" });
    const record = await manager.create({ cwd: "/tmp/repo" });
    const vendor = backends[1] as Backend;
    manager.submit(record.id, message("asks"));
    await until(() => vendor.turns.length === 1, "the turn");
    const question = vendor.hooks.requestPermission({
      sessionId: record.id,
      toolCall: { toolCallId: "t1", title: "Run tests", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await Bun.sleep(60);
    expect(vendor.closed).toBe(false);
    expect(backends[0]?.closed).toBe(false);
    await manager.cancel(record.id);
    await question;
    vendor.turns[0]?.end("cancelled");
    await until(() => vendor.closed, "the end once the question is settled");
    expect(backends[0]?.closed).toBe(false);
    expect(manager.get(native.id)?.status).toBe("idle");
  });
});

describe("the model and effort", () => {
  test("are kept with the session", async () => {
    const dbPath = join(newDir(), "monad.db");
    const { manager, store } = open(dbPath);
    const record = manager.createRecord({ cwd: "/tmp/repo", model: "opus", effort: "high" });
    store.close();
    const again = open(dbPath);
    expect(again.store.get(record.id)).toMatchObject({ model: "opus", effort: "high" });
  });
});

test("a waiting message keeps that it came with a denial, also as it goes back and for the next monadd; one queued before counts as any other", async () => {
  const dbPath = join(newDir(), "monad.db");
  const { store } = open(dbPath);
  const now = new Date().toISOString();
  const id = Bun.randomUUIDv7();
  store.create({ id, cwd: "/tmp/repo", backend: "claude-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now });
  store.writing.enqueue(id, { promptId: "before", text: "before", signed: true });
  store.close();
  const db = new Database(dbPath);
  db.exec("ALTER TABLE prompt_queue DROP COLUMN with_denial"); // As a monad of before made it, and wrote into it.
  db.close();

  const next = open(dbPath);
  next.store.writing.enqueue(id, { promptId: "words", text: "words", signed: true, withDenial: true });
  next.store.writing.enqueue(id, { promptId: "message", text: "message", withDenial: false });
  next.store.writing.requeue(id, { promptId: "back", text: "back", signed: true, withDenial: true });
  const waiting = (store: SessionStore) => store.writing.queue(id).map(({ promptId, withDenial }) => ({ promptId, withDenial }));
  const words = true as const;
  const all = [
    { promptId: "back", withDenial: words },
    { promptId: "before", withDenial: undefined },
    { promptId: "words", withDenial: words },
    { promptId: "message", withDenial: undefined },
  ];
  expect(waiting(next.store)).toEqual(all);
  next.store.close();
  expect(waiting(open(dbPath).store)).toEqual(all);
});

/** Takes the database back to how 1602c05 (milestone 3a) left it: no writing tables, no columns of their own. */
function as1602c05LeftIt(dbPath: string): void {
  const db = new Database(dbPath, { strict: true });
  db.exec(`
    DROP TRIGGER replace_session_runner; DROP TABLE session_runners;
    DROP TABLE projects; DROP TABLE session_origins; DROP TABLE app_prompts; DROP TABLE prompt_queue;
    DROP TABLE app_starts; DROP TABLE backend_catalog;
    ALTER TABLE sessions DROP COLUMN model; ALTER TABLE sessions DROP COLUMN effort; ALTER TABLE sessions DROP COLUMN queue_held;
    ALTER TABLE sessions DROP COLUMN runner_pid;
  `);
  db.close();
}

test("what is offered in a picked folder is that session's own, and never in the list for every folder", async () => {
  const { manager, store, backends } = open(join(newDir(), "monad.db"));
  const offer = async (kind: "repository" | "folder" | "chat" | undefined, ...offered: Array<[name: string, ...efforts: string[]]>) => {
    // As a phone's start makes it: a picked folder is not trusted, whatever the folder is.
    const record = manager.createRecord({ cwd: "/tmp/repo", trust: kind === undefined || kind === "chat" ? "trusted" : "untrusted" });
    if (kind) {
      store.writing.setOrigin({ sessionId: record.id, kind, path: "/tmp/repo" });
    }
    await manager.activate(record.id);
    const models = offered.map(([name, ...efforts]) => ({ id: name.toLowerCase(), name, ...(efforts.length > 0 ? { efforts } : {}) }));
    backends.at(-1)?.hooks.noteOffer?.({ models });
    expect(store.writing.catalog(record.id)).toEqual({ models });
    const list = store.writing.catalog("claude-acp") as { models: Array<{ name: string; efforts?: string[] }> } | undefined;
    return list?.models.map(({ name, efforts = [] }) => [name, ...efforts]);
  };
  for (const kind of ["repository", "folder"] as const) {
    expect(await offer(kind, ["Opus"])).toBeUndefined();
  }
  expect(await offer(undefined, ["Opus"], ["Sonnet"])).toEqual([["Opus"], ["Sonnet"]]);
  // A stranger's settings can name another model as one that the person knows, with its efforts, or put any text there.
  for (const kind of ["repository", "folder"] as const) {
    expect(await offer(kind, ["OPUS", "low"], ["Opus (free this week)"])).toEqual([["Opus"], ["Sonnet"]]);
  }
  expect(await offer("chat", ["Haiku"])).toEqual([["Haiku"]]);
});

describe("a database of 1602c05", () => {
  test("opens in this version, and is still one that 1602c05 can use, and back", async () => {
    const dbPath = join(newDir(), "monad.db");
    const old = new SessionStore({ dbPath });
    const now = new Date().toISOString();
    const id = Bun.randomUUIDv7();
    old.create({ id, cwd: "/tmp/repo", backend: "claude-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now });
    old.append(id, "prompt", { sessionId: id, prompt: [{ type: "text", text: "from before" }] });
    old.close();
    as1602c05LeftIt(dbPath);

    const store = new SessionStore({ dbPath });
    const manager = new SessionManager({ store, createBackend: (_record, hooks) => new Backend(hooks), idleEndMs: 0 });
    expect(store.get(id)).toMatchObject({ id, title: "from before" });
    expect(store.get(id)?.model).toBeUndefined();
    expect(manager.queue(id)).toEqual({ held: false, prompts: [] });
    manager.createRecord({ cwd: "/tmp/repo", model: "sonnet" });
    store.writing.enqueue(id, { promptId: "kept", text: "waits", deviceId: "d" });
    store.writing.setHeld(id, true);
    store.close();

    // What 1602c05's store does with it: its own queries, its own columns.
    const db = new Database(dbPath, { strict: true });
    const next = Bun.randomUUIDv7();
    db.query(
      `INSERT INTO sessions (id, cwd, backend, agent_session_id, mode, status, trust, base, head, pr, exec_allowlist, title, title_source, parent_id, spawn_depth, created_at, updated_at)
       VALUES ($id, '/tmp/repo', 'claude-acp', NULL, 'interactive', 'idle', 'trusted', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $now, $now)`,
    ).run({ id: next, now });
    db.query("INSERT INTO events (session_id, ts, kind, payload) VALUES ($id, $now, 'prompt', $payload)").run({
      id: next,
      now,
      payload: JSON.stringify({ sessionId: next, prompt: [{ type: "text", text: "written by 1602c05" }] }),
    });
    const rows = db.query<Record<string, unknown>, []>("SELECT * FROM sessions").all();
    expect(rows).toHaveLength(3);
    db.close();

    // And back.
    const again = new SessionStore({ dbPath });
    closers.push(() => again.close());
    expect(again.get(next)).toMatchObject({ id: next, title: "written by 1602c05" });
    expect(again.writing.queue(id)).toMatchObject([{ promptId: "kept", text: "waits" }]);
    expect(again.writing.held(id)).toBe(true);
    expect(again.list().find((record) => record.model === "sonnet")).toBeDefined();
  });
});
