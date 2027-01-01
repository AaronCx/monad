import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type AppConfig, type DaemonInfo, parseProofPairingLink, type ProofPairingLink, relayName, type RelayStanding, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { bootDaemon, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { type Answer, daemonPairingControl, type PairingControl } from "../src/app-control.ts";
import { listDevices } from "../src/device.ts";
import { parseExposeFlags, unexposeDoor } from "../src/expose.ts";
import { PAIR_FAILED, pairDevice } from "../src/pair.ts";
import { createRelay, type Relay } from "../src/relay.ts";
import { exposeRelay, unexposeRelay } from "../src/relay-way.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad device expose --relay` and `unexpose --relay` (decision record 0023, "The relay") against a real monadd in test mode,
 * with monad's own relay on 127.0.0.1 and a test phone; and what they say of each way that a relay can stand, which is scripted.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://monad-test.example.ts.net:7443";
const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");

let home: string;
let daemon: TestDaemon;
let control: PairingControl;
let relay: Relay | undefined;

const info = () => JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-device-relay-"));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  control = daemonPairingControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info: info() });
});

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  relay?.close();
  await removeDir(home);
});

/** The command, as somebody types it. It never starts a monadd of its own. */
async function monad(...args: string[]) {
  const env = { ...process.env, MONAD_HOME: home, MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_TAILSCALE_BIN: `${process.execPath} --version` };
  // Not in one step: the relay is in this process, and has to answer meanwhile.
  const run = Bun.spawn([process.execPath, CLI_MAIN, "device", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out, err };
}

async function pairedPhone(): Promise<TestPhone> {
  const opened = await control.openPairing();
  if (!opened.ok) {
    throw new Error(opened.error);
  }
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.pairing.appPort}`, name: "Pocket", login: "phone-owner@example.com" });
  await phone.pair(parseProofPairingLink(opened.pairing.link) as ProofPairingLink);
  await phone.collect();
  expect((await control.confirm(opened.pairing.id, phone.digits())).ok).toBe(true);
  expect((await phone.collect()).json.status).toBe("paired");
  return phone;
}

async function standing(): Promise<RelayStanding | undefined> {
  const answer = await control.ways();
  return answer.ok ? answer.ways.relay : undefined;
}

describe("against monadd", () => {
  let port = 0;
  let address = "";
  let phone: TestPhone;

  beforeAll(async () => {
    // A free port, for a relay that comes later.
    const first = createRelay({ allow: [] });
    port = await first.listen(0, ["127.0.0.1"]);
    first.close();
    address = `127.0.0.1:${port}`;
  });

  test("it explains, asks, and changes nothing on a no, on Enter, on Ctrl-C and without a terminal", async () => {
    for (const answer of ["n", "", undefined]) {
      const terminal = new FakeTerminal({ answers: [answer] });
      expect(await exposeRelay({ control, terminal, yes: false, address })).toBe(1);
      expect(terminal.questions).toEqual(["Use it? [y/N] "]);
      expect(terminal.output).toContain(`This has monadd call the relay at ${address} and wait there for the phones that you paired.`);
      expect(terminal.output).toContain("from anywhere, without Tailscale, if the app on them is one that knows relays.");
      expect(terminal.output).toContain("can see that this computer and a phone talk, when, how much, and the network addresses of both. Never what:");
      expect(terminal.output).toContain("If you lose a phone, monad device revoke on each computer shuts it out. To take it out of Tailscale does not close this way to it.");
      expect(terminal.output).toEndWith("Nothing was changed.\n");
    }
    const quiet = await monad("expose", "--relay", address);
    expect({ code: quiet.code, last: quiet.out.trim().split("\n").at(-1) }).toEqual({
      code: 1,
      last: "expose --relay asks before it calls anybody: run it in a terminal, or pass --yes.",
    });
    expect(readAppConfig(join(home, "app.json"))?.relay).toBeUndefined();
  });

  test("it prints the line for the relay's machine, and that line lets this computer's phones through", async () => {
    const terminal = new FakeTerminal({ answers: ["y"] });
    expect(await exposeRelay({ control, terminal, yes: false, address })).toBe(0);
    const [, name = "", at] = /\n {2}monad relay --allow (m-[0-9a-f]{32}) --port (\d+)\n/.exec(terminal.output) ?? [];
    expect(Number(at)).toBe(port);
    expect(terminal.output).toContain(`a computer at home if your router leads its port ${port} there. Some providers give a home no public address of its own`);
    expect(terminal.output).toEndWith(`monadd calls the relay at ${address} as soon as a phone is paired.\nNext: monad device pair. No phone pairs through a relay, so for that monad device expose --home or monad device expose has to be on.\nmonad device unexpose --relay switches it off.\n`);
    expect((await monad("list")).out).toBe(`No phone is paired. monad device pair pairs one.\nmonadd calls the relay at ${address} as soon as a phone is paired.\n`);
    // As it says: with the relay alone there is no code.
    const pairing = new FakeTerminal();
    expect(await pairDevice({ control, terminal: pairing })).toBe(PAIR_FAILED);
    expect(pairing.output).toStartWith("No phone pairs through a relay. To pair one, open one of these ways, then run monad device pair again:\n  monad device expose --home ");
    writeAppConfig({ ...(readAppConfig(join(home, "app.json")) as AppConfig), address: ADDRESS }, join(home, "app.json"));
    phone = await pairedPhone();
    expect(name).toBe(relayName(phone.link?.signKey as string));
    await waitFor(async () => (await standing())?.state === "unreachable", "the first try");
    expect((await monad("list")).out).toEndWith(`\nThere is no line to the relay at ${address}: it takes no connection (ECONNREFUSED). monadd tries again.\n`);
    relay = createRelay({ allow: [name] });
    await relay.listen(port, ["127.0.0.1"]);
    // Asked for again nobody is asked, and it tries at once.
    const again = new FakeTerminal();
    expect(await exposeRelay({ control, terminal: again, yes: false, address })).toBe(0);
    // The relay is there, so nothing is said of how to start one.
    expect(again.output).toBe(
      `The line to the relay at ${address} stands.\nmonad device list says how it stands. A paired phone hears of it the next time that it reaches this computer. An app that knows no relays yet leaves it out.\nmonad device unexpose --relay switches it off.\n`,
    );
    expect((await phone.overRelay(port, name).machine()).json.ways).toEqual([{ kind: "relay", host: "127.0.0.1", port, name }]);
    expect((await monad("list")).out).toEndWith(`\nThe line to the relay at ${address} stands.\n`);
  });

  test("unexpose without a word keeps the address for it, and says what is still on", async () => {
    const path = join(home, "app.json");
    const before = readAppConfig(path) as AppConfig;
    for (const [config, open, next] of [
      [before, "", "To pair another phone, run monad device expose or monad device expose --home first."],
      [
        { ...before, home: true },
        "The door for the home network is still open. monad device unexpose --home closes it.\n",
        "monad device pair goes on to pair phones, in the network at home.",
      ],
    ] as const) {
      writeAppConfig(config, path);
      const terminal = new FakeTerminal();
      expect(await unexposeDoor({ tailscale: undefined, terminal, configPath: path })).toBe(0);
      expect(terminal.output).toEndWith(
        `The address stays saved, because paired phones name it on every way.\n${open}monadd still calls the relay at ${address}. monad device unexpose --relay ends that.\n${next}\n`,
      );
      expect(readAppConfig(path)).toEqual({ ...config, withdrawn: true });
    }
    writeAppConfig(before, path);
    expect((await phone.overRelay(port, relayName(phone.link?.signKey as string)).machine()).status).toBe(200);
  });

  test("unexpose --relay ends the line and who came through it, and as the last way takes the address along", async () => {
    const path = join(home, "app.json");
    const stream = await phone.overRelay(port, relayName(phone.link?.signKey as string)).openStream();
    const sentence = "monadd calls no relay any more, and what came through one was cut. A relay that you run goes on until you stop it.\n";
    expect(await monad("unexpose", "--relay")).toEqual({ code: 0, out: sentence, err: "" });
    await stream.ended;
    expect({ standing: await standing(), file: Object.keys(readAppConfig(path) ?? {}) }).toEqual({ standing: undefined, file: ["machineId", "address"] });
    expect((await monad("list")).out).not.toContain("relay");
    // With --yes nobody is asked, also without a terminal.
    expect((await monad("expose", "--relay", address, "--yes")).code).toBe(0);
    expect((await standing())?.state).toBe("connected");
    writeAppConfig({ ...(readAppConfig(path) as AppConfig), withdrawn: true }, path);
    expect((await monad("unexpose", "--relay")).out).toBe(`${sentence}Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n`);
    expect(Object.keys(readAppConfig(path) ?? {})).toEqual(["machineId"]);
  });

  test("its words", async () => {
    expect(parseExposeFlags(["--relay", "Relay.Example.NET:7334"])).toEqual({ yes: false, relay: "relay.example.net:7334" });
    expect(parseExposeFlags(["--relay", "[2001:db8::5]:443", "--yes"])).toEqual({ yes: true, relay: "[2001:db8::5]:443" });
    for (const wrong of [[], ["relay.example.net"], ["relay.example.net:0"], ["relay.example.net:65536"], ["https://relay.example.net:7334"], ["2001:db8::5:7334"], ["--yes"]]) {
      expect(() => parseExposeFlags(["--relay", ...wrong])).toThrow("--relay needs the relay's host and port, such as relay.example.net:7334");
    }
    expect(() => parseExposeFlags(["--relay", "relay.example.net:7334", "--home"])).toThrow("--home and --relay are two ways: name one at a time");
    expect(() => parseExposeFlags(["--relay", "relay.example.net:7334", "--app-port", "9000"])).toThrow("says nothing about --relay");
    expect(await monad("unexpose", "--home", "--relay")).toMatchObject({ code: 1, err: expect.stringContaining("takes no arguments but --home or --relay, one at a time") });
    expect((await monad("--help")).out).toContain("expose --relay <host:port> [--yes]");
  });
});

describe("what it says of a relay that", () => {
  const address = "relay.example.net:7334";
  const name = `m-${"0123456789abcdef".repeat(2)}`;
  const says = (answer: Answer<{ ways: WaysResponse }>): PairingControl => ({
    ...control,
    devices: async () => [],
    ways: async () => answer,
    setRelay: async () => answer,
  });
  const run = async (relay: Omit<RelayStanding, "address">) => {
    const answer: Answer<{ ways: WaysResponse }> = { ok: true, ways: { home: false, ways: [], relay: { address, ...relay } } };
    const [terminal, list] = [new FakeTerminal({ interactive: false }), new FakeTerminal()];
    const code = await exposeRelay({ control: says(answer), terminal, yes: true, address });
    await listDevices(says(answer), list);
    const line = list.output.split("\n")[1] as string;
    return { code, line, out: terminal.output, both: terminal.output.includes(`${line}\n`) };
  };

  test("does not know this computer, says nothing, or was found here: how it stands, and the line without a port that is the usual one", async () => {
    for (const [relay, line] of [
      [
        { name, state: "refused" },
        `The relay at ${address} does not let this computer in. Where monad relay install made it, run monad relay allow ${name} on the computer where you ran that. One that you started by hand needs --allow ${name}. monadd tries again.`,
      ],
      [{ name, state: "trying" }, `monadd calls the relay at ${address}, and has no answer yet.`],
      [
        { name, state: "here" },
        `The line to the relay stands, but from here it was found on this computer only, and not at ${address}. A router can be the reason. Whether a phone finds it there shows on a phone without Wi-Fi.`,
      ],
      [{ name, state: "unreachable", error: "it does not answer" }, `There is no line to the relay at ${address}: it does not answer. monadd tries again.`],
    ] as const) {
      const told = await run(relay);
      // The relay often starts only after this, so that it is not there yet is no failure.
      expect({ code: told.code, line: told.line, both: told.both }).toEqual({ code: 0, line, both: true });
      // Nor is it the only way: a relay that monad put on a server is there already, and has no monad beside it.
      expect(told.out).toStartWith(`If monad relay install made the relay there, it runs already and only has to know this computer. Run monad relay allow ${name} on the computer where you ran that, if you did not yet.
If there is no relay yet, run on the machine that is to be one:

  monad relay --allow ${name}
`);
    }
  });

  test("cannot be told this computer's name, because its keys are gone", async () => {
    const { code, out } = await run({ state: "unreachable", error: "app-keys.json is missing" });
    expect({ code, out }).toEqual({ code: 1, out: `There is no line to the relay at ${address}: app-keys.json is missing. monadd tries again.\n` });
  });

  test("a monadd from before it does not know", async () => {
    const sentence = "The running monadd knows no relay: it is older than this monad. Run monad daemon stop, then try again.\n";
    for (const [status, code] of [[404, "not_found"], [400, "invalid_request"]] as const) {
      const older: PairingControl = { ...says({ ok: false, status, code, error: "no" }), ways: async () => ({ ok: true, ways: { home: false, ways: [] } }) };
      const [on, off] = [new FakeTerminal(), new FakeTerminal()];
      expect(await exposeRelay({ control: older, terminal: on, yes: true, address })).toBe(1);
      expect(on.output).toEndWith(sentence);
      expect({ code: await unexposeRelay({ control: older, terminal: off }), out: off.output }).toEqual({ code: 1, out: sentence });
    }
  });
});
