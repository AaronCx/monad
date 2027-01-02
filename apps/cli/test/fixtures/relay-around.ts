import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayStanding, WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../../packages/backends/test/fixtures/remove-dir.ts";
import type { Answer, Beside, PairingControl } from "../../src/app-control.ts";
import type { RelayDeps } from "../../src/relay-reach.ts";
import { Ssh } from "../../src/ssh.ts";
import { FakeServer } from "./fake-server.ts";
import { type Answer as Typed, FakeTerminal } from "./fake-terminal.ts";

/** What the tests of `monad relay install`, `status`, `allow` and `uninstall` share: a server and a terminal, and a monadd that is scripted. */

export const TARGET = "me@relay.example.net";

const homes: string[] = [];
const servers: FakeServer[] = [];

/** Behind all tests of a file. */
export async function cleanUp(): Promise<void> {
  for (const server of servers.splice(0)) {
    await server.remove();
  }
  for (const home of homes.splice(0)) {
    await removeDir(home);
  }
}

export function newHome(prefix = "monad-relay-install-"): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}

/** A server on which this user is root, for which monadd is asked by `control`. */
export function around(control: PairingControl, { home = newHome(), answers = [] as Typed[], interactive = true, platform = process.platform } = {}) {
  const server = new FakeServer();
  servers.push(server);
  server.set({ "signed-in-as-root": "" });
  const terminal = new FakeTerminal({ answers, interactive });
  /** What was put into a clipboard, this computer's or that of whoever sits at the terminal. */
  const copied: { here?: string; there?: string } = {};
  const deps = (over: FakeTerminal = terminal): RelayDeps => ({
    terminal: over,
    control,
    ssh: (target) => new Ssh(target, over.interactive, server.ssh, platform),
    isPublic: (address) => address === "127.0.0.1",
    home,
    comesBack: { by: "can-install", here: "this Mac" },
    askForMs: 0,
    order: { forMs: 0, pauseMs: 20, wordMs: 100 },
    copyHere: async (text) => {
      copied.here = text;
      return true;
    },
    copyThere: async (text) => {
      copied.there = text;
    },
  });
  const sshCalls = () => {
    const calls = server.get("ssh-calls").split("\n").filter(Boolean);
    server.set({ "ssh-calls": "" });
    return calls;
  };
  return { server, terminal, deps, home, sshCalls, copied };
}

export const nothing = { yes: false, all: false };

/** A monadd that is scripted: no phone is paired with it, and it keeps the relay that it is told. */
export function scripted(relay?: RelayStanding, answers: { devices?: number; ways?: Answer<{ ways: WaysResponse }>; stands?: Omit<RelayStanding, "address"> } = {}) {
  const told: Array<string | null> = [];
  const ways = (): Answer<{ ways: WaysResponse }> => answers.ways ?? { ok: true, ways: { home: false, relay } as unknown as WaysResponse };
  const control = {
    ways: async () => ways(),
    setRelay: async (address: string | null) => {
      told.push(address);
      relay = address === null ? undefined : { address, ...(answers.stands ?? { state: "connected" }) };
      return ways();
    },
    devices: async () => Array.from({ length: answers.devices ?? 0 }, () => ({})),
  } as unknown as PairingControl;
  return { control, told };
}

/**
 * One that calls two relays. As the real one it compares what it called when the person was asked, and keeps the present one beside a new one while a
 * phone is paired. An older one can call only one, and takes no word about another.
 */
export function scriptedTwo(calls: string[] = [], { phones = 0, isOlder = false } = {}) {
  const state = { calls, phones };
  const told: Array<{ relay: string | null; beside?: Beside }> = [];
  const standing = (address?: string): RelayStanding | undefined => (address === undefined ? undefined : { address, state: "connected" });
  const ways = (): Answer<{ ways: WaysResponse }> => ({ ok: true, ways: { home: false, relay: standing(state.calls[0]), relayBefore: standing(state.calls[1]) } as unknown as WaysResponse });
  const control = {
    ways: async () => ways(),
    setRelay: async (relay: string | null, beside?: Beside) => {
      told.push({ relay, beside });
      if (isOlder && beside) {
        return { ok: false, status: 400, code: "invalid_request", error: "the body is another one" };
      }
      if (beside && beside.calls.join() !== state.calls.join()) {
        return { ok: false, status: 409, code: "relay_changed", error: "the relays are others by now" };
      }
      const before = beside?.before === undefined && state.phones > 0 && !isOlder ? state.calls[0] : beside?.before;
      state.calls = relay === null ? [] : [relay, ...(before && before !== relay ? [before] : [])];
      return ways();
    },
    devices: async () => Array.from({ length: state.phones }, (_, at) => ({ id: String(at), name: "Pocket", ...(isOlder ? {} : { relays: state.calls.map((address) => ({ address, heard: true })) }) })),
  } as unknown as PairingControl;
  return { control, told, state };
}
