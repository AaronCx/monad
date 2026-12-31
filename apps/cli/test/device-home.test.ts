import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type AppConfig, type DaemonInfo, parseProofPairingLink, type ProofPairingLink, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { bootDaemon, type TestDaemon } from "../../daemon/test/helpers.ts";
import { type Answer, daemonPairingControl, type PairingControl } from "../src/app-control.ts";
import { listDevices } from "../src/device.ts";
import { exposeHome, unexposeHome } from "../src/home-door.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad device expose --home` and `unexpose --home` (decision record 0023) against a real monadd in test mode, whose door is on
 * a free port of 127.0.0.1 then, with a test phone; and what they say of a monadd that cannot, which is scripted.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://monad-test.example.ts.net:7443";
const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");

let home: string;
let daemon: TestDaemon;
let control: PairingControl;

const info = () => JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-device-home-"));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  control = daemonPairingControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info: info() });
});

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  await removeDir(home);
});

/** The command, as somebody types it. It never starts a monadd of its own. */
function monad(...args: string[]) {
  const env = { ...process.env, MONAD_HOME: home, MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_TAILSCALE_BIN: `${process.execPath} --version` };
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, CLI_MAIN, "device", ...args], { env, stdin: "ignore" });
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
}

/** Paired at the door for the home network, because this computer has no other way. */
async function pairedPhone(): Promise<TestPhone> {
  const opened = await control.openPairing();
  if (!opened.ok) {
    throw new Error(opened.error);
  }
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.pairing.appPort}`, name: "Pocket" }).atHome((await homePort()) as number);
  await phone.pair(parseProofPairingLink(opened.pairing.link) as ProofPairingLink);
  await phone.collect();
  expect((await control.confirm(opened.pairing.id, phone.digits())).ok).toBe(true);
  expect((await phone.collect()).json.status).toBe("paired");
  return phone;
}

async function homePort(): Promise<number | undefined> {
  const answer = await control.ways();
  return answer.ok ? answer.ways.ways[0]?.port : undefined;
}

describe("against monadd", () => {
  test("it explains, asks, and opens nothing on a no, on Enter, on Ctrl-C and without a terminal", async () => {
    for (const answer of ["n", "", undefined]) {
      const terminal = new FakeTerminal({ answers: [answer] });
      expect(await exposeHome({ control, terminal, yes: false })).toBe(1);
      expect(terminal.questions).toEqual(["Open it? [y/N] "]);
      expect(terminal.output).toContain("on port 7333 in every private network that this computer joins, also in a cafe.");
      expect(terminal.output).toContain("Phones pair there and come back there, without Tailscale.\n");
      expect(terminal.output).toContain("can know this computer again by it");
      expect(terminal.output).toContain("To take it out of Tailscale does not close this door to it.");
      expect(terminal.output).toEndWith("Nothing was opened.\n");
    }
    const quiet = monad("expose", "--home");
    expect({ code: quiet.code, last: quiet.out.trim().split("\n").at(-1) }).toEqual({
      code: 1,
      last: "expose --home asks before it opens anything: run it in a terminal, or pass --yes.",
    });
    expect(readAppConfig(join(home, "app.json"))?.home).toBeUndefined();
  });

  test("before a phone is paired it waits for one, and then a phone pairs there and gets in without Tailscale", async () => {
    const terminal = new FakeTerminal({ answers: ["y"] });
    expect(await exposeHome({ control, terminal, yes: false })).toBe(0);
    expect(terminal.output).toContain("The door for the home network opens when you pair a phone, and stays open while one is paired.\nNext: monad device pair.\n");
    expect(monad("list").out).toBe("No phone is paired. monad device pair pairs one.\nThe door for the home network opens when you pair a phone, and stays open while one is paired.\n");
    const phone = await pairedPhone();
    const port = await homePort();
    expect((await phone.machine()).status).toBe(200);
    expect(Object.keys(readAppConfig(join(home, "app.json")) ?? {})).toEqual(["machineId", "home"]);
    // Where it is open already nobody is asked.
    const again = new FakeTerminal();
    expect(await exposeHome({ control, terminal: again, yes: false })).toBe(0);
    expect(again.output).toStartWith(`The door for the home network is open: 127.0.0.1, port ${port}.\n`);
    expect(again.output).toEndWith("monad device unexpose --home closes it.\n");
    expect(monad("list").out).toEndWith(`\nThe door for the home network is open: 127.0.0.1, port ${port}.\n`);
  });

  test("unexpose --home closes it and cuts who came through it", async () => {
    const [device] = await control.devices();
    const { code, out } = monad("unexpose", "--home");
    expect({ code, out }).toEqual({
      code: 0,
      out: "The door for the home network is closed, and what came through it was cut.\nPhones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n",
    });
    expect({ port: await homePort(), home: readAppConfig(join(home, "app.json"))?.home }).toEqual({ port: undefined, home: undefined });
    expect(monad("list").out).not.toContain("home network");
    expect((await control.devices()).map(({ id }) => id)).toEqual([device?.id as string]);
    // With --yes nobody is asked, also without a terminal.
    expect(monad("expose", "--home", "--yes").code).toBe(0);
    expect(await homePort()).toBeGreaterThan(0);
  });

  test("where it was the last way it says so, and the address that Tailscale's way left behind goes with it", () => {
    const path = join(home, "app.json");
    const noWay = "Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n";
    const machineId = readAppConfig(path)?.machineId as string;
    for (const [config, more, left] of [
      [{ machineId, address: ADDRESS, withdrawn: true, home: true }, noWay, ["machineId"]],
      [{ machineId, address: ADDRESS, home: true }, "", ["machineId", "address"]],
      [{ machineId, relay: "127.0.0.1:1", home: true }, "", ["machineId", "relay"]],
    ] as Array<[AppConfig, string, string[]]>) {
      writeAppConfig(config, path);
      const { code, out } = monad("unexpose", "--home");
      expect({ code, out }).toEqual({ code: 0, out: `The door for the home network is closed, and what came through it was cut.\n${more}` });
      expect(Object.keys(readAppConfig(path) ?? {})).toEqual(left);
    }
  });

  test("its words", () => {
    expect(monad("expose", "--home", "--app-port", "9000")).toMatchObject({ code: 1, err: expect.stringContaining("--app-port is for tailscale serve") });
    expect(monad("unexpose", "--house")).toMatchObject({ code: 1, err: expect.stringContaining("takes no arguments but --home") });
    expect(monad("--help").out).toContain("expose --home [--yes]");
  });
});

describe("what it says of", () => {
  const says = (answer: Answer<{ ways: WaysResponse }>): PairingControl => ({
    ...control,
    devices: async () => [],
    ways: async () => (answer.ok ? { ok: true, ways: { home: false, ways: [] } } : answer),
    setHome: async () => answer,
  });
  const run = async (answer: Answer<{ ways: WaysResponse }>) => {
    const terminal = new FakeTerminal({ interactive: false });
    return { code: await exposeHome({ control: says(answer), terminal, yes: true }), out: terminal.output };
  };

  test("addresses and a name", async () => {
    const { code, out } = await run({ ok: true, ways: { home: true, ways: [{ kind: "home", hosts: ["192.168.50.20", "10.0.0.7", "studio.local"], port: 7333 }] } });
    expect(code).toBe(0);
    expect(out).toContain("The door for the home network is open: 192.168.50.20, 10.0.0.7 and studio.local, port 7333.\nA paired phone hears of it");
  });

  test("a computer without a private network", async () => {
    const { code, out } = await run({ ok: true, ways: { home: true, ways: [] } });
    expect(code).toBe(0);
    expect(out).toContain("The door for the home network is open, but this computer is in no private network now.\n");
  });

  test("a port that is taken: it does not end well, and monadd goes on trying", async () => {
    const closed = { code: "cannot_open", error: "port 7333 is in use by another program" } as const;
    const { code, out } = await run({ ok: true, ways: { home: true, ways: [], closed } });
    expect(code).toBe(1);
    expect(out).toEndWith("The door for the home network cannot open: port 7333 is in use by another program. monadd tries again every 30 seconds.\n");
  });

  test("a monadd from before it: what to do, and nothing in the list", async () => {
    const older = { ok: false, status: 404, code: "not_found", error: "not found" } as const;
    const sentence = "The running monadd has no door for the home network: it is older than this monad. Run monad daemon stop, then try again.\n";
    expect(await run(older)).toEqual({ code: 1, out: sentence });
    const closing = new FakeTerminal();
    expect({ code: await unexposeHome({ control: says(older), terminal: closing }), out: closing.output }).toEqual({ code: 1, out: sentence });
    const list = new FakeTerminal();
    expect({ code: await listDevices(says(older), list), out: list.output }).toEqual({ code: 0, out: "No phone is paired. monad device pair pairs one.\n" });
  });
});
