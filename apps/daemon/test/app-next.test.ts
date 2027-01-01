import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { HarnessLook } from "@aaroncx/backends";
import { nativeSetup, type ServerLook } from "@aaroncx/backends/native";
import { type BackendHooks, LimitReachedError, Projects, type RunOptions, type SessionBackend, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  EventPageSchema,
  MachineResponseSchema,
  NEXT_CHANGES_PER_MINUTE,
  NextListSchema,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type SessionRecord,
  SessionSummarySchema,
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
 * The next AI at a limit, as a paired phone has it (next-v1): the list, which it can sort, shorten and switch off and nothing else, the way
 * back to the first AI, and what it reads of both in a session's log. The vendors and the looks at them are the test's, and everything
 * between them and the phone is monadd's. The rules of the list are next.test.ts's, those of the return the engine's next-at-limit.test.ts.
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
  /** Whether its account is at its limit. */
  isAtLimit?: boolean;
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
    lookAtClaude: async (): Promise<HarnessLook> => ({ state: "ready" }),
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
        says("I look.", "claude 1");
        hooks.onUpdate(toolCall("vendor", "call 1") as never);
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
  return {
    ...{ cwd, store, manager, projects, project, door, phone, vendors, waits, session, say, end, stoodIn },
    /** Whether the agent that has the session now is let change a file there without a question. Ends that question, if there is one. */
    changesUnasked: async (id: string): Promise<boolean> => {
      const path = join(cwd, "a.txt");
      const before = manager.questions().length;
      const answer = hooksOf.get(id)?.requestPermission({
        sessionId: "vendor",
        toolCall: { toolCallId: crypto.randomUUID(), kind: "edit", title: "Edit a.txt", status: "pending", locations: [{ path }], rawInput: { file_path: path, old_string: "a", new_string: "b" } },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
      });
      const question = manager.questions()[before];
      if (question) {
        manager.answerQuestion(question.key, "no", { kind: "computer" });
      }
      expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: question ? "no" : "yes" } });
      return question === undefined;
    },
    entries: () => store.next.list().map(({ ai }) => ai),
    put: (...entries: string[]) => phone.send("PUT", "/app/v1/next", { body: { entries } }),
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
    const there = (value: unknown) => JSON.parse(both.reduce((so, [theirs, ours]) => so.replaceAll(ours, theirs), JSON.stringify(value)));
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
  });

  test("the machine says that it has all of it", async () => {
    const { phone } = await setup();
    expect(MachineResponseSchema.parse((await phone.machine()).json).capabilities).toContain(examples.capability);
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

  test("is not changed by a body that is no list of ids", async () => {
    const { phone, entries, audit } = await setup();
    const before = entries();
    for (const body of [{}, { entries: "codex-acp" }, { entries: [""] }, { entries: [{ id: "codex-acp" }] }, { entries: [], ask: "OpenAI gets it." }, { entries: Array(51).fill("codex-acp") }]) {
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
      const { manager, store, door, phone, vendors, stoodIn, back } = await setup();
      const second = await pair(door, "Second");
      door.devices.allow("skip", [phone, second].map(({ deviceId }) => deviceId as string));
      const id = await stoodIn();
      const signs = async (what: string, body: object = {}, from = phone) =>
        from.prepare("POST", `/app/v1/sessions/${id}/${what}?permissions=skip`, { body, nonce: await from.challenge() });
      expect((await phone.deliver(await signs("asking"))).json).toMatchObject({ backend: "codex-acp", permissions: "skip" });
      const stuck = [
        { from: phone, request: await signs("asking") },
        { from: phone, request: await signs("prompt", { id: crypto.randomUUID(), text: "Mend the rest." }) },
        { from: second, request: await signs("asking", {}, second) },
      ];
      const ends = gate();
      vendors["codex-acp"] = { closing: ends.wait };
      const answer = by === "phone" ? back(id) : manager.goBack(id);
      await ends.reached;
      // Codex has the chat until its program has ended, so this one is for Codex as well.
      stuck.push({ from: phone, request: await signs("asking") });
      ends.go();
      await answer;
      for (const { from, request } of stuck) {
        expect([by, ...refusal(await from.deliver(request))]).toEqual([by, 401, "nonce_refused"]);
      }
      expect([store.get(id)?.backend, manager.permissionsOf(id).permissions, manager.inTurn(id)]).toEqual(["claude-acp", "ask", false]);
      // Another monadd on this database finds it there, and its numbers are void too.
      expect(door.devices.numbersDropped()).toBe(1);
      // Where nobody stands in nothing goes back, and no number of anybody's is touched.
      const anew = await signs("asking");
      expect((await back(id)).status).toBe(200);
      expect((await phone.deliver(anew)).json).toMatchObject({ backend: "claude-acp", permissions: "skip" });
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
