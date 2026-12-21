import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDeviceToken } from "@aaroncx/protocol";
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
