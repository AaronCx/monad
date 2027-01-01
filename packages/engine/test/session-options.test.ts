import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { PROMPT_ID_META_KEY, type SessionMode, type SessionRecord, ULTRACODE } from "@aaroncx/protocol";
import { BackendSetupError, hereMark, OLLAMA_MARK, type Receiver, type SessionBackend, type SessionChange, SessionManager, SessionOptionError } from "../src/session.ts";
import { type RunOptions, SessionStore } from "../src/store.ts";
import type { SessionOrigin } from "../src/writing-tables.ts";
import { toldBy } from "./fixtures/log-events.ts";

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
function open(
  dbPath: string,
  options: { idleEndMs?: number; pid?: number; shutdownStartWaitMs?: number; receiverOf?: (backend: string) => Receiver | undefined } = {},
) {
  const store = new SessionStore({ dbPath, index: false });
  closers.push(() => store.close());
  const seen = { starts: [] as SessionRecord[], failed: [] as Array<string | undefined>, turns: [] as Turn[], told: [] as string[], modes: [] as SessionMode[], closed: 0 };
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
    /** What it says as it starts, and when it is told what to run on, where it cannot. */
    refuses: undefined as Error | undefined,
    /** Called once it has heard what to run on. */
    heard: () => {},
    /** Each is a request that fails, and what its next try waits for. */
    failures: [] as Array<Promise<void>>,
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
    receiverOf: options.receiverOf,
    ...(options.shutdownStartWaitMs === undefined ? {} : { shutdownStartWaitMs: options.shutdownStartWaitMs }),
    ...(options.pid === undefined ? {} : { pid: options.pid, processAlive: () => true }),
    createBackend: async (record): Promise<SessionBackend> => {
      seen.starts.push(record);
      await vendor.starting;
      if (vendor.refuses) {
        throw vendor.refuses;
      }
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
          seen.told.push(next.backend);
          if (vendor.refuses) {
            throw vendor.refuses;
          }
          on = next;
          vendor.heard();
        },
        prompt: async (params: PromptRequest, beforeSend) => {
          check(on?.model);
          beforeSend();
          for (let again = vendor.failures.shift(); again; again = vendor.failures.shift()) {
            seen.failed.push(on?.backend);
            await again;
            beforeSend();
          }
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
const errorsOf = (monad: Open, id: string) => eventsOf(monad, id, "error").map(({ payload }) => toldBy(payload));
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

describe("another provider (decision record 0017)", () => {
  const PC = "native:pc/qwen";
  const PAID = "native:anthropic/claude-x";
  const OTHER = "native:openrouter/z-ai/glm";
  const COMPANY = "company";
  /**
   * Where each provider leads, as providers.json would say it: a test moves one, or takes it away. What is said stays the
   * same, but for COMPANY, which is the company's own address.
   */
  const world = () => {
    const at: Record<string, string | undefined> = { pc: "1", anthropic: "1", openrouter: "1" };
    const receiverOf = (backend: string): Receiver | undefined => {
      const name = /^native:([^/]+)/.exec(backend)?.[1] ?? "";
      const where = at[name];
      if (where === COMPANY) {
        return { mark: COMPANY, ask: `${name} itself gets this chat.` };
      }
      return where === undefined ? undefined : { mark: `${name}-${where}`, ask: `${name} gets this chat.` };
    };
    return { at, receiverOf };
  };
  const agreementNeeded = expect.objectContaining({ code: "agreement_needed" });
  /** What the database has of the session's agreements, as it stands there. */
  const column = (path: string, id: string) => {
    const db = new Database(path, { readonly: true });
    try {
      return db.query<{ agreed: string | null }, [string]>("SELECT agreed FROM sessions WHERE id = ?").get(id)?.agreed;
    } finally {
      db.close();
    }
  };
  /** Everything that a refusal may not touch. */
  const state = (monad: Open, path: string, id: string) => ({ record: monad.store.get(id), events: monad.store.replay(id).length, agreed: column(path, id) });

  test("gets no chat that did not agree: nothing is written, and the waiting messages stay where they are", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager, seen } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    manager.submit(id, message("p1"));
    await until(() => seen.turns.length === 1, "the turn");
    manager.submit(id, message("p2"));
    const before = state(monad, path, id);
    expect(JSON.parse(before.agreed ?? "")).toEqual({ pc: "pc-1" }); // The one that has it.
    const { mark, ask } = receiverOf(PAID) as Receiver;
    const wrong = [
      undefined,
      { mark, ask: "" },
      { mark, ask: ask.toUpperCase() },
      { mark, ask: `${ask} ` },
      { mark: "", ask },
      { mark: "anthropic-2", ask }, // What was said of it at another address: the words are the same there.
      receiverOf(OTHER),
      receiverOf(PC),
    ];
    for (const agreement of wrong) {
      expect(() => manager.setOptions(id, { backend: PAID }, phone, agreement)).toThrow(agreementNeeded);
      expect(state(monad, path, id)).toEqual(before);
    }
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the message that waited");
    seen.turns[1]?.end();
    await idle(monad, id);
    expect(seen.turns.map(({ on }) => on?.backend)).toEqual([PC, PC]);
    await manager.shutdown();
    monad.store.close();
    const next = open(path, { receiverOf });
    expect(() => next.manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
  });

  test("gets it from the next message on once a person agreed, and from then on the way is open in both directions", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager, seen, store } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    manager.submit(id, message("p1"));
    await until(() => seen.turns.length === 1, "the turn");
    manager.submit(id, message("p2"));
    manager.submit(id, message("p3"));
    expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
    // In one step: the event, the id, and both providers with where they led at that moment.
    expect(eventsOf(monad, id, "options_changed").map(({ payload }) => payload)).toEqual([
      { backend: PAID, model: "claude-x", agreed: "anthropic gets this chat.", by: "Phone", deviceId: "device-1" },
    ]);
    expect(store.get(id)).toMatchObject({ backend: PAID, status: "running" });
    expect(JSON.stringify(store.get(id))).not.toContain("anthropic-1");
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ pc: "pc-1", anthropic: "anthropic-1" });

    // The turn that runs ends where it began. The next message goes to the other one, and the one after it back.
    seen.turns[0]?.end();
    await until(() => seen.turns.length === 2, "the second turn");
    expect(manager.setOptions(id, { backend: PC }, phone)).toBe("changed");
    seen.turns[1]?.end();
    await until(() => seen.turns.length === 3, "the third turn");
    seen.turns[2]?.end();
    await idle(monad, id);
    expect(seen.turns.map(({ text, on }) => `${text}: ${on?.backend}`)).toEqual([`say p1: ${PC}`, `say p2: ${PAID}`, `say p3: ${PC}`]);
    expect(eventsOf(monad, id, "options_changed")[1]?.payload).toEqual({ backend: PC, model: "qwen", by: "Phone", deviceId: "device-1" });
    await manager.shutdown();
    store.close();

    // Also after a restart, to any model there, and to nobody else.
    const next = open(path, { receiverOf });
    expect(next.manager.setOptions(id, { backend: "native:anthropic/another" })).toBe("changed");
    expect(() => next.manager.setOptions(id, { backend: OTHER })).toThrow(agreementNeeded);
    expect(next.manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER))).toBe("agreed");
    expect(Object.keys(JSON.parse(column(path, id) ?? "")).sort()).toEqual(["anthropic", "openrouter", "pc"]);
    // Another chat has agreed to nothing.
    const other = await next.manager.create({ cwd: "/tmp/repo", backend: PC });
    expect(() => next.manager.setOptions(other.id, { backend: PAID })).toThrow(agreementNeeded);
  });

  test("the same request again changes nothing, and one with another sentence or address never counts", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
    const before = state(monad, path, id);
    expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("same");
    expect(manager.setOptions(id, { backend: PAID }, phone)).toBe("same");
    // Not to stay, and not on a way that is open: what was signed is not what holds.
    for (const backend of [PAID, PC]) {
      const holds = receiverOf(backend) as Receiver;
      for (const signed of [{ ...holds, ask: "yes" }, { ...holds, mark: "yes" }]) {
        expect(() => manager.setOptions(id, { backend }, phone, signed)).toThrow(agreementNeeded);
      }
    }
    expect(state(monad, path, id)).toEqual(before);
    // With the right sentence on such a way it is a change like any other, because it is no new agreement.
    expect(manager.setOptions(id, { backend: PC }, phone, receiverOf(PC))).toBe("changed");
    expect(eventsOf(monad, id, "options_changed").at(-1)?.payload).not.toHaveProperty("agreed");
  });

  test("a name that leads somewhere else by now is another provider; the same address again is not", async () => {
    const path = newDb();
    const { at, receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    const atFirst = receiverOf(PC);
    manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
    at.pc = "2";
    expect(() => manager.setOptions(id, { backend: PC })).toThrow(agreementNeeded);
    // What a person read before the address changed is an agreement to the other one, though the words are the same.
    expect(() => manager.setOptions(id, { backend: PC }, phone, atFirst)).toThrow(agreementNeeded);
    // Taken out of the settings it leads nowhere, whatever anybody agrees to.
    at.pc = undefined;
    const before = state(monad, path, id);
    expect(() => manager.setOptions(id, { backend: PC })).toThrow(SessionOptionError);
    expect(() => manager.setOptions(id, { backend: PC }, phone, atFirst)).toThrow(SessionOptionError);
    expect(state(monad, path, id)).toEqual(before);
    at.pc = "1";
    expect(manager.setOptions(id, { backend: PC })).toBe("changed");
    // Gone as the chat leaves it, and there again later: nobody is asked anew.
    at.pc = undefined;
    manager.setOptions(id, { backend: PAID });
    at.pc = "1";
    expect(manager.setOptions(id, { backend: PC })).toBe("changed");
    // Another address that got nothing of the chat, though the chat was on that name.
    at.pc = "3";
    manager.setOptions(id, { backend: PAID });
    expect(() => manager.setOptions(id, { backend: PC })).toThrow(agreementNeeded);
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ pc: "pc-1", anthropic: "anthropic-1" });
  });

  test("the address that a message goes to is one that has the chat: the settings decide where a chat is that stays on its provider", async () => {
    const path = newDb();
    const { at, receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager, seen } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    const turn = async (promptId: string) => {
      const before = seen.turns.length;
      manager.submit(id, message(promptId));
      await until(() => seen.turns.length > before, "the turn");
      const marks = JSON.parse(column(path, id) ?? "{}"); // As the message is out, and before the answer.
      seen.turns.at(-1)?.end();
      await idle(monad, id);
      return marks;
    };
    expect(await turn("p1")).toEqual({ pc: "pc-1" });
    at.pc = "2";
    expect(await turn("p2")).toEqual({ pc: "pc-2" });
    manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
    // One that a person agreed to, and that moved before the first message: it is the chat's provider already.
    at.anthropic = "2";
    expect(await turn("p3")).toEqual({ pc: "pc-2", anthropic: "anthropic-2" });
    expect(manager.setOptions(id, { backend: PC })).toBe("changed");
    at.pc = "1";
    manager.setOptions(id, { backend: PAID });
    expect(() => manager.setOptions(id, { backend: PC })).toThrow(agreementNeeded);
    // An id with an address of its own, and a vendor's program, have none in the settings.
    const vendor = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    manager.submit(vendor.id, message("p4"));
    await until(() => seen.turns.length === 4, "the vendor's turn");
    expect(column(path, vendor.id)).toBeNull();
  });

  test.each(["{", "7", '["claude-1"]', '{"anthropic":1}', '{"anthropic":null}'])("a list that is none agrees to nothing: %s", async (list) => {
    const path = newDb();
    const { receiverOf } = world();
    const { manager, store } = open(path, { receiverOf });
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    const db = new Database(path);
    db.run("UPDATE sessions SET agreed = ? WHERE id = ?", [list, id]);
    db.close();
    expect([...store.agreed(id)]).toEqual([]);
    expect(() => manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
    expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
    expect(manager.setOptions(id, { backend: PC })).toBe("changed");
  });

  test("a chat of a vendor's program, one at an address of its own, and a monadd that knows no provider: none can go", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager, store } = monad;
    const vendor = await manager.create({ cwd: "/tmp/repo", model: "opus" });
    const local = await manager.create({ cwd: "/tmp/repo", backend: "native:openai-compatible/qwen@http://127.0.0.1:1/v1" });
    const chat = await manager.create({ cwd: "/tmp/repo", backend: PC });
    const refused: Array<[string, string]> = [
      [vendor.id, PAID],
      [local.id, PAID],
      [chat.id, "claude-acp"],
      [chat.id, "native:openai-compatible/qwen@http://127.0.0.1:1/v1"],
      [chat.id, "native:anthropic"],
    ];
    for (const [id, backend] of refused) {
      expect(() => manager.setOptions(id, { backend }, phone, receiverOf(PAID))).toThrow("stays on its harness and provider");
      expect(eventsOf(monad, id, "options_changed")).toEqual([]);
    }
    store.close();
    const without = open(path);
    expect(() => without.manager.setOptions(chat.id, { backend: PAID }, phone, receiverOf(PAID))).toThrow("stays on its harness and provider");
  });

  test("a database from before has no such column, and there only the chat's own provider counts", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const first = open(path, { receiverOf });
    const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: PC });
    await first.manager.shutdown();
    first.store.close();
    const db = new Database(path);
    db.run("ALTER TABLE sessions DROP COLUMN agreed");
    db.close();
    const monad = open(path, { receiverOf });
    expect(monad.manager.setOptions(id, { backend: "native:pc/llama" })).toBe("changed");
    expect(() => monad.manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
    // Nor does anything count that is no list of providers.
    for (const text of ["", "[]", "{", '"anthropic"', '{"anthropic":1}', '{"anthropic":["anthropic-1"]}']) {
      const raw = new Database(path);
      raw.run("UPDATE sessions SET agreed = ? WHERE id = ?", [text, id]);
      raw.close();
      expect(() => monad.manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
    }
    expect(monad.manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ pc: "pc-1", anthropic: "anthropic-1" });
  });

  test("an agreement sends no held queue in fix mode, and where messages need no signature it does what another model does", async () => {
    for (const mode of ["fix", "interactive"] as const) {
      const { receiverOf } = world();
      const monad = open(newDb(), { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC, mode });
      vendor.offers = () => false;
      manager.submit(id, message("p1", true));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
      vendor.offers = () => true;
      manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      if (mode === "fix") {
        await Bun.sleep(20);
        expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p1"] }, 0]);
        manager.submit(id, message("p2", true));
      }
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: PAID } });
      await manager.close(id);
    }
  });

  test("the backend hears before every message what it runs on, because the settings can say something else by then", async () => {
    const { receiverOf } = world();
    const monad = open(newDb(), { receiverOf });
    const { manager, seen } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    for (const promptId of ["p1", "p2"]) {
      manager.submit(id, message(promptId));
      await until(() => seen.turns.length > 0, "the turn");
      seen.turns.pop()?.end();
      await idle(monad, id);
    }
    expect(seen.told).toEqual([PC, PC]);
  });

  test("two monadds: what one wrote counts for the other, and neither writes over it", async () => {
    const path = newDb();
    const { receiverOf } = world();
    const one = open(path, { pid: 1001, receiverOf });
    const { id } = await one.manager.create({ cwd: "/tmp/repo", backend: PC });
    const other = open(path, { pid: 1002, receiverOf });
    other.manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
    expect(one.manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER))).toBe("agreed");
    expect(other.manager.setOptions(id, { backend: PAID })).toBe("changed");
    const all = { pc: "pc-1", anthropic: "anthropic-1", openrouter: "openrouter-1" };
    expect(JSON.parse(column(path, id) ?? "")).toEqual(all);
    // A move that was judged by a provider that the chat has left meanwhile is not written.
    expect(() => one.store.setOptions(id, OTHER, { backend: PC }, [["pc", "pc-9"]])).toThrow(`is not on ${OTHER} any more`);
    expect([one.store.get(id)?.backend, JSON.parse(column(path, id) ?? "")]).toEqual([PAID, all]);
  });

  test("two monadds: one moves the chat as the other judges it, which judges it anew", async () => {
    const path = newDb();
    const { receiverOf } = world();
    let meanwhile: (() => void) | undefined;
    const one = open(path, {
      pid: 1001,
      receiverOf: (backend) => {
        const receiver = receiverOf(backend);
        meanwhile?.();
        return receiver;
      },
    });
    const { id } = await one.manager.create({ cwd: "/tmp/repo", backend: PC });
    const other = open(path, { pid: 1002, receiverOf });
    const moves = (backend: string) => {
      meanwhile = () => {
        meanwhile = undefined;
        other.manager.setOptions(id, { backend }, phone, receiverOf(backend));
      };
    };
    moves(OTHER);
    expect(one.manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
    expect(eventsOf(one, id, "options_changed").map(({ payload }) => (payload as { backend: string }).backend)).toEqual([OTHER, PAID]);
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ pc: "pc-1", anthropic: "anthropic-1", openrouter: "openrouter-1" });
    // It is there already by then.
    one.manager.setOptions(id, { backend: PC });
    moves(PAID);
    expect(one.manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("same");
    // And without an agreement the refusal is the usual one.
    const { id: next } = await one.manager.create({ cwd: "/tmp/repo", backend: PC });
    expect(() => one.manager.setOptions(next, { backend: PAID })).toThrow(agreementNeeded);
  });

  test("an agreement for the provider that the chat is on is kept, when its name leads elsewhere than before", async () => {
    const path = newDb();
    const { at, receiverOf } = world();
    const monad = open(path, { receiverOf });
    const { manager } = monad;
    const { id } = await monad.manager.create({ cwd: "/tmp/repo", backend: PC });
    at.pc = "2";
    // The file is the owner's word, so the way there needs none. A person who read about the new one has agreed to it all the same.
    expect(manager.setOptions(id, { backend: PC }, phone, receiverOf(PC))).toBe("agreed");
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ pc: "pc-2" });
    expect(manager.setOptions(id, { backend: PC }, phone, receiverOf(PC))).toBe("same");
    expect(eventsOf(monad, id, "options_changed")).toHaveLength(1);
    // So the way back is open, though no message went there before the chat left.
    manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
    expect(manager.setOptions(id, { backend: PC })).toBe("changed");
  });

  // The settings of that name are gone, or its address is: that is nobody's word on who gets the chat now.
  describe("the company itself where a server of the owner's had the chat", () => {
    const said =
      "Nobody has agreed yet that anthropic gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model, and it is sent.";
    /** A chat on a company's name that led to a server of the owner's, and what it is on after `more`. */
    const chat = async (options: { sent?: boolean; mode?: SessionMode; from?: string } = {}) => {
      const path = newDb();
      const { at, receiverOf } = world();
      at.anthropic = "from" in options ? options.from : "1";
      const monad = open(path, { receiverOf });
      const { id } = await monad.manager.create({ cwd: "/tmp/repo", backend: PAID, mode: options.mode });
      const turn = async (promptId: string) => {
        monad.manager.submit(id, message(promptId, true));
        await until(() => monad.seen.turns.length === 1, "the turn");
        const [ran] = monad.seen.turns.splice(0);
        ran?.end();
        await idle(monad, id);
        return `${ran?.text}: ${ran?.on?.backend}`;
      };
      if (options.sent) {
        await turn("p0");
      }
      return { ...monad, monad, path, id, at, receiverOf, turn };
    };

    test.each([
      ["after a message", { sent: true }],
      ["before the first one", {}],
    ] as const)("gets nothing until a person agrees to it: %s", async (_when, options) => {
      const { monad, path, id, at, receiverOf, manager, seen, turn } = await chat(options);
      const old = receiverOf(PAID);
      at.anthropic = COMPANY;
      manager.submit(id, message("p1"));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      const notSent = eventsOf(monad, id, "prompt").at(-1)?.seq as number;
      expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({ message: said, notSent, becomes: "waits", refused: "model", promptId: "p1", waits: "choice" });
      expect([seen.turns.length, waiting(monad, id)]).toEqual([0, { held: true, prompts: ["p1"] }]);
      // Neither its own model again nor another one there is an agreement, nor is what was read about the server before.
      const before = state(monad, path, id);
      expect(JSON.parse(before.agreed ?? "")).toEqual({ anthropic: "anthropic-1" });
      for (const backend of [PAID, "native:anthropic/another"]) {
        for (const agreement of [undefined, old]) {
          expect(() => manager.setOptions(id, { backend }, phone, agreement)).toThrow(agreementNeeded);
        }
      }
      await Bun.sleep(20);
      expect([state(monad, path, id), waiting(monad, id), seen.turns.length]).toEqual([before, { held: true, prompts: ["p1"] }, 0]);

      expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
      expect(eventsOf(monad, id, "options_changed").map(({ payload }) => payload)).toEqual([
        { backend: PAID, model: "claude-x", agreed: "anthropic itself gets this chat.", by: "Phone", deviceId: "device-1" },
      ]);
      expect(JSON.parse(column(path, id) ?? "")).toEqual({ anthropic: COMPANY });
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: PAID } });
      seen.turns.pop()?.end();
      await idle(monad, id);
      // From then on it is a provider like any other: there and back without a question.
      expect(await turn("p2")).toBe(`say p2: ${PAID}`);
      manager.setOptions(id, { backend: PC }, phone, receiverOf(PC));
      expect(manager.setOptions(id, { backend: PAID })).toBe("changed");
      expect(await turn("p3")).toBe(`say p3: ${PAID}`);
    });

    test("nor when monadd starts again, nor by another way back to the name; another provider gets the message", async () => {
      const first = await chat({ sent: true });
      const { path, id, at, receiverOf } = first;
      await first.manager.shutdown();
      first.store.close();
      at.anthropic = COMPANY;
      const monad = open(path, { receiverOf });
      const { manager, seen } = monad;
      manager.submit(id, message("p1"));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      manager.setOptions(id, { backend: PC }, phone, receiverOf(PC));
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: PC } });
      expect(() => manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
    });

    test("nor with the next try of a request that its server did not take", async () => {
      const { monad, id, at, manager, seen, vendor } = await chat();
      const gate = Promise.withResolvers<void>();
      vendor.failures.push(gate.promise);
      manager.submit(id, message("p1"));
      await until(() => seen.failed.length === 1, "the request that failed");
      at.anthropic = COMPANY;
      gate.resolve();
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      expect([errorsOf(monad, id), seen.failed, seen.turns.length]).toEqual([[said], [PAID], 0]);
      expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1"] });
    });

    test("a prompt from the computer gets the reason, and does not wait", async () => {
      const { monad, id, at, receiverOf, manager, seen } = await chat({ sent: true });
      at.anthropic = COMPANY;
      const failed = await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "say it" }] }).catch((error: Error) => error);
      expect((failed as Error).message).toBe(
        "nobody agreed that this chat goes to anthropic itself, and that is where the name leads now: put its address back into providers.json, agree on a phone by choosing the model again, or start a new session",
      );
      expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({ message: said.split(". The message")[0] as string, notSent: eventsOf(monad, id, "prompt").at(-1)?.seq as number, becomes: "dropped" });
      expect([seen.turns.length, waiting(monad, id)]).toEqual([0, { held: false, prompts: [] }]);
      // The way that the sentence names, at the server that is there again: nobody is asked.
      at.anthropic = "1";
      expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("same");
    });

    test("where messages are signed the agreement sends none: a signed one does", async () => {
      const { monad, id, at, receiverOf, manager, seen } = await chat({ sent: true, mode: "fix" });
      at.anthropic = COMPANY;
      manager.submit(id, message("p1", true));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ refused: "model", waits: "message" });
      expect(manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID))).toBe("agreed");
      await Bun.sleep(20);
      expect([seen.turns.length, waiting(monad, id)]).toEqual([0, { held: true, prompts: ["p1"] }]);
      manager.submit(id, message("p2", true));
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: PAID } });
    });

    test("a chat that was started there is never asked, and an address in the settings gets it as they say", async () => {
      const { monad, path, id, at, manager, turn } = await chat({ from: COMPANY });
      expect(column(path, id)).toBe(JSON.stringify({ anthropic: COMPANY }));
      expect(await turn("p1")).toBe(`say p1: ${PAID}`);
      expect(manager.setOptions(id, { backend: "native:anthropic/another" })).toBe("changed");
      expect(manager.setOptions(id, { backend: PAID })).toBe("changed");
      // The file names a server of the owner's now: that is the owner's word, and the chat is that server's from then on.
      at.anthropic = "2";
      expect(await turn("p2")).toBe(`say p2: ${PAID}`);
      expect([column(path, id), errorsOf(monad, id)]).toEqual([JSON.stringify({ anthropic: "anthropic-2" }), []]);
      at.anthropic = COMPANY;
      expect(() => manager.setOptions(id, { backend: PAID })).toThrow(agreementNeeded);
    });

    test("one that was started while nobody could say where the name leads is asked, and one from before there was a list is not", async () => {
      const unread = await chat({ from: undefined });
      unread.at.anthropic = COMPANY;
      expect(() => unread.manager.setOptions(unread.id, { backend: PAID })).toThrow(agreementNeeded);
      unread.at.anthropic = "1"; // An address in the settings is their word here too.
      expect(await unread.turn("p1")).toBe(`say p1: ${PAID}`);

      const old = await chat({ from: COMPANY });
      const db = new Database(old.path);
      db.run("UPDATE sessions SET agreed = NULL");
      db.close();
      expect(old.manager.setOptions(old.id, { backend: PAID })).toBe("same");
      expect(await old.turn("p1")).toBe(`say p1: ${PAID}`);
      expect(column(old.path, old.id)).toBe(JSON.stringify({ anthropic: COMPANY }));
    });
  });

  // Ollama's own address needs nothing in the file, so its name leads there as well when the settings are lost.
  test("a chat that Ollama on another computer had is not the one's on this computer until a person agrees", async () => {
    const LOCAL = "native:ollama/qwen3:8b";
    const path = newDb();
    let mark = "0123456789abcdef";
    const receiverOf = (backend: string): Receiver | undefined => (backend === PC ? { mark: "pc-1", ask: "pc gets this chat." } : { mark, ask: "ollama gets this chat." });
    const monad = open(path, { receiverOf });
    const { manager, seen } = monad;
    const { id } = await manager.create({ cwd: "/tmp/repo", backend: LOCAL });
    mark = OLLAMA_MARK;
    manager.submit(id, message("p1"));
    await until(() => errorsOf(monad, id).length === 1, "the refusal");
    expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({
      message:
        "Nobody has agreed yet that ollama gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model, and it is sent.",
      refused: "model",
      waits: "choice",
    });
    expect([seen.turns.length, waiting(monad, id)]).toEqual([0, { held: true, prompts: ["p1"] }]);
    expect(() => manager.setOptions(id, { backend: "native:ollama/other" })).toThrow(agreementNeeded);
    expect(manager.setOptions(id, { backend: LOCAL }, phone, receiverOf(LOCAL))).toBe("agreed");
    await until(() => seen.turns.length === 1, "the message that waited");
    seen.turns.pop()?.end();
    await idle(monad, id);
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ ollama: OLLAMA_MARK });
    // An address in the settings is the owner's word, as for any other name.
    mark = "fedcba9876543210";
    manager.submit(id, message("p2"));
    await until(() => seen.turns.length === 1, "the turn at the other address");
    seen.turns.pop()?.end();
    await idle(monad, id);
    expect(JSON.parse(column(path, id) ?? "")).toEqual({ ollama: mark });
    // And the computer's own person is told in the words that fit.
    mark = OLLAMA_MARK;
    const failed = await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "say it" }] }).catch((error: Error) => error);
    expect((failed as Error).message).toBe(
      "nobody agreed that this chat goes to Ollama on this computer, and that is where the name leads now: put its address back into providers.json, agree on a phone by choosing the model again, or start a new session",
    );
    expect(seen.turns.length).toBe(0);
    // So it is with the other model servers that monad finds by themselves.
    for (const [name, who] of [["lm-studio", "LM Studio"], ["llama-cpp", "llama.cpp"], ["llama-cpp-2", "llama.cpp"], ["vllm", "vLLM"]] as const) {
      mark = hereMark(name);
      expect(mark).toMatch(/^[0-9a-f]{16}$/); // As an app expects of any that is no company.
      const refused = await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "say it" }] }).catch((error: Error) => error);
      expect((refused as Error).message).toStartWith(`nobody agreed that this chat goes to ${who} on this computer, `);
    }
    mark = OLLAMA_MARK;

    // Started there it is never asked, a session on another provider needs an agreement like for any other.
    const { id: own } = await manager.create({ cwd: "/tmp/repo", backend: LOCAL });
    expect(manager.setOptions(own, { backend: "native:ollama/other" })).toBe("changed");
    const { id: other } = await manager.create({ cwd: "/tmp/repo", backend: PC });
    expect(() => manager.setOptions(other, { backend: LOCAL })).toThrow(agreementNeeded);
  });

  test("two monadds: another model there is judged anew where the other one moved the chat meanwhile", async () => {
    const path = newDb();
    const { at, receiverOf } = world();
    let meanwhile: (() => void) | undefined;
    const one = open(path, {
      pid: 1001,
      receiverOf: (backend) => {
        meanwhile?.();
        return receiverOf(backend);
      },
    });
    const { id } = await one.manager.create({ cwd: "/tmp/repo", backend: PC });
    const other = open(path, { pid: 1002, receiverOf });
    meanwhile = () => {
      meanwhile = undefined;
      other.manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      at.pc = "2"; // And the name leads to a server that nobody agreed to.
    };
    expect(() => one.manager.setOptions(id, { backend: "native:pc/llama" })).toThrow(agreementNeeded);
    expect(one.store.get(id)?.backend).toBe(PAID);
    expect(eventsOf(one, id, "options_changed").map(({ payload }) => (payload as { backend: string }).backend)).toEqual([PAID]);
  });

  describe("a provider that cannot be used as it is set up now", () => {
    const file = "/somewhere/providers.json";
    const NO_KEY = () => new BackendSetupError(`anthropic has no key in ${file}`, "monad cannot use anthropic", "model");
    const UNREADABLE = () => new BackendSetupError(`${file} is not JSON`, "monad cannot read its settings");
    /** A chat on it. `running`: its backend is there already, and hears it before the message. */
    const chat = async (refuses: Error, running: boolean) => {
      const path = newDb();
      const { receiverOf } = world();
      const first = open(path, { receiverOf });
      const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: PAID });
      await first.manager.shutdown();
      first.store.close();
      const monad = open(path, { receiverOf });
      const { manager, seen, vendor } = monad;
      if (running) {
        manager.submit(id, message("p0"));
        await until(() => seen.turns.length === 1, "the turn before");
        seen.turns.pop()?.end();
        await idle(monad, id);
      }
      vendor.refuses = refuses;
      const promptOf = (promptId: string) => eventsOf(monad, id, "prompt").findLast(({ payload }) => (payload as { _meta: Record<string, string> })._meta[PROMPT_ID_META_KEY] === promptId)?.seq;
      return { ...monad, monad, id, receiverOf, promptOf };
    };

    test.each([["as it starts", false], ["as it runs", true]] as const)("a phone's message waits for another model, and the next one gets it: %s", async (_when, running) => {
      const { monad, id, manager, seen, vendor, receiverOf, promptOf } = await chat(NO_KEY(), running);
      manager.submit(id, message("p1"));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      manager.submit(id, message("p2"));
      await until(() => errorsOf(monad, id).length === 2, "the second refusal");
      expect(waiting(monad, id)).toEqual({ held: true, prompts: ["p1", "p2"] });
      const said = "monad cannot use anthropic. The message waits: choose another model, and it is sent.";
      expect(eventsOf(monad, id, "error")[1]?.payload).toEqual({ message: said, notSent: promptOf("p1") as number, becomes: "waits", refused: "model", promptId: "p1", waits: "choice" });
      expect(JSON.stringify(monad.store.replay(id))).not.toContain(file);
      vendor.refuses = undefined;
      manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER));
      for (const promptId of ["p1", "p2"]) {
        await until(() => seen.turns.length === 1, promptId);
        expect(seen.turns[0]).toMatchObject({ text: `say ${promptId}`, on: { backend: OTHER } });
        seen.turns.pop()?.end();
      }
      await idle(monad, id);
      expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
    });

    test("once it is put right the same model named again sends the message too, and writes nothing", async () => {
      const { monad, id, manager, seen, vendor } = await chat(NO_KEY(), true);
      manager.submit(id, message("p1"));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      vendor.refuses = undefined;
      expect(manager.setOptions(id, { backend: PAID }, phone)).toBe("same");
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: PAID } });
      expect(eventsOf(monad, id, "options_changed")).toEqual([]);
    });

    test("no choice helps where the settings cannot be read, so the next message sends it", async () => {
      const { monad, id, manager, seen, vendor, receiverOf, promptOf } = await chat(UNREADABLE(), true);
      manager.submit(id, message("p1"));
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      const said = "monad cannot read its settings. The message was not sent. It waits: send a message, and both are sent.";
      expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({ message: said, notSent: promptOf("p1") as number, becomes: "waits" });
      manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER));
      await Bun.sleep(20);
      expect([waiting(monad, id), seen.turns.length]).toEqual([{ held: true, prompts: ["p1"] }, 0]);
      vendor.refuses = undefined;
      manager.submit(id, message("p2"));
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]?.text).toBe("say p1");
    });

    test.each([NO_KEY, UNREADABLE])("a prompt from the computer gets the reason itself, and does not wait", async (refuses) => {
      const { monad, id, manager } = await chat(refuses(), true);
      const failed = await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "say it" }] }).catch((error: Error) => error);
      expect((failed as Error).message).toBe(refuses().message);
      expect(eventsOf(monad, id, "error")[0]?.payload).toEqual({ message: refuses().shown, notSent: eventsOf(monad, id, "prompt").at(-1)?.seq as number, becomes: "dropped" });
      expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
    });
  });

  // Between its start and its sending a message can wait long: for a backend that starts, and for the next try of a request.
  describe("a message on its way as the chat goes to another provider", () => {
    const send = ({ manager }: Open, id: string, kind: "phone" | "computer") => {
      if (kind === "phone") {
        manager.submit(id, message("p1"));
      } else {
        manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "say p1" }] }).catch(() => {});
      }
    };
    const ran = ({ seen }: Open) => seen.turns.map(({ text, on }) => `${text}: ${on?.backend}`);

    test.each(["phone", "computer"] as const)("goes there, and no request more to the one that it left: from the %s", async (kind) => {
      const { receiverOf } = world();
      const monad = open(newDb(), { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PAID });
      const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      vendor.failures.push(first.promise, second.promise);
      send(monad, id, kind);
      await until(() => seen.failed.length === 1, "the request that failed");
      manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER));
      first.resolve();
      await until(() => seen.failed.length === 2, "the request to the next one");
      // It can fail there too, and a chat can go on more than once.
      manager.setOptions(id, { backend: PAID });
      second.resolve();
      await until(() => seen.turns.length === 1, "the turn");
      expect(seen.failed).toEqual([PAID, OTHER]);
      expect(seen.turns[0]).toMatchObject({ on: { backend: PAID } });
      seen.turns[0]?.end();
      await idle(monad, id);
      // One message, one turn, and nothing that an app would have to explain.
      expect([ran(monad), errorsOf(monad, id), waiting(monad, id)]).toEqual([[`say p1: ${PAID}`], [], { held: false, prompts: [] }]);
      expect(monad.store.replay(id).map(({ kind }) => kind)).toEqual(["session_created", "prompt", "options_changed", "options_changed", "turn_ended"]);
      // The provider that has answered it, not the one that the chat had as it was sent.
      expect(monad.store.replay(id).at(-1)?.payload).toEqual({ stopReason: "end_turn", turn: { backend: PAID, model: "claude-x" } });
    });

    test("goes there too while its backend still starts, and what waits behind it as well", async () => {
      const path = newDb();
      const { receiverOf } = world();
      const first = open(path, { receiverOf });
      const { id } = await first.manager.create({ cwd: "/tmp/repo", backend: PC });
      first.store.close();
      const monad = open(path, { receiverOf });
      const { manager, seen, vendor } = monad;
      const gate = Promise.withResolvers<void>();
      vendor.starting = gate.promise;
      manager.submit(id, message("p1"));
      await until(() => seen.starts.length === 1, "the start");
      manager.submit(id, message("p2"));
      manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      gate.resolve();
      await until(() => seen.turns.length === 1, "the first turn");
      seen.turns[0]?.end();
      await until(() => seen.turns.length === 2, "the second turn");
      seen.turns[1]?.end();
      await idle(monad, id);
      expect(ran(monad)).toEqual([`say p1: ${PAID}`, `say p2: ${PAID}`]);
      expect([seen.starts.length, errorsOf(monad, id)]).toEqual([1, []]);
    });

    test("stays where the turn began when only the model is another one, and once a request of it is answered", async () => {
      const { receiverOf } = world();
      const monad = open(newDb(), { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
      const gate = Promise.withResolvers<void>();
      vendor.failures.push(gate.promise);
      send(monad, id, "phone");
      await until(() => seen.failed.length === 1, "the request that failed");
      manager.setOptions(id, { backend: "native:pc/llama" });
      gate.resolve();
      await until(() => seen.turns.length === 1, "the turn");
      manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      await Bun.sleep(20);
      seen.turns[0]?.end();
      await idle(monad, id);
      expect(ran(monad)).toEqual([`say p1: ${PC}`]);
    });

    test("is kept back as any other: cancelled, closed, or without the signature that it needs by then", async () => {
      for (const what of ["cancel", "close", "fix"] as const) {
        const { receiverOf } = world();
        const monad = open(newDb(), { receiverOf });
        const { manager, seen, vendor } = monad;
        const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC, trust: "trusted" });
        const gate = Promise.withResolvers<void>();
        vendor.failures.push(gate.promise);
        send(monad, id, "phone");
        await until(() => seen.failed.length === 1, "the request that failed");
        manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
        const done = what === "cancel" ? manager.cancel(id) : what === "close" ? manager.close(id) : manager.setMode(id, "fix");
        if (what === "fix") {
          await done;
        }
        gate.resolve();
        await done;
        await until(() => !manager.inTurn(id), "the end of the turn");
        expect({ what, turns: seen.turns.length, failed: seen.failed }).toEqual({ what, turns: 0, failed: [PC] });
        expect({ what, queue: waiting(monad, id) }).toEqual({ what, queue: what === "fix" ? { held: true, prompts: ["p1"] } : { held: false, prompts: [] } });
        expect(monad.store.replay(id).some(({ payload }) => (payload as { notSent?: number } | null)?.notSent === firstPrompt(monad, id))).toBe(true);
      }
    });

    test("waits for another choice where the next one refuses its model before anything is sent, and is asked once", async () => {
      const { receiverOf } = world();
      const monad = open(newDb(), { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
      const gate = Promise.withResolvers<void>();
      vendor.failures.push(gate.promise);
      send(monad, id, "phone");
      await until(() => seen.failed.length === 1, "the request that failed");
      manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      let asked = 0;
      vendor.offers = () => {
        asked += 1;
        return asked > 5; // Not for ever, should it be asked again and again.
      };
      gate.resolve();
      await until(() => errorsOf(monad, id).length === 1, "the refusal");
      expect([asked, seen.turns.length, waiting(monad, id)]).toEqual([1, 0, { held: true, prompts: ["p1"] }]);
      expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ notSent: firstPrompt(monad, id), refused: "model", promptId: "p1", waits: "choice" });
    });

    test("goes to the address that its provider has as it is sent, also where the chat was elsewhere in between", async () => {
      for (const elsewhere of [false, true]) {
        const path = newDb();
        const { at, receiverOf } = world();
        const monad = open(path, { receiverOf });
        const { manager, seen, vendor } = monad;
        const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
        const gate = Promise.withResolvers<void>();
        vendor.failures.push(gate.promise);
        send(monad, id, "phone");
        await until(() => seen.failed.length === 1, "the request that failed");
        const asked = elsewhere ? [PAID, PC] : [];
        at.pc = "2";
        for (const backend of asked) {
          manager.setOptions(id, { backend }, phone, receiverOf(backend));
        }
        gate.resolve();
        await until(() => seen.turns.length === 1, "the turn");
        // Told twice: the second time it looks the address up anew. No request more went out in between.
        expect({ elsewhere, told: seen.told, failed: seen.failed, ran: ran(monad) }).toEqual({ elsewhere, told: [PC, PC], failed: [PC], ran: [`say p1: ${PC}`] });
        expect(JSON.parse(column(path, id) ?? "").pc).toBe("pc-2");
        seen.turns[0]?.end();
        await idle(monad, id);
        expect(errorsOf(monad, id)).toEqual([]);
      }
    });

    test("goes round again where the address changes as the backend hears what to run on", async () => {
      const path = newDb();
      const { at, receiverOf } = world();
      const monad = open(path, { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
      vendor.heard = () => {
        at.pc = "2"; // It read the address before.
      };
      send(monad, id, "phone");
      await until(() => seen.turns.length === 1, "the turn");
      expect([seen.told, JSON.parse(column(path, id) ?? "")]).toEqual([[PC, PC], { pc: "pc-2" }]);
      seen.turns[0]?.end();
      await idle(monad, id);
    });

    test.each(["the next provider cannot be used", "its own was taken out of the settings"] as const)("waits where %s, and stands in the chat once", async (what) => {
      const { at, receiverOf } = world();
      const monad = open(newDb(), { receiverOf });
      const { manager, seen, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", backend: PC });
      const gate = Promise.withResolvers<void>();
      vendor.failures.push(gate.promise);
      send(monad, id, "phone");
      await until(() => seen.failed.length === 1, "the request that failed");
      if (what === "the next provider cannot be used") {
        manager.setOptions(id, { backend: PAID }, phone, receiverOf(PAID));
      } else {
        at.pc = undefined;
      }
      vendor.refuses = new BackendSetupError("no key", "monad cannot use it", "model");
      gate.resolve();
      await until(() => errorsOf(monad, id).length === 1, "the failure");
      // The first one was let have it and failed, so nobody has it: it waits, and is no part of the conversation until it runs.
      expect(eventsOf(monad, id, "error")[0]?.payload).toMatchObject({ notSent: firstPrompt(monad, id), promptId: "p1", waits: "choice" });
      expect([seen.turns.length, seen.failed, waiting(monad, id)]).toEqual([0, [PC], { held: true, prompts: ["p1"] }]);
      vendor.refuses = undefined;
      manager.setOptions(id, { backend: OTHER }, phone, receiverOf(OTHER));
      await until(() => seen.turns.length === 1, "the message that waited");
      expect(seen.turns[0]).toMatchObject({ text: "say p1", on: { backend: OTHER } });
    });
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
    const payload = { message: 'the vendor does not offer model "gone"', refused: "model", promptId: "p1", notSent: firstPrompt(monad, id), becomes: "goes_on" };
    expect(eventsOf(monad, id, "error").map((event) => event.payload)).toEqual([payload]);
    expect(modelsOf(monad)).toEqual(["say p1: sonnet"]);
    expect(waiting(monad, id)).toEqual({ held: false, prompts: [] });
  });

  // `waits` says nothing of it, because no choice sends such a message. `becomes` does.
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
      becomes: verdict === "hold" ? "waits" : "dropped",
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
      { ...refusal, promptId: "p1", notSent: p1, becomes: "dropped" },
      { message: `${refusal.message}. The message waits: choose another model, and it is sent.`, refused: "model", promptId: "p2", waits: "choice", notSent: p2, becomes: "waits" },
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
    expect(eventsOf(one, id, "error")[0]?.payload).toMatchObject({ notSent: firstPrompt(one, id), becomes: "dropped" });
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
      { message: 'the vendor does not offer model "gone"', notSent: firstPrompt(monad, id), becomes: "dropped" },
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

  test("a switch that opens the vendor again starts nothing beside the turn of another monadd, which goes on with the queue", async () => {
    const dbPath = newDb();
    const one = open(dbPath, { pid: 1001 });
    const { id } = await one.manager.create({ cwd: "/tmp/repo" });
    const gate = Promise.withResolvers<void>();
    one.vendor.closing = gate.promise;
    one.vendor.reopens = true;
    const switched = one.manager.setMode(id, "review");
    await until(() => one.seen.closed === 1, "the end of the vendor");
    const other = open(dbPath, { pid: 1002 });
    other.manager.submit(id, message("p1"));
    await until(() => other.seen.turns.length === 1, "the turn of the other one");
    one.manager.submit(id, message("p2"));
    gate.resolve();
    expect((await switched).mode).toBe("review");
    // A second answer beside the one that runs would have two vendors at work in one folder.
    expect([one.manager.inTurn(id), waiting(one, id), eventsOf(one, id, "prompt").length]).toEqual([false, { held: false, prompts: ["p2"] }, 1]);
    other.seen.turns[0]?.end();
    await until(() => other.seen.turns.length === 2, "the second message");
    other.seen.turns[1]?.end();
    await idle(other, id);
    expect([other.seen.turns.map(({ text }) => text), one.seen.turns]).toEqual([["say p1", "say p2"], []]);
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
      becomes: "waits",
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

  for (const mode of ["fix", "review"] as const) {
    test(`a switch to ${mode} leaves ultracode for the effort that it runs at, before the vendor is opened again, and it stays that`, async () => {
      const monad = open(newDb());
      const { manager, seen, store, vendor } = monad;
      const { id } = await manager.create({ cwd: "/tmp/repo", model: "opus", effort: ULTRACODE });
      vendor.reopens = true;
      await manager.setMode(id, mode);
      expect(seen.starts.map(({ mode, model, effort }) => [mode, model, effort])).toEqual([
        ["interactive", "opus", ULTRACODE],
        [mode, "opus", "xhigh"],
      ]);
      expect(eventsOf(monad, id, "options_changed").map(({ payload }) => payload)).toEqual([{ backend: "claude-acp", model: "opus", effort: "xhigh", by: "human" }]);
      await manager.setMode(id, "interactive");
      expect(store.get(id)).toMatchObject({ mode: "interactive", effort: "xhigh" });
      expect(eventsOf(monad, id, "options_changed")).toHaveLength(1);
    });
  }

  test("a switch to interactive leaves it as it is", async () => {
    const { manager, store } = open(newDb());
    const { id } = await manager.create({ cwd: "/tmp/repo", mode: "fix", effort: ULTRACODE });
    await manager.setMode(id, "interactive");
    expect(store.get(id)).toMatchObject({ mode: "interactive", effort: ULTRACODE });
  });

  test("a switch that fails leaves it there as well", async () => {
    const { manager, store, vendor } = open(newDb());
    const { id } = await manager.create({ cwd: "/tmp/repo", effort: ULTRACODE });
    vendor.switching = Promise.reject(new Error("vendor refused"));
    expect(await manager.setMode(id, "fix").catch((error: Error) => error.message)).toBe("vendor refused");
    expect(store.get(id)).toMatchObject({ mode: "interactive", effort: "xhigh" });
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
