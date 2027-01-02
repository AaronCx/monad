import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appKeysPath, COMPANY_MARK, DeviceStore, ensureAppKeys, readAppConfig, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  type DaemonInfo,
  HOME_DOOR_PORT,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  proofPairingDoneDigits,
  relayName,
  toBase64Url,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { createRelay } from "../../cli/src/relay.ts";
import { APP_ROUTES } from "../src/app/routes.ts";
import { freePort } from "./fixtures/free-port.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, DAEMON_MAIN, type DaemonAddress, endDaemon, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * The door and the keys against a real monadd (decision record 0014): src/main.ts under bun, a MONAD_HOME of
 * its own, --app-port 0 and MONAD_APP_TEST=1, so the test phones reach the app listener on its loopback Host
 * with software keys. The tests run in order and share one monadd, as one phone's life with the machine.
 *
 * They also share its count of failed authentications: from the eleventh within a minute on it answers 429. Together
 * they make six (what is refused signed, or by the filters, is not counted).
 */

setDefaultTimeout(60_000);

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

async function master(method: string, path: string, options: { body?: unknown; token?: string | null; host?: string; at?: DaemonAddress } = {}) {
  const { at = daemon } = options;
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers.authorization = `Bearer ${options.token ?? at.token}`;
  }
  if (options.host) {
    headers.host = options.host;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`http://127.0.0.1:${at.port}${path}`, {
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

async function openPairing(): Promise<{ opened: OpenPairingResponse; link: ProofPairingLink }> {
  const answer = await master("POST", "/v1/app/pairing");
  expect(answer.status).toBe(201);
  const link = parseProofPairingLink(answer.json.link);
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

const said = ({ status, json, signed }: PhoneResponse) => ({ status, code: json?.error?.code, signed });
/** A refusal that the phone takes from this computer, and one that anybody could have made. */
const refused = (status: number, code: string) => ({ status, code, signed: true });
const unsigned = (status: number, code: string) => ({ status, code, signed: false });

const confirm = (id: string, digits: string) => master("POST", `/v1/app/pairing/${id}/confirm`, { body: { digits } });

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

let pairing: { opened: OpenPairingResponse; link: ProofPairingLink };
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
    // The computer's keys, which a phone gets from the code alone. monadd made them for this pairing, and nothing replaces them.
    const { signKey, agreeKey } = ensureAppKeys(appKeysPath({ MONAD_HOME: home }));
    expect({ signKey: pairing.link.signKey, agreeKey: pairing.link.agreeKey }).toEqual({ signKey, agreeKey });
    expect(await accepts(appPort)).toBe(true);
    const status = await master("GET", `/v1/app/pairing/${pairing.opened.id}`);
    expect(status.json).toMatchObject({ id: pairing.opened.id, state: "open", digitsLeft: 3 });
    expect(JSON.stringify(status.json)).not.toContain(pairing.opened.secret);
    const busy = await master("POST", "/v1/app/pairing");
    expect({ status: busy.status, code: busy.json.code }).toEqual({ status: 409, code: "pairing_open" });
  });


  test("a wrong Host, a browser and Funnel are refused before the route", async () => {
    first = phone("First phone");
    const own = first.host;
    for (const host of ["evil.example:7443", `localhost:${appPort}`]) {
      first.host = host;
      expect(said(await first.pair(pairing.link, {}, { unsigned: true }))).toEqual(unsigned(421, "host_refused"));
    }
    first.host = own;
    for (const [header, value, code] of [
      ["origin", "https://evil.example", "browser_refused"],
      ["sec-fetch-site", "cross-site", "browser_refused"],
      ["tailscale-funnel-request", "?1", "funnel_refused"],
    ] as const) {
      const answer = await first.pair(pairing.link, {}, { headers: { [header]: value }, unsigned: true });
      expect({ header, ...said(answer) }).toEqual({ header, ...unsigned(403, code) });
    }
    expect((await master("GET", `/v1/app/pairing/${pairing.opened.id}`)).json.state).toBe("open");
  });

  test("a body over 64 KiB is refused", async () => {
    const body = { ...first.pairRequest(pairing.link), pad: "x".repeat(65 * 1024) };
    expect(said(await first.send("POST", "/app/v1/pair", { body, unsigned: true }))).toEqual(unsigned(413, "body_too_large"));
  });

  test("two phones race for the code: one takes it, the other hears only that it is used", async () => {
    second = phone("Second phone");
    const answers = await Promise.all([first.pair(pairing.link), second.pair(pairing.link)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const loser = answers[0]?.status === 409 ? answers[0] : answers[1];
    expect(loser?.signed).toBe(true);
    expect(loser?.json).toEqual({
      error: { code: "pairing_used", message: "This pairing code was already used by another device." },
    });
    // The rest of the test goes on with the winner as `first`.
    if (answers[1]?.status === 200) {
      [first, second] = [second, first];
    }
    const status = await master("GET", `/v1/app/pairing/${pairing.opened.id}`);
    expect(status.json).toMatchObject({ state: "requested", phone: { name: first.name, keyKind: "software" } });
  });

  test("before the phone has sent its number there is nothing to confirm, and no digits are used up", async () => {
    const early = await confirm(pairing.opened.id, first.digits());
    expect({ status: early.status, code: early.json.code, left: early.json.pairing.digitsLeft }).toEqual({ status: 409, code: "phone_not_ready", left: 3 });
  });

  test("before the digits are typed the phone hears that it has to wait, and gets nothing to sign", async () => {
    expect((await first.collect()).json).toEqual({ status: "waiting" });
    // Nor does a number of its own making help.
    expect(said(await first.collect({ nonce: toBase64Url(new Uint8Array(32)) }))).toEqual(refused(401, "nonce_refused"));
  });

  test("nobody who only pairs keeps the computer awake", async () => {
    expect((await master("GET", "/v1/awake")).json).toEqual({ setting: "turns", held: false, needs: [] });
  });

  test("the digits the phone shows confirm it on the computer, which alone answers the four that go back", async () => {
    expect((await confirm(pairing.opened.id, "12345")).status).toBe(400);
    const confirmed = await confirm(pairing.opened.id, first.digits());
    const done = proofPairingDoneDigits({
      secret: pairing.link.secret,
      approvalKey: first.approvalKey.publicKey,
      requestKey: first.requestKey.publicKey,
      signKey: pairing.link.signKey,
      agreeKey: pairing.link.agreeKey,
      reveal: first.reveal,
      random: first.random as string,
    });
    expect(confirmed).toMatchObject({ status: 200, json: { state: "confirmed", done } });
    expect((await master("GET", `/v1/app/pairing/${pairing.opened.id}`)).json).not.toHaveProperty("done");
    // Nor does the phone get them from monadd: the person carries them over.
    expect(Object.keys((await first.collect({ approve: false })).json).sort()).toEqual(["nonce", "status"]);
  });

  test("the other phone cannot take the pairing with its own keys, even with a nonce it saw", async () => {
    const { nonce } = (await first.collect({ approve: false })).json;
    second.link = pairing.link;
    second.door = first.door;
    expect(said(await second.collect({ nonce, unsigned: true }))).toEqual(unsigned(401, "unauthorized"));
    // With the first one's request key and reveal too it lacks the key that the person's finger opens.
    const thief = Object.assign(first.at(first.baseUrl.href), { approvalKey: second.approvalKey });
    expect(said(await thief.collect({ nonce }))).toEqual(refused(401, "signature_invalid"));
    // That nonce is spent now, for the winner too; asking again gives it a new one.
    expect(said(await first.collect({ nonce }))).toEqual(refused(401, "nonce_refused"));
  });

  test("a signature over another path, body, query or computer is refused, and so is a nonce that came before", async () => {
    for (const signOverrides of [
      { target: "/app/v1/challenge" },
      { body: JSON.stringify({ pairingId: pairing.opened.id, reveal: second.reveal }) },
      { target: "/app/v1/pair/token?again=1" },
      { machineId: crypto.randomUUID() },
    ]) {
      const { nonce } = (await first.collect({ approve: false })).json;
      expect({ signOverrides, ...said(await first.collect({ nonce, signOverrides })) }).toEqual({ signOverrides, ...refused(401, "signature_invalid") });
      expect({ signOverrides, ...said(await first.collect({ nonce })) }).toEqual({ signOverrides, ...refused(401, "nonce_refused") });
    }
    expect((await master("GET", "/v1/app/devices")).json).toEqual({ devices: [] });
  });

  test("the phone's own approval makes the device; the database has its public keys and none of the pairing's secrets", async () => {
    const collected = await first.collect();
    expect(collected.json).toEqual({ status: "paired", deviceId: expect.any(String) });
    const devices = await master("GET", "/v1/app/devices");
    expect(devices.json.devices).toEqual([
      { id: first.deviceId, name: first.name, keyKind: "software", pairedAt: expect.any(String) },
    ]);
    const store = new DeviceStore({ dbPath: join(home, "monad.db") });
    try {
      expect(store.get(first.deviceId as string)).toMatchObject({
        publicKey: first.approvalKey.publicKey,
        requestKey: first.requestKey.publicKey,
        login: LOGIN,
      });
    } finally {
      store.close();
    }
    const dbText = readFileSync(join(home, "monad.db")).toString("latin1") + readFileSync(join(home, "monad.db-wal")).toString("latin1");
    // Found this way when it is there.
    expect(dbText).toContain(first.requestKey.publicKey);
    for (const secret of [pairing.opened.secret, first.reveal, first.random as string]) {
      expect(dbText).not.toContain(secret);
    }
  });

  test("none of the master's routes exists on the app listener, and none of the app's on the master", async () => {
    for (const [method, path] of [
      ["POST", "/v1/app/pairing"],
      ["GET", `/v1/app/pairing/${pairing.opened.id}`],
      ["POST", `/v1/app/pairing/${pairing.opened.id}/confirm`],
      ["GET", "/v1/app/devices"],
      ["GET", "/v1/status"],
      ["POST", "/v1/shutdown"],
      ["POST", "/acp"],
    ] as const) {
      const body = method === "GET" ? undefined : { digits: "123456" };
      expect({ method, path, ...said(await first.send(method, path, { body })) }).toEqual({ method, path, ...refused(404, "not_found") });
    }
    expect((await master("GET", "/nothing/here")).status).toBe(404);
    for (const { method, path } of [{ method: "POST", path: "/app/v1/pair" }, ...APP_ROUTES]) {
      const target = path.replace(/:\w+/g, crypto.randomUUID());
      // Some methods are 405 there for every path, so what counts is that it is a path like any other.
      expect({ method, target, ...(await master(method, target)) }).toEqual({ method, target, ...(await master(method, "/nothing/here")) });
    }
  });

  test("the paired phone reads the machine, and only from the same Tailscale login", async () => {
    const machine = await first.machine();
    expect(machine.status).toBe(200);
    expect(machine.json).toMatchObject({ id: pairing.link.machineId, platform: process.platform, version: "0.1.0" });
    for (const login of ["someone-else@example.com", null]) {
      first.login = login;
      expect({ login, ...said(await first.machine()) }).toEqual({ login, ...refused(403, "login_refused") });
    }
    first.login = LOGIN;
    expect((await first.machine()).status).toBe(200);
  });

  test("its requests keep the computer awake for ten minutes", async () => {
    const from = Date.now();
    expect((await first.machine()).status).toBe(200);
    const { status, json } = await master("GET", "/v1/awake");
    expect({ status, setting: json.setting, needs: json.needs }).toEqual({ status: 200, setting: "turns", needs: [{ kind: "phone", until: expect.any(String) }] });
    const minutes = (Date.parse(json.needs[0].until) - from) / 60_000;
    // monadd counts them by the clock that nobody sets. On Windows that one and the clock of the day go on in steps, so they can differ by some milliseconds.
    expect(minutes).toBeGreaterThan(9.99);
    expect(minutes).toBeLessThan(11);
  });

  test("the paired phone has the computer's list of the AIs that go on at a limit, as `monad next set` wrote it, and can switch it off", async () => {
    const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
    try {
      const agreed = { name: "Codex", ask: "OpenAI gets this whole chat.", mark: COMPANY_MARK, agreedAt: new Date().toISOString() };
      store.next.set([{ backend: "codex-acp", ...agreed }]);
      const list = await first.send("GET", "/app/v1/next");
      expect({ status: list.status, entries: list.json.entries }).toEqual({
        status: 200,
        // Whether it is ready is what this monadd saw of the Codex here, if any.
        entries: [expect.objectContaining({ id: "codex-acp", backend: "codex-acp", name: "Codex", ask: "OpenAI gets this whole chat.", paid: false, here: false })],
      });
      expect(said(await first.send("PUT", "/app/v1/next", { body: { entries: ["claude-acp"] } }))).toEqual(refused(400, "invalid_request"));
      expect(store.next.list()).toHaveLength(1);
      expect((await first.send("PUT", "/app/v1/next", { body: { entries: [] } })).json).toEqual({ entries: [] });
      expect(store.next.list()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("a stream says hello", async () => {
    const stream = await first.openStream();
    expect(stream.status).toBe(200);
    await waitFor(() => stream.text().includes("event: hello"), "the hello event");
    expect(stream.text()).toContain(`"deviceId":"${first.deviceId}"`);
    stream.close();
  });

  test("the door for the home network opens when the computer says so, on loopback in test mode, and both ways tell of it", async () => {
    expect(await master("GET", "/v1/app/ways")).toEqual({ status: 200, json: { home: false, ways: [] } });
    for (const body of [{}, { home: "yes" }, { home: true, port: 7333 }]) {
      expect(await master("PUT", "/v1/app/ways", { body })).toMatchObject({ status: 400, json: { code: "invalid_request" } });
    }
    const opened = await master("PUT", "/v1/app/ways", { body: { home: true } });
    const ways = [{ kind: "home", hosts: ["127.0.0.1"], port: expect.any(Number) }];
    expect(opened).toEqual({ status: 200, json: { home: true, ways } });
    const { port } = opened.json.ways[0];
    expect(port).not.toBe(HOME_DOOR_PORT);
    const atHome = first.atHome(port);
    for (const one of [first, atHome]) {
      const { json } = await one.machine();
      expect({ ways: json.ways, told: json.capabilities.includes("ways-v1") }).toEqual({ ways: opened.json.ways, told: true });
    }
    // Once more is the same door.
    expect(await master("PUT", "/v1/app/ways", { body: { home: true } })).toEqual(opened);
    const stream = await atHome.openStream();
    expect(await master("PUT", "/v1/app/ways", { body: { home: false } })).toEqual({ status: 200, json: { home: false, ways: [] } });
    await stream.ended;
    expect({ accepts: await accepts(port), file: Object.keys(readAppConfig(join(home, "app.json")) ?? {}) }).toEqual({ accepts: false, file: ["machineId", "address"] });
    expect((await first.machine()).json.ways).toEqual([]);
  });

  test("the line to a relay is switched there too, by itself, and `ways` has its place and this computer's name there", async () => {
    for (const body of [{ relay: "127.0.0.1" }, { relay: true }, { relay: null, home: false }, { relay: null, before: "127.0.0.1:1", calls: [] }, { relay: "127.0.0.1:1", before: null }, { before: null, calls: [] }]) {
      expect(await master("PUT", "/v1/app/ways", { body })).toMatchObject({ status: 400, json: { code: "invalid_request" } });
    }
    const name = relayName(first.link?.signKey as string);
    const relay = createRelay({ allow: [name] });
    const port = await relay.listen(0, ["127.0.0.1"]);
    try {
      const ways = [{ kind: "relay", host: "127.0.0.1", port, name }];
      const on = { home: false, ways, relay: { address: `127.0.0.1:${port}`, name, state: "connected" } };
      expect(await master("PUT", "/v1/app/ways", { body: { relay: `127.0.0.1:${port}` } })).toEqual({ status: 200, json: on });
      expect(await master("GET", "/v1/app/ways")).toEqual({ status: 200, json: on });
      const far = first.overRelay(port, name);
      expect((await far.machine()).json.ways).toEqual(ways);
      const heardOf = async () => (await master("GET", "/v1/app/devices")).json.devices.find(({ id }: { id: string }) => id === first.deviceId)?.relays;
      const before = { address: `127.0.0.1:${port}`, heard: true, cameAt: expect.any(String) };
      await waitFor(async () => (await heardOf())[0].heard, "what the phone heard");
      expect(await heardOf()).toEqual([before]);
      const stream = await far.openStream();
      // Another one is called beside it, or in its place where the request says so.
      const other = { address: "127.0.0.1:1", name, state: "unreachable", error: "it takes no connection (ECONNREFUSED)" };
      expect(await master("PUT", "/v1/app/ways", { body: { relay: other.address } })).toMatchObject({ status: 200, json: { relay: other, relayBefore: on.relay } });
      expect(await heardOf()).toEqual([{ address: other.address, heard: false }, before]);
      const end = (...calls: string[]) => master("PUT", "/v1/app/ways", { body: { relay: `127.0.0.1:${port}`, before: null, calls } });
      expect(await end(before.address)).toMatchObject({ status: 409, json: { code: "relay_changed" } });
      const back = await end(other.address, before.address);
      expect(back).toEqual({ status: 200, json: on });
      expect(await master("PUT", "/v1/app/ways", { body: { relay: null, calls: [other.address] } })).toMatchObject({ status: 409, json: { code: "relay_changed" } });
      expect(await master("PUT", "/v1/app/ways", { body: { relay: null } })).toEqual({ status: 200, json: { home: false, ways: [] } });
      expect(await heardOf()).toBeUndefined();
      await stream.ended;
      expect((await first.machine()).json.ways).toEqual([]);
    } finally {
      relay.close();
    }
  });

  test("three wrong digit entries burn a pairing", async () => {
    const next = await openPairing();
    const third = phone("Third phone");
    expect((await third.pair(next.link)).status).toBe(200);
    expect((await third.collect()).json).toEqual({ status: "waiting" });
    const wrong = third.digits() === "000000" ? "111111" : "000000";
    const tries = [];
    for (let i = 0; i < 3; i += 1) {
      tries.push(await confirm(next.opened.id, wrong));
    }
    expect(tries.map((t) => [t.status, t.json.pairing.digitsLeft])).toEqual([
      [400, 2],
      [400, 1],
      [400, 0],
    ]);
    expect(tries[2]?.json.pairing.state).toBe("failed");
    expect(JSON.stringify(tries)).not.toContain('"done"');
    expect((await confirm(next.opened.id, third.digits())).status).toBe(409);
    expect(said(await third.collect())).toEqual(refused(410, "pairing_failed"));
    expect((await first.machine()).status).toBe(200);
  });

  test("five wrong secrets burn a pairing, and the right one comes too late", async () => {
    const next = await openPairing();
    const guesser = phone("Guesser");
    for (let i = 0; i < 5; i += 1) {
      const secret = toBase64Url(new Uint8Array(32).fill(i + 1));
      expect(said(await guesser.pair(next.link, { secret }, { unsigned: true }))).toEqual(unsigned(403, "pairing_invalid"));
    }
    expect(said(await guesser.pair(next.link))).toEqual(refused(410, "pairing_failed"));
    expect((await master("GET", `/v1/app/pairing/${next.opened.id}`)).json).toMatchObject({ state: "failed" });
  });

  test("a cancelled pairing is over at once", async () => {
    const next = await openPairing();
    const cancelled = await master("DELETE", `/v1/app/pairing/${next.opened.id}`);
    expect(cancelled.json.state).toBe("cancelled");
    expect(said(await phone("Late").pair(next.link))).toEqual(refused(410, "pairing_failed"));
  });

  test("a second phone pairs with a nonce of its own only; revoking the first ends its stream and leaves the second", async () => {
    const next = await openPairing();
    second = phone("Second device");
    expect((await second.pair(next.link)).status).toBe(200);
    await second.collect();
    expect((await confirm(next.opened.id, second.digits())).status).toBe(200);
    expect(said(await second.collect({ nonce: await first.challenge() }))).toEqual(refused(401, "nonce_refused"));
    expect((await second.collect()).json.status).toBe("paired");

    const stream = await first.openStream();
    await waitFor(() => stream.text().includes("event: hello"), "the hello event");
    const revoked = await master("DELETE", `/v1/app/devices/${first.deviceId}`);
    expect(revoked.json).toMatchObject({ removed: true, device: { id: first.deviceId } });
    await stream.ended;
    expect(said(await first.machine())).toEqual(refused(401, "device_revoked"));
    expect((await second.machine()).status).toBe(200);
    expect((await master("DELETE", `/v1/app/devices/${first.deviceId}`)).status).toBe(404);
  });

  test("when the last device removes itself, one that the computer removed a moment before hears that all the same", async () => {
    expect((await second.removeSelf()).json).toEqual({ removed: true });
    expect((await master("GET", "/v1/app/devices")).json).toEqual({ devices: [] });
    expect(said(await first.machine())).toEqual(refused(401, "device_revoked"));
    expect(daemonInfo().appPort).toBe(appPort);
  });

  test("the last device that the computer removes hears it afterwards too, at home, where it was not connected", async () => {
    const next = await openPairing();
    const last = phone("Last device");
    expect((await last.pair(next.link)).status).toBe(200);
    await last.collect();
    expect((await confirm(next.opened.id, last.digits())).status).toBe(200);
    expect((await last.collect()).json.status).toBe("paired");
    const { port } = (await master("PUT", "/v1/app/ways", { body: { home: true } })).json.ways[0];
    expect((await master("DELETE", `/v1/app/devices/${last.deviceId}`)).status).toBe(200);
    expect((await master("GET", "/v1/app/devices")).json).toEqual({ devices: [] });
    expect(said(await last.atHome(port).machine())).toEqual(refused(401, "device_revoked"));
    expect(daemonInfo().appPort).toBe(next.opened.appPort);
    // No phone is paired any more, and one that is refused is not one either, so none needs the computer awake.
    expect((await master("GET", "/v1/awake")).json.needs.filter(({ kind }: { kind: string }) => kind !== "moment")).toEqual([]);
  });

  test("the audit tells the story without a secret", () => {
    const store = new DeviceStore({ dbPath: join(home, "monad.db") });
    try {
      const kinds = new Set(store.auditLog(500).map((entry) => entry.kind));
      for (const kind of ["pairing_opened", "pairing_requested", "pairing_confirmed", "pairing_failed", "device_paired", "device_revoked", "device_removed_self"]) {
        expect(kinds.has(kind as never)).toBe(true);
      }
      const text = JSON.stringify(store.auditLog(500));
      for (const secret of [pairing.opened.secret, first.reveal, first.random as string, first.digits()]) {
        expect(text).not.toContain(secret);
      }
    } finally {
      store.close();
    }
  });

  test("says loudly that it runs in test mode, and its log has no secret either", async () => {
    daemon.proc.kill("SIGTERM");
    await daemon.proc.exited;
    const errors = await new Response(daemon.proc.stderr).text();
    expect(errors).toContain("MONAD_APP_TEST=1: TEST MODE");
    const log = errors + (await new Response(daemon.proc.stdout).text());
    expect(log).toContain("the app listener serves on");
    for (const secret of [pairing.opened.secret, first.reveal, first.random as string, first.digits(), LOGIN]) {
      expect(log).not.toContain(secret);
    }
  });
});

describe("monadd and the app port", () => {
  test("when the last device removes itself, the listener closes and monadd.json says so", async () => {
    const otherHome = mkdtempSync(join(tmpdir(), "monad-app-port-"));
    const at = await bootDaemon(otherHome, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
    const portInFile = () => (JSON.parse(readFileSync(join(otherHome, "monadd.json"), "utf8")) as DaemonInfo).appPort;
    try {
      writeAppConfig({ machineId: crypto.randomUUID(), address: ADDRESS }, join(otherHome, "app.json"));
      const opened = (await master("POST", "/v1/app/pairing", { at })).json as OpenPairingResponse;
      const only = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, login: LOGIN });
      expect((await only.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
      expect((await only.collect()).json).toEqual({ status: "waiting" });
      expect((await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { body: { digits: only.digits() }, at })).status).toBe(200);
      expect((await only.collect()).json.status).toBe("paired");
      expect(portInFile()).toBe(opened.appPort);
      expect((await only.removeSelf()).json).toEqual({ removed: true });
      await waitFor(() => portInFile() === undefined, "monadd.json to drop appPort");
      expect(await accepts(opened.appPort)).toBe(false);
      expect((await master("GET", "/v1/app/devices", { at })).json).toEqual({ devices: [] });
      // monadd itself goes on.
      expect((await master("GET", "/v1/status", { at })).status).toBe(200);
    } finally {
      at.proc.kill("SIGKILL");
      await at.proc.exited;
      await removeDir(otherHome);
    }
  });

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
  });

  test("has the door at home at the port that a test names, also after a restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "monad-app-port-"));
    const port = await freePort();
    try {
      for (const _ of ["first", "again"]) {
        const on = await bootDaemon(home, { MONAD_APP_TEST: "1", MONAD_APP_TEST_HOME_PORT: String(port) }, ["--app-port", "0"]);
        try {
          const ask = async (method: string, path: string, body?: object) => {
            const headers = { authorization: `Bearer ${on.token}`, "content-type": "application/json" };
            return await (await fetch(`http://127.0.0.1:${on.port}${path}`, { method, headers, ...(body && { body: JSON.stringify(body) }) })).json();
          };
          await ask("PUT", "/v1/app/ways", { home: true });
          const { link } = (await ask("POST", "/v1/app/pairing")) as { link: string };
          expect(parseProofPairingLink(link)?.home).toEqual({ hosts: ["127.0.0.1"], port });
        } finally {
          await endDaemon(on);
        }
      }
    } finally {
      await removeDir(home);
    }
  });

  test("does not start with what is no port for that door, and outside test mode never looks at it", async () => {
    const home = mkdtempSync(join(tmpdir(), "monad-app-port-"));
    const wrong = { MONAD_APP_TEST_HOME_PORT: "home" };
    try {
      const refused = await bootDaemon(home, { MONAD_APP_TEST: "1", ...wrong }, ["--app-port", "0"]).then(endDaemon, String);
      expect(refused).toContain("monadd exited with 2: ");
      expect(refused).toContain("refusing to start: MONAD_APP_TEST_HOME_PORT is not a port");
      await endDaemon(await bootDaemon(home, wrong, ["--app-port", "0"]));
    } finally {
      await removeDir(home);
    }
  });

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
  });
});
