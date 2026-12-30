import { afterEach, describe, expect, test } from "bun:test";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Unasked } from "@aaroncx/protocol";
import { type QueueVerdict, SessionManager, type SubmittedPrompt } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * An answer lasts as long as what its vendor still works on for it (SessionBackend.unfinished, decision record 0007): what ends it
 * before that, what does not, and what follows. With a vendor whose answers and whose work end when the test says so; the real one is in
 * packages/backends/test/vendor-workflow.test.ts.
 */

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

/** The turns and their ends run on promises, so one turn of the event loop does. */
const settled = () => Bun.sleep(1);

/** A session whose first message is out, and whose vendor works on something from its answer on. */
async function working({ skip = false }: { skip?: boolean } = {}) {
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  const prompts: string[] = [];
  const answers: Array<(response: PromptResponse) => void> = [];
  let work = Promise.withResolvers<void>();
  let isWorking = true;
  const cancels: number[] = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    createBackend: () => ({
      prompt: ({ prompt }, beforeSend) => {
        beforeSend();
        prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
        return new Promise((resolve) => answers.push(resolve));
      },
      unfinished: () => (isWorking ? work.promise : undefined),
      cancel: async () => void cancels.push(prompts.length),
      close: async () => work.reject(new Error("its program ended")),
    }),
  });
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const { id } = await manager.create({ cwd: process.cwd(), trust: "trusted" });
  const signed = skip ? ("skip" as Unasked) : undefined;
  if (skip) {
    manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
  }
  const submit = (promptId: string, more: Partial<SubmittedPrompt> = {}) => manager.submit(id, { promptId, text: promptId, deviceId: "phone", signed: true, permissions: signed, ...more });
  submit("one");
  await settled();
  return {
    manager,
    id,
    prompts,
    cancels,
    submit,
    answer: async (stopReason: PromptResponse["stopReason"] = "end_turn") => {
      answers.at(-1)?.({ stopReason });
      await settled();
    },
    /** What the vendor worked on is over. */
    done: async () => {
      isWorking = false;
      work.resolve();
      await settled();
    },
    /** Its process is gone. */
    gone: async (error: Error) => {
      work.reject(error);
      work = Promise.withResolvers();
      isWorking = false;
      await settled();
    },
    /** What the daemon says of each message. */
    gate: (verdicts: Record<string, QueueVerdict>) => manager.gateQueue((_record, { promptId }) => verdicts[promptId] ?? "start"),
    ends: () => store.replayKinds(id, ["turn_ended", "error"]).map(({ payload }) => (payload as { stopReason?: string; message?: string }).stopReason ?? (payload as { message?: string }).message),
  };
}

describe("an answer whose vendor works on", () => {
  test("runs until that is over", async () => {
    const { manager, id, answer, done, ends } = await working();
    await answer();
    expect([manager.inTurn(id), manager.get(id)?.status, ends()]).toEqual([true, "running", []]);
    await done();
    expect([manager.inTurn(id), manager.get(id)?.status, ends()]).toEqual([false, "idle", ["end_turn"]]);
  });

  test("fails when the vendor goes away", async () => {
    const { manager, id, answer, gone, submit, gate, ends } = await working();
    gate({ two: "hold" });
    submit("two");
    await answer();
    await gone(new Error("it is gone"));
    expect([manager.get(id)?.status, ends(), manager.queue(id).held]).toEqual(["idle", [expect.stringContaining("it is gone")], true]);
  });
});

describe("a message that may go out", () => {
  test("ends the answer as it comes, and the next one lasts in its place", async () => {
    const { manager, id, answer, submit, prompts, ends, done } = await working();
    await answer();
    submit("two");
    await settled();
    expect([prompts, ends(), manager.queue(id)]).toEqual([["one", "two"], ["end_turn"], { held: false, prompts: [] }]);
    await answer();
    expect([manager.inTurn(id), ends()]).toEqual([true, ["end_turn"]]);
    await done();
    expect([manager.inTurn(id), ends()]).toEqual([false, ["end_turn", "end_turn"]]);
  });

  test("ends it at once when it waited already", async () => {
    const { answer, submit, prompts } = await working();
    submit("two");
    submit("three");
    await answer();
    expect(prompts).toEqual(["one", "two"]);
    await answer();
    expect(prompts).toEqual(["one", "two", "three"]);
  });

  test("ends it once what kept it back has gone out of its way", async () => {
    const { manager, id, answer, submit, gate, prompts, ends } = await working();
    gate({ two: "hold" });
    await answer();
    submit("two");
    submit("three");
    await settled();
    expect([prompts, ends(), manager.queue(id).held]).toEqual([["one"], [], false]);
    manager.withdraw(id, "two");
    await settled();
    expect(prompts).toEqual(["one", "three"]);
  });

  test("does not end one that goes over into no other: the queue is held after it, as after any that ends so", async () => {
    const { manager, id, answer, submit, prompts, done, ends } = await working();
    submit("two");
    await answer("refusal");
    expect([prompts, manager.inTurn(id)]).toEqual([["one"], true]);
    await done();
    expect([prompts, ends(), manager.queue(id).held]).toEqual([["one"], ["refusal"], true]);
  });
});

test("the words that go with a no end the answer, however Claude ended it", async () => {
  const { answer, submit, prompts } = await working();
  submit("rather this", { withDenial: true });
  await answer("refusal");
  expect(prompts).toEqual(["one", "rather this"]);
});

test("where nothing asks, the words that go with a no end it once the session asks", async () => {
  const { manager, id, answer, submit, prompts } = await working({ skip: true });
  await answer();
  submit("rather this", { withDenial: true });
  await settled();
  expect(prompts).toEqual(["one"]);
  manager.askAgain(id);
  await settled();
  expect(prompts).toEqual(["one", "rather this"]);
});

test("a Stop ends it with what the vendor works on, and never before: what somebody sends meanwhile waits for that", async () => {
  const { manager, id, answer, submit, prompts, cancels, done, ends } = await working();
  await answer();
  await manager.cancel(id);
  submit("two");
  await settled();
  expect([cancels, prompts, manager.inTurn(id), ends()]).toEqual([[1], ["one"], true, []]);
  await done();
  expect([prompts, ends()]).toEqual([["one", "two"], ["cancelled"]]);
});

test("a Stop, a close and the end of monadd leave no error of the program that ends with them", async () => {
  for (const end of ["cancel", "close", "shutdown"] as const) {
    const { manager, id, answer, gone, ends } = await working();
    await answer();
    if (end === "shutdown") {
      await manager.shutdown();
    } else {
      await manager[end](id);
    }
    await gone(new Error("it is gone"));
    expect([end, ends()]).toEqual([end, ["cancelled"]]);
  }
});

test("the end of monadd is no good end of it, though what the vendor worked on is over first", async () => {
  const { manager, answer, submit, gate, prompts, done, ends } = await working();
  gate({ two: "hold" });
  submit("two");
  await answer();
  const stops = manager.shutdown();
  await done();
  await stops;
  expect([prompts, ends()]).toEqual([["one"], ["cancelled"]]);
});
