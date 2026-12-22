import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DeviceStore, mintDeviceToken, MixedSessions, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parsePairingLink, sha256Hex } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { createAppMixedRoutes } from "../src/app/mixed.ts";
import { APP_ROUTES, type AppRoute } from "../src/app/routes.ts";
import { TestPhone } from "./fixtures/test-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * The app listener in this process, on a real socket: the order of its checks, what exists on it, its limits,
 * its streams and when it runs at all (decision record 0014). The same door runs inside monadd in
 * app-door.test.ts.
 */

const ADDRESS = "https://machine.example.ts.net:7443";
const ADDRESS_HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

interface Setup {
  door: AppDoor;
  home: string;
  machineId: string;
  lines: string[];
  ports: Array<number | undefined>;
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
  });
  cleanups.push(async () => {
    await door.close();
    sessions.store.close();
    await removeDir(home);
  });
  return { door, home, machineId, lines, ports };
}

async function openPairing(door: AppDoor): Promise<OpenPairingResponse> {
  const answer = await door.openPairing();
  if (answer.status !== 201) {
    throw new Error(`pairing not opened: ${JSON.stringify(answer.body)}`);
  }
  return answer.body as OpenPairingResponse;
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

/** Pairs a phone the whole way and returns it with its token. */
async function pairedPhone(s: Setup, name = "Phone", options: { testMode?: boolean } = {}): Promise<TestPhone> {
  const opened = await openPairing(s.door);
  const phone = phoneFor(opened.appPort, name, options);
  const link = parsePairingLink(opened.link);
  if (!link) {
    throw new Error("unreadable link");
  }
  expect((await phone.pair(link)).status).toBe(200);
  expect(s.door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  const collected = await phone.collectToken();
  expect(collected.json?.status).toBe("paired");
  return phone;
}

/** Writes raw bytes to the listener and gives back what came before the socket closed or `waitMs` passed. */
function raw(port: number, text: string, waitMs = 3000): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    let received = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ text: received, closed: false });
    }, waitMs);
    socket.on("data", (chunk) => {
      received += chunk;
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve({ text: received, closed: true });
    });
    socket.on("error", () => {});
  });
}

describe("what exists on the app listener", () => {
  test("exactly twenty routes, each with the authentication it declares", () => {
    expect(APP_ROUTES.map(({ method, path, auth }) => `${method} ${path} ${auth}`)).toEqual([
      "POST /app/v1/pair pairing",
      "POST /app/v1/pair/token pairing+signature",
      "POST /app/v1/challenge device",
      "GET /app/v1/machine device",
      "GET /app/v1/stream device",
      "DELETE /app/v1/device device",
      "GET /app/v1/sessions device",
      "GET /app/v1/sessions/:id device",
      "PATCH /app/v1/sessions/:id device",
      "GET /app/v1/sessions/:id/events device",
      "GET /app/v1/search device",
      "GET /app/v1/projects device",
      "POST /app/v1/sessions device+signature",
      "POST /app/v1/sessions/:id/prompt device+signature-in-fix",
      "GET /app/v1/sessions/:id/queue device",
      "DELETE /app/v1/sessions/:id/queue/:promptId device",
      "POST /app/v1/sessions/:id/cancel device",
      "POST /app/v1/sessions/:id/close device",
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
      ["GET", "/app/v1/machine/"],
      ["GET", "/app/v1/MACHINE"],
      ["GET", "/app/v1/%6Dachine"],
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
      ["POST", "/app/v1/projects"],
      ["POST", "/v1/projects"],
      ["GET", `/app/v1/sessions/${Bun.randomUUIDv7()}/prompt`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue/a.b`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}/queue/a%2Fb`],
      ["GET", "/app/v1/sessions/"],
      ["GET", `/app/v1/sessions/${Bun.randomUUIDv7()}/other`],
      ["DELETE", `/app/v1/sessions/${Bun.randomUUIDv7()}`],
      ["GET", "/"],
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
    expect((await phone.machine()).status).toBe(200);
  });

  test("targets a client would tidy up have no route either", async () => {
    // node:http and Bun's client collapse "//", so these go out as raw bytes.
    const s = setup();
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    for (const target of [`http://${ADDRESS_HOST}/app/v1/machine`, "//app/v1/machine", "/app//v1/machine", "/app/v1/./machine", "/app/v1/x/../machine"]) {
      const answer = await raw(
        port,
        `GET ${target} HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\nConnection: close\r\n\r\n`,
      );
      expect({ target, status: answer.text.split("\r\n")[0] }).toEqual({ target, status: expect.stringContaining("404") });
    }
  });

  test("the pairing routes exist only while a pairing is live", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const opened = await openPairing(s.door);
    const link = parsePairingLink(opened.link);
    s.door.pairings.cancel(opened.id);
    const late = phoneFor(s.door.port as number, "Late");
    const asked = await late.pair(link as NonNullable<typeof link>);
    expect(asked.status).toBe(404);
    expect((await phone.send("POST", "/app/v1/pair/token", { body: {} })).status).toBe(404);
  });

  test("a refusal arrives, also when the body it did not wait for is still on its way", async () => {
    const s = setup();
    await openPairing(s.door);
    const url = `http://127.0.0.1:${s.door.port as number}/app/v1/nothing`;
    const headers = { Host: ADDRESS_HOST, "Tailscale-User-Login": LOGIN };
    const body = "x".repeat(40_000);
    for (let i = 0; i < 40; i += 1) {
      expect((await fetch(url, { method: "POST", headers, body })).status).toBe(404);
    }
  });

  test("the machine's answer: id, name, platform, version and what it can do; nothing else", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const answer = await phone.machine();
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.json).sort()).toEqual(["backends", "capabilities", "id", "name", "platform", "version"]);
    expect(answer.json).toMatchObject({ id: s.machineId, platform: process.platform, version: "0.0.0-test" });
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
      const response = await phone.machine();
      expect({ host, status: response.status, code: response.json?.error?.code }).toEqual({
        host,
        status: 421,
        code: "host_refused",
      });
    }
  });

  test("browser headers and Funnel are refused, even with a valid token", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    expect((await phone.machine({ headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await phone.machine({ headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await phone.machine({ headers: { "tailscale-funnel-request": "?1" } })).json.error.code).toBe("funnel_refused");
  });

  test("a missing Tailscale login is refused, and another one than at pairing looks like no token", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    expect((await phone.machine({ headers: { "tailscale-user-login": null } })).json.error.code).toBe("login_refused");
    const foreign = await phone.machine({ headers: { "tailscale-user-login": "someone-else@example.com" } });
    expect(foreign.status).toBe(401);
    expect(foreign.json).toEqual((await phone.machine({ auth: false })).json);
  });

  test("unknown, malformed and revoked tokens all get the same answer", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    await pairedPhone(s, "Keeps the listener open");
    const token = phone.token as string;
    const answers = [];
    for (const header of [
      undefined,
      "Bearer ",
      "Bearer x",
      `Basic ${token}`,
      `Bearer ${token.slice(0, -2)}AA`,
      `Bearer mnd_${Bun.randomUUIDv7()}_${"A".repeat(43)}`,
    ]) {
      const response = await phone.machine({ auth: false, headers: header === undefined ? {} : { authorization: header } });
      answers.push({ status: response.status, json: response.json });
    }
    s.door.revoke(phone.deviceId as string, "computer");
    const revoked = await phone.machine();
    answers.push({ status: revoked.status, json: revoked.json });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]?.status).toBe(401);
  });

  test("a request that asks to switch protocols, or for a tunnel, is cut at once and reaches nothing", async () => {
    // node:http hands these to the "upgrade" and "connect" events, which the request handler never sees.
    const s = setup();
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    const before = s.door.devices.auditLog().length;
    for (const request of [
      `GET /app/v1/stream HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      "GET /app/v1/stream HTTP/1.1\r\nHost: evil.example\r\nOrigin: https://evil.example\r\nTailscale-Funnel-Request: ?1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      `CONNECT ${ADDRESS_HOST} HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\n\r\n`,
    ]) {
      const started = Date.now();
      const answer = await raw(port, request, 3000);
      expect({ request: request.split("\r\n")[0], closed: answer.closed, text: answer.text }).toEqual({
        request: request.split("\r\n")[0],
        closed: true,
        text: "",
      });
      expect(Date.now() - started).toBeLessThan(2000);
    }
    expect(s.door.streams.count(phone.deviceId)).toBe(0);
    expect(s.door.devices.auditLog()).toHaveLength(before);
    expect((await phone.machine()).status).toBe(200);
  });

  test("after ten failed authentications in a minute the failing ones wait, and a valid token is still served", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await phone.machine({ auth: false, headers: { authorization: `Bearer wrong-${i}` } })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429, 429]);
    const waiting = await phone.machine({ auth: false });
    expect(Number(waiting.headers["retry-after"])).toBeGreaterThan(0);
    expect((await phone.machine()).status).toBe(200);
    expect(s.door.devices.auditLog().filter((entry) => entry.kind === "auth_failures")).toHaveLength(1);
  });
});

describe("limits", () => {
  test("a body over 64 KiB is refused, also when it does not say its length", async () => {
    const s = setup();
    const opened = await openPairing(s.door);
    const phone = phoneFor(opened.appPort);
    const big = JSON.stringify({ pad: "x".repeat(65 * 1024) });
    const declared = await phone.send("POST", "/app/v1/pair", { body: big, headers: { "content-type": "application/json" } });
    expect({ status: declared.status, code: declared.json?.error?.code }).toEqual({ status: 413, code: "body_too_large" });
    const chunked = await raw(
      opened.appPort,
      `POST /app/v1/pair HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${(70 * 1024).toString(16)}\r\n${"x".repeat(70 * 1024)}\r\n0\r\n\r\n`,
    );
    expect(chunked.text.split("\r\n")[0]).toContain("413");
  });

  test("a declared length over 64 KiB is refused before a byte of the body arrives", async () => {
    const s = setup();
    const opened = await openPairing(s.door);
    const started = Date.now();
    const answer = await raw(
      opened.appPort,
      `POST /app/v1/pair HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nContent-Type: application/json\r\nContent-Length: 70000\r\n\r\n`,
    );
    expect({ status: answer.text.split("\r\n")[0], closed: answer.closed }).toEqual({
      status: "HTTP/1.1 413 Payload Too Large",
      closed: true,
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a request whose body is too slow gets 408 and is cut", async () => {
    const s = setup({ requestTimeoutMs: 200 });
    const opened = await openPairing(s.door);
    const started = Date.now();
    const answer = await raw(
      opened.appPort,
      `POST /app/v1/pair HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"pairing`,
    );
    expect(answer.text.split("\r\n")[0]).toContain("408");
    expect(answer.text).toContain("request_timeout");
    expect(answer.closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("a refusal before the body is read closes the connection, so the rest cannot trickle in for ever", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    const cases = [
      { status: "401", head: `POST /app/v1/challenge HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}` },
      { status: "421", head: `POST /app/v1/challenge HTTP/1.1\r\nHost: evil.example\r\nTailscale-User-Login: ${LOGIN}` },
      {
        status: "404",
        head: `POST /app/v1/nothing HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}`,
      },
      {
        status: "400",
        head: `GET /app/v1/machine HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}`,
      },
    ];
    for (const { status, head } of cases) {
      const started = Date.now();
      // A body announced at 1000 bytes of which one arrives; the client never sends the rest.
      const answer = await raw(port, `${head}\r\nContent-Length: 1000\r\n\r\n{`, 3000);
      expect({ head, status: answer.text.split("\r\n")[0]?.split(" ")[1], closed: answer.closed }).toEqual({
        head,
        status,
        closed: true,
      });
      expect(Date.now() - started).toBeLessThan(2000);
    }
    // A refusal of a request without a body keeps its connection: nothing more is coming.
    const kept = await raw(port, `GET /app/v1/nothing HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\n\r\n`, 500);
    expect({ status: kept.text.split("\r\n")[0], closed: kept.closed }).toEqual({ status: "HTTP/1.1 404 Not Found", closed: false });
  });

  test("a GET that carries a body is refused", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const answer = await raw(
      s.door.port as number,
      `GET /app/v1/machine HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    expect(answer.text.split("\r\n")[0]).toContain("400");
    expect(answer.text).toContain("invalid_request");
  });

  test("a JSON body needs its content type", async () => {
    const s = setup();
    const opened = await openPairing(s.door);
    const phone = phoneFor(opened.appPort);
    const link = parsePairingLink(opened.link);
    const body = JSON.stringify({ pairingId: link?.pairingId, secret: link?.secret, name: "P", publicKey: phone.publicKey, keyKind: "secure-enclave" });
    const plain = await phone.send("POST", "/app/v1/pair", { body, headers: { "content-type": "text/plain" } });
    expect(plain.json.error.code).toBe("invalid_request");
  });
});

describe("streams and revocation", () => {
  test("a stream says hello, then a sign of life at every interval", async () => {
    const s = setup({ keepaliveMs: 50 });
    const phone = await pairedPhone(s);
    const stream = await phone.openStream();
    expect(stream.status).toBe(200);
    await waitFor(() => stream.text().includes(": keepalive"), "a sign of life");
    const hello = stream.text().split("\n\n")[0] as string;
    expect(hello.split("\n")[0]).toBe("event: hello");
    expect(JSON.parse(hello.split("\n")[1]?.slice("data: ".length) ?? "")).toEqual({
      machineId: s.machineId,
      deviceId: phone.deviceId,
    });
    stream.close();
  });

  test("revoking a device ends its open stream at once, and not another device's", async () => {
    const s = setup({ keepaliveMs: 60_000 });
    const phone = await pairedPhone(s, "Revoked");
    const other = await pairedPhone(s, "Kept");
    const stream = await phone.openStream();
    const otherStream = await other.openStream();
    const started = Date.now();
    s.door.revoke(phone.deviceId as string, "computer");
    await stream.ended;
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await phone.machine()).status).toBe(401);
    expect((await other.machine()).status).toBe(200);
    expect(s.door.streams.count(other.deviceId)).toBe(1);
    otherStream.close();
  });

  test("a stream checks its device again at every sign of life", async () => {
    // Long enough that a busy machine gets the revocation in before the first one.
    const s = setup({ keepaliveMs: 1000 });
    const phone = await pairedPhone(s);
    const stream = await phone.openStream();
    // A revocation the door did not see, through another handle on the same database.
    const other = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    other.revoke(phone.deviceId as string, "computer");
    other.close();
    await stream.ended;
    expect(stream.text()).not.toContain(": keepalive");
  });

  test("a token replaced through another handle closes only the stream using the old credential", async () => {
    const s = setup({ keepaliveMs: 500 });
    const phone = await pairedPhone(s);
    const deviceId = phone.deviceId!;
    const stale = await phone.openStream();
    const replacement = mintDeviceToken(deviceId);
    const other = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    try {
      expect(other.replaceToken(deviceId, replacement.tokenHash)).toBe(true);
    } finally {
      other.close();
    }
    phone.token = replacement.token;
    const fresh = await phone.openStream();
    try {
      await waitFor(() => fresh.text().includes(": keepalive"), "the fresh stream's first keepalive");
      expect(s.door.streams.count(deviceId)).toBe(1);
      await stale.ended;
      expect(stale.text().includes(": keepalive")).toBe(false);
      expect((await phone.machine()).status).toBe(200);
    } finally {
      stale.close();
      fresh.close();
    }
  });

  test("a request in flight from a device that is revoked is refused", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    await pairedPhone(s, "Keeps the listener open");
    const port = s.door.port as number;
    const pending = raw(
      port,
      `POST /app/v1/challenge HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\nContent-Length: 10\r\n\r\n{`,
    );
    await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the request to be in flight");
    s.door.revoke(phone.deviceId as string, "computer");
    const answer = await pending;
    expect(answer.text.split("\r\n")[0]).toContain("401");
    expect(answer.closed).toBe(true);
  });

  test.each(["revocation", "token replacement"] as const)("a device request in flight during %s elsewhere is refused once its body arrives", async (change) => {
    const s = setup();
    const phone = await pairedPhone(s);
    const deviceId = phone.deviceId!;
    const socket = connect(s.door.port as number, "127.0.0.1");
    cleanups.push(() => { socket.destroy(); });
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("error", () => {});
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(
      `POST /app/v1/challenge HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{`,
    );
    await waitFor(() => s.door.connections.count(deviceId) === 1, "the request to be in flight");
    // Through another handle on the same database, so the door does not end the request itself.
    const other = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    try {
      if (change === "revocation") {
        other.revoke(deviceId, "computer");
      } else {
        expect(other.replaceToken(deviceId, mintDeviceToken(deviceId).tokenHash)).toBe(true);
      }
    } finally {
      other.close();
    }
    socket.write("}");
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    socket.destroy();
    expect(text.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
  });

  test("a device holds at most two machine streams; a third is refused and the two stay", async () => {
    const s = setup({ keepaliveMs: 60_000 });
    const phone = await pairedPhone(s);
    const streams = [await phone.openStream(), await phone.openStream()];
    const third = await phone.send("GET", "/app/v1/stream");
    expect({ status: third.status, code: third.json?.error?.code }).toEqual({ status: 429, code: "too_many_streams" });
    expect(s.door.streams.count(phone.deviceId)).toBe(2);
    streams[0]?.close();
    await waitFor(() => s.door.streams.count(phone.deviceId) === 1, "the closed stream to be forgotten");
    const again = await phone.openStream();
    expect(again.status).toBe(200);
    for (const stream of [...streams, again]) {
      stream.close();
    }
  });

  test("a device that removes itself is told so, and its token and streams end", async () => {
    const s = setup({ keepaliveMs: 60_000 });
    const phone = await pairedPhone(s);
    const stream = await phone.openStream();
    const removed = await phone.removeSelf();
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ removed: true });
    await stream.ended;
    expect(s.door.devices.get(phone.deviceId as string)?.revokedBy).toBe("self");
    expect(s.door.devices.auditLog().map((entry) => entry.kind)).toContain("device_removed_self");
  });
});

describe("the one repeat of the token", () => {
  test("replaces the first token and ends what it opened", async () => {
    const s = setup({ keepaliveMs: 50 });
    const phone = await pairedPhone(s);
    const first = phone.token as string;
    const stream = await phone.openStream();
    // The answer with the token was lost: the same key asks again within the pairing's life.
    expect((await phone.pair(phone.link as NonNullable<typeof phone.link>)).status).toBe(200);
    const again = await phone.collectToken();
    expect(again.json).toMatchObject({ status: "paired", deviceId: phone.deviceId });
    expect(phone.token).not.toBe(first);
    await stream.ended;
    expect((await phone.machine()).status).toBe(200);
    expect((await phone.machine({ auth: false, headers: { authorization: `Bearer ${first}` } })).status).toBe(401);
    // Once only.
    expect((await phone.pair(phone.link as NonNullable<typeof phone.link>)).status).toBe(200);
    expect((await phone.collectToken()).json.error.code).toBe("pairing_used");
    // Signs of life went on for nobody: the stream stopped writing when it ended.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(s.door.streams.count(phone.deviceId)).toBe(0);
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

  test("is served with a fresh nonce and a signature over exactly this request", async () => {
    const { phone } = await signedSetup();
    const nonce = await phone.challenge();
    const answer = await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce });
    expect(answer.status).toBe(200);
    expect(answer.json.device).toBe(phone.deviceId);
  });

  test("never without a signature, and never twice with one nonce", async () => {
    const { phone } = await signedSetup();
    expect((await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 } })).status).toBe(401);
    const nonce = await phone.challenge();
    expect((await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce })).status).toBe(200);
    const replay = await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce });
    expect({ status: replay.status, code: replay.json.error.code }).toEqual({ status: 401, code: "signature_invalid" });
  });

  test("refuses a signature over another path, body or query, and spends the nonce", async () => {
    const { phone } = await signedSetup();
    for (const signOverrides of [{ target: "/app/v1/challenge" }, { body: '{"a":2}' }, { target: "/app/v1/signed-test?x=1" }]) {
      const nonce = await phone.challenge();
      const wrong = await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce, signOverrides });
      expect({ signOverrides, status: wrong.status }).toEqual({ signOverrides, status: 401 });
      expect((await phone.send("POST", "/app/v1/signed-test", { body: { a: 1 }, nonce })).status).toBe(401);
    }
    const query = await phone.challenge();
    const withQuery = await phone.send("POST", "/app/v1/signed-test?x=1", { body: { a: 1 }, nonce: query });
    expect(withQuery.status).toBe(200);
  });

  test("refuses a nonce of another device, and another device's key", async () => {
    const { phone, other } = await signedSetup();
    const othersNonce = await other.challenge();
    expect((await phone.send("POST", "/app/v1/signed-test", { body: {}, nonce: othersNonce })).status).toBe(401);
    // Signed by the other phone's key under this phone's token.
    const nonce = await phone.challenge();
    const forged = await phone.send("POST", "/app/v1/signed-test", {
      body: {},
      nonce,
      headers: {
        "monad-signature": other.signature({
          method: "POST",
          target: "/app/v1/signed-test",
          body: "{}",
          machineId: phone.link?.machineId as string,
          subjectId: phone.deviceId as string,
          nonce,
        }),
      },
    });
    expect(forged.status).toBe(401);
  });

  test("refuses an expired nonce", async () => {
    const s = setup({ routes: [...APP_ROUTES, signed] });
    const phone = await pairedPhone(s);
    const nonce = await phone.challenge();
    // The door's nonces live a minute; this one is made old by hand.
    const book = s.door.nonces as unknown as { open: Map<string, { expiresAt: number }> };
    (book.open.get(nonce) as { expiresAt: number }).expiresAt = Date.now() - 1;
    expect((await phone.send("POST", "/app/v1/signed-test", { body: {}, nonce })).status).toBe(401);
  });
});

describe("a route of a later milestone", () => {
  test("a handler that fails later is answered 500, and the log gets only the kind of failure", async () => {
    const later: AppRoute = {
      method: "GET",
      path: "/app/v1/later-test",
      auth: "device",
      handle: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("text that must not reach the log");
      },
    };
    const s = setup({ routes: [...APP_ROUTES, later] });
    const phone = await pairedPhone(s);
    const answer = await phone.send("GET", "/app/v1/later-test");
    expect({ status: answer.status, json: answer.json }).toEqual({
      status: 500,
      json: { error: { code: "internal", message: "Something went wrong on the computer." } },
    });
    expect(s.lines.join("\n")).toContain("an app request failed (Error)");
    expect(s.lines.join("\n")).not.toContain("must not reach");
  });
});

describe("when the listener runs", () => {
  test("only while a pairing is live or a device is paired", async () => {
    const s = setup();
    await s.door.start();
    expect(s.door.port).toBeUndefined();
    const opened = await openPairing(s.door);
    expect(s.door.port).toBe(opened.appPort);
    s.door.pairings.cancel(opened.id);
    await waitFor(() => s.door.port === undefined, "the listener to close");
    const phone = await pairedPhone(s);
    const port = s.door.port as number;
    expect(port).toBeGreaterThan(0);
    expect((await phone.removeSelf()).status).toBe(200);
    await waitFor(() => s.door.port === undefined, "the listener to close after the last device left");
    await expect(phone.machine()).rejects.toThrow();
    expect(s.ports.filter((port) => port === undefined)).toHaveLength(2);
    expect(s.lines.join("\n")).toContain("the app listener closed");
  }, 15_000); // Windows takes about 2 s to report a refused connection.

  test("it closes also when the last phone removed itself and hung up before the answer", async () => {
    let arrived = false;
    const removal: AppRoute = {
      method: "DELETE",
      path: "/app/v1/removal-test",
      auth: "device",
      handle: async ({ req, reply, device, services }) => {
        arrived = true;
        // Once the body was read, Bun shows only in this way that the phone is gone.
        await waitFor(() => req.socket.remoteAddress === undefined, "the phone to be gone");
        services.removeSelf(device as NonNullable<typeof device>, reply);
      },
    };
    const s = setup({ routes: [...APP_ROUTES, removal] });
    const phone = await pairedPhone(s);
    const socket = connect(s.door.port as number, "127.0.0.1");
    socket.write(
      `DELETE /app/v1/removal-test HTTP/1.1\r\nHost: ${ADDRESS_HOST}\r\nTailscale-User-Login: ${LOGIN}\r\nAuthorization: Bearer ${phone.token}\r\n\r\n`,
    );
    await waitFor(() => arrived, "the request");
    socket.destroy();
    await waitFor(() => s.door.port === undefined, "the listener to close");
    expect(s.door.devices.get(phone.deviceId as string)?.revokedBy).toBe("self");
  }, 30_000);

  test("a taken port is logged, the pairing is refused with the reason, and it is tried again", async () => {
    const holder: Server = createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const taken = (holder.address() as { port: number }).port;
    const s = setup({ port: taken });
    const answer = await s.door.openPairing();
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "app_port_unavailable", error: expect.stringContaining("in use") });
    expect(s.lines.join("\n")).toContain(`port ${taken} on 127.0.0.1 is in use`);
    expect(s.door.pairings.live()).toBeUndefined();
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    // Nothing needs the listener now, so nothing is tried; the next pairing gets the freed port.
    const again = await s.door.openPairing();
    expect(again.status).toBe(201);
    expect((again.body as OpenPairingResponse).appPort).toBe(taken);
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
    await s.door.close();
    const sessions = sessionsOf(s.home);
    const again = new AppDoor({
      ...sessions,
      dbPath: join(s.home, "monad.db"),
      configPath: join(s.home, "app.json"),
      port: 0,
      testMode: false,
      version: "0.0.0-test",
      log: () => {},
    });
    cleanups.push(async () => {
      await again.close();
      sessions.store.close();
    });
    await again.start();
    expect(again.port).toBeGreaterThan(0);
    const back = new TestPhone({ baseUrl: `http://127.0.0.1:${again.port}`, host: ADDRESS_HOST, login: LOGIN });
    back.token = phone.token;
    expect((await back.machine()).status).toBe(200);
  });
});

describe("test mode", () => {
  test("takes the loopback Host, no Tailscale headers and a software key", async () => {
    const s = setup({ testMode: true });
    const opened = await openPairing(s.door);
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, login: null });
    const link = parsePairingLink(opened.link);
    expect((await phone.pair(link as NonNullable<typeof link>)).status).toBe(200);
    s.door.pairings.confirm(opened.id, phone.digits());
    expect((await phone.collectToken()).json.status).toBe("paired");
    expect((await phone.machine()).status).toBe(200);
    // A device paired without a login is refused one later.
    expect((await phone.machine({ headers: { "tailscale-user-login": LOGIN } })).status).toBe(401);
  });

  test("without it a software key is refused", async () => {
    const s = setup();
    const opened = await openPairing(s.door);
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, host: ADDRESS_HOST, login: LOGIN });
    const link = parsePairingLink(opened.link);
    const answer = await phone.pair(link as NonNullable<typeof link>);
    expect({ status: answer.status, code: answer.json.error.code }).toEqual({ status: 403, code: "software_key_refused" });
  });
});

describe("bookkeeping", () => {
  test("a stream whose phone vanished is forgotten, and so is every answered request", async () => {
    const s = setup({ keepaliveMs: 60_000 });
    const phone = await pairedPhone(s);
    for (let i = 0; i < 5; i += 1) {
      expect((await phone.machine()).status).toBe(200);
    }
    const stream = await phone.openStream();
    expect(s.door.connections.count(phone.deviceId)).toBe(1);
    expect(s.door.streams.count(phone.deviceId)).toBe(1);
    stream.close();
    await waitFor(
      () => s.door.connections.count(phone.deviceId) === 0 && s.door.streams.count(phone.deviceId) === 0,
      "the vanished stream to be forgotten",
    );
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
  expect((await a.send("POST", root, { body: {} })).status).toBe(401);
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
  expect((await a.send("POST", `${path}/preview`, { body: draft })).status).toBe(401);
  expect((await signed(b, `${path}/preview`, draft)).status).toBe(404);
  const preview = await signed(a, `${path}/preview`, draft);
  expect(preview.status).toBe(200);
  expect(preview.json.outgoing).toEqual({ role: "drafter", instruction: draft.text });
  const confirmation = { confirmation: preview.json.confirmation, previewSha256: sha256Hex(preview.text) };
  expect((await a.send("POST", `${path}/confirm`, { body: confirmation })).status).toBe(401);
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
  expect((await a.send("POST", `${path}/cancel`, { body: { promptSeq } })).status).toBe(401);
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
  expect((await a.send("GET", path)).status).toBe(401);
  expect(() => sessions.confirmForDevice(started.json.id, staleProof, { id: device, isCurrent: () => false })).toThrow("missing");
  expect(outgoing).toHaveLength(2);
});

test("replacing a paired mixed device token elsewhere invalidates previews and cancels pending answers", async () => {
  const store = new SessionStore({ dbPath: ":memory:", mixed: true });
  const pending = Promise.withResolvers<{ text: string; stopReason: "end_turn" }>();
  let calls = 0;
  const info = { name: "local", model: "test", backend: "native:openai-compatible/test", transport: "loopback" as const };
  const resolver = Object.assign(() => ({
    info,
    prepare: () => async () => {
      calls += 1;
      return calls === 1 ? pending.promise : { text: "fresh result", stopReason: "end_turn" as const };
    },
  }), { list: () => [info] });
  const sessions = new MixedSessions(store, resolver);
  cleanups.push(async () => {
    pending.resolve({ text: "late after replacement", stopReason: "end_turn" });
    await sessions.shutdown();
    store.close();
  });
  const s = setup({ testMode: true, mixed: {
    routes: createAppMixedRoutes(() => sessions, resolver.list),
    revoke: (id) => sessions.revokeDevice(id),
  } });
  const phone = await pairedPhone(s, "Rotating", { testMode: true });
  const deviceId = phone.deviceId!;
  const devices = new DeviceStore({ dbPath: join(s.home, "monad.db") });
  cleanups.push(() => devices.close());
  const rotate = () => {
    const replacement = mintDeviceToken(deviceId);
    expect(devices.replaceToken(deviceId, replacement.tokenHash)).toBe(true);
    phone.token = replacement.token;
  };
  const signed = async (path: string, body: unknown) => phone.send("POST", path, { body, nonce: await phone.challenge() });
  const root = "/app/v1/mixed";
  const started = await signed(root, {});
  expect(started.status).toBe(201);
  const { id } = started.json;
  const path = `${root}/${id}`;
  const draft = { destination: "local", role: "drafter", text: "Send only this." };
  const stale = await signed(`${path}/preview`, draft);
  expect(stale.status).toBe(200);

  rotate();
  const rejected = await signed(`${path}/confirm`, {
    confirmation: stale.json.confirmation, previewSha256: sha256Hex(stale.text),
  });
  expect(rejected.status).toBe(400);
  expect(calls).toBe(0);
  const preview = await signed(`${path}/preview`, draft);
  expect(preview.status).toBe(200);
  const accepted = await signed(`${path}/confirm`, {
    confirmation: preview.json.confirmation, previewSha256: sha256Hex(preview.text),
  });
  expect(accepted.status).toBe(202);
  await waitFor(() => calls === 1, "the provider call before token replacement");

  rotate();
  pending.resolve({ text: "late after replacement", stopReason: "end_turn" });
  await waitFor(() => sessions.show(id).session.status === "idle", "the replaced device's turn to settle");
  const cancelled = await phone.send("GET", path);
  expect(cancelled.status).toBe(200);
  expect(cancelled.json.events.at(-1).payload.stopReason).toBe("cancelled");
  expect(cancelled.text).not.toContain("late after replacement");
  expect(calls).toBe(1);

  const fresh = await signed(`${path}/preview`, draft);
  expect(fresh.status).toBe(200);
  expect(calls).toBe(1);
  const confirmed = await signed(`${path}/confirm`, {
    confirmation: fresh.json.confirmation, previewSha256: sha256Hex(fresh.text),
  });
  expect(confirmed.status).toBe(202);
  await waitFor(() => sessions.show(id).session.status === "idle", "the explicitly confirmed turn to settle");
  const completed = await phone.send("GET", path);
  expect(completed.json.events.at(-1).payload).toMatchObject({ stopReason: "end_turn", text: "fresh result" });
  expect(calls).toBe(2);

  // A failed audit must not start inference even if the prompt was durably accepted by the mixed store.
  const final = await signed(`${path}/preview`, draft);
  expect(final.status).toBe(200);
  const audit = spyOn(s.door.devices, "audit").mockImplementation(() => { throw new Error("fixture audit unavailable"); });
  try {
    const failed = await signed(`${path}/confirm`, {
      confirmation: final.json.confirmation, previewSha256: sha256Hex(final.text),
    });
    expect(failed.status).toBe(500);
    expect(failed.text).not.toContain("fixture audit unavailable");
  } finally {
    audit.mockRestore();
  }
  await waitFor(() => sessions.show(id).session.status === "idle", "the unaudited prompt to settle");
  expect(sessions.show(id).events.at(-1)?.payload).toMatchObject({ stopReason: "cancelled" });
  expect(calls).toBe(2);
});
