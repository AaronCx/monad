import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { type BackendHooks, type DeviceRecord, DeviceStore, ensureAppKeys, type SessionBackend, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  ConfirmPairingResponseSchema,
  type DaemonInfo,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  proofPairingDoneDigits,
  QuestionListSchema,
  SessionSummarySchema,
  sha256Hex,
  toBase64Url,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { LAST_READ_MS } from "../src/app/http.ts";
import { FAILURE_LIMIT } from "../src/app/limiter.ts";
import { NonceBook } from "../src/app/nonces.ts";
import { PAIRING_KEPT_MS, PAIRING_LIFE_MS, PairingBook, WRONG_SECRETS_ALLOWED } from "../src/app/pairing.ts";
import { DRAINS_PER_SENDER } from "../src/app/proof.ts";
import { APP_ROUTES, type AppRoute } from "../src/app/routes.ts";
import { type PhoneResponse, type SendOptions, TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, clockAhead, control, waitFor } from "./helpers.ts";

/**
 * The proof on both sides (decision record 0014) at the real app listener: a phone that proves itself pairs, reads,
 * writes, hears a stream, answers a question and takes itself off the list; what is refused, in which order and whether
 * that is signed; and the endings. The test phone throws at every answer that is not signed and sealed as it must be,
 * unless a test says that it expects one.
 */

setDefaultTimeout(60_000);

const HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

class Backend implements SessionBackend {
  turns: Array<(stopReason: PromptResponse["stopReason"]) => void> = [];
  cancels = 0;
  constructor(readonly hooks: BackendHooks) {}
  prompt(_params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    return new Promise((resolve) => this.turns.push((stopReason) => resolve({ stopReason })));
  }
  async cancel(): Promise<void> {
    this.cancels += 1;
    this.turns.at(-1)?.("cancelled");
  }
  async close(): Promise<void> {}
  ask(command: string): Promise<RequestPermissionResponse> {
    return this.hooks.requestPermission({
      sessionId: "vendor",
      toolCall: { toolCallId: "call-1", name: "Bash", kind: "execute", title: command, status: "pending", rawInput: { command } },
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
  }
}

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function tempHome(address = `https://${HOST}`): string {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-proof-")));
  cleanups.push(() => removeDir(home));
  writeAppConfig({ machineId: crypto.randomUUID(), address }, join(home, "app.json"));
  return home;
}

function openDoor(home: string, options: Partial<AppDoorOptions> = {}) {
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
  const lines: string[] = [];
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
    log: (line) => lines.push(line),
    ...options,
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (!closed) {
      closed = true;
      await door.close();
      await manager.shutdown();
      store.close();
    }
  };
  cleanups.push(close);
  return { home, store, manager, door, backends, lines, close };
}

type Setup = ReturnType<typeof openDoor>;

/** A code on the computer's screen. */
async function openPairing(door: AppDoor): Promise<{ id: string; link: ProofPairingLink; port: number }> {
  const answer = await door.openPairing();
  expect(answer.status).toBe(201);
  const { id, link, appPort } = answer.body as OpenPairingResponse;
  return { id, link: parseProofPairingLink(link) as ProofPairingLink, port: appPort };
}

const phoneAt = (port: number, name = "Pocket"): TestPhone =>
  new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST });

async function pairedPhone(door: AppDoor, name?: string): Promise<TestPhone> {
  const { id, link, port } = await openPairing(door);
  const phone = phoneAt(port, name);
  expect((await phone.pair(link)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}

/**
 * A phone at a door with other options. It was paired at one without them, so that no time limit which a test makes
 * short can meet a request of the pairing on a slow machine.
 */
async function pairedAt(options: Partial<AppDoorOptions>) {
  const first = openDoor(tempHome());
  const paired = await pairedPhone(first.door);
  await first.close();
  const s = openDoor(first.home, options);
  await s.door.start();
  const phone = paired.at(`http://127.0.0.1:${s.door.port}`);
  expect((await phone.machine()).status).toBe(200); // It has learned the door by now, and a GET has no body to wait for.
  return { s, phone };
}

/** The four digits that this phone expects. */
function doneDigits(phone: TestPhone): string {
  const { secret, signKey, agreeKey } = phone.link as ProofPairingLink;
  return proofPairingDoneDigits({
    secret,
    approvalKey: phone.approvalKey.publicKey,
    requestKey: phone.requestKey.publicKey,
    signKey,
    agreeKey,
    reveal: phone.reveal,
    random: phone.random as string,
  });
}

const said = (response: PhoneResponse) => ({ status: response.status, code: response.json?.error?.code, signed: response.signed });
const refused = (status: number, code: string, signed = true) => ({ status, code, signed });

const newChat = (id: string, text: string) => ({ backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id, text } });

/** A start of almost 2 MiB, of which the phone has only begun to send the body. `rest` sends what is missing. */
async function startHeld(door: AppDoor, phone: TestPhone) {
  const request = phone.prepare("POST", "/app/v1/sessions", {
    body: newChat("p-held", "word ".repeat(380_000)),
    nonce: await phone.challenge(),
  });
  const rest = Promise.withResolvers<void>();
  const answer = phone.deliver(request, { hold: { at: request.headBytes + 1000, until: rest.promise } }).catch((error: Error) => error.message);
  await waitFor(() => door.connections.count(phone.deviceId) === 1, "the request");
  return { answer, rest: () => rest.resolve() };
}

const auditOf = (door: AppDoor): Array<Record<string, unknown>> => door.devices.auditLog(1000).map(({ kind, detail }) => ({ kind, ...detail }));
const sessionsOf = ({ store }: Setup) => store.listSessions({ archived: false, limit: 10 });

test("a phone pairs, reads, writes, hears its session, answers a question and takes itself off the list", async () => {
  const s = openDoor(tempHome());
  const { door, store, backends } = s;
  // Not in the home: monadd takes no project from in there.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-proof-project-")));
  cleanups.push(() => removeDir(root));
  const folder = join(root, "app");
  mkdirSync(join(folder, ".git"), { recursive: true });
  const project = door.projects.add(folder);

  // The pairing. Digits before the phone has shown its number cannot be checked, and are no wrong try.
  const { id, link, port } = await openPairing(door);
  const phone = phoneAt(port);
  expect(link.address).toBe(`https://${HOST}`);
  expect((await phone.pair(link)).json).toEqual({ status: "requested", random: phone.random });
  expect(door.pairings.confirm(id, phone.digits())).toMatchObject({ ok: false, httpStatus: 409, code: "phone_not_ready", status: { digitsLeft: 3 } });
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(door.pairings.confirm(id, phone.digits())).toMatchObject({ ok: true, status: { state: "confirmed" }, done: doneDigits(phone) });
  // Without the approval key's yes there is no device, however often the phone asks.
  const asked = [await phone.collect({ approve: false }), await phone.collect({ approve: false })].map(({ json }) => json);
  expect(asked.map(({ status }) => status)).toEqual(["confirmed", "confirmed"]);
  expect(asked[0].nonce).not.toBe(asked[1].nonce);
  expect(door.devices.activeCount()).toBe(0);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  expect(door.devices.active()).toMatchObject([
    { id: phone.deviceId, name: "Pocket", login: LOGIN, publicKey: phone.approvalKey.publicKey, requestKey: phone.requestKey.publicKey, pairingId: id },
  ]);

  // Reading.
  expect((await phone.machine()).json).toMatchObject({ id: link.machineId, version: "0.0.0-test" });
  expect((await phone.send("GET", "/app/v1/sessions")).json.sessions).toEqual([]);
  expect((await phone.send("GET", "/app/v1/projects")).json.projects).toMatchObject([{ id: project.id, name: "app" }]);

  // Writing: a start with the approval key's yes, and none without it.
  const body = { ...newChat("p-1", "Look at the zebra"), projectId: project.id };
  expect(said(await phone.send("POST", "/app/v1/sessions", { body }))).toEqual(refused(401, "signature_invalid"));
  const started = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  const session = SessionSummarySchema.parse(started.json);
  const backend = backends.get(session.id) as Backend;
  await waitFor(() => backends.get(session.id)?.turns.length === 1, "the turn");
  const target = `/app/v1/sessions/${session.id}`;

  // The words that it looks for are in a seal and not in a path.
  expect((await phone.send("POST", "/app/v1/search", { body: { q: "zebra" } })).json.hits.length).toBeGreaterThan(0);
  expect(said(await phone.send("GET", "/app/v1/search?q=zebra"))).toEqual(refused(404, "not_found"));

  // The session's stream, from its beginning on.
  const stream = await phone.openEvents(`${target}/events?after=0`);
  cleanups.push(() => stream.close());
  const heard = () => stream.events.filter(({ name }) => name === "event").map(({ data }) => JSON.parse(data) as { seq: number; kind: string });
  await waitFor(() => stream.events.some(({ name }) => name === "live"), "the log");

  // A question, answered with the number that came with it.
  const answered = (backends.get(session.id) as Backend).ask("rm -r build");
  await waitFor(() => heard().some(({ kind }) => kind === "permission_requested"), "the question");
  const [question] = QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions;
  if (!question) {
    throw new Error("no question");
  }
  const yes: SendOptions = { body: { cardSha256: sha256Hex(question.card), choiceId: "yes" }, nonce: question.nonce };
  expect((await phone.send("POST", `${target}/permissions/${question.key}`, yes)).status).toBe(200);
  expect(await answered).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });

  // The turn of that prompt, by its number: an older one stops nothing, and nor does the same one again.
  const [first] = store.replayKinds(session.id, ["prompt"]);
  expect((await phone.send("POST", `${target}/prompt`, { body: { id: "p-2", text: "And then the giraffe" } })).json).toEqual({ id: "p-2", state: "queued" });
  backend.turns[0]?.("end_turn");
  await waitFor(() => backend.turns.length === 2, "the second turn");
  const second = store.replayKinds(session.id, ["prompt"])[1]?.seq as number;
  const cancel = (promptSeq?: number) => phone.send("POST", `${target}/cancel`, { body: promptSeq === undefined ? {} : { promptSeq } });
  expect((await cancel(first?.seq)).json).toMatchObject({ id: session.id, state: "running" });
  expect(backend.cancels).toBe(0);
  expect((await cancel(second)).json).toMatchObject({ id: session.id, state: "idle" });
  expect((await cancel(second)).json).toMatchObject({ id: session.id, state: "idle" });
  expect(backend.cancels).toBe(1);
  expect(said(await phone.send("POST", `${target}/cancel`, { body: { promptSeq: 0 } }))).toEqual(refused(400, "invalid_request"));
  expect(auditOf(door).filter(({ kind }) => kind === "session_cancelled")).toEqual([{ kind: "session_cancelled", sessionId: session.id, promptSeq: second }]);
  await waitFor(() => heard().filter(({ kind }) => kind === "turn_ended").length === 2, "the ends of both turns");

  // Off the list: this request is answered, the stream ends, and the door closes behind them.
  expect((await phone.removeSelf()).json).toEqual({ removed: true });
  await stream.ended;
  await waitFor(() => door.port === undefined, "the door");
  expect(door.devices.activeCount()).toBe(0);
  const audit = auditOf(door).map(({ kind }) => kind);
  expect(audit.slice(0, 4)).toEqual(["pairing_opened", "pairing_requested", "pairing_confirmed", "device_paired"]);
  expect(audit.at(-1)).toBe("device_removed_self");
  const written = JSON.stringify(auditOf(door)) + s.lines.join("\n");
  for (const secret of [phone.digits(), doneDigits(phone), link.secret, phone.reveal, phone.random as string]) {
    // Four digits can be part of anything, so only as a value of their own.
    expect(written).not.toMatch(new RegExp(`(?<![\\w-])${secret}(?![\\w-])`));
  }
});

describe("the endings", () => {
  /** A connection of its own that sends these bytes: the status of its answer, once there is one, and whether it is over. */
  function connectWith(s: Setup, bytes: Buffer): { socket: Socket; status: string; over: boolean } {
    const socket = connect(s.door.port as number, "127.0.0.1");
    cleanups.push(() => {
      socket.destroy();
    });
    const got = { socket, status: "", over: false };
    for (const event of ["end", "close", "error"]) {
      socket.on(event, () => {
        got.over = true;
      });
    }
    socket.resume();
    socket.once("data", (first) => {
      got.status = String(first).slice(0, "HTTP/1.1 200".length);
    });
    socket.write(bytes);
    return got;
  }

  /** The same, once the answer has begun. */
  async function openWith(s: Setup, bytes: Buffer) {
    const got = connectWith(s, bytes);
    await waitFor(() => got.status !== "", "an answer");
    return got;
  }

  /** No minute longer behind the last phone that the computer removed: what holds the door then is its last answer alone. */
  const noMinute = { removedKeptMs: 0 };

  function revokeElsewhere(s: Setup, phone: TestPhone, by: "computer" | "self" = "computer"): void {
    const elsewhere = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    elsewhere.revoke(phone.deviceId as string, by);
    elsewhere.close();
  }

  /** A request that names another door, so it is refused before its body is read. */
  const fromOldDoor = (phone: TestPhone) =>
    phone.prepare("POST", "/app/v1/search", { body: { q: "zebra" }, fields: { door: toBase64Url(new Uint8Array(16)) } });

  test("a door that closes answers nobody: not a request whose body still comes, and no stream hears of a removal", async () => {
    const s = openDoor(tempHome());
    const lost = await pairedPhone(s.door, "Lost");
    const phone = await pairedPhone(s.door);
    const stream = await phone.openStream();
    const held = await startHeld(s.door, phone);
    // Refusals that wait for their body too, also that of a phone which was revoked and would hear it.
    const refusals = [phone, lost].map((one) => connectWith(s, fromOldDoor(one).bytes.subarray(0, -1)));
    await waitFor(() => s.door.connections.count(phone.deviceId) === 3 && s.door.connections.count(lost.deviceId) === 1, "the refused requests");
    s.door.revoke(lost.deviceId as string, "computer");
    // This one is nobody's yet, so no list of a device has its connection.
    const { link, port } = await openPairing(s.door);
    const other = phoneAt(port, "Other");
    const request = other.prepare("POST", "/app/v1/pair", { body: other.pairRequest(link) });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    const pairing = other.deliver(request, { hold: { at: request.headBytes, until: never.promise } }).catch((error: Error) => error.message);
    await phone.machine(); // The head of the request before it is there by now.
    await s.door.close();
    expect(await held.answer).toContain("no answer");
    expect(await pairing).toContain("no answer");
    await waitFor(() => refusals.every(({ over }) => over), "the end of the refused requests");
    expect(refusals.map(({ status }) => status)).toEqual(["", ""]);
    await stream.ended;
    expect(stream.events.map(({ name }) => name)).toEqual(["hello"]);
    held.rest();
    expect(sessionsOf(s)).toEqual([]);

    // The phone is still paired, and learns the next door from its answer.
    await s.close();
    const next = openDoor(s.home);
    await next.door.start();
    const again = phone.at(`http://127.0.0.1:${next.door.port}`);
    expect(said(await again.machine({ repeat: false }))).toEqual(refused(409, "door_changed"));
    expect((await again.machine()).status).toBe(200);
  });

  test("a phone that is revoked hears it on the request whose body still comes, and that never runs", async () => {
    const s = openDoor(tempHome());
    const other = await pairedPhone(s.door, "Other");
    const phone = await pairedPhone(s.door);
    const stream = await phone.openStream();
    const held = await startHeld(s.door, phone);
    // So it does on one that was refused for something else and waits for its body.
    const late = phone.prepare("POST", "/app/v1/search", { body: { q: "zebra" }, fields: { time: String(Date.now() - 120_000) } });
    const rest = Promise.withResolvers<void>();
    cleanups.push(() => rest.resolve());
    const waiting = phone.deliver(late, { hold: { at: late.headBytes, until: rest.promise } });
    await waitFor(() => s.door.connections.count(phone.deviceId) === 3, "the stream and both requests");
    s.door.revoke(phone.deviceId as string, "computer");
    await stream.ended;
    held.rest();
    rest.resolve();
    for (const answer of [await held.answer, await waiting]) {
      expect(said(answer as PhoneResponse)).toEqual(refused(401, "device_revoked"));
    }
    expect(sessionsOf(s)).toEqual([]);
    // With another phone paired the door stays, and says so again; the pairing's id is nobody's any more.
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    expect(said(await phone.collect({ unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect((await other.machine()).status).toBe(200);
  });

  test("so it does on a request under the id of its pairing, which it asks with until it knows that it is paired", async () => {
    const s = openDoor(tempHome(), noMinute);
    const phone = await pairedPhone(s.door);
    const { pairingId } = phone.link as ProofPairingLink;
    const request = phone.prepare("POST", "/app/v1/pair/token", { body: { pairingId, reveal: phone.reveal } });
    const rest = Promise.withResolvers<void>();
    cleanups.push(() => rest.resolve());
    const answer = phone.deliver(request, { hold: { at: request.headBytes, until: rest.promise } });
    await waitFor(() => s.door.connections.count(pairingId) === 1, "the request");
    s.door.revoke(phone.deviceId as string, "computer");
    // It was the last phone, so the door closes unless this request is known to be one of its own.
    await s.door.refresh();
    rest.resolve();
    expect(said(await answer)).toEqual(refused(401, "device_revoked"));
  });

  test("one that another process revoked while its body came hears it too", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const held = await startHeld(s.door, phone);
    revokeElsewhere(s, phone);
    held.rest();
    expect(said((await held.answer) as PhoneResponse)).toEqual(refused(401, "device_revoked"));
    expect(sessionsOf(s)).toEqual([]);
  });

  test("the last phone, revoked while its body still comes, gets its answer whole before the door closes", async () => {
    const s = openDoor(tempHome(), noMinute);
    const phone = await pairedPhone(s.door);
    const port = s.door.port as number;
    const held = await startHeld(s.door, phone);
    s.door.revoke(phone.deviceId as string, "computer");
    // Something else that has the door looked at must not close it either.
    await s.door.refresh();
    expect(s.door.port).toBe(port);
    held.rest();
    expect(said((await held.answer) as PhoneResponse)).toEqual(refused(401, "device_revoked"));
    await waitFor(() => s.door.port === undefined, "the door");
    expect(sessionsOf(s)).toEqual([]);
    expect(await phoneAt(port).machine({ auth: false }).catch(() => "nobody there")).toBe("nobody there");
  });

  test("the last phone, revoked while monadd works on its request, gets its answer whole too", async () => {
    let arrived = false;
    const gate = Promise.withResolvers<void>();
    cleanups.push(() => gate.resolve());
    const slow: AppRoute = {
      method: "POST",
      path: "/app/v1/slow",
      auth: "device",
      async handle({ reply }) {
        arrived = true;
        await gate.promise;
        reply.json(200, {});
      },
    };
    const s = openDoor(tempHome(), { ...noMinute, routes: [...APP_ROUTES, slow] });
    const phone = await pairedPhone(s.door);
    const answer = phone.send("POST", "/app/v1/slow", { body: {} });
    await waitFor(() => arrived, "the request");
    s.door.revoke(phone.deviceId as string, "computer");
    expect(said(await answer)).toEqual(refused(401, "device_revoked"));
    await waitFor(() => s.door.port === undefined, "the door");
  });

  test("the last phone that takes itself off the list and is gone before the answer leaves no door open", async () => {
    let arrived = false;
    const removal: AppRoute = {
      method: "DELETE",
      path: "/app/v1/removal",
      auth: "device",
      async handle({ reply, device, services }) {
        arrived = true;
        await waitFor(() => s.door.connections.count(device?.id) === 0, "the phone to be gone");
        services.removeSelf(device as DeviceRecord, reply);
      },
    };
    const s = openDoor(tempHome(), { routes: [...APP_ROUTES, removal] });
    const phone = await pairedPhone(s.door);
    const socket = connect(s.door.port as number, "127.0.0.1");
    socket.write(phone.prepare("DELETE", "/app/v1/removal").bytes);
    await waitFor(() => arrived, "the request");
    socket.destroy();
    await waitFor(() => s.door.port === undefined, "the door");
    expect(s.door.devices.get(phone.deviceId as string)?.revokedBy).toBe("self");
  });

  test("the last phone cannot hold the door open for longer than a body may take", async () => {
    const { s, phone } = await pairedAt({ ...noMinute, provenTimeoutMs: 300 });
    const { bytes, headBytes } = phone.prepare("POST", "/app/v1/challenge", { body: "x".repeat(1000), headers: {} });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    void phone.deliver({ method: "POST", bytes, headBytes }, { hold: { at: headBytes, until: never.promise } }).catch(() => {});
    await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the request");
    s.door.revoke(phone.deviceId as string, "computer");
    await waitFor(() => s.door.port === undefined, "the door");
  });

  test("a revocation cuts neither a refused body that still comes nor what somebody else sends on a connection by then", async () => {
    const { s, phone } = await pairedAt({ provenTimeoutMs: 120_000, requestTimeoutMs: 120_000 });
    // The phone loses the refusal when its connection is cut before the end of its body. Only the time for a body ends that.
    const { bytes, headBytes } = fromOldDoor(phone);
    const refused = connectWith(s, bytes.subarray(0, headBytes));
    await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the refused request");
    // This one is nobody's before its body is there. Its pairing also keeps the door open, which cuts everything else.
    const { link, port } = await openPairing(s.door);
    const other = phoneAt(port, "Other");
    const pairing = other.prepare("POST", "/app/v1/pair", { body: other.pairRequest(link) });
    const shared = await openWith(s, phone.prepare("GET", "/app/v1/machine").bytes);
    shared.socket.write(pairing.bytes.subarray(0, pairing.headBytes));
    expect((await phone.machine()).status).toBe(200); // The head before it is there by now.
    s.door.revoke(phone.deviceId as string, "computer");
    await Bun.sleep(LAST_READ_MS + 1000);
    expect({ refused: refused.over, status: refused.status, shared: shared.over }).toEqual({ refused: false, status: "", shared: false });
    refused.socket.write(bytes.subarray(headBytes));
    await waitFor(() => refused.over, "the end behind the body");
    expect(refused.status).toBe("HTTP/1.1 409");
    const answer = new Promise((resolve) => shared.socket.once("data", resolve));
    shared.socket.write(pairing.bytes.subarray(pairing.headBytes));
    expect(String(await answer)).toStartWith("HTTP/1.1 200 OK");
  });

  test("a request that came in one piece with a refused body, whose connection ends behind that, does not run", async () => {
    const asked: string[] = [];
    const small: AppRoute = {
      method: "POST",
      path: "/app/v1/small",
      auth: "device",
      bodyLimitBytes: 100,
      handle: async ({ reply }) => reply.json(200, {}),
    };
    const listed: AppRoute = {
      method: "GET",
      path: "/app/v1/listed",
      auth: "device",
      async handle({ reply, device }) {
        asked.push(device?.name ?? "");
        reply.json(200, {});
      },
    };
    const s = openDoor(tempHome(), { routes: [...APP_ROUTES, small, listed] });
    const [other, lost] = [await pairedPhone(s.door, "Other"), await pairedPhone(s.door, "Lost")];
    s.door.revoke(lost.deviceId as string, "computer");
    const fields = { door: toBase64Url(new Uint8Array(16)) };
    for (const refused of [
      other.prepare("POST", "/app/v1/small", { body: "x".repeat(101), fields }), // one byte more than the route takes
      lost.prepare("POST", "/app/v1/small", { body: "x", fields }),
    ]) {
      const ended = await openWith(s, Buffer.concat([refused.bytes, other.prepare("GET", "/app/v1/listed").bytes]));
      expect(ended.status).toBe("HTTP/1.1 409");
      await waitFor(() => ended.over, "the end behind the refused body");
    }
    // Whatever came with them has had its turn before this one.
    expect((await other.send("GET", "/app/v1/listed")).status).toBe(200);
    expect(asked).toEqual(["Other"]);
  });

  test("a database that cannot be read costs a refused phone its connection, and neither its places nor monadd", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    s.door.devices.wasRevoked = () => {
      throw new Error("disk I/O error");
    };
    // A place that is not given back is missing for the last one, which would have its answer at once then.
    for (let time = 0; time <= DRAINS_PER_SENDER; time += 1) {
      const { bytes, headBytes } = fromOldDoor(phone);
      const refused = connectWith(s, bytes.subarray(0, headBytes));
      await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the refused request");
      expect((await phone.machine()).status).toBe(200);
      expect(refused.status).toBe("");
      refused.socket.write(bytes.subarray(headBytes));
      await waitFor(() => refused.over, "the end behind the body");
      expect(refused.status).toBe("HTTP/1.1 409");
    }
  });

  test("a phone that another process revoked loses its connections once a stream of it finds that out", async () => {
    const s = openDoor(tempHome(), { ...noMinute, keepaliveMs: 100 });
    const [other, lost] = [await pairedPhone(s.door, "Other"), await pairedPhone(s.door, "Lost")];
    const open = (phone: TestPhone, path: string) => openWith(s, phone.prepare("GET", path).bytes);
    const askOldDoor = (phone: TestPhone) => openWith(s, fromOldDoor(phone).bytes);
    // monadd is done with the first three of them, and cannot tell whether the phone read them. One came under the id of
    // the pairing, which has its device by now, and one was refused before its body was read.
    const link = lost.link as ProofPairingLink;
    const paired = await openWith(s, lost.prepare("POST", "/app/v1/pair", { body: lost.pairRequest(link) }).bytes);
    const own = [paired, await askOldDoor(lost), await open(lost, "/app/v1/machine"), await open(lost, "/app/v1/stream")];
    expect(own.map(({ status, over }) => [status, over])).toEqual(["409", "409", "200", "200"].map((status) => [`HTTP/1.1 ${status}`, false]));
    const kept = [await open(other, "/app/v1/machine"), await askOldDoor(other), await open(other, "/app/v1/stream")];
    revokeElsewhere(s, lost);
    await waitFor(() => own.every(({ over }) => over), "its connections to be cut", 30_000);
    // It comes again and does not know this door yet. No revocation is to come that would close this one.
    const again = await askOldDoor(lost);
    await waitFor(() => again.over, "the end behind the refused body");
    expect(kept.map(({ over }) => over)).toEqual([false, false, false]);
    // With the last phone the door closes, whoever revoked it.
    revokeElsewhere(s, other);
    await waitFor(() => s.door.port === undefined, "the door");
  });

  test("the last phone that the computer removed hears it for a minute more, and nobody hears more than with another phone paired", async () => {
    /** What everybody hears who can ask by then: the phone with both of its ids and with its code, somebody with its id, and a stranger. */
    const asked = async (another: boolean) => {
      const s = openDoor(tempHome());
      if (another) {
        await pairedPhone(s.door, "Another");
      }
      const phone = await pairedPhone(s.door);
      const link = phone.link as ProofPairingLink;
      const nonce = await phone.challenge();
      const stream = await phone.openStream();
      s.door.revoke(phone.deviceId as string, "computer");
      await stream.ended;
      await s.door.refresh();
      const stranger = phoneAt(s.door.port as number, "Stranger");
      const heard = [
        await phone.machine(),
        await phone.send("GET", "/app/v1/stream"),
        await phone.send("POST", "/app/v1/sessions", { body: newChat("p-1", "list the files"), nonce }),
        await phone.send("DELETE", "/app/v1/device"),
        await phone.send("GET", "/app/v1/none"),
        await phone.collect({ unsigned: true }),
        await phone.pair(link, {}, { unsigned: true }),
        await stranger.pair(link, {}, { unsigned: true }),
        await stranger.machine({ auth: false }),
        await stranger.machine({ auth: false, headers: { "monad-device": phone.deviceId as string } }),
      ].map(said);
      expect(sessionsOf(s)).toEqual([]);
      return { s, phone, heard };
    };
    const { s, phone, heard } = await asked(false);
    const removed = refused(401, "device_revoked");
    const nobody = refused(401, "unauthorized", false);
    const noCode = refused(403, "pairing_invalid", false);
    expect(heard).toEqual([removed, removed, removed, removed, removed, nobody, noCode, noCode, nobody, nobody]);
    expect(heard).toEqual((await asked(true)).heard);
    // A monadd that is started again in that minute does not open for it.
    await s.close();
    const next = openDoor(s.home);
    await next.door.start();
    expect(next.door.port).toBeUndefined();
    expect(await phone.machine().catch(() => "nobody there")).toBe("nobody there");
  });

  test("that minute ends by itself, also when somebody puts the computer's clock back in it", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = openDoor(tempHome(), { removedKeptMs: 300 });
    const phone = await pairedPhone(s.door);
    s.door.revoke(phone.deviceId as string, "computer");
    clock.by(-3_600_000);
    await waitFor(() => s.door.port === undefined, "the door");
    expect(s.lines.at(-1)).toBe("monadd: the app listener closed: no pairing is open and no device is paired");
  });

  test("a monadd that is shut down in that minute closes at once", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const port = s.door.port as number;
    s.door.revoke(phone.deviceId as string, "computer");
    await s.door.refresh();
    expect(s.door.port).toBe(port);
    await s.door.close();
    expect(s.door.port).toBeUndefined();
    expect(await phone.machine().catch(() => "nobody there")).toBe("nobody there");
  });

  test("the minute is that of the phone which the computer removed, also where the last one removed itself behind it", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = openDoor(tempHome());
    const [lost, other] = [await pairedPhone(s.door, "Lost"), await pairedPhone(s.door, "Other")];
    s.door.revoke(lost.deviceId as string, "computer");
    clock.by(PAIRING_KEPT_MS / 2);
    expect((await other.removeSelf()).json).toEqual({ removed: true });
    await s.door.refresh();
    expect(said(await lost.machine())).toEqual(refused(401, "device_revoked"));
    clock.by(PAIRING_KEPT_MS / 2);
    await s.door.refresh();
    expect(s.door.port).toBeUndefined();
  });

  test("the last phone that another process removed hears it for a minute from when its stream found out, unless it removed itself there", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = openDoor(tempHome(), { keepaliveMs: 100 });
    const phone = await pairedPhone(s.door);
    const stream = await phone.openStream();
    revokeElsewhere(s, phone);
    await stream.ended;
    await s.door.refresh();
    // Its stream ended without a word, so it asks.
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    clock.by(PAIRING_KEPT_MS);
    await s.door.refresh();
    expect(s.door.port).toBeUndefined();

    const next = await pairedPhone(s.door, "Next");
    const last = await next.openStream();
    revokeElsewhere(s, next, "self");
    await last.ended;
    await waitFor(() => s.door.port === undefined, "the door");
  });

  test("a phone that does not read loses its connections when it is revoked, and only then", async () => {
    const closed: string[] = [];
    const watched = (path: string, handle: AppRoute["handle"]): AppRoute => ({
      method: "GET",
      path,
      auth: "device",
      handle(context) {
        // Its phone cannot tell: a socket that nobody reads hears of no end.
        const { req } = context.reply as unknown as { req: IncomingMessage };
        req.socket.once("close", () => closed.push(`${context.device?.name} ${path}`));
        return handle(context);
      },
    });
    const words = "x".repeat(16 * 1024 * 1024);
    const page = watched("/app/v1/page", async ({ reply }) => reply.json(200, words));
    // The system's buffers take the rest of this one, and of a small answer all, so monadd is done with both.
    const part = watched("/app/v1/part", async ({ reply }) => reply.json(200, words.slice(0, 500_000)));
    const word = watched("/app/v1/word", async ({ reply }) => reply.json(200, "x"));
    const log = watched("/app/v1/log", async ({ reply, device, services }) => services.openLogStream(reply, device as DeviceRecord, id, 0));
    const s = openDoor(tempHome(), { routes: [...APP_ROUTES, page, part, word, log] });
    const { id } = await s.manager.create({ cwd: s.home });
    for (let index = 0; index < 200; index += 1) {
      s.manager.appendEvent(id, "update", { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "y".repeat(30_000) } } });
    }
    const other = await pairedPhone(s.door, "Other");
    const lost = await pairedPhone(s.door, "Lost");
    /** A connection of its own. One that does not read stops at the first bytes. */
    const open = async (request: { bytes: Buffer }, reads: boolean) => {
      const socket = connect(s.door.port as number, "127.0.0.1");
      cleanups.push(() => {
        socket.destroy();
      });
      const got = { socket, size: 0, end: "", over: false };
      socket.on("data", (bytes: Buffer) => {
        got.size += bytes.length;
        got.end = (got.end + bytes.toString("latin1", Math.max(0, bytes.length - 2000))).slice(-2000);
        if (!reads) {
          socket.pause();
        }
      });
      for (const event of ["end", "close", "error"]) {
        socket.on(event, () => {
          got.over = true;
        });
      }
      socket.write(request.bytes);
      await waitFor(() => got.size > 0, "the first bytes");
      return got;
    };
    const readOn = (got: Awaited<ReturnType<typeof open>>) => {
      got.socket.removeAllListeners("data");
      got.socket.on("data", (bytes: Buffer) => {
        got.size += bytes.length;
      });
      got.socket.resume();
    };
    const get = (phone: TestPhone, path: string) => phone.prepare("GET", `/app/v1/${path}`);
    const unread = await open(get(lost, "page"), false);
    await open(get(lost, "log"), false);
    await open(get(lost, "part"), false);
    await open(get(lost, "word"), false);
    // A question about its pairing came under the id of that.
    const link = lost.link as ProofPairingLink;
    const paired = await open(lost.prepare("POST", "/app/v1/pair", { body: lost.pairRequest(link) }), false);
    const kept = await open(get(other, "page"), false);
    const keptWord = await open(get(other, "word"), false);
    // `tailscale serve` sends the requests of all phones down the same connections. What another one has open is its own.
    const shared = await open(get(lost, "word"), true);
    shared.end = "";
    shared.socket.write(get(other, "stream").bytes);
    await waitFor(() => shared.end.includes("text/event-stream"), "the stream of the other phone");
    // This one reads, so its stream ends as it should.
    const stream = await open(get(lost, "stream"), true);
    expect(closed).toEqual([]);
    s.door.revoke(lost.deviceId as string, "computer");
    await waitFor(() => stream.end.endsWith("\r\n0\r\n\r\n"), "the end of the stream");
    await waitFor(() => closed.length === 4, "the connections to be cut", 30_000);
    expect(closed.toSorted()).toEqual(["Lost /app/v1/log", "Lost /app/v1/page", "Lost /app/v1/part", "Lost /app/v1/word"]);
    readOn(unread);
    readOn(paired);
    await waitFor(() => unread.over && paired.over && stream.over, "the end of what was cut");
    expect(unread.size).toBeLessThan(words.length);
    const before = shared.size;
    await s.manager.create({ cwd: s.home });
    await waitFor(() => shared.size > before, "news on the stream of the other phone");
    readOn(kept);
    await waitFor(() => kept.size > words.length, "the whole page of the other phone");
    readOn(keptWord);
    keptWord.size = 0;
    keptWord.socket.write(get(other, "word").bytes);
    await waitFor(() => keptWord.size > 0, "an answer on the other phone's connection");
  });

  test("a connection whose other side went away is not remembered", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const { lastAskers } = s.door.connections as unknown as { lastAskers: Map<unknown, string> };
    // Bun says nowhere that such a one is gone, so nothing would ever take it out again.
    for (let index = 0; index < 20; index += 1) {
      const socket = connect(s.door.port as number, "127.0.0.1");
      socket.write(phone.prepare(index % 2 === 0 ? "GET" : "POST", "/app/v1/none", index % 2 === 0 ? {} : { body: "x" }).bytes);
      await new Promise((resolve) => socket.once("data", resolve));
      socket.destroy();
    }
    await waitFor(async () => {
      expect((await phone.machine()).status).toBe(200);
      return lastAskers.size <= 2; // Those that the phone itself keeps.
    }, "the connections to be forgotten");
    await s.door.close();
    expect(lastAskers.size).toBe(0);
  });

  test("a monadd that stops cuts a request and a stream, and says nothing of a removal", async () => {
    const home = tempHome("https://monad-test.example:7443");
    const daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
    cleanups.push(async () => {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
    });
    const opened = await control<OpenPairingResponse>(daemon, "/v1/app/pairing", "POST");
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}` });
    expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
    expect((await phone.collect()).json).toEqual({ status: "waiting" });
    const path = `/v1/app/pairing/${opened.id}`;
    const confirmed = await fetch(`http://127.0.0.1:${daemon.port}${path}/confirm`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: JSON.stringify({ digits: phone.digits() }),
    });
    // The four digits are in this answer and in no other.
    expect(ConfirmPairingResponseSchema.parse(await confirmed.json())).toMatchObject({ state: "confirmed", done: doneDigits(phone) });
    const state = await control<Record<string, unknown>>(daemon, path);
    expect(state.state).toBe("confirmed");
    expect(Object.keys(state)).not.toContain("done");
    expect((await phone.collect()).json.status).toBe("paired");

    const stream = await phone.openStream();
    const request = phone.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    const answer = phone.deliver(request, { hold: { at: request.headBytes, until: never.promise } }).catch((error: Error) => error.message);
    await phone.machine(); // Behind the head of the request before, which is at monadd by now.
    if (process.platform === "win32") {
      // There a signal ends monadd at once, and only this stops it in order (shutdown.test.ts).
      await control(daemon, "/v1/shutdown", "POST");
    } else {
      daemon.proc.kill("SIGTERM");
    }
    expect(await answer).toContain("no answer");
    await stream.ended;
    expect(await daemon.proc.exited).toBe(0);

    // The same phone at the next monadd, which has another door and the same keys.
    const next = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
    cleanups.push(async () => {
      next.proc.kill("SIGKILL");
      await next.proc.exited;
    });
    const appPort = () => (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
    await waitFor(() => appPort() !== undefined, "the door");
    expect((await phone.at(`http://127.0.0.1:${appPort()}`).machine()).status).toBe(200);
  });
});

describe("what is refused, and in which order", () => {
  test("a sender without a proof gets one unsigned answer for every target, and counts; a body of his is not waited for", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const none: SendOptions = { auth: false, headers: { authorization: "Bearer mnd_whatever" } };
    for (const [method, target] of [
      ["GET", "/app/v1/machine"],
      ["GET", "/app/v1/nothing"],
      ["POST", "/app/v1/pair/token"],
      ["DELETE", "/app/v1/device"],
    ] as const) {
      expect(said(await phone.send(method, target, none))).toEqual(refused(401, "unauthorized", false));
    }
    // With another key, with another address in its text, for a device that nobody knows, and with a header twice.
    const stranger = Object.assign(phone.at(phone.baseUrl.href), { requestKey: phone.approvalKey });
    expect(said(await stranger.machine({ unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect(said(await phone.machine({ fields: { address: "https://127.0.0.1.example:7443" }, unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect(said(await phone.machine({ fields: { deviceId: crypto.randomUUID() }, unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    const twice = { "monad-time": ["1766400000000", "1766400000000"] };
    expect(said(await phone.machine({ headers: twice, unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    // Of this body not one byte ever comes.
    const request = stranger.prepare("POST", "/app/v1/sessions", { body: newChat("p", "word ".repeat(20_000)) });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    const cut = await stranger.deliver(request, { unsigned: true, hold: { at: request.headBytes, until: never.promise } });
    expect({ ...said(cut), connection: cut.headers.connection }).toEqual({ ...refused(401, "unauthorized", false), connection: "close" });
    // The tenth and every later one is told to wait. A proof that fits never asks that limit.
    expect(said(await phone.machine(none))).toEqual(refused(401, "unauthorized", false));
    const limited = await phone.machine(none);
    expect({ ...said(limited), wait: Number(limited.headers["retry-after"]) > 0 }).toEqual({ ...refused(429, "too_many_failures", false), wait: true });
    expect((await phone.machine()).status).toBe(200);
  });

  test("every route of the table answers a paired phone signed and sealed, whatever it says", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const values: Record<string, string> = { id: Bun.randomUUIDv7(), promptId: "p-1", key: "nobody" };
    for (const { method, path } of APP_ROUTES) {
      if (path === "/app/v1/device" || path === "/app/v1/stream") {
        continue; // Both answer in the first test of this file.
      }
      const target = path.replace(/:(\w+)/g, (_, name: string) => values[name] as string);
      const response = await phone.send(method, target, method === "GET" ? {} : { body: {} });
      expect({ target, signed: response.signed }).toEqual({ target, signed: true });
    }
  });

  test("a HEAD is never answered signed: without a body nothing would say to which phone of a pairing", async () => {
    const { door } = openDoor(tempHome());
    const { link, port } = await openPairing(door);
    const phone = phoneAt(port);
    expect((await phone.pair(link)).status).toBe(200);
    for (const target of ["/app/v1/pair", "/app/v1/pair/token", "/app/v1/machine", "/app/v1/nothing"]) {
      const head = await phone.send("HEAD", target, { unsigned: true });
      expect({ target, status: head.status, length: head.headers["content-length"] }).toEqual({ target, status: 401, length: "0" });
      // On the same connection. A body behind that answer would be the beginning of this one.
      expect((await phone.collect()).json).toEqual({ status: "waiting" });
    }
  });

  test("another door comes before a removal and a login, and what was refused for its login does not run later", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const other = await pairedPhone(s.door, "Other");
    const oldDoor = toBase64Url(new Uint8Array(16));
    const old: SendOptions = { fields: { door: oldDoor } };
    const strange = Object.assign(phone.at(phone.baseUrl.href), { login: "somebody-else@example.com" });
    expect(said(await strange.send("GET", "/app/v1/sessions", old))).toEqual(refused(409, "door_changed"));

    const request = strange.prepare("POST", "/app/v1/search", { body: { q: "x" } });
    expect(said(await strange.deliver(request))).toEqual(refused(403, "login_refused"));
    const right = { ...request, bytes: Buffer.from(request.bytes.toString("latin1").replace("somebody-else@example.com", LOGIN), "latin1") };
    expect(right.bytes.length).toBeLessThan(request.bytes.length);
    expect(said(await phone.deliver(right))).toEqual(refused(409, "request_repeated"));
    expect(said(await phone.machine({ fields: { time: String(Date.now() - 120_000) } }))).toEqual(refused(401, "clock_differs"));

    s.door.revoke(other.deviceId as string, "computer");
    expect(said(await other.send("GET", "/app/v1/sessions", old))).toEqual(refused(409, "door_changed"));
    expect(said(await other.send("GET", "/app/v1/sessions"))).toEqual(refused(401, "device_revoked"));
  });

  test("what is wrong with the bytes of a body is refused unsigned, and what is wrong inside it signed", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    // Nobody counts these: whoever passes a request on could otherwise use up the failures of everybody.
    for (let time = 0; time <= FAILURE_LIMIT; time += 1) {
      const other = phone.prepare("POST", "/app/v1/search", { body: { q: "x" } });
      other.bytes[other.bytes.length - 1] = (other.bytes.at(-1) as number) ^ 1;
      expect(said(await phone.deliver(other, { unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    }
    expect(said(await phone.send("GET", "/app/v1/sessions", { body: { q: "x" }, unsigned: true }))).toEqual(refused(400, "invalid_request", false));
    const large = "x".repeat(64 * 1024);
    expect(said(await phone.send("POST", "/app/v1/search", { body: `${large}x`, unsigned: true }))).toEqual(refused(413, "body_too_large", false));
    // The same limit where there is no route. That there is none is not said before the body is there.
    expect(said(await phone.send("POST", "/app/v1/nothing", { body: `${large}x`, unsigned: true }))).toEqual(refused(413, "body_too_large", false));
    expect(said(await phone.send("POST", "/app/v1/nothing", { body: large }))).toEqual(refused(404, "not_found"));
    // Exactly the limit is one of the body and not of its seal; what is in it is no JSON.
    expect(said(await phone.send("POST", "/app/v1/search", { body: large }))).toEqual(refused(400, "invalid_request"));

    // Sealed for another request, whose number is not this one's.
    const sealedElsewhere = phone.prepare("POST", "/app/v1/search", { body: { q: "x" } });
    const body = sealedElsewhere.bytes.subarray(sealedElsewhere.headBytes);
    const swapped = phone.prepare("POST", "/app/v1/search", { body: { q: "x" } });
    body.copy(swapped.bytes, swapped.headBytes);
    expect(said(await phone.deliver(swapped, { unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect(s.door.limiter.retryAfterSeconds()).toBeUndefined();
  });

  test("the body of a request whose proof fits may take longer than that of a pairing, and not for ever", async () => {
    const { s, phone } = await pairedAt({ requestTimeoutMs: 100 });
    const { link, port } = await openPairing(s.door);
    const slow = phone.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const rest = Promise.withResolvers<void>();
    const answer = phone.deliver(slow, { hold: { at: slow.headBytes, until: rest.promise } });
    await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the request");
    const next = phoneAt(port, "Next");
    const pair = next.pairRequest(link);
    const request = next.prepare("POST", "/app/v1/pair", { body: pair });
    // The later one has run out of time when this comes, and the first one has not.
    expect(said(await next.deliver(request, { unsigned: true, hold: { at: request.headBytes, until: rest.promise } }))).toEqual(refused(408, "request_timeout", false));
    rest.resolve();
    expect((await answer).json).toEqual({ hits: [] });

    const { phone: second } = await pairedAt({ provenTimeoutMs: 100 });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    const late = second.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const timedOut = await second.deliver(late, { unsigned: true, hold: { at: late.headBytes, until: never.promise } });
    expect(said(timedOut)).toEqual(refused(408, "request_timeout", false));
  });

  test("a handler that fails is answered signed, and the log has the kind of failure alone", async () => {
    const broken: AppRoute = {
      method: "GET",
      path: "/app/v1/broken",
      auth: "device",
      async handle() {
        await Bun.sleep(1);
        throw new TypeError("the secret words of the person");
      },
    };
    const s = openDoor(tempHome(), { routes: [...APP_ROUTES, broken] });
    const phone = await pairedPhone(s.door);
    expect(said(await phone.send("GET", "/app/v1/broken"))).toEqual(refused(500, "internal"));
    expect(s.lines.filter((line) => line.includes("failed"))).toEqual(["monadd: an app request failed (TypeError)"]);
  });

  test("without an address every request is refused, and a host outside ts.net gets a link in test mode only", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const configPath = join(s.home, "app.json");
    const { machineId } = JSON.parse(readFileSync(configPath, "utf8")) as { machineId: string };
    writeAppConfig({ machineId }, configPath);
    expect(said(await phone.machine({ unsigned: true }))).toEqual(refused(421, "host_refused", false));
    writeAppConfig({ machineId, address: "https://monad-test.example:7443" }, configPath);
    const answer = await s.door.openPairing();
    expect(answer).toMatchObject({ status: 409, body: { code: "address_outside_tailnet", error: expect.stringContaining("does not end in .ts.net") } });

    const inTest = openDoor(tempHome("https://monad-test.example:7443"), { testMode: true });
    const { link, port } = await openPairing(inTest.door);
    expect(link.address).toBe("https://monad-test.example:7443");
    const simulated = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, login: null });
    expect((await simulated.pair(link)).status).toBe(200);
    writeAppConfig({ machineId: link.machineId }, join(inTest.home, "app.json"));
    expect(said(await simulated.collect({ unsigned: true }))).toEqual(refused(421, "host_refused", false));
  });
});

describe("the pairing", () => {
  test("whoever takes it keeps it: one random number for its phone, and nothing for anybody else", async () => {
    const { door } = openDoor(tempHome());
    const { id, link, port } = await openPairing(door);
    const phone = phoneAt(port);
    // Before a phone took it: a seal that does not open is no wrong secret, and a proof that was changed is refused unsigned.
    expect(said(await phone.pair(link, { secret: toBase64Url(new Uint8Array(32)) }, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    const wrongAgreeKey = { ...link, agreeKey: phone.approvalKey.publicKey };
    const lost = phoneAt(port, "Lost");
    expect(said(await lost.pair(wrongAgreeKey, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    expect(auditOf(door).filter(({ kind }) => kind === "pairing_failed")).toEqual([
      { kind: "pairing_failed", pairingId: id, reason: "wrong secret", left: WRONG_SECRETS_ALLOWED - 1 },
    ]);
    const request = phone.prepare("POST", "/app/v1/pair", { body: phone.pairRequest(link) });
    const changed = Buffer.from(request.bytes.toString("latin1").replace(/monad-proof: ./, (head) => head.slice(0, -1) + (head.endsWith("A") ? "B" : "A")), "latin1");
    expect(said(await phone.deliver({ ...request, bytes: changed }, { unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect(said(await phone.pair(link, { more: true }))).toEqual(refused(400, "invalid_request"));
    // Another pairing's id in the seal than in the header, and two keys that are one: the four have to be four.
    for (const wrong of [
      { pairingId: crypto.randomUUID() },
      { requestKey: link.signKey },
      { approvalKey: link.agreeKey },
      { approvalKey: phone.requestKey.publicKey },
    ]) {
      expect(said(await phone.pair(link, wrong))).toEqual(refused(400, "invalid_request"));
    }
    expect(said(await phone.pair(link, { keyKind: "software" }))).toEqual(refused(403, "software_key_refused"));
    expect(door.pairings.status(id)?.state).toBe("open");

    // The request with the right proof still runs, once.
    const taken = await phone.deliver(request);
    expect(taken.json.status).toBe("requested");
    expect(said(await phone.deliver(request))).toEqual(refused(409, "request_repeated"));
    const { random } = (await phone.pair(link)).json;
    expect(random).toBe(taken.json.random);
    expect((await phone.pair(link)).json).toEqual({ status: "requested", random });
    // Another commit, other keys, another login, and the right secret of whoever only saw the code.
    expect(said(await phone.pair(link, { commit: "0".repeat(64) }))).toEqual(refused(409, "pairing_used"));
    expect(said(await phoneAt(port, "Thief").pair(link))).toEqual(refused(409, "pairing_used"));
    const elsewhere = Object.assign(phone.at(phone.baseUrl.href), { login: "somebody-else@example.com" });
    expect(said(await elsewhere.pair(link))).toEqual(refused(409, "pairing_used"));
    expect(said(await phoneAt(port, "Guess").pair(link, { secret: toBase64Url(new Uint8Array(32)) }, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    // Another reveal changes nothing, and nor does a body for another pairing.
    const reveal = toBase64Url(new Uint8Array(32));
    expect(said(await phone.send("POST", "/app/v1/pair/token", { body: { pairingId: id, reveal } }))).toEqual(refused(400, "invalid_request"));
    expect(said(await phone.send("POST", "/app/v1/pair/token", { body: { pairingId: crypto.randomUUID(), reveal: phone.reveal } }))).toEqual(refused(400, "invalid_request"));
    expect(door.pairings.confirm(id, phone.digits())).toMatchObject({ code: "phone_not_ready" });
    // The phone is known, and may ask for nothing but its pairing.
    phone.door = (await phone.collect()).headers["monad-door"];
    expect(said(await phone.machine())).toEqual(refused(404, "not_found"));
    expect(said(await phone.send("GET", "/app/v1/sessions"))).toEqual(refused(404, "not_found"));
    // An approval before the digits: the signature holds, and the number is nobody's.
    expect(said(await phone.collect({ nonce: toBase64Url(new Uint8Array(32)) }))).toEqual(refused(401, "nonce_refused"));
    expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
    const nonce = (await phone.collect({ approve: false })).json.nonce;
    expect(said(await phone.collect({ nonce, signOverrides: { machineId: crypto.randomUUID() } }))).toEqual(refused(401, "signature_invalid"));
    expect(door.devices.activeCount()).toBe(0);
    expect((await phone.collect()).json.status).toBe("paired");
    expect(door.devices.active()).toMatchObject([{ name: "Pocket", keyKind: "secure-enclave", pairingId: id }]);
  });

  test("a body of nothing is no wrong secret, however many of them come under the pairing's id", async () => {
    const { door } = openDoor(tempHome());
    const { id, link, port } = await openPairing(door);
    const phone = phoneAt(port);
    phone.pairRequest(link);
    for (let time = 0; time < WRONG_SECRETS_ALLOWED; time += 1) {
      expect(said(await phone.send("POST", "/app/v1/pair", { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    }
    expect(auditOf(door)).toEqual([{ kind: "pairing_opened", pairingId: id }]);
    expect((await phone.pair(link)).json.status).toBe("requested");
  });

  test("a phone that is paired hears it as often as it asks, after a restart and the next pairing too", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    const { deviceId } = phone;
    const link = phone.link as ProofPairingLink;
    const paired = { status: "paired", deviceId };
    expect((await phone.collect()).json).toEqual(paired);
    expect((await phone.collect({ nonce: toBase64Url(new Uint8Array(32)) })).json).toEqual(paired);
    expect(said(await phone.pair(link))).toEqual(refused(409, "pairing_used"));
    // The device's own id is nobody's pairing.
    const body = { pairingId: deviceId, reveal: phone.reveal };
    expect(said(await phone.send("POST", "/app/v1/pair/token", { body, fields: { deviceId } }))).toEqual(refused(404, "not_found"));
    expect(said(await phone.pair(link, {}, { fields: { deviceId }, unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    // For the next pairing the code before it is unknown, but its phone is not.
    await openPairing(s.door);
    expect(said(await phone.pair(link, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    expect((await phone.collect()).json).toEqual(paired);
    await s.close();
    const next = openDoor(s.home);
    await next.door.start();
    expect((await phone.at(`http://127.0.0.1:${next.door.port}`).collect()).json).toEqual(paired);
    expect(next.door.devices.activeCount()).toBe(1);
  });

  test("so does a question from before there was a device, whose body ends when the next pairing is open", async () => {
    const { door } = openDoor(tempHome());
    const { id, link, port } = await openPairing(door);
    const phone = phoneAt(port);
    await phone.pair(link);
    expect((await phone.collect()).json).toEqual({ status: "waiting" });
    await waitFor(() => door.connections.count(id) === 0, "the end of the first question");
    const request = phone.prepare("POST", "/app/v1/pair/token", { body: { pairingId: id, reveal: phone.reveal } });
    const rest = Promise.withResolvers<void>();
    const answer = phone.deliver(request, { hold: { at: request.headBytes, until: rest.promise } });
    await waitFor(() => door.connections.count(id) === 1, "the request");
    expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
    const made = (await phone.collect()).json;
    expect(made).toEqual({ status: "paired", deviceId: phone.deviceId });
    await openPairing(door);
    rest.resolve();
    expect((await answer).json).toEqual(made);
  });

  test("one that was cancelled is refused signed, also while its body still came, until the next one opens", async () => {
    const { door } = openDoor(tempHome());
    const { id, link, port } = await openPairing(door);
    const phone = phoneAt(port);
    await phone.pair(link);
    await phone.collect();
    const held = async () => {
      const request = phone.prepare("POST", "/app/v1/pair/token", { body: { pairingId: id, reveal: phone.reveal } });
      const rest = Promise.withResolvers<void>();
      const answer = phone.deliver(request, { hold: { at: request.headBytes, until: rest.promise } });
      await waitFor(() => door.connections.count(id) === 1, "the request");
      return { answer, rest: rest.resolve };
    };
    const first = await held();
    door.pairings.cancel(id);
    first.rest();
    expect(said(await first.answer)).toEqual(refused(410, "pairing_failed"));
    // Nobody is paired, and the door is open for this alone.
    await door.refresh();
    expect(door.port).toBe(port);
    expect(said(await phone.collect())).toEqual(refused(410, "pairing_failed"));
    expect(said(await phone.pair(link))).toEqual(refused(410, "pairing_failed"));
    const second = await held();
    await openPairing(door);
    second.rest();
    expect(said(await second.answer)).toEqual(refused(410, "pairing_failed"));
    expect(said(await phone.collect({ unsigned: true }))).toEqual(refused(401, "unauthorized", false));
  });

  test("it is kept for a minute after its end, and holds the door for so long", () => {
    let now = 1_800_000_000_000;
    const devices = new DeviceStore({ dbPath: ":memory:" });
    cleanups.push(() => devices.close());
    const book = new PairingBook({ devices, nonces: new NonceBook({ now: () => now }), testMode: false, now: () => now });
    cleanups.push(() => book.close());
    const keys = { signKey: "sign", agreeKey: "agree", fingerprint: "both" };
    const begin = (): string => {
      const opened = book.open(keys, "https://machine.example.ts.net:7443");
      if ("busy" in opened) {
        throw new Error("another pairing is open");
      }
      return opened.opened.id;
    };
    const look = (id: string) => [book.needsDoor(), book.knows(id), book.refusal(id)];
    const ranOut = begin();
    now += PAIRING_LIFE_MS - 1;
    expect(look(ranOut)).toEqual([true, true, undefined]);
    now += 1;
    expect(look(ranOut)).toEqual([true, true, "pairing_expired"]);
    now += PAIRING_KEPT_MS - 1;
    expect(look(ranOut)).toEqual([true, true, "pairing_expired"]);
    now += 1;
    expect(look(ranOut)).toEqual([false, false, "pairing_failed"]);
    expect(book.status(ranOut)?.state).toBe("expired");

    const cancelled = begin();
    book.cancel(cancelled);
    now += PAIRING_KEPT_MS - 1;
    expect(look(cancelled)).toEqual([true, true, "pairing_failed"]);
    now += 1;
    expect(look(cancelled)).toEqual([false, false, "pairing_failed"]);

    // Wrong secrets burn it, and a computer that slept through its end knows nothing of it.
    const burnt = begin();
    for (let tries = 1; tries <= WRONG_SECRETS_ALLOWED + 1; tries += 1) {
      expect(book.secretFits(burnt, tries % 2 === 0 ? undefined : toBase64Url(new Uint8Array(32)))).toBe(false);
      expect(book.status(burnt)?.state).toBe(tries < WRONG_SECRETS_ALLOWED ? "open" : "failed");
    }
    const slept = begin();
    now += PAIRING_LIFE_MS + PAIRING_KEPT_MS;
    expect(look(slept)).toEqual([false, false, "pairing_failed"]);
  });
});

describe("what a monadd finds when it starts", () => {
  test("a phone that was paired with a token is revoked, once, and does not keep the door open", async () => {
    const home = tempHome();
    const old = new Database(join(home, "monad.db"), { create: true });
    old.exec(`CREATE TABLE app_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_kind TEXT NOT NULL, public_key TEXT NOT NULL,
      login TEXT, token_hash TEXT NOT NULL, paired_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, revoked_by TEXT)`);
    const id = Bun.randomUUIDv7();
    old.query("INSERT INTO app_devices (id, name, key_kind, public_key, token_hash, paired_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, "Old", "secure-enclave", "key", "a".repeat(64), "2026-12-16T10:00:00.000Z");
    old.close();
    for (const _ of [1, 2]) {
      const s = openDoor(home);
      await s.door.start();
      expect(s.door.port).toBeUndefined();
      expect(s.door.devices.get(id)).toMatchObject({ name: "Old", revokedBy: "computer" });
      expect(auditOf(s.door)).toEqual([{ kind: "device_revoked", name: "Old", reason: "it was paired with a token" }]);
      await s.close();
    }
    const read = new Database(join(home, "monad.db"), { readonly: true });
    expect(read.query("SELECT token_hash FROM app_devices").all()).toEqual([{ token_hash: "" }]);
    read.close();
  });

  test("without its keys the door stays shut and says why once; new keys end what was paired with the old ones", async () => {
    const s = openDoor(tempHome());
    const phone = await pairedPhone(s.door);
    await s.close();
    const keysPath = join(s.home, "app-keys.json");
    renameSync(keysPath, `${keysPath}.away`);
    const next: Setup = openDoor(s.home);
    await next.door.start();
    await next.door.refresh();
    expect(next.door.port).toBeUndefined();
    expect(next.lines).toEqual([`monadd: the app listener cannot start: ${keysPath}, which holds this computer's keys, is missing: put it back, or pair every phone again; monadd goes on without it`]);

    // A file that is refused is never replaced: the pairing says what is wrong with it.
    writeFileSync(keysPath, "{}", { mode: 0o600 });
    expect(await next.door.openPairing()).toMatchObject({ status: 500, body: { code: "app_keys", error: expect.stringContaining("does not hold this computer's two keys") } });
    expect(next.door.devices.activeCount()).toBe(1);

    renameSync(`${keysPath}.away`, keysPath);
    await next.door.refresh();
    expect((await phone.at(`http://127.0.0.1:${next.door.port}`).machine()).status).toBe(200);

    // The file goes while the door is open. A pairing that was open before stays as it is, and its door too.
    const before = await openPairing(next.door);
    renameSync(keysPath, `${keysPath}.away`);
    expect(await next.door.openPairing()).toMatchObject({ status: 409, body: { code: "pairing_open" } });
    await next.door.refresh();
    expect(next.door.port).toBe(before.port);
    expect((await phoneAt(before.port, "Before").pair(before.link)).status).toBe(200);
    next.door.pairings.cancel(before.id);
    // The next one is under the new keys, and the door opens again with them.
    const second = await pairedPhone(next.door, "Second");
    expect((await second.machine()).status).toBe(200);
    expect(next.door.devices.active().map(({ name }) => name)).toEqual(["Second"]);
    expect(auditOf(next.door)).toContainEqual({ kind: "device_revoked", name: "Pocket", reason: "this computer has other keys now" });
  });

  test("another key file in its place ends what was paired: before the next code is there, and at the next start", async () => {
    const s = openDoor(tempHome());
    const keysPath = join(s.home, "app-keys.json");
    const exchange = () => {
      renameSync(keysPath, `${keysPath}.away`);
      ensureAppKeys(keysPath);
    };
    const reason = "this computer has other keys now";
    await pairedPhone(s.door);
    exchange();
    const { id } = await openPairing(s.door);
    expect(auditOf(s.door).slice(-2)).toEqual([{ kind: "device_revoked", name: "Pocket", reason }, { kind: "pairing_opened", pairingId: id }]);
    s.door.pairings.cancel(id);
    await pairedPhone(s.door, "Second");
    await s.close();

    exchange();
    const next = openDoor(s.home);
    await next.door.start();
    expect(next.door.devices.activeCount()).toBe(0);
    expect(next.door.port).toBeUndefined();
    expect(auditOf(next.door).at(-1)).toEqual({ kind: "device_revoked", name: "Second", reason });
  });
});
