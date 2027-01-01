import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askRelay } from "../src/relay-ask.ts";
import { type Look, parseLook, RELAY_SHA256, remoteCommand, serverScript } from "../src/relay-server.ts";
import { ownPort } from "../../daemon/test/helpers.ts";
import { FakeServer } from "./fixtures/fake-server.ts";
import { caller, computerAt, newKey } from "./fixtures/relay-ends.ts";

/**
 * The script that makes a server a relay (decision record 0023, "A server by one command"), by itself: the whole text that monad sends, with
 * another folder in the place of the server's disk and made-up programs where it would change this computer. The relay in it is the real
 * one. With the real programs, as root, it runs in CI (relay-on-runner.ts). What the person reads and answers before it: relay-install.test.ts.
 */

setDefaultTimeout(60_000);

const SCRIPT = serverScript();
const SHELLS = ["/bin/sh", "/bin/dash"].filter((shell) => existsSync(shell));
const INSTALLED = ["opt/monad-relay", "bun", "bun.sha256", "made-by-monad", "relay.js", "monad-relay.service", "multi-user.target.wants/monad-relay.service"];

const servers: FakeServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.remove();
  }
});

function newServer(): FakeServer {
  const server = new FakeServer();
  servers.push(server);
  return server;
}

const look = async (server: FakeServer, ports: number[] = [], root = true) => parseLook((await server.run(SCRIPT, ["look", ...ports.map(String)], { root })).out);

/** Whether the relay there gives this computer its line. */
async function answers(port: number, key = newKey()): Promise<boolean> {
  try {
    const { line } = await computerAt(port, key);
    line.socket.destroy();
    return true;
  } catch {
    return false;
  }
}

/** Whether a relay is there at all. */
const runs = async (port: number): Promise<boolean> => (await askRelay(["127.0.0.1"], port, { forMs: 0 }))[0]?.why === undefined;

/** With a relay on it for one computer. */
async function withRelay(port = ownPort()) {
  const server = newServer();
  const key = newKey();
  const { code, err } = await server.run(SCRIPT, ["install", String(port), key.name]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  server.calls();
  return { server, key, port };
}

test("what goes to the server is for its shell a few words without a sign that means anything, and nobody else's words are in it", () => {
  const { name } = newKey();
  const command = remoteCommand("sudo ", ["install", "443", name]);
  expect(command).toMatch(/^sudo sh -c '[^'\n!\\]*' monad-relay [A-Za-z0-9+/=]+ install 443 m-[0-9a-f]{32}$/);
  // Windows takes no longer one.
  expect(command.length).toBeLessThan(20_000);
  for (const wrong of ["443; touch x", "$(id)", "'", "", "0443", "-1", `${name} x`, `${name}\n`, name.toUpperCase(), "--allow"]) {
    expect(() => remoteCommand("", ["install", wrong, name])).toThrow("this is not for the server's script");
  }
});

test("the relay in the script is the small one, readable, and everything that the script runs is in it", () => {
  expect(SCRIPT).toContain("function createRelay(options) {");
  expect(SCRIPT).not.toContain("@@");
  expect(SCRIPT).not.toContain("zod");
  expect(SCRIPT).not.toContain("\r");
  // Nobody reads a hundred pages before a yes.
  expect(SCRIPT.length).toBeLessThan(40_000);
});

describe.skipIf(process.platform === "win32")("the script on a server", () => {
  test("a look changes nothing, and says what is there, with root and without", async () => {
    const server = newServer();
    server.ufw(true);
    server.set({ tcp: "  0: 00000000:01BB 00000000:0000 0A 0\n  1: 0100007F:1F90 0100007F:C350 01 0\n" });
    const found = {
      system: "Linux",
      processor: "x86_64",
      id: "ubuntu",
      name: "Ubuntu 24.04.5 LTS",
      systemd: 255,
      root: "yes",
      bun: "bun-linux-x64",
      fetches: "curl",
      freeMb: expect.any(Number),
      // The other one is a connection, and nobody listens there.
      taken: [443],
      use: 8080,
      firewall: "ufw",
      relay: "none",
      port: undefined,
      computers: [],
      state: undefined,
      text: undefined,
      hasBun: false,
    } satisfies Look;
    expect(await look(server, [443, 8080, 7334])).toEqual(found);
    // A person who is not root can read whether ufw is on all the same.
    expect(await look(server, [], false)).toEqual({ ...found, root: "sudo", taken: [], use: undefined });
    server.set({ "sudo-asks": "" });
    expect(await look(server, [], false)).toEqual({ ...found, root: "password", taken: [], use: undefined });
    // But not whether another firewall is, and then it says so.
    server.ufw(false);
    expect((await look(server, [], false))?.firewall).toBe("unknown");
    expect((await look(server))?.firewall).toBe("none");
    expect({ files: server.files(), calls: server.calls() }).toEqual({ files: [], calls: [] });
  });

  test("a look says of a firewall that is not ufw that there is one, however it turns people away, and nothing of one that lets everybody in", async () => {
    const server = newServer();
    const chain = (name: string, ...rules: string[]): string => `table inet of_somebody {\n\tchain ${name} {\n${rules.map((rule) => `\t\t${rule}\n`).join("")}\t}\n}\n`;
    const [input, open] = ["type filter hook input priority filter; policy accept;", "-P INPUT ACCEPT\n"];
    for (const [what, files, firewall] of [
      ["iptables of Oracle's Ubuntu", { iptables: `${open}-A INPUT -i lo -j ACCEPT\n-A INPUT -j REJECT --reject-with icmp-host-prohibited\n` }, "other"],
      ["iptables that lets nobody in by itself", { iptables: "-P INPUT DROP\n-A INPUT -p tcp -m tcp --dport 22 -j ACCEPT\n" }, "other"],
      ["iptables with a chain of its own", { iptables: `${open}-A INPUT -j MYRULES\n` }, "other"],
      ["nftables that lets nobody in by itself", { nftables: chain("input", "type filter hook input priority filter; policy drop;", "tcp dport 22 accept") }, "other"],
      ["nftables that drops the rest", { nftables: chain("input", input, "tcp dport { 22, 80 } accept", "drop") }, "other"],
      ["firewalld", { nftables: chain("filter_INPUT", input, 'ct state { established, related } accept', "jump filter_INPUT_ZONES", "reject with icmpx admin-prohibited") }, "other"],
      ["iptables that lets everybody in", { iptables: `${open}-A INPUT -p tcp -m tcp --dport 22 -j ACCEPT\n` }, "none"],
      // What Docker has for its containers is no door of the server's own.
      ["nftables that turns away who goes on to somewhere else", { nftables: chain("input", input) + chain("forward", "type filter hook forward priority filter; policy drop;", "jump DOCKER") }, "none"],
    ] as const) {
      server.set({ iptables: open, nftables: "" });
      server.set(files);
      expect({ what, firewall: (await look(server))?.firewall }).toEqual({ what, firewall });
    }
  });

  test("a look finds the Bun for each processor, and none for another", async () => {
    const server = newServer();
    for (const [architecture, cpuinfo, bun] of [
      ["amd64", "flags : avx avx2\n", "bun-linux-x64"],
      ["amd64", "flags : avx\n", "bun-linux-x64-baseline"],
      ["arm64", "Features : fp asimd\n", "bun-linux-aarch64"],
      ["armhf", "", undefined],
    ] as const) {
      server.set({ architecture, cpuinfo });
      expect({ architecture, bun: (await look(server))?.bun }).toEqual({ architecture, bun });
    }
    expect((await look(server))?.hasBun).toBe(false);
  });

  test.each(SHELLS)("%s: install puts the relay there and uninstall leaves nothing of it", async (shell) => {
    const server = newServer();
    const key = newKey();
    const port = ownPort();
    const made = await server.run(SCRIPT, ["install", String(port), key.name], { shell });
    expect({ code: made.code, err: made.err, last: made.out.trim().split("\n").at(-1) }).toEqual({ code: 0, err: "", last: `The relay runs on port ${port}.` });
    expect(server.files()).toEqual(INSTALLED);
    expect(readFileSync(server.unit, "utf8")).toBe(`# Made by monad relay install, and made anew with each run of it.
[Unit]
Description=monad relay, where phones meet the computers that they are paired with
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=${server.folder}/bun --no-install --no-env-file ${server.folder}/relay.js --port ${port} --allow ${key.name}
WorkingDirectory=/
Restart=always
RestartSec=5
# A user of its own that exists only while it runs, and that can write nowhere but to a folder for temporary files.
DynamicUser=yes
ProtectHome=yes
CapabilityBoundingSet=
AmbientCapabilities=
# It asks the system for its addresses before it listens, and Linux answers that over AF_NETLINK.
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=256M

[Install]
WantedBy=multi-user.target
`);
    expect(server.calls()).toEqual([
      expect.stringMatching(/^curl .*--proto =https .* https:\/\/registry\.npmjs\.org\/@oven\/bun-linux-x64\/-\/bun-linux-x64-1\.3\.14\.tgz$/),
      "systemctl daemon-reload",
      "systemctl enable monad-relay.service",
      "systemctl restart monad-relay.service",
    ]);
    expect(await answers(port, key)).toBe(true);
    expect(await answers(port)).toBe(false);
    expect(await look(server, [port])).toMatchObject({ relay: "ours", port, computers: [key.name], state: "active", text: RELAY_SHA256, hasBun: true, taken: [port] });
    const gone = await server.run(SCRIPT, ["uninstall", key.name], { shell });
    expect({ code: gone.code, err: gone.err }).toEqual({ code: 0, err: "" });
    expect({ files: server.files(), relay: (await look(server, [port]))?.relay, taken: (await look(server, [port]))?.taken }).toEqual({ files: [], relay: "none", taken: [] });
    expect(server.calls()).toEqual(["systemctl stop monad-relay.service", "systemctl disable monad-relay.service", "systemctl daemon-reload", "systemctl reset-failed monad-relay.service"]);
    const again = await server.run(SCRIPT, ["uninstall", "all"], { shell });
    expect({ ...again, calls: server.calls() }).toEqual({ code: 0, err: "", out: "There is nothing of monad's relay here.\n", calls: [] });
  });

  test("below 1024 the relay gets the one right that it needs for its port", async () => {
    const server = newServer();
    // Nothing of it can listen there in a test, so this is only what the service is told.
    server.set({ "restart-fails": "" });
    const unit = SCRIPT.slice(SCRIPT.indexOf("# The service, for the port"), SCRIPT.indexOf("# Starts the service for the port"));
    const { out } = await server.run(`folder=/opt/monad-relay\nmark=x\n${unit}\nunit_text "$@"`, ["443", newKey().name]);
    expect(out).toContain("\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\nAmbientCapabilities=CAP_NET_BIND_SERVICE\n");
    expect(out).toContain(" --port 443 --allow m-");
  });

  test("a second run is the update: what changed is put there, Bun is not fetched again, and another computer's name is added", async () => {
    const { server, key, port } = await withRelay();
    const other = newKey();
    writeFileSync(join(server.folder, "relay.js"), "an older one");
    expect((await look(server))?.text).not.toBe(RELAY_SHA256);
    expect((await server.run(SCRIPT, ["install", String(port), other.name])).code).toBe(0);
    expect(server.calls()).toEqual(["systemctl daemon-reload", "systemctl enable monad-relay.service", "systemctl restart monad-relay.service"]);
    expect(await look(server)).toMatchObject({ computers: [key.name, other.name], text: RELAY_SHA256, state: "active" });
    expect([await answers(port, key), await answers(port, other)]).toEqual([true, true]);
    // The same once more changes nothing of it, also with an older Bun.
    writeFileSync(join(server.folder, "bun.sha256"), `${"0".repeat(64)}\n`);
    expect((await look(server))?.hasBun).toBe(false);
    expect((await server.run(SCRIPT, ["install", String(port), other.name])).code).toBe(0);
    expect(server.calls()[0]).toStartWith("curl ");
    expect(await look(server)).toMatchObject({ computers: [key.name, other.name], hasBun: true });
    expect(server.files()).toEqual(INSTALLED);
  });

  test("allow adds a name and nothing else, and uninstall takes one away while others stay", async () => {
    const { server, key, port } = await withRelay();
    const other = newKey();
    expect((await server.run(SCRIPT, ["allow", key.name])).out).toBe("That computer may use this relay already.\n");
    expect(server.calls()).toEqual([]);
    expect((await server.run(SCRIPT, ["allow", other.name])).out).toBe("The relay lets that computer in now.\n");
    expect([await answers(port, key), await answers(port, other)]).toEqual([true, true]);
    const { out } = await server.run(SCRIPT, ["uninstall", key.name]);
    expect(out).toBe("That computer has no line here any more. The relay goes on for the others.\n");
    expect([await answers(port, key), await answers(port, other)]).toEqual([false, true]);
    expect(server.files()).toEqual(INSTALLED);
    // One that is not in it takes nobody else's away.
    expect((await server.run(SCRIPT, ["uninstall", newKey().name])).code).toBe(0);
    expect((await look(server))?.computers).toEqual([other.name]);
    await server.run(SCRIPT, ["allow", key.name]);
    expect((await server.run(SCRIPT, ["uninstall", "all"])).code).toBe(0);
    expect(server.files()).toEqual([]);
  });

  /** The rule that the script makes, as ufw prints it behind its own name. */
  const ours = (port: number | string) => `allow ${port}/tcp comment 'monad relay'\n`;

  test("ufw lets the port through where it is on, and gets back only what came from here", async () => {
    const server = newServer();
    const key = newKey();
    const [first, second] = [ownPort(), ownPort()];
    const before = `allow 22/tcp\nallow ${second}/tcp\n`;
    server.ufw(true);
    server.set({ "ufw-rules": before });
    expect((await server.run(SCRIPT, ["install", String(first), key.name])).code).toBe(0);
    expect(server.get("ufw-rules")).toBe(before + ours(first));
    // Once more: no second rule, and it is still this one's to take back.
    await server.run(SCRIPT, ["install", String(first), key.name]);
    expect(server.get("ufw-rules")).toBe(before + ours(first));
    // Another port, whose rule was there before: the first one is closed.
    expect((await server.run(SCRIPT, ["install", String(second), key.name])).code).toBe(0);
    expect(server.get("ufw-rules")).toBe(before);
    expect(await answers(second, key)).toBe(true);
    await server.run(SCRIPT, ["install", String(first), key.name]);
    expect((await server.run(SCRIPT, ["uninstall", key.name])).code).toBe(0);
    expect({ rules: server.get("ufw-rules"), files: server.files() }).toEqual({ rules: before, files: [] });
  });

  test("a rule in ufw that somebody else made for the port stays his: one that lets everybody in is enough, and behind any other nothing is changed", async () => {
    for (const rule of ["allow PORT/tcp comment 'my web server'", "allow PORT", "allow log PORT/tcp"]) {
      const server = newServer();
      const [key, port] = [newKey(), ownPort()];
      const rules = `allow 22/tcp\n${rule.replace("PORT", String(port))}\n`;
      server.ufw(true);
      server.set({ "ufw-rules": rules });
      const { code } = await server.run(SCRIPT, ["install", String(port), key.name]);
      expect({ rule, code, rules: server.get("ufw-rules") }).toEqual({ rule, code: 0, rules });
      expect((await server.run(SCRIPT, ["uninstall", "all"])).code).toBe(0);
      expect({ rule, rules: server.get("ufw-rules"), files: server.files() }).toEqual({ rule, rules, files: [] });
    }
    for (const action of ["deny", "limit", "reject"]) {
      const server = newServer();
      const port = ownPort();
      const rules = `allow 22/tcp\n${action} ${port}/tcp comment 'not here'\n`;
      server.ufw(true);
      server.set({ "ufw-rules": rules });
      const { code, err } = await server.run(SCRIPT, ["install", String(port), newKey().name]);
      expect({ code, err, rules: server.get("ufw-rules"), files: server.files(), calls: server.calls() }).toEqual({
        code: 1,
        err: `monad: the firewall of this server (ufw) has a rule for port ${port} that turns people away: ufw ${action} ${port}/tcp. It stays as it is. Take it away first, or choose another port with --port.\n`,
        rules,
        files: [],
        calls: [],
      });
    }
    // One that somebody put in the place of this one's since is his, too.
    const { server, port } = await withRelay();
    server.ufw(true);
    server.set({ "ufw-rules": `allow ${port}/tcp comment 'mine now'\n` });
    expect((await server.run(SCRIPT, ["uninstall", "all"])).code).toBe(0);
    expect(server.get("ufw-rules")).toBe(`allow ${port}/tcp comment 'mine now'\n`);
  });

  test("what it is not for it refuses, and changes nothing", async () => {
    const { name } = newKey();
    const port = String(ownPort());
    const refused = async (words: string, change: (server: FakeServer) => void, args = ["install", port, name], root = true): Promise<void> => {
      const server = newServer();
      change(server);
      const before = server.files();
      const { code, err } = await server.run(SCRIPT, args, { root });
      expect({ code, err: err.split("\n")[0], calls: server.calls(), files: server.files() }).toEqual({ code: 1, err: `monad: ${words}`, calls: [], files: before });
    };
    await refused("this changes the server, and needs root for it.", () => {}, undefined, false);
    await refused("this is for Debian and Ubuntu only.", (server) => writeFileSync(join(server.root, "etc/os-release"), 'NAME="Fedora Linux"\nID=fedora\nID_LIKE=debian\n'));
    await refused("this needs systemd 239 or later.", (server) => server.set({ systemd: "237" }));
    await refused(`port ${port} is in use by another program.`, (server) => server.set({ tcp: `  0: 00000000:${Number(port).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0\n` }));
    await refused("install takes a port and the name of a computer.", () => {}, ["install", "70000", name]);
    await refused("install takes a port and the name of a computer.", () => {}, ["install", port, `${name}\nExecStart=/bin/x`]);
    await refused("install takes a port and the name of a computer.", () => {}, ["install", `${port} --allow`, name]);
    await refused("allow takes the name of a computer.", () => {}, ["allow", "all"]);
    await refused("uninstall takes the name of a computer, or all.", () => {}, ["uninstall"]);
    await refused("look takes ports.", () => {}, ["look", "$(id)"]);
    await refused("this takes look, install, start, allow or uninstall.", () => {}, []);
    await refused("no relay that monad relay install made is here, or it is not whole. That command mends it.", () => {}, ["allow", name]);
  });

  test("a service of that name that somebody else made stays as it is, whatever is asked", async () => {
    const server = newServer();
    const own = "[Service]\nExecStart=/usr/local/bin/monad relay --allow m-0123456789abcdef0123456789abcdef --port 443 \n";
    writeFileSync(server.unit, own);
    expect(await look(server)).toMatchObject({ relay: "foreign", port: undefined, computers: [] });
    for (const args of [["install", String(ownPort()), newKey().name], ["allow", newKey().name], ["uninstall", "all"]]) {
      const { code, err } = await server.run(SCRIPT, args);
      expect({ code, err }).toEqual({ code: 1, err: `monad: ${server.unit} is there, and monad did not make it. It stays as it is.\n` });
    }
    expect({ text: readFileSync(server.unit, "utf8"), files: server.files(), calls: server.calls() }).toEqual({ text: own, files: ["monad-relay.service"], calls: [] });
  });

  test("a folder that others can write to, or a link in its place, is not used", async () => {
    for (const make of [
      ({ folder }: FakeServer) => {
        mkdirSync(folder);
        chmodSync(folder, 0o777);
      },
      ({ folder, root }: FakeServer) => {
        mkdirSync(join(root, "elsewhere"));
        symlinkSync(join(root, "elsewhere"), folder);
      },
    ]) {
      const server = newServer();
      make(server);
      const { code, err } = await server.run(SCRIPT, ["install", String(ownPort()), newKey().name]);
      expect({ code, err, unit: existsSync(server.unit) }).toEqual({ code: 1, err: `monad: ${server.folder} can be written to by others than root, or is no folder of root's.\n`, unit: false });
    }
  });

  // Whoever can write there can put another folder in the place of this one, and root would start what is in it.
  test("nothing is put into an /opt that others can write to, or that gives rights to others by rules of its own", async () => {
    const opens: ((opt: string) => void)[] = [(opt) => chmodSync(opt, 0o777), (opt) => chmodSync(opt, 0o1777), (opt) => chmodSync(opt, 0o775)];
    if (process.platform === "darwin") {
      // Linux has this too, and hands such rules on to each new folder. There CI tries it, on a machine that came so (relay-on-runner.ts).
      opens.push((opt) => expect(Bun.spawnSync(["/bin/chmod", "+a", "everyone allow add_subdirectory", opt]).exitCode).toBe(0));
    }
    for (const open of opens) {
      const server = newServer();
      const opt = join(server.root, "opt");
      open(opt);
      const { code, err } = await server.run(SCRIPT, ["install", String(ownPort()), newKey().name]);
      expect({ code, err, files: server.files(), calls: server.calls() }).toEqual({
        code: 1,
        err: `monad: others than root can write into ${opt}, or it has rules of its own (ACL) for who can. Root would start a program out of it, so nothing is put there.\n`,
        files: [],
        calls: [],
      });
    }
  });

  test("a folder of that name that somebody else made stays as it is, whatever is asked", async () => {
    for (const make of [
      ({ folder }: FakeServer) => {
        mkdirSync(folder);
        writeFileSync(join(folder, "notes-of-mine"), "");
      },
      ({ folder }: FakeServer) => writeFileSync(folder, "a file"),
    ]) {
      const server = newServer();
      make(server);
      // As an install that fails does, and it took the folder away with what it had put there.
      server.set({ "curl-fails": "" });
      const before = server.files();
      expect(await look(server)).toMatchObject({ relay: "foreign-folder", port: undefined, computers: [] });
      for (const args of [["install", String(ownPort()), newKey().name], ["allow", newKey().name], ["uninstall", "all"]]) {
        const { code, err } = await server.run(SCRIPT, args);
        expect({ code, err }).toEqual({ code: 1, err: `monad: ${server.folder} is there, and monad did not make it. It stays as it is.\n` });
      }
      expect({ files: server.files(), calls: server.calls() }).toEqual({ files: before, calls: [] });
    }
  });

  test("a first run that does not work leaves nothing, and says why", async () => {
    const away = "This was not finished, so everything that was put on this server is taken away again.\n";
    for (const [files, why] of [
      [{ "curl-fails": "" }, "monad: Bun could not be fetched.\n"],
      [{ "bun.tgz": "something else" }, "monad: what came is not the Bun that monad knows, so it is not used.\n"],
      [{ "restart-fails": "" }, "Job failed\n"],
    ] as const) {
      const server = newServer();
      server.ufw(true);
      server.set(files);
      const { code, err, out } = await server.run(SCRIPT, ["install", String(ownPort()), newKey().name]);
      expect({ why, code: code > 0, err: err.endsWith(why), out: out.endsWith("taken away again.\n") || out.includes(away) }).toEqual({ why, code: true, err: true, out: true });
      expect({ files: server.files(), rules: server.get("ufw-rules") }).toEqual({ files: [], rules: "" });
    }
  });

  test("an update that does not work puts back the relay that was there, and its port", async () => {
    const { server, key, port } = await withRelay();
    const before = readFileSync(server.unit, "utf8");
    server.ufw(true);
    const bad = SCRIPT.replace("function createRelay(options) {", "function createRelay(options) {\n  throw new Error(\"broken\");");
    const { code, err, out } = await server.run(bad, ["install", String(ownPort()), newKey().name]);
    expect({ code, err: /^monad: the relay did not begin to listen on port \d+\. Above is what it said\.$/m.test(err) }).toEqual({ code: 1, err: true });
    expect(out).toContain("broken");
    expect(out).toContain("This was not finished, so the relay that was there before is put back.");
    expect({ unit: readFileSync(server.unit, "utf8"), files: server.files(), rules: server.get("ufw-rules") }).toEqual({ unit: before, files: INSTALLED, rules: "" });
    expect(await look(server)).toMatchObject({ port, computers: [key.name], text: RELAY_SHA256, state: "active", hasBun: true });
    expect(await answers(port, key)).toBe(true);
  });

  test("an update that fails before it replaced anything says why, and nothing that looks like damage", async () => {
    const { server, key, port } = await withRelay();
    writeFileSync(join(server.folder, "bun.sha256"), `${"0".repeat(64)}\n`);
    server.set({ "curl-fails": "" });
    const { code, err } = await server.run(SCRIPT, ["install", String(port), key.name]);
    expect({ code, err }).toEqual({ code: 1, err: "curl: (6) Could not resolve host\nmonad: Bun could not be fetched.\n" });
    expect({ files: server.files(), answers: await answers(port, key) }).toEqual({ files: INSTALLED, answers: true });
  });

  test("uninstall ends the relay also where somebody removed the service's file, and does not say that it is gone while it runs", async () => {
    const { server, port } = await withRelay();
    rmSync(server.unit);
    server.set({ "stop-fails": "" });
    const still = await server.run(SCRIPT, ["uninstall", "all"]);
    expect({ code: still.code, err: still.err, out: still.out }).toEqual({ code: 1, err: "monad: the relay does not stop. Run: systemctl stop monad-relay.service\n", out: "" });
    expect(await runs(port)).toBe(true);
    server.set({ "stop-fails": undefined });
    const gone = await server.run(SCRIPT, ["uninstall", "all"]);
    expect({ code: gone.code, err: gone.err, out: gone.out }).toEqual({ code: 0, err: "", out: "The relay is gone, and so is everything that was changed for it.\n" });
    expect({ files: server.files(), runs: await runs(port) }).toEqual({ files: [], runs: false });
  });

  test("two at the same time: the second one waits for nothing and changes nothing", async () => {
    const { server, key } = await withRelay();
    server.set({ locked: "" });
    const before = server.files();
    const { code, err } = await server.run(SCRIPT, ["uninstall", key.name]);
    expect({ code, err }).toEqual({ code: 1, err: "monad: another run of this is going on here. Wait until it is done.\n" });
    expect({ files: server.files(), calls: server.calls(), state: (await look(server))?.state }).toEqual({ files: before, calls: [], state: "active" });
  });

  test("one that is ended in the middle takes back what it did", async () => {
    for (const signal of ["TERM", "HUP", "INT"]) {
      const server = newServer();
      const ended = SCRIPT.replace('  put_relay\n  open_port "$1"\n', () => `  put_relay\n  kill -${signal} $$\n  open_port "$1"\n`);
      const { code, out, err } = await server.run(ended, ["install", String(ownPort()), newKey().name]);
      expect({ signal, code, err, out: out.includes("taken away again"), files: server.files() }).toEqual({ signal, code: 1, err: "", out: true, files: [] });
    }
  });

  test("one that is killed at any step is mended by the next one, and can be taken away all the same", async () => {
    // Each step of install and what it calls, by the line behind which the server loses its power.
    const body = /\ninstall\(\) \{\n([\s\S]*?)\n\}\n/.exec(SCRIPT)?.[1] ?? "";
    const steps = body.split("\n").filter((line) => /^ {2}(?:own_folder|keep_before|put_bun|put_relay|open_port|put_service|keep_only_port|undo)\b/.test(line));
    expect(steps).toHaveLength(8);
    const inside = ['  mkdir -p "$folder"', '  exec 9>"$folder/$made"', '  rm -f "$folder/bun.sha256"', '  ufw allow "$1/tcp" comment "$ufw_mark"', '  mv -f "$unit.new" "$unit"', '  systemctl --quiet enable "$service"'];
    for (const [index, step] of [...steps, ...inside].entries()) {
      const key = newKey();
      const server = newServer();
      server.ufw(true);
      const port = String(ownPort());
      const line = SCRIPT.split("\n").find((each) => each.trim() === step.trim()) as string;
      const killed = SCRIPT.replace(`${line}\n`, () => `${line}\nkill -9 $$\n`);
      expect({ step, same: killed === SCRIPT }).toEqual({ step, same: false });
      const { code } = await server.run(killed, ["install", port, key.name]);
      expect({ step, code: code !== 0 }).toEqual({ step, code: true });
      if (index % 2 === 0) {
        expect({ step, code: (await server.run(SCRIPT, ["install", port, key.name])).code }).toEqual({ step, code: 0 });
        expect({ step, files: server.files(), rules: server.get("ufw-rules") }).toEqual({ step, files: INSTALLED, rules: ours(port) });
        expect(await answers(Number(port), key)).toBe(true);
      }
      expect({ step, code: (await server.run(SCRIPT, ["uninstall", "all"])).code }).toEqual({ step, code: 0 });
      expect({ step, files: server.files(), rules: server.get("ufw-rules") }).toEqual({ step, files: [], rules: "" });
    }
  });
});

describe.skipIf(process.platform === "win32")("an uninstall", () => {
  test("that is killed at any step is finished by the next one", async () => {
    const body = /\ntake_away\(\) \{\n([\s\S]*?)\n\}\n/.exec(SCRIPT)?.[1] ?? "";
    const steps = body.split("\n").filter((line) => /^ {2}(?:systemctl|rm|keep_only_port)\b/.test(line));
    expect(steps).toHaveLength(8);
    for (const step of steps) {
      const { server, port } = await withRelay();
      const killed = SCRIPT.replace(`${body}\n`, () => `${body}\n`.replace(`${step}\n`, () => `${step}\nkill -9 $$\n`));
      expect({ step, code: (await server.run(killed, ["uninstall", "all"])).code !== 0 }).toEqual({ step, code: true });
      expect({ step, code: (await server.run(SCRIPT, ["uninstall", "all"])).code }).toEqual({ step, code: 0 });
      expect({ step, files: server.files(), runs: await runs(port) }).toEqual({ step, files: [], runs: false });
    }
  });
});

test("of a look only what can be right is taken, and half of one is none", () => {
  const whole = "system=Linux\nid=debian\nname=Debian GNU/Linux 12 (bookworm)\nroot=yes\nend=yes\n";
  expect(parseLook(whole.replaceAll("\n", "\r\n"))).toMatchObject({ system: "Linux", id: "debian", name: "Debian GNU/Linux 12 (bookworm)", root: "yes", relay: "none" });
  // A greeting of the server's in front of it, and words that nobody asked for.
  expect(parseLook(`Welcome!\nconstructor=x\n${whole}`)?.system).toBe("Linux");
  for (const [line, word] of [
    ["name=\u001b[2J", "name"],
    ["name=Ubuntu $(id)", "name"],
    ["port=443; id", "port"],
    ["state=active now", "state"],
    ["root=maybe", "root"],
  ] as const) {
    const look = parseLook(`system=Linux\n${line}\nend=yes\n`);
    expect({ line, value: String(look?.[word]) }).toEqual({ line, value: { name: "Linux", port: "undefined", state: "undefined", root: "no" }[word] });
  }
  for (const half of ["", "sh: not found", whole.replace("end=yes\n", ""), "'sh' is not recognized as an internal or external command"]) {
    expect({ half, look: parseLook(half) }).toEqual({ half, look: undefined });
  }
});
