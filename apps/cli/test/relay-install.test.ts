import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigPath, appKeysPath, ensureAppKeys, readAppKeys, writeAppConfig } from "@aaroncx/engine";
import { type DaemonInfo, relayName, type RelayStanding, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bootDaemon, ownPort, type TestDaemon } from "../../daemon/test/helpers.ts";
import { type Answer, daemonPairingControl, type PairingControl } from "../src/app-control.ts";
import { askRelay, isPublic, placeText } from "../src/relay-ask.ts";
import { allowComputer, installRelay, parseRelayServerFlags, type RelayDeps, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { createRelay } from "../src/relay.ts";
import { serverScript } from "../src/relay-server.ts";
import { isSshTarget, Ssh, sshBin } from "../src/ssh.ts";
import { FakeServer } from "./fixtures/fake-server.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { newKey } from "./fixtures/relay-ends.ts";

/**
 * `monad relay install`, `status`, `allow` and `uninstall` (decision record 0023, "A server by one command") as the person meets them: what
 * they read before the yes, what is refused, and what is said at the end, against a real monadd in test mode, with a made-up ssh that leads
 * to a made-up server (fixtures/fake-server.ts) whose relay is a real one. The script itself: relay-server.test.ts.
 */

setDefaultTimeout(60_000);

const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");
const TARGET = "me@relay.example.net";

const homes: string[] = [];
const servers: FakeServer[] = [];
afterAll(async () => {
  for (const server of servers) {
    await server.remove();
  }
  for (const home of homes) {
    await removeDir(home);
  }
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "monad-relay-install-"));
  homes.push(home);
  return home;
}

/** A server on which this user is root, for which monadd is asked by `control`. */
function around(control: PairingControl, { home = newHome(), answers = [] as Typed[], interactive = true, platform = process.platform } = {}) {
  const server = new FakeServer();
  servers.push(server);
  server.set({ "signed-in-as-root": "" });
  const terminal = new FakeTerminal({ answers, interactive });
  const deps = (over: FakeTerminal = terminal): RelayDeps => ({
    terminal: over,
    control,
    ssh: (target) => new Ssh(target, over.interactive, server.ssh, platform),
    isPublic: (address) => address === "127.0.0.1",
    home,
    comesBack: "can-install",
    askForMs: 0,
  });
  const sshCalls = () => {
    const calls = server.get("ssh-calls").split("\n").filter(Boolean);
    server.set({ "ssh-calls": "" });
    return calls;
  };
  return { server, terminal, deps, home, sshCalls };
}

const nothing = { yes: false, all: false };

/** A monadd that is scripted: no phone is paired with it, and it keeps the relay that it is told. */
function scripted(relay?: RelayStanding, answers: { devices?: number; ways?: Answer<{ ways: WaysResponse }>; stands?: Omit<RelayStanding, "address"> } = {}) {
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

/** Somebody who is no relay. */
async function stranger(onSocket: (socket: Socket) => void): Promise<{ port: number; server: Server }> {
  const server = createServer(onSocket);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return { port, server };
}

describe.skipIf(process.platform === "win32")("against monadd", () => {
  let home: string;
  let daemon: TestDaemon;
  let control: PairingControl;

  beforeAll(async () => {
    home = newHome();
    daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
    const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
    control = daemonPairingControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info });
  });

  afterAll(async () => {
    if (daemon && daemon.proc.exitCode === null) {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
    }
  });

  test("install, once more, and uninstall, as somebody types them: the server and monadd are at the end as they were", async () => {
    const { server } = around(control);
    server.set({ host: "127.0.0.1" });
    const port = ownPort();
    const monad = async (...args: string[]) => {
      const env = { ...process.env, MONAD_HOME: home, MONAD_APP_TEST: "1", MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_SSH_BIN: server.ssh.join(" ") };
      const run = Bun.spawn([process.execPath, CLI_MAIN, "relay", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      return { code, out, err };
    };
    // Without a terminal and without --yes it shows all, and does nothing.
    const asked = await monad("install", TARGET, "--port", String(port));
    expect({ code: asked.code, err: asked.err, asks: asked.out.endsWith("monad relay install asks before it changes anything: run it in a terminal, or pass --yes.\n") }).toEqual({ code: 1, err: "", asks: true });
    expect({ files: server.files(), calls: server.calls(), saved: existsSync(join(home, "relay.json")) }).toEqual({ files: [], calls: [], saved: false });

    const installed = await monad("install", TARGET, "--port", String(port), "--yes");
    expect({ code: installed.code, err: installed.err }).toEqual({ code: 0, err: "" });
    expect(installed.out).toContain(`The relay runs, and this computer reaches it at 127.0.0.1:${port}.`);
    const name = relayName(readAppKeys(appKeysPath({ MONAD_HOME: home }))?.signKey ?? "");
    expect(readFileSync(server.unit, "utf8")).toContain(` --port ${port} --allow ${name}\n`);
    expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual({ server: TARGET, address: `127.0.0.1:${port}` });
    expect(await control.ways()).toMatchObject({ ok: true, ways: { relay: { address: `127.0.0.1:${port}`, state: "nobody_paired" } } });

    const status = await monad("status", TARGET);
    expect({ code: status.code, err: status.err, out: status.out }).toEqual({
      code: 0,
      err: "",
      out: `This computer's name at a relay: ${name}
monadd calls the relay at 127.0.0.1:${port} as soon as a phone is paired.
From this computer a relay of monad's answers at 127.0.0.1:${port}.
At ${TARGET} (Ubuntu 24.04.5 LTS) the service monad-relay is active, on port ${port}, for:
  ${name}  (this computer)
`,
    });

    const again = await monad("install", TARGET, "--yes");
    expect({ code: again.code, err: again.err, fetched: server.calls().filter((call) => call.startsWith("curl")).length }).toEqual({ code: 0, err: "", fetched: 1 });

    const gone = await monad("uninstall", "--yes");
    expect({ code: gone.code, err: gone.err }).toEqual({ code: 0, err: "" });
    expect({ files: server.files(), saved: existsSync(join(home, "relay.json")) }).toEqual({ files: [], saved: false });
    const end = await control.ways();
    expect({ ok: end.ok, relay: end.ok && end.ways.relay }).toEqual({ ok: true, relay: undefined });
    expect((await monad("status")).code).toBe(1);
  });
});

describe.skipIf(process.platform === "win32")("what the person reads before the yes", () => {
  test("says what goes where, what opens and to whom, who sees what, how to take it back, and what is not known; a no changes nothing", async () => {
    const { control, told } = scripted();
    const { server, terminal, deps, home, sshCalls } = around(control, { answers: ["n"] });
    server.ufw(true);
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1" })).toBe(1);
    expect(terminal.output).toBe(`monad signs in at ${TARGET} with your own ssh. What you type there goes to ssh, and monad does not see it.
The first time, ssh says that it does not know this server and asks whether to go on: answer yes, the whole word. A password does not show while you type it. If the server wants a new password first, choose one, and sign in with it once more.

This makes the server 127.0.0.1 the place where your phones and this computer meet when you are not at home.
There is Ubuntu 24.04.5 LTS, and no relay yet.

On the server monad will
  fetch Bun 1.3.14, the program that runs the relay, from npm's registry, and compare it with the one that monad knows (93 MB on the disk)
  put it and the relay into the folder /opt/monad-relay
  start the relay as the service monad-relay, which comes back after a restart, as a user that can change nothing there
  let everybody in at port 443 in the server's firewall (ufw), if it does not yet
Nothing else there is changed. It is one script of ${Math.round(serverScript().length / 1024)} KB: monad relay install --show prints it.
To take all of it back: monad relay uninstall ${TARGET}

Port 443 is the one of web pages, which most hotels and offices let through. No web page can use it on that server then. --port takes another one.

On this computer monadd will call the server and wait there for your phones. No port is opened here.

Everybody in the internet can knock at port 443 of the server. Only the computers that you name get a line there, and only phones that you paired get through to them.
Whoever runs the server, and whoever listens on the way to it, can see when you and this computer talk, how much, and both network addresses. Never what.

Not known yet:
  Whether your provider has a firewall in front of the server. monad cannot see one from there. If port 443 is closed, it says so at the end.
  Whether your phone reaches the server. That you try yourself at the end, in three steps.

Go on? [y/N] 
Nothing was changed.
`);
    expect({ files: server.files(), calls: server.calls(), told, home: readdirSync(home) }).toEqual({ files: [], calls: [], told: [], home: [] });
    // One sign-in for all, and it is ended, also after a no. Where ssh goes is asked before, which calls nobody.
    expect(sshCalls()).toEqual([`-G -T ${TARGET}`, `${TARGET} look 443 7334`, `-O exit ${TARGET}`]);
  });

  /** What it says about a server that is like this, before a no. */
  async function read(change: (server: FakeServer) => void, flags = {}, relay?: RelayStanding, key?: ReturnType<typeof newKey>) {
    const { control } = scripted(relay);
    const { server, terminal, deps } = around(control, { answers: ["n"] });
    change(server);
    if (key) {
      expect((await server.run(serverScript(), ["install", String(ownPort()), key.name])).code).toBe(0);
    }
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1", ...flags })).toBe(1);
    expect(terminal.questions).toEqual(["Go on? [y/N] "]);
    return { text: terminal.output, server };
  }
  const listens = (port: number) => `  0: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0\n`;

  test("the port is 443 where that is free, and otherwise the relay's usual one", async () => {
    const { text } = await read((server) => server.set({ tcp: listens(443) }));
    expect(text).toContain("\nPort 7334 is one that some hotels and offices do not let through. 443 gets through more of them, but another program on that server uses it. --port takes another one.\n");
    // Where somebody named the port, nothing is in the way of 443.
    expect((await read(() => {}, { port: 7334 })).text).toContain("\nPort 7334 is one that some hotels and offices do not let through. 443 gets through more of them. --port takes another one.\n");
    const both = around(scripted().control);
    both.server.set({ tcp: listens(443) + listens(7334) });
    expect(await installRelay(both.deps(), { ...nothing, server: TARGET, address: "127.0.0.1" })).toBe(1);
    expect(both.terminal.output).toEndWith("Another program on that server uses port 443 and 7334 already. Name a free one with --port.\nNothing was changed.\n");
  });

  test("a firewall that cannot be seen, or that monad does not change, is said", async () => {
    const unseen = await read((server) => server.set({ "signed-in-as-root": undefined, "sudo-asks": "" }));
    expect(unseen.text).toContain("  let everybody in at port 443 in the server's firewall, if that is ufw and is on. Another firewall stays as it is\n");
    expect(unseen.text).toContain("\nNot known yet:\n  Whether the server has another firewall of its own. monad can see that only as root.\n");
    const other = await read((server) => server.set({ iptables: "-P INPUT ACCEPT\n-A INPUT -j REJECT --reject-with icmp-host-prohibited\n" }));
    expect(other.text).toContain("\nNot known yet:\n  Whether the server's own firewall (iptables or nftables, not ufw) lets port 443 in. monad does not change that one,");
    expect(other.text).not.toContain("let everybody in");
  });

  test("a relay that is there, other computers at it, and another relay that monadd calls now", async () => {
    const key = newKey();
    const { text, server } = await read(() => {}, { port: 8443 }, { address: "old.example.net:7334", state: "connected" }, key);
    const old = / --port (\d+) /.exec(readFileSync(server.unit, "utf8"))?.[1];
    expect(text).toContain("There is Ubuntu 24.04.5 LTS, and a relay of monad's already, also for one other computer.");
    expect(text).toContain(`The relay starts anew for that, so the lines through it break for a few seconds.
It leaves port ${old}. Each other computer that uses it has to be told: monad device expose --relay 127.0.0.1:8443
`);
    expect(text).not.toContain("fetch Bun");
    expect(text).toContain("It calls the relay at old.example.net:7334 now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once,");
  });
});

describe.skipIf(process.platform === "win32")("what is refused, before anything is changed", () => {
  const refused = async (words: string, change: (server: FakeServer) => void, flags = {}, interactive = true): Promise<void> => {
    const { control, told } = scripted();
    const { server, terminal, deps, home } = around(control, { interactive });
    change(server);
    const before = server.files();
    const code = await installRelay(deps(), { ...nothing, yes: true, server: TARGET, address: "127.0.0.1", ...flags });
    expect({ words, code, said: terminal.output.includes(words) ? words : terminal.output }).toEqual({ words, code: 1, said: words });
    expect({ words, files: server.files(), calls: server.calls(), told, home: readdirSync(home) }).toEqual({ words, files: before, calls: [], told: [], home: [] });
  };
  const byHand = "monad's README says how to do it by hand, under \"A relay by hand\".";

  test("a server that monad does not know", async () => {
    await refused(`monad does this on Debian and Ubuntu only, and that server has Fedora Linux 42. ${byHand}`, (server) =>
      writeFileSync(join(server.root, "etc/os-release"), 'ID=fedora\nPRETTY_NAME="Fedora Linux 42"\n'));
    await refused(`Ubuntu 24.04.5 LTS is too old for this: it has systemd 237, and 239 is needed. Take a newer Debian or Ubuntu. ${byHand}`, (server) => server.set({ systemd: "237" }));
    await refused("Bun, which runs the relay, does not exist for the processor of that server (armv7l).", (server) => server.set({ architecture: "armhf", processor: "armv7l" }));
  });

  test("one where this user may not, or where sudo would have to ask and cannot", async () => {
    await refused("sudo asks for a password there, and here is no terminal to type it in. Run this in a terminal.", (server) => server.set({ "signed-in-as-root": undefined, "sudo-asks": "" }), {}, false);
  });

  test("a service of somebody else's", async () => {
    await refused("A service monad-relay is there already that monad relay install did not make", (server) => writeFileSync(server.unit, "[Service]\nExecStart=/bin/true\n"));
  });

  test("a folder of somebody else's, also where it is to be taken away", async () => {
    await refused("There is a folder /opt/monad-relay already that monad relay install did not make, and monad leaves it alone. To have the relay there, give that one another name first: mv /opt/monad-relay /opt/monad-relay-before\n", (server) => {
      mkdirSync(server.folder);
      writeFileSync(join(server.folder, "notes-of-mine"), "");
    });
    const { server, deps, terminal } = around(scripted().control);
    mkdirSync(server.folder);
    writeFileSync(join(server.folder, "notes-of-mine"), "");
    expect(await uninstallRelay(deps(), { ...nothing, server: TARGET, yes: true })).toBe(1);
    expect({ said: terminal.output, files: server.files() }).toEqual({
      said: "The folder /opt/monad-relay there was not made by monad relay install, so it stays as it is. Nothing was changed.\n",
      files: ["opt/monad-relay", "notes-of-mine"],
    });
  });

  test("what the person is to type there first works there: with sudo only for somebody who is not root, and apt-get with its lists", async () => {
    // A server without curl and wget says so by saying nothing of them.
    const says = (...lines: string[]): string => ["system=Linux", "id=debian", "systemd=252", "bun=bun-linux-x64", "free_mb=9000", ...lines, "end=yes", ""].join("\n");
    for (const [root, sudo] of [["yes", ""], ["sudo", "sudo "]] as const) {
      await refused(`There is neither curl nor wget on that server, to fetch Bun with. Run there first: ${sudo}apt-get update && ${sudo}apt-get install -y curl\n`, (server) =>
        server.set({ "says-only": says(`root=${root}`) }));
      await refused(`run there first: ${sudo}systemctl disable --now monad-relay && ${sudo}rm /etc/systemd/system/monad-relay.service\n`, (server) =>
        server.set({ "says-only": says(`root=${root}`, "relay=foreign") }));
    }
  });

  test("a place where a phone that is out finds nobody", async () => {
    const only = "works in one network only, such as the one at home or Tailscale's, and a phone that is out finds nobody there.";
    await refused(`192.168.0.1 ${only} If the server has a public address too, name it: monad relay install ${TARGET} --address <address>`, () => {}, { address: "192.168.0.1" });
    await refused('"myserver" is a name that your ssh knows and a phone does not. Name the server\'s public address:', (server) => server.set({ host: "myserver" }), { address: undefined });
    await refused("The name nobody.invalid cannot be looked up, so no phone would find the server by it.", () => {}, { address: "nobody.invalid" });
  });

  test("where ssh does not get there, or the server wants another user", async () => {
    await refused(`ssh did not get to ${TARGET}. Above is what it said. Nothing was changed.`, (server) => server.set({ "ssh-fails": "" }));
    await refused("That server wants you to sign in as ubuntu: ubuntu@relay.example.net in place of me@relay.example.net. Nothing was changed.", (server) =>
      server.set({ "says-only": 'Please login as the user "ubuntu" rather than the user "root".\n' }));
    await refused(`What answers at ${TARGET} is no Debian and no Ubuntu, as far as monad can tell. Nothing was changed. ${byHand}`, (server) => server.set({ "says-only": "'sh' is not recognized\n" }));
  });

  test("a server that still wants a new password: it is not called one that monad does not know", async () => {
    const still = (again: string) =>
      `ssh signed in at ${TARGET}, and the server did not do what it was asked. If it says above that the password has to be changed, that is still to do: ${again}. If it does not say that, it is no Debian and no Ubuntu, as far as monad can tell. Nothing was changed. ${byHand}\n`;
    await refused(still("run the same again, and type the new password the same way twice. One that is short or a plain word is not taken"), (server) => server.set({ "new-password": "mistyped" }));
    // Without a terminal nobody can type one.
    await refused(still("run the same again in a terminal, where you can type a new one"), (server) => server.set({ "new-password": "" }), {}, false);
  });

  test("a monadd that knows no relay", async () => {
    const { control } = scripted(undefined, { ways: { ok: false, status: 404, code: "not_found", error: "x" } });
    const { terminal, deps, sshCalls } = around(control);
    expect(await installRelay(deps(), { ...nothing, server: TARGET })).toBe(1);
    expect({ said: terminal.output, calls: sshCalls() }).toEqual({ said: "The running monadd knows no relay: it is older than this monad. Run monad daemon stop, then try again.\n", calls: [] });
  });
});

describe.skipIf(process.platform === "win32")("install, behind the yes", () => {
  test("a server that wants a new password first gets it at the terminal, and then a new sign-in", async () => {
    const { control, told } = scripted();
    const { server, deps, sshCalls } = around(control, { answers: ["y"] });
    server.set({ "new-password": "" });
    const port = ownPort();
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    const look = `${TARGET} look 443 7334 ${port}`;
    expect(sshCalls()).toEqual([`-G -T ${TARGET}`, look, `-t ${TARGET} true`, `-O exit ${TARGET}`, look, expect.stringMatching(new RegExp(`^-t ${TARGET} install ${port} m-[0-9a-f]{32}$`)), `-O exit ${TARGET}`]);
    expect(told).toEqual([`127.0.0.1:${port}`]);
  });

  test("the end says what was seen, and how to try the phone", async () => {
    const { control } = scripted();
    const { deps, terminal } = around(control, { answers: ["y"] });
    const port = ownPort();
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    expect(terminal.output.slice(terminal.output.indexOf("Asking the relay"))).toBe(`Asking the relay from this computer.

The relay runs, and this computer reaches it at 127.0.0.1:${port}.
The line to the relay at 127.0.0.1:${port} stands.
127.0.0.1 is a number and no name. Some mobile networks have trouble with that. With a name of your own that leads to it, run this again with --address <name>.
After a restart of this Mac nobody calls it until monadd runs again. monad daemon install has it start when you sign in.

Your phone is still to try. monad cannot see from here whether it gets to the server.
  1. At home, or with Tailscale on, open monad on the phone, open Settings, and leave it open until the line under this computer names the relay.
  2. Switch off Wi-Fi on the phone, and Tailscale too if it is there.
  3. Open monad again. In Settings the line under this computer now says that it comes through the relay.
If it does, it works over mobile data. A hotel or an office can still have a network that lets nothing of this through.

For another computer of yours, run the same there. Or run monad relay status there, which says its name, and here monad relay allow <name>.
`);
  });

  test("where monadd gets no line to the relay, it calls the one from before again, and nothing is said to work", async () => {
    const before = { address: "old.example.net:443", state: "connected" } as const;
    const port = ownPort();
    const at = `127.0.0.1:${port}`;
    for (const [stands, was, why, back] of [
      [
        { state: "refused" },
        before,
        `A relay of monad's answers at ${at}, but it does not let this computer in. So it is not the one that was just put on ${TARGET}: 127.0.0.1 leads to another server.`,
        "monadd calls the relay at old.example.net:443 again, as before.",
      ],
      [{ state: "unreachable", error: "it does not answer" }, undefined, `monadd gets no line to the relay at ${at}: it does not answer.`, "monadd calls no relay, as before."],
      [{ state: "trying" }, before, `monadd has no answer yet from the relay at ${at}.`, "monadd calls the relay at old.example.net:443 again, as before."],
      [{ state: "here" }, before, `monadd found a relay on this computer only, and none at ${at}.`, "monadd calls the relay at old.example.net:443 again, as before."],
      [{ state: "unreachable", error: "it does not answer" }, { address: at, state: "connected" }, `monadd gets no line to the relay at ${at}: it does not answer.`, "monadd goes on trying."],
    ] as const) {
      const { control, told } = scripted(was, { stands });
      const { deps, terminal, server } = around(control);
      // Another relay stands at the address, and the new one is behind a firewall, as where a name still leads to an older server.
      server.set({ closed: "" });
      const another = createRelay({ allow: [newKey().name] });
      await another.listen(port, ["127.0.0.1"]);
      const code = await installRelay(deps(), { ...nothing, yes: true, server: TARGET, address: "127.0.0.1", port });
      another.close();
      expect({ stands, code, told }).toEqual({ stands, code: 1, told: was?.address === at ? [at] : [at, was?.address ?? null] });
      expect(terminal.output.slice(terminal.output.indexOf("Asking the relay"))).toBe(`Asking the relay from this computer.

${why}
${back}
The relay on ${TARGET} stays there, and monad relay uninstall ${TARGET} takes it off. To try again, run: monad relay install ${TARGET} --address 127.0.0.1
`);
    }
  });

  test("where the address is not the one that ssh goes to, it says before and at the end that the two may be two servers", async () => {
    const { control } = scripted();
    const { server, deps, terminal } = around(control, { answers: ["y"] });
    server.set({ host: "10.0.0.5" });
    const port = ownPort();
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    const [before = "", end = ""] = terminal.output.split("Go on? [y/N] ");
    expect(before).toContain("\n  Whether 127.0.0.1 leads to this server. ssh goes to 10.0.0.5, and monad cannot compare the two.\n");
    expect(end).toContain(`
The relay runs on ${TARGET}, and a relay of monad's answers this computer at 127.0.0.1:${port}.
Whether that is the same one monad cannot tell, because ssh goes to 10.0.0.5. If 127.0.0.1 led to another server until now, see that it leads to this one.
`);
    expect(end).not.toContain("The relay runs, and this computer reaches it");
  });

  test("sudo's password is asked for at the terminal, and only for what changes something", async () => {
    const { control } = scripted();
    const { server, deps, terminal, sshCalls } = around(control, { answers: ["y"] });
    server.set({ "signed-in-as-root": undefined, "sudo-asks": "" });
    const port = ownPort();
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    expect(terminal.output).toContain("sudo asks for your password on the server now, the one of your user there.\n");
    expect(sshCalls().filter((call) => call.startsWith("-t"))).toHaveLength(1);
    expect(server.calls()[0]).toBe("the password was asked for");
  });

  test("a port that is closed in front of the server: monadd is not told, and the same again goes on from there", async () => {
    const { control, told } = scripted();
    const { server, deps, terminal } = around(control, { answers: ["y", "y"] });
    server.set({ closed: "", iptables: "-A INPUT -j DROP\n" });
    const port = ownPort();
    const flags = { ...nothing, server: TARGET, address: "127.0.0.1", port };
    expect(await installRelay(deps(), flags)).toBe(1);
    expect(told).toEqual([]);
    expect(terminal.output.slice(terminal.output.indexOf("The relay runs on the server"))).toBe(`The relay runs on the server, but this computer does not reach it at 127.0.0.1, port ${port}:
  127.0.0.1: it takes no connection (ECONNREFUSED)
Most likely a firewall is in the way.
  Your provider's: look on the server's page there for "Firewall", "Networking" or "Security", and let TCP port ${port} in, from everywhere (0.0.0.0/0, and ::/0 for IPv6).
  The server's own, if it turns this port away. What to run there depends on which one it is:
    firewalld: firewall-cmd --permanent --add-port=${port}/tcp && firewall-cmd --reload
    iptables: iptables -I INPUT -p tcp --dport ${port} -j ACCEPT, and then netfilter-persistent save if it has that, so that it stays
    nftables with rules of its own: let the port in there, above the line that turns away the rest
monadd was not told of this relay, so nothing has changed for your phones.
When the port is open, run the same again: monad relay install ${TARGET} --address 127.0.0.1
`);
    server.set({ closed: undefined });
    expect(await installRelay(deps(), { ...flags, port: undefined })).toBe(0);
    expect(told).toEqual([`127.0.0.1:${port}`]);
  });

  test("where the server could not do it, monadd is not told, and uninstall finds its way there", async () => {
    const { control, told } = scripted();
    const { server, deps, terminal } = around(control, { answers: ["y", "y"] });
    server.set({ "curl-fails": "" });
    expect(await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1" })).toBe(1);
    expect(terminal.output).toEndWith("That did not work. Above is what the server said. The same command can be run again, and monad relay uninstall makes sure that nothing is left there.\n");
    expect(await uninstallRelay(deps(), { ...nothing })).toBe(0);
    expect(terminal.output).toEndWith(`There is no relay at ${TARGET}.\n`);
    expect({ told, files: server.files() }).toEqual({ told: [], files: [] });
  });

  test("keys that are gone while phones are paired stop it, because new ones would be another computer to them", async () => {
    const { control } = scripted(undefined, { devices: 1 });
    const { server, deps, home } = around(control, { answers: ["y"] });
    const error = await installRelay(deps(), { ...nothing, server: TARGET, address: "127.0.0.1" }).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toBe(`${appKeysPath({ MONAD_HOME: home })}, which holds this computer's keys, is missing: put it back, or pair every phone again`);
    expect(server.calls()).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("a relay that is there", () => {
  async function installed(computers = 1) {
    const { control, told } = scripted();
    const all = around(control);
    const port = ownPort();
    const keys = ensureAppKeys(appKeysPath({ MONAD_HOME: all.home }));
    const others = Array.from({ length: computers - 1 }, () => newKey().name);
    for (const other of others) {
      expect((await all.server.run(serverScript(), ["install", String(port), other])).code).toBe(0);
    }
    expect(await installRelay(all.deps(new FakeTerminal({ answers: ["y"] })), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    all.server.calls();
    const say = async (command: typeof allowComputer, answers: Typed[], flags = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await command(all.deps(terminal), { ...nothing, ...flags }), text: terminal.output };
    };
    return { ...all, control, told, port, name: relayName(keys.signKey), others, say };
  }

  test("allow lets one more computer in, by the server that install used, and says what to run there", async () => {
    const { server, port, name, say } = await installed();
    const other = newKey().name;
    const next = `On that computer, run: monad device expose --relay 127.0.0.1:${port}\n`;
    const no = await say(allowComputer, [""], { name: other });
    expect({ code: no.code, end: no.text.endsWith("Nothing was changed.\n"), calls: server.calls() }).toEqual({ code: 1, end: true, calls: [] });
    const yes = await say(allowComputer, ["y"], { name: other });
    expect({ code: yes.code, end: yes.text.endsWith(next) }).toEqual({ code: 0, end: true });
    expect(readFileSync(server.unit, "utf8")).toContain(` --allow ${name} --allow ${other}\n`);
    expect(await say(allowComputer, [], { name: other })).toEqual({ code: 0, text: `That computer may use the relay at ${TARGET} already.\n${next}` });
  });

  test("uninstall takes away this computer alone where others use it, and with --all the whole", async () => {
    const { server, name, others, say, told } = await installed(2);
    const one = await say(uninstallRelay, ["y"]);
    expect(one).toEqual({
      code: 0,
      text: `This takes this computer off the relay at ${TARGET}. It goes on for one other computer. --all takes it away for all of them.
monadd then calls no relay, and your phones reach this computer only at home or through Tailscale, where that is set up.
Go on? [y/N] 
monadd calls no relay any more.
Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.
`,
    });
    expect(told.at(-1)).toBe(null);
    expect(readFileSync(server.unit, "utf8")).not.toContain(name);
    // What install noted is gone with it, and somebody else's relay is taken away only where that is said.
    const error = await say(uninstallRelay, []).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toBe("monad relay uninstall needs the server, such as root@203.0.113.5: this computer has installed none");
    const not = await say(uninstallRelay, [], { server: TARGET });
    expect(not).toEqual({ code: 1, text: `The relay at ${TARGET} is not for this computer but for one other computer. --all takes it away for them too. Nothing was changed.\n` });
    expect(others).toHaveLength(1);
    const all = await say(uninstallRelay, ["y"], { server: TARGET, all: true });
    expect({ code: all.code, lose: all.text.includes("It is there for one other computer too, which lose it."), files: server.files() }).toEqual({ code: 0, lose: true, files: [] });
  });

  test("which ways are left it reads in the home that it was given, and not in the one of whoever runs it", async () => {
    const { say } = await installed();
    const [before, other] = [process.env.MONAD_HOME, newHome()];
    writeAppConfig({ machineId: crypto.randomUUID(), home: true }, appConfigPath({ MONAD_HOME: other }));
    process.env.MONAD_HOME = other;
    try {
      expect((await say(uninstallRelay, ["y"])).text).toEndWith("Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n");
    } finally {
      before === undefined ? delete process.env.MONAD_HOME : (process.env.MONAD_HOME = before);
    }
  });

  test("an update keeps the address that somebody named, where ssh goes another way", async () => {
    const { control, told } = scripted();
    const { server, deps, home } = around(control);
    // As through a VPN. No phone would find it there, and without the name this is refused.
    server.set({ host: "10.0.0.5" });
    const port = ownPort();
    const flags = { ...nothing, yes: true, server: TARGET };
    expect(await installRelay(deps(), { ...flags, address: "127.0.0.1", port })).toBe(0);
    const note = { server: TARGET, address: `127.0.0.1:${port}`, named: true };
    expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual(note);
    // As status says to do it, and by another name that ssh has for the same server.
    for (const server of [TARGET, "srv"]) {
      expect(await installRelay(deps(), { ...flags, server })).toBe(0);
      expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual({ ...note, server });
    }
    expect(told).toEqual([note.address, note.address, note.address]);
  });

  test("uninstall knows the server also by another name that ssh has for it", async () => {
    const { told, say, home, server, port } = await installed();
    const { code, text } = await say(uninstallRelay, ["y"], { server: "srv" });
    expect({ code, told, files: server.files(), note: existsSync(join(home, "relay.json")) }).toEqual({ code: 0, told: [`127.0.0.1:${port}`, null], files: [], note: false });
    expect(text).toContain("monadd calls no relay any more.\n");
  });

  test("where it cannot tell whether monadd calls the relay that it took off, it says so", async () => {
    const { control, told, say, home } = await installed();
    rmSync(join(home, "relay.json"));
    await control.setRelay("relay.example.net:443");
    const { code, text } = await say(uninstallRelay, ["y"], { server: TARGET });
    expect({ code, told: told.at(-1) }).toEqual({ code: 0, told: "relay.example.net:443" });
    expect(text).toEndWith("monadd still calls the relay at relay.example.net:443. If that is the one that was taken off here, monad device unexpose --relay ends that.\n");
  });

  test("uninstall for a server that has no relay leaves the one alone that monadd calls on another", async () => {
    const { home, control, told, server: first, port } = await installed();
    const second = around(control, { home });
    second.server.set({ elsewhere: TARGET });
    const terminal = new FakeTerminal({ answers: [] });
    expect(await uninstallRelay(second.deps(terminal), { ...nothing, server: "me@other.example.net" })).toBe(0);
    expect(terminal.output).toBe("There is no relay at me@other.example.net.\n");
    expect({ told, there: first.files().length > 0, note: JSON.parse(readFileSync(join(home, "relay.json"), "utf8")) }).toEqual({
      told: [`127.0.0.1:${port}`],
      there: true,
      note: { server: TARGET, address: `127.0.0.1:${port}`, named: true },
    });
  });

  test("uninstall leaves monadd alone where that calls another relay by now", async () => {
    const { server, control, told, say } = await installed();
    await control.setRelay("other.example.net:443");
    const { code, text } = await say(uninstallRelay, ["y"]);
    expect({ code, told: told.at(-1), files: server.files(), says: text.includes("monadd") }).toEqual({ code: 0, told: "other.example.net:443", files: [], says: false });
  });

  test("a server that is gone: uninstall says what is left to do, and changes nothing", async () => {
    const { server, told, say, home } = await installed();
    server.set({ "ssh-fails": "" });
    const { code, text } = await say(uninstallRelay, []);
    expect({ code, end: text.endsWith("If that server is gone for good, monad device unexpose --relay is all that is left to do.\n"), told: told.length }).toEqual({ code: 1, end: true, told: 1 });
    expect(existsSync(join(home, "relay.json"))).toBe(true);
  });

  test("status says what this computer sees, and with the server what that says, and is 0 only where it is fine", async () => {
    const { server, name, port, say } = await installed();
    const fine = await say(relayStatus, []);
    expect(fine).toEqual({
      code: 0,
      text: `This computer's name at a relay: ${name}
The line to the relay at 127.0.0.1:${port} stands.
From this computer a relay of monad's answers at 127.0.0.1:${port}.
What the server itself says: monad relay status ${TARGET}
`,
    });
    writeFileSync(join(server.folder, "relay.js"), "an older one");
    const old = await say(relayStatus, [], { server: TARGET });
    expect(old.text).toEndWith(`  ${name}  (this computer)\nIt is not the relay that this monad would put there. To renew it: monad relay install ${TARGET}\n`);
    await server.run(serverScript(), ["uninstall", "all"]);
    const gone = await say(relayStatus, [], { server: TARGET });
    expect(gone.code).toBe(1);
    expect(gone.text).toContain(`From this computer no relay answers at 127.0.0.1:${port}: it takes no connection (ECONNREFUSED).\n`);
    expect(gone.text).toEndWith(`At ${TARGET} (Ubuntu 24.04.5 LTS) there is no relay that monad relay install made.\n`);
  });

  test("status says the name of a computer that never had one, so that another one can let it in", async () => {
    const { server, others, say } = await installed(2);
    expect(others).toHaveLength(1);
    const second = around(scripted().control);
    const terminal = new FakeTerminal();
    expect(await relayStatus(second.deps(terminal), nothing)).toBe(1);
    const name = /^This computer's name at a relay: (m-[0-9a-f]{32})\n/.exec(terminal.output)?.[1] as string;
    // It is the one that it keeps.
    expect(name).toBe(relayName(readAppKeys(appKeysPath({ MONAD_HOME: second.home }))?.signKey ?? ""));
    expect((await say(allowComputer, ["y"], { name })).code).toBe(0);
    expect(readFileSync(server.unit, "utf8")).toContain(` --allow ${name}\n`);
    // With phones and without keys it would be another computer to them.
    const error = await relayStatus(around(scripted(undefined, { devices: 1 }).control).deps(), nothing).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toEndWith("which holds this computer's keys, is missing: put it back, or pair every phone again");
  });

  test("a note that somebody changed is not followed", async () => {
    const { home, say } = await installed();
    for (const text of ["{", "null", '{"server":"-oProxyCommand=x","address":"127.0.0.1:1"}', `{"server":"${TARGET}","address":"x"}`]) {
      writeFileSync(join(home, "relay.json"), text);
      const error = await say(uninstallRelay, []).then(() => undefined, (reason: Error) => reason);
      expect({ text, said: error?.message }).toEqual({ text, said: `${join(home, "relay.json")} is not what monad relay install wrote. Remove that file, and name the server in the command` });
    }
  });
});

describe("the words of the commands", () => {
  const { name } = newKey();

  test("what they take", () => {
    expect(parseRelayServerFlags("install", [TARGET, "--port", "443", "--address", "Relay.Example.net", "--yes"])).toEqual({ server: TARGET, port: 443, address: "relay.example.net", yes: true, all: false });
    expect(parseRelayServerFlags("install", [TARGET, "--address", "[2001:db8::5]"]).address).toBe("2001:db8::5");
    expect(parseRelayServerFlags("allow", [name, TARGET])).toEqual({ name, server: TARGET, yes: false, all: false });
    expect(parseRelayServerFlags("uninstall", ["--all", "-y"])).toEqual({ yes: true, all: true });
    for (const [command, args, error] of [
      ["install", ["-oProxyCommand=x"], "unknown flag -oProxyCommand=x for monad relay install"],
      ["install", ["me@server", "other"], "monad relay install takes one server, such as root@203.0.113.5, the way that ssh takes it"],
      ["install", ["me@server; id"], "monad relay install takes one server"],
      ["install", ["me@server", "--port", "0"], "--port needs a port from 1 to 65535"],
      ["install", ["me@server", "--port"], "--port needs a port from 1 to 65535"],
      ["install", ["me@server", "--address", "a.example.net:443"], "--address needs the server's public name or IP address, without a port"],
      ["install", ["me@server", "--all"], "unknown flag --all for monad relay install"],
      ["status", ["--port", "1"], "unknown flag --port for monad relay status"],
      ["allow", ["me@server"], "monad relay allow needs the name of a computer"],
    ] as const) {
      expect(() => parseRelayServerFlags(command, args)).toThrow(error);
    }
  });

  test("monad relay install --show prints the script, and --help the words, without monadd and without a home", async () => {
    const home = newHome();
    const { MONAD_HOME: _, ...env } = process.env;
    for (const [args, out] of [
      [["install", "--show"], serverScript()],
      [["--help"], "Usage: monad relay <command>\n"],
      [["uninstall", "--help"], "Usage: monad relay <command>\n"],
      [["--allow", name, "--help"], "Usage: monad relay <command>\n"],
    ] as const) {
      const run = Bun.spawn([process.execPath, CLI_MAIN, "relay", ...args], { cwd: home, env: { ...env, HOME: home, USERPROFILE: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [said, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect({ args, code, err, same: args[1] === "--show" ? said === out : said.startsWith(out) }).toEqual({ args, code: 0, err: "", same: true });
    }
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("ssh", () => {
  test("is asked only for what can be a server and no option of its own", () => {
    for (const good of ["server", "root@203.0.113.5", "me@relay.example.net", "me@2001:db8::5", "::1", "my_host.local"]) {
      expect({ good, is: isSshTarget(good) }).toEqual({ good, is: true });
    }
    for (const bad of ["", "-v", "me@-v", "-oX=y", "me@", "@server", "a b", "me@server\n", "me@server;id", "$(id)", "me@a@b", "ssh://me@server", "me@server:22", "x".repeat(301)]) {
      expect({ bad, is: isSshTarget(bad) }).toEqual({ bad, is: false });
    }
    expect(sshBin({})).toEqual(["ssh"]);
    expect(sshBin({ MONAD_SSH_BIN: "bun /a/fake-ssh.ts --state /b" })).toEqual(["bun", "/a/fake-ssh.ts", "--state", "/b"]);
    expect(sshBin({ MONAD_SSH_BIN: process.execPath })).toEqual([process.execPath]);
  });

  test("where it cannot be started, that is said", async () => {
    const ssh = new Ssh(TARGET, false, [join(tmpdir(), "no-ssh-here")]);
    const folder = (ssh as unknown as { folder?: string }).folder;
    const deps: RelayDeps = { terminal: new FakeTerminal(), control: scripted().control, ssh: () => ssh, isPublic, home: newHome(), comesBack: "by-hand" };
    const error = await installRelay(deps, { ...nothing, server: TARGET }).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toStartWith("there is no ssh on this computer.");
    // And nothing of it stays.
    expect({ windows: folder === undefined, stays: existsSync(folder ?? "") }).toEqual({ windows: process.platform === "win32", stays: false });
  });

  test.skipIf(process.platform === "win32")("shares one sign-in in a folder of its own, except on Windows, and asks nothing without a terminal", async () => {
    // It says what it was called with.
    const tells = ["/bin/sh", "-c", 'printf "%s\\n" "$@"', "ssh"];
    for (const [interactive, platform, shared] of [[true, "linux", true], [false, "darwin", true], [false, "win32", false]] as const) {
      const ssh = new Ssh(TARGET, interactive, tells, platform);
      const words = (await ssh.ask("the command")).out.trim().split("\n");
      expect(words.slice(-2)).toEqual([TARGET, "the command"]);
      expect({ platform, asks: !words.includes("BatchMode=yes") }).toEqual({ platform, asks: interactive });
      const socket = words.find((word) => word.startsWith("ControlPath="))?.slice("ControlPath=".length);
      expect({ platform, shared: socket !== undefined, once: ssh.signsInOnce }).toEqual({ platform, shared, once: shared });
      // Nobody is asked to trust a server that ssh does not know, or that changed.
      expect(words.join(" ")).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/);
      if (socket !== undefined) {
        const folder = join(socket, "..");
        expect(statSync(folder).mode & 0o777).toBe(0o700);
        await ssh.close();
        expect(existsSync(folder)).toBe(false);
      }
    }
  });
});

describe("asking a relay", () => {
  test("which addresses can be the same place from everywhere", () => {
    for (const address of ["203.0.113.5", "9.9.9.9", "172.32.0.1", "100.63.0.1", "100.128.0.1", "2001:db8::5", "2a01:4f8::1"]) {
      expect({ address, is: isPublic(address) }).toEqual({ address, is: true });
    }
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "100.64.0.1", "100.127.255.255", "169.254.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fd7a:115c:a1e0::1", "fe80::1", "ff02::1", "::ffff:10.0.0.1", "relay.example.net", ""]) {
      expect({ address, is: isPublic(address) }).toEqual({ address, is: false });
    }
    expect([placeText("203.0.113.5", 443), placeText("2001:db8::5", 443)]).toEqual(["203.0.113.5:443", "[2001:db8::5]:443"]);
  });

  test("only what a relay of monad's says counts as one", async () => {
    const quick = { forMs: 0, eachMs: 200 };
    for (const [talk, why] of [
      [(socket: Socket) => void socket.end("AAAAAAAAAAAAAAAAAAAAAA\n"), undefined],
      [(socket: Socket) => void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"), "something else than monad's relay answers"],
      [(socket: Socket) => void socket.write("x".repeat(200)), "something else than monad's relay answers"],
      [(socket: Socket) => void socket.end(), "something else than monad's relay answers"],
      [() => {}, "nobody answers"],
    ] as const) {
      const sockets: Socket[] = [];
      const { port, server } = await stranger((socket) => {
        sockets.push(socket.on("error", () => {}));
        talk(socket);
      });
      const answer = await askRelay(["127.0.0.1"], port, quick);
      expect({ why, answer }).toEqual({ why, answer: [why === undefined ? { address: "127.0.0.1" } : { address: "127.0.0.1", why }] });
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
      // Nobody listens there now. Windows takes two seconds to say that.
      expect(await askRelay(["127.0.0.1"], port, { forMs: 0 })).toEqual([{ address: "127.0.0.1", why: "it takes no connection (ECONNREFUSED)" }]);
    }
  });

  test("it is asked again while it may still be starting", async () => {
    const port = ownPort();
    const asked = askRelay(["127.0.0.1"], port, { forMs: 20_000, eachMs: 200 });
    await Bun.sleep(300);
    const late = createServer((socket) => void socket.on("error", () => {}).end("AAAAAAAAAAAAAAAAAAAAAA\n"));
    await new Promise<void>((resolve) => late.listen(port, "127.0.0.1", resolve));
    expect(await asked).toEqual([{ address: "127.0.0.1" }]);
    await new Promise((resolve) => late.close(resolve));
  });
});
