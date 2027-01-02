import { expect } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, relayName } from "@aaroncx/protocol";
import { removeDir } from "../../../../packages/backends/test/fixtures/remove-dir.ts";
import { createRelay, type RelayOptions } from "../../../cli/src/relay.ts";
import { AppDoor, type AppDoorOptions } from "../../src/app/door.ts";
import { TestPhone } from "./proof-phone.ts";

/** A computer whose phones come over a relay, for the tests of that: its home, a relay on 127.0.0.1, its door, and phones that pair with it. */

export const HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

/** What the tests of a file take down again behind each of them, the last first. */
export const cleanups: Array<() => Promise<unknown> | unknown> = [];

export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
}

/** A home with the computer's keys, so that a relay can be told its name before anybody paired. */
export function tempHome(way: { home?: boolean; relay?: string } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-relay-")));
  cleanups.push(() => removeDir(dir));
  const machineId = crypto.randomUUID();
  const save = (now: { home?: boolean; relay?: string }): void => writeAppConfig({ machineId, address: `https://${HOST}`, ...now }, join(dir, "app.json"));
  save(way);
  const { signKey } = ensureAppKeys(appKeysPath({ MONAD_HOME: dir }));
  return { dir, save, name: relayName(signKey) };
}

/** A relay on this computer for that name, and every byte that came to it from either side. At `::1` it stands for one elsewhere: monadd looks for a relay of this computer at 127.0.0.1 only. */
export async function openRelay(name: string, { port = 0, host = "127.0.0.1", ...options }: Partial<RelayOptions> & { port?: number; host?: "127.0.0.1" | "::1" } = {}) {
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
  const at = await relay.listen(port, [host]);
  cleanups.push(() => relay.close());
  return { relay, port: at, address: host === "::1" ? `[::1]:${at}` : `127.0.0.1:${at}`, came, seen: () => Buffer.concat(seen).toString("latin1") };
}

export function openDoor(dir: string, options: Partial<AppDoorOptions> = {}) {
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

export async function openPairing(door: AppDoor): Promise<{ id: string; link: ProofPairingLink; port: number }> {
  const answer = await door.openPairing();
  expect(answer.status).toBe(201);
  const { id, link, appPort } = answer.body as OpenPairingResponse;
  return { id, link: parseProofPairingLink(link) as ProofPairingLink, port: appPort };
}

/** Pairs a phone over the listener behind Tailscale. */
export async function pairedPhone(door: AppDoor, name = "Pocket", opened = openPairing(door)): Promise<TestPhone> {
  const { id, link, port } = await opened;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${port}`, name, keyKind: "secure-enclave", login: LOGIN, host: HOST });
  await phone.pair(link);
  await phone.collect();
  expect(door.pairings.confirm(id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
  return phone;
}
