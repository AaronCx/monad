import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceStore, readAppConfig, writeAppConfig } from "@aaroncx/engine";
import {
  type DaemonInfo,
  type OpenPairingResponse,
  type PairingLink,
  parsePairingLink,
  toBase64Url,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/test-phone.ts";
import { bootDaemon, DAEMON_MAIN, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * The door and the keys against a real monadd (decision record 0014): src/main.ts under bun, a MONAD_HOME of
 * its own, --app-port 0 and MONAD_APP_TEST=1, so the test phones reach the app listener on its loopback Host
 * with software keys. The tests run in order and share one monadd, as one phone's life with the machine.
 */

const ADDRESS = "https://monad-test.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

let home: string;
let daemon: TestDaemon;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-app-door-"));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
}, 30_000);

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  await removeDir(home);
});

async function master(method: string, path: string, options: { body?: unknown; token?: string | null; host?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers.authorization = `Bearer ${options.token ?? daemon.token}`;
  }
  if (options.host) {
    headers.host = options.host;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

function daemonInfo(): DaemonInfo {
  return JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
}

async function openPairing(): Promise<{ opened: OpenPairingResponse; link: PairingLink }> {
  const answer = await master("POST", "/v1/app/pairing");
  expect(answer.status).toBe(201);
  const link = parsePairingLink(answer.json.link);
  if (!link) {
    throw new Error("unreadable pairing link");
  }
  return { opened: answer.json as OpenPairingResponse, link };
}

function phone(name: string): TestPhone {
  const port = daemonInfo().appPort;
  if (port === undefined) {
    throw new Error("the app listener is not running");
  }
  return new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, login: LOGIN });
}

/** Whether anything accepts a connection on the port. */
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

let pairing: { opened: OpenPairingResponse; link: PairingLink };
let first: TestPhone;
let second: TestPhone;
let appPort = 0;

describe("monadd's app door", () => {
  test("starts without the app listener, and refuses a pairing until the address is set", async () => {
    expect(daemonInfo().appPort).toBeUndefined();
    const refused = await master("POST", "/v1/app/pairing");
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ code: "no_address", error: expect.stringContaining("monad device expose") });
    expect(daemonInfo().appPort).toBeUndefined();
    // What `monad device expose` will do: keep the machine id monadd made, add the address.
    const config = readAppConfig(join(home, "app.json"));
    expect(config?.machineId).toMatch(/^[0-9a-f-]{36}$/);
    writeAppConfig({ machineId: config?.machineId as string, address: ADDRESS }, join(home, "app.json"));
  });

  test("its /v1/app routes need the daemon token and a loopback Host", async () => {
    expect((await master("POST", "/v1/app/pairing", { token: null })).status).toBe(401);
    expect((await master("GET", "/v1/app/devices", { token: "0".repeat(64) })).status).toBe(401);
    expect((await master("POST", "/v1/app/pairing", { host: "monad-test.example.ts.net:7443" })).status).toBe(421);
    expect(daemonInfo().appPort).toBeUndefined();
  });

  test("opening a pairing starts the listener, and monadd.json names its port", async () => {
    pairing = await openPairing();
    appPort = pairing.opened.appPort;
    expect(daemonInfo().appPort).toBe(appPort);
    expect(pairing.link.address).toBe(ADDRESS);
    expect(pairing.link.machineId).toBe(readAppConfig(join(home, "app.json"))?.machineId as string);
    expect(await accepts(appPort)).toBe(true);
    const status = await master("GET", `/v1/app/pairing/${pairing.opened.id}`);
    expect(status.json).toMatchObject({ id: pairing.opened.id, state: "open", digitsLeft: 3 });
    expect(JSON.stringify(status.json)).not.toContain(pairing.opened.secret);
    const busy = await master("POST", "/v1/app/pairing");
    expect({ status: busy.status, code: busy.json.code }).toEqual({ status: 409, code: "pairing_open" });
  });

  test("none of the master's routes exists on the app listener", async () => {
    first = phone("First phone");
    for (const [method, path] of [
      ["POST", "/v1/app/pairing"],
      ["GET", `/v1/app/pairing/${pairing.opened.id}`],
      ["POST", `/v1/app/pairing/${pairing.opened.id}/confirm`],
      ["GET", "/v1/app/devices"],
      ["GET", "/v1/status"],
      ["POST", "/v1/shutdown"],
      ["POST", "/acp"],
    ] as const) {
      const answer = await first.send(method, path, { body: { digits: "123456" } });
      expect({ method, path, status: answer.status }).toEqual({ method, path, status: 404 });
    }
  });

  test("a wrong Host, a browser and Funnel are refused before the route", async () => {
    first.host = "evil.example:7443";
    expect((await first.pair(pairing.link)).status).toBe(421);
    first.host = `localhost:${appPort}`;
    expect((await first.pair(pairing.link)).status).toBe(421);
    first.host = `127.0.0.1:${appPort}`;
    expect((await first.send("POST", "/app/v1/pair", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await first.send("POST", "/app/v1/pair", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await first.send("POST", "/app/v1/pair", { headers: { "tailscale-funnel-request": "?1" } })).status).toBe(403);
    expect((await master("GET", `/v1/app/pairing/${pairing.opened.id}`)).json.state).toBe("open");
  });

  test("a body over 64 KiB is refused", async () => {
    const answer = await first.send("POST", "/app/v1/pair", { body: { pad: "x".repeat(65 * 1024) } });
    expect({ status: answer.status, code: answer.json?.error?.code }).toEqual({ status: 413, code: "body_too_large" });
  });

  test("two phones race for the code: one takes it, the other hears only that it is used", async () => {
    second = phone("Second phone");
    const answers = await Promise.all([first.pair(pairing.link), second.pair(pairing.link)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const loser = answers[0]?.status === 409 ? answers[0] : answers[1];
    expect(loser?.json).toEqual({
      error: { code: "pairing_used", message: "This pairing code was already used by another device." },
    });
    // The rest of the test goes on with the winner as `first`.
    if (answers[1]?.status === 200) {
      [first, second] = [second, first];
    }
    const status = await master("GET", `/v1/app/pairing/${pairing.opened.id}`);
    expect(status.json).toMatchObject({ state: "requested", phone: { name: first.name, keyKind: "software" } });
    expect(first.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("the other phone cannot take the token with its own key, even with a nonce it saw", async () => {
    const seen = first.nonce as string;
    second.link = pairing.link;
    const stolen = await second.collectToken({ nonce: seen });
    expect({ status: stolen.status, code: stolen.json.error.code }).toEqual({ status: 401, code: "signature_invalid" });
    // That nonce is spent now, for the winner too; asking again with its own key gives it a new one.
    expect((await first.collectToken({ nonce: seen })).status).toBe(401);
    expect((await first.pair(pairing.link)).status).toBe(200);
  });

  test("before the digits are typed the token request says waiting, and a replayed nonce is refused", async () => {
    const used = first.nonce as string;
    const waiting = await first.collectToken();
    expect(waiting.json).toEqual({ status: "waiting", nonce: expect.any(String) });
    expect(first.nonce).not.toBe(used);
    const replay = await first.collectToken({ nonce: used });
    expect({ status: replay.status, code: replay.json.error.code }).toEqual({ status: 401, code: "signature_invalid" });
  });

  test("a signature over another path, body or query is refused", async () => {
    for (const signOverrides of [
      { target: "/app/v1/challenge" },
      { body: JSON.stringify({ pairingId: crypto.randomUUID() }) },
      { target: "/app/v1/pair/token?again=1" },
      { machineId: crypto.randomUUID() },
    ]) {
      expect((await first.pair(pairing.link)).status).toBe(200);
      const answer = await first.collectToken({ signOverrides });
      expect({ signOverrides, status: answer.status }).toEqual({ signOverrides, status: 401 });
    }
  });

  test("the digits the phone shows confirm it on the computer, and the token goes to that key", async () => {
    expect((await master("POST", `/v1/app/pairing/${pairing.opened.id}/confirm`, { body: { digits: "12345" } })).status).toBe(400);
    const confirmed = await master("POST", `/v1/app/pairing/${pairing.opened.id}/confirm`, { body: { digits: first.digits() } });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.state).toBe("confirmed");
    expect((await first.pair(pairing.link)).status).toBe(200);
    const collected = await first.collectToken();
    expect(collected.json).toEqual({ status: "paired", deviceId: expect.any(String), token: expect.stringMatching(/^mnd_/) });
    const devices = await master("GET", "/v1/app/devices");
    expect(devices.json.devices).toEqual([
      { id: first.deviceId, name: first.name, keyKind: "software", pairedAt: expect.any(String) },
    ]);
    // monad's database holds its SHA-256, never the token.
    const store = new DeviceStore({ dbPath: join(home, "monad.db") });
    try {
      expect(store.authenticate(first.token as string)?.id).toBe(first.deviceId as string);
    } finally {
      store.close();
    }
    const dbText = readFileSync(join(home, "monad.db")).toString("latin1") + readFileSync(join(home, "monad.db-wal")).toString("latin1");
    expect(dbText).not.toContain((first.token as string).slice(-43));
  });

  test("the paired phone reads the machine, and only from the same Tailscale login", async () => {
    const machine = await first.machine();
    expect(machine.status).toBe(200);
    expect(machine.json).toMatchObject({ id: pairing.link.machineId, platform: process.platform, version: "0.1.0" });
    first.login = "someone-else@example.com";
    expect((await first.machine()).status).toBe(401);
    first.login = null;
    expect((await first.machine()).status).toBe(401);
    first.login = LOGIN;
    expect((await first.machine()).status).toBe(200);
  });

  test("a stream says hello", async () => {
    const stream = await first.openStream();
    expect(stream.status).toBe(200);
    await waitFor(() => stream.text().includes("event: hello"), "the hello event");
    expect(stream.text()).toContain(`"deviceId":"${first.deviceId}"`);
    stream.close();
  });

  test("a nonce of another device is refused, and three wrong digit entries burn a pairing", async () => {
    const next = await openPairing();
    const third = phone("Third phone");
    expect((await third.pair(next.link)).status).toBe(200);
    const othersNonce = await first.challenge();
    const answer = await third.collectToken({ nonce: othersNonce });
    expect({ status: answer.status, code: answer.json.error.code }).toEqual({ status: 401, code: "signature_invalid" });
    const wrong = third.digits() === "000000" ? "111111" : "000000";
    const tries = [];
    for (let i = 0; i < 3; i += 1) {
      tries.push(await master("POST", `/v1/app/pairing/${next.opened.id}/confirm`, { body: { digits: wrong } }));
    }
    expect(tries.map((t) => [t.status, t.json.pairing.digitsLeft])).toEqual([
      [400, 2],
      [400, 1],
      [400, 0],
    ]);
    expect(tries[2]?.json.pairing.state).toBe("failed");
    expect((await master("POST", `/v1/app/pairing/${next.opened.id}/confirm`, { body: { digits: third.digits() } })).status).toBe(409);
    // Its routes are gone; the listener stays for the paired phone.
    expect((await third.collectToken()).status).toBe(404);
    expect((await first.machine()).status).toBe(200);
  });

  test("five wrong secrets burn a pairing, and the right one comes too late", async () => {
    const next = await openPairing();
    const guesser = phone("Guesser");
    for (let i = 0; i < 5; i += 1) {
      const answer = await guesser.pair(next.link, { secret: toBase64Url(new Uint8Array(32).fill(i + 1)) });
      expect(answer.status).toBe(403);
    }
    expect((await guesser.pair(next.link)).status).toBe(404);
    expect((await master("GET", `/v1/app/pairing/${next.opened.id}`)).json).toMatchObject({ state: "failed" });
  });

  test("a cancelled pairing is gone at once", async () => {
    const next = await openPairing();
    const cancelled = await master("DELETE", `/v1/app/pairing/${next.opened.id}`);
    expect(cancelled.json.state).toBe("cancelled");
    expect((await phone("Late").pair(next.link)).status).toBe(404);
  });

  test("revoking a device ends its open stream and refuses its token; another device goes on", async () => {
    const next = await openPairing();
    second = phone("Second device");
    expect((await second.pair(next.link)).status).toBe(200);
    await master("POST", `/v1/app/pairing/${next.opened.id}/confirm`, { body: { digits: second.digits() } });
    expect((await second.collectToken()).json.status).toBe("paired");

    const stream = await first.openStream();
    await waitFor(() => stream.text().includes("event: hello"), "the hello event");
    const started = Date.now();
    const revoked = await master("DELETE", `/v1/app/devices/${first.deviceId}`);
    expect(revoked.json).toMatchObject({ removed: true, device: { id: first.deviceId } });
    await stream.ended;
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await first.machine()).status).toBe(401);
    expect((await second.machine()).status).toBe(200);
    expect((await master("DELETE", `/v1/app/devices/${first.deviceId}`)).status).toBe(404);
  });

  test("when the last device removes itself, the listener closes and monadd.json says so", async () => {
    const removed = await second.removeSelf();
    expect(removed.json).toEqual({ removed: true });
    await waitFor(() => daemonInfo().appPort === undefined, "monadd.json to drop appPort");
    expect(await accepts(appPort)).toBe(false);
    expect((await master("GET", "/v1/app/devices")).json).toEqual({ devices: [] });
    // monadd itself goes on.
    expect((await master("GET", "/v1/status")).status).toBe(200);
  }, 15_000); // Windows takes about 2 s to report a refused connection.

  test("the audit tells the story without a secret", () => {
    const store = new DeviceStore({ dbPath: join(home, "monad.db") });
    try {
      const kinds = new Set(store.auditLog(500).map((entry) => entry.kind));
      for (const kind of ["pairing_opened", "pairing_requested", "pairing_confirmed", "pairing_failed", "token_issued", "device_revoked", "device_removed_self"]) {
        expect(kinds.has(kind as never)).toBe(true);
      }
      const text = JSON.stringify(store.auditLog(500));
      expect(text).not.toContain(pairing.opened.secret);
      expect(text).not.toContain("mnd_");
    } finally {
      store.close();
    }
  });

  test("says loudly that it runs in test mode", async () => {
    daemon.proc.kill("SIGTERM");
    await daemon.proc.exited;
    expect(await new Response(daemon.proc.stderr).text()).toContain("MONAD_APP_TEST=1: TEST MODE");
  });
});

describe("monadd and the app port", () => {
  test("goes on when the port is taken, and the pairing says why", async () => {
    const holder: Server = createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const taken = (holder.address() as { port: number }).port;
    const otherHome = mkdtempSync(join(tmpdir(), "monad-app-port-"));
    const other = await bootDaemon(otherHome, { MONAD_APP_TEST: "1" }, ["--app-port", String(taken)]);
    try {
      const config = { machineId: crypto.randomUUID(), address: ADDRESS };
      writeAppConfig(config, join(otherHome, "app.json"));
      const response = await fetch(`http://127.0.0.1:${other.port}/v1/app/pairing`, {
        method: "POST",
        headers: { authorization: `Bearer ${other.token}` },
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        code: "app_port_unavailable",
        error: expect.stringContaining(`port ${taken} on 127.0.0.1 is in use`),
      });
      const status = await fetch(`http://127.0.0.1:${other.port}/v1/status`, {
        headers: { authorization: `Bearer ${other.token}` },
      });
      expect(status.status).toBe(200);
    } finally {
      other.proc.kill("SIGKILL");
      await other.proc.exited;
      await new Promise<void>((resolve) => holder.close(() => resolve()));
      await removeDir(otherHome);
    }
  }, 30_000);

  // POSIX only: the test moves the default state directory by moving HOME, and whether a runtime's homedir
  // follows USERPROFILE on Windows is not something this test should depend on. The detection itself runs on
  // every OS in app-units.test.ts.
  test.skipIf(process.platform === "win32")("refuses test mode in the default state directory", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "monad-app-home-"));
    try {
      mkdirSync(join(fakeHome, ".monad"));
      writeFileSync(join(fakeHome, ".monad", "marker"), "");
      for (const extra of [{}, { MONAD_HOME: join(fakeHome, ".monad") }]) {
        const env: Record<string, string> = {};
        for (const [name, value] of Object.entries(process.env)) {
          if (value !== undefined && name !== "MONAD_HOME") {
            env[name] = value;
          }
        }
        // HOME (USERPROFILE on Windows) points at a directory of the test's own, so the default is never the real one.
        Object.assign(env, { HOME: fakeHome, USERPROFILE: fakeHome, MONAD_APP_TEST: "1" }, extra);
        const proc = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--app-port", "0"], {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await proc.exited).toBe(2);
        expect(await new Response(proc.stderr).text()).toContain("refusing to start: MONAD_APP_TEST=1");
      }
    } finally {
      await removeDir(fakeHome);
    }
  }, 30_000);
});
