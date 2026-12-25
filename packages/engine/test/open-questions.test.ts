import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { deviceLabel, NOBODY_TO_ASK_META_KEY, PermissionResolutionMetaSchema, QUESTION_KEY_META_KEY, QuestionKeySchema } from "@aaroncx/protocol";
import {
  type Answerer,
  type BackendHooks,
  editedExecAllowlistInputs,
  type OpenQuestion,
  type QuestionChange,
  type SessionBackend,
  type SessionClient,
  SessionManager,
  SessionStore,
  type SettledQuestion,
} from "../src/index.ts";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * Questions as things of their own (decision record 0014, milestone 4), through the real SessionManager: their
 * keys, the list of them, an answer by key beside the routing to clients, who is told, and an agent that takes a
 * question back or ends. held-questions.test.ts has the routing itself.
 */

const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "yes" } };
const NO: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "no" } };
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const PHONE: Answerer = { kind: "device", deviceId: "device-1", name: "Pocket" };
const TABLET: Answerer = { kind: "device", deviceId: "device-2", name: "Tablet" };

const ask = (toolCallId: string, more: Partial<RequestPermissionRequest> = {}): RequestPermissionRequest => ({
  sessionId: "vendor-session",
  toolCall: { toolCallId, title: toolCallId, kind: "execute", rawInput: { command: toolCallId } },
  options: [
    { optionId: "yes", name: "Yes", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "no", name: "No", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ],
  ...more,
});

/** A command line that was asked, and what it heard. */
function terminal() {
  const shown: Array<{ key: string; signal: AbortSignal; answer(response: RequestPermissionResponse): void; fail(): void }> = [];
  const told: SettledQuestion[] = [];
  const client: SessionClient = {
    onEvent() {},
    requestPermission: (_params, question) =>
      new Promise((resolve, reject) => {
        shown.push({ key: question?.key ?? "", signal: question?.signal as AbortSignal, answer: resolve, fail: () => reject(new Error("gone")) });
      }),
    questionSettled: (settled) => {
      told.push(settled);
    },
  };
  return { client, shown, told };
}

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

/** A session whose turns end when the test says so, and whose agent asks when it is told to. */
async function setup(vendor: Partial<SessionBackend> = {}) {
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  let hooks: BackendHooks | undefined;
  const turns: Array<(stopReason: "end_turn" | "cancelled" | "refusal") => void> = [];
  const prompts: string[] = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    createBackend: (_record, given) => {
      hooks = given;
      return {
        prompt: ({ prompt }, beforeSend) => {
          beforeSend();
          prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
          return new Promise((resolve) => turns.push((stopReason) => resolve({ stopReason })));
        },
        cancel: async () => turns.at(-1)?.("cancelled"),
        close: async () => {},
        ...vendor,
      };
    },
  });
  const { id } = await manager.create({ cwd: process.cwd() });
  const changes: QuestionChange[] = [];
  manager.observeQuestions((change) => changes.push(change));
  return {
    store,
    manager,
    id,
    turns,
    prompts,
    changes,
    question: (params: RequestPermissionRequest, signal?: AbortSignal) => (hooks as BackendHooks).requestPermission(params, signal),
    /** Whether the backend hears that a message goes out by itself after its answer. */
    follows: () => (hooks as BackendHooks).wordsFollow?.(),
    resolved: () => store.replay(id).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload as Record<string, unknown>),
  };
}

describe("the list of open questions", () => {
  test("has what is asked and what is held, each with a key that stands in the log, and forgets what is settled", async () => {
    const { manager, store, id, question, changes } = await setup();
    const held = question(ask("one"));
    const window = terminal();
    manager.attach(id, window.client);
    const asked = question(ask("two", { _meta: { vendor: 1 } }));
    const open = manager.questions();
    expect(open.map(({ params }) => params.toolCall.toolCallId)).toEqual(["one", "two"]);
    const logged = store.replay(id).filter(({ kind }) => kind === "permission_requested");
    expect(open.map(({ seq, askedAt }) => [seq, askedAt])).toEqual(logged.map(({ seq, ts }) => [seq, ts]));
    // The agent's own request, word for word, and the key beside whatever _meta it had.
    expect(logged.map(({ payload }) => payload)).toEqual([
      { ...ask("one"), _meta: { [QUESTION_KEY_META_KEY]: open[0]?.key } },
      { ...ask("two"), _meta: { vendor: 1, [QUESTION_KEY_META_KEY]: open[1]?.key } },
    ]);
    expect(open.every(({ key }) => QuestionKeySchema.safeParse(key).success)).toBe(true);
    expect(new Set(open.map(({ key }) => key)).size).toBe(2);
    expect(window.shown.map(({ key }) => key)).toEqual(open.map(({ key }) => key));
    expect(changes).toEqual(open.map((each) => ({ asked: each })));

    window.shown[1]?.answer(NO);
    expect(await asked).toEqual(NO);
    expect(manager.questions().map(({ key }) => key)).toEqual([open[0]?.key as string]);
    window.shown[0]?.answer(YES);
    expect(await held).toEqual(YES);
    expect([manager.questions(), manager.question(open[0]?.key as string)]).toEqual([[], undefined]);
  });

  test("a request that a policy decides is logged with a key and never asked", async () => {
    const { manager, store, id, question } = await setup();
    await manager.setMode(id, "review");
    await question(ask("blocked"));
    const [requested, resolved] = store.replay(id).filter(({ kind }) => kind.startsWith("permission_"));
    expect(QuestionKeySchema.safeParse((requested?.payload as { _meta: Record<string, unknown> })._meta[QUESTION_KEY_META_KEY]).success).toBe(true);
    expect(resolved?.payload).toMatchObject({ by: "policy:review", requestSeq: requested?.seq });
    expect(manager.questions()).toEqual([]);
  });
});

test("a request that brings a key of its own gets another one: no agent chooses or repeats a question's key", async () => {
  const { manager, store, id, question } = await setup();
  const theirs = crypto.randomUUID();
  void question(ask("one", { _meta: { [QUESTION_KEY_META_KEY]: theirs, vendor: 1 } }));
  void question(ask("two", { _meta: { [QUESTION_KEY_META_KEY]: theirs } }));
  const keys = manager.questions().map(({ key }) => key);
  expect([new Set([...keys, theirs]).size, manager.question(theirs)]).toEqual([3, undefined]);
  const logged = store.replayKinds(id, ["permission_requested"]).map(({ payload }) => (payload as RequestPermissionRequest)._meta);
  expect(logged).toEqual([{ [QUESTION_KEY_META_KEY]: keys[0], vendor: 1 }, { [QUESTION_KEY_META_KEY]: keys[1] }]);
});

describe("an answer by key", () => {
  // Who answers first, of a command line and two phones that are all asked at once; the others come right after,
  // in the same step, as at the same moment.
  const orders = [
    ["terminal", "phone", "tablet"],
    ["terminal", "tablet", "phone"],
    ["phone", "terminal", "tablet"],
    ["phone", "tablet", "terminal"],
    ["tablet", "phone", "terminal"],
    ["tablet", "terminal", "phone"],
  ] as const;
  test.each(orders.map((order) => [order.join(", "), order] as const))("exactly one wins, and the others learn by whom: %s", async (_name, order) => {
    const { manager, id, question, resolved, changes } = await setup();
    const windows = [terminal(), terminal()];
    for (const window of windows) {
      manager.attach(id, window.client);
    }
    const [asked, other] = [windows[1], windows[0]] as [ReturnType<typeof terminal>, ReturnType<typeof terminal>];
    const answer = question(ask("one"));
    const key = manager.questions()[0]?.key as string;
    const results: Record<string, unknown> = {};
    for (const who of order) {
      if (who === "terminal") {
        asked.shown[0]?.answer(YES);
        await Promise.resolve();
        await Promise.resolve();
      } else {
        results[who] = manager.answerQuestion(key, "no", who === "phone" ? PHONE : TABLET);
      }
    }
    const first = order[0];
    const by: Answerer = first === "terminal" ? { kind: "computer" } : first === "phone" ? PHONE : TABLET;
    const settled = { key, sessionId: id, by, optionId: first === "terminal" ? "yes" : "no", message: undefined };
    expect(await answer).toEqual(first === "terminal" ? YES : NO);
    for (const who of ["phone", "tablet"]) {
      expect(results[who]).toEqual({ state: who === first ? "accepted" : "late", settled });
    }
    expect(resolved()).toEqual([
      expect.objectContaining({ by: first === "terminal" ? "human" : first === "phone" ? "Pocket" : "Tablet", toolCallId: "one" }),
    ]);
    expect(changes.slice(1)).toEqual([{ settled }]);
    // The window that showed it hears who was first, unless it was; the one that was not asked shows nothing.
    expect([asked.told, asked.shown[0]?.signal.aborted, other.told, other.shown]).toEqual([first === "terminal" ? [] : [settled], true, [], []]);
  });

  test("the log says which question, which tool call and which device; a computer's answer is a human's", async () => {
    const { manager, store, id, question, resolved } = await setup();
    const answers = [question(ask("same")), question(ask("same")), question(ask("mine"))];
    const [first, second, third] = manager.questions();
    manager.answerQuestion(second?.key as string, "no", PHONE);
    manager.answerQuestion(first?.key as string, "yes", TABLET);
    const window = terminal();
    manager.attach(id, window.client);
    window.shown[0]?.answer(YES);
    expect(await Promise.all(answers)).toEqual([YES, NO, YES]);
    expect(resolved()).toEqual([
      { ...NO, by: "Pocket", deviceId: "device-1", optionId: "no", toolCallId: "same", requestSeq: second?.seq },
      { ...YES, by: "Tablet", deviceId: "device-2", optionId: "yes", toolCallId: "same", requestSeq: first?.seq },
      { ...YES, by: "human", optionId: "yes", toolCallId: "mine", requestSeq: third?.seq },
    ]);
    expect(resolved().every((payload) => PermissionResolutionMetaSchema.safeParse(payload).success)).toBe(true);
    expect(store.get(id)?.status).toBe("idle");
  });

  test("never settles for good, nor with what the question does not offer, nor with one id for two options", async () => {
    const { manager, question, resolved } = await setup();
    const twice = ask("twice", { options: [{ optionId: "1", name: "Yes", kind: "allow_once" }, { optionId: "1", name: "No", kind: "reject_once" }] });
    const answers = [question(ask("one")), question(twice)];
    const [one, two] = manager.questions();
    for (const choice of ["always", "never", "", "Yes", "yes "]) {
      expect(manager.answerQuestion(one?.key as string, choice, PHONE)).toEqual({ state: "not_offered" });
    }
    expect(manager.answerQuestion(two?.key as string, "1", PHONE)).toEqual({ state: "not_offered" });
    expect(manager.answerQuestion(crypto.randomUUID(), "yes", PHONE)).toEqual({ state: "unknown" });
    expect([manager.questions().length, resolved()]).toEqual([2, []]);
    manager.close(one?.sessionId as string);
    expect(await Promise.all(answers)).toEqual([CANCELLED, CANCELLED]);
  });

  test("one that cannot be written down is no answer: the caller hears it, and so does everyone who showed it", async () => {
    const { manager, store, id, question } = await setup();
    const window = terminal();
    manager.attach(id, window.client);
    const answer = question(ask("one")).catch(String);
    const key = manager.questions()[0]?.key as string;
    const append = store.append.bind(store);
    store.append = (() => {
      store.append = append;
      throw new Error("disk full");
    }) as typeof store.append;
    expect(() => manager.answerQuestion(key, "yes", PHONE)).toThrow("disk full");
    expect(await answer).toBe("Error: disk full");
    expect(window.told).toEqual([{ key, sessionId: id, message: "monad could not record the answer" }]);
    expect(manager.answerQuestion(key, "yes", PHONE).state).toBe("late");
  });

  test("a client that dies after a phone answered brings nothing back", async () => {
    const { manager, id, question, resolved } = await setup();
    const window = terminal();
    manager.attach(id, window.client);
    const answer = question(ask("one"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "yes", PHONE);
    window.shown[0]?.fail();
    manager.detach(id, window.client);
    expect(await answer).toEqual(YES);
    const next = terminal();
    manager.attach(id, next.client);
    expect([next.shown, manager.openQuestions(id), resolved().length]).toEqual([[], 0, 1]);
  });

  test("a phone cannot pass for the computer, a policy or the agent by its name", async () => {
    for (const name of ["computer", "Human", "this", "AGENT", "policy:fix", "Policy:interactive"]) {
      expect(deviceLabel(name)).toBe(`phone "${name}"`);
    }
    for (const name of ["Pocket", "computer 2", "my policy"]) {
      expect(deviceLabel(name)).toBe(name);
    }
    const { manager, question, resolved } = await setup();
    const answer = question(ask("one"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "yes", { kind: "device", deviceId: "d", name: "human" });
    await answer;
    expect(resolved()).toMatchObject([{ by: 'phone "human"', deviceId: "d" }]);
  });
});

describe("a question that nobody waits for any more", () => {
  test.each(["held", "asked"])("ends as cancelled when the agent takes it back, while it is %s", async (state) => {
    const { manager, id, question, resolved, changes } = await setup();
    const window = terminal();
    if (state === "asked") {
      manager.attach(id, window.client);
    }
    const agent = new AbortController();
    const answer = question(ask("one"), agent.signal);
    const { key, seq } = manager.questions()[0] as OpenQuestion;
    agent.abort(Object.assign(new Error("Request cancelled"), { code: -32800 }));
    const message = "the agent took the question back";
    expect(await answer).toEqual(CANCELLED);
    expect(resolved()).toEqual([{ ...CANCELLED, by: "agent", toolCallId: "one", requestSeq: seq, message }]);
    const settled = { key, sessionId: id, message };
    expect(changes.at(-1)).toEqual({ settled });
    expect(window.told).toEqual((state === "asked" ? [settled] : []) as SettledQuestion[]);
    expect(manager.answerQuestion(key, "yes", PHONE)).toMatchObject({ state: "late", settled: { message } });
    expect([manager.questions(), manager.get(id)?.status]).toEqual([[], "idle"]);
  });

  test("ends when the agent's process ends, and only that agent's; one asked by an agent that is gone is asked of nobody", async () => {
    const { manager, id, question, resolved } = await setup();
    const window = terminal();
    manager.attach(id, window.client);
    const [gone, alive] = [new AbortController(), new AbortController()];
    const answers = [question(ask("one"), gone.signal), question(ask("two"), alive.signal)];
    gone.abort(new Error("ACP connection closed"));
    expect(await answers[0]).toEqual(CANCELLED);
    expect(resolved()).toMatchObject([{ by: "agent", message: "the agent stopped before anyone answered" }]);
    expect(await question(ask("three"), gone.signal)).toEqual(CANCELLED);
    expect(window.shown).toHaveLength(2);
    expect(manager.questions().map(({ params }) => params.toolCall.toolCallId)).toEqual(["two"]);
    // An answer that came first stands, whatever becomes of the agent.
    window.shown[1]?.answer(YES);
    expect(await answers[1]).toEqual(YES);
    alive.abort();
    expect(resolved()).toHaveLength(3);
  });

  test("ends as cancelled by nobody when the window that was asked has nobody to ask", async () => {
    const { manager, id, question, resolved } = await setup();
    const [asked, other] = [terminal(), terminal()];
    manager.attach(id, other.client);
    manager.attach(id, asked.client);
    const answer = question(ask("one"));
    const nobody = { ...CANCELLED, _meta: { [NOBODY_TO_ASK_META_KEY]: true } };
    asked.shown[0]?.answer(nobody);
    expect(await answer).toEqual(nobody);
    const message = "the command line that was asked had nobody to answer it";
    expect(resolved()).toEqual([{ ...nobody, by: "agent", toolCallId: "one", requestSeq: expect.any(Number), message }]);
    const key = asked.shown[0]?.key as string;
    expect(manager.answerQuestion(key, "yes", PHONE)).toEqual({ state: "late", settled: { key, sessionId: id, message } });
  });

  test("a cancel by a phone settles both open questions, says whose it was, and tells every window", async () => {
    const { manager, id, question, resolved } = await setup();
    const window = terminal();
    manager.attach(id, window.client);
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await Bun.sleep(1);
    const answers = [question(ask("one")), question(ask("two"))];
    const keys = manager.questions().map(({ key }) => key);
    await manager.cancel(id, PHONE);
    expect(await Promise.all(answers)).toEqual([CANCELLED, CANCELLED]);
    await turn;
    expect(resolved()).toMatchObject([
      { by: "Pocket", deviceId: "device-1", toolCallId: "one", message: "cancelled" },
      { by: "Pocket", deviceId: "device-1", toolCallId: "two", message: "cancelled" },
    ]);
    expect(window.told.map(({ key, by }) => [key, by])).toEqual(keys.map((key) => [key, PHONE]));
    expect(window.shown.every(({ signal }) => signal.aborted)).toBe(true);
    expect([manager.questions(), manager.get(id)?.status]).toEqual([[], "idle"]);
  });

  test("a cancel at the computer names the request where the tool call alone does not", async () => {
    const { manager, id, question, resolved } = await setup();
    void question(ask("same"));
    void question(ask("same"));
    const second = manager.questions()[1] as OpenQuestion;
    await manager.cancel(id);
    const both = { ...CANCELLED, by: "human", toolCallId: "same", message: "cancelled" };
    expect(resolved()).toEqual([both, { ...both, requestSeq: second.seq }]);
  });

  test("ends with nobody's name when monad stops the agent itself, and with the computer's when the session is closed there", async () => {
    const { manager, id, question, resolved, changes } = await setup({ setSessionMode: () => Promise.reject(new Error("no such mode")) });
    const window = terminal();
    manager.attach(id, window.client);
    const answer = question(ask("one"));
    const { key, seq } = manager.questions()[0] as OpenQuestion;
    await expect(manager.setMode(id, "review")).rejects.toThrow("no such mode");
    expect(await answer).toEqual(CANCELLED);
    const message = "the agent stopped before anyone answered";
    expect(resolved()).toEqual([{ ...CANCELLED, by: "agent", toolCallId: "one", requestSeq: seq, message }]);
    expect(changes.at(-1)).toEqual({ settled: { key, sessionId: id, message } });
    expect(window.told).toEqual([{ key, sessionId: id, message }]);

    await manager.setMode(id, "interactive");
    void question(ask("two"));
    await manager.close(id);
    expect(resolved().at(-1)).toMatchObject({ by: "human", toolCallId: "two", message: "cancelled" });
  });

  test.each([
    ["opens it again for another mode", { needsReopenFor: () => true }],
    ["stops it because it did not take a mode", { setSessionMode: () => Promise.reject(new Error("no such mode")) }],
  ])("asked between turns: the session is idle once monad %s", async (_name, vendor: Partial<SessionBackend>) => {
    const { store, manager, id, question } = await setup(vendor);
    const seen: Array<string | undefined> = [];
    const answer = question(ask("one"));
    expect([manager.get(id)?.status, store.writing.runner(id)]).toEqual(["waiting_for_permission", process.pid]);
    manager.observe(({ kind }) => {
      if (kind === "status") {
        seen.push(manager.get(id)?.status);
      }
    });
    await manager.setMode(id, "review").catch(() => {});
    expect(await answer).toEqual(CANCELLED);
    expect([manager.questions(), manager.get(id)?.status, store.writing.runner(id), seen]).toEqual([[], "idle", undefined, ["idle"]]);
    // Nothing ran, so a monadd that starts after a crash finds no turn that did not finish.
    expect(manager.recoverStates()).toBe(0);
  });

  test("asked between turns: the end of monadd leaves no turn that did not finish", async () => {
    const { manager, id, question } = await setup();
    const answer = question(ask("one"));
    await manager.shutdown();
    expect([await answer, manager.get(id)?.status, manager.recoverStates()]).toEqual([CANCELLED, "idle", 0]);
  });

  test("asked in a turn: the session is not idle before the turn whose agent monad stopped has ended", async () => {
    const { manager, id, question, turns } = await setup({ setSessionMode: () => Promise.reject(new Error("no such mode")) });
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await Bun.sleep(1);
    const answer = question(ask("one"));
    await expect(manager.setMode(id, "review")).rejects.toThrow("no such mode");
    expect(await answer).toEqual(CANCELLED);
    expect([manager.inTurn(id), manager.get(id)?.status]).toEqual([true, "waiting_for_permission"]);
    turns[0]?.("end_turn");
    await turn;
    expect(manager.get(id)?.status).toBe("idle");
  });

  test("nobody can answer the second question while the first is told that a cancel settled it", async () => {
    const { manager, id, question, resolved } = await setup();
    const answers = [question(ask("one")), question(ask("two"))];
    const keys = manager.questions().map(({ key }) => key);
    const late: string[] = [];
    manager.observeQuestions((change) => {
      if ("settled" in change && change.settled.key === keys[0]) {
        late.push(manager.answerQuestion(keys[1] as string, "yes", PHONE).state);
      }
    });
    await manager.cancel(id);
    expect(await Promise.all(answers)).toEqual([CANCELLED, CANCELLED]);
    expect([late, resolved().length]).toEqual([["unknown"], 2]);
  });
});

describe("the words that go with a denial", () => {
  const words = { promptId: "note-1", text: "use the trash", deviceId: "device-1", signed: true };

  test.each(["end_turn", "cancelled", "refusal"] as const)("go on as the next message when the turn ends with %s", async (stopReason) => {
    const { manager, id, question, turns, prompts, follows } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    const answer = question(ask("rm"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    expect(follows()).toBe(false);
    expect(manager.submit(id, { ...words, withDenial: true })).toEqual({ state: "queued" });
    expect(follows()).toBe(true);
    expect(await answer).toEqual(NO);
    turns[0]?.(stopReason);
    await Bun.sleep(1);
    expect([prompts, manager.queue(id)]).toEqual([["clean up", "use the trash"], { held: false, prompts: [] }]);
    // The next turn is judged as any other: a message that waits in it is held when it stops.
    manager.submit(id, { promptId: "p3", text: "later", deviceId: "device-1" });
    turns[1]?.("refusal");
    await Bun.sleep(1);
    expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "p3" }] });
  });

  test.each([
    ["taken back", (manager: SessionManager, id: string) => manager.withdraw(id, "note-1")],
    ["gone with the device that sent them", (manager: SessionManager) => void manager.withdrawDevice("device-1")],
  ])("let nothing else go on once they are %s", async (_name, goAway) => {
    const { manager, id, question, turns, prompts, follows } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-2" });
    await Bun.sleep(1);
    void question(ask("rm"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    manager.submit(id, { ...words, withDenial: true });
    manager.submit(id, { promptId: "p2", text: "something else", deviceId: "device-2" });
    goAway(manager, id);
    expect(follows()).toBe(false);
    void question(ask("rm again"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    expect([prompts, manager.queue(id)]).toMatchObject([["clean up"], { held: true, prompts: [{ promptId: "p2" }] }]);
  });

  test("are not said to follow where the queue is held, and there they do not", async () => {
    const { store, manager, id, question, turns, prompts, follows } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    void question(ask("rm"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    manager.submit(id, { ...words, withDenial: true });
    expect(follows()).toBe(true);
    store.writing.setHeld(id, true);
    expect(follows()).toBe(false);
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    expect([prompts, manager.queue(id).held]).toEqual([["clean up"], true]);
  });

  // What may go out is judged again as it goes: a message before them can hold them up, or be taken back and hold up nothing.
  test.each([
    { older: "start", theirs: "start", sent: ["older"] },
    { older: "hold", theirs: "start", sent: [] },
    { older: "withdraw", theirs: "start", sent: ["do not"] },
    { older: "withdraw", theirs: "hold", sent: [] },
    { older: "withdraw", theirs: "withdraw", sent: [] },
  ] as const)("are said to follow where something goes out by itself, and only there: %j", async ({ older, theirs, sent }) => {
    const { manager, id, question, turns, prompts, follows } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    manager.submit(id, { promptId: "older", text: "older", deviceId: "device-2" });
    void question(ask("rm"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    manager.submit(id, { ...words, text: "do not", withDenial: true });
    manager.gateQueue((_record, { promptId }) => (promptId === "older" ? older : theirs));
    expect(follows()).toBe(sent.length > 0);
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    expect(prompts).toEqual(["clean up", ...sent]);
  });

  test("go on after another denial in the same turn, without words: they are still what the person wants instead", async () => {
    const { manager, id, question, turns, prompts } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    void question(ask("one"));
    void question(ask("two"));
    const [one, two] = manager.questions().map(({ key }) => key);
    manager.answerQuestion(one as string, "no", PHONE);
    manager.submit(id, { ...words, withDenial: true });
    manager.answerQuestion(two as string, "no", PHONE);
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    expect([prompts, manager.queue(id).held]).toEqual([["clean up", "use the trash"], false]);
  });

  test.each([
    ["the first", ["note-1"], ["note-2"]],
    ["the second", ["note-2"], ["note-1"]],
    ["both", ["note-1", "note-2"], undefined],
  ])("of two denials in one turn, with %s taken back: what still waits goes on", async (_name, taken, left) => {
    const { manager, id, question, turns, prompts } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    for (const promptId of ["note-1", "note-2"]) {
      void question(ask(promptId));
      manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
      manager.submit(id, { ...words, promptId, text: promptId, withDenial: true });
    }
    manager.submit(id, { promptId: "p2", text: "something else", deviceId: "device-1" });
    for (const promptId of taken) {
      manager.withdraw(id, promptId);
    }
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    expect([prompts, manager.queue(id).held]).toEqual([["clean up", ...(left ?? [])], left === undefined]);
    expect(manager.queue(id).prompts.map(({ promptId }) => promptId)).toEqual(["p2"]);
  });

  test("count for the end of their own turn only: the next one's holds what still waits of them", async () => {
    const { manager, id, question, turns, prompts } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    for (const promptId of ["note-1", "note-2"]) {
      void question(ask(promptId));
      manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
      manager.submit(id, { ...words, promptId, text: promptId, withDenial: true });
    }
    turns[0]?.("cancelled");
    await Bun.sleep(1);
    turns[1]?.("refusal");
    await Bun.sleep(1);
    expect([prompts, manager.queue(id)]).toMatchObject([["clean up", "note-1"], { held: true, prompts: [{ promptId: "note-2" }] }]);
  });

  test("wait for the person when the turn is cancelled after them", async () => {
    const { manager, id, question, prompts, follows } = await setup();
    manager.submit(id, { promptId: "p1", text: "clean up", deviceId: "device-1" });
    await Bun.sleep(1);
    const answer = question(ask("rm"));
    manager.answerQuestion(manager.questions()[0]?.key as string, "no", PHONE);
    manager.submit(id, { ...words, withDenial: true });
    await answer;
    const cancelled = manager.cancel(id);
    expect(follows()).toBe(false);
    await cancelled;
    await Bun.sleep(1);
    expect([prompts, manager.queue(id).held]).toEqual([["clean up"], true]);
  });
});

describe("a database of e618a9e", () => {
  test("opens with its question of then gone and its answers of then counted, and e618a9e still finds in it what it reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-open-questions-"));
    const dbPath = join(dir, "monad.db");
    const id = Bun.randomUUIDv7();
    try {
      // What e618a9e wrote: requests without a key, answers without the number of theirs, a question it died with.
      const old = new SessionStore({ dbPath });
      const now = new Date().toISOString();
      old.create({ id, cwd: dir, backend: "claude-acp", mode: "interactive", status: "waiting_for_permission", trust: "trusted", createdAt: now, updatedAt: now });
      const edit = ask("edit", { toolCall: { toolCallId: "edit", title: "Edit", kind: "edit", locations: [{ path: join(dir, "package.json") }] } });
      old.append(id, "permission_requested", edit);
      old.append(id, "permission_resolved", { ...YES, by: "human", optionId: "yes", toolCallId: "edit" });
      old.append(id, "permission_requested", ask("left open"));
      const db = new Database(dbPath);
      const schema = () => db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
      const before = schema();
      old.close();

      const store = new SessionStore({ dbPath });
      let hooks: BackendHooks | undefined;
      const manager = new SessionManager({
        store,
        createBackend: (_record, given) => {
          hooks = given;
          return { prompt: async () => ({ stopReason: "end_turn" }), cancel: async () => {}, close: async () => {} };
        },
      });
      expect([manager.recoverStates(), manager.get(id)?.status, manager.questions()]).toEqual([1, "idle", []]);
      await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
      const answer = (hooks as BackendHooks).requestPermission(ask("new"));
      const question = manager.questions()[0] as OpenQuestion;
      manager.answerQuestion(question.key, "yes", PHONE);
      expect(await answer).toEqual(YES);
      const events = store.replayKinds(id, ["permission_requested", "permission_resolved"]);
      expect(events.map(({ kind, payload }) => [kind, (payload as Record<string, unknown>).requestSeq])).toEqual([
        ["permission_requested", undefined],
        ["permission_resolved", undefined],
        ["permission_requested", undefined],
        ["permission_requested", undefined],
        ["permission_resolved", question.seq],
      ]);
      // An answer is joined to its request by its tool call, as before, by this version and by that one.
      expect(editedExecAllowlistInputs(events)).toBe(true);
      expect(events.at(-1)?.payload).toMatchObject({ ...YES, optionId: "yes", toolCallId: "new" });
      await manager.shutdown();
      store.close();
      // No table and no column more than it knows.
      expect(schema()).toEqual(before);
      db.close();
    } finally {
      await removeDir(dir);
    }
  });
});
