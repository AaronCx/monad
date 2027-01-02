import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicKeyOf } from "@aaroncx/protocol";
import { DeviceStore } from "../src/devices.ts";
import { SessionStore } from "../src/store.ts";

let dirs: string[] = [];
let closers: Array<() => void> = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-devices-"));
  dirs.push(dir);
  return join(dir, "monad.db");
}

function openDevices(dbPath = tempDbPath()): DeviceStore {
  const store = new DeviceStore({ dbPath });
  closers.push(() => store.close());
  return store;
}

afterEach(() => {
  for (const close of closers.reverse()) {
    close();
  }
  closers = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

const PUBLIC_KEY = "BIYC90p-VUh2ZjQH_OZTRuy9zIK-0-Bj1YjX8Jt_YG4v41LULj5sA7DWFcBDA9FO70Ls4p_Vp52YPOodl0awZeI";
const REQUEST_KEY = publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);
const MACHINE_KEYS = "a".repeat(64);
const OTHER_MACHINE_KEYS = "b".repeat(64);
const ADDRESS = "https://machine.example.ts.net:7443";

/** A phone paired with the proof on both sides: two keys and its pairing's id. */
function pair(store: DeviceStore, name = "Test phone", machineKeys = MACHINE_KEYS) {
  const ids = { id: Bun.randomUUIDv7(), pairingId: crypto.randomUUID() };
  const device = store.add({
    ...ids,
    name,
    keyKind: "secure-enclave",
    publicKey: PUBLIC_KEY,
    login: "owner@example.com",
    requestKey: REQUEST_KEY,
    machineKeys,
    address: ADDRESS,
  });
  return { ...ids, device };
}

describe("DeviceStore", () => {
  test("every change waits for the disk, on every system", () => {
    const { db } = openDevices() as unknown as { db: Database };
    expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
  });

  test("a request finds its device by the device's id, and nobody by another one", () => {
    const store = openDevices();
    const { id, device } = pair(store, "First");
    const second = pair(store, "Second");
    expect(device).toMatchObject({ name: "First", keyKind: "secure-enclave", login: "owner@example.com" });
    expect(store.byRequestId(id)).toMatchObject({ id, publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY, machineKeys: MACHINE_KEYS });
    expect(store.byRequestId(second.id)?.name).toBe("Second");
    expect(store.byRequestId(Bun.randomUUIDv7())).toBeUndefined();
    expect(store.byRequestId("")).toBeUndefined();
  });

  test("each phone keeps the address of its code, and one that an older monadd paired the first with which it proved a request", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const [own, older, quiet] = [pair(store, "Own"), pair(store, "Older"), pair(store, "Older too, and not seen since")];
    const { db } = store as unknown as { db: Database };
    db.query("UPDATE app_devices SET address = NULL WHERE id <> $id").run({ id: own.id });
    expect([own, older, quiet].map(({ id }) => store.byRequestId(id)?.address)).toEqual([ADDRESS, undefined, undefined]);
    for (const address of ["https://before.example.ts.net:7443", "https://after.example.ts.net:7443"]) {
      store.keepAddress(own.id, address);
      store.keepAddress(older.id, address);
    }
    store.close();
    const again = openDevices(dbPath);
    expect([own, older, quiet].map(({ id }) => again.byRequestId(id)?.address)).toEqual([ADDRESS, "https://before.example.ts.net:7443", undefined]);
  });

  test("the pairing's id stands for its device until that is revoked, also after monadd started again", () => {
    const dbPath = tempDbPath();
    const first = openDevices(dbPath);
    const { id, pairingId } = pair(first);
    pair(first, "Another");
    const store = openDevices(dbPath);
    expect(store.byRequestId(pairingId)?.id).toBe(id);
    expect([id, pairingId].map((asked) => store.wasRevoked(asked))).toEqual([false, false]);
    store.revoke(id, "computer");
    expect([id, pairingId, Bun.randomUUIDv7()].map((asked) => store.wasRevoked(asked))).toEqual([true, true, false]);
    expect(store.byRequestId(pairingId)).toBeUndefined();
    expect(store.byRequestId(id)?.revokedAt).toBeDefined();
  });

  test("a request that is still being answered sees a revocation, by another program too", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id } = pair(store);
    const device = store.byRequestId(id)!;
    expect(store.stillActive(device)).toBe(true);
    openDevices(dbPath).revoke(id, "computer");
    expect(store.stillActive(device)).toBe(false);
    expect(store.stillActive(store.byRequestId(id)!)).toBe(false);
    expect(store.isActive(id)).toBe(false);
  });

  test("revoking twice or an unknown device changes nothing", () => {
    const store = openDevices();
    const { id } = pair(store);
    expect(store.revoke(id, "computer")).toBeDefined();
    expect(store.revoke(id, "self")).toBeUndefined();
    expect(store.get(id)?.revokedBy).toBe("computer");
    expect(store.revoke(Bun.randomUUIDv7(), "computer")).toBeUndefined();
  });

  test("a revoked device keeps both public keys until the machine's keys change", () => {
    const store = openDevices();
    const { id } = pair(store);
    store.revoke(id, "self");
    expect(store.byRequestId(id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY, revokedBy: "self" });
    expect(store.forgetOtherKeys(MACHINE_KEYS)).toEqual([]);
    expect(store.byRequestId(id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY });
    expect(store.forgetOtherKeys(OTHER_MACHINE_KEYS)).toEqual([]);
    expect(store.byRequestId(id)).toBeUndefined();
    expect(store.get(id)).toMatchObject({ publicKey: "", revokedBy: "self" });
    expect(store.get(id)?.requestKey).toBeUndefined();
  });

  test("new keys of the machine revoke every device that knows others, and tell which", () => {
    const store = openDevices();
    const now = new Date("2026-12-22T10:00:00.000Z");
    const old = pair(store, "Old");
    const current = pair(store, "Current", OTHER_MACHINE_KEYS);
    expect(store.forgetOtherKeys(OTHER_MACHINE_KEYS, now).map(({ name }) => name)).toEqual(["Old"]);
    expect(store.get(old.id)).toMatchObject({ publicKey: "", revokedAt: now.toISOString(), revokedBy: "computer" });
    expect(store.byRequestId(old.id)).toBeUndefined();
    expect(store.active().map(({ id }) => id)).toEqual([current.id]);
    expect(store.byRequestId(current.id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY });
    expect(store.forgetOtherKeys(OTHER_MACHINE_KEYS)).toEqual([]);
  });

  test("lists and counts only the devices paired now", () => {
    const store = openDevices();
    const a = pair(store, "A");
    const b = pair(store, "B");
    expect(store.activeCount()).toBe(2);
    store.revoke(a.id, "computer");
    expect(store.activeCount()).toBe(1);
    expect(store.active().map((device) => device.id)).toEqual([b.id]);
  });

  test("notes when a device was seen, at most once a minute", () => {
    const store = openDevices();
    const { id } = pair(store);
    const start = new Date("2026-12-16T10:00:00.000Z");
    store.touch(id, start);
    store.touch(id, new Date(start.getTime() + 30_000));
    expect(store.get(id)?.lastSeenAt).toBe(start.toISOString());
    const later = new Date(start.getTime() + 61_000);
    store.touch(id, later);
    expect(store.get(id)?.lastSeenAt).toBe(later.toISOString());
  });

  test("knows which relay a phone heard of last, and when it last came through each, and writes neither at each request", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id } = pair(store);
    const other = pair(store, "Other");
    const [old, next] = ["203.0.113.5:443", "relay.example.net:443"];
    const start = new Date("2026-12-16T10:00:00.000Z");
    expect({ heard: store.get(id)?.relay, came: store.cameThrough(id, old) }).toEqual({ heard: undefined, came: undefined });
    // SQLite's own count of what another handle on the file wrote.
    const reader = new Database(dbPath, { readonly: true });
    closers.push(() => reader.close());
    const written = () => reader.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
    const versions = new Set([written()]);
    for (let second = 0; second < 60; second += 1) {
      store.heardOf(id, old);
      versions.add(written());
      store.comesThrough(id, old, new Date(start.getTime() + second * 1_000));
      versions.add(written());
    }
    expect(versions.size).toBe(3);
    store.comesThrough(id, next, new Date(start.getTime() + 2_000));
    store.comesThrough(id, old, new Date(start.getTime() + 61_000));
    expect([store.cameThrough(id, old), store.cameThrough(id, next)]).toEqual(["2026-12-16T10:01:01.000Z", "2026-12-16T10:00:02.000Z"]);
    store.heardOf(id, next);
    expect(store.active().map(({ relay }) => relay)).toEqual([next, undefined]);
    // An answer without a relay: the app has none any more.
    store.heardOf(id, undefined);
    expect(store.get(id)?.relay).toBeUndefined();
    expect(store.cameThrough(other.id, old)).toBeUndefined();
    store.revoke(id, "computer");
    expect(store.cameThrough(id, old)).toBeUndefined();
    store.comesThrough(id, old, new Date(start.getTime() + 600_000));
    expect(store.cameThrough(id, old)).toBeUndefined();
  });

  test("keeps an audit, oldest first, and still reads what a monadd with tokens wrote", () => {
    const store = openDevices();
    store.audit("pairing_opened", { detail: { pairing: "p1" } });
    store.audit("token_issued", { deviceId: "d1" });
    const log = store.auditLog();
    expect(log.map((entry) => entry.kind)).toEqual(["pairing_opened", "token_issued"]);
    expect(log[0]?.detail).toEqual({ pairing: "p1" });
    expect(log[1]?.deviceId).toBe("d1");
    expect(store.auditLog(1).map((entry) => entry.kind)).toEqual(["token_issued"]);
  });

  test("shares the database file with the session store", () => {
    const dbPath = tempDbPath();
    const sessions = new SessionStore({ dbPath });
    const devices = new DeviceStore({ dbPath });
    const { id } = pair(devices);
    expect(sessions.list()).toEqual([]);
    devices.close();
    sessions.close();
    const again = openDevices(dbPath);
    expect(again.isActive(id)).toBe(true);
  });
});

/** The table as monadd made it while phones had tokens, and how that one adds a phone. */
const OLD_TABLE = `
  CREATE TABLE IF NOT EXISTS app_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_kind TEXT NOT NULL,
    public_key TEXT NOT NULL,
    login TEXT,
    token_hash TEXT NOT NULL,
    paired_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT
  );
`;

function pairWithToken(older: Database, name: string): string {
  const id = Bun.randomUUIDv7();
  older
    .query(
      `INSERT INTO app_devices (id, name, key_kind, public_key, login, token_hash, paired_at)
         VALUES ($id, $name, 'secure-enclave', $publicKey, 'owner@example.com', $tokenHash, '2026-12-16T10:00:00.000Z')`,
    )
    .run({ id, name, publicKey: PUBLIC_KEY, tokenHash: "c".repeat(64) });
  return id;
}

describe("DeviceStore on the file of a monadd whose phones had tokens", () => {
  function openOlder(dbPath: string): Database {
    const older = new Database(dbPath, { create: true, strict: true });
    closers.push(() => older.close());
    older.exec(OLD_TABLE);
    return older;
  }
  const hashOf = (db: Database, id: string) => db.query("SELECT token_hash FROM app_devices WHERE id = ?").get(id);

  test("a phone without a request key is revoked as the file opens, once, with a line in the audit", () => {
    const dbPath = tempDbPath();
    const older = openOlder(dbPath);
    const id = pairWithToken(older, "Old phone");
    const store = openDevices(dbPath);
    const revoked = store.get(id);
    expect(revoked).toMatchObject({ name: "Old phone", login: "owner@example.com", revokedBy: "computer", revokedAt: expect.any(String) });
    expect(hashOf(older, id)).toEqual({ token_hash: "" });
    expect(store.byRequestId(id)).toBeUndefined();
    expect(store.activeCount()).toBe(0);
    // Twice at once, and once more later: nothing is left to revoke.
    const other = openDevices(dbPath);
    const added = pair(store);
    expect(openDevices(dbPath).get(id)).toEqual(revoked as NonNullable<typeof revoked>);
    expect(store.auditLog()).toMatchObject([{ kind: "device_revoked", deviceId: id, detail: { name: "Old phone", reason: "it was paired with a token" } }]);
    // The table has the new columns, and a phone that proves itself stays.
    expect(other.byRequestId(added.id)?.requestKey).toBe(REQUEST_KEY);
    expect(other.byRequestId(added.pairingId)?.id).toBe(added.id);
  });

  test("that monadd can use the new table, and finds no token in it to compare", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id } = pair(store);
    const older = openOlder(dbPath);
    // It takes the empty hash for none, and refuses whatever token names the device.
    expect(older.query("SELECT * FROM app_devices WHERE id = $id").get({ id })).toMatchObject({ id, token_hash: "", revoked_at: null });
    // One that it pairs meanwhile proves nothing to the newer one, goes with other keys, and else at the next opening.
    const token = pairWithToken(older, "By the older one");
    expect(store.byRequestId(token)).toBeUndefined();
    expect(openDevices(dbPath).active().map((device) => device.id)).toEqual([id]);
    const another = pairWithToken(older, "Another one");
    expect(store.forgetOtherKeys(MACHINE_KEYS).map(({ name }) => name)).toEqual(["Another one"]);
    expect(store.get(another)).toMatchObject({ publicKey: "", revokedBy: "computer" });
    expect(store.active().map((device) => device.id)).toEqual([id]);
  });
});
