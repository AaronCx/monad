import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { createServer, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, publicKeyOf, RELAY_JOINED_MOST, relayName, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { createRelay, type RelayOptions } from "../../cli/src/relay.ts";
import { createDirectDoor, WAITING_MOST } from "../src/app/direct.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { LAST_READ_MS } from "../src/app/http.ts";
import { PAIRING_KEPT_MS } from "../src/app/pairing.ts";
import { openRelayLine } from "../src/app/relay-line.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { throughRelay } from "./fixtures/through-relay.ts";
import { shownCertificate, type TlsClient, tlsClient } from "./fixtures/tls-client.ts";
import { clockAhead, waitFor } from "./helpers.ts";

/**
 * A phone that comes over a relay (decision record 0023, "The relay"): monad's own relay, monadd's line to it, the door that
 * this leads to and the app's routes, all on this computer. What is one with the other two ways, when the line stands, what
 * ends it, and what the relay gets to see. The relay by itself is in apps/cli/test/relay.test.ts, the line in relay-line.test.ts.
 */

setDefaultTimeout(60_000);

const HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** A home with the computer's keys, so that a relay can be told its name before anybody paired. */
function tempHome(way: { home?: boolean; relay?: string } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-relay-")));
  cleanups.push(() => removeDir(dir));
  const machineId = crypto.randomUUID();
  const save = (now: { home?: boolean; relay?: string }): void => writeAppConfig({ machineId, address: `https://${HOST}`, ...now }, join(dir, "app.json"));
  save(way);
  const { signKey } = ensureAppKeys(appKeysPath({ MONAD_HOME: dir }));
  return { dir, save, name: relayName(signKey) };
}

/** A relay on this computer for that name, and every byte that came to it from either side. */
async function openRelay(name: string, { port = 0, ...options }: Partial<RelayOptions> & { port?: number } = {}) {
  const seen: Buffer[] = [];
  const came: Socket[] = [];
  const relay = createRelay({
    allow: [name],
    addressOf: (socket) => {
      came.push(socket);
      socket.on("data", (bytes: Buffer) => seen.push(bytes));
      return "127.0.0.1";
    },
    ...options,
  });
  const at = await relay.listen(port, ["127.0.0.1"]);
  cleanups.push(() => relay.close());
  return { relay, port: at, address: `127.0.0.1:${at}`, came, seen: () => Buffer.concat(seen).toString("latin1") };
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
  return { door, store, manager, relayLines: () => lines.filter((line) => line.includes("relay")) };
}

async function openPairing(door: AppDoor): Promise<{ id: string; link: ProofPairingLink; port: number }> {
  const answer = await door.openPairing();
  expect(answer.status).toBe(201);
  const { id, link, appPort } = answer.body as OpenPairingResponse;
  return { id, link: parseProofPairingLink(link) as ProofPairingLink, port: appPort };
}

/** Pairs a phone over the listener behind Tailscale. */
async function pairedPhone(door: AppDoor, name = "Pocket", opened = openPairing(door)): Promise<TestPhone> {
  const { id, link, port } = await opened;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST });
  await phone.pair(link);
  await phone.collect();
  expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}

const shownAt = async (place: number | Promise<Socket>): Promise<string> => (await shownCertificate(await place)).toString();
const standing = (door: AppDoor) => door.waysNow().relay?.state;

/** A computer with all three ways, and one phone on each. */
async function paired(options: { relay?: Partial<RelayOptions>; door?: Partial<AppDoorOptions> } = {}) {
  const home = tempHome();
  const relay = await openRelay(home.name, options.relay);
  home.save({ home: true, relay: relay.address });
  const s = openDoor(home.dir, options.door);
  const away = await pairedPhone(s.door);
  await waitFor(() => standing(s.door) === "connected", "the line");
  return { ...home, ...s, relay, away, atHome: away.atHome(s.door.homePort as number), far: away.overRelay(relay.port, home.name) };
}

const said = ({ status, json, signed }: PhoneResponse) => ({ status, code: json?.error?.code, signed });
const refused = (status: number, code: string, signed = true) => ({ status, code, signed });
const failure = (answer: Promise<unknown>): Promise<string> => answer.then(() => "", (error: Error) => error.message);

describe("a phone over the relay", () => {
  test("reads, searches and has a stream, and the computer proves itself to it with the key of the pairing", async () => {
    const { door, far, relay, name } = await paired();
    const machine = await far.machine();
    expect(said(machine)).toEqual({ status: 200, code: undefined, signed: true });
    expect(machine.json.ways).toEqual([
      { kind: "home", hosts: ["127.0.0.1"], port: door.homePort },
      { kind: "relay", host: "127.0.0.1", port: relay.port, name },
    ]);
    expect((await far.send("POST", "/app/v1/search", { body: { q: "zebra" } })).status).toBe(200);
    const stream = await far.openStream();
    await waitFor(() => stream.events.length > 0, "the stream's first event");
    const other = far.overRelay(relay.port, name);
    other.link = { ...(far.link as ProofPairingLink), signKey: (far.link as ProofPairingLink).agreeKey };
    expect(await failure(other.machine())).toBe("no answer: the certificate has another key");
    stream.close();
  });

  test("has one book with the other ways: a request that ran on one is refused as repeated on another", async () => {
    const { far, atHome } = await paired();
    for (const [first, second] of [[far, atHome], [atHome, far]] as const) {
      const request = first.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
      const there = { ...request, bytes: Buffer.from(request.bytes.toString("latin1").replace(`host: ${first.host}\r\n`, `host: ${second.host}\r\n`), "latin1") };
      expect((await first.deliver(request)).status).toBe(200);
      expect(said(await second.deliver(there))).toEqual(refused(409, "request_repeated"));
    }
  });

  test("lets the relay see that they talk and nothing of what: no device's id, no session's, no address of a route", async () => {
    const { dir, far, relay, name, manager } = await paired();
    const { id } = await manager.create({ backend: "claude-acp", cwd: dir });
    const answer = await far.send("GET", `/app/v1/sessions/${id}`);
    expect(answer.json.id).toBe(id);
    const { deviceId = "" } = far;
    const seen = relay.seen();
    for (const secret of [deviceId, id, "/app/v1", "monad-device", HOST, far.link?.machineId as string]) {
      expect({ secret, seen: seen.toLowerCase().includes(secret.toLowerCase()) }).toEqual({ secret, seen: false });
    }
    // It did hear all of both, and this is what it knows.
    expect(seen).toContain(`CONNECT ${name}:7333 HTTP/1.1\r\n`);
    expect(seen.length).toBeGreaterThan(2_000);
  });

  test("a stranger there hears the bare 401 of every door, and nobody pairs through it", async () => {
    const { door, relay, name } = await paired();
    const { link } = await openPairing(door);
    const certificate = await shownAt(throughRelay(relay.port, name));
    for (const id of [crypto.randomUUID(), link.pairingId]) {
      const stranger = tlsClient(await throughRelay(relay.port, name), certificate, `GET /app/v1/machine HTTP/1.1\r\nMonad-Device: ${id}\r\n\r\n`);
      await waitFor(() => stranger.over, "the end");
      expect(stranger.text).toBe("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    }
    expect(door.limiter.retryAfterSeconds()).toBeUndefined();
  });

  test("nor behind the request of a phone that the door knows: it reads only the first of a connection", async () => {
    const { door, far, relay, name } = await paired();
    const { link, id } = await openPairing(door);
    const next = new TestPhone({ baseUrl: `http://127.0.0.1:${door.port}`, name: "Next", keyKind: "secure-enclave" }).overRelay(relay.port, name);
    const pair = () => next.prepare("POST", "/app/v1/pair", { body: next.pairRequest(link) });
    // The same connection, kept.
    expect((await far.machine()).status).toBe(200);
    expect(said(await far.deliver(pair(), { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    expect(door.pairings.status(id)).toMatchObject({ state: "open" });
    // One that began at home gets no further there either.
    const atHome = next.atHome(door.homePort as number);
    expect((await atHome.pair(link)).status).toBe(200);
    const collect = atHome.prepare("POST", "/app/v1/pair/token", { body: { pairingId: id, reveal: atHome.reveal } });
    const there = Buffer.from(collect.bytes.toString("latin1").replace(`host: ${atHome.host}\r\n`, `host: ${next.host}\r\n`), "latin1");
    expect((await far.machine()).status).toBe(200);
    expect(said(await far.deliver({ ...collect, bytes: there }, { unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    expect((await atHome.deliver(collect)).json).toEqual({ status: "waiting" });
  });

  test("32 MiB arrive whole both ways through relay and door", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const name = relayName(publicKeyOf(privateKey));
    const bytes = randomBytes(32 * 1024 * 1024);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const head = `GET / HTTP/1.1\r\nMonad-Device: ${crypto.randomUUID()}\r\n\r\n`;
    const [up, down] = [createHash("sha256"), createHash("sha256")];
    let came = 0;
    const app = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (part: Buffer) => {
        up.update(part.subarray(Math.max(0, head.length - came)));
        came += part.length;
        if (came === head.length + bytes.length) {
          socket.write(bytes);
        }
      });
    });
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const door = createDirectDoor({ signPrivateKey: privateKey, appPort: (app.address() as { port: number }).port, knows: () => true });
    const relay = await openRelay(name);
    const line = openRelayLine({ place: { host: "127.0.0.1", port: relay.port }, signPrivateKey: privateKey, doorPort: await door.listen(0, "127.0.0.1") });
    cleanups.push(() => {
      line.close();
      door.close();
      app.close();
    });
    await line.tryNow();
    const phone = tlsClient(await throughRelay(relay.port, name), door.certificate);
    cleanups.push(() => phone.socket.destroy());
    phone.socket.on("data", (part: Buffer) => down.update(part));
    phone.socket.write(Buffer.concat([Buffer.from(head), bytes]));
    await waitFor(() => phone.size >= bytes.length, "both ways", 50_000);
    expect({ up: up.digest("hex"), size: phone.size, down: down.digest("hex") }).toEqual({ up: sha, size: bytes.length, down: sha });
  });
});

describe("what ends a phone's connections", () => {
  test("its removal ends those on every way, and another phone's stay", async () => {
    const { door, away, atHome, far, relay, name } = await paired();
    const other = (await pairedPhone(door, "Other")).overRelay(relay.port, name);
    const stays = await other.openStream();
    // Two streams of a kind for a phone, so the third is of the other one's.
    const streams = [await away.openStream(), await far.openStream()];
    const kept = atHome.prepare("GET", "/app/v1/machine");
    expect((await atHome.deliver(kept)).status).toBe(200);
    door.revoke(far.deviceId as string, "computer");
    await Promise.all(streams.map(({ ended }) => ended));
    for (const phone of [away, atHome, far]) {
      expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    }
    expect((await other.machine()).status).toBe(200);
    stays.close();
  });

  test("switching the relay off ends those through it at once, and leaves the others alone", async () => {
    const { door, away, atHome, far, relay } = await paired();
    const streams = { away: await away.openStream(), far: await far.openStream() };
    const since = performance.now();
    expect(await door.setRelay(null)).toEqual({ status: 200, body: { home: true, ways: [{ kind: "home", hosts: ["127.0.0.1"], port: door.homePort as number }] } });
    await streams.far.ended;
    // By the end of the door behind the line, and not by the time that a last answer has.
    expect(performance.now() - since).toBeLessThan(LAST_READ_MS / 2);
    await waitFor(() => relay.came.every(({ destroyed }) => destroyed), "every connection at the relay to end", 10_000);
    expect(await failure(far.machine())).toBe("no answer: the relay says HTTP/1.1 502 Bad Gateway");
    expect((await atHome.machine()).status).toBe(200);
    let over = false;
    void streams.away.ended.then(() => {
      over = true;
    });
    await Bun.sleep(100);
    expect(over).toBe(false);
    streams.away.close();
  });

  test("switching the home network's door off leaves a phone over the relay alone", async () => {
    const { door, atHome, far } = await paired();
    const stream = { home: await atHome.openStream(), far: await far.openStream() };
    await door.setHome(false);
    await stream.home.ended;
    expect((await far.machine()).status).toBe(200);
    let over = false;
    void stream.far.ended.then(() => {
      over = true;
    });
    await Bun.sleep(100);
    expect(over).toBe(false);
    stream.far.close();
  });

  test("the last phone hears over the relay that it removed itself, behind which the line ends", async () => {
    const home = tempHome();
    let round = 0;
    // Each phone at an address of its own: the relay lets one address come only so often within a second.
    const relay = await openRelay(home.name, { addressOf: () => `198.51.100.${round}` });
    home.save({ relay: relay.address });
    const s = openDoor(home.dir);
    for (; round < 10; round += 1) {
      const phone = await pairedPhone(s.door);
      await waitFor(() => standing(s.door) === "connected", "the line");
      const far = phone.overRelay(relay.port, home.name);
      expect((await far.send("DELETE", "/app/v1/device")).json).toEqual({ removed: true });
      await waitFor(() => standing(s.door) === "nobody_paired" && relay.came.every(({ destroyed }) => destroyed), "the end of the line", 10_000);
    }
  });

  test("a phone that is removed while its request still comes hears so, also where a pairing keeps the app listener open", async () => {
    // Without the minute that the line has behind the last phone: the answer alone holds it.
    const { door, far, relay } = await paired({ door: { removedKeptMs: 0 } });
    const request = far.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const rest = Promise.withResolvers<void>();
    cleanups.push(() => rest.resolve());
    const answer = far.deliver(request, { hold: { at: request.headBytes, until: rest.promise } });
    answer.catch(() => {});
    await waitFor(() => door.connections.count(far.deviceId as string) === 1, "the request");
    await openPairing(door);
    door.revoke(far.deviceId as string, "computer");
    await door.refresh();
    expect(standing(door)).toBe("connected");
    rest.resolve();
    expect(said(await answer)).toEqual(refused(401, "device_revoked"));
    await waitFor(() => standing(door) === "nobody_paired" && relay.came.every(({ destroyed }) => destroyed), "the end of the line", 10_000);
  });

  /** One phone over the relay, which the computer removes while `expose --home` opens a door, before monadd looks at the line again. */
  async function removedAtExpose(options: Partial<AppDoorOptions> = {}) {
    const home = tempHome();
    const relay = await openRelay(home.name);
    home.save({ relay: relay.address });
    let remove = (): void => {};
    const log = (line: string): void => {
      if (line.startsWith("monadd: the door for the home network")) {
        remove();
      }
    };
    const { door } = openDoor(home.dir, { ...options, log });
    const far = (await pairedPhone(door)).overRelay(relay.port, home.name);
    await waitFor(() => standing(door) === "connected", "the line");
    const expose = async (): Promise<void> => {
      remove = () => void door.revoke(far.deviceId as string, "computer");
      await door.setHome(true);
      await door.refresh();
      expect(door.devices.activeCount()).toBe(0);
    };
    return { door, far, expose };
  }

  test("the last phone that the computer removes while the door for the home network opens, or cannot, has its minute over the relay", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => other.close());
    for (const homePort of [0, (other.address() as { port: number }).port]) {
      const { door, far, expose } = await removedAtExpose({ homePort });
      await expose();
      expect({ opened: door.homePort !== undefined, line: standing(door) }).toEqual({ opened: homePort === 0, line: "connected" });
      expect(said(await far.machine())).toEqual(refused(401, "device_revoked"));
    }
  });

  test("and the answer to what it asked before goes out whole there, also without that minute", async () => {
    const { door, far, expose } = await removedAtExpose({ removedKeptMs: 0 });
    const request = far.prepare("POST", "/app/v1/search", { body: { q: "zebra" } });
    const rest = Promise.withResolvers<void>();
    cleanups.push(() => rest.resolve());
    const answer = far.deliver(request, { hold: { at: request.headBytes, until: rest.promise } });
    answer.catch(() => {});
    await waitFor(() => door.connections.count(far.deviceId as string) === 1, "the request");
    await expose();
    expect(standing(door)).toBe("connected");
    rest.resolve();
    expect(said(await answer)).toEqual(refused(401, "device_revoked"));
    await waitFor(() => standing(door) === "nobody_paired", "the end of the line", 10_000);
  });
});

describe("a flood", () => {
  /** Connections that say nothing behind the relay's answer, or at the door for the home network. */
  async function silent(count: number, one: () => Promise<TlsClient>): Promise<TlsClient[]> {
    const made: TlsClient[] = [];
    for (let index = 0; index < count; index += 1) {
      made.push(await one());
      cleanups.push(() => made[index]?.socket.destroy());
    }
    return made;
  }

  test("through the relay takes no place of a phone at home, nor of one that is through there from another address", async () => {
    let from = "198.51.100.20";
    const { door, atHome, far, relay, name } = await paired({ relay: { addressOf: () => from } });
    const stream = await far.openStream();
    const [atHomes, atRelays] = [await shownAt(door.homePort as number), await shownAt(throughRelay(relay.port, name))];
    // Somebody at home who has said nothing yet is the oldest that waits, and the first to go where the places are shared.
    const [slow] = await silent(1, async () => tlsClient(door.homePort as number, atHomes));
    from = "203.0.113.66";
    // As many as the relay lets one address have there: some more each second.
    const flood: TlsClient[] = [];
    cleanups.push(() => flood.forEach(({ socket }) => socket.destroy()));
    await waitFor(async () => {
      const through = Array.from({ length: 20 }, () => throughRelay(relay.port, name).then((socket) => tlsClient(socket, atRelays), () => undefined));
      flood.push(...(await Promise.all(through)).filter((one) => one !== undefined));
      return flood.length > RELAY_JOINED_MOST;
    }, "more than have a place");
    await waitFor(() => flood.filter(({ over }) => !over).length < RELAY_JOINED_MOST, "the relay's own limit");
    expect(slow?.over).toBe(false);
    expect((await atHome.machine()).status).toBe(200);
    from = "198.51.100.20";
    expect((await far.machine()).status).toBe(200);
    let over = false;
    void stream.ended.then(() => {
      over = true;
    });
    await Bun.sleep(100);
    expect(over).toBe(false);
    stream.close();
  });

  test("at home takes no place of a phone that comes through the relay", async () => {
    const { door, far, relay, name } = await paired();
    const slow = await throughRelay(relay.port, name);
    cleanups.push(() => slow.destroy());
    const certificate = await shownAt(door.homePort as number);
    const flood = await silent(WAITING_MOST + 20, async () => tlsClient(door.homePort as number, certificate));
    await waitFor(() => flood.filter(({ over }) => !over).length === WAITING_MOST, "that door's own limit");
    expect(slow.destroyed).toBe(false);
    expect((await far.machine()).status).toBe(200);
  });
});

describe("when the line stands", () => {
  test("not unless the person named a relay, and only while a phone is paired, and a minute longer for the last one that the computer removed", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const home = tempHome();
    const relay = await openRelay(home.name);
    const s = openDoor(home.dir);
    const first = await pairedPhone(s.door);
    expect({ ways: s.door.waysNow(), came: relay.came.length }).toEqual({ ways: { home: false, ways: [] }, came: 0 });
    s.door.revoke(first.deviceId as string, "computer");
    home.save({ relay: relay.address });
    await s.door.refresh();
    // That minute is for the ways that were open. This one was not.
    expect({ port: s.door.port !== undefined, came: relay.came.length }).toEqual({ port: true, came: 0 });
    const { id } = await openPairing(s.door);
    const nobody: WaysResponse = { home: false, ways: [], relay: { address: relay.address, name: home.name, state: "nobody_paired" } };
    expect({ ways: s.door.waysNow(), came: relay.came.length }).toEqual({ ways: nobody, came: 0 });
    s.door.pairings.cancel(id);
    const phone = await pairedPhone(s.door);
    await waitFor(() => standing(s.door) === "connected", "the line");
    // The last phone goes while a pairing is open: the app listener stays for that, and the line only for the minute of the phone.
    await openPairing(s.door);
    s.door.revoke(phone.deviceId as string, "computer");
    clock.by(PAIRING_KEPT_MS - 10_000);
    await s.door.refresh();
    expect(standing(s.door)).toBe("connected");
    expect(said(await phone.overRelay(relay.port, home.name).machine())).toEqual(refused(401, "device_revoked"));
    clock.by(10_000);
    await s.door.refresh();
    expect(s.door.waysNow()).toEqual(nobody);
    expect(s.door.port).toBeDefined();
    await waitFor(() => relay.came.every(({ destroyed }) => destroyed), "the end of the line");
    expect(s.relayLines()).toEqual([`monadd: the line to the relay at ${relay.address} stands`, `monadd: the line to the relay at ${relay.address} ended`]);
  });

  test("while only the relay is on, nothing of monadd's can be reached from the network", async () => {
    const asked: unknown[][] = [];
    const home = tempHome();
    const relay = await openRelay(home.name);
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
    home.save({ relay: relay.address });
    const s = openDoor(home.dir, { homeHost: undefined, homePort: undefined });
    const phone = await pairedPhone(s.door);
    await waitFor(() => standing(s.door) === "connected", "the line");
    expect((await phone.overRelay(relay.port, home.name).machine()).json.ways).toEqual([{ kind: "relay", host: "127.0.0.1", port: relay.port, name: home.name }]);
    // The app listener, and the door and its app server for the relay.
    expect(asked).toEqual([[0, "127.0.0.1"], [0, "127.0.0.1"], [0, "127.0.0.1"]]);
    expect(s.door.homePort).toBeUndefined();
  });

  test("a phone is told of the relay also while that is away, and finds the computer when it is back", async () => {
    const { door, away, far, relay, name, relayLines } = await paired();
    const way = { kind: "relay", host: "127.0.0.1", port: relay.port, name };
    relay.relay.close();
    await waitFor(() => standing(door) === "unreachable", "the end of the line");
    expect((await away.machine()).json.ways).toContainEqual(way);
    await waitFor(() => door.waysNow().relay?.error === "it takes no connection (ECONNREFUSED)", "the first try");
    const next = await openRelay(name, { port: relay.port });
    await waitFor(() => standing(door) === "connected", "the line", 10_000);
    expect((await far.machine()).status).toBe(200);
    expect(next.came.length).toBeGreaterThan(0);
    const line = `monadd: the line to the relay at ${relay.address}`;
    expect(relayLines()).toEqual([
      `${line} stands`,
      `${line} does not stand: the connection ended. monadd tries again`,
      `${line} does not stand: it takes no connection (ECONNREFUSED). monadd tries again`,
      `${line} stands`,
    ]);
  });

  test("with other keys the computer has another name there, which the relay has to be told", async () => {
    const { dir, door, name, relay, relayLines } = await paired();
    rmSync(appKeysPath({ MONAD_HOME: dir }));
    await pairedPhone(door, "Next");
    await waitFor(() => standing(door) === "refused", "the relay's no");
    const now = door.waysNow();
    const next = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: dir })).signKey);
    expect(next).not.toBe(name);
    expect(now.relay).toEqual({ address: relay.address, name: next, state: "refused" });
    expect(now.ways).toContainEqual({ kind: "relay", host: "127.0.0.1", port: relay.port, name: next });
    expect(relayLines().at(-1)).toBe(`monadd: the line to the relay at ${relay.address} is refused: it has to run with --allow ${next}. monadd tries again`);
  });

  test("a file that monadd cannot read now neither ends it nor keeps it down for good", async () => {
    const { dir, save, door, far, relay } = await paired({ door: { retryMs: 50 } });
    const { length } = relay.came;
    writeFileSync(join(dir, "app.json"), "{", { mode: 0o600 });
    await door.refresh();
    expect(standing(door)).toBe("connected");
    // Nobody gets in meanwhile, on any way.
    expect(await failure(far.machine())).toContain("unsigned answer: 421");
    save({ relay: relay.address });
    expect((await far.machine()).status).toBe(200);
    // The line is the first one: what came since are the phone's connections, two for each.
    expect(relay.came.slice(0, length).some(({ destroyed }) => !destroyed)).toBe(true);
    await door.close();
    writeFileSync(join(dir, "app.json"), "{", { mode: 0o600 });
    const next = openDoor(dir, { retryMs: 50 });
    await next.door.start();
    expect(standing(next.door)).toBeUndefined();
    save({ relay: relay.address });
    await waitFor(() => standing(next.door) === "connected", "the line", 5_000);
  });

  test("switched off it ends also when the database says nothing", async () => {
    const { save, door, relay } = await paired();
    const spy = spyOn(door.devices, "activeCount").mockImplementation(() => {
      throw new Error("database is locked");
    });
    save({ home: true });
    await door.refresh();
    spy.mockRestore();
    expect(standing(door)).toBeUndefined();
    await waitFor(() => relay.came.every(({ destroyed }) => destroyed), "the end of the line", 10_000);
  });

  test("a monadd that ends takes it along, and the next one has it again", async () => {
    const { dir, door, far, relay } = await paired();
    const stream = await far.openStream();
    await door.close();
    await stream.ended;
    await waitFor(() => relay.came.every(({ destroyed }) => destroyed), "every connection at the relay to end", 10_000);
    const next = openDoor(dir);
    await next.door.start();
    await waitFor(() => standing(next.door) === "connected", "the line");
    expect(said(await far.machine({ repeat: false }))).toEqual(refused(409, "door_changed"));
    expect((await far.machine()).status).toBe(200);
  });
});

describe("what the computer hears when it names one", () => {
  test("how the first try went, and the name for --allow before anybody is paired", async () => {
    const { dir, name, save } = tempHome();
    const relay = await openRelay(name);
    const s = openDoor(dir);
    const nobody: WaysResponse = { home: false, ways: [], relay: { address: relay.address, name, state: "nobody_paired" } };
    expect(await s.door.setRelay(relay.address)).toEqual({ status: 200, body: nobody });
    await pairedPhone(s.door);
    const ways = (port: number) => [{ kind: "relay" as const, host: "127.0.0.1", port, name }];
    expect(await s.door.setRelay(relay.address)).toEqual({ status: 200, body: { home: false, ways: ways(relay.port), relay: { address: relay.address, name, state: "connected" } } });
    // Another one instead: the line to the first ends.
    const other = await openRelay(relayName(publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey)));
    expect(await s.door.setRelay(other.address)).toEqual({ status: 200, body: { home: false, ways: ways(other.port), relay: { address: other.address, name, state: "refused" } } });
    await waitFor(() => relay.came.every(({ destroyed }) => destroyed), "the end of the first line");
    other.relay.close();
    // Asked for again it tries at once, whenever the next time would have been.
    await waitFor(() => standing(s.door) === "unreachable", "the end of the second line");
    for (let round = 0; round < 3; round += 1) {
      const down = await s.door.setRelay(other.address);
      expect(down.body).toMatchObject({ relay: { state: "unreachable", error: "it takes no connection (ECONNREFUSED)" } });
    }
    // Each reason once, however often it was tried.
    expect(s.relayLines().filter((line) => line.includes("ECONNREFUSED"))).toHaveLength(1);
    save({});
    await s.door.refresh();
    expect(s.door.waysNow()).toEqual({ home: false, ways: [] });
  });

  test("an answer comes also while the relay says nothing", async () => {
    const { dir } = tempHome();
    const mute = createServer();
    await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => mute.close());
    const s = openDoor(dir);
    await pairedPhone(s.door);
    const since = performance.now();
    const { body } = await s.door.setRelay(`127.0.0.1:${(mute.address() as { port: number }).port}`);
    expect(body).toMatchObject({ relay: { state: "trying" } });
    expect(performance.now() - since).toBeLessThan(8_000);
  });

  test("it is not the way for a new phone, and a file that monadd cannot read is said", async () => {
    const { dir } = tempHome();
    const s = openDoor(dir);
    const { machineId } = s.door.config() ?? {};
    writeAppConfig({ machineId: machineId as string }, join(dir, "app.json"));
    // It can be there before every other way.
    expect(await s.door.setRelay("127.0.0.1:1")).toMatchObject({ status: 200, body: { relay: { state: "nobody_paired" } } });
    expect(await s.door.openPairing()).toMatchObject({ status: 409, body: { code: "no_address" } });
    expect(await s.door.setRelay(null)).toEqual({ status: 200, body: { home: false, ways: [] } });
    writeFileSync(join(dir, "app.json"), "{", { mode: 0o600 });
    expect(await s.door.setRelay(null)).toMatchObject({ status: 500, body: { code: "app_config", error: expect.stringContaining("is not valid JSON") } });
  });

  test("a computer that has no keys yet gets them, and one whose phones know others does not", async () => {
    const { dir } = tempHome();
    const path = appKeysPath({ MONAD_HOME: dir });
    rmSync(path);
    const s = openDoor(dir);
    const first = (await s.door.setRelay("127.0.0.1:1")).body as WaysResponse;
    expect(first.relay?.name).toBe(relayName(ensureAppKeys(path).signKey));
    await pairedPhone(s.door);
    await s.door.close();
    rmSync(path);
    const next = openDoor(dir);
    const { body } = await next.door.setRelay("127.0.0.1:1");
    expect(body).toEqual({ home: false, ways: [], relay: { address: "127.0.0.1:1", state: "unreachable", error: expect.stringContaining("is missing: put it back, or pair every phone again") } });
  });

  test("with a new file of keys the name is that of the next phone's, also in the minute in which the door still answers with the old ones", async () => {
    const ends = [
      async (door: AppDoor) => door.revoke((await pairedPhone(door)).deviceId as string, "computer"),
      async (door: AppDoor) => door.pairings.cancel((await openPairing(door)).id),
    ];
    for (const end of ends) {
      const { dir, name } = tempHome();
      const path = appKeysPath({ MONAD_HOME: dir });
      const { door } = openDoor(dir);
      await end(door);
      await door.refresh();
      expect(door.port).toBeDefined();
      rmSync(path);
      const { relay: told } = (await door.setRelay("127.0.0.1:1")).body as WaysResponse;
      const next = relayName(ensureAppKeys(path).signKey);
      expect(next).not.toBe(name);
      expect(told).toEqual({ address: "127.0.0.1:1", name: next, state: "nobody_paired" });
      // A relay that runs with it lets the computer in once the next phone is paired.
      await door.setRelay((await openRelay(next)).address);
      await pairedPhone(door, "Next");
      await waitFor(() => standing(door) === "connected", "the line");
    }
  });

  test("so it is while the line of the last phone still stands, and that one hears of its removal all the same", async () => {
    const { dir, door, far, relay } = await paired();
    const path = appKeysPath({ MONAD_HOME: dir });
    door.revoke(far.deviceId as string, "computer");
    rmSync(path);
    const { body } = await door.setRelay(relay.address);
    expect(body).toMatchObject({ relay: { name: relayName(ensureAppKeys(path).signKey), state: "connected" } });
    expect(said(await far.machine())).toEqual(refused(401, "device_revoked"));
  });

  test("a phone that is about to pair knows the keys of its code, so until then the name stays that of these", async () => {
    const { dir, name } = tempHome();
    const relay = await openRelay(name);
    const { door } = openDoor(dir);
    const opened = openPairing(door);
    await opened;
    rmSync(appKeysPath({ MONAD_HOME: dir }));
    expect((await door.setRelay(relay.address)).body).toMatchObject({ relay: { name, state: "nobody_paired" } });
    await pairedPhone(door, "Next", opened);
    await waitFor(() => standing(door) === "connected", "the line");
    expect(door.waysNow().relay?.name).toBe(name);
  });
});
