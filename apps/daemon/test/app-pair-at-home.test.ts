import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAppKeys, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type AppConfig, NO_TAILNET_ADDRESS, OpenPairingResponseSchema, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { createDirectDoor } from "../src/app/direct.ts";
import { AppDoor, type AppDoorOptions } from "../src/app/door.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";

/**
 * Pairing in the network at home, on a computer without Tailscale and on one with it (decision record 0023, "Pairing at
 * home"): which code there is when, what a phone signs from then on, whatever ways the computer gets and loses, and what
 * somebody in the same network gets who tries. The door listens on 127.0.0.1 in every test. That nobody pairs through a relay
 * is in app-relay.test.ts, and the whole of it against a real monadd in app-pairing-examples.test.ts.
 */

setDefaultTimeout(60_000);

const HOST = "machine.example.ts.net:7443";
const TAILNET = `https://${HOST}`;
const LOGIN = "phone-owner@example.com";

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** A computer with these ways in its app.json, which `save` changes as the commands do. */
function computer(ways: Partial<AppConfig>) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-pair-")));
  cleanups.push(() => removeDir(dir));
  const machineId = crypto.randomUUID();
  const save = (now: Partial<AppConfig>): void => writeAppConfig({ machineId, ...now }, join(dir, "app.json"));
  save(ways);
  return { dir, save, ...openDoor(dir) };
}

function openDoor(dir: string, options: Partial<AppDoorOptions> = {}) {
  const env = { ...process.env, MONAD_HOME: dir };
  const dbPath = join(dir, "monad.db");
  const store = new SessionStore({ dbPath });
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: () => {
      throw new Error("no session here");
    },
  });
  const door = new AppDoor({
    manager,
    store,
    env,
    dbPath,
    configPath: join(dir, "app.json"),
    port: 0,
    homeHost: "127.0.0.1",
    homePort: 0,
    testMode: false,
    version: "0.0.0-test",
    log: () => {},
    ...options,
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    store.close();
  });
  return { door };
}

/** An open pairing, with what stands in its code. */
async function openPairing(door: AppDoor) {
  const answer = await door.openPairing();
  expect(answer).toMatchObject({ status: 201 });
  // As the command line reads it.
  const opened = OpenPairingResponseSchema.parse(answer.body);
  return { ...opened, code: parseProofPairingLink(opened.link) as ProofPairingLink };
}

/** A phone that goes where the code says, or to Tailscale's address with the login of that account. */
const phoneAtHome = ({ home }: ProofPairingLink, name = "Pocket"): TestPhone =>
  new TestPhone({ baseUrl: "http://127.0.0.1:1", name, keyKind: "secure-enclave" }).atHome(home?.port as number);
const phoneInTailnet = (port: number, name = "Pocket"): TestPhone =>
  new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST });
/** The same phone on Tailscale's way, for which `tailscale serve` writes this login. */
const overTailscale = (phone: TestPhone, door: AppDoor, login: string | null = LOGIN): TestPhone =>
  Object.assign(phone.at(`http://127.0.0.1:${door.port}`), { host: HOST, login });

async function finish(door: AppDoor, id: string, link: ProofPairingLink, phone: TestPhone): Promise<TestPhone> {
  expect((await phone.pair(link)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}

async function pairedAtHome(door: AppDoor, name?: string): Promise<TestPhone> {
  const { id, code } = await openPairing(door);
  return finish(door, id, code, phoneAtHome(code, name));
}

/** The keys of another computer. */
function otherKeys() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-other-")));
  cleanups.push(() => removeDir(dir));
  return ensureAppKeys(join(dir, "app-keys.json"));
}

/** A port on 127.0.0.1 where a program of a test listens. */
async function portOf(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

const said = ({ status, json, signed }: PhoneResponse) => ({ status, code: json?.error?.code, signed });
const refused = (status: number, code: string, signed = true) => ({ status, code, signed });
const failure = (answer: Promise<unknown>): Promise<string> => answer.then(() => "", (error: Error) => error.message);

describe("which code there is", () => {
  test("without Tailscale one with the home addresses, and a phone pairs there and is a phone as every other", async () => {
    const { door } = computer({ home: true });
    const { id, code, pasteLink, address, leftOut } = await openPairing(door);
    expect({ address, pasteLink, leftOut }).toEqual({ address: NO_TAILNET_ADDRESS, pasteLink: undefined, leftOut: undefined });
    expect(code).toMatchObject({ address: NO_TAILNET_ADDRESS, home: { hosts: ["127.0.0.1"], port: door.homePort } });
    const phone = await finish(door, id, code, phoneAtHome(code));
    expect((await phone.machine()).json.ways).toEqual([{ kind: "home", hosts: ["127.0.0.1"], port: door.homePort }]);
    expect((await phone.send("POST", "/app/v1/search", { body: { q: "zebra" } })).status).toBe(200);
    const stream = await phone.openStream();
    expect(stream.status).toBe(200);
    stream.close();
    const kept = door.devices.get(phone.deviceId as string);
    expect({ address: kept?.address, login: kept?.login }).toEqual({ address: NO_TAILNET_ADDRESS, login: undefined });
  });

  test("with Tailscale and that door shut the one of before", async () => {
    const { door } = computer({ address: TAILNET });
    const { link, code, pasteLink } = await openPairing(door);
    expect(link).toStartWith(`monad-pair://v2?u=${TAILNET}&`);
    expect({ home: code.home, pasteLink }).toEqual({ home: undefined, pasteLink: undefined });
  });

  test("with both one with both, and beside it the one of before for the same pairing: a phone pairs with either", async () => {
    const { door } = computer({ address: TAILNET, home: true });
    const first = await openPairing(door);
    const { home, ...rest } = first.code;
    expect({ address: rest.address, home }).toEqual({ address: TAILNET, home: { hosts: ["127.0.0.1"], port: door.homePort as number } });
    expect(parseProofPairingLink(first.pasteLink as string)).toEqual(rest);
    const home1 = await finish(door, first.id, first.code, phoneAtHome(first.code));
    const second = await openPairing(door);
    const old = parseProofPairingLink(second.pasteLink as string) as ProofPairingLink;
    const away = await finish(door, second.id, old, phoneInTailnet(second.appPort, "Older app"));
    // Both signed Tailscale's address, so for both that way is nothing new.
    for (const phone of [home1, away]) {
      expect((await phone.machine()).json.ways.map(({ kind }: { kind: string }) => kind)).toEqual(["home"]);
    }
  });

  test("on a computer with more addresses than it has room for, it says which it left out", async () => {
    const { door } = computer({ home: true });
    await pairedAtHome(door);
    const opened = door as unknown as { home: { hosts(): string[] } };
    opened.home.hosts = () => ["172.17.0.1", "172.18.0.1", "172.19.0.1", "192.168.50.20", "build-box.local"];
    const { code, leftOut } = await openPairing(door);
    expect(code.home?.hosts).toContain("192.168.50.20");
    expect([...(code.home?.hosts ?? []), ...(leftOut ?? [])].toSorted()).toEqual(opened.home.hosts().slice(0, 4));
    expect(leftOut).toHaveLength(1);
  });

  test("none where no phone could come: with neither way, and with an address that Tailscale has no more", async () => {
    const { door, save } = computer({});
    const both = { status: 409, body: { code: "no_address", error: "no phone can reach this computer yet; run `monad device expose --home` first, or `monad device expose` for Tailscale" } };
    expect(await door.openPairing()).toEqual(both);
    save({ address: TAILNET, withdrawn: true, relay: "127.0.0.1:1" });
    expect(await door.openPairing()).toEqual(both);
    save({ address: TAILNET, withdrawn: true, home: true });
    expect((await openPairing(door)).code.address).toBe(NO_TAILNET_ADDRESS);
  });

  test("none while the door cannot open or has no address: it says why, and leaves no pairing behind", async () => {
    const port = await portOf(createServer());
    const { dir, save, door: first } = computer({ home: true });
    await first.close();
    for (const [options, why] of [
      [{ homePort: port }, `the door for the home network cannot open: port ${port} is in use by another program`],
      [{ homeHost: "localhost" }, "it is in no private network now"],
    ] as const) {
      const { door } = openDoor(dir, options);
      save({ home: true });
      expect(await door.openPairing()).toEqual({ status: 503, body: { code: "home_unavailable", error: `no phone can reach this computer: ${why}` } });
      // It is over, so another one can begin: over Tailscale it goes on, with the link of that.
      save({ address: TAILNET, home: true });
      expect((await openPairing(door)).link).toStartWith("monad-pair://v2?");
      await door.close();
    }
  });
});

describe("a phone that paired without Tailscale", () => {
  test("goes on as it is when the computer gets Tailscale: it hears of that way, and signs the address of its code there too", async () => {
    const { door, save } = computer({ home: true });
    const phone = await pairedAtHome(door);
    save({ address: TAILNET, home: true });
    const ways = [
      { kind: "home", hosts: ["127.0.0.1"], port: door.homePort },
      { kind: "tailnet", host: "machine.example.ts.net", port: 7443 },
    ];
    expect((await phone.machine()).json.ways).toEqual(ways);
    const away = overTailscale(phone, door);
    expect((await away.machine()).json.ways).toEqual(ways);
    // The address of its code and no other one, on every way.
    for (const at of [phone, away]) {
      expect(said(await at.machine({ fields: { address: TAILNET }, unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    }
    // Withdrawn it is no way any more.
    save({ address: TAILNET, withdrawn: true, home: true });
    expect((await phone.machine()).json.ways).toEqual(ways.slice(0, 1));
  });

  test("has no login there, and gets none: any is taken for it, but one has to be there, and for the others theirs counts as before", async () => {
    const { door, save } = computer({ home: true });
    const phone = await pairedAtHome(door);
    save({ address: TAILNET, home: true });
    const { id, pasteLink, appPort } = await openPairing(door);
    const other = await finish(door, id, parseProofPairingLink(pasteLink as string) as ProofPairingLink, phoneInTailnet(appPort, "In the tailnet"));
    // Whichever program on this computer comes first with a login must not shut the phone out with it.
    for (const login of ["somebody@example.com", LOGIN, "somebody-else@example.com"]) {
      expect((await overTailscale(phone, door, login).machine()).status).toBe(200);
    }
    expect(door.devices.get(phone.deviceId as string)?.login).toBeUndefined();
    // Tailscale says none for a device of nobody's and for Funnel, and those stay out.
    expect(said(await overTailscale(phone, door, null).machine({ unsigned: true }))).toEqual(refused(403, "login_refused", false));
    expect(said(await overTailscale(other, door, "somebody@example.com").machine())).toEqual(refused(403, "login_refused"));
    expect((await other.machine()).status).toBe(200);
    expect((await other.atHome(door.homePort as number).machine()).status).toBe(200);
  });

  test("and one that paired with another address of Tailscale's stay paired when that changes or goes", async () => {
    const { dir, door, save } = computer({ address: "https://before.example.ts.net:7443", home: true });
    const phone = await pairedAtHome(door);
    save({ address: TAILNET, home: true });
    expect((await phone.machine()).json.ways.at(-1)).toEqual({ kind: "tailnet", host: "machine.example.ts.net", port: 7443 });
    expect((await overTailscale(phone, door).machine()).status).toBe(200);
    save({ home: true });
    expect((await phone.machine()).status).toBe(200);
    await door.close();
    const again = openDoor(dir).door;
    await again.start();
    expect((await phone.atHome(again.homePort as number).machine()).status).toBe(200);
  });

  test("a phone of an older monadd, which kept no address with it, stays paired too: the one that it signs is kept once it came", async () => {
    const { dir, door, save } = computer({ address: TAILNET, home: true });
    const phone = await pairedAtHome(door);
    const { db } = door.devices as unknown as { db: { run(sql: string): void } };
    db.run("UPDATE app_devices SET address = NULL");
    await door.close();
    // Between the pairing and the update the computer got another name there, which no phone signs.
    save({ address: "https://renamed.example.ts.net:7443", home: true });
    const updated = openDoor(dir).door;
    await updated.start();
    const here = phone.atHome(updated.homePort as number);
    expect(said(await here.machine({ unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    // That must not be taken for the phone's, or it would be shut out for good.
    save({ address: TAILNET, home: true });
    expect((await here.machine()).status).toBe(200);
    save({ home: true });
    expect((await here.machine()).status).toBe(200);
  });
});

describe("somebody in the same network", () => {
  test("who saw the code and takes it first shuts the phone out of it, which hears so, and his digits are not on it", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const [his, own] = [phoneAtHome(code, "Pocket"), phoneAtHome(code, "Pocket")];
    expect((await his.pair(code)).status).toBe(200);
    expect(said(await own.pair(code))).toEqual(refused(409, "pairing_used"));
    expect((await his.collect()).json).toEqual({ status: "waiting" });
    // What a person could still type is what the own phone shows from another code, or a guess: three, and it is over.
    for (const left of [2, 1, 0]) {
      expect(door.pairings.confirm(id, "000000" === his.digits() ? "000001" : "000000")).toMatchObject({ ok: false, code: "wrong_digits", status: { digitsLeft: left } });
    }
    expect(said(await his.collect())).toEqual(refused(410, "pairing_failed"));
    expect(door.devices.activeCount()).toBe(0);
  });

  test("who saw it after the phone took it hears no more than that it is used", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const own = phoneAtHome(code);
    expect((await own.pair(code)).status).toBe(200);
    const his = phoneAtHome(code, "Watcher");
    expect(said(await his.pair(code))).toEqual(refused(409, "pairing_used"));
    // Nor does he learn the rest of it with the code.
    expect(said(await his.collect({ unsigned: true }))).toEqual(refused(401, "unauthorized", false));
    await finish(door, id, code, own);
    expect(door.devices.active().map(({ name }) => name)).toEqual(["Pocket"]);
  });

  test("who answers in the computer's place, at its address or at one that he put into the code, gets not a byte of the request", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const heard: Buffer[] = [];
    const appPort = await portOf(createServer((socket) => socket.on("data", (bytes: Buffer) => heard.push(bytes))));
    const { signPrivateKey } = otherKeys();
    // Everybody whom he takes in would get through here.
    const his = createDirectDoor({ signPrivateKey, appPort, knows: () => true });
    cleanups.push(() => his.close());
    const changed = { ...code, home: { hosts: ["127.0.0.1"], port: await his.listen(0, "127.0.0.1") } };
    const phone = phoneAtHome(changed);
    expect(await failure(phone.pair(changed))).toBe("no answer: the certificate has another key");
    expect(heard).toEqual([]);
    expect(door.pairings.status(id)).toMatchObject({ state: "open" });
  });

  test("who passes everything on reads none of it: neither the secret nor whose pairing it is", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const seen: Buffer[] = [];
    const between = createServer((phone: Socket) => {
      const there = connect(door.homePort as number, "127.0.0.1");
      for (const [from, to] of [[phone, there], [there, phone]] as const) {
        from.on("data", (bytes: Buffer) => {
          seen.push(bytes);
          to.write(bytes);
        });
        from.on("error", () => {});
        from.on("close", () => to.destroy());
      }
    });
    const phone = await finish(door, id, code, phoneAtHome({ ...code, home: { hosts: ["127.0.0.1"], port: await portOf(between) } }));
    const all = Buffer.concat(seen).toString("latin1");
    expect(all.length).toBeGreaterThan(5_000);
    for (const secret of [code.secret, id, code.machineId, phone.deviceId as string, "/app/v1", "monad-", NO_TAILNET_ADDRESS]) {
      expect({ secret, seen: all.toLowerCase().includes(secret.toLowerCase()) }).toEqual({ secret, seen: false });
    }
  });

  test("who put his own keys into the code too and pairs a phone of his with the computer meanwhile: the digits of the two differ", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const { signKey, agreeKey } = otherKeys();
    const his = phoneAtHome(code);
    expect((await his.pair(code)).status).toBe(200);
    expect((await his.collect()).json).toEqual({ status: "waiting" });
    // He is the computer for the person's phone, and can give it the same number.
    const own = phoneAtHome(code);
    own.pairRequest({ ...code, signKey, agreeKey });
    own.random = his.random;
    expect(door.pairings.confirm(id, own.digits())).toMatchObject({ ok: false, code: "wrong_digits" });
  });

  test("who sends another address than the one of the code is refused unsigned, and uses up nothing of the pairing", async () => {
    const { door, save } = computer({ home: true });
    const { id, code } = await openPairing(door);
    // An app that reads v2 alone takes no such code. This is one that reads it and signs what it always signed, here once Tailscale is there too.
    save({ address: TAILNET, home: true });
    const changed = { ...code, address: TAILNET };
    // Once more than wrong secrets end a pairing.
    for (let index = 0; index < 6; index += 1) {
      expect(said(await phoneAtHome(code).pair(changed, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    }
    expect(door.pairings.status(id)).toMatchObject({ state: "open" });
    await finish(door, id, code, phoneAtHome(code));
    // And the other way round.
    const next = await openPairing(door);
    expect(said(await phoneAtHome(next.code).pair({ ...next.code, address: NO_TAILNET_ADDRESS }, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    await finish(door, next.id, next.code, phoneAtHome(next.code, "Second"));
  });

  test("who was paired and removed hears that, signed, and the code that he came with is worth nothing", async () => {
    const { door } = computer({ home: true });
    const { id, code } = await openPairing(door);
    const phone = await finish(door, id, code, phoneAtHome(code));
    await pairedAtHome(door, "Another"); // So that the door stays open.
    expect(door.revoke(phone.deviceId as string, "computer")?.id).toBe(phone.deviceId as string);
    expect(said(await phone.machine())).toEqual(refused(401, "device_revoked"));
    // On the connection that it still has, and on a new one, where the door says what it says to every stranger.
    expect(said(await phone.pair(code, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    expect(await phoneAtHome(code, "Again").pair(code, {}, { unsigned: true })).toMatchObject({ status: 401, signed: false, text: "" });
    expect(door.devices.active().map(({ name }) => name)).toEqual(["Another"]);
  });
});
