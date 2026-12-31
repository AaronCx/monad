import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAppConfig, readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { exposeDoor, parseExposeFlags, unexposeDoor } from "../src/expose.ts";
import { findTailscale, funnelOn, parseStatus, portUse, shown, TAILSCALE_BIN_ENV } from "../src/tailscale.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad device expose` and `unexpose` against a fake tailscale program (fixtures/fake-tailscale.ts): never
 * the real one, which would publish a port and put this machine's name in public certificate logs.
 */

const FAKE = join(import.meta.dir, "fixtures", "fake-tailscale.ts");
const DNS = "monad-test.example.ts.net";
const ADDRESS = `https://${DNS}:7443`;
const MACHINE = "0b0e2d4c-1a2b-4c3d-8e4f-5a6b7c8d9e0f";

let dir: string;
let configPath: string;
let tailscale: string[];

function status(overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    join(dir, "status.json"),
    JSON.stringify({
      BackendState: "Running",
      Self: { DNSName: `${DNS}.`, HostName: "monad-test" },
      CertDomains: [DNS],
      CurrentTailnet: { MagicDNSEnabled: true },
      ...overrides,
    }),
  );
}

function serve(config: unknown): void {
  writeFileSync(join(dir, "serve.json"), JSON.stringify(config));
}

function calls(): string[][] {
  const path = join(dir, "calls.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
    : [];
}

/** The calls that would change Tailscale: everything but the two reads. */
function changes(): string[][] {
  return calls().filter((args) => !["status --json", "serve status --json"].includes(args.join(" ")));
}

const OURS = {
  TCP: { "7443": { HTTPS: true } },
  Web: { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:7332" } } } },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-expose-"));
  configPath = join(dir, "home", "app.json");
  tailscale = [process.execPath, FAKE, "--state", dir];
  status();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("findTailscale", () => {
  const none = () => null;
  test("MONAD_TAILSCALE_BIN first: one path when it names a file, otherwise a command line", () => {
    expect(findTailscale({ env: { [TAILSCALE_BIN_ENV]: "/opt/x/tail scale" }, exists: () => true, which: none })).toEqual([
      "/opt/x/tail scale",
    ]);
    expect(findTailscale({ env: { [TAILSCALE_BIN_ENV]: "bun fake.ts --state d" }, exists: () => false, which: none })).toEqual([
      "bun",
      "fake.ts",
      "--state",
      "d",
    ]);
  });

  test("then PATH, then the macOS app, then Program Files on Windows", () => {
    expect(findTailscale({ env: { PATH: "/usr/bin" }, which: () => "/usr/bin/tailscale", exists: () => false })).toEqual([
      "/usr/bin/tailscale",
    ]);
    const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    expect(findTailscale({ env: {}, platform: "darwin", which: none, exists: (p) => p === app })).toEqual([app]);
    expect(findTailscale({ env: {}, platform: "linux", which: none, exists: (p) => p === app })).toBeUndefined();
    const exe = "D:\\Programs\\Tailscale\\tailscale.exe";
    expect(
      findTailscale({ env: { PROGRAMFILES: "D:\\Programs" }, platform: "win32", which: none, exists: (p) => p === exe }),
    ).toEqual([exe]);
    expect(
      findTailscale({ env: {}, platform: "win32", which: none, exists: (p) => p === "C:\\Program Files\\Tailscale\\tailscale.exe" }),
    ).toEqual(["C:\\Program Files\\Tailscale\\tailscale.exe"]);
  });
});

describe("what tailscale says", () => {
  test("the DNS name without its dot, in lower case, and whether it has a certificate", () => {
    expect(parseStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "Box.Example.ts.net." }, CertDomains: ["box.example.ts.net"] }))).toEqual({
      backendState: "Running",
      dnsName: "box.example.ts.net",
      https: true,
    });
    expect(parseStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.example.ts.net." } })).https).toBe(false);
    expect(parseStatus(JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "" } }))).toEqual({
      backendState: "NeedsLogin",
      https: false,
    });
    // Anything that is not a host name is no name at all.
    expect(parseStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "box/x.example." } })).dnsName).toBeUndefined();
    expect(() => parseStatus("not json")).toThrow("did not answer JSON");
    expect(() => parseStatus("{}")).toThrow("BackendState");
  });

  test("how a port is used: free, monad's forward, or something else", () => {
    expect(portUse({}, 7443)).toEqual({ kind: "free" });
    expect(portUse(OURS, 7443)).toEqual({ kind: "monad", target: "http://127.0.0.1:7332" });
    expect(portUse(OURS, 443)).toEqual({ kind: "free" });
    expect(portUse({ TCP: { "7443": { TCPForward: "127.0.0.1:22" } } }, 7443)).toEqual({ kind: "other" });
    const twoHandlers = {
      TCP: { "7443": { HTTPS: true } },
      Web: { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:7332" }, "/x": { Path: "/tmp" } } } },
    };
    expect(portUse(twoHandlers, 7443)).toEqual({ kind: "other" });
    const elsewhere = {
      TCP: { "7443": { HTTPS: true } },
      Web: { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: "http://10.0.0.2:80" } } } },
    };
    expect(portUse(elsewhere, 7443)).toEqual({ kind: "other" });
    expect(portUse({ Foreground: { abc: OURS } }, 7443)).toEqual({ kind: "monad", target: "http://127.0.0.1:7332" });
    expect(portUse({ ...OURS, Foreground: { abc: OURS } }, 7443)).toEqual({ kind: "other" });
  });

  test("Funnel on a port, in the background configuration or a foreground one", () => {
    expect(funnelOn({}, 7443)).toBe(false);
    expect(funnelOn({ AllowFunnel: { [`${DNS}:443`]: true } }, 7443)).toBe(false);
    expect(funnelOn({ AllowFunnel: { [`${DNS}:7443`]: true } }, 7443)).toBe(true);
    expect(funnelOn({ AllowFunnel: { [`${DNS}:7443`]: false } }, 7443)).toBe(false);
    expect(funnelOn({ Foreground: { abc: { AllowFunnel: { [`${DNS}:7443`]: true } } } }, 7443)).toBe(true);
  });

  test("expose's flags", () => {
    expect(parseExposeFlags([])).toEqual({ yes: false });
    expect(parseExposeFlags(["--yes", "--app-port", "9000"])).toEqual({ yes: true, appPort: 9000 });
    expect(parseExposeFlags(["--home", "-y"])).toEqual({ yes: true, home: true });
    expect(() => parseExposeFlags(["--home", "--app-port", "9000"])).toThrow("--app-port is for tailscale serve");
    expect(() => parseExposeFlags(["--app-port", "0"])).toThrow("1 to 65535");
    expect(() => parseExposeFlags(["--app-port", "x"])).toThrow("1 to 65535");
    expect(() => parseExposeFlags(["--public"])).toThrow("unknown flag --public");
  });
});

describe("monad device expose", () => {
  async function expose(terminal: FakeTerminal, extra: Partial<Parameters<typeof exposeDoor>[0]> = {}) {
    const probed: string[] = [];
    const code = await exposeDoor({
      tailscale,
      terminal,
      configPath,
      yes: false,
      probe: async (address) => {
        probed.push(address);
        return undefined;
      },
      ...extra,
    });
    return { code, probed };
  }

  test("explains, asks, runs tailscale serve on 7443 to the app port, and saves the address", async () => {
    writeAppConfig({ machineId: MACHINE, name: "Desk" }, configPath);
    const terminal = new FakeTerminal({ answers: ["y"] });
    const { code, probed } = await expose(terminal);
    expect(code).toBe(0);
    expect(changes()).toEqual([["serve", "--bg", "--https=7443", "http://127.0.0.1:7332"]]);
    expect(terminal.output).toContain(`This publishes monad's door for phones at ${ADDRESS}.`);
    expect(terminal.output).toContain("puts this machine's name in the public certificate logs for good");
    expect(terminal.output).toContain("Only devices in the same Tailscale network can connect");
    expect(terminal.questions).toEqual(["Publish it? [y/N] "]);
    expect(terminal.output).toContain(`Running: ${shown(tailscale, ["serve", "--bg", "--https=7443", "http://127.0.0.1:7332"])}\n`);
    expect(shown(["/usr/bin/tailscale"], ["serve", "--https=7443", "off"])).toBe("/usr/bin/tailscale serve --https=7443 off");
    expect(shown(["C:\\Program Files\\Tailscale\\tailscale.exe"], ["status"])).toBe("'C:\\Program Files\\Tailscale\\tailscale.exe' status");
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE, name: "Desk", address: ADDRESS });
    expect(probed).toEqual([ADDRESS]);
    expect(terminal.output).toContain(`${ADDRESS} answers.`);
    // Nobody can tell here whether a phone is paired, so it says what is for one that is, too.
    expect(terminal.output).toEndWith(
      "Next: monad device pair.\nA paired phone hears of this address the next time that it reaches this computer, at home for instance, and needs no new pairing then. To come this way it has to be in the same Tailscale network.\n",
    );
  });

  test("a no, or just Enter, publishes nothing and saves nothing", async () => {
    for (const answer of ["n", "", undefined]) {
      const terminal = new FakeTerminal({ answers: [answer] });
      expect((await expose(terminal)).code).toBe(1);
      expect(terminal.output).toContain("Nothing was published.");
    }
    expect(changes()).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
  });

  test("without a terminal it publishes only with --yes", async () => {
    const quiet = new FakeTerminal({ interactive: false });
    expect((await expose(quiet)).code).toBe(1);
    expect(quiet.output).toContain("pass --yes");
    expect(changes()).toEqual([]);
    const yes = new FakeTerminal({ interactive: false });
    expect((await expose(yes, { yes: true, runningAppPort: 40001 })).code).toBe(0);
    expect(changes()).toEqual([["serve", "--bg", "--https=7443", "http://127.0.0.1:40001"]]);
    expect(readAppConfig(configPath)?.address).toBe(ADDRESS);
    expect(readAppConfig(configPath)?.machineId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("--app-port wins over the port a running monadd names", async () => {
    await expose(new FakeTerminal(), { yes: true, runningAppPort: 40001, appPort: 9000 });
    expect(changes()).toEqual([["serve", "--bg", "--https=7443", "http://127.0.0.1:9000"]]);
  });

  test("HTTPS certificates off: says where to switch them on, and changes nothing", async () => {
    status({ CertDomains: null });
    const terminal = new FakeTerminal({ answers: ["y"] });
    expect((await expose(terminal)).code).toBe(1);
    expect(terminal.output).toContain("HTTPS certificates are off in this tailnet");
    expect(terminal.output).toContain("https://login.tailscale.com/admin/dns");
    expect(changes()).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
  });

  test("Tailscale not connected, or no DNS name: says so, and changes nothing", async () => {
    status({ BackendState: "Stopped" });
    writeFileSync(join(dir, "status-exit"), "1");
    const stopped = new FakeTerminal({ answers: ["y"] });
    expect((await expose(stopped)).code).toBe(1);
    expect(stopped.output).toContain("Tailscale is not connected (its state is Stopped)");
    rmSync(join(dir, "status-exit"));
    status({ Self: { DNSName: "" }, CertDomains: [] });
    const nameless = new FakeTerminal({ answers: ["y"] });
    expect((await expose(nameless)).code).toBe(1);
    expect(nameless.output).toContain("Switch MagicDNS on");
    expect(changes()).toEqual([]);
  });

  test("refuses while Funnel is on for 7443, and when 7443 serves something else", async () => {
    serve({ AllowFunnel: { [`${DNS}:7443`]: true } });
    const funnel = new FakeTerminal({ answers: ["y"] });
    expect((await expose(funnel, { yes: true })).code).toBe(1);
    expect(funnel.output).toContain("Funnel is on for port 7443");
    serve({ TCP: { "7443": { TCPForward: "127.0.0.1:22" } } });
    const taken = new FakeTerminal({ answers: ["y"] });
    expect((await expose(taken, { yes: true })).code).toBe(1);
    expect(taken.output).toContain("uses port 7443 for something else");
    serve({ ...OURS, Web: { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:7999" } } } } });
    const elsewhere = new FakeTerminal({ answers: ["y"] });
    expect((await expose(elsewhere, { yes: true })).code).toBe(1);
    expect(elsewhere.output).toContain("forwards port 7443 to http://127.0.0.1:7999. monad leaves it alone, because it may be another program's.");
    expect(changes()).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
    writeAppConfig({ machineId: MACHINE, address: ADDRESS }, configPath);
    const moved = new FakeTerminal({ answers: ["y"] });
    expect((await expose(moved, { yes: true })).code).toBe(1);
    expect(moved.output).toContain("Run monad device unexpose first, or pass --app-port.");
    expect(changes()).toEqual([]);
  });

  test("already published to the app port: saves the address and runs nothing", async () => {
    serve(OURS);
    const terminal = new FakeTerminal();
    expect((await expose(terminal)).code).toBe(0);
    expect(terminal.output).toContain("already publishes port 7443 to http://127.0.0.1:7332");
    expect(changes()).toEqual([]);
    expect(readAppConfig(configPath)?.address).toBe(ADDRESS);
  });

  test("puts its address in place of one that monad does not take any more, keeping the machine id and name", async () => {
    mkdirSync(join(dir, "home"));
    writeFileSync(configPath, JSON.stringify({ machineId: MACHINE, name: "Desk", address: "https://100.64.0.1:7443" }), { mode: 0o600 });
    expect(() => readAppConfig(configPath)).toThrow("address");
    expect((await expose(new FakeTerminal(), { yes: true })).code).toBe(0);
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE, name: "Desk", address: ADDRESS });
  });

  test("puts its address in place of one outside ts.net, which can be read and which no phone takes", async () => {
    writeAppConfig({ machineId: MACHINE, name: "Desk", address: "https://monad-test.example:7443" }, configPath);
    expect(readAppConfig(configPath)?.address).toBe("https://monad-test.example:7443");
    expect((await expose(new FakeTerminal(), { yes: true })).code).toBe(0);
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE, name: "Desk", address: ADDRESS });
  });

  test("a name that no phone takes, outside ts.net or with a part that begins with xn--: says so before it publishes anything", async () => {
    for (const name of ["monad-test.example", "ts.net.example", "xn--bcher-kva.example.ts.net"]) {
      status({ Self: { DNSName: `${name}.` }, CertDomains: [name] });
      const terminal = new FakeTerminal();
      expect({ name, code: (await expose(terminal, { yes: true })).code }).toEqual({ name, code: 1 });
      expect(terminal.output).toContain(`https://${name}:7443 cannot be monad's address for phones.`);
      expect(terminal.output).toContain("a name that ends in .ts.net");
    }
    expect(changes()).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
  });

  test("when tailscale serve fails, nothing is saved", async () => {
    writeFileSync(join(dir, "serve-fails"), "");
    const terminal = new FakeTerminal({ answers: ["y"] });
    expect((await expose(terminal)).code).toBe(1);
    expect(terminal.output).toContain("tailscale serve failed (exit 1), so nothing was saved.");
    expect(existsSync(configPath)).toBe(false);
  });

  test("says when the address does not answer yet", async () => {
    const terminal = new FakeTerminal({ answers: ["y"] });
    await expose(terminal, { probe: async () => "Unable to connect" });
    expect(terminal.output).toContain("It does not answer yet (Unable to connect)");
  });

  test("without tailscale it says where it looked", async () => {
    const terminal = new FakeTerminal({ answers: ["y"] });
    expect((await expose(terminal, { tailscale: undefined })).code).toBe(1);
    expect(terminal.output).toContain("tailscale was not found");
    expect(terminal.output).toContain("MONAD_TAILSCALE_BIN");
  });
});

describe("monad device unexpose", () => {
  test("turns monad's serve off and removes the address, keeping the machine id and name", async () => {
    serve(OURS);
    writeAppConfig({ machineId: MACHINE, name: "Desk", address: ADDRESS }, configPath);
    const terminal = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(0);
    expect(changes()).toEqual([["serve", "--https=7443", "off"]]);
    expect(terminal.output).toContain(`Running: ${shown(tailscale, ["serve", "--https=7443", "off"])}\n`);
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE, name: "Desk" });
    expect(portUse(JSON.parse(readFileSync(join(dir, "serve.json"), "utf8")), 7443)).toEqual({ kind: "free" });
  });

  test("keeps the address while the door for the home network is open: phones name it there too", async () => {
    serve(OURS);
    const config = { machineId: MACHINE, address: ADDRESS, home: true };
    writeAppConfig(config, configPath);
    const terminal = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(0);
    expect(changes()).toEqual([["serve", "--https=7443", "off"]]);
    expect(readAppConfig(configPath)).toEqual({ ...config, withdrawn: true });
    expect(terminal.output).toContain(
      "The address stays saved, because paired phones name it on every way.\nThe door for the home network is still open. monad device unexpose --home closes it.\n",
    );
    expect(terminal.output).not.toContain("relay");
    expect(terminal.output).toContain("monad device pair goes on to pair phones, in the network at home.");
    expect(terminal.output).not.toContain("Removed the address");

    // What stands at that port from now on may be another program's, and neither command takes it for monad's.
    serve({ ...OURS, Web: { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } });
    rmSync(join(dir, "calls.jsonl"));
    const again = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal: again, configPath })).toBe(1);
    expect(again.output).toContain("monad no longer publishes its door through Tailscale, and tailscale serve forwards port 7443 to http://127.0.0.1:3000.");
    expect(again.output).toContain("it may be another program's");
    const publishes = new FakeTerminal();
    expect(await exposeDoor({ tailscale, terminal: publishes, configPath, yes: true })).toBe(1);
    expect(publishes.output).toContain("it may be another program's");
    expect(changes()).toEqual([]);
    expect(readAppConfig(configPath)).toEqual({ ...config, withdrawn: true });

    // Published again it is monad's again.
    serve({});
    expect(await exposeDoor({ tailscale, terminal: new FakeTerminal(), configPath, yes: true })).toBe(0);
    expect(readAppConfig(configPath)).toEqual(config);
  });

  test("leaves a serve that is not monad's alone, and still removes the address", async () => {
    serve({ TCP: { "7443": { TCPForward: "127.0.0.1:22" } } });
    writeAppConfig({ machineId: MACHINE, address: ADDRESS }, configPath);
    const terminal = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(0);
    expect(changes()).toEqual([]);
    expect(terminal.output).toContain("monad leaves it alone");
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE });
  });

  test("keeps the address when tailscale serve fails, and says when nothing was published", async () => {
    serve(OURS);
    writeAppConfig({ machineId: MACHINE, address: ADDRESS }, configPath);
    writeFileSync(join(dir, "serve-fails"), "");
    const failed = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal: failed, configPath })).toBe(1);
    expect(readAppConfig(configPath)?.address).toBe(ADDRESS);
    rmSync(join(dir, "serve-fails"));
    serve({});
    writeAppConfig({ machineId: MACHINE }, configPath);
    const nothing = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal: nothing, configPath })).toBe(0);
    expect(nothing.output).toEndWith("\nmonad's door was not published through Tailscale.\n");
  });

  test("a computer that never had an address there: it names the ways that are still on, and what ends them", async () => {
    const home = "The door for the home network is still open. monad device unexpose --home closes it.\n";
    const relay = "monadd still calls the relay at 127.0.0.1:1. monad device unexpose --relay ends that.\n";
    const pairs = "monad device pair goes on to pair phones, in the network at home.\n";
    for (const [ways, left] of [
      [{ home: true }, `${home}${pairs}`],
      [{ relay: "127.0.0.1:1" }, `${relay}To pair another phone, run monad device expose or monad device expose --home first.\n`],
      [{ home: true, relay: "127.0.0.1:1" }, `${home}${relay}${pairs}`],
    ] as const) {
      writeAppConfig({ machineId: MACHINE, ...ways }, configPath);
      for (const found of [tailscale, undefined]) {
        const terminal = new FakeTerminal();
        expect(await unexposeDoor({ tailscale: found, terminal, configPath })).toBe(0);
        expect(terminal.output).toEndWith(`\nmonad's door was not published through Tailscale.\n${left}`);
      }
      expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE, ...ways });
    }
    // Also where it changes nothing, because what stands at that port may be another program's.
    serve(OURS);
    const terminal = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(1);
    expect(terminal.output).toEndWith(` --https=7443 off\n${home}${relay}`);
    expect(changes()).toEqual([]);
  });

  test("without a saved address a forward to this machine may be another program's: names it, and changes nothing", async () => {
    serve(OURS);
    for (const config of [undefined, { machineId: MACHINE }]) {
      if (config !== undefined) writeAppConfig(config, configPath);
      const terminal = new FakeTerminal();
      expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(1);
      expect(changes()).toEqual([]);
      expect(terminal.output).toBe(
        `No address for phones is saved here, and tailscale serve forwards port 7443 to http://127.0.0.1:7332. monad leaves it alone, because it may be another program's. If it is monad's, this ends it: ${shown(tailscale, ["serve", "--https=7443", "off"])}\n`,
      );
    }
  });

  test("removes an address outside ts.net like any other", async () => {
    writeAppConfig({ machineId: MACHINE, address: "https://monad-test.example:7443" }, configPath);
    const terminal = new FakeTerminal();
    expect(await unexposeDoor({ tailscale, terminal, configPath })).toBe(0);
    expect(terminal.output).toContain("Removed the address");
    expect(readAppConfig(configPath)).toEqual({ machineId: MACHINE });
  });

  test("with an address that monad does not take, it and pair --name change nothing and say in a sentence what puts it right", async () => {
    serve(OURS);
    mkdirSync(join(dir, "home"));
    const saved = JSON.stringify({ machineId: MACHINE, address: "https://100.64.0.1:7443" });
    writeFileSync(configPath, saved, { mode: 0o600 });
    const sentence = `the address for phones in ${configPath} is not one that monad takes; run monad device expose, which writes a new one, or take "address" out of that file`;
    await expect(unexposeDoor({ tailscale, terminal: new FakeTerminal(), configPath })).rejects.toThrow(new Error(sentence));
    // pair needs a real terminal, so here it is only the read that --name begins with.
    expect(() => ensureAppConfig(configPath)).toThrow(new Error(sentence));
    expect(changes()).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe(saved);
  });
});
