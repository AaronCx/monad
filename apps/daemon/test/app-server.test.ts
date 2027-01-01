import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DeviceStore, MixedSessions, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, sha256Hex, toBase64Url } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { createAppMixedRoutes } from "../src/app/mixed.ts";
import { PAIRING_KEPT_MS, PAIRING_LIFE_MS } from "../src/app/pairing.ts";
import { APP_ROUTES, type AppRoute } from "../src/app/routes.ts";
import { Connection, type PhoneResponse, type SendOptions, TestPhone } from "./fixtures/proof-phone.ts";
import { clockAhead, waitFor } from "./helpers.ts";

/**
 * The app listener in this process, on a real socket: what exists on it, its filters, its limits, its streams and when
 * it runs at all (decision record 0014). The order of its checks, the pairing and the endings are in
 * app-proof-door.test.ts. The same door runs inside monadd in app-door.test.ts.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://machine.example.ts.net:7443";
const ADDRESS_HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";
/** No sign of life comes in any test, so what ends a stream or shows on it is something else. */
const NEVER_MS = 60 * 60_000;

interface Setup {
  door: AppDoor;
  home: string;
  machineId: string;
  lines: string[];
  ports: Array<number | undefined>;
  /** Whose request it was, for each of a paired phone that the computer stays awake for. */
  asked: string[];
  /** The phones that are paired no longer. */
  removed: string[];
}

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** The door reads the sessions of monadd's own store and manager; these tests have none to start. */
function sessionsOf(home: string): { manager: SessionManager; store: SessionStore } {
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const manager = new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no backend in these tests");
    },
  });
  return { manager, store };
}

function setup(
  options: { testMode?: boolean; keepaliveMs?: number; requestTimeoutMs?: number; routes?: AppRoute[]; port?: number; mixed?: AppDoorOptions["mixed"] } = {},
): Setup {
  const home = mkdtempSync(join(tmpdir(), "monad-app-server-"));
  const machineId = crypto.randomUUID();
  writeAppConfig({ machineId, address: ADDRESS }, join(home, "app.json"));
  const lines: string[] = [];
  const ports: Array<number | undefined> = [];
  const asked: string[] = [];
  const removed: string[] = [];
  const sessions = sessionsOf(home);
  const door = new AppDoor({
    ...sessions,
    dbPath: join(home, "monad.db"),
    configPath: join(home, "app.json"),
    port: options.port ?? 0,
    testMode: options.testMode ?? false,
    version: "0.0.0-test",
    keepaliveMs: options.keepaliveMs,
    requestTimeoutMs: options.requestTimeoutMs,
    retryMs: 100,
    routes: options.routes,
    mixed: options.mixed,
    log: (line) => lines.push(line),
    onListening: (port) => ports.push(port),
    onPhone: (deviceId) => asked.push(deviceId),
    onPhoneRemoved: (deviceId) => removed.push(deviceId),
  });
  cleanups.push(async () => {
    await door.close();
    sessions.store.close();
    await removeDir(home);
  });
  return { door, home, machineId, lines, ports, asked, removed };
}

/** The door of the same MONAD_HOME after monadd was started again, with the devices that were paired by then. */
async function reopened(s: Setup, options: { provenTimeoutMs?: number } = {}): Promise<AppDoor> {
  await s.door.close();
  const sessions = sessionsOf(s.home);
  const door = new AppDoor({
    ...sessions,
    dbPath: join(s.home, "monad.db"),
    configPath: join(s.home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    provenTimeoutMs: options.provenTimeoutMs,
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    sessions.store.close();
  });
  await door.start();
  return door;
}

async function openPairing(door: AppDoor): Promise<{ id: string; link: ProofPairingLink; port: number }> {
  const answer = await door.openPairing();
  if (answer.status !== 201) {
    throw new Error(`pairing not opened: ${JSON.stringify(answer.body)}`);
  }
  const opened = answer.body as OpenPairingResponse;
  const link = parseProofPairingLink(opened.link);
  if (!link) {
    throw new Error("unreadable link");
  }
  return { id: opened.id, link, port: opened.appPort };
}

/** A phone as `tailscale serve` would deliver it: the saved Host and a Tailscale login. */
function phoneFor(port: number, name = "Phone", options: { testMode?: boolean } = {}): TestPhone {
  return new TestPhone({
    baseUrl: `http://127.0.0.1:${port}`,
    name,
    keyKind: options.testMode ? "software" : "secure-enclave",
    login: LOGIN,
    host: options.testMode ? undefined : ADDRESS_HOST,
  });
}

/** Pairs a phone the whole way. */
async function pairedPhone(s: Setup, name = "Phone", options: { testMode?: boolean } = {}): Promise<TestPhone> {
  const { id, link, port } = await openPairing(s.door);
  const phone = phoneFor(port, name, options);
  expect((await phone.pair(link)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(s.door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}

const said = ({ status, json, signed }: PhoneResponse) => ({ status, code: json?.error?.code, signed });
/** A refusal that the phone takes from this computer, and one that anybody could have made. */
const refused = (status: number, code: string) => ({ status, code, signed: true });
const unsigned = (status: number, code: string) => ({ status, code, signed: false });

/** The number of the request that a phone's head names, and what follows it, with the body as one chunk of no length. */
function chunked(phone: TestPhone, method: string, target: string, body: unknown): Buffer {
  const headers = { "content-length": null, "transfer-encoding": "chunked", connection: "close" };
  const { bytes, headBytes } = phone.prepare(method, target, { body, headers });
  const size = (bytes.length - headBytes).toString(16);
  return Buffer.concat([bytes.subarray(0, headBytes), Buffer.from(`${size}\r\n`), bytes.subarray(headBytes), Buffer.from("\r\n0\r\n\r\n")]);
}

/**
 * Writes raw bytes to the listener and gives back what came before the socket closed; after `waitMs` it gives up. Once
 * the answer is there it sends more of the body that the request announced, a byte at a time: Bun closes a connection
 * by itself that was quiet for 12 seconds (measured), and one that is not quiet closes only when it is cut.
 */
function raw(port: number, bytes: string | Uint8Array, waitMs = 20_000): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    let received = "";
    let more: ReturnType<typeof setInterval> | undefined;
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    const timer = setTimeout(() => {
      clearInterval(more);
      socket.destroy();
      resolve({ text: received, closed: false });
    }, waitMs);
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      more ??= setInterval(() => socket.write(" "), 250);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      clearInterval(more);
      resolve({ text: received, closed: true });
    });
    socket.on("error", () => {});
  });
}

describe("what exists on the app listener", () => {
  test("exactly thirty-one routes behind the pairing's first request, each with the authentication it declares", () => {
    expect(APP_ROUTES.map(({ method, path, auth }) => `${method} ${path} ${auth}`)).toEqual([
      "POST /app/v1/pair/token pairing",
      "POST /app/v1/challenge device",
      "GET /app/v1/machine device",
      "GET /app/v1/stream device",
      "DELETE /app/v1/device device",
      "GET /app/v1/sessions device",
      "GET /app/v1/usage device",
      "GET /app/v1/sessions/:id device",
      "PATCH /app/v1/sessions/:id device",
      "GET /app/v1/sessions/:id/events device",
      "POST /app/v1/search device",
      "POST /app/v1/attachments device",
      "POST /app/v1/attachments/read device",
      "GET /app/v1/projects device",
      "POST /app/v1/folders device",
      "POST /app/v1/sessions device+signature",
      "POST /app/v1/sessions/:id/prompt device+signature-in-fix",
      "POST /app/v1/sessions/:id/asking device+signature",
      "POST /app/v1/sessions/:id/ask-again device",
      "GET /app/v1/sessions/:id/queue device",
      "DELETE /app/v1/sessions/:id/queue/:promptId device",
      "GET /app/v1/sessions/:id/options device",
      "PUT /app/v1/sessions/:id/options device",
      "POST /app/v1/sessions/:id/provider device+signature",
      "POST /app/v1/sessions/:id/cancel device",
      "POST /app/v1/sessions/:id/close device",
      "GET /app/v1/next device",
      "PUT /app/v1/next device",
      "POST /app/v1/sessions/:id/back device",
      "GET /app/v1/permissions device",
      "POST /app/v1/sessions/:id/permissions/:key device+signature-on-question",
    ]);
  });

  test("exactly seven more with the opt-in to mixed sessions, each with its authentication and body limit", () => {
    const routes = createAppMixedRoutes(() => { throw new Error("no sessions here"); }, () => []);
    // What a phone may do is decision record 0014's, "Mixed sessions": a change here is a change there.
    expect(routes.map(({ method, path, auth, bodyLimitBytes }) => `${method} ${path} ${auth} ${bodyLimitBytes ?? "64 KiB"}`)).toEqual([
      "GET /app/v1/mixed/destinations device 64 KiB",
      "GET /app/v1/mixed device 64 KiB",
      "POST /app/v1/mixed device+signature 64 KiB",
      "GET /app/v1/mixed/:id device 64 KiB",
      "POST /app/v1/mixed/:id/preview device+signature 300000",
      "POST /app/v1/mixed/:id/confirm device+signature 64 KiB",
      "POST /app/v1/mixed/:id/cancel device+signature 64 KiB",
    ]);
  });

  test("everything else is 404 without saying more, for a paired device too", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const notFound = (await phone.send("GET", "/app/v1/nothing")).json;
    expect(notFound).toEqual({ error: { code: "not_found", message: "There is nothing here." } });
    for (const [method, target] of [
      ["GET", "/app/v1/MACHINE"],
      ["POST", "/app/v1/machine"],
      ["PUT", "/app/v1/device"],
      ["OPTIONS", "/app/v1/machine"],
      ["GET", "/v1/status"],
      ["GET", "/app/v1/mixed/destinations"],
      ["POST", "/v1/shutdown"],
      ["POST", "/v1/app/pairing"],
      ["GET", "/v1/app/devices"],
      ["POST", "/acp"],
      ["POST", `/mcp/${Bun.randomUUIDv7()}`],
      ["PUT", "/app/v1/sessions"],
      ["GET", "/app/v1/pair"],
      ["GET", "/app/v1/search"],
      ["POST", "/app/v1/projects"],
      ["POST", "/v1/projects"],
      ["GET", `/app/v1/sessions/${Bun.randomUUIDv7()}/prompt`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue/a.b`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue/a%2Fb`],
      ["GET", `/app/v1/sessions/${Bun.randomUUIDv7()}/other`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}`],
    ] as const) {
      const response = await phone.send(method, target);
      expect({ method, target, status: response.status, json: response.json }).toEqual({
        method,
        target,
        status: 404,
        json: notFound,
      });
    }
    // The device is still fine: those were not failed authentications.
    expect(s.door.limiter.retryAfterSeconds()).toBeUndefined();
    expect((await phone.machine()).status).toBe(200);
  });

  test("a target in another spelling than its one is refused, also when the proof fits the one that it would be tidied to", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const machine = "/app/v1/machine";
    // Ten, because the next failure within the minute would only be told to wait.
    for (const [target, tidy] of [
      [`http://${ADDRESS_HOST}/app/v1/machine`, machine],
      ["//app/v1/machine", machine],
      ["/app//v1/machine", machine],
      ["/app/v1/./machine", machine],
      ["/app/v1/x/../machine", machine],
      ["/app/v1/machine/", machine],
      ["/app/v1/%6Dachine", machine],
      ["/app/v1/machine?", machine],
      ["/app/v1/sessions/", "/app/v1/sessions"],
      ["/app/v1/sessions?project=a%3a", "/app/v1/sessions?project=a%3A"],
    ] as const) {
      const response = await phone.send("GET", target, { fields: { target: tidy }, unsigned: true });
      expect({ target, ...said(response) }).toEqual({ target, ...unsigned(401, "unauthorized") });
    }
    expect((await phone.send("GET", machine, { fields: { target: machine } })).status).toBe(200);
  });

  test("the two requests of a pairing that nobody opened hear what a wrong code and a stranger hear", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const late = phoneFor(s.door.port as number, "Late");
    const link = { ...(phone.link as ProofPairingLink), pairingId: crypto.randomUUID() };
    expect(said(await late.pair(link, {}, { unsigned: true }))).toEqual(unsigned(403, "pairing_invalid"));
    // It would know the door by then, from the answer to its first request.
    late.door = phone.door;
    expect(said(await late.collect({ unsigned: true }))).toEqual(unsigned(401, "unauthorized"));
    for (const target of ["/app/v1/pair", "/app/v1/pair/token"]) {
      expect(said(await late.send("POST", target, { body: {}, auth: false }))).toEqual(unsigned(401, "unauthorized"));
    }
  });

  test("a refusal arrives, also while its body is still on its way", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const url = `http://127.0.0.1:${s.door.port as number}/app/v1/sessions`;
    const headers = { Host: ADDRESS_HOST, "Tailscale-User-Login": LOGIN };
    const body = "x".repeat(40_000);
    const statuses: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      statuses.push((await fetch(url, { method: "POST", headers, body })).status);
    }
    expect(statuses).toEqual([...Array<number>(10).fill(401), ...Array<number>(30).fill(429)]);
    // A phone that is known gets its refusal whole behind almost 2 MiB.
    const large = { body: "word ".repeat(400_000), fields: { time: String(Date.now() - 120_000) } };
    for (let i = 0; i < 5; i += 1) {
      expect(said(await phone.send("POST", "/app/v1/sessions", large))).toEqual(refused(401, "clock_differs"));
    }
  });

  test("the machine's answer: id, name, platform, version and what it can do; nothing else", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const answer = await phone.machine();
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.json).sort()).toEqual(["backends", "capabilities", "id", "name", "platform", "version", "ways"]);
    expect(answer.json).toMatchObject({ id: s.machineId, platform: process.platform, version: "0.0.0-test", ways: [] });
    expect(answer.json.capabilities).toContain("pair-v1");
    expect(answer.json.capabilities).not.toContain("mixed-v1");
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(Object.keys(answer.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
  });

  test("the machine's name comes from app.json when it is set there", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    writeAppConfig({ machineId: s.machineId, address: ADDRESS, name: "Build box" }, join(s.home, "app.json"));
    expect((await phone.machine()).json.name).toBe("Build box");
  });
});

describe("the filters, before anything else", () => {
  test("a Host other than the saved address, the loopback one included, is refused", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    for (const host of [`127.0.0.1:${s.door.port}`, "machine.example.ts.net", "machine.example.ts.net:7444", "evil.example:7443"]) {
      phone.host = host;
      expect({ host, ...said(await phone.machine({ unsigned: true })) }).toEqual({ host, ...unsigned(421, "host_refused") });
    }
  });

  test("browser headers and Funnel are refused, even with a proof that fits", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    for (const [header, value, code] of [
      ["origin", "https://evil.example", "browser_refused"],
      ["sec-fetch-site", "cross-site", "browser_refused"],
      ["tailscale-funnel-request", "?1", "funnel_refused"],
    ] as const) {
      expect(said(await phone.machine({ headers: { [header]: value }, unsigned: true }))).toEqual(unsigned(403, code));
    }
  });

  test("a missing Tailscale login is refused by the filter, and another one than at the pairing behind the proof", async () => {
    const s = setup();
    const { id, link, port } = await openPairing(s.door);
    const phone = phoneFor(port);
    const none: SendOptions = { headers: { "tailscale-user-login": null }, unsigned: true };
    const another: SendOptions = { headers: { "tailscale-user-login": "someone-else@example.com" } };
    expect(said(await phone.pair(link, {}, none))).toEqual(unsigned(403, "login_refused"));
    await phone.pair(link);
    await phone.collect();
    s.door.pairings.confirm(id, phone.digits());
    // Also while it pairs: nobody else gets the number to sign, or the device.
    expect(said(await phone.collect(another))).toEqual(refused(403, "login_refused"));
    const { nonce } = (await phone.collect({ approve: false })).json;
    expect(said(await phone.collect({ ...another, nonce }))).toEqual(refused(403, "login_refused"));
    expect((await phone.collect({ nonce })).json.status).toBe("paired");
    expect(said(await phone.machine(none))).toEqual(unsigned(403, "login_refused"));
    expect(said(await phone.machine(another))).toEqual(refused(403, "login_refused"));
    expect((await phone.machine()).status).toBe(200);
  });

  test("whatever is wrong with a proof, and whoever nobody knows, gets the same answer; a revoked phone gets its own", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const other = await pairedPhone(s, "Keeps the listener open");
    const wrong: SendOptions[] = [
      { auth: false },
      { auth: false, headers: { authorization: `Bearer mnd_${Bun.randomUUIDv7()}_${"A".repeat(43)}` } },
      { headers: { "monad-proof": null } },
      { headers: { "monad-key": "x" } },
      { headers: { "monad-device": (phone.deviceId as string).toUpperCase() } },
      // Of the right form, but not what was signed.
      { headers: { "monad-number": toBase64Url(new Uint8Array(16)) } },
      { headers: { "monad-device": other.deviceId as string } },
      { fields: { machineId: crypto.randomUUID() } },
      { fields: { deviceId: Bun.randomUUIDv7() } },
    ];
    const answers: string[] = [];
    for (const options of wrong) {
      const { status, headers, text } = await phone.machine({ ...options, unsigned: true });
      answers.push(JSON.stringify({ status, headers: { ...headers, date: "" }, text }));
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain('"status":401');
    // The device's id is no secret, and what the proof says of it is: only its phone hears of the revocation.
    s.door.revoke(phone.deviceId as string, "computer");
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
  });

  test("only a paired phone whose proof fits keeps the computer awake: no pairing, no stranger, no request again and no revoked phone", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const other = await pairedPhone(s, "Keeps the listener open");
    expect(s.asked).toEqual([]);
    const request = phone.prepare("GET", "/app/v1/machine");
    expect((await phone.deliver(request)).status).toBe(200);
    expect(s.asked).toEqual([phone.deviceId as string]);
    expect(said(await phone.deliver(request))).toEqual(refused(409, "request_repeated"));
    for (const options of [{ auth: false }, { headers: { "monad-device": other.deviceId as string } }, { fields: { machineId: crypto.randomUUID() } }]) {
      expect((await phone.machine({ ...options, unsigned: true })).status).toBe(401);
    }
    expect(said(await phone.send("GET", "/app/v1/nothing"))).toEqual(refused(404, "not_found"));
    phone.login = "someone-else@example.com";
    expect(said(await phone.machine())).toEqual(refused(403, "login_refused"));
    phone.login = LOGIN;
    s.door.revoke(phone.deviceId as string, "computer");
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    expect({ asked: s.asked, removed: s.removed }).toEqual({ asked: [phone.deviceId as string], removed: [phone.deviceId as string] });
    expect((await other.machine()).status).toBe(200);
    expect(s.asked).toEqual([phone.deviceId as string, other.deviceId as string]);
  });

  test("a request that asks to switch protocols, or for a tunnel, is cut at once and reaches nothing", async () => {
    // node:http hands these to the "upgrade" and "connect" events, which the request handler never sees.
    const s = setup();
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    const before = s.door.devices.auditLog().length;
    const upgrade = phone.prepare("GET", "/app/v1/stream", { headers: { connection: "Upgrade", upgrade: "websocket" } }).bytes;
    for (const request of [
      upgrade.toString("latin1"),
      "GET /app/v1/stream HTTP/1.1\r\nHost: evil.example\r\nOrigin: https://evil.example\r\nTailscale-Funnel-Request: ?1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      `CONNECT ${ADDRESS_HOST} HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\n\r\n`,
    ]) {
      expect({ request, ...(await raw(port, request)) }).toEqual({ request, closed: true, text: "" });
    }
    expect(s.door.streams.count(phone.deviceId)).toBe(0);
    expect(s.door.devices.auditLog()).toHaveLength(before);
    expect((await phone.machine()).status).toBe(200);
  });

  test("after ten failed authentications in a minute the failing ones wait, and a proof that fits is still served", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await phone.machine({ headers: { "monad-number": toBase64Url(new Uint8Array(16).fill(i)) }, unsigned: true })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429, 429]);
    const waiting = await phone.machine({ auth: false });
    expect(Number(waiting.headers["retry-after"])).toBeGreaterThan(0);
    expect((await phone.machine()).status).toBe(200);
    // A code that works is not told to wait either.
    await pairedPhone(s, "Second");
    expect(s.door.devices.auditLog().filter((entry) => entry.kind === "auth_failures")).toHaveLength(1);
  });
});

describe("limits", () => {
  test("a body over 64 KiB is refused, also when it does not say its length", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { link, port } = await openPairing(s.door);
    const late = phoneFor(port, "Late");
    const big = { ...late.pairRequest(link), pad: "x".repeat(65 * 1024) };
    expect(said(await late.send("POST", "/app/v1/pair", { body: big, unsigned: true }))).toEqual(unsigned(413, "body_too_large"));
    for (const [who, target, body] of [
      [late, "/app/v1/pair", big],
      [phone, "/app/v1/search", { q: "x".repeat(65 * 1024) }],
    ] as const) {
      expect({ target, ...(await raw(port, chunked(who, "POST", target, body))) }).toMatchObject({
        target,
        text: expect.stringContaining("HTTP/1.1 413 "),
        closed: true,
      });
    }
    // It was the size and not the chunks.
    expect((await raw(port, chunked(phone, "POST", "/app/v1/search", { q: "x" }))).text).toStartWith("HTTP/1.1 200 ");
    expect((await late.pair(link)).status).toBe(200);
  });

  test("a declared length over 64 KiB is refused before a byte of the body arrives", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { link, port } = await openPairing(s.door);
    const late = phoneFor(port, "Late");
    for (const { bytes, headBytes } of [
      late.prepare("POST", "/app/v1/pair", { body: { ...late.pairRequest(link), pad: "x".repeat(70_000) } }),
      phone.prepare("POST", "/app/v1/search", { body: { q: "x".repeat(70_000) } }),
    ]) {
      const answer = await raw(port, bytes.subarray(0, headBytes));
      expect({ status: answer.text.split("\r\n")[0], closed: answer.closed }).toEqual({
        status: "HTTP/1.1 413 Payload Too Large",
        closed: true,
      });
    }
  });

  test("a pairing whose body is too slow gets 408 and is cut", async () => {
    const s = setup({ requestTimeoutMs: 200 });
    const { link, port } = await openPairing(s.door);
    const phone = phoneFor(port);
    const { bytes, headBytes } = phone.prepare("POST", "/app/v1/pair", { body: phone.pairRequest(link) });
    const answer = await raw(port, bytes.subarray(0, headBytes + 9));
    expect(answer.text.split("\r\n")[0]).toContain("408");
    expect(answer.text).toContain("request_timeout");
    expect(answer.closed).toBe(true);
  });

  test("an unsigned refusal before the body is read closes the connection, so the rest cannot trickle in for ever", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    // A body announced at 1000 bytes of which one arrives; the client never sends the rest.
    const headers = { "content-length": "1000" };
    for (const { answered, request } of [
      { answered: ["401", "unauthorized"], request: phone.prepare("POST", "/app/v1/challenge", { auth: false, headers }) },
      { answered: ["421", "host_refused"], request: phone.prepare("POST", "/app/v1/challenge", { headers: { ...headers, host: "evil.example" } }) },
      { answered: ["403", "pairing_invalid"], request: phone.prepare("POST", "/app/v1/pair", { fields: { deviceId: crypto.randomUUID() }, headers }) },
      // A GET that carries a body at all.
      { answered: ["400", "invalid_request"], request: phone.prepare("GET", "/app/v1/machine", { headers }) },
    ]) {
      const { text, closed } = await raw(port, Buffer.concat([request.bytes, Buffer.from("{")]));
      const code = /"code":"(\w+)"/.exec(text)?.[1];
      expect({ answered: [text.split(" ")[1], code], closed }).toEqual({ answered, closed: true });
    }
    // A refusal of a request without a body keeps its connection: nothing more is coming.
    const kept = new Connection(phone.baseUrl);
    cleanups.push(() => kept.close());
    for (let i = 0; i < 2; i += 1) {
      const answer = await kept.ask(phone.prepare("GET", "/app/v1/nothing", { auth: false }));
      answer.read(() => {});
      expect({ status: answer.status, whole: await answer.ended, kept: kept.finish() }).toEqual({ status: 401, whole: true, kept: true });
    }
  });

  test("a signed refusal goes out when the time for its body is over, and closes the connection too", async () => {
    const s = setup();
    const paired = await pairedPhone(s);
    const port = (await reopened(s, { provenTimeoutMs: 300 })).port as number;
    const phone = paired.at(`http://127.0.0.1:${port}`);
    // It learns the new door with its first request.
    expect((await phone.machine()).status).toBe(200);
    const late = { time: String(Date.now() - 120_000) };
    const { bytes, headBytes } = phone.prepare("POST", "/app/v1/search", { body: { q: "x".repeat(1000) }, fields: late });
    const { text, closed } = await raw(port, bytes.subarray(0, headBytes + 1));
    expect({ status: text.split("\r\n")[0], closed }).toEqual({ status: "HTTP/1.1 401 Unauthorized", closed: true });
    expect(text.toLowerCase()).toContain("\r\nmonad-proof: ");
  });

  test("no header but the proof's changes what a request does, the content type neither", async () => {
    const s = setup();
    const { link, port } = await openPairing(s.door);
    const phone = phoneFor(port);
    expect((await phone.pair(link, {}, { headers: { "content-type": "text/plain" } })).status).toBe(200);
    await phone.collect();
    s.door.pairings.confirm(link.pairingId, phone.digits());
    await phone.collect();
    const plain = await phone.machine();
    const headers = { "last-event-id": "7", "if-match": "x", accept: "text/html", "accept-encoding": "gzip, br" };
    const same = await phone.machine({ headers });
    expect({ json: same.json, names: Object.keys(same.headers).sort() }).toEqual({ json: plain.json, names: Object.keys(plain.headers).sort() });
    expect((await phone.send("POST", "/app/v1/search", { body: { q: "x" }, headers: { "content-type": null } })).status).toBe(200);
  });
});

describe("streams and revocation", () => {
  test("a stream says hello, then a sign of life at every interval", async () => {
    const s = setup({ keepaliveMs: 50 });
    const phone = await pairedPhone(s);
    const stream = await phone.openStream();
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    await waitFor(() => stream.text().split(": keepalive\n\n").length > 2, "two signs of life");
    const hello = stream.text().split("\n\n")[0] as string;
    expect(hello.split("\n")[0]).toBe("event: hello");
    expect(JSON.parse(hello.split("\n")[1]?.slice("data: ".length) ?? "")).toEqual({
      machineId: s.machineId,
      deviceId: phone.deviceId,
    });
    stream.close();
  });

  test("revoking a device ends its open stream at once, and not another device's", async () => {
    const s = setup({ keepaliveMs: NEVER_MS });
    const phone = await pairedPhone(s, "Revoked");
    const other = await pairedPhone(s, "Kept");
    const stream = await phone.openStream();
    const otherStream = await other.openStream();
    s.door.revoke(phone.deviceId as string, "computer");
    await stream.ended;
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    expect((await other.machine()).status).toBe(200);
    expect(s.door.streams.count(other.deviceId)).toBe(1);
    otherStream.close();
  });

  test("a stream checks its device again at every sign of life", async () => {
    const s = setup({ keepaliveMs: 50 });
    const phone = await pairedPhone(s, "Revoked");
    const other = await pairedPhone(s, "Kept");
    const stream = await phone.openStream();
    const otherStream = await other.openStream();
    // A revocation the door did not see, through another handle on the same database.
    const elsewhere = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    elsewhere.revoke(phone.deviceId as string, "computer");
    elsewhere.close();
    // Every sign of life that goes out is noted here, and from now on none of them is this phone's.
    const seen = spyOn(s.door.devices, "touch");
    cleanups.push(() => seen.mockRestore());
    await stream.ended;
    await waitFor(() => seen.mock.calls.length > 1, "two signs of life of the other phone");
    expect(new Set(seen.mock.calls.map(([id]) => id))).toEqual(new Set([other.deviceId as string]));
    expect(s.door.streams.count(phone.deviceId)).toBe(0);
    otherStream.close();
  });

  test("a device holds at most two machine streams: with a third its oldest ends, also one that nobody reads, and no other phone's", async () => {
    const s = setup({ keepaliveMs: NEVER_MS });
    const phone = await pairedPhone(s);
    const other = await pairedPhone(s, "Other");
    const others = [await other.openStream(), await other.openStream()];
    const [first, second] = [await phone.openStream(), await phone.openStream()];
    // As after a change of the network: the phone hears no more of it, and what it held stays open at the computer.
    second.pause();
    const third = await phone.openStream();
    expect([third.status, s.door.streams.count(phone.deviceId)]).toEqual([200, 2]);
    await first.ended;
    const fourth = await phone.openStream();
    expect([fourth.status, s.door.streams.count(phone.deviceId), s.door.streams.count(other.deviceId)]).toEqual([200, 2, 2]);
    // The two that are left are the newest.
    s.door.revoke(phone.deviceId as string, "computer");
    await Promise.all([third.ended, fourth.ended]);
    expect([s.door.streams.count(phone.deviceId), s.door.streams.count(other.deviceId)]).toEqual([0, 2]);
    for (const stream of [first, second, ...others]) {
      stream.close();
    }
  });

  test("a device that removes itself is told so, and its key and streams end", async () => {
    const s = setup({ keepaliveMs: NEVER_MS });
    const phone = await pairedPhone(s);
    await pairedPhone(s, "Keeps the listener open");
    const stream = await phone.openStream();
    const removed = await phone.removeSelf();
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ removed: true });
    await stream.ended;
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    expect(s.door.devices.get(phone.deviceId as string)?.revokedBy).toBe("self");
    expect(s.door.devices.auditLog().map((entry) => entry.kind)).toContain("device_removed_self");
  });
});

describe("a route that declares a device signature", () => {
  const signed: AppRoute = {
    method: "POST",
    path: "/app/v1/signed-test",
    auth: "device+signature",
    // It knows one parameter, so that a signature over its query can be tried.
    query: { safeParse: (value) => ({ success: Object.keys(value as object).every((name) => name === "x"), data: value }) },
    handle: (ctx) => ctx.reply.json(200, { ok: true, device: ctx.device?.id }),
  };

  async function signedSetup() {
    const s = setup({ routes: [...APP_ROUTES, signed] });
    const phone = await pairedPhone(s, "Signer");
    const other = await pairedPhone(s, "Other");
    return { s, phone, other };
  }

  const ask = (phone: TestPhone, options: SendOptions) => phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, ...options });

  test("is served with a fresh nonce and a signature over exactly this request", async () => {
    const { phone } = await signedSetup();
    const answer = await ask(phone, { nonce: await phone.challenge() });
    expect(answer.status).toBe(200);
    expect(answer.json.device).toBe(phone.deviceId);
  });

  test("never without a signature, and never twice with one nonce", async () => {
    const { phone } = await signedSetup();
    expect(said(await ask(phone, {}))).toEqual(refused(401, "signature_invalid"));
    const nonce = await phone.challenge();
    expect((await ask(phone, { nonce })).status).toBe(200);
    // Its signature holds, so the phone is told that a new number is all that it needs.
    expect(said(await ask(phone, { nonce }))).toEqual(refused(401, "nonce_refused"));
  });

  test("refuses a signature over another path, body or query, and spends the nonce", async () => {
    const { phone } = await signedSetup();
    for (const signOverrides of [{ target: "/app/v1/challenge" }, { body: '{"a":2}' }, { target: "/app/v1/signed-test?x=1" }]) {
      const nonce = await phone.challenge();
      expect({ signOverrides, ...said(await ask(phone, { nonce, signOverrides })) }).toEqual({ signOverrides, ...refused(401, "signature_invalid") });
      expect(said(await ask(phone, { nonce }))).toEqual(refused(401, "nonce_refused"));
    }
    const query = await phone.challenge();
    const withQuery = await phone.send("POST", "/app/v1/signed-test?x=1", { body: { a: 1 }, nonce: query });
    expect(withQuery.status).toBe(200);
  });

  test("refuses a nonce of another device, and another device's key", async () => {
    const { phone, other } = await signedSetup();
    expect(said(await ask(phone, { nonce: await other.challenge() }))).toEqual(refused(401, "nonce_refused"));
    // Signed by the other phone's approval key, in a request that this phone proves.
    const nonce = await phone.challenge();
    const signature = other.signature({
      method: "POST",
      target: "/app/v1/signed-test",
      body: '{"a":1}',
      machineId: phone.link?.machineId as string,
      subjectId: phone.deviceId as string,
      nonce,
    });
    expect(said(await ask(phone, { approval: { nonce, signature } }))).toEqual(refused(401, "signature_invalid"));
  });

  test("a signature that somebody takes out of a request, or puts into one, leaves it without a proof", async () => {
    const { phone } = await signedSetup();
    const nonce = await phone.challenge();
    const { approval } = phone.prepare("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce });
    const both = { "monad-nonce": nonce, "monad-signature": approval?.signature as string };
    expect(said(await ask(phone, { headers: both, unsigned: true }))).toEqual(unsigned(401, "unauthorized"));
    const without = { "monad-nonce": null, "monad-signature": null };
    expect(said(await ask(phone, { nonce, headers: without, unsigned: true }))).toEqual(unsigned(401, "unauthorized"));
    // Neither spent the number.
    expect((await ask(phone, { approval })).status).toBe(200);
  });

  test("refuses an expired nonce", async () => {
    const s = setup({ routes: [...APP_ROUTES, signed] });
    const phone = await pairedPhone(s);
    const nonce = await phone.challenge();
    // The door's nonces live a minute; this one is made old by hand.
    const book = s.door.nonces as unknown as { open: Map<string, { expiresAt: number }> };
    (book.open.get(nonce) as { expiresAt: number }).expiresAt = Date.now() - 1;
    expect(said(await ask(phone, { nonce }))).toEqual(refused(401, "nonce_refused"));
  });
});

describe("when the listener runs", () => {
  test("only while a pairing is live, a minute longer for its end, while a device is paired, and a minute longer when the computer removed it", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = setup();
    const { door } = s;
    await door.start();
    expect(door.port).toBeUndefined();

    const cancelled = await openPairing(door);
    expect(door.port).toBe(cancelled.port);
    door.pairings.cancel(cancelled.id);
    await door.refresh();
    expect(door.port).toBe(cancelled.port);
    clock.by(PAIRING_KEPT_MS);
    await door.refresh();
    expect(door.port).toBeUndefined();

    // One that runs out says so to its phone, for that minute.
    const { id, link, port } = await openPairing(door);
    const late = phoneFor(port, "Late");
    await late.pair(link);
    await late.collect();
    clock.by(PAIRING_LIFE_MS);
    expect(said(await late.collect())).toEqual(refused(410, "pairing_expired"));
    expect(said(await late.pair(link))).toEqual(refused(410, "pairing_expired"));
    expect(door.pairings.status(id)?.state).toBe("expired");
    await door.refresh();
    expect(door.port).toBe(port);
    clock.by(PAIRING_KEPT_MS);
    await door.refresh();
    expect(door.port).toBeUndefined();

    // One that was not there when the computer removed it hears it near the end of that minute too.
    const removed = await pairedPhone(s);
    const open = door.port;
    clock.by(PAIRING_LIFE_MS + PAIRING_KEPT_MS);
    await door.refresh();
    expect(door.port).toBe(open);
    door.revoke(removed.deviceId as string, "computer");
    for (const wait of [0, PAIRING_KEPT_MS - 10_000]) {
      clock.by(wait);
      await door.refresh();
      expect(door.port).toBe(open);
      expect(said(await removed.machine())).toEqual(refused(401, "device_revoked"));
    }
    clock.by(10_000);
    await door.refresh();
    expect(door.port).toBeUndefined();

    // And one that removed itself knows it.
    const phone = await pairedPhone(s);
    expect((await phone.removeSelf()).status).toBe(200);
    await waitFor(() => door.port === undefined, "the listener to close after the last device left");
    await expect(phone.machine()).rejects.toThrow();
    expect(s.ports.map((port) => port !== undefined)).toEqual([true, false, true, false, true, false, true, false]);
    expect(s.lines.join("\n")).toContain("the app listener closed");
  });

  test("a taken port is logged, the pairing is refused with the reason, and the next one gets the freed port", async () => {
    const holder: Server = createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const taken = (holder.address() as { port: number }).port;
    const s = setup({ port: taken });
    const answer = await s.door.openPairing();
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "app_port_unavailable", error: expect.stringContaining("in use") });
    expect(s.lines.join("\n")).toContain(`port ${taken} on 127.0.0.1 is in use`);
    const last = s.door.devices.auditLog().at(-1);
    expect({ kind: last?.kind, detail: last?.detail }).toMatchObject({
      kind: "pairing_failed",
      detail: { reason: "the app listener could not start", final: true },
    });
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    // The failed one is over, so it does not stand in the way of this one.
    expect((await openPairing(s.door)).port).toBe(taken);
  });

  test("a pairing needs the public address", async () => {
    const s = setup();
    writeAppConfig({ machineId: s.machineId }, join(s.home, "app.json"));
    const answer = await s.door.openPairing();
    expect(answer).toEqual({
      status: 409,
      body: { code: "no_address", error: expect.stringContaining("monad device expose") },
    });
    expect(s.door.port).toBeUndefined();
  });

  test("a device paired earlier opens the listener at start", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const again = await reopened(s);
    expect(again.port).toBeGreaterThan(0);
    expect((await phone.at(`http://127.0.0.1:${again.port}`).machine()).status).toBe(200);
  });
});

describe("test mode", () => {
  test("takes the loopback Host, no Tailscale headers and a software key", async () => {
    const s = setup({ testMode: true });
    const { id, link, port } = await openPairing(s.door);
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, login: null });
    expect((await phone.pair(link)).status).toBe(200);
    expect((await phone.collect()).json).toEqual({ status: "waiting" });
    s.door.pairings.confirm(id, phone.digits());
    expect((await phone.collect()).json.status).toBe("paired");
    expect((await phone.machine()).status).toBe(200);
    // It signs the address of app.json all the same, and not where it connects to.
    expect(said(await phone.machine({ fields: { address: "https://monad-test.example:7443" }, unsigned: true }))).toEqual(unsigned(401, "unauthorized"));
    // No login belongs to a device that paired without one, as over the home network, so none is another's.
    expect((await phone.machine({ headers: { "tailscale-user-login": LOGIN } })).status).toBe(200);
  });

  test("without it a software key is refused", async () => {
    const s = setup();
    const { link, port } = await openPairing(s.door);
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, host: ADDRESS_HOST, login: LOGIN });
    expect(said(await phone.pair(link))).toEqual(refused(403, "software_key_refused"));
  });
});

describe("bookkeeping", () => {
  test("a stream whose phone vanished is forgotten, and so is every answered request", async () => {
    const s = setup({ keepaliveMs: NEVER_MS });
    const phone = await pairedPhone(s);
    for (let i = 0; i < 5; i += 1) {
      expect((await phone.machine()).status).toBe(200);
    }
    const stream = await phone.openStream();
    expect(s.door.connections.count(phone.deviceId)).toBe(1);
    expect(s.door.streams.count(phone.deviceId)).toBe(1);
    stream.close();
    await waitFor(() => s.door.connections.count() === 0 && s.door.streams.count() === 0, "the vanished stream to be forgotten");
  });
});

test("opted-in paired mixed projects are label-only and remain readable and stoppable after removal", async () => {
  const store = new SessionStore({ dbPath: ":memory:", mixed: true });
  const project = { id: crypto.randomUUID(), name: "Chosen folder", path: "/private/project-path", addedAt: new Date().toISOString() };
  const projectId = project.id;
  let registered = true;
  const projects = { usableById: (id: string) => registered && id === projectId ? project : undefined };
  const pending = Promise.withResolvers<{ text: string; stopReason: "end_turn" }>();
  const outgoing: unknown[] = [];
  const info = { name: "local", model: "test", backend: "native:openai-compatible/test", transport: "loopback" as const };
  const resolver = Object.assign(() => ({
    info,
    prepare: (input: unknown) => () => {
      outgoing.push(input);
      return pending.promise;
    },
  }), { list: () => [info] });
  const sessions = new MixedSessions(store, resolver, { projects });
  cleanups.push(async () => {
    pending.resolve({ text: "late text", stopReason: "end_turn" });
    await sessions.shutdown();
    store.close();
  });
  const s = setup({ testMode: true, mixed: {
    routes: createAppMixedRoutes(() => sessions, resolver.list),
    revoke: (id) => sessions.revokeDevice(id),
  } });
  const phone = await pairedPhone(s, "First", { testMode: true });
  const other = await pairedPhone(s, "Other", { testMode: true });
  const signed = async (path: string, body: unknown) => phone.send("POST", path, { body, nonce: await phone.challenge() });
  const root = "/app/v1/mixed";
  expect((await signed(root, { projectId, path: project.path })).status).toBe(400);
  expect((await signed(root, { projectId: crypto.randomUUID() })).json.error.code).toBe("project_unavailable");
  const start = await signed(root, { projectId });
  expect(start.status).toBe(201);
  const { id } = start.json;
  expect(start.json).toEqual({ id, projectId });
  const path = `${root}/${id}`;
  const summary = (await phone.send("GET", root)).json.sessions[0];
  expect(summary.project).toEqual({ id: projectId, name: project.name, available: true });
  expect((await other.send("GET", path)).status).toBe(404);
  const draft = { destination: "local", role: "drafter", text: "Send only this." };
  const preview = await signed(`${path}/preview`, draft);
  const proof = { confirmation: preview.json.confirmation, previewSha256: sha256Hex(preview.text) };
  registered = false;
  expect((await signed(`${path}/confirm`, proof)).json.error.code).toBe("project_unavailable");
  expect((await signed(`${path}/preview`, draft)).json.error.code).toBe("project_unavailable");
  expect(outgoing).toEqual([]);
  registered = true;
  const fresh = await signed(`${path}/preview`, draft);
  const accepted = await signed(`${path}/confirm`, {
    confirmation: fresh.json.confirmation, previewSha256: sha256Hex(fresh.text),
  });
  expect(accepted.status).toBe(202);
  expect(outgoing).toEqual([{ role: draft.role, instruction: draft.text }]);
  registered = false;
  const detail = await phone.send("GET", path);
  expect(detail.json.session.project).toEqual({ id: projectId, available: false });
  expect(detail.text).not.toContain(project.path);
  const attribution = { destination: draft.destination, role: draft.role, backend: info.backend };
  const running = (await phone.send("GET", root)).json.sessions[0];
  expect(running).toEqual({
    id, createdAt: summary.createdAt, project: { id: projectId, available: false },
    lastTurn: { ...attribution, outcome: "running", at: detail.json.events.at(-1).ts },
  });
  expect((await other.send("GET", root)).json.sessions).toEqual([]);
  expect((await signed(`${path}/cancel`, { promptSeq: accepted.json.promptSeq })).status).toBe(200);
  pending.resolve({ text: "late text", stopReason: "end_turn" });
  const stopped = (await phone.send("GET", path)).json.events.at(-1);
  expect(stopped.payload.stopReason).toBe("cancelled");
  const cancelled = (await phone.send("GET", root)).json.sessions[0];
  expect(cancelled.lastTurn).toEqual({ ...attribution, outcome: "cancelled", at: stopped.ts });
});

test("opted-in paired mixed sessions require signatures and isolate their transcript and cancellation", async () => {
  const mixedStore = new SessionStore({ dbPath: ":memory:", mixed: true });
  const entered = Promise.withResolvers<void>();
  let pending = Promise.withResolvers<{ text: string; stopReason: "end_turn" }>();
  const outgoing: unknown[] = [];
  const info = {
    name: "local", model: "test-model", backend: "native:openai-compatible/test-model", transport: "loopback" as const,
  };
  const resolver = Object.assign(() => ({
    info,
    prepare: (input: unknown) => () => {
      outgoing.push(input);
      entered.resolve();
      return pending.promise;
    },
  }), { list: () => [info] });
  const sessions = new MixedSessions(mixedStore, resolver);
  cleanups.push(async () => {
    pending.resolve({ text: "late text", stopReason: "end_turn" });
    await sessions.shutdown();
    mixedStore.close();
  });
  const s = setup({ testMode: true, mixed: {
    routes: createAppMixedRoutes(() => sessions, resolver.list),
    revoke: (id) => sessions.revokeDevice(id),
  } });
  const a = await pairedPhone(s, "First", { testMode: true });
  const b = await pairedPhone(s, "Second", { testMode: true });
  const auditBefore = s.door.devices.auditLog().length;
  const root = "/app/v1/mixed";
  expect((await a.machine()).json.capabilities).toContain("mixed-v1");
  const signed = async (phone: TestPhone, path: string, body: unknown) =>
    phone.send("POST", path, { body, nonce: await phone.challenge() });
  expect((await a.send("GET", `${root}/destinations`)).json).toEqual({ destinations: [info] });
  expect(said(await a.send("POST", root, { body: {} }))).toEqual(refused(401, "signature_invalid"));
  const started = await signed(a, root, {});
  expect(started.status).toBe(201);
  const path = `${root}/${started.json.id}`;
  const master = sessions.start().id;
  expect((await a.send("GET", `${root}/${master}`)).status).toBe(404);
  expect((await b.send("GET", path)).status).toBe(404);
  expect((await b.send("GET", root)).json.sessions).toEqual([]);
  expect((await a.send("GET", root)).json.sessions.map(({ id }: { id: string }) => id)).toEqual([started.json.id]);
  const device = a.deviceId!;
  for (let i = 0; i < 34; i++) sessions.start(device);
  const page = (await a.send("GET", root)).json;
  expect(page.sessions).toHaveLength(32);
  expect(page.before).toBe(page.sessions.at(-1).id);
  const more = `${root}?before=${page.before}`;
  expect((await a.send("GET", more)).json.sessions).toHaveLength(3);
  expect((await b.send("GET", more)).json.sessions).toEqual([]);
  expect((await a.send("GET", `${root}?before=invalid`)).status).toBe(400);
  const draft = { destination: "local", role: "drafter", text: "Send only this." };
  expect(said(await a.send("POST", `${path}/preview`, { body: draft }))).toEqual(refused(401, "signature_invalid"));
  expect((await signed(b, `${path}/preview`, draft)).status).toBe(404);
  const preview = await signed(a, `${path}/preview`, draft);
  expect(preview.status).toBe(200);
  expect(preview.json.outgoing).toEqual({ role: "drafter", instruction: draft.text });
  const confirmation = { confirmation: preview.json.confirmation, previewSha256: sha256Hex(preview.text) };
  expect(said(await a.send("POST", `${path}/confirm`, { body: confirmation }))).toEqual(refused(401, "signature_invalid"));
  expect((await signed(b, `${path}/confirm`, confirmation)).status).toBe(404);
  expect((await signed(a, `${path}/confirm`, { confirmation: confirmation.confirmation })).status).toBe(400);
  for (const changed of [
    { destination: { ...info, model: "a different model" } },
    { outgoing: { ...preview.json.outgoing, selectedContext: "a hidden addition" } },
    { shareTurn: 1 },
  ]) {
    const previewSha256 = sha256Hex(JSON.stringify({ ...preview.json, ...changed }));
    expect((await signed(a, `${path}/confirm`, { ...confirmation, previewSha256 })).status).toBe(400);
  }
  expect(outgoing).toEqual([]);
  const accepted = await signed(a, `${path}/confirm`, confirmation);
  expect(accepted.status).toBe(202);
  await entered.promise;
  expect((await signed(a, `${path}/confirm`, confirmation)).status).toBe(400);
  const { promptSeq } = accepted.json;
  expect((await a.send("GET", path)).json.session.activePrompt).toBe(promptSeq);
  expect(said(await a.send("POST", `${path}/cancel`, { body: { promptSeq } }))).toEqual(refused(401, "signature_invalid"));
  expect((await signed(a, `${path}/cancel`, { promptSeq: promptSeq - 1 })).status).toBe(409);
  expect((await signed(b, `${path}/cancel`, { promptSeq })).status).toBe(404);
  expect((await signed(a, `${path}/cancel`, { promptSeq })).status).toBe(200);
  const sessionId = started.json.id;
  const expectedAudit = [
    { kind: "session_started", deviceId: device, detail: { sessionId, mixed: true } },
    { kind: "prompt_sent", deviceId: device, detail: { sessionId, mixed: true, promptSeq } },
    { kind: "session_cancelled", deviceId: device, detail: { sessionId, mixed: true, promptSeq } },
  ];
  const writes = s.door.devices.auditLog().slice(auditBefore).map(({ kind, deviceId, detail }) => ({ kind, deviceId, detail }));
  expect(writes.length).toBe(expectedAudit.length);
  for (const [index, entry] of expectedAudit.entries()) {
    // Compare exact fields without rendering unexpected audit data on failure.
    expect(isDeepStrictEqual(writes[index], entry), `audit entry for ${entry.kind}`).toBe(true);
  }
  pending.resolve({ text: "late text", stopReason: "end_turn" });
  const completed = await a.send("GET", path);
  expect(completed.json.session.status).toBe("idle");
  expect(completed.json.events.at(-1).payload.stopReason).toBe("cancelled");
  expect(completed.text).not.toContain("late text");
  expect(outgoing).toHaveLength(1);
  expect((await a.send("GET", `${path}?before=${promptSeq}`)).json.events).toHaveLength(1);
  const delta = await a.send("GET", `${path}?after=${promptSeq}`);
  expect(delta.json.events).toEqual(completed.json.events.slice(-1));
  expect((await b.send("GET", `${path}?after=${promptSeq}`)).status).toBe(404);
  expect((await a.send("GET", `${path}?after=${promptSeq}&before=100`)).status).toBe(400);
  expect((await a.send("GET", `${path}?after=0`)).status).toBe(400);
  expect((await a.send("GET", `${path}?after=${delta.json.events[0].seq}`)).json.events).toEqual([]);
  expect((await a.send("GET", "/app/v1/sessions")).json.sessions).toEqual([]);
  // A different handle can revoke a device without calling this door's in-memory revoke hook.
  pending = Promise.withResolvers<{ text: string; stopReason: "end_turn" }>();
  const other = await signed(b, root, {});
  const otherPath = `${root}/${other.json.id}`;
  const otherPreview = await signed(b, `${otherPath}/preview`, draft);
  expect((await signed(b, `${otherPath}/confirm`, {
    confirmation: otherPreview.json.confirmation, previewSha256: sha256Hex(otherPreview.text),
  })).status).toBe(202);
  await waitFor(() => outgoing.length === 2, "the second phone's provider call");
  const devices = new DeviceStore({ dbPath: join(s.home, "monad.db") });
  try {
    devices.revoke(b.deviceId!, "computer");
  } finally {
    devices.close();
  }
  pending.resolve({ text: "late after revocation", stopReason: "end_turn" });
  await waitFor(() => sessions.show(other.json.id).session.status === "idle", "the revoked turn to settle");
  const terminal = sessions.show(other.json.id).events.at(-1)!;
  expect(terminal.payload).toMatchObject({ stopReason: "cancelled" });
  expect(JSON.stringify(terminal)).not.toContain("late after revocation");
  expect(() => sessions.preview(other.json.id, { ...draft, shareTurn: terminal.seq })).toThrow("successful answer");
  const stale = await signed(a, `${path}/preview`, draft);
  expect(stale.status).toBe(200);
  const staleProof = { confirmation: stale.json.confirmation, previewSha256: sha256Hex(stale.text) };
  // Keep one other paired phone so the listener is still up after revocation.
  await pairedPhone(s, "Third", { testMode: true });
  s.door.revoke(device, "computer");
  expect(said(await a.send("GET", path))).toEqual(refused(401, "device_revoked"));
  expect(() => sessions.confirmForDevice(started.json.id, staleProof, { id: device, isCurrent: () => false })).toThrow("missing");
  expect(outgoing).toHaveLength(2);
});

test("a confirmed mixed turn whose audit cannot be written starts nothing", async () => {
  const store = new SessionStore({ dbPath: ":memory:", mixed: true });
  let calls = 0;
  const info = { name: "local", model: "test", backend: "native:openai-compatible/test", transport: "loopback" as const };
  const resolver = Object.assign(() => ({
    info,
    prepare: () => async () => {
      calls += 1;
      return { text: "an answer", stopReason: "end_turn" as const };
    },
  }), { list: () => [info] });
  const sessions = new MixedSessions(store, resolver);
  cleanups.push(async () => {
    await sessions.shutdown();
    store.close();
  });
  const s = setup({ testMode: true, mixed: {
    routes: createAppMixedRoutes(() => sessions, resolver.list),
    revoke: (id) => sessions.revokeDevice(id),
  } });
  const phone = await pairedPhone(s, "Phone", { testMode: true });
  const signed = async (path: string, body: unknown) => phone.send("POST", path, { body, nonce: await phone.challenge() });
  const { id } = (await signed("/app/v1/mixed", {})).json;
  const path = `/app/v1/mixed/${id}`;
  const confirm = async () => {
    const preview = await signed(`${path}/preview`, { destination: "local", role: "drafter", text: "Send only this." });
    expect(preview.status).toBe(200);
    return signed(`${path}/confirm`, { confirmation: preview.json.confirmation, previewSha256: sha256Hex(preview.text) });
  };
  expect((await confirm()).status).toBe(202);
  await waitFor(() => sessions.show(id).session.status === "idle", "the confirmed turn to settle");
  expect((await phone.send("GET", path)).json.events.at(-1).payload).toMatchObject({ stopReason: "end_turn", text: "an answer" });
  expect(calls).toBe(1);

  // The mixed store had taken the prompt durably by then.
  const audit = spyOn(s.door.devices, "audit").mockImplementation(() => { throw new Error("fixture audit unavailable"); });
  try {
    const failed = await confirm();
    expect(said(failed)).toEqual(refused(500, "internal"));
    expect(failed.text).not.toContain("fixture audit unavailable");
  } finally {
    audit.mockRestore();
  }
  await waitFor(() => sessions.show(id).session.status === "idle", "the unaudited prompt to settle");
  expect(sessions.show(id).events.at(-1)?.payload).toMatchObject({ stopReason: "cancelled" });
  expect(calls).toBe(1);
});
