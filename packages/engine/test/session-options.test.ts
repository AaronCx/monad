import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionRecord } from "@aaroncx/protocol";
import { type SessionBackend, type SessionChange, SessionManager, SessionOptionError } from "../src/session.ts";
import { type RunOptions, SessionStore } from "../src/store.ts";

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
function open(dbPath: string, options: { idleEndMs?: number; pid?: number } = {}) {
  const store = new SessionStore({ dbPath, index: false });
  closers.push(() => store.close());
  const seen = { starts: [] as SessionRecord[], turns: [] as Turn[], closed: 0 };
  const vendor = {
    offers: (_model: string | undefined): boolean => true,
    /** A start waits for it. */
    starting: undefined as Promise<void> | undefined,
  };
  const check = (model: string | undefined) => {
    if (!vendor.offers(model)) {
      throw new SessionOptionError("model", `the vendor does not offer model "${model}"`);
    }
  };
  const manager = new SessionManager({
    store,
    idleEndMs: options.idleEndMs ?? 0,
    ...(options.pid === undefined ? {} : { pid: options.pid, processAlive: () => true }),
    createBackend: async (record): Promise<SessionBackend> => {
      seen.starts.push(record);
      await vendor.starting;
      check(record.model);
      let on: RunOptions | undefined;
      return {
        useOptions: (next) => {
          on = next;
        },
        prompt: async (params: PromptRequest) => {
          check(on?.model);
          const { promise, resolve } = Promise.withResolvers<PromptResponse>();
          const [block] = params.prompt;
          const text = block?.type === "text" ? block.text : undefined;
          seen.turns.push({ text, on, end: (stopReason = "end_turn") => resolve({ stopReason }) });
          return await promise;
        },
        cancel: async () => {},
        close: async () => {
          seen.closed += 1;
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
  async function refusing(options: { mode?: "fix" } = {}) {
    const monad = open(newDb());
    const { id } = await monad.manager.create({ cwd: "/tmp/repo", model: "gone", ...options });
    monad.vendor.offers = (model) => model !== "gone";
    return { ...monad, id };
  }

  test("says so and keeps the message in front, and another model lets it go on", async () => {
    const monad = await refusing();
    const { manager, seen, store, id } = monad;
    expect(manager.submit(id, message("p1"))).toEqual({ state: "started" });
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)).toEqual([
      'the vendor does not offer model "gone". The message waits: choose another model, and it is sent.',
    ]);
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model" });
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
    expect(errorsOf(monad, id)).toEqual(['the vendor does not offer model "gone"']);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });

  test("in fix mode the message waits for a signed one, which another model is not", async () => {
    const monad = await refusing({ mode: "fix" });
    const { manager, seen, id } = monad;
    manager.submit(id, message("p1", true));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(errorsOf(monad, id)[0]).toEndWith("The message waits: choose another model and send a message, and both are sent.");
    manager.setOptions(id, claude("sonnet"), phone);
    expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    manager.submit(id, message("p2", true));
    await until(() => seen.turns.length === 1, "the first message");
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second message");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet", "say p2: sonnet"]);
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
    expect(errorsOf(monad, id)).toEqual(['the vendor does not offer model "gone"']);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });
});
