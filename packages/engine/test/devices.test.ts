import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDeviceToken, publicKeyOf } from "@aaroncx/protocol";
import { DeviceStore, hashDeviceToken, mintDeviceToken } from "../src/devices.ts";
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

function pair(store: DeviceStore, name = "Test phone") {
  const id = Bun.randomUUIDv7();
  const { token, tokenHash } = mintDeviceToken(id);
  const device = store.add({ id, name, keyKind: "secure-enclave", publicKey: PUBLIC_KEY, login: "owner@example.com", tokenHash });
  return { id, token, device };
}

describe("DeviceStore", () => {
  test("every change waits for the disk, on every system", () => {
    const { db } = openDevices() as unknown as { db: Database };
    expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
  });

  test("a minted token opens its device and nothing else", () => {
    const store = openDevices();
    const first = pair(store, "First");
    const second = pair(store, "Second");
    expect(store.authenticate(first.token)?.id).toBe(first.id);
    expect(store.authenticate(second.token)?.id).toBe(second.id);
    expect(first.device).toMatchObject({ name: "First", keyKind: "secure-enclave", login: "owner@example.com" });
  });

  test("only the request authenticated with the current token survives a second handle's replacement", () => {
    const path = tempDbPath();
    const store = openDevices(path);
    const other = openDevices(path);
    const { id, token, device } = pair(store);
    const first = store.authenticate(token)!;
    expect(store.stillAuthenticated(first)).toBe(true);
    expect(store.stillAuthenticated(device)).toBe(false);
    expect(store.stillAuthenticated({ ...first })).toBe(false);
    expect(JSON.stringify(first).includes(hashDeviceToken(token))).toBe(false);
    const next = mintDeviceToken(id);
    expect(other.replaceToken(id, next.tokenHash)).toBe(true);
    expect(store.isActive(id)).toBe(true);
    expect(store.stillAuthenticated(first)).toBe(false);
    const current = store.authenticate(next.token)!;
    expect(store.stillAuthenticated(current)).toBe(true);
    other.revoke(id, "computer");
    expect(store.stillAuthenticated(current)).toBe(false);
  });

  test("unknown, malformed, wrong and revoked tokens all read as nothing", () => {
    const store = openDevices();
    const { id, token } = pair(store);
    const wrongSecret = formatDeviceToken(id, new Uint8Array(32).fill(9));
    const unknownDevice = formatDeviceToken(Bun.randomUUIDv7(), new Uint8Array(32).fill(9));
    for (const bad of [wrongSecret, unknownDevice, "", "Bearer x", token.slice(0, -1), `${token}x`, token.toUpperCase()]) {
      expect(store.authenticate(bad)).toBeUndefined();
    }
    expect(store.revoke(id, "computer")?.revokedBy).toBe("computer");
    expect(store.authenticate(token)).toBeUndefined();
    expect(store.isActive(id)).toBe(false);
  });

  test("stores the token's SHA-256 only, and forgets even that at revocation", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id, token } = pair(store);
    const secretPart = token.split("_").slice(2).join("_");
    const file = () => readFileSync(dbPath).toString("latin1") + readFileSync(`${dbPath}-wal`).toString("latin1");
    expect(file()).toContain(hashDeviceToken(token));
    expect(file()).not.toContain(secretPart);
    store.revoke(id, "self");
    expect(store.get(id)?.revokedBy).toBe("self");
    const other = openDevices(dbPath); // A second handle reads the same file.
    expect(other.get(id)?.revokedAt).toBeDefined();
    // The row itself: the hash is gone, not only ignored.
    const db = new Database(dbPath, { readonly: true });
    closers.push(() => db.close());
    expect(db.query<{ token_hash: string }, [string]>("SELECT token_hash FROM app_devices WHERE id = ?").get(id)).toEqual({
      token_hash: "",
    });
  });

  test("revoking twice or an unknown device changes nothing", () => {
    const store = openDevices();
    const { id } = pair(store);
    expect(store.revoke(id, "computer")).toBeDefined();
    expect(store.revoke(id, "self")).toBeUndefined();
    expect(store.get(id)?.revokedBy).toBe("computer");
    expect(store.revoke(Bun.randomUUIDv7(), "computer")).toBeUndefined();
  });

  test("a replaced token ends the old one, and a revoked device gets none", () => {
    const store = openDevices();
    const { id, token } = pair(store);
    const next = mintDeviceToken(id);
    expect(store.replaceToken(id, next.tokenHash)).toBe(true);
    expect(store.authenticate(token)).toBeUndefined();
    expect(store.authenticate(next.token)?.id).toBe(id);
    store.revoke(id, "computer");
    expect(store.replaceToken(id, mintDeviceToken(id).tokenHash)).toBe(false);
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

  test("keeps an audit, oldest first", () => {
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
    const { token } = pair(devices);
    expect(sessions.list()).toEqual([]);
    devices.close();
    sessions.close();
    const again = openDevices(dbPath);
    expect(again.authenticate(token)).toBeDefined();
  });
});

/** The table as monadd made it before a device had a request key. */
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
const OLD_INSERT = `INSERT INTO app_devices (id, name, key_kind, public_key, login, token_hash, paired_at)
  VALUES ($id, $name, $keyKind, $publicKey, $login, $tokenHash, $pairedAt)`;

describe("DeviceStore with request keys", () => {
  const REQUEST_KEY = publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);
  const MACHINE_KEYS = "a".repeat(64);

  /** A phone paired with the proof on both sides: two keys and its pairing's id, and no token. */
  function pairProven(store: DeviceStore, name = "Test phone", machineKeys = MACHINE_KEYS) {
    const ids = { id: Bun.randomUUIDv7(), pairingId: crypto.randomUUID() };
    store.add({ ...ids, name, keyKind: "secure-enclave", publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY, machineKeys });
    return ids;
  }

  test("a request finds its device by the device's id, and nobody by another one", () => {
    const store = openDevices();
    const { id } = pairProven(store);
    expect(store.byRequestId(id)).toMatchObject({ id, publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY, machineKeys: MACHINE_KEYS });
    expect(store.byRequestId(Bun.randomUUIDv7())).toBeUndefined();
    expect(store.byRequestId("")).toBeUndefined();
  });

  test("no token opens a device that has none", () => {
    const store = openDevices();
    const { id } = pairProven(store);
    for (const token of [formatDeviceToken(id, new Uint8Array(32)), formatDeviceToken(id, new Uint8Array(32).fill(9)), ""]) {
      expect(store.authenticate(token)).toBeUndefined();
    }
  });

  test("a device with a token and no request key is nobody's proof", () => {
    const store = openDevices();
    const { id } = pair(store);
    expect(store.byRequestId(id)).toBeUndefined();
    expect(store.get(id)?.requestKey).toBeUndefined();
  });

  test("the pairing's id stands for its device until that is revoked, also after monadd started again", () => {
    const dbPath = tempDbPath();
    const first = openDevices(dbPath);
    const { id, pairingId } = pairProven(first);
    pairProven(first, "Another");
    const store = openDevices(dbPath);
    expect(store.byRequestId(pairingId)?.id).toBe(id);
    store.revoke(id, "computer");
    expect(store.byRequestId(pairingId)).toBeUndefined();
    expect(store.byRequestId(id)?.revokedAt).toBeDefined();
  });

  test("a request that is still being answered sees a revocation, by another program too", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id } = pairProven(store);
    const device = store.byRequestId(id)!;
    expect(store.stillActive(device)).toBe(true);
    openDevices(dbPath).revoke(id, "computer");
    expect(store.stillActive(device)).toBe(false);
    expect(store.stillActive(store.byRequestId(id)!)).toBe(false);
  });

  test("a revoked device keeps both public keys until the machine's keys change", () => {
    const store = openDevices();
    const { id } = pairProven(store);
    store.revoke(id, "self");
    expect(store.byRequestId(id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY, revokedBy: "self" });
    expect(store.forgetOtherKeys(MACHINE_KEYS)).toEqual([]);
    expect(store.byRequestId(id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY });
    expect(store.forgetOtherKeys("b".repeat(64))).toEqual([]);
    expect(store.byRequestId(id)).toBeUndefined();
    expect(store.get(id)).toMatchObject({ publicKey: "", revokedBy: "self" });
    expect(store.get(id)?.requestKey).toBeUndefined();
  });

  test("new keys of the machine revoke every device that knows others, and tell which", () => {
    const store = openDevices();
    const now = new Date("2026-12-22T10:00:00.000Z");
    const token = pair(store, "With a token");
    const old = pairProven(store, "Old");
    const current = pairProven(store, "Current", "b".repeat(64));
    const revoked = store.forgetOtherKeys("b".repeat(64), now);
    expect(revoked.map(({ name }) => name).sort()).toEqual(["Old", "With a token"]);
    for (const { id } of [token, old]) {
      expect(store.get(id)).toMatchObject({ publicKey: "", revokedAt: now.toISOString(), revokedBy: "computer" });
      expect(store.byRequestId(id)).toBeUndefined();
    }
    expect(store.authenticate(token.token)).toBeUndefined();
    expect(store.active().map(({ id }) => id)).toEqual([current.id]);
    expect(store.byRequestId(current.id)).toMatchObject({ publicKey: PUBLIC_KEY, requestKey: REQUEST_KEY });
    expect(store.forgetOtherKeys("b".repeat(64))).toEqual([]);
  });

  test("a table from before the request keys opens, twice at once too, and gets the new columns", () => {
    const dbPath = tempDbPath();
    const id = Bun.randomUUIDv7();
    const { token, tokenHash } = mintDeviceToken(id);
    const db = new Database(dbPath, { create: true, strict: true });
    db.exec(OLD_TABLE);
    db.query(OLD_INSERT).run({
      id,
      name: "Old phone",
      keyKind: "secure-enclave",
      publicKey: PUBLIC_KEY,
      login: "owner@example.com",
      tokenHash,
      pairedAt: "2026-12-16T10:00:00.000Z",
    });
    db.close();
    const store = openDevices(dbPath);
    const other = openDevices(dbPath);
    expect(other.authenticate(token)).toMatchObject({ id, name: "Old phone", login: "owner@example.com" });
    expect(store.byRequestId(id)).toBeUndefined();
    const added = pairProven(store);
    expect(other.byRequestId(added.id)?.requestKey).toBe(REQUEST_KEY);
    expect(other.byRequestId(added.pairingId)?.id).toBe(added.id);
  });

  test("a monadd from before the request keys can use the new table, and finds no token in it to compare", () => {
    const dbPath = tempDbPath();
    const store = openDevices(dbPath);
    const { id } = pairProven(store);
    const older = new Database(dbPath, { strict: true });
    closers.push(() => older.close());
    older.exec(OLD_TABLE);
    // It takes the empty hash for none, and refuses whatever token names the device.
    expect(older.query("SELECT * FROM app_devices WHERE id = $id").get({ id })).toMatchObject({ id, token_hash: "", revoked_at: null });
    const paired = Bun.randomUUIDv7();
    const { token, tokenHash } = mintDeviceToken(paired);
    const row = { id: paired, name: "By the older one", keyKind: "software", publicKey: PUBLIC_KEY, login: null, tokenHash };
    older.query(OLD_INSERT).run({ ...row, pairedAt: "2026-12-22T10:00:00.000Z" });
    expect(store.authenticate(token)?.id).toBe(paired);
    expect(store.byRequestId(paired)).toBeUndefined();
  });
});
