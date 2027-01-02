import { mock } from "bun:test";
import type { LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys, relayHereNote, relayHerePath } from "@aaroncx/engine";
import { relayName, type RelayStanding } from "@aaroncx/protocol";
import { ownPort } from "../../../daemon/test/helpers.ts";
import type { PairingControl } from "../../src/app-control.ts";
import { createRelay, type Relay } from "../../src/relay.ts";
import { installRelay, type RelayFlags } from "../../src/relay-install.ts";
import type { ThisMac } from "../../src/relay-mac.ts";
import { type OrderFlags, orderRelay } from "../../src/relay-order.ts";
import type { Outer } from "../../src/router.ts";
import { type Answer as Typed, FakeTerminal } from "./fake-terminal.ts";
import { around, newHome, nothing, scriptedTwo } from "./relay-around.ts";

/**
 * A home whose Mac is the relay, beside servers, for the states that only both together have. The Mac's relay is in this process and at 127.0.0.1
 * alone, which is the number of the home here, and that of a server is at ::1. So the two can have one name and one port, as where a person leads the
 * name of his home to a server. The job itself, launchd and the sandbox are in relay-mac.test.ts. monadd is scripted: what its line does is in the
 * tests of the daemon.
 */

export const [NAME, HOME, SERVER] = ["home.moves.example", "127.0.0.1", "::1"];
/** Where the name of the person leads. Every other one is looked up as ever, so this can stay for other files. */
export const name = { leadsTo: HOME };
const { lookup } = dns;
mock.module("node:dns/promises", () => ({
  ...dns,
  lookup: async (host: string, options: LookupAllOptions) => (host === NAME ? [{ address: name.leadsTo, family: name.leadsTo === SERVER ? 6 : 4 }] : await lookup(host, options)),
}));

const relays: Relay[] = [];

/** Behind each test. */
export function endRelays(): void {
  for (const relay of relays.splice(0)) {
    relay.close();
  }
  name.leadsTo = HOME;
}

async function relayAt(host: string, port: number, allow: string[]): Promise<Relay> {
  const relay = createRelay({ allow });
  relays.push(relay);
  await relay.listen(port, [host]);
  return relay;
}

/** A Mac without launchd: what it is told runs here. */
function aMac() {
  let job: { port: number; names: string[]; relay: Relay } | undefined;
  const said: { outer: Outer; asked: number } = { outer: { kind: "public", address: HOME }, asked: 0 };
  const mac: ThisMac = {
    cannot: () => undefined,
    outer: async () => {
      said.asked++;
      return said.outer;
    },
    atHome: async () => ({}),
    firewall: async () => "off",
    signIn: async () => "by-hand",
    job: () => job && { port: job.port, names: job.names, monad: "/Applications/monad", isGone: false },
    hasJob: async () => job !== undefined,
    runs: async () => job && { pid: process.pid, since: new Date(), isOlder: false },
    lastWord: () => undefined,
    whyNotFree: async () => undefined,
    put: async ({ port = job?.port as number, names }) => {
      job?.relay.close();
      const all = [...new Set([...(job?.names ?? []), ...names])];
      job = { port, names: all, relay: await relayAt(HOME, port, all) };
      return { ok: true };
    },
    remove: async () => {
      job?.relay.close();
      job = undefined;
      return { ok: true };
    },
  };
  /** The job is there, and nobody answers at its port. */
  const stops = (): void => job?.relay.close();
  return { mac, said, stops };
}

/**
 * A person at home, with phones and with what monadd calls. `silent` says of an address that monadd gets no line there, and `came` when the phones last
 * came through it.
 */
export function atHomeWithMac({ calls = [] as string[], phones = 1, isOlder = false } = {}) {
  const [home, { mac, said, stops }] = [newHome("monad-relay-home-"), aMac()];
  const monadd = scriptedTwo(calls, { phones, isOlder });
  const silent = { is: (_address: string): boolean => false };
  /** What monadd finds on this computer without being told that it is here. */
  const found: { here?: string } = {};
  const came: Record<string, string | undefined> = {};
  /** What was noted of the relay on this Mac each time that monadd was told something. */
  const then: (string | undefined)[] = [];
  const shown = <T>(answer: T): T => {
    const { ways } = answer as { ways?: Record<string, RelayStanding | undefined> };
    for (const which of ["relay", "relayBefore"]) {
      const one = ways?.[which];
      if (ways && one && silent.is(one.address)) {
        ways[which] = { ...one, state: "unreachable", error: "it takes no connection" };
      } else if (ways && one && [told()?.relay, found.here].includes(one.address)) {
        ways[which] = { ...one, state: "here" } as RelayStanding;
      }
    }
    return answer;
  };
  const control = {
    ...monadd.control,
    ways: async () => shown(await monadd.control.ways()),
    setRelay: async (...words: Parameters<PairingControl["setRelay"]>) => {
      then.push(told()?.relay);
      return shown(await monadd.control.setRelay(...words));
    },
    setHome: async () => shown(await monadd.control.ways()),
    devices: async () => (await monadd.control.devices()).map((device) => ({ ...device, ...(device.relays && { relays: device.relays.map((relay) => ({ ...relay, cameAt: came[relay.address] })) }) })),
  } as PairingControl;
  const read = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
  /** What is noted of the relay on this Mac for monadd. */
  const told = () => {
    const path = relayHerePath({ MONAD_HOME: home });
    return existsSync(path) ? relayHereNote(path) : undefined;
  };
  const own = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: home })).signKey);
  const port = ownPort();
  const serverAt = () => {
    const one = around(control, { home });
    const deps = (terminal: FakeTerminal) => ({ ...one.deps(terminal), mac, isPublic: (address: string) => [HOME, SERVER].includes(address) });
    const run = async (command: typeof installRelay, answers: Typed[] = ["y"], flags: Partial<RelayFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await command(deps(terminal), { ...nothing, ...flags }), text: terminal.output, asked: terminal.questions };
    };
    const order = async (answers: Typed[] = ["y"], flags: Partial<OrderFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await orderRelay(deps(terminal), { ports: [port], allow: [], yes: false, address: NAME, ...flags }, async () => 7), text: terminal.output, asked: terminal.questions };
    };
    return { ...one, run, order, starts: (at = port) => relayAt(SERVER, at, [own]) };
  };
  const { run } = serverAt();
  return {
    ...monadd,
    home,
    mac,
    said,
    stops,
    silent,
    found,
    came,
    then,
    words: monadd.told,
    port,
    own,
    serverAt,
    run,
    /** The Mac is made the relay, and its port is said to be open where that is asked. */
    here: (flags: Partial<RelayFlags> = {}) => run(installRelay, [""], { here: true, port, yes: true, ...flags }),
    byName: `${NAME}:${port}`,
    note: () => read(join(home, "relay.json")),
    told,
  };
}
