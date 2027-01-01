import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { asksAgain, type BackendHooks, CannotDecideError, PermissionsRefusedError, type SessionBackend, SessionManager, SessionStore, STOPS_ASKING, writeAppConfig } from "@aaroncx/engine";
import {
  APP_CAPABILITIES,
  AppPermissionsSchema,
  type EventRecord,
  MachineResponseSchema,
  type OpenPairingResponse,
  type Permissions,
  type PermissionsOffer,
  PermissionsReasonSchema,
  type PermissionsRefusal,
  PermissionsRefusalSchema,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  type QuestionCard,
  QuestionListSchema,
  QueueSchema,
  QueueWithSignaturesSchema,
  SessionOptionsSchema,
  type SessionSummary,
  SessionSummarySchema,
  sha256Hex,
  ULTRACODE,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { createAppControlRoute } from "../src/app/master.ts";
import { createControlHandler } from "../src/control.ts";
import { createProjectControlRoute } from "../src/project-control.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * Sessions in which nothing asks (decision record 0018), as the door and the computer's own requests put them together:
 * the routes of `monad permissions`, what a phone hears that does not know of them, the audit, and that asking again
 * takes back every number that a signature could still use. Then a phone that does know: its signed start, change and
 * message, the way back, and what it reads. The rule itself: permissions.test.ts of the engine.
 */

setDefaultTimeout(60_000);

const LOGIN = "phone-owner@example.com";
const HOST = "machine.example.ts.net:7443";
const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "yes" } };

class Backend implements SessionBackend {
  prompts: string[] = [];
  turns: Array<() => void> = [];
  asked = 0;
  /** `decides`: it was started for an answer in which the vendor decides by itself, which a cancel ends. */
  constructor(
    readonly hooks: BackendHooks,
    readonly decides = false,
  ) {}
  prompt({ prompt }: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    this.prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
    return new Promise((resolve) => {
      this.turns.push(() => resolve({ stopReason: "end_turn" }));
      this.stop = () => resolve({ stopReason: "cancelled" });
    });
  }
  private stop = () => {};
  async cancel(): Promise<void> {
    if (this.decides) {
      this.stop();
    }
  }
  async close(): Promise<void> {}
  ask(command: string): Promise<RequestPermissionResponse> {
    this.asked += 1;
    return this.hooks.requestPermission({
      sessionId: "vendor",
      toolCall: { toolCallId: `call-${this.asked}`, name: "Bash", kind: "execute", title: command, status: "pending", rawInput: { command } } as RequestPermissionRequest["toolCall"],
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
  }
}

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** What the daemon says of its Claude Code: whether that can decide by itself, or why not. */
type CanDecide = true | PermissionsRefusal | undefined;

/** A monadd in this process with both listeners, a registered folder with a session in it, and a phone. */
async function setup(harness: { canDecide?: CanDecide; otherAddress?: string; notWith?: string } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, cwd] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeAppConfig({ machineId: crypto.randomUUID(), address: `https://${HOST}` }, join(home, "app.json"));
  const env = { ...process.env, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const backends = new Map<string, Backend>();
  /** What a vendor waits for before it has started. */
  const gate: { wait?: Promise<void> } = {};
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: async (record, hooks) => {
      await gate.wait;
      if (record.permissions === "auto" && record.model !== undefined && record.model === harness.notWith) {
        throw new CannotDecideError("model", "it took acceptEdits");
      }
      const backend = new Backend(hooks, record.permissions === "auto");
      hooks.setAgentSessionId(`vendor-${record.id}`);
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
    log: () => {},
    canDecide: () => harness.canDecide,
    otherAddress: () => harness.otherAddress,
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    store.close();
  });
  const noList = { keep: () => false, read: async () => ({ entries: [], offers: [], database: "" }) };
  const app = createAppControlRoute(door, noList);
  const projectRoute = createProjectControlRoute(door.projects, () => door.recheckPermissions());
  const rest = createControlHandler({ manager, askAgain: (id) => door.askAgain(id), version: "test", startedAt: new Date(), requestShutdown: () => {} });
  const server = createServer((req, res) => {
    if (!app(req, res) && !projectRoute(req, res)) {
      rest(req, res);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const master = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() };
  };
  const project = door.projects.add(cwd);
  const { id } = await manager.create({ cwd });
  const phone = await pair(door, "Pocket");
  const by = { deviceId: phone.deviceId as string, name: "Pocket" };
  return {
    root,
    store,
    manager,
    door,
    master,
    project,
    id,
    gate,
    backends,
    backend: backends.get(id) as Backend,
    phone,
    /** What a signed request of the phone will do: the computer has allowed it. */
    raise: () => {
      door.devices.allow("skip", [by.deviceId]);
      expect(manager.setPermissions(id, "skip", by)).toBe("changed");
    },
    /** Its message, signed for that. */
    send: async (text: string) => {
      manager.submit(id, { promptId: crypto.randomUUID(), text, deviceId: by.deviceId, signed: true, permissions: "skip" });
      await waitFor(() => backends.get(id)?.prompts.includes(text) === true, "the message");
    },
    audit: (...kinds: string[]) =>
      door.devices
        .auditLog(1000)
        .filter(({ kind }) => kinds.includes(kind))
        .map(({ kind, deviceId, detail }) => ({ kind, deviceId, detail })),
    reasons: () => store.replayKinds(id, ["permissions_changed"]).map(({ payload }) => (payload as { reason: string }).reason),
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

const refusal = (response: PhoneResponse) => [response.status, response.json?.error?.code];
const questions = async (phone: TestPhone): Promise<Question[]> => QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions;
const soon = (answer: Promise<unknown>) => Promise.race([answer, Bun.sleep(40).then(() => "still open")]);

test("the computer sees which phones may and where nothing asks, and can only have a session ask again", async () => {
  const { root, master, id, phone, raise, door, reasons, audit } = await setup();
  const database = join(root, "home", "monad.db");
  const list = async () => AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);
  // This one says nothing of its Claude Code, so nothing can choose that it decides.
  const rest = { autoPhones: [], autoRefused: "not_available" as const, database };
  expect(await list()).toEqual({ phones: [], sessions: [], ...rest });
  raise();
  const later = await pair(door, "Later");
  expect(await list()).toEqual({
    phones: [{ id: phone.deviceId as string, name: "Pocket", keyKind: "secure-enclave", pairedAt: expect.any(String) }],
    sessions: [{ id, title: null, permissions: "skip", by: "Pocket", until: expect.any(String) }],
    ...rest,
  });

  const path = `/v1/sessions/${id}/permissions`;
  expect(await master("POST", path, { permissions: "skip" })).toEqual({
    status: 403,
    json: { code: "phone_only", error: "Only a phone can choose that nothing asks in a session, with its approval key. Here a session can only be made to ask again." },
  });
  expect(await master("POST", path, { permissions: "auto" })).toEqual({
    status: 403,
    json: {
      code: "phone_only",
      error: "Only a phone can choose that Claude decides by itself in a session, with its approval key. Here a session can only be made to ask again.",
    },
  });
  expect((await master("POST", path, { permissions: "all" })).status).toBe(400);
  expect((await master("POST", `/v1/sessions/${crypto.randomUUID()}/permissions`, { permissions: "ask" })).status).toBe(404);
  expect(reasons()).toEqual(["person"]);

  expect(await master("POST", path, { permissions: "ask" })).toEqual({ status: 200, json: { changed: true } });
  expect(await master("POST", path, { permissions: "ask" })).toEqual({ status: 200, json: { changed: false } });
  expect((await list()).sessions).toEqual([]);
  expect(reasons()).toEqual(["person", "person"]);
  expect(audit("permissions_changed")).toEqual([
    { kind: "permissions_changed", deviceId: phone.deviceId, detail: { sessionId: id, from: "ask", to: "skip", by: "Pocket", reason: "person" } },
    { kind: "permissions_changed", deviceId: undefined, detail: { sessionId: id, from: "skip", to: "ask", by: "human", reason: "person" } },
  ]);
  // No request gives a phone the right: that takes a hand on monad's own database.
  for (const [method, target, body] of [
    ["POST", "/v1/app/permissions/skip", undefined],
    ["PUT", "/v1/app/permissions/skip", undefined],
    ["POST", "/v1/app/permissions/auto", undefined],
    ["POST", "/v1/app/permissions", { allow: "skip", phones: [later.deviceId] }],
    ["PATCH", `/v1/app/devices/${later.deviceId}`, { skip: true }],
  ] as const) {
    expect([target, (await master(method, target, body)).status]).toEqual([target, 404]);
  }
  expect(door.devices.may("skip", later.deviceId as string)).toBe(false);
});

test("forbidding it takes it from every phone and from the sessions that run, in the middle of an answer", async () => {
  const { master, id, phone, raise, send, backend, reasons, audit } = await setup();
  raise();
  await send("one");
  expect(await backend.ask("touch x")).toEqual(YES);
  const { status, json } = await master("DELETE", "/v1/app/permissions/skip");
  expect([status, json]).toEqual([200, { phones: [expect.objectContaining({ id: phone.deviceId, name: "Pocket" })], sessions: 1 }]);
  expect(reasons()).toEqual(["person", "computer"]);
  expect(await soon(backend.ask("touch y"))).toBe("still open");
  expect(audit("skip_forbidden", "skip_allowed").map(({ kind, deviceId }) => [kind, deviceId])).toEqual([
    ["skip_allowed", phone.deviceId],
    ["skip_forbidden", phone.deviceId],
  ]);
  expect((await master("DELETE", "/v1/app/permissions/skip")).json).toEqual({ phones: [], sessions: 0 });
  backend.turns[0]?.();
  void id;
});

test("a phone that is revoked, or that removes itself, and a folder that leaves the list, end it at once", async () => {
  for (const end of [
    async (s: Awaited<ReturnType<typeof setup>>) => (await s.master("DELETE", `/v1/app/devices/${s.phone.deviceId}`)).status,
    async (s: Awaited<ReturnType<typeof setup>>) => (await s.phone.removeSelf()).status,
    async (s: Awaited<ReturnType<typeof setup>>) => (await s.master("DELETE", `/v1/projects/${s.project.id}`)).status,
  ]) {
    const s = await setup();
    s.raise();
    expect(await end(s)).toBe(200);
    expect(s.reasons()).toEqual(["person", "computer"]);
  }
});

test("asking again takes back every number that a phone could still sign with, also where the session asks already", async () => {
  const { door, id, phone, backend, raise } = await setup();
  const asked = backend.ask("rm x");
  for (const raised of [true, false]) {
    if (raised) {
      raise();
    }
    const [question] = await questions(phone);
    const number = await phone.challenge();
    expect(door.askAgain(id)).toBe(raised);
    // A signed request that got stuck on its way, as one that chooses skip will be, finds its number gone.
    const start = { projectId: null, backend: "claude-acp", mode: "interactive", prompt: { id: crypto.randomUUID(), text: "late" } };
    const late = await phone.send("POST", "/app/v1/sessions", { body: start, nonce: number });
    expect([...refusal(late), late.json.error.message]).toEqual([
      401,
      "nonce_refused",
      "That took too long, was sent before, or was taken back because somebody had a session ask again or a chat went to another AI. Look at it again, then sign once more.",
    ]);
    const card = question as Question;
    const { choices } = JSON.parse(card.card) as QuestionCard;
    const yes = { cardSha256: sha256Hex(card.card), choiceId: choices[0]?.id };
    const answer = () => phone.send("POST", `/app/v1/sessions/${id}/permissions/${card.key}`, { body: yes, nonce: card.nonce });
    expect(refusal(await answer())).toEqual([401, "nonce_refused"]);
  }
  expect(await soon(asked)).toBe("still open");
  // The question waits as before, with a new number.
  const [again] = await questions(phone);
  const card = again as Question;
  const choiceId = (JSON.parse(card.card) as QuestionCard).choices[0]?.id;
  const answered = await phone.send("POST", `/app/v1/sessions/${id}/permissions/${card.key}`, { body: { cardSha256: sha256Hex(card.card), choiceId }, nonce: card.nonce });
  expect(answered.json).toEqual({ accepted: true, by: "this" });
  expect(await asked).toEqual(YES);
});

test("asking again takes back the numbers of another monadd on the same database as well", async () => {
  const { door, id, phone, root, store, manager } = await setup();
  door.devices.allow("skip", [phone.deviceId as string]);
  const beside = new AppDoor({
    manager,
    store,
    env: { MONAD_HOME: join(root, "home") },
    dbPath: join(root, "home", "monad.db"),
    configPath: join(root, "home", "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    log: () => {},
  });
  cleanups.push(() => beside.close());
  const stuck = await phone.prepare("POST", `/app/v1/sessions/${id}/asking?permissions=skip`, { body: {}, nonce: await phone.challenge() });
  expect(beside.askAgain(id)).toBe(false); // It asks already.
  expect(refusal(await phone.deliver(stuck))).toEqual([401, "nonce_refused"]);
  expect((await calls(phone).raise(id)).json).toMatchObject({ permissions: "skip" });
});

test("a person who has a session ask again is asked, also where that cannot be written down yet", async () => {
  const { id, phone, raise, send, backend, door, store, manager, root } = await setup();
  raise();
  await send("one");
  expect(await backend.ask("touch x")).toEqual(YES);
  const stuck = await phone.prepare("POST", `/app/v1/sessions/${id}/asking?permissions=skip`, { body: {}, nonce: await phone.challenge() });
  for (const { db } of [store, door.devices] as unknown as Array<{ db: Database }>) {
    db.exec("PRAGMA busy_timeout = 20");
  }
  (door.devices as unknown as { touched: Map<string, number> }).touched.clear(); // It was seen last more than a minute ago.
  const other = new Database(join(root, "home", "monad.db"));
  other.exec("BEGIN IMMEDIATE");
  const failed = await calls(phone).askAgain(id);
  other.exec("ROLLBACK");
  other.close();
  expect(refusal(failed)).toEqual([500, "internal"]);
  expect(await soon(backend.ask("touch y"))).toBe("still open");
  expect(manager.get(id)?.permissions).toBeUndefined();
  backend.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect(refusal(await phone.deliver(stuck))).toEqual([401, "nonce_refused"]);
});

test("the messages of a phone that does not know of it wait or are refused, signed or not", async () => {
  const { manager, id, phone, backend, raise, send } = await setup();
  raise();
  const path = `/app/v1/sessions/${id}/prompt`;
  const body = () => ({ id: crypto.randomUUID(), text: "from an app of before" });
  expect(refusal(await phone.send("POST", path, { body: body() }))).toEqual([401, "signature_required"]);
  const signed = await phone.send("POST", path, { body: body(), nonce: await phone.challenge() });
  expect([...refusal(signed), signed.json.error.message]).toEqual([
    409,
    "permissions_changed",
    "Who says yes in this session has changed. Look at it again, then send the message once more. If the same comes back, have the session ask again. On the computer: monad permissions ask <session>",
  ]);
  expect(manager.queue(id).prompts).toEqual([]);

  // A question from between two answers, denied with words while an answer runs in which nothing asks.
  const asked = backend.ask("rm -rf build");
  await send("one");
  expect(await backend.ask("touch x")).toEqual(YES);
  const [question] = await questions(phone);
  const card = question as Question;
  const no = (JSON.parse(card.card) as QuestionCard).choices.find(({ kind }) => kind === "reject_once")?.id;
  const denied = await phone.send("POST", `/app/v1/sessions/${id}/permissions/${card.key}`, {
    body: { cardSha256: sha256Hex(card.card), choiceId: no, note: "use the trash" },
    nonce: card.nonce,
  });
  expect(denied.json).toEqual({ accepted: true, by: "this" });
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  backend.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ text: "use the trash" }] });
  expect(backend.prompts).toEqual(["one"]);
});

// ---------------------------------------------------------------- a phone that knows of it (modes-v1)

let ids = 0;
/** What a phone asks for in such a session, with a number and a signature of its own where one is due. */
function calls(phone: TestPhone) {
  const post = async (target: string, body: unknown, signed = true) =>
    await phone.send("POST", target, { body, ...(signed ? { nonce: await phone.challenge() } : {}) });
  const query = (permissions?: string) => (permissions === undefined ? "" : `?permissions=${permissions}`);
  return {
    start: (projectId: string | null, permissions?: string, more: object = {}, promptId = `s${++ids}`) =>
      post(`/app/v1/sessions${query(permissions)}`, {
        ...{ projectId, backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: promptId, text: `start ${promptId}` } },
        ...more,
      }),
    raise: (id: string, permissions = "skip") => post(`/app/v1/sessions/${id}/asking${query(permissions)}`, {}),
    askAgain: (id: string) => post(`/app/v1/sessions/${id}/ask-again`, {}, false),
    say: (id: string, permissions?: string, signed = true, text = `say ${++ids}`) =>
      post(`/app/v1/sessions/${id}/prompt${query(permissions)}`, { id: `m${++ids}`, text }, signed),
    summary: async (id: string): Promise<SessionSummary> => SessionSummarySchema.parse((await phone.send("GET", `/app/v1/sessions/${id}`)).json),
    queue: async (id: string) =>
      QueueWithSignaturesSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/queue?signatures=true`)).json).prompts.map(
        ({ id: _id, deviceId: _device, queuedAt: _at, ...rest }) => rest,
      ),
  };
}

/** setup(), with a phone that the computer allows it and what it can ask for. */
async function setupAllowed(harness?: { canDecide?: CanDecide }) {
  const s = await setup(harness);
  s.door.devices.allow("skip", [s.phone.deviceId as string]);
  return { ...s, ...calls(s.phone) };
}

const kindsOf = (events: EventRecord[]) => events.map(({ kind }) => kind);
const HOUR = 60 * 60 * 1000;

/** The refusal of a reason, as every route says it. */
const because = (reason: string, wanted: "skip" | "auto" = "skip") => {
  const { message } = new PermissionsRefusedError(PermissionsRefusalSchema.parse(reason), wanted);
  return { status: 403, json: { error: { code: "permissions_refused", message, reason } } };
};
const whole = ({ status, json }: PhoneResponse) => ({ status, json });

test("a start that is signed for it begins a session in which nothing asks, from its first message on", async () => {
  const { start, project, store, backends, phone, summary, audit, manager } = await setupAllowed();
  const answer = await start(project.id, "skip", {}, "first");
  expect([answer.status, answer.json]).toEqual([200, expect.anything()]);
  const session = SessionSummarySchema.parse(answer.json);
  const { id } = session;
  // An app that does not know `permissions` reads `mode`, where "interactive" would say that the session asks.
  expect(session).toMatchObject({
    mode: "skip",
    permissions: "skip",
    permissionsBy: { deviceId: phone.deviceId, name: "Pocket" },
    signsMessages: true,
    writable: true,
    state: "running",
  });
  expect(session).not.toHaveProperty("permissionsUntil");
  expect(kindsOf(store.replay(id)).slice(0, 3)).toEqual(["session_created", "permissions_changed", "prompt"]);

  const backend = backends.get(id) as Backend;
  await waitFor(() => backend.turns.length === 1, "the first message");
  expect(await backend.ask("touch x")).toEqual(YES);
  expect(store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by: string }).by)).toEqual(["policy:skip"]);
  backend.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  const { permissionsUntil = "" } = await summary(id);
  expect(Date.parse(permissionsUntil) - Date.now()).toBeGreaterThan(HOUR - 60_000);
  expect(Date.parse(permissionsUntil) - Date.now()).toBeLessThanOrEqual(HOUR);

  expect(audit("session_started")).toEqual([{ kind: "session_started", deviceId: phone.deviceId, detail: expect.objectContaining({ sessionId: id, permissions: "skip" }) }]);
  expect(audit("permissions_changed")).toEqual([
    { kind: "permissions_changed", deviceId: phone.deviceId, detail: { sessionId: id, from: "ask", to: "skip", by: "Pocket", reason: "person" } },
  ]);
  // Without the word in the address, or with "ask", a session asks as ever.
  for (const permissions of [undefined, "ask"]) {
    const asking = SessionSummarySchema.parse((await start(project.id, permissions)).json);
    expect(asking).toMatchObject({ mode: "interactive", permissions: "ask", signsMessages: false });
    expect(Object.keys(asking).filter((name) => name.startsWith("permissions"))).toEqual(["permissions"]);
    const other = backends.get(asking.id) as Backend;
    await waitFor(() => other.turns.length === 1, "the first message");
    expect(await soon(other.ask("touch x"))).toBe("still open");
  }
});

test("a start that has to ask is refused with its reason, before anything is made", async () => {
  const s = await setup();
  const { door, project, phone, root, manager, audit } = s;
  const { start } = calls(phone);
  const before = manager.list().length;
  const refused: Array<[string, PhoneResponse]> = [];
  refused.push(["allow_on_computer", await start(project.id, "skip", {}, "once")]);
  door.devices.allow("skip", [phone.deviceId as string]);
  refused.push(["not_available", await start(project.id, "auto")]);
  refused.push(["chat", await start(null, "skip")]);
  refused.push(["own_copy", await start(project.id, "skip", { ownCopy: true })]);
  refused.push(["fix", await start(project.id, "skip", { ownCopy: true, mode: "fix" })]);
  if (process.platform !== "win32") {
    for (const folder of [join(root, "work", "notes"), join(root, "work", "code", ".git")]) {
      mkdirSync(folder, { recursive: true });
    }
    const { id: areaId } = await door.projects.addArea(join(root, "work"), "Work");
    for (const name of ["notes", "code"]) {
      refused.push(["picked_folder", await start(null, "skip", { projectId: undefined, folder: { areaId, path: [name] } })]);
    }
  }
  for (const [reason, answer] of refused) {
    expect({ reason, ...whole(answer) }).toEqual({ reason, ...because(reason) });
  }
  expect(manager.list()).toHaveLength(before);
  expect(audit("permissions_refused").map(({ deviceId, detail }) => ({ deviceId, detail }))).toEqual(
    refused.map(([why]) => ({ deviceId: phone.deviceId, detail: { permissions: why === "not_available" ? "auto" : "skip", why } })),
  );
  // Nothing was kept of the refusal: once the computer allows it, the same start goes.
  expect((await start(project.id, "skip", {}, "once")).json).toMatchObject({ permissions: "skip" });
});

test("what only shows once the session is there ends it again, and its repeat hears the same", async () => {
  const { start, project, manager, audit, phone, store } = await setupAllowed();
  // The folder is registered, and a pull request of somebody was once looked at in it.
  const pr = { repo: "a/b", number: 1, url: "https://example.com/1", headSha: "1".repeat(40), baseRef: "main", baseSha: "2".repeat(40), title: "x" };
  manager.createRecord({ cwd: project.path, mode: "review", pr });
  const before = new Set(manager.list().map(({ id }) => id));
  for (let count = 0; count < 2; count += 1) {
    expect(whole(await start(project.id, "skip", {}, "same"))).toEqual(because("not_trusted"));
  }
  const made = manager.list().filter(({ id }) => !before.has(id));
  expect(made.map(({ status, trust, permissions }) => [status, trust, permissions])).toEqual([["closed", "untrusted", undefined]]);
  expect(store.replayKinds(made[0]?.id as string, ["prompt", "permissions_changed"])).toEqual([]);
  expect(audit("permissions_refused")).toEqual([
    { kind: "permissions_refused", deviceId: phone.deviceId, detail: { sessionId: made[0]?.id as string, permissions: "skip", why: "not_trusted" } },
  ]);
  expect((await start(project.id, undefined, {}, "asks")).json).toMatchObject({ permissions: "ask" });
});

test("the same start with another mode is a used id, and a repeat never undoes what came since", async () => {
  const { start, project, manager, store, askAgain, audit } = await setupAllowed();
  const first = await start(project.id, "skip", {}, "one");
  const second = await start(project.id, undefined, {}, "two");
  const before = manager.list().length;
  for (const [id, permissions] of [["one", undefined], ["one", "ask"], ["one", "auto"], ["two", "skip"], ["two", "auto"]] as const) {
    expect([id, permissions, ...refusal(await start(project.id, permissions, {}, id))]).toEqual([id, permissions, 409, "prompt_id_reused"]);
  }
  expect((await start(project.id, "skip", {}, "one")).json).toMatchObject({ id: first.json.id, permissions: "skip" });
  expect((await start(project.id, "ask", {}, "two")).json).toMatchObject({ id: second.json.id, permissions: "ask" });
  expect((await askAgain(first.json.id)).json).toMatchObject({ permissions: "ask" });
  expect((await start(project.id, "skip", {}, "one")).json).toMatchObject({ id: first.json.id, permissions: "ask" });
  expect(manager.list()).toHaveLength(before);
  expect(store.replayKinds(first.json.id, ["prompt"])).toHaveLength(1);
  expect(audit("session_started")).toHaveLength(2);
});

test("a start whose first message never went in: its repeat sends that, and chooses nothing", async () => {
  const { project, manager, store, phone, raise, summary } = await setupAllowed();
  /** A monadd that was killed once it had written down the start, and before the message. */
  const cut = async (promptId: string, permissions?: "skip") => {
    const body = { projectId: project.id, backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: promptId, text: promptId } };
    const { id } = await manager.create({ cwd: project.path });
    const hash = sha256Hex(JSON.stringify(body));
    store.writing.recordStart({ deviceId: phone.deviceId as string, promptId, bodySha256: permissions ? sha256Hex(`${permissions}\n${hash}`) : hash, sessionId: id });
    const again = async () => phone.send("POST", `/app/v1/sessions${permissions ? `?permissions=${permissions}` : ""}`, { body, nonce: await phone.challenge() });
    return { id, again };
  };
  const prompts = (id: string) => store.replayKinds(id, ["prompt"]).length;
  const free = await cut("free", "skip");
  expect((await free.again()).json).toMatchObject({ id: free.id, permissions: "ask" });
  expect(prompts(free.id)).toBe(1);
  // This one was to ask, and the person has chosen otherwise since: it does not go in, and the phone hears it.
  const asking = await cut("asking");
  await raise(asking.id);
  expect(refusal(await asking.again())).toEqual([409, "permissions_changed"]);
  expect([prompts(asking.id), (await summary(asking.id)).permissions]).toEqual([0, "skip"]);
});

test("asking again while the agent still starts holds, and what was signed before does not undo it", async () => {
  const { start, project, gate, manager, backends, askAgain, store } = await setupAllowed();
  const open = Promise.withResolvers<void>();
  gate.wait = open.promise;
  const known = new Set(manager.list().map(({ id }) => id));
  const starting = start(project.id, "skip");
  await waitFor(() => manager.list().some(({ id, permissions }) => !known.has(id) && permissions === "skip"), "the session in the list");
  const id = manager.list().find((record) => !known.has(record.id))?.id as string;
  expect((await askAgain(id)).json).toMatchObject({ id, permissions: "ask", mode: "interactive" });
  open.resolve();
  expect((await starting).json).toMatchObject({ id, permissions: "ask" });
  const backend = backends.get(id) as Backend;
  await waitFor(() => backend.turns.length === 1, "the first message");
  expect(await soon(backend.ask("rm x"))).toBe("still open");
  expect(store.replayKinds(id, ["permissions_changed"]).map(({ payload }) => (payload as { to: string }).to)).toEqual(["skip", "ask"]);
});

test("a stop while the agent still starts holds too: the first message waits for a person, whoever says yes there", async () => {
  for (const permissions of ["skip", undefined] as const) {
    const { start, project, gate, manager, backends, phone, queue, say, store } = await setupAllowed();
    const open = Promise.withResolvers<void>();
    gate.wait = open.promise;
    const known = new Set(manager.list().map(({ id }) => id));
    const starting = start(project.id, permissions, {}, "first");
    const made = () => manager.list().find((record) => !known.has(record.id) && (record.permissions ?? "ask") === (permissions ?? "ask"))?.id;
    await waitFor(() => made() !== undefined, "the session in the list");
    const id = made() as string;
    expect((await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} })).status).toBe(200);
    open.resolve();
    expect((await starting).json).toMatchObject({ id, permissions: permissions ?? "ask", state: "idle" });
    const backend = backends.get(id) as Backend;
    expect(await soon(waitFor(() => backend.prompts.length > 0, "nothing").catch(() => {}))).toBe("still open");
    expect((await queue(id)).map(({ text }) => text)).toEqual(["start first"]);
    expect(manager.queue(id)).toMatchObject({ held: true, heldFor: "message" });
    expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([
      {
        message: "This session was stopped before its first message was sent. So that waits: send a message, and both are sent. Or take it back.",
        heldFor: "message",
        promptId: "first",
        notice: true,
      },
    ]);
    // Its repeat finds it there, and sends nothing either.
    expect((await start(project.id, permissions, {}, "first")).json).toMatchObject({ id, state: "idle" });
    expect(backend.prompts).toEqual([]);
    expect((await say(id, permissions, true, "go on")).json).toMatchObject({ state: "queued" });
    for (const [at, text] of ["start first", "go on"].entries()) {
      await waitFor(() => backend.prompts.length === at + 1, text);
      expect(backend.prompts.at(-1)).toBe(text);
      backend.turns[at]?.();
    }
  }
});

test("a session stops asking only by a signature for this very change, and what is refused is on record", async () => {
  const s = await setupAllowed();
  const { phone, door, id, manager, summary, raise, audit, start, project } = s;
  const other = (await start(project.id)).json.id as string;
  const target = `/app/v1/sessions/${id}/asking?permissions=skip`;
  const later = await pair(door, "Later");
  const theirKey = async () => {
    const nonce = await phone.challenge();
    const signature = later.signature({ method: "POST", target, body: "{}", machineId: phone.link?.machineId ?? "", subjectId: phone.deviceId as string, nonce });
    return await phone.send("POST", target, { body: {}, approval: { nonce, signature } });
  };
  const wrong: Array<[string, () => Promise<PhoneResponse>, string]> = [
    ["no signature", () => phone.send("POST", target, { body: {} }), "signature_invalid"],
    ["one for another mode", async () => phone.send("POST", target, { body: {}, nonce: await phone.challenge(), signOverrides: { target: target.replace("skip", "auto") } }), "signature_invalid"],
    ["one without a mode", async () => phone.send("POST", target, { body: {}, nonce: await phone.challenge(), signOverrides: { target: target.split("?")[0] as string } }), "signature_invalid"],
    ["one for another session", async () => phone.send("POST", target, { body: {}, nonce: await phone.challenge(), signOverrides: { target: target.replace(id, other) } }), "signature_invalid"],
    ["one in the name of another phone", async () => phone.send("POST", target, { body: {}, nonce: await phone.challenge(), signOverrides: { subjectId: later.deviceId as string } }), "signature_invalid"],
    ["one by another phone's key", theirKey, "signature_invalid"],
    ["another phone's number", async () => phone.send("POST", target, { body: {}, nonce: await later.challenge() }), "nonce_refused"],
    ["one for a start that asks", async () => {
      const body = { projectId: project.id, backend: "claude-acp", mode: "interactive", prompt: { id: "x", text: "x" } };
      return phone.send("POST", "/app/v1/sessions?permissions=skip", { body, nonce: await phone.challenge(), signOverrides: { target: "/app/v1/sessions" } });
    }, "signature_invalid"],
  ];
  const sessions = manager.list().length;
  for (const [what, send, code] of wrong) {
    expect([what, ...refusal(await send())]).toEqual([what, 401, code]);
  }
  expect(manager.list()).toHaveLength(sessions);
  expect(await summary(id)).toMatchObject({ permissions: "ask" });
  expect(audit("permissions_refused").map(({ deviceId, detail }) => ({ deviceId, detail }))).toEqual(
    wrong.map(([what, , why]) => ({
      deviceId: phone.deviceId,
      detail: { ...(what.includes("start") ? {} : { sessionId: id }), permissions: "skip", why },
    })),
  );
  // One that would fill the audit is still refused every time.
  for (let count = 0; count < 12; count += 1) {
    expect(refusal(await phone.send("POST", target, { body: {} }))).toEqual([401, "signature_invalid"]);
  }
  expect(audit("permissions_refused")).toHaveLength(10);

  expect((await raise(id)).json).toMatchObject({ id, permissions: "skip", mode: "skip", permissionsBy: { deviceId: phone.deviceId, name: "Pocket" } });
});

test("a phone that the computer did not allow it raises nothing and writes nothing there, until it is allowed", async () => {
  const { door, id, raise, manager, audit, master } = await setupAllowed();
  const later = await pair(door, "Later");
  const theirs = calls(later);
  expect(whole(await theirs.raise(id))).toEqual(because("allow_on_computer"));
  expect((await raise(id)).status).toBe(200);
  // Also where it is so already, and for a message of its own.
  expect(whole(await theirs.raise(id))).toEqual(because("allow_on_computer"));
  expect(whole(await theirs.say(id, "skip"))).toEqual(because("allow_on_computer"));
  expect(manager.queue(id).prompts).toEqual([]);
  expect(audit("permissions_refused")).toEqual(
    Array.from({ length: 3 }, () => ({ kind: "permissions_refused", deviceId: later.deviceId, detail: { sessionId: id, permissions: "skip", why: "allow_on_computer" } })),
  );
  door.devices.allow("skip", [later.deviceId as string]);
  expect((await theirs.say(id, "skip")).json).toMatchObject({ state: "started" });
  // The computer forbids it: from then on nobody has it, whoever had it.
  await master("DELETE", "/v1/app/permissions/skip");
  expect(await theirs.summary(id)).toMatchObject({ permissions: "ask" });
  expect(whole(await calls(later).start(null, "skip"))).toEqual(because("chat"));
});

test("a session changes only between two answers, and not once it is closed", async () => {
  const { id, raise, say, backend, manager, summary, project, master } = await setupAllowed();
  await say(id);
  expect(refusal(await raise(id))).toEqual([409, "turn_running"]);
  backend.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect(whole(await raise(id, "auto"))).toEqual(because("not_available"));
  expect((await raise(id)).status).toBe(200);
  // It is so already: that changes nothing and says so.
  const seq = (await summary(id)).lastSeq;
  expect((await raise(id)).json).toMatchObject({ permissions: "skip", lastSeq: seq });
  await master("DELETE", `/v1/projects/${project.id}`);
  expect(whole(await raise(id))).toEqual(because("not_registered"));
  await manager.close(id, null);
  expect(refusal(await raise(id))).toEqual([409, "session_closed"]);
  expect(refusal(await raise(crypto.randomUUID()))).toEqual([404, "not_found"]);
});

test("a message goes only with a signature for what the session is", async () => {
  const { id, raise, say, backend, manager, queue, askAgain, audit, phone } = await setupAllowed();
  // Two of while it asked, the second of which waits behind a stopped answer. Nobody signs those.
  await say(id, undefined, false, "before");
  await say(id, undefined, false, "sent while it asked");
  await manager.cancel(id);
  backend.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  await raise(id);

  expect(refusal(await say(id, undefined, false))).toEqual([401, "signature_required"]);
  expect(refusal(await say(id, "skip", false))).toEqual([401, "signature_required"]);
  expect(refusal(await say(id))).toEqual([409, "permissions_changed"]);
  expect(refusal(await say(id, "ask"))).toEqual([409, "permissions_changed"]);
  expect(refusal(await say(id, "auto"))).toEqual([409, "permissions_changed"]);
  expect(audit("permissions_refused").map(({ detail }) => detail)).toEqual([
    { sessionId: id, permissions: "ask", why: "signature_required" },
    { sessionId: id, permissions: "skip", why: "signature_required" },
    { sessionId: id, permissions: "ask", why: "permissions_changed" },
    { sessionId: id, permissions: "ask", why: "permissions_changed" },
    { sessionId: id, permissions: "auto", why: "permissions_changed" },
  ]);

  // The one from before does not start in it, and says what it was signed for.
  expect((await say(id, "skip", true, "signed for this")).json).toMatchObject({ state: "queued" });
  expect(await queue(id)).toEqual([
    { text: "sent while it asked", signatureRecorded: false, permissions: "ask" },
    { text: "signed for this", signatureRecorded: true, permissions: "skip" },
  ]);
  expect(backend.prompts).toEqual(["before"]);
  // Where it asks again both go, and a person is asked in both.
  await askAgain(id);
  await say(id, undefined, false, "go on");
  for (const [at, text] of ["sent while it asked", "signed for this", "go on"].entries()) {
    await waitFor(() => backend.prompts.length === at + 2, text);
    expect(backend.prompts.at(-1)).toBe(text);
    expect(await soon(backend.ask("rm x"))).toBe("still open");
    backend.turns[at + 1]?.();
  }
  await waitFor(() => !manager.inTurn(id), "the end of the answers");
  // One that names a freer mode is signed also where the session asks: the word in the address is never taken unread.
  expect(refusal(await say(id, "skip", false))).toEqual([401, "signature_required"]);
  const claims = await phone.send("POST", `/app/v1/sessions/${id}/prompt?permissions=skip`, {
    body: { id: "claims", text: "x" },
    nonce: await phone.challenge(),
    signOverrides: { target: `/app/v1/sessions/${id}/prompt` },
  });
  expect(refusal(claims)).toEqual([401, "signature_invalid"]);
});

test("a denial with words lets nothing go there that somebody stopped, from the phone that may as from one that may not", async () => {
  for (const [who, during] of [["another", true], ["another", false], ["the same", true], ["the same", false]] as const) {
    const { door, id, raise, say, backend, phone, manager, store } = await setupAllowed();
    const one = who === "another" ? await pair(door, "Later") : phone;
    const asked = backend.ask("rm -rf build"); // By itself, between two answers: so a person is asked.
    await raise(id);
    await say(id, "skip", true, "first");
    await say(id, "skip", true, "delete the old builds");
    await manager.cancel(id);
    // That settles what is open. What the vendor asks from now on, a person is asked as well.
    expect(await asked).toEqual({ outcome: { outcome: "cancelled" } });
    const late = backend.ask("rm -rf build");
    const end = async () => {
      backend.turns[0]?.();
      await waitFor(() => !manager.inTurn(id), "the end of the answer");
    };
    if (!during) {
      await end();
    }
    const [question] = await questions(one);
    const card = question as Question;
    const no = (JSON.parse(card.card) as QuestionCard).choices.find(({ kind }) => kind === "reject_once")?.id;
    const answer = await one.send("POST", `/app/v1/sessions/${id}/permissions/${card.key}`, {
      body: { cardSha256: sha256Hex(card.card), choiceId: no, note: "use the trash" },
      nonce: card.nonce,
    });
    expect(answer.json).toEqual({ accepted: true, by: "this" });
    expect(await late).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    if (during) {
      await end();
    }
    await Bun.sleep(20);
    expect([who, during, backend.prompts, manager.queue(id).held]).toEqual([who, during, ["first"], true]);
    expect(manager.queue(id).prompts.map(({ text }) => text)).toEqual(["delete the old builds", "use the trash"]);
    // Only the words of the denial say that they are that, in both reads of the queue, and the news name no message's kind.
    for (const [query, shape] of [["", QueueSchema], ["?signatures=true", QueueWithSignaturesSchema]] as const) {
      const read = shape.parse((await phone.send("GET", `/app/v1/sessions/${id}/queue${query}`)).json);
      expect(read.prompts.map((message) => ("withDenial" in message ? message.withDenial : "no word"))).toEqual(["no word", true]);
    }
    expect(store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by: string }).by)).not.toContain("policy:skip");
  }
});

test("every paired phone can have a session ask again, unsigned, in the middle of an answer, as often as it wants", async () => {
  const { door, id, raise, say, backend, phone, reasons, store, manager } = await setupAllowed();
  const later = await pair(door, "Later");
  await raise(id);
  await say(id, "skip");
  expect(await backend.ask("touch x")).toEqual(YES);
  // Both of these are signed and stuck on their way.
  const stuck = async (target: string, body: object) => phone.prepare("POST", target, { body, nonce: await phone.challenge() });
  const change = await stuck(`/app/v1/sessions/${id}/asking?permissions=skip`, {});
  const message = await stuck(`/app/v1/sessions/${id}/prompt?permissions=skip`, { id: "stuck", text: "stuck" });

  const answer = await calls(later).askAgain(id);
  expect([answer.status, SessionSummarySchema.parse(answer.json)]).toEqual([200, expect.objectContaining({ id, permissions: "ask", mode: "interactive", state: "running" })]);
  expect(await soon(backend.ask("touch y"))).toBe("still open");
  expect(store.replayKinds(id, ["permissions_changed"]).at(-1)?.payload).toMatchObject({ to: "ask", by: "Later", deviceId: later.deviceId, reason: "person" });
  for (const request of [change, message]) {
    expect(refusal(await phone.deliver(request))).toEqual([401, "nonce_refused"]);
  }
  expect(await calls(phone).summary(id)).toMatchObject({ permissions: "ask" });
  // Where it asks already nothing changes, and nobody is told to wait.
  for (let count = 0; count < 30; count += 1) {
    expect((await calls(later).askAgain(id)).status).toBe(200);
  }
  expect(reasons()).toEqual(["person", "person"]);
  await manager.cancel(id);
  await manager.close(id, null);
  expect((await calls(later).askAgain(id)).json).toMatchObject({ state: "closed", permissions: "ask" });
  expect(refusal(await calls(later).askAgain(crypto.randomUUID()))).toEqual([404, "not_found"]);
});

test("archiving a session in which nothing asks has it ask again, and bringing it back changes nothing of that", async () => {
  const { door, id, raise, say, backend, phone, reasons, store, summary, audit } = await setupAllowed();
  const later = await pair(door, "Later");
  const patch = async (body: object, by = phone) => whole(await by.send("PATCH", `/app/v1/sessions/${id}`, { body }));
  const stuck = async () => phone.prepare("POST", `/app/v1/sessions/${id}/asking?permissions=skip`, { body: {}, nonce: await phone.challenge() });

  // One that asks is archived as ever: nothing is said of it, and no number of a phone is taken back.
  const signed = await stuck();
  expect(await patch({ archived: true })).toMatchObject({ status: 200, json: { archived: true, permissions: "ask" } });
  expect(reasons()).toEqual([]);
  expect((await phone.deliver(signed)).json).toMatchObject({ archived: true, permissions: "skip" });
  expect(await patch({ archived: false })).toMatchObject({ status: 200, json: { archived: false, permissions: "skip" } });
  expect(await patch({ pinned: true, title: "Tests" })).toMatchObject({ status: 200, json: { pinned: true, permissions: "skip" } });
  expect(await patch({ archived: true, title: "\u200b" })).toMatchObject({ status: 400, json: { error: { code: "invalid_request" } } });
  expect(await summary(id)).toMatchObject({ archived: false, title: "Tests", permissions: "skip" });
  expect(reasons()).toEqual(["person"]);

  // In the middle of an answer, and from a phone that may not choose it.
  await say(id, "skip");
  expect(await backend.ask("touch x")).toEqual(YES);
  const late = await stuck();
  expect(await patch({ archived: true }, later)).toMatchObject({ status: 200, json: { id, archived: true, permissions: "ask", mode: "interactive", state: "running" } });
  expect(store.replayKinds(id, ["permissions_changed"]).at(-1)?.payload).toEqual({
    from: "skip",
    to: "ask",
    by: "Later",
    deviceId: later.deviceId,
    reason: "person",
    message: asksAgain("skip", "person"),
  });
  expect(audit("permissions_changed").at(-1)).toMatchObject({ deviceId: later.deviceId, detail: { sessionId: id, to: "ask", by: "Later" } });
  expect(await soon(backend.ask("touch y"))).toBe("still open");
  expect(refusal(await phone.deliver(late))).toEqual([401, "nonce_refused"]);
  backend.turns[0]?.();

  expect(await patch({ archived: false })).toMatchObject({ status: 200, json: { archived: false, permissions: "ask" } });
  expect(reasons()).toEqual(["person", "person"]);
  await raise(id);
  expect(await summary(id)).toMatchObject({ archived: false, permissions: "skip" });
});

test("a session that cannot be written down as asking is not archived, and asks all the same", async () => {
  const { id, phone, raise, send, backend, door, store, manager, root } = await setup();
  raise();
  await send("one");
  expect(await backend.ask("touch x")).toEqual(YES);
  expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ permissions: "skip" }); // So this minute has it as seen.
  for (const { db } of [store, door.devices] as unknown as Array<{ db: Database }>) {
    db.exec("PRAGMA busy_timeout = 20");
  }
  const other = new Database(join(root, "home", "monad.db"));
  other.exec("BEGIN IMMEDIATE");
  const failed = await phone.send("PATCH", `/app/v1/sessions/${id}`, { body: { archived: true, title: "Gone" } });
  other.exec("ROLLBACK");
  other.close();
  expect(refusal(failed)).toEqual([500, "internal"]);
  expect(await soon(backend.ask("touch y"))).toBe("still open");
  expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ archived: false, permissions: "ask" });
  expect(manager.get(id)?.title).not.toBe("Gone");
});

test("the address takes one of the three words once, and nothing else", async () => {
  const { id, phone, project, manager } = await setupAllowed();
  const before = manager.list().length;
  const start = { projectId: project.id, backend: "claude-acp", mode: "interactive", prompt: { id: "q", text: "x" } };
  for (const [path, body] of [["/app/v1/sessions", start], [`/app/v1/sessions/${id}/prompt`, { id: "q", text: "x" }], [`/app/v1/sessions/${id}/asking`, {}]] as const) {
    const wrong = ["?permissions=", "?permissions=all", "?permissions=SKIP", "?permissions=ask&permissions=skip", "?permissions=skip&permissions=skip", "?permissions=skip&x=1", "?mode=skip"];
    for (const query of path.endsWith("/asking") ? [...wrong, "", "?permissions=ask"] : wrong) {
      expect([path, query, ...refusal(await phone.send("POST", `${path}${query}`, { body, nonce: await phone.challenge() }))]).toEqual([path, query, 400, "invalid_request"]);
    }
  }
  for (const path of [`/app/v1/sessions/${id}/asking?permissions=skip`, `/app/v1/sessions/${id}/ask-again`]) {
    expect(refusal(await phone.send("POST", path, { body: { permissions: "skip" }, nonce: await phone.challenge() }))).toEqual([400, "invalid_request"]);
  }
  expect(refusal(await phone.send("POST", `/app/v1/sessions/${id}/ask-again?permissions=ask`, { body: {} }))).toEqual([400, "invalid_request"]);
  expect(manager.list()).toHaveLength(before);
});

test("a phone reads who says yes in every list, on its stream, and what it can choose", async () => {
  const { door, id, phone, raise, start, manager, project } = await setupAllowed();
  const { deviceId } = phone;
  const stream = await phone.openStream();
  await raise(id);
  const heard = () => stream.events.filter(({ name }) => name === "session").map(({ data }) => JSON.parse(data) as SessionSummary);
  await waitFor(() => heard().some((session) => session.permissions === "skip"), "the news of it");
  const listed = (await phone.send("GET", "/app/v1/sessions")).json.sessions as SessionSummary[];
  for (const session of [heard().at(-1), listed.find((each) => each.id === id)]) {
    expect(session).toMatchObject({ id, mode: "skip", permissions: "skip", permissionsBy: { deviceId, name: "Pocket" }, permissionsUntil: expect.any(String) });
  }

  const offers = async (one: TestPhone, target: string): Promise<PermissionsOffer[][]> => {
    const { json } = await one.send("GET", target);
    return target.endsWith("/machine") ? MachineResponseSchema.parse(json).backends?.map(({ permissions = [] }) => permissions) ?? [] : [SessionOptionsSchema.parse(json).permissions ?? []];
  };
  const says = (skip?: string): PermissionsOffer[] =>
    (["ask", "auto", "skip"] as Permissions[]).map((mode) => {
      const reason = PermissionsRefusalSchema.optional().parse(mode === "auto" ? "not_available" : mode === "skip" ? skip : undefined);
      return { id: mode, offered: reason === undefined, ...(reason === undefined ? {} : { reason, message: new PermissionsRefusedError(reason, "skip").message }) };
    });
  const later = await pair(door, "Later");
  const chat = (await start(null)).json.id as string;
  expect((await phone.machine()).json.capabilities).toEqual([...APP_CAPABILITIES]);
  expect(APP_CAPABILITIES).toContain("modes-v1");
  for (const [one, target, skip] of [
    [phone, "/app/v1/machine", undefined],
    [later, "/app/v1/machine", "allow_on_computer"],
    [phone, `/app/v1/sessions/${id}/options`, undefined],
    [later, `/app/v1/sessions/${id}/options`, "allow_on_computer"],
    [phone, `/app/v1/sessions/${chat}/options`, "chat"],
    [later, `/app/v1/sessions/${chat}/options`, "chat"],
  ] as const) {
    const lists = await offers(one, target);
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect([target, list]).toEqual([target, says(skip)]);
    }
  }
  door.projects.remove(project.id);
  expect(await offers(phone, `/app/v1/sessions/${id}/options`)).toEqual([says("not_registered")]);
  await manager.close(id, null);
  expect((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json).not.toHaveProperty("permissions");
  stream.close();
});

test("where the hour passed while the computer slept, nothing says any more that nothing asks", async () => {
  const now = Date.now;
  const looks: Array<[string, (s: Awaited<ReturnType<typeof setupAllowed>>) => Promise<unknown>, unknown]> = [
    ["the list", async ({ phone, id }) => (await phone.send("GET", "/app/v1/sessions")).json.sessions.find((each: SessionSummary) => each.id === id).permissions, "ask"],
    ["the summary", async ({ summary, id }) => (await summary(id)).permissions, "ask"],
    ["the options", async ({ phone, id }) => (await phone.send("GET", `/app/v1/sessions/${id}/options`)).status, 200],
    ["a message of before", async ({ say, id }) => (await say(id, undefined, false)).json.state, "started"],
    ["the computer's list", async ({ master, id }) => (await master("GET", "/v1/sessions")).json.sessions.find((each: { id: string }) => each.id === id).permissions, undefined],
    ["monad permissions", async ({ master }) => (await master("GET", "/v1/app/permissions")).json.sessions, []],
  ];
  let slept = 0;
  Date.now = () => now() + slept;
  try {
    for (const [what, look, answer] of looks) {
      slept = 0;
      const s = await setupAllowed();
      await s.raise(s.id);
      slept = HOUR + 1;
      expect([what, await look(s), s.reasons()]).toEqual([what, answer, ["person", "hour"]]);
    }
  } finally {
    Date.now = now;
  }
});

// ---------------------------------------------------------------- Claude decides by itself (auto-v1)

/** What monad says of a session that asked the vendor nothing: the tool's end, with whom the log names. */
const ended = (toolCallId: string) => ({ sessionId: "vendor", update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } }) as const;

test("a start with ultracode is refused where Claude is to decide by itself, before anything is made, and goes where nothing asks", async () => {
  const { door, project, phone, manager } = await setup({ canDecide: true });
  const { start } = calls(phone);
  door.devices.allow("auto", [phone.deviceId as string]);
  door.devices.allow("skip", [phone.deviceId as string]);
  const before = manager.list().length;
  const refused = await start(project.id, "auto", { effort: ULTRACODE });
  const message = "Ultracode is not there in fix mode, in a picked folder, or where Claude decides by itself.";
  expect([refused.status, refused.json, manager.list().length]).toEqual([400, { error: { code: "effort_unavailable", message } }, before]);
  expect((await start(project.id, "skip", { effort: ULTRACODE })).json).toMatchObject({ effort: ULTRACODE, permissions: "skip" });
});

test("Claude decides by itself where the computer allowed the phone that, in words and with a right of its own", async () => {
  const s = await setup({ canDecide: true });
  const { door, project, phone, manager, backends, store, master, audit } = s;
  const { start, raise, say, summary, askAgain, queue } = calls(phone);
  const target = (id: string) => `/app/v1/sessions/${id}/asking?permissions=auto`;
  door.devices.allow("skip", [phone.deviceId as string]);
  expect(whole(await start(project.id, "auto", {}, "first"))).toEqual(because("allow_on_computer", "auto"));
  expect(whole(await raise(s.id, "auto"))).toEqual(because("allow_on_computer", "auto"));
  door.devices.forbid("skip");
  door.devices.allow("auto", [phone.deviceId as string]);
  expect(whole(await raise(s.id, "skip"))).toEqual(because("allow_on_computer", "skip"));

  const session = SessionSummarySchema.parse((await start(project.id, "auto", {}, "first")).json);
  const { id } = session;
  expect(session).toMatchObject({ mode: "auto", permissions: "auto", permissionsBy: { deviceId: phone.deviceId, name: "Pocket" }, signsMessages: true, state: "running" });
  const backend = () => backends.get(id) as Backend;
  await waitFor(() => backend().turns.length === 1, "the first message");
  expect(backend().decides).toBe(true);
  backend().hooks.onUpdate(ended("by-itself"));
  const question = backend().ask("rm x");
  expect(await soon(question)).toBe("still open"); // What it asks goes to a person.
  backend().hooks.onUpdate(ended("call-1"));
  const { events } = (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json as { events: Array<{ kind: string; payload: any }> };
  expect(events.flatMap(({ kind, payload }) => (kind === "update" ? [[payload.update.toolCallId, payload.update._meta]] : []))).toEqual([
    ["by-itself", { "monad.sh/decidedBy": "claude" }],
    ["call-1", undefined],
  ]);

  // Only its own word goes there, and only one that is signed.
  expect(refusal(await say(id, "skip"))).toEqual([409, "permissions_changed"]);
  expect(refusal(await say(id))).toEqual([409, "permissions_changed"]);
  expect(refusal(await say(id, "auto", false))).toEqual([401, "signature_required"]);
  expect(refusal(await phone.send("POST", target(s.id), { body: {}, nonce: await phone.challenge(), signOverrides: { target: target(s.id).replace("auto", "skip") } }))).toEqual([401, "signature_invalid"]);
  expect((await say(id, "auto", true, "next")).json).toMatchObject({ state: "queued" });
  expect(await queue(id)).toEqual([{ text: "next", signatureRecorded: true, permissions: "auto" }]);

  // Every paired phone has it ask again, unsigned. That stops the answer, and what waited goes on and asks.
  const later = await pair(door, "Later");
  const first = backend();
  expect((await calls(later).askAgain(id)).json).toMatchObject({ id, permissions: "ask", mode: "interactive" });
  await waitFor(() => backend() !== first && backend().prompts.length === 1, "the next message");
  expect([backend().decides, backend().prompts, await question]).toEqual([false, ["next"], { outcome: { outcome: "cancelled" } }]);
  expect(store.replayKinds(id, ["permissions_changed"]).at(-1)?.payload).toEqual({
    from: "auto", to: "ask", by: "Later", deviceId: later.deviceId, reason: "person",
    message: "From now on this session asks. What Claude was doing was stopped. Commands that it has started can go on.",
  });
  expect(store.replayKinds(id, ["turn_ended"]).map(({ payload }) => payload)).toEqual([{ stopReason: "cancelled", turn: { backend: "claude-acp" } }]);
  backend().turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect((await askAgain(id)).json).toMatchObject({ permissions: "ask" });

  // The computer forbids it, in the middle of an answer, and leaves the other right alone.
  expect((await raise(id, "auto")).json).toMatchObject({ mode: "auto", permissions: "auto", permissionsUntil: expect.any(String) });
  await say(id, "auto", true, "again");
  await waitFor(() => backend().decides && backend().prompts.length === 1, "the message");
  door.devices.allow("skip", [later.deviceId as string]);
  const list = AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);
  expect([list.phones, list.autoPhones].map((phones) => phones?.map(({ name }) => name))).toEqual([["Later"], ["Pocket"]]);
  expect([list.autoRefused, list.sessions]).toEqual([undefined, [expect.objectContaining({ id, permissions: "auto", by: "Pocket" })]]);
  expect((await master("DELETE", "/v1/app/permissions/auto")).json).toEqual({ phones: [expect.objectContaining({ name: "Pocket" })], sessions: 1 });
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect(await summary(id)).toMatchObject({ permissions: "ask" });
  expect(store.replayKinds(id, ["turn_ended"]).at(-1)?.payload).toEqual({ stopReason: "cancelled", turn: { backend: "claude-acp" } });
  expect(door.devices.mayNow("skip").map(({ name }) => name)).toEqual(["Later"]);
  expect(audit("auto_allowed", "auto_forbidden").map(({ kind, deviceId }) => [kind, deviceId])).toEqual([["auto_allowed", phone.deviceId], ["auto_forbidden", phone.deviceId]]);
});

test("a phone hears of each word by itself what it can choose, and why Claude cannot decide where that is so", async () => {
  const harness: { canDecide?: CanDecide; otherAddress?: string } = { canDecide: true };
  const s = await setup(harness);
  const { door, phone, project, id, manager } = s;
  const { start, raise } = calls(phone);
  door.devices.allow("auto", [phone.deviceId as string]);
  const offered = async (target: string) => {
    const { json } = await phone.send("GET", target);
    const offers: PermissionsOffer[] = json.permissions ?? json.backends[0].permissions;
    return offers.map(({ id: word, reason, message }) => [word, reason, message]);
  };
  const says = (auto?: PermissionsRefusal) => [
    ["ask", undefined, undefined],
    ["auto", auto, auto && because(auto, "auto").json.error.message],
    ["skip", "allow_on_computer", because("allow_on_computer").json.error.message],
  ];
  for (const canDecide of [true, "changed_address", "version_too_old", "not_available", undefined] as const) {
    harness.canDecide = canDecide;
    const reason = canDecide === true ? undefined : (canDecide ?? "not_available");
    for (const target of ["/app/v1/machine", `/app/v1/sessions/${id}/options`]) {
      expect([canDecide, target, await offered(target)]).toEqual([canDecide, target, says(reason)]);
    }
    if (reason) {
      expect(whole(await start(project.id, "auto"))).toEqual(because(reason, "auto"));
      expect(whole(await raise(id, "auto"))).toEqual(because(reason, "auto"));
    }
  }
  // What it is that names another address is only for the person at the computer.
  harness.otherAddress = "/home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.";
  const heard = async () => {
    const { autoRefused, autoDetail } = AppPermissionsSchema.parse((await s.master("GET", "/v1/app/permissions")).json);
    return [autoRefused, autoDetail, JSON.stringify([(await phone.send("GET", "/app/v1/machine")).json, (await raise(id, "auto")).json]).includes("/home/me")];
  };
  harness.canDecide = "changed_address";
  expect(await heard()).toEqual(["changed_address", harness.otherAddress, false]);
  harness.canDecide = "version_too_old";
  expect(await heard()).toEqual(["version_too_old", undefined, false]);
  harness.canDecide = true;
  // One in the list that monad's own loop answers has no judge.
  const own = manager.createRecord({ cwd: project.path, backend: "native:pc/m", trust: "trusted" }).id;
  expect(await offered(`/app/v1/sessions/${own}/options`)).toEqual(says("harness_cannot"));
  expect(APP_CAPABILITIES).toContain("auto-v1");
});

test("a start whose right the computer took in that moment hears its own word, and so does its repeat", async () => {
  const { door, phone, project, manager } = await setup({ canDecide: true });
  door.devices.allow("auto", [phone.deviceId as string]);
  const { activate } = manager;
  manager.activate = (id) => {
    door.devices.forbid("auto");
    return activate.call(manager, id);
  };
  for (const time of ["first", "repeat"]) {
    expect([time, whole(await calls(phone).start(project.id, "auto", {}, "same"))]).toEqual([time, because("allow_on_computer", "auto")]);
  }
});

test("a model that turned out to have no automatic mode is refused before anything is made", async () => {
  const s = await setup({ canDecide: true, notWith: "small" });
  const { door, phone, project, manager, backends } = s;
  const { start, raise } = calls(phone);
  door.devices.allow("auto", [phone.deviceId as string]);
  const { id } = (await start(project.id, "auto", { model: "small" })).json;
  await waitFor(() => backends.get(id)?.prompts.length === 1, "the first message");
  expect([backends.get(id)?.decides, manager.permissionsOf(id).permissions]).toEqual([false, "ask"]);
  const before = manager.list().length;
  expect(whole(await start(project.id, "auto", { model: "small" }))).toEqual(because("model_cannot", "auto"));
  expect(manager.list()).toHaveLength(before);
  backends.get(id)?.turns[0]?.();
  await waitFor(() => !manager.inTurn(id), "the end of the answer");
  expect(whole(await raise(id, "auto"))).toEqual(because("model_cannot", "auto"));
  expect((await start(project.id, "auto", { model: "large" })).json).toMatchObject({ permissions: "auto" });
});

/** What a phone sends and gets in the examples that both sides share, in this order. */
interface Example {
  name: string;
  /** Another one than that of the rest. */
  phone?: "another";
  method: string;
  target: string;
  signed: boolean;
  body?: { prompt?: { id: string } };
  status: number;
  answer: unknown;
}

/** The ids of a file of examples stand for those of a monadd here, and every time for every other. */
async function play(file: string, word: "skip" | "auto", before: Record<string, (id: string) => Promise<unknown>>, s: Awaited<ReturnType<typeof setup>>) {
  const examples = JSON.parse(readFileSync(new URL(`../../../packages/protocol/src/${file}`, import.meta.url), "utf8"));
  const requests = examples.requests as Example[];
  const { door, phone, project } = s;
  const later = await pair(door, "Later");
  door.devices.allow(word, [phone.deviceId as string]);
  const [example] = requests as [Example & { answer: SessionSummary }];
  const ids: Array<[string, string]> = [
    [examples.deviceId, phone.deviceId as string],
    [examples.projectId, project.id],
  ];
  const here = (text: string) => ids.reduce((so, [theirs, ours]) => so.replaceAll(theirs, ours), text);
  const there = (value: unknown) => {
    const text = ids.reduce((so, [theirs, ours]) => so.replaceAll(ours, theirs), JSON.stringify(value));
    return JSON.parse(text.replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"a time"').replace(/"lastSeq":\d+/g, '"lastSeq":0'));
  };
  const made: Example[] = [];
  let made1 = "";
  for (const [at, { name, phone: whose, method, target, signed, body }] of requests.entries()) {
    await before[name]?.(made1);
    const from = whose === "another" ? later : phone;
    const nonce = signed ? await from.challenge() : undefined;
    const { status, json } = await from.send(method, here(target), { nonce, ...(body === undefined ? {} : { body: here(JSON.stringify(body)) }) });
    if (at === 0) {
      made1 = json.id;
      ids.push([example.answer.id, json.id]);
    }
    made.push({ name, ...(whose === undefined ? {} : { phone: whose }), method, target, signed, ...(body === undefined ? {} : { body }), status, answer: there(json) });
  }
  expect(made).toEqual(requests.map(({ signedText: _text, ...request }: Example & { signedText?: string }) => ({ ...request, answer: there(request.answer) })));
  const offers = async (one: TestPhone, target: string) => {
    const { json } = await one.send("GET", target);
    return json.permissions ?? json.backends[0].permissions;
  };
  return { examples, offers, later, there, id: made1 };
}

test("the shared examples are what this monadd answers", async () => {
  const s = await setup();
  const { phone, manager, backends } = s;
  const { examples, offers, later } = await play("modes-examples.json", "skip", {
    "a session stops asking, between two answers": async (id) => {
      const { turns } = backends.get(id) as Backend;
      turns[0]?.();
      await waitFor(() => turns.length === 2, "the message that waited");
      turns[1]?.();
      await waitFor(() => !manager.inTurn(id), "the end of the answers");
    },
  }, s);
  const chat = (await calls(phone).start(null)).json.id as string;
  expect<unknown>({
    allowed: await offers(phone, "/app/v1/machine"),
    notAllowed: await offers(later, "/app/v1/machine"),
    inAChat: await offers(phone, `/app/v1/sessions/${chat}/options`),
  }).toEqual(examples.offers);
  expect(examples.reasons).toEqual(
    PermissionsRefusalSchema.options.slice(0, 11).map((reason) => ({ reason, message: new PermissionsRefusedError(reason, "skip").message })),
  );
  expect(examples.events).toEqual([
    { from: "ask", to: "skip", by: "Pocket", deviceId: examples.deviceId, reason: "person", message: STOPS_ASKING.skip },
    { from: "skip", to: "ask", by: "Pocket", deviceId: examples.deviceId, reason: "person", message: asksAgain("skip", "person") },
    ...(["person", "hour", "restart", "computer", "mode", "closed"] as const).map((reason) => ({ from: "skip", to: "ask", by: reason === "person" || reason === "mode" ? "human" : "monad", reason, message: asksAgain("skip", reason) })),
  ]);
});

test("and those of a session in which Claude decides by itself", async () => {
  const harness: { canDecide?: CanDecide } = { canDecide: true };
  const s = await setup(harness);
  const { phone, manager, backends, store } = s;
  const { examples, offers, later, there, id } = await play("auto-examples.json", "auto", {
    "a person is asked again, in the middle of the answer: that is stopped": async (id) => {
      backends.get(id)?.hooks.onUpdate(ended("toolu_01"));
    },
    "the same between two answers": async (id) => {
      await waitFor(() => backends.get(id)?.decides === false && backends.get(id)?.turns.length === 1, "the message that waited");
      backends.get(id)?.turns[0]?.();
      await waitFor(() => !manager.inTurn(id), "the end of the answer");
    },
  }, s);
  const [allowed, notAllowed] = [await offers(phone, "/app/v1/machine"), await offers(later, "/app/v1/machine")];
  harness.canDecide = "changed_address";
  expect<unknown>({ allowed, notAllowed, changedAddress: await offers(phone, "/app/v1/machine") }).toEqual(examples.offers);
  expect(there(store.replayKinds(id, ["update"]).slice(0, 1).map(({ kind, payload }) => ({ kind, payload })))).toEqual(there(examples.log));
  expect(examples.reasons).toEqual(
    [...PermissionsRefusalSchema.options.slice(11), "allow_on_computer" as const].map((reason) => ({ reason, message: new PermissionsRefusedError(reason, "auto").message })),
  );
  const by = (reason: string) => (reason === "person" ? { by: "Pocket", deviceId: examples.deviceId } : { by: reason === "mode" ? "human" : "monad" });
  expect(examples.events).toEqual([
    { from: "ask", to: "auto", ...by("person"), reason: "person", message: STOPS_ASKING.auto },
    ...[true, false].flatMap((stopped) =>
      PermissionsReasonSchema.options.flatMap((reason) =>
        // An hour passes only while no answer runs, a new monadd finds none, and a close ends it first. An AI that is at its limit has
        // ended its answer itself before another one goes on.
        stopped && ["hour", "restart", "closed", "handover"].includes(reason) ? [] : [{ from: "auto", to: "ask", ...by(reason), reason, message: asksAgain("auto", reason, stopped) }],
      ),
    ),
  ]);
});
