import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appConfigPath, appKeysPath, ensureAppKeys, writeAppConfig } from "@aaroncx/engine";
import { type DaemonInfo, parseProofPairingLink, type ProofPairingLink, relayName, type WaysResponse } from "@aaroncx/protocol";
import { TestPhone } from "../../../daemon/test/fixtures/proof-phone.ts";
import { bootDaemon, ownPort, type TestDaemon, waitFor } from "../../../daemon/test/helpers.ts";
import { daemonPairingControl } from "../../src/app-control.ts";
import { listDevices } from "../../src/device.ts";
import { placeText } from "../../src/relay-ask.ts";
import { installRelay, type RelayFlags } from "../../src/relay-install.ts";
import { type Answer as Typed, FakeTerminal } from "./fake-terminal.ts";
import { around, newHome, nothing } from "./relay-around.ts";

/** What the tests of a relay that moves share: a real monadd in test mode, with phones that know only the relay that they heard of. */

/** The person's servers, as ssh knows them. */
export const TARGETS = ["me@a.example.net", "me@b.example.net", "me@c.example.net"] as const;

const daemons: TestDaemon[] = [];

/** Behind each test. */
export async function endDaemons(): Promise<void> {
  for (const { proc } of daemons.splice(0)) {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
}

/** A computer with a monadd of its own and these phones, paired over Tailscale's way in, and the servers that its person has. */
export async function computer(...phoneNames: string[]) {
  const home = newHome("monad-relay-moves-");
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://monad-test.example.ts.net:7443" }, appConfigPath({ MONAD_HOME: home }));
  const daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  daemons.push(daemon);
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
  const control = daemonPairingControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info });
  const phones: TestPhone[] = [];
  const pairs = async (name: string): Promise<void> => {
    const opened = await control.openPairing();
    if (!opened.ok) {
      throw new Error(opened.error);
    }
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.pairing.appPort}`, name, login: "phone-owner@example.com" });
    await phone.pair(parseProofPairingLink(opened.pairing.link) as ProofPairingLink);
    await phone.collect();
    expect((await control.confirm(opened.pairing.id, phone.digits())).ok).toBe(true);
    expect((await phone.collect()).json.status).toBe("paired");
    phones.push(phone);
  };
  for (const name of phoneNames) {
    await pairs(name);
  }
  const name = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: home })).signKey);

  const ways = async (): Promise<WaysResponse> => {
    const answer = await control.ways();
    if (!answer.ok) {
      throw new Error(answer.error);
    }
    return answer.ways;
  };
  const places = async () => {
    const { relay, relayBefore } = await ways();
    return [relay?.address, relayBefore?.address];
  };
  const stand = () =>
    waitFor(async () => {
      const { relay, relayBefore } = await ways();
      return relay?.state === "connected" && (relayBefore?.state ?? "connected") === "connected";
    }, "every line");
  /** The phone asks through the relay on that port, as an app that knows that one, and then monadd knows what it heard. */
  const asks = async (phone: TestPhone, port: number): Promise<number[]> => {
    const answer = await phone.overRelay(port, name).machine();
    const relays = (answer.json.ways as Array<{ kind: string; host: string; port: number }>).filter(({ kind }) => kind === "relay");
    const ports = relays.map((way) => way.port);
    const first = placeText(relays[0]?.host as string, ports[0] as number);
    await waitFor(async () => (await control.devices()).find(({ id }) => id === phone.deviceId)?.relays?.some(({ address, heard }) => heard && address === first) === true, "what the phone heard");
    return ports;
  };

  /** One server of the person's. To the ssh of each the two others lead elsewhere. */
  const serverAt = (target: string) => {
    const one = around(control, { home });
    one.server.set({ elsewhere: [...TARGETS].filter((other) => other !== target).join("\n") });
    const port = ownPort();
    const run = async (command: typeof installRelay, answers: Typed[] = ["y"], flags: Partial<RelayFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      const code = await command(one.deps(terminal), { ...nothing, server: target, ...flags });
      return { code, text: terminal.output };
    };
    const install = (answers: Typed[] = ["y"], flags: Partial<RelayFlags> = {}) => run(installRelay, answers, { address: "127.0.0.1", port, ...flags });
    return { ...one, target, port, address: `127.0.0.1:${port}`, run, install };
  };
  const note = () => JSON.parse(readFileSync(join(home, "relay.json"), "utf8"));
  const noted = ({ target, address }: { target: string; address: string }) => ({ server: target, address, named: true });
  const list = async (): Promise<string> => {
    const terminal = new FakeTerminal();
    expect(await listDevices(control, terminal, home)).toBe(0);
    return terminal.output;
  };
  return { home, daemon, control, phones, pairs, name, ways, places, stand, asks, serverAt, note, noted, list };
}
