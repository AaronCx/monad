import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { type AddressInfo, connect, createServer, Server } from "node:net";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appKeysPath, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { ATTACHMENT_MAX_BYTES, HOME_DOOR_PORT, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, SessionSummarySchema, sha256Hex, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { jpeg } from "../../../packages/engine/test/fixtures/jpeg.ts";
import { localName } from "../src/app/computer-name.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { LAST_READ_MS } from "../src/app/http.ts";
import { PAIRING_KEPT_MS } from "../src/app/pairing.ts";
import { APP_ROUTES } from "../src/app/routes.ts";
import { type PhoneResponse, type SendOptions, TestPhone } from "./fixtures/proof-phone.ts";
import { shownCertificate, tlsClient } from "./fixtures/tls-client.ts";
import { clockAhead, waitFor } from "./helpers.ts";

/**
 * The door for the home network with monad's own app server behind it (decision record 0023), beside the listener that
 * `tailscale serve` publishes: one book for both, what each takes of a request's headers, when the door is open, and what
 * ends a phone's connections there. It listens on 127.0.0.1 in every test. Who gets through it at all is in
 * direct-door.test.ts.
 */

setDefaultTimeout(60_000);

const HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function tempHome(home = true): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-home-")));
  cleanups.push(() => removeDir(dir));
  setHome(dir, home);
  return dir;
}

const machineIds = new Map<string, string>();
/** What stands in app.json, as the command writes it. */
function setHome(dir: string, home: boolean): void {
  const machineId = machineIds.get(dir) ?? crypto.randomUUID();
  machineIds.set(dir, machineId);
  writeAppConfig({ machineId, address: `https://${HOST}`, ...(home ? { home } : {}) }, join(dir, "app.json"));
}

function openDoor(dir: string, options: Partial<AppDoorOptions> = {}) {
  const env = { ...process.env, MONAD_HOME: dir };
  const store = new SessionStore({ dbPath: join(dir, "monad.db") });
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: () => ({
      prompt: async (_, beforeSend) => {
        beforeSend();
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      close: async () => {},
    }),
  });
  const lines: string[] = [];
  const door = new AppDoor({
    manager,
    store,
    env,
    dbPath: join(dir, "monad.db"),
    configPath: join(dir, "app.json"),
    port: 0,
    homeHost: "127.0.0.1",
    homePort: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    machineFeedIntervalMs: 20,
    log: (line) => lines.push(line),
    ...options,
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    store.close();
  });
  return { dir, door, store, manager, lines };
}

async function openPairing(door: AppDoor): Promise<{ id: string; link: ProofPairingLink; port: number }> {
  const answer = await door.openPairing();
  expect(answer.status).toBe(201);
  const { id, link, appPort } = answer.body as OpenPairingResponse;
  return { id, link: parseProofPairingLink(link) as ProofPairingLink, port: appPort };
}

/** Pairs a phone the whole way, over the listener behind Tailscale unless `at` names another place. */
async function pairedPhone(door: AppDoor, name = "Pocket", at = (phone: TestPhone) => phone): Promise<TestPhone> {
  const { id, link, port } = await openPairing(door);
  const phone = at(new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST }));
  expect((await phone.pair(link)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}

/** A door with the way home on, and one phone at both listeners. */
async function paired(options: Partial<AppDoorOptions> = {}) {
  const s = openDoor(tempHome(), options);
  const away = await pairedPhone(s.door);
  const home = away.atHome(s.door.homePort as number);
  return { ...s, away, home };
}

const said = ({ status, json, signed }: PhoneResponse) => ({ status, code: json?.error?.code, signed });
const refused = (status: number, code: string, signed = true) => ({ status, code, signed });

/** Another program that has a port. */
async function holder(at = 0): Promise<{ port: number; free(): Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(at, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, free: () => new Promise((resolve) => server.close(() => resolve())) };
}

const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

describe("one book for every way", () => {
  test("a request that ran on one way is refused as repeated on the other, and on its own again", async () => {
    const { away, home } = await paired();
    for (const [first, second] of [[home, away], [away, home]] as const) {
      // Each says the headers of its own way; what the proof covers is the same.
      const request = first.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
      const there = { ...request, bytes: Buffer.from(swapped(request.bytes.toString("latin1"), first, second), "latin1") };
      expect((await first.deliver(request)).status).toBe(200);
      expect(said(await second.deliver(there))).toEqual(refused(409, "request_repeated"));
      expect(said(await first.deliver(request))).toEqual(refused(409, "request_repeated"));
    }
  });

  test("one approval starts one session, whichever way its number and the yes took", async () => {
    const s = await paired();
    const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-home-project-")));
    cleanups.push(() => removeDir(folder));
    mkdirSync(join(folder, ".git"));
    const { id: projectId } = s.door.projects.add(folder);
    const start = (id: string) => ({ backend: "claude-acp", mode: "interactive", ownCopy: false, projectId, prompt: { id, text: "Look" } });
    const [one, two] = [start("p-1"), start("p-2")];
    // Changing the way costs no second look at the owner's face.
    const nonce = await s.away.challenge();
    const started = await s.home.send("POST", "/app/v1/sessions", { body: one, nonce });
    expect(SessionSummarySchema.parse(started.json).state).toBeDefined();
    for (const phone of [s.away, s.home]) {
      expect(said(await phone.send("POST", "/app/v1/sessions", { body: two, nonce }))).toEqual(refused(401, "nonce_refused"));
    }
    expect(s.store.listSessions({ archived: false, limit: 10 })).toHaveLength(1);
  });

  test("it stays while the door for the home network is closed and opened again", async () => {
    const { door, home } = await paired();
    const request = home.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    expect((await home.deliver(request)).status).toBe(200);
    await door.setHome(false);
    expect(await home.deliver(request).catch((error: Error) => error.message)).toStartWith("no answer");
    await door.setHome(true);
    expect(said(await home.atHome(door.homePort as number).deliver(request))).toEqual(refused(409, "request_repeated"));
  });

  test("the streams of a phone are counted together, and failures too", async () => {
    const { door, away, home } = await paired();
    const streams = [await home.openStream(), await away.openStream()];
    const third = await home.openStream();
    await streams[0]?.ended; // Two of this kind for a phone: the oldest went for the third.
    expect(door.streams.count(home.deviceId)).toBe(2);
    third.close();
    streams[1]?.close();
    const wrong: SendOptions = { headers: { "monad-number": "A".repeat(22) }, unsigned: true };
    for (let index = 0; index < 10; index += 1) {
      expect((await home.machine(wrong)).status).toBe(401);
    }
    expect((await away.machine(wrong)).status).toBe(429);
    expect((await home.machine()).status).toBe(200);
  });
});

/** A request's head as the other way has it: its Host, and Tailscale's login or none. */
function swapped(text: string, from: TestPhone, to: TestPhone): string {
  const host = text.replace(`host: ${from.host}\r\n`, `host: ${to.host}\r\n`);
  const login = `tailscale-user-login: ${LOGIN}\r\n`;
  return to.login === null ? host.replace(login, "") : host.replace("\r\n", `\r\n${login}`);
}

describe("what the way home takes of a request", () => {
  test("Tailscale's login says nothing there, and counts as before on Tailscale's way", async () => {
    const { away, home } = await paired();
    const other: SendOptions = { headers: { "tailscale-user-login": "somebody-else@example.com" } };
    expect((await home.machine(other)).status).toBe(200);
    expect((await home.machine({ headers: { "tailscale-user-login": [LOGIN, LOGIN] } })).status).toBe(200);
    expect(said(await away.machine(other))).toEqual(refused(403, "login_refused"));
  });

  test("an address, a name in .local and one word are its Host, and never a name of the public DNS", async () => {
    const { home, door } = await paired();
    const port = door.homePort as number;
    for (const host of [`192.168.50.20:${port}`, "192.168.50.20", `My-Mac.local:${port}`, `m-0123456789abcdef:${port}`]) {
      expect({ host, status: (await home.machine({ headers: { host } })).status }).toEqual({ host, status: 200 });
    }
    for (const host of [HOST, "evil.example:7333", "192.168.50.20.evil.example:7333", "my-mac.local.evil.example", "a.b.local", "192.168.50.20:7333:1", ""]) {
      expect({ host, ...said(await home.machine({ headers: { host }, unsigned: true })) }).toEqual({ host, ...refused(421, "host_refused", false) });
    }
  });

  test("a browser and Funnel are refused as everywhere, and another address in the proof", async () => {
    const { home } = await paired();
    for (const [name, value, code] of [
      ["origin", "https://evil.example", "browser_refused"],
      ["sec-fetch-site", "cross-site", "browser_refused"],
      ["tailscale-funnel-request", "?1", "funnel_refused"],
    ] as const) {
      expect({ name, ...said(await home.machine({ headers: { [name]: value }, unsigned: true })) }).toEqual({ name, ...refused(403, code, false) });
    }
    const elsewhere: SendOptions = { fields: { address: "https://other.example.ts.net:7443" }, unsigned: true };
    expect(said(await home.machine(elsewhere))).toEqual(refused(401, "unauthorized", false));
  });

  test("the routes are the same: each answers signed, and none of the master's is there", async () => {
    const { home } = await paired();
    const values: Record<string, string> = { id: Bun.randomUUIDv7(), promptId: "p-1", key: "nobody" };
    for (const { method, path } of APP_ROUTES) {
      if (path === "/app/v1/device" || path === "/app/v1/stream") {
        continue; // The one ends the pairing, the other has a test of its own.
      }
      const target = path.replace(/:(\w+)/g, (_, name: string) => values[name] as string);
      expect({ target, signed: (await home.send(method, target, method === "GET" ? {} : { body: {} })).signed }).toEqual({ target, signed: true });
    }
    for (const [method, target] of [["POST", "/v1/app/pairing"], ["GET", "/v1/app/devices"], ["PUT", "/v1/app/ways"], ["GET", "/v1/status"], ["POST", "/v1/shutdown"], ["POST", "/acp"]] as const) {
      expect({ target, ...said(await home.send(method, target, method === "GET" ? {} : { body: {} })) }).toEqual({ target, ...refused(404, "not_found") });
    }
  });

  test("five pictures of the largest size, one after the other, and all at once, arrive on every way and come back as they were", async () => {
    const { away, home } = await paired();
    const pictures = [1, 2, 3, 4, 5].map((at) => jpeg(`picture ${at}`, ATTACHMENT_MAX_BYTES));
    const send = async (phone: TestPhone, picture: Buffer) => await phone.send("POST", "/app/v1/attachments", { body: picture });
    const stored = pictures.map((picture) => ({ status: 200, json: { sha256: sha256Hex(picture), kind: "image/jpeg", size: ATTACHMENT_MAX_BYTES }, signed: true }));
    for (const phone of [away, home]) {
      const oneByOne: PhoneResponse[] = [];
      for (const picture of pictures) {
        oneByOne.push(await send(phone, picture));
      }
      expect(oneByOne).toMatchObject(stored);
      expect(await Promise.all(pictures.map((picture) => send(phone, picture)))).toMatchObject(stored);
      for (const picture of pictures) {
        const { status, bytes } = await phone.send("POST", "/app/v1/attachments/read", { body: { sha256: sha256Hex(picture) } });
        expect([status, bytes.equals(picture)]).toEqual([200, true]);
      }
    }
    // One more byte is too many, and is not read.
    const larger = { body: jpeg("too large", ATTACHMENT_MAX_BYTES + 1), unsigned: true };
    for (const phone of [away, home]) {
      expect(said(await phone.send("POST", "/app/v1/attachments", larger))).toEqual(refused(413, "body_too_large", false));
      expect((await phone.machine()).status).toBe(200);
    }
  });

  test("a phone that paired there may come over Tailscale later, and hears of its removal there", async () => {
    const s = openDoor(tempHome());
    const home = await pairedPhone(s.door, "At home", (phone) => phone.atHome(s.door.homePort as number));
    const keeps = await pairedPhone(s.door, "Keeps the door open");
    expect(s.door.devices.get(home.deviceId as string)?.login).toBeUndefined();
    const away = Object.assign(home.at(`http://127.0.0.1:${s.door.port}`), { host: HOST, login: LOGIN });
    expect((await away.machine()).status).toBe(200);
    s.door.revoke(home.deviceId as string, "computer");
    // It still gets through the door, or it would take the bare 401 for a stranger's. On a new connection: the door asks once for each.
    for (const phone of [home.atHome(s.door.homePort as number), away]) {
      expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    }
    expect((await keeps.machine()).status).toBe(200);
  });

  test("a phone that lost the answer to its pairing asks again on the other way", async () => {
    for (const first of ["home", "away"] as const) {
      const s = openDoor(tempHome());
      const { link, port } = await openPairing(s.door);
      const away = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name: "Pocket", keyKind: "secure-enclave", login: LOGIN, host: HOST });
      const home = away.atHome(s.door.homePort as number);
      const [one, two] = first === "home" ? [home, away] : [away, home];
      const { status, json } = await one.pair(link);
      expect({ first, status }).toEqual({ first, status: 200 });
      Object.assign(two, { approvalKey: one.approvalKey, requestKey: one.requestKey, reveal: one.reveal, link: one.link, door: one.door });
      expect({ first, again: (await two.pair(link)).json }).toEqual({ first, again: json });
    }
  });

  test("the key there is the one in the code, and a stranger counts as nobody's failure", async () => {
    const { door, home, away } = await paired();
    const other = home.at(home.baseUrl.href);
    other.link = { ...(home.link as ProofPairingLink), signKey: (home.link as ProofPairingLink).agreeKey };
    expect(await other.machine().catch((error: Error) => error.message)).toBe("no answer: the certificate has another key");
    const port = door.homePort as number;
    const certificate = (await shownCertificate(port)).toString();
    for (let index = 0; index < 12; index += 1) {
      const stranger = tlsClient(port, certificate, `GET /app/v1/machine HTTP/1.1\r\nMonad-Device: ${crypto.randomUUID()}\r\n\r\n`);
      cleanups.push(() => {
        stranger.socket.destroy();
      });
      await waitFor(() => stranger.over, "the end");
      expect(stranger.text).toStartWith("HTTP/1.1 401 ");
    }
    expect(door.limiter.retryAfterSeconds()).toBeUndefined();
    expect((await away.machine()).status).toBe(200);
  });
});

describe("what the computer hears of it", () => {
  test("switched on it opens for the phones that are paired, and otherwise says what it waits for", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = openDoor(tempHome(false));
    expect(s.door.waysNow()).toEqual({ home: false, ways: [] });
    const waits = { home: true, ways: [], closed: { code: "nobody_paired", error: "no phone is paired" } } as const;
    expect(await s.door.setHome(true)).toEqual({ status: 200, body: waits });
    const phone = await pairedPhone(s.door);
    const ways = [{ kind: "home", hosts: ["127.0.0.1"], port: s.door.homePort as number }] as const;
    expect<unknown>(s.door.waysNow()).toEqual({ home: true, ways });
    expect((await phone.machine()).json.ways).toEqual(ways);
    expect((await phone.atHome(ways[0].port).machine()).json.ways).toEqual(ways);
    s.door.revoke(phone.deviceId as string, "computer");
    await s.door.refresh();
    // For a minute more it is open, and says so.
    expect<unknown>(s.door.waysNow()).toEqual({ home: true, ways });
    clock.by(PAIRING_KEPT_MS);
    await s.door.refresh();
    expect<unknown>(s.door.waysNow()).toEqual(waits);
  });

  test("a phone is told the addresses that the computer has now, and its name in the network as the last", async () => {
    const at = (address: string) => [{ address, family: "IPv4" as const, internal: false, netmask: "", mac: "", cidr: null }];
    const table = spyOn(os, "networkInterfaces").mockReturnValue({ en0: at("192.168.50.20") });
    cleanups.push(() => table.mockRestore());
    // The computer's own answers, and nothing of a test listens for the network.
    const listen = Server.prototype.listen as (...args: unknown[]) => Server;
    const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      return listen.call(this, args[0], "127.0.0.1", args[2]);
    } as typeof Server.prototype.listen);
    cleanups.push(() => spy.mockRestore());
    const { door, home } = await paired({ homeHost: undefined });
    const name = localName();
    const told = async () => (await home.machine()).json.ways;
    const ways = (...hosts: string[]) => [{ kind: "home", hosts: name === undefined ? hosts : [...hosts, name], port: door.homePort }];
    expect(await told()).toEqual(ways("192.168.50.20"));
    // Another network, without anybody asking the door to look.
    table.mockReturnValue({ en0: at("192.168.178.40"), en1: at("10.0.0.7"), utun3: at("100.101.102.103") });
    expect(await told()).toEqual(ways("192.168.178.40", "10.0.0.7"));
    table.mockReturnValue({});
    expect(await told()).toEqual([]);
  });

  test("a port that is taken is in its answer, and it tries again at once when it is asked again", async () => {
    const { port, free } = await holder();
    const s = openDoor(tempHome(false), { homePort: port });
    const phone = await pairedPhone(s.door);
    const closed = { code: "cannot_open", error: `port ${port} is in use by another program` };
    expect(await s.door.setHome(true)).toEqual({ status: 200, body: { home: true, ways: [], closed } });
    expect((await phone.machine()).json.ways).toEqual([]);
    await free();
    expect(await s.door.setHome(true)).toEqual({ status: 200, body: { home: true, ways: [{ kind: "home", hosts: ["127.0.0.1"], port }] } });
  });

  test("the reason is that of now: a port that was taken once is not blamed when another one is", async () => {
    const [home, app] = [await holder(), await holder()];
    await app.free();
    const s = openDoor(tempHome(), { homePort: home.port, port: app.port, removedKeptMs: 0 });
    const phone = await pairedPhone(s.door);
    const taken = (error: string): WaysResponse => ({ home: true, ways: [], closed: { code: "cannot_open", error } });
    expect(s.door.waysNow()).toEqual(taken(`port ${home.port} is in use by another program`));
    s.door.revoke(phone.deviceId as string, "computer");
    await waitFor(() => s.door.port === undefined, "the end of the app listener");
    await home.free();
    const other = await holder(app.port);
    cleanups.push(other.free);
    // The pairing that found no app listener is known for another minute, and needs the door that long.
    expect(await s.door.openPairing()).toMatchObject({ status: 503, body: { code: "app_port_unavailable" } });
    expect(s.door.waysNow()).toEqual(taken(`port ${app.port} on 127.0.0.1 is in use by another program`));
  });

  test("a file that monadd cannot read is said", async () => {
    const dir = tempHome(false);
    const s = openDoor(dir);
    writeFileSync(join(dir, "app.json"), "{", { mode: 0o600 });
    expect(await s.door.setHome(false)).toMatchObject({ status: 500, body: { code: "app_config", error: expect.stringContaining("is not valid JSON") } });
  });
});

describe("when the door is open", () => {
  test("not unless the person switched it on", async () => {
    const s = openDoor(tempHome(false));
    const phone = await pairedPhone(s.door);
    expect((await phone.machine()).status).toBe(200);
    expect(s.door.homePort).toBeUndefined();
    expect(s.lines.join("\n")).not.toContain("home network");
  });

  test("switched on it takes every address of the computer on its own port, and everything else stays on loopback", async () => {
    const asked: unknown[][] = [];
    // The app servers' listen is one of node:http's own in Bun.
    for (const { prototype } of [Server, HttpServer]) {
      const listen = prototype.listen as (...args: unknown[]) => Server;
      const spy = spyOn(prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
        asked.push(args.slice(0, 2));
        // Nothing of a test listens for the network.
        return listen.call(this, 0, "127.0.0.1", args[2]);
      } as typeof prototype.listen);
      cleanups.push(() => spy.mockRestore());
    }
    const s = openDoor(tempHome(), { homeHost: undefined, homePort: undefined });
    await pairedPhone(s.door);
    expect(asked).toEqual([
      [0, "127.0.0.1"],
      [0, "127.0.0.1"],
      [HOME_DOOR_PORT, "0.0.0.0"],
    ]);
  });

  test("only while a phone is paired or pairs, and a minute longer for the last one that the computer removed", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const s = openDoor(tempHome());
    await s.door.start();
    expect(s.door.homePort).toBeUndefined();
    const { id } = await openPairing(s.door);
    expect(await accepts(s.door.homePort as number)).toBe(true);
    s.door.pairings.cancel(id);
    const phone = await pairedPhone(s.door);
    const port = s.door.homePort as number;
    const stream = await phone.atHome(port).openStream();
    s.door.revoke(phone.deviceId as string, "computer");
    await stream.ended;
    await s.door.refresh();
    // One that is paired only here and was not connected would otherwise see a computer that is not there.
    clock.by(PAIRING_KEPT_MS - 10_000);
    await s.door.refresh();
    expect(said(await phone.atHome(port).machine())).toEqual(refused(401, "device_revoked"));
    clock.by(10_000);
    await s.door.refresh();
    expect({ app: s.door.port, home: s.door.homePort, accepts: await accepts(port) }).toEqual({ app: undefined, home: undefined, accepts: false });
  });

  test("nothing that was shut opens in the minute behind the last phone", async () => {
    const { port, free } = await holder();
    const s = openDoor(tempHome(), { homePort: port });
    const phone = await pairedPhone(s.door);
    expect(s.door.homePort).toBeUndefined();
    s.door.revoke(phone.deviceId as string, "computer");
    await free();
    const waits = { home: true, ways: [], closed: { code: "nobody_paired", error: "no phone is paired" } };
    for (const answer of [await s.door.setHome(true), await s.door.setHome(false), await s.door.setHome(true)]) {
      expect(answer).toMatchObject({ status: 200, body: { ways: [] } });
    }
    expect<unknown>(s.door.waysNow()).toEqual(waits);
    // On the way that was open the phone hears it.
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    // And a pairing opens both, as ever.
    await openPairing(s.door);
    expect(s.door.homePort).toBe(port);
  });

  test("nor does the app listener itself, where its port was taken", async () => {
    const before = openDoor(tempHome());
    const phone = await pairedPhone(before.door);
    await before.door.close();
    const { port, free } = await holder();
    const s = openDoor(before.dir, { port });
    await s.door.start();
    s.door.revoke(phone.deviceId as string, "computer");
    await free();
    await s.door.refresh();
    expect({ app: s.door.port, home: s.door.homePort }).toEqual({ app: undefined, home: undefined });
  });

  test("the last phone hears that it removed itself, behind which the door closes", async () => {
    const s = openDoor(tempHome());
    for (let round = 0; round < 20; round += 1) {
      const phone = await pairedPhone(s.door);
      const port = s.door.homePort as number;
      expect((await phone.atHome(port).send("DELETE", "/app/v1/device")).json).toEqual({ removed: true });
      await waitFor(async () => s.door.homePort === undefined && !(await accepts(port)), "the door to close");
    }
  });

  test("switched off it closes also when the database says nothing", async () => {
    const s = await paired();
    const port = s.door.homePort as number;
    const spy = spyOn(s.door.devices, "activeCount").mockImplementation(() => {
      throw new Error("database is locked");
    });
    cleanups.push(() => spy.mockRestore());
    setHome(s.dir, false);
    await s.door.refresh();
    expect({ home: s.door.homePort, accepts: await accepts(port) }).toEqual({ home: undefined, accepts: false });
  });

  test("a file that monadd cannot read now neither closes it nor keeps it shut for good", async () => {
    const s = openDoor(tempHome(), { retryMs: 50 });
    const phone = await pairedPhone(s.door);
    const port = s.door.homePort as number;
    writeFileSync(join(s.dir, "app.json"), "{", { mode: 0o600 });
    await s.door.refresh();
    // Nobody gets in meanwhile, on any way.
    expect(await phone.atHome(port).machine().catch((error: Error) => error.message)).toContain("unsigned answer: 421");
    setHome(s.dir, true);
    expect((await phone.atHome(port).machine()).status).toBe(200);
    await s.door.close();

    writeFileSync(join(s.dir, "app.json"), "{", { mode: 0o600 });
    const next = openDoor(s.dir, { retryMs: 50 });
    await next.door.start();
    expect(next.door.homePort).toBeUndefined();
    setHome(s.dir, true);
    await waitFor(() => next.door.homePort !== undefined, "the door to open", 5_000);
  });

  test("a phone finds it again when monadd was started again", async () => {
    const s = await paired();
    await s.door.close();
    const next = openDoor(s.dir);
    await next.door.start();
    const phone = s.home.atHome(next.door.homePort as number);
    expect(said(await phone.machine({ repeat: false }))).toEqual(refused(409, "door_changed"));
    expect((await phone.machine()).status).toBe(200);
  });

  test("with other keys of the computer it has another certificate, as the next code says", async () => {
    const s = await paired();
    rmSync(appKeysPath({ MONAD_HOME: s.dir }));
    const next = await pairedPhone(s.door, "Next");
    const home = next.atHome(s.door.homePort as number);
    expect((await home.machine()).status).toBe(200);
    expect(await s.home.atHome(s.door.homePort as number).machine().catch((error: Error) => error.message)).toBe("no answer: the certificate has another key");
  });

  test("a port that is taken is said once, the rest goes on, and the door opens when the port is free", async () => {
    const { port, free } = await holder();
    const servers = new Set<HttpServer>();
    const { listen } = HttpServer.prototype;
    const spy = spyOn(HttpServer.prototype, "listen").mockImplementation(function (this: HttpServer, ...args: unknown[]) {
      servers.add(this);
      return Reflect.apply(listen, this, args);
    } as typeof listen);
    cleanups.push(() => spy.mockRestore());
    const s = openDoor(tempHome(), { homePort: port, retryMs: 50 });
    const phone = await pairedPhone(s.door);
    expect((await phone.machine()).status).toBe(200);
    await waitFor(() => servers.size > 4, "some tries");
    expect(s.door.homePort).toBeUndefined();
    // Each try had an app server, and none of them stays behind. One can be at it now.
    expect([...servers].filter(({ listening }) => listening).length).toBeLessThanOrEqual(2);
    expect(s.lines.filter((line) => line.includes("home network"))).toEqual([
      `monadd: the door for the home network cannot open: port ${port} is in use by another program; monadd goes on without it`,
    ]);
    await free();
    await waitFor(() => s.door.homePort === port, "the door");
    expect((await phone.atHome(port).machine()).status).toBe(200);
  });

  test("a program that monadd starts while it is open keeps neither its port nor who came through it", async () => {
    const { port, free } = await holder();
    await free();
    const s = await paired({ homePort: port });
    const stream = await s.home.openStream();
    // As agents are started, which live on when the door closes.
    const program = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60_000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    cleanups.push(() => {
      program.kill();
      return program.exited.then(() => {});
    });
    setHome(s.dir, false);
    await s.door.refresh();
    await stream.ended;
    expect({ home: s.door.homePort, accepts: await accepts(port) }).toEqual({ home: undefined, accepts: false });
    setHome(s.dir, true);
    await s.door.refresh();
    expect(s.door.homePort).toBe(port);
    expect((await s.home.machine()).status).toBe(200);
    expect(program.exitCode).toBeNull();
  });

  test("switched off it cuts what came through it at once, and leaves a stream over Tailscale alone", async () => {
    const s = await paired();
    const port = s.door.homePort as number;
    const [there, here] = [await s.away.openStream(), await s.home.openStream()];
    const held = s.home.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const never = Promise.withResolvers<void>();
    cleanups.push(() => never.resolve());
    const answer = s.home.deliver(held, { hold: { at: held.headBytes, until: never.promise } }).catch((error: Error) => error.message);
    await waitFor(() => s.door.connections.count(s.home.deviceId) === 3, "the streams and the request");
    const since = performance.now();
    await s.door.setHome(false);
    await here.ended;
    expect(await answer).toContain("no answer");
    expect(performance.now() - since).toBeLessThan(LAST_READ_MS);
    expect({ home: s.door.homePort, accepts: await accepts(port) }).toEqual({ home: undefined, accepts: false });
    await waitFor(() => s.door.connections.count(s.home.deviceId) === 1 && s.door.streams.count(s.home.deviceId) === 1, "monadd to forget them");
    // The other stream hears of what happens after that.
    const before = there.events.length;
    await s.manager.create({ cwd: s.dir });
    await waitFor(() => there.events.length > before, "news on the stream over Tailscale");
    expect((await s.away.machine()).status).toBe(200);
  });
});

describe("a revocation", () => {
  test("ends the phone's connections on every way, and nobody else's", async () => {
    const s = await paired();
    const other = (await pairedPhone(s.door, "Other")).atHome(s.door.homePort as number);
    const kept = await other.openStream();
    const streams = [await s.home.openStream(), await s.away.openStream()];
    // An answer that is out already, on a connection that says nothing more. Its phone reads on, or does not.
    const get = () => s.home.prepare("GET", "/app/v1/machine").bytes;
    const port = s.door.homePort as number;
    const certificate = (await shownCertificate(port)).toString();
    const [reads, stopped] = [tlsClient(port, certificate, get()), tlsClient(port, certificate, get())];
    cleanups.push(() => {
      reads.socket.destroy();
      stopped.socket.destroy();
    });
    await waitFor(() => reads.size > 0 && stopped.size > 0, "both answers");
    stopped.socket.pause();
    s.door.revoke(s.home.deviceId as string, "computer");
    await Promise.all(streams.map(({ ended }) => ended));
    await waitFor(() => reads.over, "the connection to be cut", LAST_READ_MS + 10_000);
    stopped.socket.resume();
    await waitFor(() => stopped.over, "the other one", LAST_READ_MS + 10_000);
    const before = kept.events.length;
    await s.manager.create({ cwd: s.dir });
    await waitFor(() => kept.events.length > before, "news on the other phone's stream");
    expect((await other.machine()).status).toBe(200);
  });
});
