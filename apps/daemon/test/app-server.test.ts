import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceStore, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parsePairingLink } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { sendJson } from "../src/app/http.ts";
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
  options: { testMode?: boolean; keepaliveMs?: number; requestTimeoutMs?: number; routes?: AppRoute[]; port?: number } = {},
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
  test("exactly eighteen routes, each with the authentication it declares", () => {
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

  test("a device revoked elsewhere while its body arrives is refused once the body is there", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const socket = connect(s.door.port as number, "127.0.0.1");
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
    await waitFor(() => s.door.connections.count(phone.deviceId) === 1, "the request to be in flight");
    // Through another handle on the same database, so the door does not end the request itself.
    const other = new DeviceStore({ dbPath: join(s.home, "monad.db") });
    other.revoke(phone.deviceId as string, "computer");
    other.close();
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
    handle: (ctx) => sendJson(ctx.res, 200, { ok: true, device: ctx.device?.id }),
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
