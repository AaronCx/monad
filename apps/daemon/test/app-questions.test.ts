import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { type BackendHooks, DeviceStore, type SessionBackend, type SessionClient, SessionManager, SessionStore, type SettledQuestion, writeAppConfig } from "@aaroncx/engine";
import {
  ANSWER_MAX_BYTES,
  AnswerReceiptSchema,
  CANCELS_PER_MINUTE,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  QUESTION_CARD_MAX_BYTES,
  QUESTION_NONCES_PER_DEVICE,
  type Question,
  type QuestionCard,
  QuestionListSchema,
  QuestionSchema,
  QuestionSettledNewsSchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { createAppMixedRoutes } from "../src/app/mixed.ts";
import { type PhoneEventStream, type PhoneResponse, type SendOptions, TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * Questions from anywhere (decision record 0014, milestone 4), through the app listener in this process on a real
 * socket, with a real SessionManager over a backend whose questions and turns the test makes: the list, the signed
 * answer with everything that must not count as one, the machine stream, a denial with words, and a cancel.
 */

setDefaultTimeout(60_000);

const LOGIN = "phone-owner@example.com";
const HOST = "machine.example.ts.net:7443";
const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "yes" } };
const NO: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "no" } };
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

class Backend implements SessionBackend {
  prompts: string[] = [];
  turns: Array<(stopReason: PromptResponse["stopReason"]) => void> = [];
  asked = 0;
  /** What its process waits for before it exits. */
  exits: Promise<void> = Promise.resolve();
  constructor(readonly hooks: BackendHooks) {}
  prompt({ prompt }: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    this.prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
    return new Promise((resolve) => this.turns.push((stopReason) => resolve({ stopReason })));
  }
  async cancel(): Promise<void> {
    this.turns.at(-1)?.("cancelled");
  }
  close(): Promise<void> {
    return this.exits;
  }
  /** A question as Claude asks one about a command. */
  ask(command: string, more: Partial<RequestPermissionRequest["toolCall"]> = {}, signal?: AbortSignal): Promise<RequestPermissionResponse> {
    this.asked += 1;
    return this.hooks.requestPermission(
      {
        sessionId: "vendor",
        toolCall: { toolCallId: `call-${this.asked}`, name: "Bash", kind: "execute", title: command, status: "pending", rawInput: { command, description: "why" }, ...more },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "always", name: "Yes, and don't ask again", kind: "allow_always" },
          { optionId: "no", name: "No", kind: "reject_once" },
          { optionId: "never", name: "No, never", kind: "reject_always" },
        ],
      },
      signal,
    );
  }
}

let cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function openDoor(home: string, mixed?: AppDoorOptions["mixed"]) {
  const env = { ...process.env, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const backends = new Map<string, Backend>();
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: (record, hooks) => {
      const backend = new Backend(hooks);
      backends.set(record.id, backend);
      return backend;
    },
  });
  const door = new AppDoor({
    manager,
    store,
    env,
    dbPath: join(home, "monad.db"),
    configPath: join(home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    machineFeedIntervalMs: 20,
    mixed,
    log: () => {},
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await door.close();
      await manager.shutdown();
      store.close();
    }
  };
  cleanups.push(close);
  return { store, manager, door, backends, close };
}

/** A monadd in this process, a registered folder, a session in it, and a phone. */
async function setup(mixed?: AppDoorOptions["mixed"]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-questions-")));
  cleanups.push(() => removeDir(root));
  const home = join(root, "home");
  const cwd = join(root, "app");
  mkdirSync(home);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeAppConfig({ machineId: crypto.randomUUID(), address: `https://${HOST}` }, join(home, "app.json"));
  const s = openDoor(home, mixed);
  const project = s.door.projects.add(cwd);
  const { id } = await s.manager.create({ cwd });
  const backend = s.backends.get(id) as Backend;
  const phone = await pair(s.door, "Pocket");
  return {
    ...s,
    root,
    home,
    cwd,
    project,
    id,
    backend,
    phone,
    resolved: (session = id) => s.store.replayKinds(session, ["permission_resolved"]).map(({ payload }) => payload as Record<string, unknown>),
    audit: () => s.door.devices.auditLog(1000).filter(({ kind }) => kind === "question_answered" || kind === "answer_refused"),
  };
}

async function pair(door: AppDoor, name: string): Promise<TestPhone> {
  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  door.pairings.confirm(opened.id, phone.digits());
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

async function questions(phone: TestPhone): Promise<Question[]> {
  const response = await phone.send("GET", "/app/v1/permissions");
  expect(response.status).toBe(200);
  return QuestionListSchema.parse(response.json).questions;
}

const cardOf = (question: Question) => JSON.parse(question.card) as QuestionCard;
const pathOf = ({ sessionId, key }: Pick<Question, "sessionId" | "key">) => `/app/v1/sessions/${sessionId}/permissions/${key}`;

/** An answer as MonadKit sends it (MachineClient.answer), or with something else in it. */
function answer(phone: TestPhone, question: Question, choiceId: string, more: Record<string, unknown> = {}, options: SendOptions = {}): Promise<PhoneResponse> {
  const body = { cardSha256: sha256Hex(question.card), choiceId, ...more };
  return phone.send("POST", pathOf(question), { body, nonce: question.nonce, ...options });
}

const refusal = (response: PhoneResponse) => [response.status, response.json?.error?.code];

/** A window of the command line on the session: the question it shows, and what it hears. */
function windowOn(manager: SessionManager, id: string) {
  const told: SettledQuestion[] = [];
  let answerHere: (response: RequestPermissionResponse) => void = () => {};
  const client: SessionClient = {
    onEvent() {},
    requestPermission: () =>
      new Promise((resolve) => {
        answerHere = resolve;
      }),
    questionSettled: (settled) => void told.push(settled),
  };
  manager.attach(id, client);
  return { told, answer: (response: RequestPermissionResponse) => answerHere(response), leave: () => manager.detach(id, client) };
}

async function machineStream(phone: TestPhone): Promise<PhoneEventStream & { of(name: string): any[] }> {
  const stream = await phone.openEvents("/app/v1/stream");
  cleanups.push(() => stream.close());
  await waitFor(() => stream.events.some(({ name }) => name === "hello"), "the stream");
  return Object.assign(stream, { of: (name: string) => stream.events.filter((event) => event.name === name).map(({ data }) => JSON.parse(data)) });
}

describe("the list and the machine stream", () => {
  test("every open question, held or asked, as the phone's code reads it; a summary follows", async () => {
    const { manager, store, id, cwd, backend, phone } = await setup();
    const before = await machineStream(phone);
    void backend.ask("rm -r build");
    windowOn(manager, id);
    void backend.ask("ls\u200b \u202e");
    const list = await questions(phone);
    const logged = store.replayKinds(id, ["permission_requested"]);
    expect(list.map(({ key: _key, nonce: _nonce, card, ...rest }) => ({ ...rest, card: JSON.parse(card) }))).toEqual(
      ["rm -r build", "ls\u200b \u202e"].map((command, index) => ({
        sessionId: id,
        sessionTitle: null,
        seq: logged[index]?.seq as number,
        askedAt: logged[index]?.ts as string,
        card: {
          title: command,
          tool: "Bash",
          kind: "execute",
          command,
          folder: cwd,
          reason: "why",
          choices: [
            { id: "yes", name: "Yes", kind: "allow_once" },
            { id: "always", name: "Yes, and don't ask again", kind: "allow_always" },
            { id: "no", name: "No", kind: "reject_once" },
            { id: "never", name: "No, never", kind: "reject_always" },
          ],
        },
      })),
    );
    // One stream hears each as it is asked, one that opens now gets both after its hello: the same, each with a
    // number of its own.
    const after = await machineStream(phone);
    await waitFor(() => before.of("question").length === 2 && after.of("question").length === 2, "the questions");
    const nonces = new Set(list.map(({ nonce }) => nonce));
    for (const stream of [before, after]) {
      const heard = stream.of("question").map((each) => QuestionSchema.parse(each));
      expect(heard.map(({ nonce: _nonce, ...rest }) => rest)).toEqual(list.map(({ nonce: _nonce, ...rest }) => rest));
      for (const { nonce } of heard) {
        nonces.add(nonce);
      }
    }
    expect(nonces.size).toBe(6);
    expect(after.events[0]?.name).toBe("hello");
    await waitFor(() => before.of("session").at(-1)?.openQuestions === 2, "the summary");
    expect(before.of("session").at(-1)).toMatchObject({ id, state: "waiting_for_permission", openQuestions: 2 });

    expect((await answer(phone, list[0] as Question, "yes")).json).toEqual({ accepted: true, by: "this" });
    await waitFor(() => before.of("session").at(-1)?.openQuestions === 1, "the summary after an answer");
    for (const stream of [before, after]) {
      await waitFor(() => stream.of("question-settled").length === 1, "the settled question");
      expect(stream.of("question-settled").map((each) => QuestionSettledNewsSchema.parse(each))).toEqual([{ key: list[0]?.key as string, by: "Pocket" }]);
    }
    expect((await questions(phone)).map(({ key }) => key)).toEqual([list[1]?.key as string]);
    expect((await phone.machine()).json.capabilities).toContain("questions-v1");
  });

  test("a question whose arguments are absurdly deep hides no other one, and is read and answered as any", async () => {
    const { manager, backend, phone } = await setup();
    let deep: unknown = 1;
    for (let level = 0; level < 20_000; level += 1) {
      deep = [deep];
    }
    void backend.ask("ls");
    const outcome = backend.ask("", { name: "mcp__x__y", kind: "other", title: "y", rawInput: { a: deep } });
    void backend.ask("the last one");
    const before = await machineStream(phone);
    const started = performance.now();
    const list = await questions(phone);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(list.map((question) => cardOf(question).command?.length)).toEqual([2, 40_007, 12]);
    await waitFor(() => before.of("question").length === 3, "every question on the stream");
    expect((await answer(phone, list[1] as Question, "yes")).json).toEqual({ accepted: true, by: "this" });
    expect(await outcome).toEqual(YES);
    expect(manager.questions()).toHaveLength(2);
  });

  test("a question whose card cannot be made is said to be there, can be denied, and hides no other one", async () => {
    const { backend, phone, cwd } = await setup();
    let full = false;
    const rawInput = {
      get command() {
        if (full) {
          throw new RangeError("Out of memory");
        }
        return "make";
      },
    };
    const outcome = backend.ask("make", { rawInput });
    full = true; // Once it is in the log.
    void backend.ask("ls");
    const stream = await machineStream(phone);
    const [broken, whole] = (await questions(phone)) as [Question, Question];
    expect(cardOf(broken)).toMatchObject({ title: "make", folder: cwd, missing: "all that it is about, because monad could not write it down" });
    expect(cardOf(broken).choices).toHaveLength(4);
    expect(cardOf(whole).command).toBe("ls");
    await waitFor(() => stream.of("question").length === 2, "both on the stream");
    expect(refusal(await answer(phone, broken, "yes"))).toEqual([403, "needs_computer"]);
    const [again] = (await questions(phone)) as [Question];
    expect(again.card).toBe(broken.card);
    expect((await answer(phone, again, "no")).json).toEqual({ accepted: true, by: "this" });
    expect(await outcome).toEqual(NO);
  });

  test("a card is made once, however often it is read", async () => {
    const { backend, phone } = await setup();
    let read = 0;
    const rawInput = {
      command: "make",
      get description() {
        read += 1;
        return "why";
      },
    };
    const outcome = backend.ask("make", { rawInput });
    // The log wrote it down, once.
    const logged = read;
    const lists = [await questions(phone), await questions(phone)];
    const once = read;
    await machineStream(phone);
    const [question] = await questions(phone);
    expect([once > logged, read]).toEqual([true, once]);
    expect(lists.flat().every(({ card }) => card === question?.card)).toBe(true);
    expect((await answer(phone, question as Question, "yes")).json.accepted).toBe(true);
    expect([await outcome, read]).toEqual([YES, once]);
  });

  test("a phone that lists again and again gets new numbers for old ones; the last few work", async () => {
    const { door, backend, phone } = await setup();
    void backend.ask("one");
    void backend.ask("two");
    const lists: Question[][] = [];
    for (let round = 0; round < 25; round += 1) {
      lists.push(await questions(phone));
    }
    expect(door.nonces.size(phone.deviceId)).toBe(2 * QUESTION_NONCES_PER_DEVICE);
    // They take no room from the numbers of other signed requests.
    const challenge = await phone.challenge();
    expect(door.nonces.size(phone.deviceId)).toBe(2 * QUESTION_NONCES_PER_DEVICE + 1);
    expect(door.nonces.spend(challenge, phone.deviceId as string)).toBe(true);
    expect(refusal(await answer(phone, lists[0]?.[0] as Question, "yes"))).toEqual([401, "nonce_refused"]);
    expect((await answer(phone, lists[25 - QUESTION_NONCES_PER_DEVICE]?.[0] as Question, "yes")).json.accepted).toBe(true);
  });

  test("a stream that opens gets every open question, however large the cards are together, and loses none that comes meanwhile", async () => {
    const { manager, id, backend, phone } = await setup();
    const large = Array.from({ length: 12 }, (_, index) => `echo ${index} ${"\u0001".repeat(200_000)}`);
    for (const command of large) {
      void backend.ask(command);
    }
    const stream = await machineStream(phone);
    void backend.ask("the last one");
    manager.answerQuestion(manager.questions()[11]?.key as string, "no", { kind: "device", deviceId: "other", name: "Other" });
    await waitFor(() => stream.of("question").some((each) => cardOf(each).command === "the last one"), "the last question");
    const keys = new Set(stream.of("question").map(({ key }) => key));
    expect(manager.questions().every(({ key }) => keys.has(key))).toBe(true);
    expect(stream.of("question").every(({ card }) => Buffer.byteLength(card) <= QUESTION_CARD_MAX_BYTES)).toBe(true);
    // Whatever its place in the queue, a question that is over is said to be over after it.
    const names = stream.events.map(({ name }) => name);
    expect(names.lastIndexOf("question-settled")).toBeGreaterThan(names.indexOf("question"));
    expect(manager.openQuestions(id)).toBe(12);
  });

  test("questions that do not fit into the list get no nonce and are all on the machine stream", async () => {
    const { door, manager, backend, phone } = await setup();
    // A quote is two bytes of its card and four of the list, where the card is a text within a text: half a MiB each.
    for (let index = 0; index < 70; index += 1) {
      void backend.ask(`echo ${index} ${'"'.repeat(127_000)}`, { title: "echo" });
    }
    // This one would fit. But a list that leaves out one in its middle would not be the oldest questions.
    void backend.ask("echo small");
    const response = await phone.send("GET", "/app/v1/permissions");
    expect(response.status).toBe(200);
    const list = QuestionListSchema.parse(response.json).questions;
    const keys = manager.questions().map(({ key }) => key);
    // As many as fit, from the oldest on: one more, as large as the last, would have been too much.
    expect(list.map(({ key }) => key)).toEqual(keys.slice(0, list.length));
    expect(list.length).toBeLessThan(70);
    const bytes = Buffer.byteLength(response.text);
    expect(bytes).toBeLessThanOrEqual(ANSWER_MAX_BYTES);
    expect(bytes + Buffer.byteLength(JSON.stringify(list.at(-1)))).toBeGreaterThan(ANSWER_MAX_BYTES);
    expect(door.nonces.size(phone.deviceId)).toBe(list.length);
    const stream = await machineStream(phone);
    await waitFor(() => stream.events.filter(({ name }) => name === "question").length === 71, "every question on the stream", 30_000);
    expect(stream.of("question").map(({ key }) => key)).toEqual(keys);
  });
});

describe("one question, a command line and two phones", () => {
  const orders = [
    ["window", "Pocket", "Tablet"],
    ["Pocket", "window", "Tablet"],
    ["Pocket", "Tablet", "window"],
    ["Tablet", "Pocket", "window"],
  ] as const;
  test.each(orders.map((order) => [order.join(", "), order] as const))("answered in the order %s: the first wins and the others learn by whom", async (_name, order) => {
    const { door, manager, id, backend, phone, resolved } = await setup();
    const tablet = await pair(door, "Tablet");
    const streams = [await machineStream(phone), await machineStream(tablet)];
    const window = windowOn(manager, id);
    const outcome = backend.ask("rm -r build");
    const seen = { Pocket: (await questions(phone))[0] as Question, Tablet: (await questions(tablet))[0] as Question };
    expect(seen.Pocket.nonce).not.toBe(seen.Tablet.nonce);
    const receipts: Record<string, unknown> = {};
    for (const who of order) {
      if (who === "window") {
        window.answer(YES);
        await Bun.sleep(1);
      } else {
        const response = await answer(who === "Pocket" ? phone : tablet, seen[who], "no");
        expect(response.status).toBe(200);
        receipts[who] = AnswerReceiptSchema.parse(response.json);
      }
    }
    const first = order[0];
    expect(await outcome).toEqual(first === "window" ? YES : NO);
    const by = (reader: string) => (first === "window" ? "computer" : first === reader ? "this" : first);
    expect(receipts).toEqual({
      Pocket: { accepted: first === "Pocket", by: by("Pocket") },
      Tablet: { accepted: first === "Tablet", by: by("Tablet") },
    });
    expect(resolved()).toEqual([expect.objectContaining({ by: first === "window" ? "human" : first, requestSeq: seen.Pocket.seq, toolCallId: "call-1" })]);
    for (const stream of streams) {
      await waitFor(() => stream.of("question-settled").length === 1, "the news");
      expect(stream.of("question-settled")).toEqual([{ key: seen.Pocket.key, by: first === "window" ? "computer" : first }]);
    }
    expect(window.told.map((settled) => settled.by)).toEqual(first === "window" ? [] : [expect.objectContaining({ kind: "device", name: first })]);
  });

  test("answered by all at the same moment, twenty times over: exactly one wins each time", async () => {
    const { door, manager, id, backend, phone, resolved } = await setup();
    const tablet = await pair(door, "Tablet");
    const window = windowOn(manager, id);
    for (let round = 0; round < 20; round += 1) {
      const outcome = backend.ask(`echo ${round}`);
      const [mine, theirs] = [(await questions(phone))[0] as Question, (await questions(tablet))[0] as Question];
      const both = [answer(phone, mine, "yes"), answer(tablet, theirs, "no")];
      if (round % 3 === 0) {
        window.answer(CANCELLED);
      }
      const accepted = (await Promise.all(both)).filter(({ json }) => json.accepted);
      const settled = resolved().at(-1);
      expect(resolved()).toHaveLength(round + 1);
      expect([accepted.length, await outcome]).toEqual([settled?.by === "human" ? 0 : 1, { outcome: settled?.outcome } as RequestPermissionResponse]);
    }
    expect(manager.questions()).toEqual([]);
  });

  test("a phone that goes away while it is asked changes nothing", async () => {
    const { door, manager, id, backend, phone, resolved } = await setup();
    const stream = await machineStream(phone);
    const outcome = backend.ask("make");
    await waitFor(() => stream.of("question").length === 1, "the question");
    stream.close();
    await stream.ended;
    await waitFor(() => door.streams.count(phone.deviceId) === 0, "the stream to be gone");
    expect([manager.openQuestions(id), resolved()]).toEqual([1, []]);
    const window = windowOn(manager, id);
    window.answer(YES);
    expect(await outcome).toEqual(YES);
  });
});

describe("what does not count as an answer", () => {
  test("a card that is not the one that waits: one character, one that shows as nothing, the choices in another order", async () => {
    const { backend, phone, manager, id, resolved } = await setup();
    void backend.ask("rm -r build");
    const { card } = (await questions(phone))[0] as Question;
    const parsed = JSON.parse(card) as QuestionCard;
    for (const other of [
      card.replaceAll("build", "built"),
      card.replaceAll("rm -r", "rm\u200b -r"),
      JSON.stringify({ ...parsed, choices: [...parsed.choices].reverse() }),
      `${card} `,
      "",
    ]) {
      const question = (await questions(phone))[0] as Question;
      const response = await answer(phone, question, "yes", { cardSha256: sha256Hex(other) });
      expect(refusal(response)).toEqual([409, "card_changed"]);
    }
    expect([manager.openQuestions(id), resolved()]).toEqual([1, []]);
  });

  test("a yes after the session's own folder became a link to another one, for a file and for a command", async () => {
    const { backend, phone, manager, id, root, cwd, door } = await setup();
    const infra = join(root, "infra");
    mkdirSync(join(infra, ".git"), { recursive: true });
    door.projects.add(infra);
    const path = join(cwd, "deploy.sh");
    const change = { name: "Write", kind: "edit" as const, locations: [{ path }], content: [{ type: "diff" as const, path, newText: "b" }], rawInput: { file_path: path, content: "b" } };
    void backend.ask("Write deploy.sh", change);
    void backend.ask("ls");
    const before = await questions(phone);
    expect(before.map((question) => cardOf(question).folder)).toEqual([cwd, cwd]);
    renameSync(cwd, `${cwd}-moved`);
    symlinkSync(infra, cwd, "junction");
    for (const question of before) {
      expect(refusal(await answer(phone, question, "yes"))).toEqual([409, "card_changed"]);
    }
    expect(manager.openQuestions(id)).toBe(2);
    // The cards of now say where the folder leads, and a yes to one of them is about that.
    const [again, command] = (await questions(phone)) as [Question, Question];
    expect([again, command].map((question) => cardOf(question).folder)).toEqual([`${cwd} -> ${infra}`, `${cwd} -> ${infra}`]);
    expect((await answer(phone, command, "yes")).json).toEqual({ accepted: true, by: "this" });
  });

  test("a file that could not be placed and can be now gets a new card, which a yes can answer", async () => {
    const { backend, phone, root, cwd } = await setup();
    const [docs, home, path] = [join(cwd, "docs"), join(root, "later"), join(cwd, "docs", "a.md")];
    symlinkSync(home, docs, "junction");
    void backend.ask("Write a.md", { name: "Write", kind: "edit", locations: [{ path }], content: [{ type: "diff", path, newText: "b" }], rawInput: { file_path: path, content: "b" } });
    const [lost] = (await questions(phone)) as [Question];
    expect(cardOf(lost).missing).toContain("leads");
    expect(refusal(await answer(phone, lost, "yes"))).toEqual([403, "needs_computer"]);
    mkdirSync(home);
    const [still] = (await questions(phone)) as [Question];
    expect(refusal(await answer(phone, still, "yes"))).toEqual([409, "card_changed"]);
    const [found] = (await questions(phone)) as [Question];
    expect(cardOf(found).missing).toBeUndefined();
    expect((await answer(phone, found, "yes")).json).toEqual({ accepted: true, by: "this" });
  });

  test("a yes to a change whose file is somewhere else by now, because a folder became a link; a no to it counts", async () => {
    const { backend, phone, manager, id, root, cwd, resolved } = await setup();
    const [docs, home, path] = [join(cwd, "docs"), join(root, "elsewhere"), join(cwd, "docs", "a.md")];
    mkdirSync(home);
    mkdirSync(docs);
    const change = { name: "Write", kind: "edit" as const, locations: [{ path }], content: [{ type: "diff" as const, path, newText: "b" }], rawInput: { file_path: path, content: "b" } };
    const title = `Write ${join("docs", "a.md")}`;
    const outcomes = [backend.ask(title, change), backend.ask(title, change)];
    const [one, two] = (await questions(phone)) as [Question, Question];
    expect(cardOf(one).title).toBe(title);
    rmdirSync(docs);
    symlinkSync(home, docs, "junction");
    expect(refusal(await answer(phone, one, "yes"))).toEqual([409, "card_changed"]);
    expect([manager.openQuestions(id), resolved()]).toEqual([2, []]);
    // Whoever says no to the old card says no to all of it.
    expect((await answer(phone, two, "no")).json).toEqual({ accepted: true, by: "this" });
    // The list has the card of now, and it is the one that a yes is about.
    const [again] = (await questions(phone)) as [Question];
    expect([again.key, cardOf(again).title]).toEqual([one.key, `${title} -> ${join(home, "a.md")}`]);
    expect((await answer(phone, again, "yes")).json).toEqual({ accepted: true, by: "this" });
    expect(await Promise.all(outcomes)).toEqual([YES, NO]);
  });

  test("a signature or a number for something else: another question, session, device, machine, body; a challenge; none", async () => {
    const s = await setup();
    const { door, manager, backend, phone, resolved } = s;
    const tablet = await pair(door, "Tablet");
    const other = await manager.create({ cwd: s.cwd });
    void backend.ask("one");
    void backend.ask("two");
    void (s.backends.get(other.id) as Backend).ask("three");
    const fresh = async (from = phone) => (await questions(from)) as [Question, Question, Question];

    let [one, two, three] = await fresh();
    // The number of another question, here and in another session; each is spent by it.
    expect(refusal(await answer(phone, one, "yes", {}, { nonce: two.nonce }))).toEqual([401, "nonce_refused"]);
    expect(refusal(await answer(phone, two, "yes"))).toEqual([401, "nonce_refused"]);
    expect(refusal(await answer(phone, one, "yes", {}, { nonce: three.nonce }))).toEqual([401, "nonce_refused"]);
    // One of a challenge, which is for other requests, and one of a question for another request.
    expect(refusal(await answer(phone, one, "yes", {}, { nonce: await phone.challenge() }))).toEqual([401, "nonce_refused"]);
    const start = { backend: "claude-acp", mode: "interactive", projectId: s.project.id, prompt: { id: "p", text: "x" } };
    expect(refusal(await phone.send("POST", "/app/v1/sessions", { body: start, nonce: one.nonce }))).toEqual([401, "nonce_refused"]);
    // A signature over another question, session, machine, device or body.
    for (const signOverrides of [
      { target: pathOf(two) },
      { target: pathOf({ ...one, sessionId: other.id }) },
      { machineId: crypto.randomUUID() },
      { subjectId: tablet.deviceId },
      { body: "{}" },
      { method: "PUT" },
    ]) {
      [one, two, three] = await fresh();
      expect(refusal(await answer(phone, one, "yes", {}, { signOverrides }))).toEqual([401, "signature_invalid"]);
    }
    // Another device's number, and a signature by a key that is not this device's.
    const theirs = await fresh(tablet);
    [one, two, three] = await fresh();
    expect(refusal(await answer(phone, theirs[0], "yes"))).toEqual([401, "nonce_refused"]);
    const thief = Object.assign(phone.at(phone.baseUrl.href), { approvalKey: tablet.approvalKey });
    expect(refusal(await answer(thief, one, "yes"))).toEqual([401, "signature_invalid"]);
    // Without number and signature, with only one of them, which no request has, and in the path of another session or
    // of no question.
    [one, two, three] = await fresh();
    expect(refusal(await phone.send("POST", pathOf(one), { body: { choiceId: "yes", cardSha256: sha256Hex(one.card) } }))).toEqual([401, "signature_invalid"]);
    for (const name of ["monad-signature", "monad-nonce"]) {
      expect(refusal(await answer(phone, one, "yes", {}, { headers: { [name]: null }, unsigned: true }))).toEqual([401, "unauthorized"]);
    }
    expect(refusal(await answer(phone, { ...one, sessionId: other.id, nonce: three.nonce }, "yes"))).toEqual([410, "question_gone"]);
    expect(refusal(await answer(phone, { ...two, key: crypto.randomUUID() }, "yes"))).toEqual([410, "question_gone"]);
    for (const key of ["x", two.key.toUpperCase(), `${two.key}%20`]) {
      expect(refusal(await answer(phone, { ...two, key }, "yes"))).toEqual([404, "not_found"]);
    }
    // A path that ends with a slash is no form of one: here the key of a right answer was lost on its way.
    const right = phone.prepare("POST", pathOf(two), { body: { cardSha256: sha256Hex(two.card), choiceId: "yes" }, nonce: two.nonce });
    const cut = Buffer.from(right.bytes.toString("latin1").replace(`/${two.key} `, "/ "), "latin1");
    expect(refusal(await phone.deliver({ ...right, bytes: cut }, { unsigned: true }))).toEqual([401, "unauthorized"]);
    expect([manager.questions().length, resolved()]).toEqual([3, []]);
    // And what all of these were not: the number of the question, signed by the device.
    [one, two, three] = await fresh();
    expect((await answer(phone, one, "yes")).json).toEqual({ accepted: true, by: "this" });
  });

  test("beside the opt-in routes of mixed sessions: the number of a question signs none of theirs, and none of theirs answers", async () => {
    const started: string[] = [];
    const sessions = { start: (device: string) => ({ id: started.push(device) && crypto.randomUUID() }) };
    const { backend, phone, resolved } = await setup({ routes: createAppMixedRoutes(() => sessions as never, () => []), revoke: () => {} });
    expect((await phone.machine()).json.capabilities).toEqual(expect.arrayContaining(["questions-v1", "mixed-v1"]));
    const outcome = backend.ask("make");
    const question = (await questions(phone))[0] as Question;
    const start = (nonce: string) => phone.send("POST", "/app/v1/mixed", { body: {}, nonce });
    expect(refusal(await start(question.nonce))).toEqual([401, "nonce_refused"]);
    expect(refusal(await answer(phone, question, "yes", {}, { nonce: await phone.challenge() }))).toEqual([401, "nonce_refused"]);
    expect([started, resolved()]).toEqual([[], []]);
    expect((await start(await phone.challenge())).status).toBe(201);
    // Any use spends a number, a wrong one too: the phone lists again.
    expect((await answer(phone, (await questions(phone))[0] as Question, "yes")).json).toEqual({ accepted: true, by: "this" });
    expect([started, await outcome]).toEqual([[phone.deviceId as string], YES]);
  });

  test("the same signed request again: the same answer, and nothing happens twice; after a restart it is refused", async () => {
    const s = await setup();
    const { manager, id, backend, phone, resolved } = s;
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    const outcome = backend.ask("rm -r build");
    const question = (await questions(phone))[0] as Question;
    const send = () => answer(phone, question, "no", { note: "use the trash" });
    const replies = [...(await Promise.all([send(), send(), send()])), await send()];
    expect(await outcome).toEqual(NO);
    expect(replies.map(({ status, json }) => [status, json])).toEqual(Array(4).fill([200, { accepted: true, by: "this" }]));
    expect([resolved().length, manager.queue(id).prompts.length, s.audit().map(({ kind }) => kind)]).toEqual([1, 1, ["question_answered"]]);
    // A number is good for one request, not for the next one of the same question.
    expect(refusal(await answer(phone, question, "yes"))).toEqual([401, "nonce_refused"]);
    // A refusal is an answer too: it stays what it was.
    void backend.ask("ls");
    const other = (await questions(phone))[0] as Question;
    for (let round = 0; round < 2; round += 1) {
      expect(refusal(await answer(phone, other, "always"))).toEqual([403, "always_refused"]);
    }
    backend.turns[0]?.("end_turn");
    await turn;
    await waitFor(() => backend.prompts.length === 2, "the note's turn");
    backend.turns[1]?.("end_turn");
    await s.close();

    const again = openDoor(s.home);
    await again.door.start();
    const back = phone.at(`http://127.0.0.1:${again.door.port}`);
    expect(await questions(back)).toEqual([]);
    expect(refusal(await answer(back, question, "no", { note: "use the trash" }))).toEqual([410, "question_gone"]);
    expect(refusal(await answer(back, other, "yes"))).toEqual([410, "question_gone"]);
    expect(again.store.replayKinds(id, ["prompt"])).toHaveLength(2);
  });

  test("a device that was revoked, and a folder that was taken off the list, between the list and the answer", async () => {
    const { door, manager, id, project, backend, phone, resolved, cwd } = await setup();
    const tablet = await pair(door, "Tablet");
    const outcome = backend.ask("make");
    const [mine, theirs] = [(await questions(phone))[0] as Question, (await questions(tablet))[0] as Question];
    door.revoke(tablet.deviceId as string, "computer");
    expect(refusal(await answer(tablet, theirs, "yes"))).toEqual([401, "device_revoked"]);
    expect(door.nonces.size(tablet.deviceId)).toBe(0);

    door.projects.remove(project.id);
    expect(refusal(await answer(phone, mine, "yes"))).toEqual([403, "not_writable"]);
    // It can still be read, and answered at the computer or once the folder is back.
    const again = (await questions(phone))[0] as Question;
    expect([again.key, manager.openQuestions(id), resolved()]).toEqual([mine.key, 1, []]);
    door.projects.add(cwd);
    expect((await answer(phone, again, "yes")).json.accepted).toBe(true);
    expect(await outcome).toEqual(YES);
  });

  test("a revocation while the body of an answer is on its way", async () => {
    const { door, manager, home, id, backend, phone, resolved } = await setup();
    void backend.ask("make");
    const question = (await questions(phone))[0] as Question;
    const request = phone.prepare("POST", pathOf(question), { body: { cardSha256: sha256Hex(question.card), choiceId: "yes" }, nonce: question.nonce });
    const { promise, resolve } = Promise.withResolvers<void>();
    const answered = phone.deliver(request, { hold: { at: request.headBytes, until: promise } });
    await waitFor(() => door.connections.count(phone.deviceId) === 1, "the request");
    // By another program on the same database, of which this monadd hears nothing.
    const elsewhere = new DeviceStore({ dbPath: join(home, "monad.db") });
    elsewhere.revoke(phone.deviceId as string, "computer");
    elsewhere.close();
    resolve();
    expect(refusal(await answered)).toEqual([401, "device_revoked"]);
    expect([manager.openQuestions(id), resolved()]).toEqual([1, []]);
  });

  test("for good, by its id or by a choice that calls itself one; one that is not offered; two choices of one id", async () => {
    const { backend, phone, manager, id, resolved } = await setup();
    void backend.ask("make");
    const ask = async (choice: string, more: Record<string, unknown> = {}) => refusal(await answer(phone, (await questions(phone))[0] as Question, choice, more));
    expect(await ask("always")).toEqual([403, "always_refused"]);
    expect(await ask("never")).toEqual([403, "always_refused"]);
    for (const choice of ["", "Yes", "YES", "yes ", "allow_once"]) {
      expect(await ask(choice)).toEqual([400, "choice_unknown"]);
    }
    // Strict: nothing beside the choice, the card and a note, and words only with a no.
    expect(await ask("yes", { kind: "allow_once" })).toEqual([400, "invalid_request"]);
    expect(await ask("yes", { note: "and be quick" })).toEqual([400, "invalid_request"]);
    expect(await ask("no", { note: "" })).toEqual([400, "invalid_request"]);
    expect(await ask("yes", { cardSha256: "x" })).toEqual([400, "invalid_request"]);
    expect([manager.openQuestions(id), resolved()]).toEqual([1, []]);

    // The same id once for a yes and once for a no, and a kind this monad does not know.
    await manager.cancel(id);
    void backend.hooks.requestPermission({
      sessionId: "v",
      toolCall: { toolCallId: "t", title: "x" },
      options: [
        { optionId: "1", name: "Yes", kind: "allow_once" },
        { optionId: "1", name: "No", kind: "reject_once" },
        { optionId: "2", name: "Later", kind: "allow_later" as "allow_once" },
      ],
    });
    expect(await ask("1")).toEqual([400, "choice_unknown"]);
    expect(await ask("2")).toEqual([403, "needs_computer"]);
    expect(manager.openQuestions(id)).toBe(1);
  });

  test("a yes to a card that was cut or lacks something; a no to it counts", async () => {
    const { backend, phone, cwd } = await setup();
    const cut = backend.ask(`echo ${"x".repeat(QUESTION_CARD_MAX_BYTES)}`);
    const missing = backend.ask("look", { content: [{ type: "content", content: { type: "image", data: "", mimeType: "image/png" } }] });
    for (const [index, outcome] of [cut, missing].entries()) {
      const [question] = await questions(phone);
      const card = cardOf(question as Question);
      expect(index === 0 ? card.cut : card.missing).toBe(index === 0 ? true : "something that is no text (image)");
      expect(card.folder).toBe(cwd);
      expect(refusal(await answer(phone, question as Question, "yes"))).toEqual([403, "needs_computer"]);
      const [again] = await questions(phone);
      expect((await answer(phone, again as Question, "no")).json).toEqual({ accepted: true, by: "this" });
      expect(await outcome).toEqual(NO);
    }
  });

  test("nothing a refusal says names a path or what is inside", async () => {
    const { root, backend, phone, audit, store } = await setup();
    void backend.ask("make");
    const question = (await questions(phone))[0] as Question;
    const append = store.append.bind(store);
    store.append = (() => {
      store.append = append;
      throw new Error(`cannot write ${root}`);
    }) as typeof store.append;
    const broken = await answer(phone, question, "yes");
    expect(refusal(broken)).toEqual([500, "internal"]);
    expect(broken.text).not.toContain(root);
    // It was not taken for an answer, and nobody waits for one any more.
    expect([(await questions(phone)).length, store.replayKinds(question.sessionId, ["permission_resolved"])]).toEqual([0, []]);
    expect(audit().map(({ kind, detail }) => [kind, detail?.why])).toEqual([["question_answered", undefined], ["answer_refused", "internal"]]);
  });

  test("the same request again gets the refusal it got, for a body that is no answer and for a failure in monad too", async () => {
    const { store, backend, phone, resolved } = await setup();
    void backend.ask("make");
    const question = (await questions(phone))[0] as Question;
    for (let round = 0; round < 2; round += 1) {
      expect(refusal(await answer(phone, question, "no", { note: "" }))).toEqual([400, "invalid_request"]);
    }
    const again = (await questions(phone))[0] as Question;
    const append = store.append.bind(store);
    store.append = (() => {
      store.append = append;
      throw new Error("disk full");
    }) as typeof store.append;
    for (let round = 0; round < 2; round += 1) {
      expect(refusal(await answer(phone, again, "yes"))).toEqual([500, "internal"]);
    }
    expect(resolved()).toEqual([]);
  });

  test.each(["audit", "touch"] as const)("the same request again gets the failure it got, whatever was in it, when monad could not write (%s)", async (part) => {
    const { door, backend, phone, resolved, audit } = await setup();
    void backend.ask("make");
    for (const [choice, more] of [["no", { note: "" }], ["always", {}], ["yes", {}]] as const) {
      const question = (await questions(phone))[0] as Question;
      // The audit's row, or before it the device's "last seen", in a database that takes neither.
      const broken = spyOn(door.devices, part).mockImplementation(() => {
        throw new Error("disk full");
      });
      expect(refusal(await answer(phone, question, choice, more))).toEqual([500, "internal"]);
      broken.mockRestore();
      expect(refusal(await answer(phone, question, choice, more))).toEqual([500, "internal"]);
    }
    expect([resolved(), audit()]).toEqual([[], []]);
    expect((await answer(phone, (await questions(phone))[0] as Question, "yes")).json).toEqual({ accepted: true, by: "this" });
  });

  test("one that is refused before it is read is in the audit too, so many a minute", async () => {
    const { door, backend, phone, id, audit } = await setup();
    const tablet = await pair(door, "Tablet");
    void backend.ask("make");
    const question = (await questions(phone))[0] as Question;
    const gone = { ...question, key: crypto.randomUUID() };
    expect(refusal(await answer(phone, question, "always"))).toEqual([403, "always_refused"]);
    expect(refusal(await answer(phone, question, "yes"))).toEqual([401, "nonce_refused"]);
    expect(refusal(await answer(phone, question, "yes", {}, { signOverrides: { body: "{}" } }))).toEqual([401, "signature_invalid"]);
    expect(refusal(await answer(phone, gone, "yes"))).toEqual([410, "question_gone"]);
    expect(refusal(await answer(phone, (await questions(phone))[0] as Question, "no", { note: 1 }))).toEqual([400, "invalid_request"]);
    const row = (why: string, key = question.key) => ({ kind: "answer_refused", deviceId: phone.deviceId, detail: { sessionId: id, question: key, why } });
    expect(audit()).toMatchObject([row("always_refused"), row("nonce_refused"), row("signature_invalid"), row("question_gone", gone.key), row("invalid_request")]);
    // Whoever has the request key alone cannot fill the disk with them, nor another device's share.
    for (let index = 0; index < 12; index += 1) {
      expect(refusal(await answer(phone, gone, "yes"))).toEqual([410, "question_gone"]);
    }
    expect(audit()).toHaveLength(11);
    await answer(tablet, gone, "yes");
    expect(audit().at(-1)).toMatchObject({ deviceId: tablet.deviceId, detail: { why: "question_gone" } });
  });

  test("an answer to one that is over hears by whom, also that nobody did", async () => {
    const { manager, id, backend, phone } = await setup();
    const agent = new AbortController();
    const outcome = backend.ask("one", {}, agent.signal);
    const taken = (await questions(phone))[0] as Question;
    agent.abort();
    expect(await outcome).toEqual(CANCELLED);
    expect((await answer(phone, taken, "yes")).json).toEqual({ accepted: false, by: null });
    void backend.ask("two");
    const first = (await questions(phone))[0] as Question;
    const second = (await questions(phone))[0] as Question;
    expect((await answer(phone, first, "yes")).json).toEqual({ accepted: true, by: "this" });
    // Its own answer counted, asked again with another number; another choice did not.
    expect((await answer(phone, second, "yes")).json).toEqual({ accepted: true, by: "this" });
    void backend.ask("three");
    const [third, fourth] = [(await questions(phone))[0] as Question, (await questions(phone))[0] as Question];
    await answer(phone, third, "yes");
    expect((await answer(phone, fourth, "no")).json).toEqual({ accepted: false, by: "this" });
    expect(manager.openQuestions(id)).toBe(0);
  });
});

describe("a denial with words", () => {
  test.each(["interactive", "fix"] as const)("goes to the session as its next message, once, in %s mode", async (mode) => {
    const { manager, store, id, backend, phone, audit } = await setup();
    if (mode === "fix") {
      await manager.setMode(id, "fix");
    }
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "clean up" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    const outcome = backend.ask("rm -rf /tmp/x");
    const question = (await questions(phone))[0] as Question;
    const response = await answer(phone, question, "no", { note: "Use the trash.\nAlways." });
    expect(response.json).toEqual({ accepted: true, by: "this" });
    expect(await outcome).toEqual(NO);
    expect(manager.queue(id).prompts).toEqual([expect.objectContaining({ text: "Use the trash.\nAlways.", deviceId: phone.deviceId, signed: true })]);
    await answer(phone, question, "no", { note: "Use the trash.\nAlways." });
    backend.turns[0]?.("cancelled"); // As claude-agent-acp ends a turn over some denials.
    await waitFor(() => backend.prompts.length === 2, "the next message");
    expect(backend.prompts).toEqual(["clean up", "Use the trash.\nAlways."]);
    backend.turns[1]?.("end_turn");
    await waitFor(() => manager.get(id)?.status === "idle", "the end");
    expect(backend.prompts).toHaveLength(2);
    const prompt = store.replayKinds(id, ["prompt"])[1]?.payload as { _meta: Record<string, unknown> };
    expect(prompt._meta).toEqual({ "monad.sh/promptId": expect.stringMatching(/^note-[0-9a-f-]{36}$/), "monad.sh/device": phone.deviceId });
    expect(audit()).toMatchObject([
      { deviceId: phone.deviceId, detail: { sessionId: id, question: question.key, requestSeq: question.seq, choice: "no", kind: "reject_once", cardSha256: sha256Hex(question.card) } },
    ]);
  });

  test("never says that words counted which went nowhere: a second no with words, after one without or with others", async () => {
    const { manager, id, backend, phone, resolved } = await setup();
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    const seen = async () => (await questions(phone)).at(-1) as Question;
    const texts = () => manager.queue(id).prompts.map(({ text }) => text);

    void backend.ask("one");
    const [silent, spoken] = [await seen(), await seen()];
    expect((await answer(phone, silent, "no")).json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, spoken, "no", { note: "use the trash" })).json).toEqual({ accepted: false, by: "this" });
    expect(texts()).toEqual([]);

    void backend.ask("two");
    const [first, same, none, other] = [await seen(), await seen(), await seen(), await seen()];
    expect((await answer(phone, first, "no", { note: "use the trash" })).json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, same, "no", { note: "use the trash" })).json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, none, "no")).json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, other, "no", { note: "or do not" })).json).toEqual({ accepted: false, by: "this" });
    expect([texts(), resolved().length]).toEqual([["use the trash"], 2]);
  });

  test("is refused whole while the session closes, when no message is taken any more; without words it counts", async () => {
    const { manager, id, backend, phone, resolved } = await setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    backend.exits = promise;
    cleanups.push(resolve);
    const closed = manager.close(id);
    const outcome = backend.ask("one more");
    expect(refusal(await answer(phone, (await questions(phone))[0] as Question, "no", { note: "stop" }))).toEqual([409, "session_closed"]);
    expect(resolved()).toEqual([]);
    expect((await answer(phone, (await questions(phone))[0] as Question, "no")).json).toEqual({ accepted: true, by: "this" });
    expect(await outcome).toEqual(NO);
    resolve();
    await closed;
    expect(manager.queue(id).prompts).toEqual([]);
  });

  test("whose words cannot be written down is no success, and the audit says so", async () => {
    const { manager, id, store, backend, phone, resolved, audit } = await setup();
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    void backend.ask("one");
    const [first, second] = [(await questions(phone))[0] as Question, (await questions(phone))[0] as Question];
    const { enqueue } = store.writing;
    store.writing.enqueue = () => {
      throw new Error("disk full");
    };
    expect(refusal(await answer(phone, first, "no", { note: "use the trash" }))).toEqual([500, "internal"]);
    store.writing.enqueue = enqueue;
    // The denial itself is on record; its words are said not to have gone.
    expect((await answer(phone, second, "no", { note: "use the trash" })).json).toEqual({ accepted: false, by: "this" });
    expect([resolved().length, manager.queue(id).prompts]).toEqual([1, []]);
    expect(audit().map(({ kind, detail }) => [kind, detail?.why])).toEqual([["question_answered", undefined], ["answer_refused", "internal"], ["answer_refused", "settled"]]);
  });

  test("is refused whole when no more messages fit, so the person knows", async () => {
    const { manager, id, backend, phone, resolved } = await setup();
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    for (let index = 0; index < 20; index += 1) {
      manager.submit(id, { promptId: `p${index}`, text: "x" });
    }
    void backend.ask("make");
    expect(refusal(await answer(phone, (await questions(phone))[0] as Question, "no", { note: "no" }))).toEqual([409, "queue_full"]);
    expect(resolved()).toEqual([]);
    expect((await answer(phone, (await questions(phone))[0] as Question, "no")).json.accepted).toBe(true);
  });

  test("is refused whole when its words are a command that monad does not send", async () => {
    const { manager, id, backend, phone, resolved } = await setup();
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    void backend.ask("make");
    expect(refusal(await answer(phone, (await questions(phone))[0] as Question, "no", { note: "/mcp enable all" }))).toEqual([400, "command_refused"]);
    expect([resolved(), manager.queue(id).prompts]).toEqual([[], []]);
  });
});

describe("a close from a phone", () => {
  test("settles the open questions in its name, everywhere it is said", async () => {
    const { door, manager, id, backend, phone, resolved } = await setup();
    const tablet = await pair(door, "Tablet");
    const stream = await machineStream(tablet);
    const window = windowOn(manager, id);
    const outcome = backend.ask("make");
    const [mine, theirs] = [(await questions(phone))[0] as Question, (await questions(tablet))[0] as Question];
    expect((await phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} })).json).toMatchObject({ state: "closed", openQuestions: 0 });
    expect(await outcome).toEqual(CANCELLED);
    expect(resolved()).toEqual([{ ...CANCELLED, by: "Pocket", deviceId: phone.deviceId, toolCallId: "call-1", requestSeq: mine.seq, message: "cancelled" }]);
    expect(window.told.map(({ by }) => by)).toEqual([{ kind: "device", deviceId: phone.deviceId as string, name: "Pocket" }]);
    await waitFor(() => stream.of("question-settled").length === 1, "the news");
    expect(stream.of("question-settled")).toEqual([{ key: mine.key, by: "Pocket" }]);
    expect((await answer(phone, mine, "yes")).json).toEqual({ accepted: false, by: "this" });
    expect((await answer(tablet, theirs, "yes")).json).toEqual({ accepted: false, by: "Pocket" });
  });
});

describe("a cancel from a phone", () => {
  test("settles both open questions in its name, and only so many a minute", async () => {
    const { manager, id, backend, phone, resolved } = await setup();
    const stream = await machineStream(phone);
    const window = windowOn(manager, id);
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    const outcomes = [backend.ask("one"), backend.ask("two")];
    const open = await questions(phone);
    const cancel = () => phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} });
    expect((await cancel()).json).toMatchObject({ state: "idle", openQuestions: 0 });
    expect(await Promise.all(outcomes)).toEqual([CANCELLED, CANCELLED]);
    expect(resolved().map(({ by, deviceId, message }) => [by, deviceId, message])).toEqual(Array(2).fill(["Pocket", phone.deviceId, "cancelled"]));
    expect(window.told.map(({ key }) => key)).toEqual(open.map(({ key }) => key));
    await waitFor(() => stream.of("question-settled").length === 2, "the news");
    expect((await answer(phone, open[0] as Question, "yes")).json).toEqual({ accepted: false, by: "this" });
    for (let index = 1; index < CANCELS_PER_MINUTE; index += 1) {
      expect((await cancel()).status).toBe(200);
    }
    expect(refusal(await cancel())).toEqual([429, "too_many_cancels"]);
  });

  test("stops a turn that runs here in a session that another monadd closed, and its question, where the phone could write", async () => {
    const { door, manager, project, id, home, backend, phone, resolved } = await setup();
    const tablet = await pair(door, "Tablet");
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await waitFor(() => backend.turns.length === 1, "the turn");
    const outcome = backend.ask("make");
    const store = new SessionStore({ dbPath: join(home, "monad.db") });
    try {
      await new SessionManager({ store, env: { ...process.env, MONAD_HOME: home }, pid: 5151, createBackend: () => new Backend({} as BackendHooks) }).close(id);
    } finally {
      store.close();
    }
    // It still waits here and is listed, but the session takes no answer from a phone any more.
    expect(refusal(await answer(phone, (await questions(phone))[0] as Question, "yes"))).toEqual([409, "session_closed"]);
    expect(resolved()).toEqual([]);
    const cancel = (by: TestPhone) => by.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} });
    // The folder still decides: off the list, the turn is not a phone's to stop.
    door.projects.remove(project.id);
    expect(refusal(await cancel(tablet))).toEqual([403, "not_writable"]);
    door.projects.add(project.path);
    expect((await cancel(phone)).json).toMatchObject({ state: "closed", openQuestions: 0 });
    expect([await outcome, (await turn).stopReason]).toEqual([CANCELLED, "cancelled"]);
    expect(resolved()).toMatchObject([{ by: "Pocket", deviceId: phone.deviceId, message: "cancelled" }]);
    expect(manager.get(id)?.status).toBe("closed");
  });
});
