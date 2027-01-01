import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { HarnessLook } from "@aaroncx/backends";
import { nativeSetup, type ServerLook } from "@aaroncx/backends/native";
import {
  type BackendHooks,
  DeviceStore,
  LimitReachedError,
  type NextAi,
  type OpenQuestion,
  Projects,
  type RunOptions,
  type SessionBackend,
  SessionManager,
  SessionStore,
  writeAppConfig,
  writeNextAis,
} from "@aaroncx/engine";
import {
  EventPageSchema,
  MachineResponseSchema,
  NEXT_CHANGES_PER_MINUTE,
  NextListSchema,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  QuestionListSchema,
  type SessionRecord,
  SessionSummarySchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { chunk, toolCall } from "../../../packages/engine/test/fixtures/log-events.ts";
import { momentOf } from "../../../packages/engine/src/takeover.ts";
import { AppDoor } from "../src/app/door.ts";
import { Harnesses, providerNow } from "../src/harnesses.ts";
import { inUse, NextList } from "../src/next.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * The next AI at a limit, as a paired phone has it (next-v1 and next-v2): the list, which it can sort, shorten and switch off and nothing else, what
 * becomes at a takeover of what it signed before, the way back to the first AI, and what it reads of all that in a session's log. The
 * vendors and the looks at them are the test's, and everything between them and the phone is monadd's. The rules of the list are
 * next.test.ts's, those of the takeover and the return the engine's next-at-limit.test.ts.
 */

setDefaultTimeout(60_000);

const examples = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/next-examples.json", import.meta.url), "utf8"));

interface Example {
  name: string;
  method: string;
  target: string;
  signed: boolean;
  body?: object;
  status: number;
  answer: unknown;
}

const LOGIN = "phone-owner@example.com";
const HOST = "machine.example.ts.net:7443";
const CLAUDE: RunOptions = { backend: "claude-acp", model: "opus", effort: "high" };
const CODEX: RunOptions = { backend: "codex-acp", model: "gpt-x", effort: "high" };
const GLM: RunOptions = { backend: "opencode-acp", model: "openrouter/z/glm" };
const QWEN: RunOptions = { backend: "native:ollama/qwen3:8b" };
/** So that the sentence names a day, as the one of the examples does. */
const UNTIL = new Date(Date.now() + 30 * 60 * 60_000).toISOString();
const SAID = "You've hit your session limit";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

/** What a test makes of the AIs of one kind. */
interface Vendor {
  /** Whether its account is at its limit. "at once": before it did anything for the message. */
  isAtLimit?: boolean | "at once";
  /** Before its program has ended. */
  closing?: () => Promise<void>;
}

/** A monadd in this process with a list of three, a registered folder, and a phone. The server of the local model is off where a test says so. */
async function setup(server: ServerLook = { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 65_536, seesPictures: false }] }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-next-")));
  cleanups.push(() => removeDir(root));
  const [home, cwd] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeAppConfig({ machineId: crypto.randomUUID(), address: `https://${HOST}` }, join(home, "app.json"));
  const [dbPath, env] = [join(home, "monad.db"), { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1" }];
  const store = new SessionStore({ dbPath });
  const projects = new Projects(store, { env });
  const computer = (machine = "Build box") => ({ machine, secret: "the token of the examples" });
  const harnesses = new Harnesses({
    lookAtClaude: async (): Promise<HarnessLook> => ({ state: "ready", version: "2.1.341" }),
    otherAddress: () => undefined,
    gated: {
      "codex-acp": { look: async () => ({ state: "ready" }), isHere: true },
      "opencode-acp": { look: async () => ({ state: "ready" }), isHere: true },
    },
    native: (found) => nativeSetup(env, [], found),
    isListening: async () => false,
    lookAtServer: () => async () => ({ ...server }),
    used: () => inUse(store),
  });
  const next = new NextList({
    store,
    projects,
    harnesses: () => harnesses,
    provider: (backend) => providerNow(backend, env, computer()),
    opencode: () => [
      { id: "openrouter/z/glm", ask: "OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer.", mark: "openrouter, OpenRouter", paid: true },
    ],
    otherAddress: () => undefined,
    clean: (text) => text,
    computer: () => computer(),
    dbPath,
  });
  const vendors: Record<string, Vendor> = {};
  const ends: Array<() => void> = [];
  const hooksOf = new Map<string, BackendHooks>();
  /** What the list for a phone waits for besides. */
  const waits: { list?: () => Promise<void> } = {};
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    next,
    createBackend: async (record, hooks) => backend(record, hooks),
  });
  function backend(record: SessionRecord, hooks: BackendHooks): SessionBackend {
    const vendor = () => vendors[record.backend] ?? {};
    const says = (text: string, messageId: string) => hooks.onUpdate(chunk("vendor", text, messageId) as never);
    hooks.setAgentSessionId(`${record.backend} of ${record.id}`);
    hooksOf.set(record.id, hooks);
    return {
      prompt: async (_request, beforeSend): Promise<PromptResponse> => {
        beforeSend();
        if (!vendor().isAtLimit) {
          says("I go on.", `${record.backend} ${ends.length}`);
          await new Promise<void>((resolve) => ends.push(resolve));
          return { stopReason: "end_turn" };
        }
        if (vendor().isAtLimit !== "at once") {
          says("I look.", "claude 1");
          hooks.onUpdate(toolCall("vendor", "call 1") as never);
        }
        says(SAID, "claude 2");
        throw new LimitReachedError(-32003, SAID, { errorKind: "rate_limit", poolId: "plan" }, UNTIL);
      },
      cancel: async () => ends.at(-1)?.(),
      close: async () => await vendor().closing?.(),
    };
  }
  const door = new AppDoor({
    manager,
    store,
    projects,
    env,
    dbPath,
    configPath: join(home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    log: () => {},
    harnesses: (machine) => harnesses.list(computer(machine)),
    catchUp: async () => {
      await waits.list?.();
      await harnesses.catchUp();
    },
    next,
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    await harnesses.close();
    store.close();
  });
  const project = projects.add(cwd);
  const agree = (...ais: Array<RunOptions & { name: string }>) =>
    store.next.set(ais.map((ai) => ({ agreedAt: new Date().toISOString(), ...ai, ...(next.receiverOf(ai) ?? { ask: "", mark: "" }) })));
  agree({ ...CODEX, name: "Codex" }, { ...GLM, name: "opencode" }, { ...QWEN, name: "qwen3:8b" });
  await harnesses.look(computer());
  const phone = await pair(door, "Pocket");

  const session = async (more: Partial<Parameters<SessionManager["create"]>[0]> = {}) => (await manager.create({ cwd, backend: "claude-acp", ...more })).id;
  const turn = async (act: () => unknown) => {
    const before = ends.length;
    act();
    await waitFor(() => ends.length > before, "the turn");
  };
  const end = async (id: string) => {
    ends.at(-1)?.();
    await waitFor(() => !manager.inTurn(id), "the end of the turn");
  };
  const say = (id: string, text: string, more: object = {}) =>
    turn(() => manager.submit(id, { promptId: crypto.randomUUID(), text, deviceId: phone.deviceId as string, ...more }));
  /** A chat of Claude's that Codex has in its place since a moment ago, or the other way round, and no turn runs. */
  const stoodIn = async (from: RunOptions = CLAUDE, to: RunOptions & { name: string } = { ...CODEX, name: "Codex" }) => {
    agree(to);
    const id = await session(from);
    vendors[from.backend] = { isAtLimit: true };
    await say(id, "Mend it.");
    await end(id);
    vendors[from.backend] = {};
    expect(store.get(id)?.backend).toBe(to.backend);
    return id;
  };
  /** The agent that has the session now wants to change a file there. */
  const asks = (id: string) => {
    const path = join(cwd, "a.txt");
    return hooksOf.get(id)?.requestPermission({
      sessionId: "vendor",
      toolCall: { toolCallId: crypto.randomUUID(), kind: "edit", title: "Edit a.txt", status: "pending", locations: [{ path }], rawInput: { file_path: path, old_string: "a", new_string: "b" } },
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
  };
  return {
    ...{ cwd, dbPath, store, manager, projects, project, door, phone, vendors, waits, agree, session, say, end, stoodIn },
    asks,
    /** Whether the agent that has the session now is let change a file there without a question. Ends that question, if there is one. */
    changesUnasked: async (id: string): Promise<boolean> => {
      const before = manager.questions().length;
      const answer = asks(id);
      const question = manager.questions()[before];
      if (question) {
        manager.answerQuestion(question.key, "no", { kind: "computer" });
      }
      expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: question ? "no" : "yes" } });
      return question === undefined;
    },
    entries: () => store.next.list().map(({ ai }) => ai),
    put: (...entries: string[]) => phone.send("PUT", "/app/v1/next", { body: { entries } }),
    /** The same with the list that the phone had shown. */
    change: (was: string[], ...entries: string[]) => phone.send("PUT", "/app/v1/next", { body: { entries, was } }),
    /** A request that a phone signed for a session in which nothing asks, and that did not get through yet. */
    signs: async (id: string, what: "asking" | "prompt", body: object = {}, from = phone) =>
      from.prepare("POST", `/app/v1/sessions/${id}/${what}?permissions=skip`, { body, nonce: await from.challenge() }),
    back: (id: string, from = phone) => from.send("POST", `/app/v1/sessions/${id}/back`, { body: {} }),
    lines: (id: string) => store.replayKinds(id, ["error"]).map(({ payload }) => (payload as { message: string }).message),
    audit: () =>
      door.devices
        .auditLog(1000)
        .filter(({ kind }) => kind === "next_changed" || kind === "session_went_back")
        .map(({ kind, deviceId, detail }) => ({ kind, deviceId, detail })),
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

const refusal = ({ status, json }: PhoneResponse) => [status, json?.error?.code];
const idsOf = ({ json }: PhoneResponse) => NextListSchema.parse(json).entries.map(({ id }) => id);

/** Something that waits until the test lets it go on, and says that it was reached. */
function gate() {
  const [at, open] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  cleanups.push(() => open.resolve());
  return {
    wait: async () => {
      at.resolve();
      await open.promise;
    },
    reached: at.promise,
    go: () => open.resolve(),
  };
}

describe("next-examples.json", () => {
  /** The same for two of one kind: times, numbers of events, and the ids by the order in which they come. */
  const alike = (value: unknown): unknown => {
    const ids = new Map<string, string>();
    const idOf = (id: string) => ids.get(id) ?? ids.set(id, `id ${ids.size + 1}`).get(id);
    const text = JSON.stringify(value)
      .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"a time"')
      .replace(/"(lastSeq|seq|firstSeq|prompt)":\d+/g, '"$1":0')
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => idOf(id) as string);
    return JSON.parse(text);
  };

  test("each request gets the answer that the example has, and the log of a takeover and a return is that of the example", async () => {
    const s = await setup({ is: "off" });
    const { manager, phone, door } = s;
    const by = { deviceId: phone.deviceId as string, name: "Pocket" };
    door.devices.allow("skip", [by.deviceId]);
    const [id, review, closed] = [await s.session(CLAUDE), await s.session({ mode: "review" }), await s.session()];
    await manager.close(closed);
    /** The one of the example, and the one here. */
    const both: Array<[string, string]> = [
      [examples.deviceId, by.deviceId],
      [examples.projectId, s.project.id],
      [examples.sessions.chat, id],
      [examples.sessions.review, review],
      [examples.sessions.closed, closed],
      [examples.folder, s.cwd],
      [examples.moment, momentOf(UNTIL)],
    ];
    const here = (text: string) => both.reduce((so, [theirs, ours]) => so.replaceAll(theirs, ours), text);
    /** As it stands within JSON, where a path of Windows has each backslash twice. */
    const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
    const there = (value: unknown) => JSON.parse(both.reduce((so, [theirs, ours]) => so.replaceAll(inJson(ours), inJson(theirs)), JSON.stringify(value)));
    const before: Record<string, () => unknown> = {
      "back, while the other one still answers": async () => {
        s.vendors["claude-acp"] = { isAtLimit: true };
        expect(manager.setPermissions(id, "skip", by)).toBe("changed");
        await s.say(id, "Mend it.", { signed: true, permissions: "skip" });
        s.vendors["claude-acp"] = {};
      },
      "a chat that another AI has in place of its first one": () => s.end(id),
      "back in a review": async () => {
        await s.say(id, "Thanks.");
        await s.end(id);
      },
    };
    const made: Example[] = [];
    for (const { name, method, target, signed, body } of examples.requests as Example[]) {
      await before[name]?.();
      const { status, json } = await phone.send(method, here(target), body && { body: here(JSON.stringify(body)) });
      made.push({ name, method, target, signed, ...(body && { body }), status, answer: there(json) });
    }
    const stream = await phone.openEvents(`/app/v1/sessions/${id}/events?after=0`);
    await waitFor(() => stream.events.some(({ name }) => name === "live"), "the whole log");
    stream.close();
    const log = there(stream.events.filter(({ name }) => name === "event").map(({ data }) => JSON.parse(data)));
    const page = EventPageSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json);
    expect(alike(made)).toEqual(alike(examples.requests));
    expect(alike(log)).toEqual(alike(examples.log));
    // A phone that reads pages gets the same events, since no message here came in more than one piece.
    expect(alike(there(page.events))).toEqual(alike(examples.log));

    // The list is switched off by now. Each of these is a chat of its own, and in the last one the message is a command.
    s.vendors["claude-acp"] = { isAtLimit: "at once" };
    const turns: Record<string, unknown> = {};
    for (const [next, list, text] of [["off", [], "Mend it."], ["nobody", [{ ...QWEN, name: "qwen3:8b" }], "Mend it."], ["not_here", [{ ...QWEN, name: "qwen3:8b" }], "/compact"]] as const) {
      s.agree(...list);
      const chat = await s.session(CLAUDE);
      manager.submit(chat, { promptId: crypto.randomUUID(), text, deviceId: by.deviceId });
      await waitFor(() => !manager.inTurn(chat), "the end of the turn");
      const { events } = EventPageSchema.parse((await phone.send("GET", `/app/v1/sessions/${chat}/events?before=end`)).json);
      turns[next] = there(events.slice(events.findIndex(({ kind }) => kind === "prompt")));
    }
    expect(alike(turns)).toEqual(alike(examples.turnsAtLimit));
  });

  test("the machine says that it has all of it", async () => {
    const { phone } = await setup();
    const { capabilities } = MachineResponseSchema.parse((await phone.machine()).json);
    expect(capabilities.filter((each) => each.startsWith("next-"))).toEqual(["next-v1", examples.capability]);
  });
});

describe("the list on a phone", () => {
  test("is changed ten times a minute by one phone, a request that changes nothing costs nothing, and the audit has who did what", async () => {
    const { phone, put, entries, audit, door } = await setup();
    const [CODEX, OPENCODE, OLLAMA] = ["codex-acp", "opencode-acp:openrouter", "native:ollama"] as const;
    const orders = [[OPENCODE, CODEX, OLLAMA], [CODEX, OPENCODE, OLLAMA]];
    expect(idsOf(await phone.send("GET", "/app/v1/next"))).toEqual([CODEX, OPENCODE, OLLAMA]);
    // What is refused counts as little as what changes nothing.
    for (const wrong of [[CODEX, "claude-acp"], [CODEX, CODEX]]) {
      expect([...refusal(await put(...wrong)), entries()]).toEqual([400, "invalid_request", [CODEX, OPENCODE, OLLAMA]]);
    }
    for (let n = 0; n < NEXT_CHANGES_PER_MINUTE; n += 1) {
      const order = orders[n % 2] as string[];
      expect([idsOf(await put(...order)), idsOf(await put(...order)), entries()]).toEqual([order, order, order]);
    }
    const late = await put(CODEX);
    expect([...refusal(late), late.json.error.message, entries()]).toEqual([
      ...[429, "too_many_changes", "This device changed the list too often. Wait a minute and try again."],
      [CODEX, OPENCODE, OLLAMA],
    ]);
    expect(idsOf(await put(CODEX, OPENCODE, OLLAMA))).toHaveLength(3);
    // The limit is of each phone by itself.
    const other = await pair(door, "Second");
    expect(idsOf(await other.send("PUT", "/app/v1/next", { body: { entries: [] } }))).toEqual([]);
    const row = (by: TestPhone, order: string[] = []) => ({ kind: "next_changed" as const, deviceId: by.deviceId, detail: { entries: order.join(", ") } });
    expect(audit()).toEqual([...Array.from({ length: NEXT_CHANGES_PER_MINUTE }, (_, n) => row(phone, orders[n % 2])), row(other)]);
  });

  test("is not changed by a phone that had shown another one, which hears that in a sentence of its own", async () => {
    const { store, dbPath, put, change, entries, audit, phone } = await setup();
    const [CODEX, OPENCODE, OLLAMA] = ["codex-acp", "opencode-acp:openrouter", "native:ollama"] as const;
    const MEANWHILE = "The list was changed since this phone showed it, so it was left as it is. Look at it again before you change it.";
    const shown = entries();
    const isRefused = async (answer: PhoneResponse, now: string[]) =>
      expect([...refusal(answer), answer.json?.error?.message, entries()]).toEqual([400, "invalid_request", MEANWHILE, now]);
    // Somebody took one off meanwhile. This phone would take off another one, sort those that are left, or have that one back.
    await put(CODEX, OLLAMA);
    for (const wanted of [[CODEX], [OLLAMA, CODEX], [OPENCODE, CODEX, OLLAMA], []]) {
      await isRefused(await change(shown, ...wanted), [CODEX, OLLAMA]);
    }
    // The same ones in another order are another list as well.
    await isRefused(await change([OLLAMA, CODEX], CODEX), [CODEX, OLLAMA]);
    expect(idsOf(await change([CODEX, OLLAMA], OLLAMA, CODEX))).toEqual([OLLAMA, CODEX]);
    expect(idsOf(await change([OLLAMA, CODEX], OLLAMA, CODEX))).toEqual([OLLAMA, CODEX]);
    // The command line writes the list by itself, here after this request was looked at and before it is written.
    const keep = store.next.keep.bind(store.next);
    spyOn(store.next, "keep").mockImplementationOnce((...how) => {
      writeNextAis(dbPath, store.next.list().filter(({ ai }: NextAi) => ai !== OLLAMA));
      return keep(...how);
    });
    await isRefused(await change([OLLAMA, CODEX], CODEX, OLLAMA), [CODEX]);
    // An id that is not on it is refused as before, and without `was` nothing is different.
    const unknown = await change([CODEX], CODEX, OPENCODE);
    expect([...refusal(unknown), unknown.json?.error?.message]).toEqual([400, "invalid_request", expect.stringContaining("Only the computer puts an AI on it")]);
    expect(idsOf(await put())).toEqual([]);
    expect(idsOf(await change([]))).toEqual([]);
    const row = (...order: string[]) => ({ kind: "next_changed" as const, deviceId: phone.deviceId, detail: { entries: order.join(", ") } });
    expect(audit()).toEqual([row(CODEX, OLLAMA), row(OLLAMA, CODEX), row()]);
  });

  test("answers a request that comes once more because its answer was lost, and nothing changes by it", async () => {
    const { change, entries, audit, phone } = await setup();
    const [CODEX, OPENCODE, OLLAMA] = ["codex-acp", "opencode-acp:openrouter", "native:ollama"] as const;
    const shown = entries();
    expect(shown).toEqual([CODEX, OPENCODE, OLLAMA]);
    for (let times = 0; times < NEXT_CHANGES_PER_MINUTE + 2; times += 1) {
      const answer = await change(shown, OLLAMA, CODEX);
      expect([answer.status, idsOf(answer), entries()]).toEqual([200, [OLLAMA, CODEX], [OLLAMA, CODEX]]);
    }
    expect(audit()).toEqual([{ kind: "next_changed", deviceId: phone.deviceId, detail: { entries: `${OLLAMA}, ${CODEX}` } }]);
  });

  test("is not changed by a body that is no list of ids", async () => {
    const { phone, entries, audit } = await setup();
    const before = entries();
    for (const body of [{}, { entries: "codex-acp" }, { entries: [""] }, { entries: [{ id: "codex-acp" }] }, { entries: [], ask: "OpenAI gets it." }, { entries: Array(51).fill("codex-acp") }, { was: before }, { entries: [], was: null }, { entries: [], was: [""] }, { entries: [], was: Array(51).fill("codex-acp") }]) {
      expect([body, ...refusal(await phone.send("PUT", "/app/v1/next", { body }))]).toEqual([body, 400, "invalid_request"]);
    }
    expect([entries(), audit()]).toEqual([before, []]);
  });

  test("is not for a phone that the computer took away, also where another monadd did that while the answer waited", async () => {
    const { phone, door, waits, put, entries } = await setup();
    const before = entries();
    const look = gate();
    waits.list = look.wait;
    const asked = phone.send("GET", "/app/v1/next");
    await look.reached;
    door.devices.revoke(phone.deviceId as string, "computer");
    look.go();
    expect(refusal(await asked)).toEqual([401, "device_revoked"]);
    expect([...refusal(await put("codex-acp")), entries()]).toEqual([401, "device_revoked", before]);
  });
});

describe("a takeover", () => {
  test("takes back every open number first: what was signed for the first AI and got stuck on its way is not there for the next one", async () => {
    const { manager, store, door, phone, vendors, session, say, end, signs, changesUnasked } = await setup();
    const second = await pair(door, "Second");
    door.devices.allow("skip", [phone, second].map(({ deviceId }) => deviceId as string));
    const id = await session(CLAUDE);
    const stuck = [
      { from: phone, request: await signs(id, "asking") },
      { from: phone, request: await signs(id, "prompt", { id: crypto.randomUUID(), text: "Mend the rest." }) },
      { from: second, request: await signs(id, "asking", {}, second) },
    ];
    const ends = gate();
    vendors["claude-acp"] = { isAtLimit: true, closing: ends.wait };
    const goesOn = say(id, "Mend it.");
    await ends.reached;
    // Claude has the chat until Codex takes the message, so this one is for Claude as well.
    stuck.push({ from: phone, request: await signs(id, "asking") });
    expect([store.get(id)?.backend, door.devices.numbersDropped()]).toEqual(["claude-acp", 0]);
    ends.go();
    await goesOn;
    await end(id);
    for (const { from, request } of stuck) {
      expect(refusal(await from.deliver(request))).toEqual([401, "nonce_refused"]);
    }
    expect([store.get(id)?.backend, manager.permissionsOf(id).permissions, manager.inTurn(id)]).toEqual(["codex-acp", "ask", false]);
    expect([door.devices.numbersDropped(), manager.queue(id).prompts, await changesUnasked(id)]).toEqual([1, [], false]);
    // What somebody signs from now on is for Codex.
    expect((await phone.deliver(await signs(id, "asking"))).json).toMatchObject({ backend: "codex-acp", permissions: "skip" });
  });

  test("does not come about where the numbers cannot be taken back: the first AI keeps the chat, and the sentence says why", async () => {
    const { manager, store, door, phone, vendors, session, say, end, lines, dbPath } = await setup();
    door.devices.allow("skip", [phone.deviceId as string]);
    const id = await session(CLAUDE);
    manager.setPermissions(id, "skip", { deviceId: phone.deviceId as string, name: "Pocket" });
    vendors["claude-acp"] = { isAtLimit: true };
    (door.devices as unknown as { db: Database }).db.exec("PRAGMA busy_timeout = 20");
    const other = new Database(dbPath);
    cleanups.push(() => other.close());
    // Another program writes at that very moment, for longer than monadd waits.
    spyOn(door.devices, "dropNumbers").mockImplementationOnce(() => {
      other.exec("BEGIN IMMEDIATE");
      try {
        DeviceStore.prototype.dropNumbers.call(door.devices);
      } finally {
        other.exec("ROLLBACK");
      }
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => logged.mockRestore());
    const signed = { deviceId: phone.deviceId as string, signed: true, permissions: "skip" as const };
    manager.submit(id, { promptId: crypto.randomUUID(), text: "Mend it.", ...signed });
    await waitFor(() => !manager.inTurn(id), "the end of the turn");
    const limit = `Claude is at its limit until ${momentOf(UNTIL)}.`;
    expect(lines(id)).toEqual([`${limit} No other AI took over: monad could not write to its database. Your message is not finished. Send it again when you want.`]);
    expect([store.get(id)?.backend, store.next.ofSession(id), manager.permissionsOf(id).permissions]).toEqual(["claude-acp", [], "skip"]);
    expect(logged.mock.calls.flat().join("\n")).toContain("database is locked");
    // The next message is passed on.
    await say(id, "Mend it now.", signed);
    await end(id);
    expect([lines(id).at(-1), store.get(id)?.backend]).toEqual([`${limit} Codex goes on here with your message.`, "codex-acp"]);
  });

  test("leaves a yes to a question of the first AI without effect, though the next one asks the same", async () => {
    const { manager, phone, vendors, session, say, end, asks } = await setup();
    const id = await session(CLAUDE);
    const asked = asks(id);
    const [question] = QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions as [Question];
    const yes = { body: { cardSha256: sha256Hex(question.card), choiceId: "yes" }, nonce: question.nonce };
    const late = phone.prepare("POST", `/app/v1/sessions/${id}/permissions/${question.key}`, yes);
    vendors["claude-acp"] = { isAtLimit: true };
    await say(id, "Mend it.");
    expect(await asked).toEqual({ outcome: { outcome: "cancelled" } });
    const askedAgain = asks(id);
    const [{ key }] = manager.questions() as [OpenQuestion];
    const refused = await phone.deliver(late);
    // Nobody had a session ask again, so the sentence names what did it. It can be about a question in any other session.
    expect([...refusal(refused), refused.json?.error?.message]).toEqual([401, "nonce_refused", expect.stringContaining("or a chat went to another AI.")]);
    expect(manager.questions().map((each) => each.key)).toEqual([key]);
    manager.answerQuestion(key, "no", { kind: "computer" });
    expect(await askedAgain).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    await end(id);
  });
});

describe("the way back from a phone", () => {
  test("ends a fix that the first AI does not have, and then a person is asked about what was done without a question before", async () => {
    const { manager, stoodIn, back, lines, audit, phone, changesUnasked, say, end } = await setup();
    const id = await stoodIn(CODEX, { ...CLAUDE, name: "Claude" });
    expect(await changesUnasked(id)).toBe(false);
    await manager.setMode(id, "fix");
    await say(id, "Mend it there.", { signed: true });
    await end(id);
    expect(await changesUnasked(id)).toBe(true);
    const answer = await back(id);
    expect(SessionSummarySchema.parse(answer.json)).toMatchObject({ backend: "codex-acp", mode: "interactive", permissions: "ask", writable: true });
    expect(answer.json).not.toHaveProperty("standsIn");
    expect(lines(id).at(-1)).toBe(
      "Codex goes on here from your next message. It hears what Claude did. Codex has no fix mode, so that has ended, and it asks before it does something.",
    );
    await say(id, "Thanks.");
    await end(id);
    expect(await changesUnasked(id)).toBe(false);
    // The same once more changes nothing, and is no second act.
    expect([(await back(id)).status, lines(id).length]).toEqual([200, 2]);
    expect(audit()).toEqual([{ kind: "session_went_back", deviceId: phone.deviceId, detail: { sessionId: id } }]);
  });

  test("is judged once more as it is written: what the phone may not do by then is not done", async () => {
    type Monadd = Awaited<ReturnType<typeof setup>>;
    for (const [meanwhile, status, code, mode] of [
      [({ manager }: Monadd, id: string) => manager.setMode(id, "review"), 403, "not_writable", "review"],
      [({ projects, project }: Monadd) => projects.remove(project.id), 403, "not_writable", "interactive"],
      [({ door, phone }: Monadd) => door.devices.revoke(phone.deviceId as string, "computer"), 401, "device_revoked", "interactive"],
    ] as const) {
      const s = await setup();
      const id = await s.stoodIn(CODEX, { ...CLAUDE, name: "Claude" });
      const ends = gate();
      s.vendors["claude-acp"] = { closing: ends.wait };
      const answer = s.back(id);
      await ends.reached;
      await meanwhile(s, id);
      ends.go();
      expect(refusal(await answer)).toEqual([status, code]);
      expect([s.store.get(id)?.backend, s.store.get(id)?.mode, s.lines(id).length, s.audit()]).toEqual(["claude-acp", mode, 1, []]);
    }
  });

  test("takes back every open number first: what was signed for the other AI and got stuck on its way is not there for the first one", async () => {
    for (const by of ["phone", "computer"] as const) {
      const { manager, store, door, phone, vendors, stoodIn, back, signs } = await setup();
      const second = await pair(door, "Second");
      door.devices.allow("skip", [phone, second].map(({ deviceId }) => deviceId as string));
      const id = await stoodIn();
      const dropped = door.devices.numbersDropped();
      expect((await phone.deliver(await signs(id, "asking"))).json).toMatchObject({ backend: "codex-acp", permissions: "skip" });
      const stuck = [
        { from: phone, request: await signs(id, "asking") },
        { from: phone, request: await signs(id, "prompt", { id: crypto.randomUUID(), text: "Mend the rest." }) },
        { from: second, request: await signs(id, "asking", {}, second) },
      ];
      const ends = gate();
      vendors["codex-acp"] = { closing: ends.wait };
      const answer = by === "phone" ? back(id) : manager.goBack(id);
      await ends.reached;
      // Codex has the chat until its program has ended, so this one is for Codex as well.
      stuck.push({ from: phone, request: await signs(id, "asking") });
      ends.go();
      await answer;
      for (const { from, request } of stuck) {
        expect([by, ...refusal(await from.deliver(request))]).toEqual([by, 401, "nonce_refused"]);
      }
      expect([store.get(id)?.backend, manager.permissionsOf(id).permissions, manager.inTurn(id)]).toEqual(["claude-acp", "ask", false]);
      // Another monadd on this database finds it there, and its numbers are void too.
      expect(door.devices.numbersDropped()).toBe(dropped + 1);
      // Where nobody stands in nothing goes back, and no number of anybody's is touched.
      const anew = await signs(id, "asking");
      expect((await back(id)).status).toBe(200);
      expect((await phone.deliver(anew)).json).toMatchObject({ backend: "claude-acp", permissions: "skip" });
    }
  });

  test("at another monadd counts too where a signed request is just being taken in here: what was signed for the other AI does not hold for the first one", async () => {
    for (const [moment, moves] of [["before the chat is read", true], ["before it is written", true], ["before the chat is read", false]] as const) {
      const { manager, store, door, phone, dbPath, stoodIn, signs } = await setup();
      door.devices.allow("skip", [phone.deviceId as string]);
      const id = await stoodIn();
      const [otherStore, otherDevices] = [new SessionStore({ dbPath }), new DeviceStore({ dbPath })];
      cleanups.push(() => void [otherStore, otherDevices].forEach((each) => each.close()));
      /** What the other one writes as it gives the chat back, or as somebody there has the chat ask again. */
      const writes = () => {
        otherDevices.dropNumbers();
        if (moves) {
          const handover = { why: "back", from: { backend: "codex-acp", name: "Codex" }, to: { backend: "claude-acp", name: "Claude" } };
          otherStore.append(id, "error", { message: "Claude goes on here.", notice: true, handover }, () => otherStore.next.goBack(id, CODEX));
        }
      };
      const request = await signs(id, "asking");
      const first = <How extends unknown[], Result>(act: (...how: How) => Result) => (...how: How): Result => {
        writes();
        return act.apply(door.devices, how);
      };
      // Its number is spent by then. The phone is noted as seen next, and whether it may choose this is the last thing that is asked.
      if (moment === "before the chat is read") {
        spyOn(door.devices, "touch").mockImplementationOnce(first(DeviceStore.prototype.touch));
      } else {
        spyOn(door.devices, "may").mockImplementationOnce(first(DeviceStore.prototype.may));
      }
      const answer = await phone.deliver(request);
      const backend = moves ? "claude-acp" : "codex-acp";
      expect([moment, refusal(answer), store.get(id)?.backend, manager.permissionsOf(id).permissions]).toEqual([moment, [409, "permissions_changed"], backend, "ask"]);
      // What somebody signs from now on counts.
      expect((await phone.deliver(await signs(id, "asking"))).json).toMatchObject({ backend, permissions: "skip" });
    }
  });

  test("that joins one which runs already did not do it: the audit names nobody twice, and a phone that is gone by then hears nothing", async () => {
    for (const [first, isRevoked] of [["computer", false], ["computer", true], ["phone", false], ["phone", true]] as const) {
      const { manager, store, door, phone, vendors, stoodIn, back, lines, audit } = await setup();
      const second = await pair(door, "Second");
      const id = await stoodIn();
      const ends = gate();
      vendors["codex-acp"] = { closing: ends.wait };
      const wanted = spyOn(manager, "goBack");
      const running = first === "phone" ? back(id) : manager.goBack(id);
      await ends.reached;
      const joined = back(id, second);
      await waitFor(() => wanted.mock.calls.length === 2, "the second request");
      if (isRevoked) {
        door.devices.revoke(second.deviceId as string, "computer"); // As another monadd does it: nothing tells this one.
      }
      ends.go();
      await running;
      const { status, json } = await joined;
      expect([status, json?.error?.code ?? json?.backend]).toEqual(isRevoked ? [401, "device_revoked"] : [200, "claude-acp"]);
      expect([store.get(id)?.backend, lines(id).length]).toEqual(["claude-acp", 2]);
      expect(audit()).toEqual(first === "phone" ? [{ kind: "session_went_back", deviceId: phone.deviceId, detail: { sessionId: id } }] : []);
    }
  });

  test("is refused where somebody closes the chat meanwhile", async () => {
    const s = await setup();
    const id = await s.stoodIn();
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const answer = s.back(id);
    await ends.reached;
    const closed = s.manager.close(id);
    expect(refusal(await s.back(id))).toEqual([409, "session_closed"]);
    ends.go();
    await closed;
    expect([refusal(await answer), s.store.get(id)?.backend, s.audit()]).toEqual([[409, "session_closed"], "codex-acp", []]);
  });

  test("takes no body but an empty one", async () => {
    const { phone, stoodIn, store } = await setup();
    const id = await stoodIn();
    expect(refusal(await phone.send("POST", `/app/v1/sessions/${id}/back`, { body: { to: "claude-acp" } }))).toEqual([400, "invalid_request"]);
    expect(store.get(id)?.backend).toBe("codex-acp");
  });
});
