import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionMode, SessionRecord } from "@aaroncx/protocol";
import { type SessionBackend, type SessionChange, SessionManager, SessionOptionError } from "../src/session.ts";
import { type RunOptions, SessionStore } from "../src/store.ts";
import type { SessionOrigin } from "../src/writing-tables.ts";

/**
 * Another model or effort for a session that is there (decision record 0014, "Model and effort"): when it holds, what
 * can never change, and what becomes of a message whose model the vendor refuses.
 */

setDefaultTimeout(60_000);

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
});

function newDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-options-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "monad.db");
}

interface Turn {
  text: string | undefined;
  /** What the backend was told to run it on. */
  on: RunOptions | undefined;
  end: (stopReason?: PromptResponse["stopReason"]) => void;
}

/** A manager whose vendor has the models that `offers` says at the time, and keeps what it was asked. */
function open(dbPath: string, options: { idleEndMs?: number; pid?: number; shutdownStartWaitMs?: number } = {}) {
  const store = new SessionStore({ dbPath, index: false });
  closers.push(() => store.close());
  const seen = { starts: [] as SessionRecord[], turns: [] as Turn[], modes: [] as SessionMode[], closed: 0 };
  const vendor = {
    offers: (_model: string | undefined): boolean => true,
    /** A start waits for it. */
    starting: undefined as Promise<void> | undefined,
    /** A switch of the mode in place waits for it, and fails as it does. */
    switching: undefined as Promise<void> | undefined,
    /** Its close waits for it. */
    closing: undefined as Promise<void> | undefined,
    /** A cancel waits for it. */
    cancelling: undefined as Promise<void> | undefined,
    /** Whether the vendor that runs now has to be opened again. */
    reopens: false,
    /** Ends the vendor that runs now, as a crash does. */
    die: () => {},
  };
  const check = (model: string | undefined) => {
    if (!vendor.offers(model)) {
      throw new SessionOptionError("model", `the vendor does not offer model "${model}"`);
    }
  };
  const manager = new SessionManager({
    store,
    idleEndMs: options.idleEndMs ?? 0,
    ...(options.shutdownStartWaitMs === undefined ? {} : { shutdownStartWaitMs: options.shutdownStartWaitMs }),
    ...(options.pid === undefined ? {} : { pid: options.pid, processAlive: () => true }),
    createBackend: async (record): Promise<SessionBackend> => {
      seen.starts.push(record);
      await vendor.starting;
      check(record.model);
      let on: RunOptions | undefined;
      let ended = false;
      vendor.reopens = false;
      vendor.die = () => {
        ended = true;
      };
      return {
        get ended() {
          return ended;
        },
        needsReopenFor: () => vendor.reopens,
        setSessionMode: async (mode) => {
          if (ended) {
            throw new Error("ACP connection closed");
          }
          seen.modes.push(mode);
          await vendor.switching;
          return undefined;
        },
        useOptions: (next) => {
          on = next;
        },
        prompt: async (params: PromptRequest, beforeSend) => {
          check(on?.model);
          beforeSend();
          const { promise, resolve } = Promise.withResolvers<PromptResponse>();
          const [block] = params.prompt;
          const text = block?.type === "text" ? block.text : undefined;
          seen.turns.push({ text, on, end: (stopReason = "end_turn") => resolve({ stopReason }) });
          return await promise;
        },
        cancel: async () => await vendor.cancelling,
        close: async () => {
          seen.closed += 1;
          await vendor.closing;
        },
      };
    },
  });
  closers.push(() => void manager.shutdown().catch(() => {}));
  const changes: SessionChange[] = [];
  manager.observe((change) => changes.push(change));
  return { store, manager, seen, vendor, changes };
}

async function until(ready: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 50_000;
  while (!ready()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

const claude = (model?: string, effort?: string): RunOptions => ({ backend: "claude-acp", model, effort });
const message = (promptId: string, signed = false) => ({ promptId, text: `say ${promptId}`, deviceId: "device-1", signed });
const phone = { kind: "device", deviceId: "device-1", name: "Phone" } as const;
type Open = ReturnType<typeof open>;
const waiting = ({ manager }: Open, id: string) => {
  const { held, prompts } = manager.queue(id);
  return { held, prompts: prompts.map(({ promptId }) => promptId) };
};
const modelsOf = ({ seen }: Open) => seen.turns.map(({ text, on }) => `${text}: ${on?.model}`);
const eventsOf = ({ store }: Open, id: string, kind: "prompt" | "error" | "options_changed") =>
  store.replay(id).filter((event) => event.kind === kind);
const firstPrompt = (monad: Open, id: string) => eventsOf(monad, id, "prompt")[0]?.seq;
const errorsOf = (monad: Open, id: string) => eventsOf(monad, id, "error").map(({ payload }) => (payload as { message: string }).message);
const idle = ({ store }: Open, id: string) => until(() => store.get(id)?.status === "idle", "the end of the turn");

describe("another model or effort", () => {
  test("during a turn holds from the next message, and is in the log and on the record", async () => {
    const monad = open(newDb());
    const { manager, seen, store, changes } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus", effort: "high" });
    manager.submit(id, message("p1"));
    await until(() => seen.turns.length === 1, "the turn");
    changes.length = 0;
    manager.setOptions(id, claude("sonnet"), phone);

    expect(store.get(id)).toMatchObject({ model: "sonnet", status: "running" });
    expect(store.get(id)?.effort).toBeUndefined();
    const [event] = eventsOf(monad, id, "options_changed");
    expect(event?.payload).toEqual({ backend: "claude-acp", model: "sonnet", by: "Phone", deviceId: "device-1" });
    expect(changes).toEqual([{ sessionId: id, kind: "event", event: event as NonNullable<typeof event> }]);
    expect(seen.turns[0]?.on).toEqual(claude("opus", "high"));

    seen.turns[0]?.end();
    await idle(monad, id);
    manager.submit(id, message("p2"));
    await until(() => seen.turns.length === 2, "the next turn");
    expect(seen.turns[1]?.on).toEqual(claude("sonnet"));
    expect(seen.starts).toHaveLength(1);
    seen.turns[1]?.end();
    await idle(monad, id);
  });

  test("while the vendor still starts for a message is not that message's", async () => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "opus" });
    first.store.close();

    // After a restart the vendor starts with the next message.
    const monad = open(dbPath);
    const { manager, seen, vendor } = monad;
    const gate = Promise.withResolvers<void>();
    vendor.starting = gate.promise;
    manager.submit(id, message("p1"));
    await until(() => seen.starts.length === 1, "the start");
    manager.setOptions(id, claude("sonnet"));
    manager.submit(id, message("p2"));
    gate.resolve();
    await until(() => seen.turns.length === 1, "the first turn");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second turn");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(seen.starts.map(({ model }) => model)).toEqual(["opus"]);
    expect(modelsOf(monad)).toEqual(["say p1: opus", "say p2: sonnet"]);
  });

  test("a waiting message runs with the model that holds as it starts", async () => {
    const monad = open(newDb());
    const { manager, seen } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    for (const each of ["p1", "p2", "p3"]) {
      manager.submit(id, message(each));
    }
    await until(() => seen.turns.length === 1, "the first turn");
    manager.setOptions(id, claude("opus"));
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second turn");
    manager.setOptions(id, claude("sonnet"));
    seen.turns[1]?.end();
    await until(() => seen.turns.length === 3, "the third turn");
    seen.turns[2]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p1: undefined", "say p2: opus", "say p3: sonnet"]);
  });

  test("runs after the idle end of the vendor's process and after a restart", async () => {
    const dbPath = newDb();
    const first = open(dbPath, { idleEndMs: 20 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "opus" });
    await until(() => first.seen.closed === 1, "the idle end");
    first.manager.setOptions(id, claude("sonnet", "low"));
    expect(first.seen.starts).toHaveLength(1);
    first.manager.submit(id, message("p1"));
    await until(() => first.seen.turns.length === 1, "the turn");
    expect(first.seen.starts[1]).toMatchObject({ model: "sonnet", effort: "low" });
    expect(first.seen.turns[0]?.on).toEqual(claude("sonnet", "low"));
    first.seen.turns[0]?.end();
    await idle(first, id);
    first.manager.setOptions(id, claude("haiku"));
    await first.manager.shutdown();
    first.store.close();

    const second = open(dbPath);
    second.manager.submit(id, message("p2"));
    await until(() => second.seen.turns.length === 1, "the turn after the restart");
    expect(second.seen.starts[0]?.model).toBe("haiku");
    expect(second.seen.turns[0]?.on).toEqual(claude("haiku"));
    second.seen.turns[0]?.end();
    await idle(second, id);
  });

  test("made in one monadd holds for the next turn of another that has the session open", async () => {
    const dbPath = newDb();
    const one = open(dbPath, { pid: 1001 });
    const { id } = await one.manager.create({ cwd: "/tmp/repo", model: "opus" });
    one.manager.submit(id, message("p1"));
    await until(() => one.seen.turns.length === 1, "the turn");
    const other = open(dbPath, { pid: 1002 });
    other.manager.setOptions(id, claude("sonnet"), phone);
    // The turn of the first one, its claim and its vendor are left alone.
    expect(one.store.get(id)).toMatchObject({ status: "running", model: "sonnet" });
    expect(other.seen.starts).toHaveLength(0);
    one.seen.turns[0]?.end();
    await idle(one, id);
    one.manager.submit(id, message("p2"));
    await until(() => one.seen.turns.length === 2, "the next turn");
    expect(modelsOf(one)).toEqual(["say p1: opus", "say p2: sonnet"]);
    one.seen.turns[1]?.end();
    await idle(one, id);
  });

  test("never changes the harness, the provider or the address, nor a closed session", async () => {
    const monad = open(newDb());
    const { manager, store } = monad;
    const vendor = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    const cloud = await manager.create({ cwd: "/tmp/repo", backend: "native:openai/gpt" });
    const local = await manager.create({ cwd: "/tmp/repo", backend: "native:openai-compatible/qwen@http://127.0.0.1:1/v1" });
    const refused: Array<[string, string]> = [
      [vendor.id, "native:openai/gpt"],
      [cloud.id, "claude-acp"],
      [cloud.id, "native:anthropic/gpt"],
      [cloud.id, "native:openai-compatible/gpt"],
      [cloud.id, "native"],
      [local.id, "native:openai-compatible/qwen"],
      [local.id, "native:openai-compatible/qwen@http://127.0.0.1:2/v1"],
    ];
    for (const [id, backend] of refused) {
      expect(() => manager.setOptions(id, { backend })).toThrow("stays on its harness and provider");
      expect(eventsOf(monad, id, "options_changed")).toEqual([]);
    }
    expect(store.list().map(({ backend, model }) => [backend, model])).toEqual([
      ["claude-acp", "opus"],
      ["native:openai/gpt", undefined],
      ["native:openai-compatible/qwen@http://127.0.0.1:1/v1", undefined],
    ]);

    // The loop's model is part of its id, and the log names it like any other.
    manager.setOptions(cloud.id, { backend: "native:openai/gpt-mini" });
    expect(store.get(cloud.id)?.backend).toBe("native:openai/gpt-mini");
    const [event] = eventsOf(monad, cloud.id, "options_changed");
    expect(event?.payload).toEqual({ backend: "native:openai/gpt-mini", model: "gpt-mini", by: "human" });

    await manager.close(vendor.id);
    expect(() => manager.setOptions(vendor.id, claude("sonnet"))).toThrow(expect.objectContaining({ code: "session_closed" }));
    expect(store.get(vendor.id)?.model).toBe("opus");
  });
});

describe("a model that the vendor refuses as a message starts", () => {
  /** A session with a running vendor, whose model the vendor offers no more. */
  async function refusing({ mode, kind }: { mode?: SessionMode; kind?: SessionOrigin["kind"] } = {}) {
    const monad = open(newDb());
    const { id } = await monad.manager.create({ cwd: "/tmp/repo", model: "gone", mode });
    if (kind) {
      monad.store.writing.setOrigin({ sessionId: id, kind, path: "/tmp/repo" });
    }
    monad.vendor.offers = (model) => model !== "gone";
    return { ...monad, id };
  }

  test.each([undefined, "repository"] as const)("says so and keeps the message in front, and another model lets it go on (picked: %p)", async (kind) => {
    const monad = await refusing({ kind });
    const { manager, seen, store, id } = monad;
    expect(manager.submit(id, message("p1"))).toEqual({ state: "started" });
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)).toEqual([
      'the vendor does not offer model "gone". The message waits: choose another model, and it is sent.',
    ]);
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model", promptId: "p1", waits: "choice" });
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    expect(manager.submit(id, message("p1"))).toEqual({ state: "queued" });
    expect(store.get(id)?.status).toBe("idle");

    // Another message tries the first one again, and stays behind it.
    manager.submit(id, message("p2"));
    await until(() => errorsOf(monad, id).length === 2, "the second refusal");
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1", "p2"] });
    expect(seen.turns).toEqual([]);

    manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: ["p2"] });
    await until(() => seen.turns.length === 1, "the first message");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second message");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet", "say p2: sonnet"]);
    expect(manager.submit(id, message("p1"))).toEqual({ state: "started" });
    expect(seen.turns).toHaveLength(2);
  });

  test("while the vendor starts: the message waits the same way, also after a restart", async () => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    first.store.close();
    const second = open(dbPath);
    second.vendor.offers = (model) => model !== "gone";
    second.manager.submit(id, message("p1", true));
    await until(() => errorsOf(second, id).length === 1, "the refusal");
    expect(waiting(second, id)).toEqual({ held: true, prompts: ["p1"] });
    expect(second.manager.queue(id).prompts[0]).toMatchObject({ text: "say p1", deviceId: "device-1", signed: true });
    second.store.close();

    // After a restart a queue waits for a message, whatever it waited for before.
    const third = open(dbPath);
    third.manager.recoverStates();
    third.manager.setOptions(id, claude("sonnet"));
    expect(waiting(third, id)).toEqual({ held: true, prompts: ["p1"] });
    third.manager.submit(id, message("p2"));
    await until(() => third.seen.turns.length === 1, "the first message");
    third.seen.turns[0]?.end();
    await until(() => third.seen.turns.length === 2, "the second message");
    third.seen.turns[1]?.end();
    await idle(third, id);
    expect(modelsOf(third)).toEqual(["say p1: sonnet", "say p2: sonnet"]);
  });

  test("a model chosen while the vendor was starting is taken at once", async () => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    first.store.close();
    const monad = open(dbPath);
    const { manager, seen, vendor } = monad;
    const gate = Promise.withResolvers<void>();
    vendor.starting = gate.promise;
    vendor.offers = (model) => model !== "gone";
    manager.submit(id, message("p1"));
    await until(() => seen.starts.length === 1, "the start");
    manager.setOptions(id, claude("sonnet"));
    gate.resolve();
    await until(() => seen.turns.length === 1, "the message");
    seen.turns[0]?.end();
    await idle(monad, id);
    const payload = { message: 'the vendor does not offer model "gone"', refused: "model", promptId: "p1", notSent: firstPrompt(monad, id) };
    expect(eventsOf(monad, id, "error").map((event) => event.payload)).toEqual([payload]);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });

  // The event says nothing of it, because no choice sends such a message: the queue does, and record 0014.
  test.each(["hold", "withdraw"] as const)("a model chosen meanwhile sends no message of a phone that may not write there any more: %s", async (verdict) => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    first.store.close();
    const monad = open(dbPath);
    const { manager, seen, vendor } = monad;
    const { promise, resolve } = Promise.withResolvers<void>();
    vendor.starting = promise;
    vendor.offers = (model) => model !== "gone";
    manager.submit(id, message("p1"));
    await until(() => seen.starts.length === 1, "the start");
    manager.setOptions(id, claude("sonnet"));
    let now: "start" | "hold" | "withdraw" = verdict;
    manager.gateQueue(() => now);
    resolve();
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({
      message: 'the vendor does not offer model "gone"',
      refused: "model",
      promptId: "p1",
      notSent: firstPrompt(monad, id),
    });
    const left = verdict === "hold" ? { held: true, prompts: ["p1"] } : { held: false, prompts: [] };
    expect(waiting(monad, id)).toEqual(left);
    manager.setOptions(id, claude("opus"));
    expect(waiting(monad, id)).toEqual(left);
    expect(seen.turns).toEqual([]);

    // Once it may write there again, a message lets the one that is held go on.
    now = "start";
    manager.submit(id, message("p2"));
    for (let turn = 0; turn < left.prompts.length + 1; turn += 1) {
      await until(() => seen.turns.length > turn, "the next message");
      seen.turns[turn]?.end();
    }
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual([...left.prompts, "p2"].map((promptId) => `say ${promptId}: opus`));
  });

  // Fix mode, and a folder that a phone picked and that was no repository. In a picked repository it is not so.
  const signed: Array<[string, SessionMode, SessionOrigin["kind"] | undefined]> = [
    ["in fix mode", "fix", undefined],
    ["in fix mode, in an own copy", "fix", "copy"],
    ["in a picked folder that was no repository", "interactive", "folder"],
  ];
  test.each(signed)("%s the message waits for a signed one, which another model is not", async (_where, mode, kind) => {
    const monad = await refusing({ mode, kind });
    const { manager, seen, vendor, id } = monad;
    manager.submit(id, message("p1", true));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)[0]).toEndWith("The message waits: choose another model and send a message, and both are sent.");
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model", promptId: "p1", waits: "message" });
    manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });

    // Nor is one that is chosen while the vendor starts, before it refuses the model of before.
    manager.setOptions(id, claude("gone"), phone);
    vendor.die();
    const gate = Promise.withResolvers<void>();
    vendor.starting = gate.promise;
    const starts = seen.starts.length;
    manager.submit(id, message("p2", true));
    await until(() => seen.starts.length > starts, "the start");
    manager.setOptions(id, claude("sonnet"), phone);
    gate.resolve();
    await until(() => errorsOf(monad, id).length === 2, "the second refusal");
    expect(eventsOf(monad, id, "error")[1]?.payload).toMatchObject({ refused: "model", promptId: "p1", waits: "message" });
    expect([waiting(monad, id), seen.turns]).toEqual([{ held: true, prompts: ["p1", "p2"] }, []]);
    // Nor is taking one back.
    manager.withdraw(id, "p2");
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    manager.submit(id, message("p3", true));
    await until(() => seen.turns.length === 1, "the first message");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second message");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet", "say p3: sonnet"]);
  });

  test("one that was not signed has to be sent again where the computer switched to fix mode meanwhile, and the event says so", async () => {
    const monad = await refusing();
    const { manager, seen, vendor, id } = monad;
    const { promise, resolve } = Promise.withResolvers<void>();
    vendor.die();
    vendor.closing = promise;
    manager.submit(id, message("p1"));
    await until(() => seen.closed === 1, "the end of the last vendor");
    await manager.setMode(id, "fix");
    resolve();
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)[0]).toEndWith("The message waits: choose another model, then take it back and send it again.");
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model", promptId: "p1", waits: "message" });
    manager.setOptions(id, claude("sonnet"), phone);
    manager.submit(id, message("p2", true));
    expect([waiting(monad, id), seen.turns]).toEqual([{ held: true, prompts: ["p1", "p2"] }, []]);
    manager.withdraw(id, "p1");
    manager.submit(id, message("p1-again", true));
    await until(() => seen.turns.length === 1, "the first message");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second message");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p2: sonnet", "say p1-again: sonnet"]);
  });

  test("where a phone may not write any more another model alone sends nothing, and the event says so", async () => {
    const monad = await refusing();
    const { manager, seen, id } = monad;
    let verdict: "start" | "hold" = "hold";
    manager.gateQueue(() => verdict);
    manager.submit(id, message("p1"));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)[0]).toEndWith(
      "The message waits: choose another model. Once a phone may write here again, send a message, and both are sent. In fix mode take it back instead and send it again: it has no signature.",
    );
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model", promptId: "p1", waits: "message" });
    manager.setOptions(id, claude("sonnet"));
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    verdict = "start";
    manager.submit(id, message("p2"));
    await until(() => seen.turns.length === 1, "the first message");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second message");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet", "say p2: sonnet"]);
  });

  test("one whose device was revoked while the vendor started does not wait, and another device's is tried", async () => {
    const monad = await refusing();
    const { manager, seen, vendor, id } = monad;
    const revoked = new Set<string | undefined>();
    manager.gateQueue((_record, { deviceId }) => (revoked.has(deviceId) ? "withdraw" : "start"));
    const { promise, resolve } = Promise.withResolvers<void>();
    vendor.die();
    vendor.starting = promise;
    manager.submit(id, message("p1"));
    manager.submit(id, { ...message("p2"), deviceId: "device-2" });
    await until(() => seen.starts.length === 2, "the start");
    // As a revocation does: it takes back what waits, and this message is with the vendor that starts.
    revoked.add("device-1");
    expect(manager.withdrawDevice("device-1")).toBe(0);
    vendor.starting = undefined;
    resolve();
    await until(() => errorsOf(monad, id).length === 2 || waiting(monad, id).held, "the refusals");
    const refusal = { message: 'the vendor does not offer model "gone"', refused: "model" };
    const [p1, p2] = eventsOf(monad, id, "prompt").map(({ seq }) => seq);
    expect(eventsOf(monad, id, "error").map(({ payload }) => payload)).toEqual([
      { ...refusal, promptId: "p1", notSent: p1 },
      { message: `${refusal.message}. The message waits: choose another model, and it is sent.`, refused: "model", promptId: "p2", waits: "choice", notSent: p2 },
    ]);
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p2"] });
  });

  test("one that is refused once monadd gave up on the start waits for the next monadd", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {}); // The end of monadd says that it goes on without it.
    closers.push(() => log.mockRestore());
    const dbPath = newDb();
    const first = open(dbPath, { shutdownStartWaitMs: 20 });
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    const { promise, resolve } = Promise.withResolvers<void>();
    first.vendor.die();
    first.vendor.starting = promise;
    first.vendor.offers = (model) => model !== "gone";
    first.manager.submit(id, message("p1"));
    await until(() => first.seen.starts.length === 2, "the start");
    await first.manager.shutdown();
    resolve();
    await until(() => errorsOf(first, id).length === 1, "the refusal");
    expect(waiting(first, id)).toEqual({ held: true, prompts: ["p1"] });
    first.store.close();

    const second = open(dbPath);
    second.manager.recoverStates();
    second.manager.setOptions(id, claude("sonnet"));
    second.manager.submit(id, message("p2"));
    await until(() => second.seen.turns.length === 1, "the message");
    expect(modelsOf(second)).toEqual(["say p1: sonnet"]);
  });

  test("a queue that somebody cancelled is not let go by another model", async () => {
    const monad = await refusing();
    const { manager, seen, id } = monad;
    manager.submit(id, message("p1"));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    await manager.cancel(id, phone);
    manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    expect(seen.turns).toEqual([]);
  });

  test("a message that was cancelled meanwhile does not wait", async () => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    first.store.close();
    const monad = open(dbPath);
    const { manager, seen, vendor } = monad;
    const gate = Promise.withResolvers<void>();
    vendor.starting = gate.promise;
    vendor.offers = (model) => model !== "gone";
    manager.submit(id, message("p1"));
    await until(() => seen.starts.length === 1, "the start");
    await manager.cancel(id, phone);
    gate.resolve();
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });

  test("another model starts nothing beside the turn of another monadd, which goes on with the queue", async () => {
    const dbPath = newDb();
    const one = open(dbPath, { pid: 1001 });
    const { id } = await one.manager.create({ cwd: "/tmp/repo", model: "gone" });
    one.vendor.offers = (model) => model !== "gone";
    one.manager.submit(id, message("p1"));
    await until(() => errorsOf(one, id).length === 1, "the refusal");
    // The other one's vendor still has the model.
    const other = open(dbPath, { pid: 1002 });
    other.manager.submit(id, message("p2"));
    await until(() => other.seen.turns.length === 1, "the turn of the other one");

    one.manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(one, id)).toEqual({ held: false, prompts: ["p2"] });
    expect(eventsOf(one, id, "prompt")).toHaveLength(2);
    other.seen.turns[0]?.end();
    await until(() => other.seen.turns.length === 2, "the second message");
    other.seen.turns[1]?.end();
    await idle(other, id);
    expect(modelsOf(other)).toEqual(["say p1: gone", "say p2: sonnet"]);
    expect(one.seen.turns).toEqual([]);
  });

  test("a message does not wait once another monadd has the session", async () => {
    const dbPath = newDb();
    const first = open(dbPath);
    const { id } = await first.manager.create({ cwd: "/tmp/repo", model: "gone" });
    first.store.close();
    const one = open(dbPath, { pid: 1001 });
    const gate = Promise.withResolvers<void>();
    one.vendor.starting = gate.promise;
    one.vendor.offers = (model) => model !== "gone";
    one.manager.submit(id, message("p1"));
    await until(() => one.seen.starts.length === 1, "the start");
    const other = open(dbPath, { pid: 1002 });
    other.manager.submit(id, message("p2"));
    await until(() => other.seen.turns.length === 1, "the turn of the other one");
    gate.resolve();
    await until(() => errorsOf(one, id).length === 1, "the refusal");
    // It would hold the queue of a session that somebody else runs, and come after what was said since.
    expect(errorsOf(one, id)).toEqual(['the vendor does not offer model "gone"']);
    expect(waiting(other, id)).toEqual({ held: false, prompts: [] });
    expect(other.store.get(id)?.status).toBe("running");
    other.seen.turns[0]?.end();
    await idle(other, id);
  });

  test("a prompt of a client at the computer gets the refusal itself, and does not wait", async () => {
    const monad = await refusing();
    const { manager, id } = monad;
    const prompt = { sessionId: id, prompt: [{ type: "text" as const, text: "from the computer" }] };
    await expect(manager.prompt(id, prompt)).rejects.toThrow('the vendor does not offer model "gone"');
    // No message of an app waits, so the event names none.
    expect(eventsOf(monad, id, "error").map((event) => event.payload)).toEqual([
      { message: 'the vendor does not offer model "gone"', notSent: firstPrompt(monad, id) },
    ]);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });
});

describe("another model beside what else happens to the vendor", () => {
  /** A session whose vendor runs, and whose waiting message it refused because of the model. */
  async function refusedOnce(mode: SessionMode) {
    const monad = open(newDb());
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus", mode });
    vendor.offers = (model) => model !== "gone";
    manager.setOptions(id, claude("gone"));
    manager.submit(id, message("p1", true));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect([waiting(monad, id), seen.starts.length]).toEqual([{ held: true, prompts: ["p1"] }, 1]);
    return { ...monad, id };
  }

  // The mode of the record is the new one while the switch runs, and the old one again when it fails.
  for (const [from, to, fails, goesOn] of [
    ["interactive", "fix", true, true],
    ["interactive", "fix", false, false],
    ["fix", "interactive", true, false],
    ["fix", "interactive", false, true],
  ] as const) {
    test(`chosen while the mode goes from ${from} to ${to}, which ${fails ? "fails" : "works"}: the waiting message ${goesOn ? "goes on" : "waits"}`, async () => {
      const monad = await refusedOnce(from);
      const { manager, seen, store, vendor, id } = monad;
      const gate = Promise.withResolvers<void>();
      vendor.switching = gate.promise;
      const switched = manager.setMode(id, to).then(
        () => "switched",
        (error: Error) => error.message,
      );
      await until(() => seen.modes.length === 1, "the switch");
      manager.setOptions(id, claude("sonnet"), phone);
      expect(store.get(id)).toMatchObject({ mode: to, model: "sonnet" });
      expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p1"] }, 0]);

      if (fails) {
        gate.reject(new Error("vendor refused"));
      } else {
        gate.resolve();
      }
      expect(await switched).toBe(fails ? "vendor refused" : "switched");
      expect(store.get(id)?.mode).toBe(fails ? from : to);
      expect(waiting(monad, id)).toEqual(goesOn ? { held: false, prompts: [] } : { held: true, prompts: ["p1"] });
      if (!goesOn) {
        manager.submit(id, message("p2", true));
      }
      await until(() => seen.turns.length === 1, "the message");
      expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
    });
  }

  test("chosen during a switch that ends after the session was closed and opened again: the queue there still waits", async () => {
    const monad = await refusedOnce("interactive");
    const { manager, seen, vendor, id } = monad;
    const gate = Promise.withResolvers<void>();
    vendor.switching = gate.promise;
    const switched = manager.setMode(id, "review").catch((error: unknown) => error);
    await until(() => seen.modes.length === 1, "the switch");
    manager.setOptions(id, claude("sonnet"), phone);
    await manager.close(id);

    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "again" }] });
    await until(() => seen.turns.length === 1, "the new turn");
    manager.submit(id, message("p2"));
    seen.turns[0]?.end("max_tokens");
    await turn;
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p2"] });
    gate.reject(new Error("ACP connection closed"));
    expect(await switched).toMatchObject({ message: "ACP connection closed" });
    expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p2"] }, 1]);
  });

  test("a cancel that ends after the session was closed and opened again says nothing of the one that is there", async () => {
    const monad = open(newDb());
    const { manager, seen, vendor, changes } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const gate = Promise.withResolvers<void>();
    vendor.cancelling = gate.promise;
    const cancelled = manager.cancel(id);
    await manager.close(id);
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "again" }] });
    await until(() => seen.turns.length === 1, "the new turn");
    seen.turns[0]?.end();
    await turn;
    const before = [changes.length, monad.store.get(id)];
    gate.resolve();
    await cancelled;
    expect([changes.length, monad.store.get(id)]).toEqual(before);
  });

  test("a switch that fails leaves the mode that another monadd set meanwhile", async () => {
    const monad = open(newDb());
    const { manager, seen, store, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", trust: "trusted" });
    const gate = Promise.withResolvers<void>();
    vendor.switching = gate.promise;
    const switched = manager.setMode(id, "fix").catch((error: Error) => error.message);
    await until(() => seen.modes.length === 1, "the switch");
    store.setMode(id, "review");
    gate.reject(new Error("vendor refused"));
    expect(await switched).toBe("vendor refused");
    expect(store.get(id)?.mode).toBe("review");
  });

  test("a switch of the mode sends no message that a model chosen before it did not send", async () => {
    const monad = await refusedOnce("fix");
    const { manager, seen, id } = monad;
    manager.setOptions(id, claude("sonnet"), phone);
    await manager.setMode(id, "interactive");
    expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p1"] }, 0]);
  });

  test("a switch to fix that waits for the start in which the vendor refuses the model: the event says what holds after it", async () => {
    const monad = open(newDb());
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "gone" });
    const { promise, resolve } = Promise.withResolvers<void>();
    vendor.die();
    vendor.starting = promise;
    vendor.offers = (model) => model !== "gone";
    manager.submit(id, message("p1"));
    await until(() => seen.starts.length === 2, "the start");
    const switched = manager.setMode(id, "fix");
    resolve();
    expect((await switched).mode).toBe("fix");
    expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({
      message: 'the vendor does not offer model "gone". The message waits: choose another model, then take it back and send it again.',
      refused: "model",
      promptId: "p1",
      waits: "message",
      notSent: firstPrompt(monad, id),
    });
    // A choice alone sends nothing any more.
    manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    expect(seen.turns).toEqual([]);
  });

  test("a mode that needs the vendor opened again is not taken with a model it refuses, and the message still goes on with another", async () => {
    const monad = await refusedOnce("interactive");
    const { manager, seen, store, vendor, id } = monad;
    vendor.reopens = true;
    await expect(manager.setMode(id, "review")).rejects.toThrow('the vendor does not offer model "gone"');
    expect(store.get(id)?.mode).toBe("interactive");
    expect(errorsOf(monad, id)[1]).toContain('stays in interactive mode: the vendor does not offer model "gone"');
    expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p1"] }, 0]);
    manager.setOptions(id, claude("sonnet"), phone);
    await until(() => seen.turns.length === 1, "the message");
    expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
  });

  test("a vendor that is opened again for a message runs it on the model that held as the message started", async () => {
    const monad = open(newDb());
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    manager.setOptions(id, claude("sonnet", "high"));
    vendor.reopens = true;
    const gate = Promise.withResolvers<void>();
    vendor.closing = gate.promise;
    manager.submit(id, message("p1"));
    await until(() => seen.closed === 1, "the end of the first vendor");
    manager.setOptions(id, claude("haiku"));
    gate.resolve();
    await until(() => seen.turns.length === 1, "the message");
    expect([seen.starts[1]?.model, seen.starts[1]?.effort, seen.closed]).toEqual(["sonnet", "high", 1]);
    seen.turns[0]?.end();
    await idle(monad, id);
    manager.submit(id, message("p2"));
    await until(() => seen.turns.length === 2, "the next message");
    expect(modelsOf(monad)).toEqual(["say p1: sonnet", "say p2: haiku"]);
    expect(seen.starts).toHaveLength(2);
  });

  test("a message whose model the vendor refuses as it is opened again waits like any other", async () => {
    const monad = open(newDb());
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    vendor.offers = (model) => model !== "gone";
    manager.setOptions(id, claude("gone"));
    vendor.reopens = true;
    manager.submit(id, message("p1"));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect([waiting(monad, id), seen.starts.length]).toEqual([{ held: true, prompts: ["p1"] }, 2]);
    manager.setOptions(id, claude("sonnet"), phone);
    await until(() => seen.turns.length === 1, "the message");
    expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
  });

  test("a mode switched after the vendor died is the one that the next message starts it in, with the model chosen", async () => {
    const monad = open(newDb());
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    vendor.die();
    manager.setOptions(id, claude("sonnet"));
    expect((await manager.setMode(id, "review")).mode).toBe("review");
    expect([errorsOf(monad, id), seen.modes, seen.starts.length]).toEqual([[], [], 1]);
    manager.submit(id, message("p1"));
    await until(() => seen.turns.length === 1, "the message");
    expect(seen.starts[1]).toMatchObject({ mode: "review", model: "sonnet" });
  });
});

describe("the list of models for a start in any folder", () => {
  const model = (id: string, more: { name?: string; description?: string; efforts?: string[] } = {}) => ({ id, name: id, ...more });

  /** Starts a session whose vendor offers `models`, and gives the list as it is then. */
  async function listAfter(store: SessionStore, trust: "trusted" | "untrusted", models: Array<ReturnType<typeof model>>, kind?: "chat" | "copy") {
    const manager = new SessionManager({
      store,
      idleEndMs: 0,
      createBackend: async (_record, hooks): Promise<SessionBackend> => {
        hooks.noteOffer?.({ models });
        return { prompt: async () => ({ stopReason: "end_turn" }), cancel: async () => {}, close: async () => {} };
      },
    });
    const { id } = manager.createRecord({ cwd: "/tmp/repo", trust });
    if (kind) {
      store.writing.setOrigin({ sessionId: id, path: "/tmp/repo", kind });
    }
    await manager.activate(id);
    await manager.shutdown();
    // The session itself can always change to what its own vendor offers.
    expect(store.writing.catalog(id)).toEqual({ models });
    return (store.writing.catalog("claude-acp") as { models: unknown } | undefined)?.models;
  }

  test("a stranger's folder changes nothing on it, and a copy of the person's own teaches an effort, but not that there is none", async () => {
    const store = new SessionStore({ dbPath: ":memory:" });
    closers.push(() => store.close());
    // Such settings can also run another model under the name of one, which has no effort then (modelOverrides).
    const named = [
      model("Free text of a stranger"),
      model("opus", { name: "Not Opus", description: "Free", efforts: ["low"] }),
      model("haiku", { efforts: ["max"] }),
      model("fable", { efforts: [] }),
    ];
    expect(await listAfter(store, "untrusted", named)).toBeUndefined();
    expect(await listAfter(store, "untrusted", named, "copy")).toBeUndefined();

    const own = [model("opus"), model("haiku", { efforts: ["default"] }), model("fable")];
    expect(await listAfter(store, "trusted", own, "chat")).toEqual(own);
    expect(await listAfter(store, "untrusted", named)).toEqual(own);
    const taught = [model("opus", { efforts: ["low"] }), model("haiku", { efforts: ["default"] }), model("fable")];
    expect(await listAfter(store, "untrusted", named, "copy")).toEqual(taught);

    // The settings of a trusted folder are the person's own. What they add goes with the next chat.
    expect(await listAfter(store, "trusted", [model("sonnet")])).toEqual([...taught, model("sonnet")]);
    expect(await listAfter(store, "trusted", own, "chat")).toEqual(taught);
    // A trusted one says of a model that it has none.
    expect(await listAfter(store, "trusted", [model("fable", { efforts: [] })])).toEqual([...taught.slice(0, 2), model("fable", { efforts: [] })]);
  });
});
