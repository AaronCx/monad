import { afterEach, describe, expect, test } from "bun:test";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { EventKind, Unasked } from "@aaroncx/protocol";
import { type BackendHooks, type QueueVerdict, SessionManager, SessionOptionError, type SubmittedPrompt } from "../src/session.ts";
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
  let hooks: BackendHooks | undefined;
  let ready = Promise.resolve();
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    createBackend: (_record, itsHooks) => {
      hooks = itsHooks;
      return {
        prompt: async ({ prompt }, beforeSend) => {
          await ready;
          beforeSend();
          prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
          return await new Promise((resolve) => answers.push(resolve));
        },
        unfinished: () => (isWorking ? work.promise : undefined),
        cancel: async () => void cancels.push(prompts.length),
        close: async () => work.reject(new Error("its program ended")),
      };
    },
  });
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const { id } = await manager.create({ cwd: process.cwd(), trust: "trusted" });
  let calls = 0;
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
    /** The next message takes its time, a model to set say, until it is let go: by `reason` it is not sent. */
    slow: () => {
      const waits = Promise.withResolvers<void>();
      ready = waits.promise;
      return async (reason?: Error) => {
        reason ? waits.reject(reason) : waits.resolve();
        await settled();
      };
    },
    /** One of its agents asks: the outcome, once there is one. */
    ask: async (signal?: AbortSignal) => {
      const said: { outcome?: string } = {};
      const options = [
        { optionId: "yes", name: "Yes", kind: "allow_once" as const },
        { optionId: "no", name: "No", kind: "reject_once" as const },
      ];
      const toolCall = { toolCallId: `call ${++calls}`, title: "touch a.txt", name: "Bash", kind: "execute" as const, rawInput: { command: "touch a.txt" } };
      hooks?.requestPermission({ sessionId: id, options, toolCall }, signal).then(({ outcome }) => {
        said.outcome = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
      });
      await settled();
      return said;
    },
    /** What the daemon says of each message. */
    gate: (verdicts: Record<string, QueueVerdict>) => manager.gateQueue((_record, { promptId }) => verdicts[promptId] ?? "start"),
    log: (kind: EventKind) => store.replayKinds(id, [kind]),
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

test("a turn that somebody stopped is none that needs the computer any more, however long its vendor takes to end it", async () => {
  const { manager, id, answer, submit, done } = await working();
  expect(manager.turns()).toEqual([id]);
  await answer();
  expect(manager.turns()).toEqual([id]); // Its vendor works on.
  await manager.cancel(id);
  submit("two");
  await settled();
  expect([manager.inTurn(id), manager.get(id)?.status, manager.turns()]).toEqual([true, "idle", []]);
  await done();
  expect([manager.get(id)?.status, manager.turns()]).toEqual(["running", [id]]); // The next one.
});

describe("a prompt from the computer", () => {
  const typed = (text: string) => ({ sessionId: "", prompt: [{ type: "text" as const, text }] });

  test("ends the answer that only lasts, whatever waits, and the next one lasts in its place", async () => {
    const { manager, id, answer, submit, gate, prompts, ends, done } = await working();
    gate({ two: "hold" });
    submit("two");
    await answer("refusal");
    const ended = manager.prompt(id, typed("typed"));
    await settled();
    expect([prompts, ends(), manager.inTurn(id)]).toEqual([["one", "typed"], ["refusal"], true]);
    await answer();
    expect(ends()).toEqual(["refusal"]);
    await done();
    expect(await ended).toEqual({ stopReason: "end_turn" });
  });

  test("is refused while Claude still answers, and after a Stop until the work is over", async () => {
    const { manager, id, answer, prompts } = await working();
    const refused = () => manager.prompt(id, typed("typed")).then(
      () => "taken",
      (error: Error) => error.message,
    );
    expect(await refused()).toContain("already in flight");
    await answer();
    await manager.cancel(id);
    expect([await refused(), prompts]).toEqual([expect.stringContaining("already in flight"), ["one"]]);
  });

  test("is stopped by a Stop and by a close that come right behind it, before the answer is over", async () => {
    for (const end of ["cancel", "close"] as const) {
      const { manager, id, answer, gone, prompts, log } = await working();
      await answer();
      const said = manager.prompt(id, typed("typed")).then(
        () => "taken",
        () => "refused",
      );
      const ends = manager[end](id);
      await settled();
      await gone(new Error("it is gone"));
      await ends;
      expect([end, await said, prompts, log("prompt").length]).toEqual([end, "refused", ["one"], 1]);
    }
  });
});

describe("where nothing asks, what an agent asks while the next message goes out", () => {
  test("waits until that is out, and is answered by its signature", async () => {
    const { manager, id, answer, submit, slow, ask, prompts } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    const said = await ask();
    expect([prompts, manager.openQuestions(id), said.outcome]).toEqual([["one"], 0, undefined]);
    await go();
    expect([prompts, manager.openQuestions(id), said.outcome]).toEqual([["one", "two"], 0, "yes"]);
  });

  test("is a person's to answer when that is not sent", async () => {
    const { manager, id, answer, submit, slow, ask, prompts } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    const said = await ask();
    await go(new SessionOptionError("effort", "it does not have that"));
    expect([prompts, manager.openQuestions(id), said.outcome]).toEqual([["one"], 1, undefined]);
  });

  test("waits for the one behind it when that is taken back", async () => {
    const { manager, id, answer, submit, slow, ask, gate, prompts } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    submit("three");
    const said = await ask();
    gate({ two: "withdraw" });
    await go();
    expect([prompts, manager.openQuestions(id), said.outcome]).toEqual([["one", "three"], 0, "yes"]);
  });

  test("is a person's to answer when that is taken back and nothing is behind it, and the session runs on", async () => {
    const { manager, id, answer, submit, slow, ask, gate, prompts, done, ends } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    const said = await ask();
    gate({ two: "withdraw" });
    await go();
    expect([prompts, manager.openQuestions(id), said.outcome, manager.inTurn(id)]).toEqual([["one"], 1, undefined, true]);
    await done();
    expect([manager.inTurn(id), ends(), manager.queue(id).held]).toEqual([false, ["end_turn", "cancelled"], false]);
  });

  test("is no question any more once its agent took it back", async () => {
    const { answer, submit, slow, ask, log } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    const agent = new AbortController();
    const said = await ask(agent.signal);
    agent.abort();
    await go();
    expect([said.outcome, log("permission_requested")]).toEqual(["cancelled", []]);
  });

  test("is over with a Stop, and nobody is asked, also when the next message goes on", async () => {
    const { manager, id, answer, submit, slow, ask } = await working({ skip: true });
    await answer();
    const go = slow();
    submit("two");
    await settled(); // The answer before has ended.
    const said = await ask();
    await manager.cancel(id);
    submit("three"); // A person's word after the Stop, so the queue goes on.
    await go();
    expect([manager.openQuestions(id), said.outcome]).toEqual([0, "cancelled"]);
  });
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
