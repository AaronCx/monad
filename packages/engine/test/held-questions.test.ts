import { afterEach, describe, expect, test } from "bun:test";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { BackendHooks, SessionClient } from "../src/index.ts";
import { SessionManager, SessionStore } from "../src/index.ts";

/**
 * Who is asked a permission question, and for how long: a client's connection can die while it is asked, and a
 * turn can be cancelled while it is. Through the real SessionManager, whose attach, detach and cancel are what
 * the policy has to agree with. Every client here is one connection.
 */

const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "yes" } };
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

const question = (toolCallId: string): RequestPermissionRequest => ({
  sessionId: "vendor-session",
  toolCall: { toolCallId, title: toolCallId, kind: "execute", rawInput: { command: toolCallId } },
  options: [
    { optionId: "yes", name: "Yes", kind: "allow_once" },
    { optionId: "no", name: "No", kind: "reject_once" },
  ],
});

interface Client extends SessionClient {
  asked: string[];
  answer(toolCallId: string, response?: RequestPermissionResponse): void;
  /** What a closed connection does to the questions on it. */
  fail(): void;
}

function client(): Client {
  const open = new Map<string, { resolve(r: RequestPermissionResponse): void; reject(e: Error): void }>();
  const asked: string[] = [];
  return {
    asked,
    onEvent() {},
    requestPermission(params) {
      const id = params.toolCall.toolCallId;
      asked.push(id);
      return new Promise((resolve, reject) => open.set(id, { resolve, reject }));
    },
    answer: (id, response = YES) => open.get(id)?.resolve(response),
    fail: () => open.forEach(({ reject }) => reject(new Error("connection closed"))),
  };
}

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

/** Every turn asks the questions its prompt names, all at once, and ends with their answers or when cancelled. */
async function setup() {
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  const answers: [string, RequestPermissionResponse | string][] = [];
  let stop = () => {};
  let cancels = 0;
  let background: (id: string) => Promise<unknown> = async () => {};
  const createBackend = (_record: unknown, hooks: BackendHooks) => {
    background = (id) => hooks.requestPermission(question(id));
    return {
      prompt: async ({ prompt }: { prompt: { type: string; text?: string }[] }) => {
        const stopped = new Promise<void>((resolve) => {
          stop = resolve;
        });
        const ids = (prompt[0]?.text ?? "").split(" ");
        const asking = ids.map(async (id) => {
          const answer = await hooks.requestPermission(question(id)).catch((error): string => String(error));
          answers.push([id, answer]);
        });
        await Promise.race([Promise.all(asking), stopped]);
        return { stopReason: "end_turn" as const };
      },
      cancel: async () => {
        cancels += 1;
        stop();
      },
      close: async () => {
        stop();
        await Bun.sleep(1); // As a real one waits for its process: the turn has ended by then.
      },
    };
  };
  const manager = new SessionManager({ store, createBackend });
  const { id } = await manager.create({ cwd: process.cwd() });
  const logged = (kind: string) => store.replay(id).filter((event) => event.kind === kind);
  return {
    store,
    manager,
    id,
    answers,
    cancels: () => cancels,
    background: (id: string) => background(id),
    /** The next permission_resolved cannot be written. */
    breakLog: () => {
      const append = store.append.bind(store);
      store.append = ((session: string, kind: string, payload: unknown) => {
        if (kind === "permission_resolved") {
          store.append = append;
          throw new Error("disk full");
        }
        return append(session, kind as never, payload);
      }) as typeof store.append;
    },
    status: () => manager.get(id)?.status,
    ask: (text: string, from?: SessionClient) =>
      manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text }] }, from),
    requested: () => logged("permission_requested").length,
    resolved: () => logged("permission_resolved").map(({ payload }) => payload as Record<string, unknown>),
    attached: (one = client()) => {
      manager.attach(id, one);
      return one;
    },
  };
}
const settle = () => Bun.sleep(5);

describe("the status after a held answer", () => {
  test("the last held answer returns an idle session to idle", async () => {
    const { manager, store, id, background, attached, status, resolved } = await setup();
    const no: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "no" } };
    expect(status()).toBe("idle");
    const one = background("one");
    const two = background("two");
    const first = attached();
    const other = attached();
    expect(first.asked).toEqual(["one", "two"]);
    expect(other.asked).toEqual(first.asked);
    first.answer("two");
    expect(await two).toEqual(YES);
    expect([status(), manager.openQuestions(id)]).toEqual(["waiting_for_permission", 1]);
    expect(store.writing.runner(id)).toBe(process.pid);

    first.answer("one", no);
    expect(await one).toEqual(no);
    other.answer("one");
    await Promise.resolve();
    expect(resolved()).toHaveLength(2);
    expect(manager.openQuestions(id)).toBe(0);
    expect(status()).toBe("idle");
    expect(store.writing.runner(id)).toBeUndefined();
    expect(manager.recoverStates()).toBe(0);
  });

  test("a late answer leaves another runner's wait alone", async () => {
    const { store, id, background, attached, status } = await setup();
    const answer = background("earlier");
    const first = attached();
    const other = process.pid + 1;
    store.setStatus(id, "waiting_for_permission", other);
    first.answer("earlier");
    expect(await answer).toEqual(YES);
    expect(status()).toBe("waiting_for_permission");
    expect(store.writing.runner(id)).toBe(other);
  });

  test("a mode switch that reopens the vendor session is not a turn", async () => {
    const store = new SessionStore({ dbPath: ":memory:" });
    stores.push(store);
    const listener = client();
    const manager: SessionManager = new SessionManager({
      store,
      createBackend: async (record, hooks) => {
        if (record.mode === "interactive") {
          const answer = hooks.requestPermission(question("reopen"));
          manager.attach(record.id, listener);
          listener.answer("reopen");
          expect(await answer).toEqual(YES);
        }
        return {
          needsReopenFor: () => true,
          prompt: async () => ({ stopReason: "end_turn" as const }),
          cancel: async () => {},
          close: async () => {},
        };
      },
    });
    const { id } = await manager.create({ cwd: process.cwd(), mode: "review" });
    const reopened = await manager.setMode(id, "interactive");
    expect(listener.asked).toEqual(["reopen"]);
    expect(reopened.status).toBe("idle");
    expect(store.writing.runner(id)).toBeUndefined();
  });

  test("the last held answer during a turn resumes it until it ends", async () => {
    const { manager, ask, attached, status } = await setup();
    const states: (string | undefined)[] = [];
    const waiting = new Promise<void>((resolve) => {
      manager.observe((change) => {
        if (change.kind === "status") {
          states.push(status());
          if (status() === "waiting_for_permission") resolve();
        }
      });
    });
    const turn = ask("live");
    await waiting;
    attached().answer("live");
    await turn;
    expect(states).toEqual(["running", "waiting_for_permission", "running", "idle"]);
  });
});

describe("a client whose connection dies while it is asked", () => {
  // monadd sees the failed request and the closed connection in either order.
  test.each(["the request fails first", "it is detached first"])("hands the question to one already attached: %s", async (order) => {
    const { manager, id, ask, attached, status, answers, requested, resolved } = await setup();
    const [first, second] = [attached(), attached()];
    const turn = ask("one", first);
    await settle();
    expect([first.asked, second.asked, status()]).toEqual([["one"], [], "running"]);
    if (order === "it is detached first") {
      manager.detach(id, first);
    }
    first.fail();
    await settle();
    manager.detach(id, first);
    expect([second.asked, status()]).toEqual([["one"], "waiting_for_permission"]);
    second.answer("one");
    await turn;
    expect([answers, status()]).toEqual([[["one", YES]], "idle"]);
    // One question and one answer, whoever saw it.
    expect([requested(), resolved()]).toEqual([1, [expect.objectContaining({ by: "human", toolCallId: "one", ...YES })]]);
  });

  test("the most recently active one is asked next", async () => {
    const { manager, id, ask, attached } = await setup();
    const [first, second, active, last] = [attached(), attached(), attached(), attached()];
    const turn = ask("one", first);
    await settle();
    manager.markActive(id, active);
    first.fail();
    await settle();
    expect([second.asked, active.asked, last.asked]).toEqual([[], ["one"], []]);
    active.answer("one");
    await turn;
  });

  test("goes round every client once, and is then held for the next to attach", async () => {
    const { ask, attached, status, answers } = await setup();
    // They stay attached and fail: an editor that cannot answer permission requests does that every time.
    const [first, second, third] = [attached(), attached(), attached()];
    const turn = ask("one", first);
    for (const each of [first, second, third, first, second, third]) {
      await settle();
      each.fail();
    }
    await settle();
    expect([first.asked, second.asked, third.asked, status()]).toEqual([["one"], ["one"], ["one"], "waiting_for_permission"]);
    const later = attached();
    expect(later.asked).toEqual(["one"]);
    later.answer("one");
    await turn;
    expect(answers).toEqual([["one", YES]]);
  });

  test("hands on a held question it was offered when it attached", async () => {
    const { ask, attached, answers } = await setup();
    const turn = ask("one");
    await settle();
    const [second, third] = [attached(), attached()];
    expect([second.asked, third.asked]).toEqual([["one"], ["one"]]);
    const fourth = client();
    second.fail();
    third.fail();
    await settle();
    attached(fourth);
    expect(fourth.asked).toEqual(["one"]);
    fourth.answer("one");
    await turn;
    expect(answers).toEqual([["one", YES]]);
  });

  test("hands on each of two questions, and the session waits until the last answer", async () => {
    const { ask, attached, status, answers } = await setup();
    const [first, second] = [attached(), attached()];
    const turn = ask("one two", first);
    await settle();
    first.fail();
    await settle();
    expect(second.asked).toEqual(["one", "two"]);
    second.answer("two");
    await settle();
    expect(status()).toBe("waiting_for_permission");
    second.answer("one");
    await turn;
    expect(answers.map(([id]) => id)).toEqual(["two", "one"]);
  });
});

describe("a turn cancelled while a client is asked", () => {
  test("ends the question: the log says cancelled, and a late answer does nothing", async () => {
    const { manager, id, ask, attached, status, answers, resolved } = await setup();
    const first = attached();
    const turn = ask("one", first);
    await settle();
    await manager.cancel(id);
    await turn;
    first.answer("one");
    await settle();
    expect([answers, status()]).toEqual([[["one", CANCELLED]], "idle"]);
    expect(resolved()).toEqual([{ ...CANCELLED, by: "human", toolCallId: "one", message: "cancelled" }]);
  });

  test("does not bring the question back when its client dies later", async () => {
    const { manager, id, ask, attached, status } = await setup();
    const [first, second] = [attached(), attached()];
    const turn = ask("dead", first);
    await settle();
    await manager.cancel(id);
    await turn;
    first.fail();
    manager.detach(id, first);
    await settle();
    const later = attached();
    expect([second.asked, later.asked, status()]).toEqual([[], [], "idle"]);
    // The next question is held and shown as any other: the dead one left nothing behind.
    manager.detach(id, second);
    manager.detach(id, later);
    const next = ask("live");
    await settle();
    expect(status()).toBe("waiting_for_permission");
    const last = attached();
    expect(last.asked).toEqual(["live"]);
    last.answer("live");
    await next;
  });

  test("ends every question and the turn also when the log cannot be written", async () => {
    const { store, manager, id, ask, attached, answers, cancels, status, breakLog } = await setup();
    const turn = ask("one two", attached());
    await settle();
    breakLog();
    expect(await manager.cancel(id).catch(String)).toBe("Error: disk full");
    await turn;
    expect([answers, cancels(), status()]).toEqual([[["one", CANCELLED], ["two", CANCELLED]], 1, "idle"]);
    expect(store.replay(id).filter(({ kind }) => kind === "permission_resolved")).toHaveLength(1);
  });

  test("an idle session is idle again after a cancel whose log entry failed", async () => {
    const { manager, id, background, status, breakLog } = await setup();
    const asked = background("from a background task");
    expect(status()).toBe("waiting_for_permission");
    breakLog();
    expect(await manager.cancel(id).catch(String)).toBe("Error: disk full");
    expect([await asked, status()]).toEqual([CANCELLED, "idle"]);
  });

  test("closing the session does the same", async () => {
    const { manager, id, ask, attached, answers, status } = await setup();
    const first = attached();
    const turn = ask("one", first).catch(() => {});
    await settle();
    await manager.close(id);
    first.fail();
    await turn;
    await settle();
    expect([answers, status()]).toEqual([[["one", CANCELLED]], "closed"]);
  });
});
