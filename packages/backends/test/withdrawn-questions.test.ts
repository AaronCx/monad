import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { AskedQuestion, SettledQuestion } from "@aaroncx/engine";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { createClaudeBackend } from "../src/index.ts";

/**
 * A question of a vendor process that takes it back or ends (decision record 0014, milestone 4), against the fake
 * agent as its own process: the question is settled as cancelled at once, whether it is held or on a screen.
 */

setDefaultTimeout(30_000);

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) {
    await each();
  }
  cleanup = [];
});

async function setup() {
  const store = new SessionStore({ dbPath: ":memory:" });
  const manager = new SessionManager({ store, createBackend: createClaudeBackend({ command: [process.execPath, FAKE_AGENT] }) });
  cleanup.push(() => store.close(), () => manager.shutdown());
  const { id } = await manager.create({ cwd: process.cwd() });
  const settled: SettledQuestion[] = [];
  let asked = 0;
  const waiting = Promise.withResolvers<void>();
  const over = Promise.withResolvers<void>();
  return {
    store,
    manager,
    id,
    settled,
    /** Runs a turn that asks `count` questions, and resolves once all of them wait; `ended` is the turn's end. */
    ask: async (text: string, count: number) => {
      manager.observeQuestions((change) => {
        if ("asked" in change) {
          asked += 1;
          if (asked === count) waiting.resolve();
        } else {
          settled.push(change.settled);
          if (settled.length === count) over.resolve();
        }
      });
      const ended = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text }] }).then(({ stopReason }) => stopReason, String);
      await waiting.promise;
      return { ended, over: over.promise };
    },
    resolved: () => store.replay(id).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload),
  };
}

test("the vendor takes two questions back: both end at once, a window that showed one drops it, and the turn goes on", async () => {
  const { manager, id, settled, ask, resolved } = await setup();
  const shown: AskedQuestion[] = [];
  const told: SettledQuestion[] = [];
  manager.attach(id, {
    onEvent() {},
    requestPermission: (_params, question) => {
      shown.push(question as AskedQuestion);
      return new Promise(() => {});
    },
    questionSettled: (news) => void told.push(news),
  });
  const { ended, over } = await ask("fake-agent:withdraw=50 fake-agent:ask [{},{}]", 2);
  await over;
  const message = "the agent took the question back";
  expect(resolved()).toMatchObject([
    { by: "agent", toolCallId: "ask_1", outcome: { outcome: "cancelled" }, message },
    { by: "agent", toolCallId: "ask_2", outcome: { outcome: "cancelled" }, message },
  ]);
  expect(await ended).toBe("end_turn");
  expect(settled.map((news) => news.by)).toEqual([undefined, undefined]);
  expect([told, shown.map(({ signal }) => signal.aborted)]).toEqual([settled, [true, true]]);
  expect([manager.questions(), manager.get(id)?.status]).toEqual([[], "idle"]);
});

test("the vendor's process ends and one it started holds its output open: its question ends all the same, at once", async () => {
  const { store, manager, id, ask, resolved } = await setup();
  const { ended, over } = await ask("fake-agent:exit=50 fake-agent:leave-child fake-agent:ask [{}]", 1);
  const child = Number(/child (\d+)/.exec(JSON.stringify(store.replay(id)))?.[1]);
  const stop = () => {
    try {
      process.kill(child);
    } catch {
      // It has ended: Windows ends it with its parent.
    }
  };
  cleanup.push(stop);
  const asked = performance.now();
  await over;
  expect(performance.now() - asked).toBeLessThan(8000); // The child holds the output for ten seconds.
  expect(resolved()).toMatchObject([{ by: "agent", message: "the agent stopped before anyone answered" }]);
  expect(manager.questions()).toEqual([]);
  stop();
  expect(await ended).toContain("ACP connection closed");
});

test("the vendor's process ends while it asks: its question ends with it, held or not, and the next one is asked", async () => {
  const { manager, id, ask, resolved } = await setup();
  const { ended, over } = await ask("fake-agent:exit=50 fake-agent:ask [{}]", 1);
  expect(manager.get(id)?.status).toBe("waiting_for_permission");
  await over;
  expect(resolved()).toMatchObject([{ by: "agent", message: "the agent stopped before anyone answered" }]);
  expect(await ended).toContain("ACP connection closed");
  expect([manager.questions(), manager.get(id)?.status]).toEqual([[], "idle"]);
});
