import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { type BackendHooks, type SessionBackend, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  AppPermissionsSchema,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  type QuestionCard,
  QuestionListSchema,
  sha256Hex,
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
 * takes back every number that a signature could still use. The rule itself: permissions.test.ts of the engine.
 */

setDefaultTimeout(60_000);

const LOGIN = "phone-owner@example.com";
const HOST = "machine.example.ts.net:7443";
const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "yes" } };

class Backend implements SessionBackend {
  prompts: string[] = [];
  turns: Array<() => void> = [];
  asked = 0;
  constructor(readonly hooks: BackendHooks) {}
  prompt({ prompt }: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    this.prompts.push(prompt[0]?.type === "text" ? prompt[0].text : "");
    return new Promise((resolve) => this.turns.push(() => resolve({ stopReason: "end_turn" })));
  }
  async cancel(): Promise<void> {}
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

/** A monadd in this process with both listeners, a registered folder with a session in it, and a phone. */
async function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, cwd] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeAppConfig({ machineId: crypto.randomUUID(), address: `https://${HOST}` }, join(home, "app.json"));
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
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    store.close();
  });
  const app = createAppControlRoute(door);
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
    store,
    manager,
    door,
    master,
    project,
    id,
    backend: backends.get(id) as Backend,
    phone,
    /** What a signed request of the phone will do: the computer has allowed it. */
    raise: () => {
      door.devices.allowSkip([by.deviceId]);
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
  const { master, id, phone, raise, door, reasons, audit } = await setup();
  const list = async () => AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);
  expect(await list()).toEqual({ phones: [], sessions: [] });
  raise();
  const later = await pair(door, "Later");
  expect(await list()).toEqual({
    phones: [{ id: phone.deviceId as string, name: "Pocket", keyKind: "secure-enclave", pairedAt: expect.any(String) }],
    sessions: [{ id, title: null, permissions: "skip", by: "Pocket", until: expect.any(String) }],
  });

  const path = `/v1/sessions/${id}/permissions`;
  expect(await master("POST", path, { permissions: "skip" })).toEqual({
    status: 403,
    json: { code: "phone_only", error: "Only a phone can choose that nothing asks in a session, with its approval key. Here a session can only be made to ask again." },
  });
  expect(await master("POST", path, { permissions: "auto" })).toEqual({
    status: 403,
    json: { code: "not_available", error: "The mode in which the agent decides by itself is not available yet." },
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
    ["POST", "/v1/app/permissions", { allow: "skip", phones: [later.deviceId] }],
    ["PATCH", `/v1/app/devices/${later.deviceId}`, { skip: true }],
  ] as const) {
    expect([target, (await master(method, target, body)).status]).toEqual([target, 404]);
  }
  expect(door.devices.maySkip(later.deviceId as string)).toBe(false);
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
    expect(refusal(await phone.send("POST", "/app/v1/sessions", { body: start, nonce: number }))).toEqual([401, "nonce_refused"]);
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
    "Who says yes in this session has changed. Look at it again, then send the message once more.",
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
