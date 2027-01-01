import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { ownPort } from "../../daemon/test/helpers.ts";
import { clipboardProgram, feed, FIELD_BYTES, pastedScript, sayOfScript, toTerminal, withoutComments } from "../src/relay-paste.ts";
import { parseLook, RELAY_SHA256, serverScript } from "../src/relay-server.ts";
import { FakeServer, packedIn } from "./fixtures/fake-server.ts";
import { computerAt, newKey } from "./fixtures/relay-ends.ts";

/**
 * The start script for the order of a server (decision record 0023, "A server without ssh"), by itself: as a new server runs it, which has
 * nothing but root and the file, on the made-up server of the other tests. With the real programs it runs in CI (relay-on-runner.ts). What
 * the person reads and types around it: relay-order.test.ts.
 */

setDefaultTimeout(60_000);

const SHELLS = ["/bin/sh", "/bin/dash"].filter((shell) => existsSync(shell));
const INSTALLED = ["opt/monad-relay", "bun", "bun.sha256", "made-by-monad", "relay.js", "monad-relay.service", "multi-user.target.wants/monad-relay.service"];
const BEGINS = "monad: this server is to be a relay. If nothing more of monad's follows, its start script did not arrive whole.\n";

const servers: FakeServer[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.remove();
  }
  for (const folder of folders.splice(0)) {
    await removeDir(folder);
  }
});

function newServer(): FakeServer {
  const server = new FakeServer();
  servers.push(server);
  return server;
}

/** Whether the relay there gives this computer its line. */
const answers = async (port: number, key: ReturnType<typeof newKey>): Promise<boolean> =>
  await computerAt(port, key).then(({ line }) => {
    line.socket.destroy();
    return true;
  }, () => false);

const look = async (server: FakeServer) => parseLook((await server.run(serverScript(), ["look"])).out);
const unpacked = (script: string): string => gunzipSync(Buffer.from(packedIn(script), "base64")).toString();
/** What systemd reads of a unit whatever the folder is called that stands for the server's disk. */
const inUnit = (server: FakeServer): string => readFileSync(server.unit, "utf8").replaceAll(server.root, "");

describe("the start script", () => {
  const { name } = newKey();

  test("fits into the field of every provider, with ten computers too, and is plain letters with the same script in it that ssh runs", () => {
    const script = pastedScript([443, 7334], [name]);
    expect(Buffer.byteLength(pastedScript([443, 7334], Array.from({ length: 10 }, () => newKey().name)))).toBeLessThan(FIELD_BYTES);
    // What a terminal, a clipboard of Windows and a form can carry.
    expect(script).toMatch(/^[\n\x20-\x7e]+$/);
    expect(Math.max(...script.split("\n").map((line) => line.length))).toBeLessThan(180);
    expect(script).toStartWith("#!/bin/sh\n");
    expect(script).toEndWith("\n# The end of monad's start script.\n");
    expect(script).toContain(`\nset -- start 443 7334 ${name}\n`);
    expect(unpacked(script)).toBe(withoutComments(serverScript()));
  });

  test("leaves out what only explains, and nothing of what the script writes into files", () => {
    const bare = withoutComments(serverScript());
    expect(withoutComments("# a\nx=1 # b\n\n  # c\ncat <<END\n# stays\n\nEND\n# d\ny\n")).toBe("x=1 # b\ncat <<END\n# stays\n\nEND\ny");
    expect(serverScript().split("\n").filter((line) => line.startsWith("# A user of its own"))).toHaveLength(1);
    for (const text of ["# A user of its own that exists only while it runs", "\nEND OF THE RELAY\n", "function createRelay(options) {"]) {
      expect({ text, there: bare.includes(text) }).toEqual({ text, there: true });
    }
  });

  test("the words beside it say that nothing in it is secret, how long it is, and where that is too long", () => {
    const words = sayOfScript(pastedScript([443], [name]), "port 443");
    expect(words).toStartWith("This is the start script for a new server. Paste all of it into the field ");
    expect(words).toContain("before you order: most servers run it at their first start and never later.\n");
    expect(words).toMatch(/\nThe script is 1\d\.\d KB\. There is no secret in it, /);
    expect(words).not.toContain("16 KB");
    expect(sayOfScript("x".repeat(FIELD_BYTES + 1), "port 443")).toContain("Some providers take no more than 16 KB in that field");
  });
});

describe.skipIf(process.platform === "win32")("a new server that runs the start script", () => {
  test.each(SHELLS)("%s: with no environment and no input it becomes the relay that ssh would make, and a second time changes nothing of it", async (shell) => {
    const [server, other] = [newServer(), newServer()];
    const [one, two] = [newKey(), newKey()];
    const port = ownPort();
    const script = pastedScript([port, ownPort()], [one.name, two.name]);
    server.ufw(true);
    for (const _ of ["the first start", "another one"]) {
      const { code, out, err } = await server.start(script, { shell });
      expect({ code, err, begins: out.startsWith(BEGINS), last: out.trim().split("\n").at(-1) }).toEqual({ code: 0, err: "", begins: true, last: `The relay runs on port ${port}.` });
      expect(server.files()).toEqual(INSTALLED);
      expect(server.get("ufw-rules")).toBe(`allow ${port}/tcp comment 'monad relay'\n`);
      expect([await answers(port, one), await answers(port, two), await answers(port, newKey())]).toEqual([true, true, false]);
    }
    expect(server.calls().filter((call) => call.startsWith("curl"))).toHaveLength(1);
    expect(await look(server)).toMatchObject({ relay: "ours", port, computers: [one.name, two.name], state: "active", text: RELAY_SHA256, hasBun: true });
    // To the letter, so that nobody finds out later that there are two kinds.
    expect((await other.run(serverScript(), ["install", String(ownPort()), one.name, two.name])).code).toBe(0);
    expect(inUnit(server).replace(/--port \d+/, "")).toBe(inUnit(other).replace(/--port \d+/, ""));
    expect((await server.run(serverScript(), ["uninstall", "all"])).code).toBe(0);
    expect(server.files()).toEqual([]);
  });

  test("it takes the first port that is free, keeps the one that it has, and says where none is", async () => {
    const [first, second] = [ownPort(), ownPort()];
    const script = pastedScript([first, second], [newKey().name]);
    const listens = (port: number) => `  0: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0\n`;
    const server = newServer();
    server.set({ tcp: listens(first) });
    expect((await server.start(script)).code).toBe(0);
    expect(await look(server)).toMatchObject({ port: second });
    // The other program is gone by now. A relay whose phones know its port stays there.
    expect((await server.start(script)).code).toBe(0);
    expect(await look(server)).toMatchObject({ port: second, state: "active" });

    const full = newServer();
    full.set({ tcp: listens(first) + listens(second) });
    const { code, err } = await full.start(script);
    expect({ code, err, files: full.files() }).toEqual({ code: 1, err: `monad: other programs use all of these ports already: ${first} ${second}.\n`, files: [] });
  });

  test("where no name can be looked up yet it waits, and says so once", async () => {
    const server = newServer();
    server.set({ "curl-fails": "5" });
    const { code, out, err } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, err, files: server.files() }).toEqual({ code: 0, err: "", files: INSTALLED });
    expect(server.calls().filter((call) => call.startsWith("curl"))).toHaveLength(6);
    expect(out.match(/^curl: .*\n.*$/gm)).toEqual(["curl: (6) Could not resolve host\nA server that has just started can need a while for that. It is tried again every ten seconds, 30 times at most."]);
  });

  /** The last line of a log, for whoever looks there when no relay came. */
  const lastWords = (path: string): string =>
    `monad: this did not work, and the lines above say why. If this server is new and nothing else is on it, delete it at the provider, and order one with Ubuntu and the same script. Or sign in here, mend it, and run as root: sh ${path}\n`;

  test("a second run that fails does not say to delete a server whose relay works", async () => {
    const server = newServer();
    const [port, key] = [ownPort(), newKey()];
    const script = pastedScript([port], [key.name]);
    expect((await server.start(script)).code).toBe(0);
    const goesOn = (path: string): string => `monad: this did not work, and the lines above say why. The relay that was here before goes on. To try again, run as root: sh ${path}\n`;

    // In the middle of it, so the relay from before is put back.
    rmSync(join(server.folder, "bun.sha256"));
    server.set({ "curl-fails": "" });
    const middle = await server.start(script);
    expect({ code: middle.code, answers: await answers(port, key) }).toEqual({ code: 1, answers: true });
    expect(middle.out).toEndWith(`This was not finished, so the relay that was there before is put back.\n${goesOn(middle.path)}`);

    // And before anything was changed.
    server.ufw(true);
    server.set({ "ufw-rules": `deny ${port}/tcp\n` });
    const before = await server.start(script);
    expect({ code: before.code, out: before.out, answers: await answers(port, key) }).toEqual({ code: 1, out: BEGINS + goesOn(before.path), answers: true });

    // One that does not run is none to keep a server for.
    server.set({ "restart-fails": "", "ufw-rules": "" });
    const broken = await server.start(script);
    expect(broken.out).toEndWith(lastWords(broken.path));
  });

  test("while another run is at work, all that is said is to wait for it", async () => {
    const server = newServer();
    server.set({ locked: "" });
    const { code, out, err } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, out, err }).toEqual({ code: 1, out: BEGINS, err: "monad: another run of this is going on here. Wait until it is done.\n" });
  });

  test("where something of somebody else's is in the way, the server is not taken for a new one", async () => {
    const server = newServer();
    mkdirSync(server.folder);
    writeFileSync(join(server.folder, "mine"), "");
    const { code, out, err, path } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, out, err, files: server.files() }).toEqual({ code: 1, out: BEGINS + lastWords(path), err: `monad: ${server.folder} is there, and monad did not make it. It stays as it is.\n`, files: ["opt/monad-relay", "mine"] });
  });

  test("where that does not get better it ends, leaves nothing, and its last line says what to do", async () => {
    const server = newServer();
    server.ufw(true);
    server.set({ "curl-fails": "" });
    const { code, out, err, path } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, err, tries: server.calls().filter((call) => call.startsWith("curl")).length }).toEqual({ code: 1, err: "curl: (6) Could not resolve host\nmonad: Bun could not be fetched.\n", tries: 30 });
    expect(out).toEndWith(`This was not finished, so everything that was put on this server is taken away again.\n${lastWords(path)}`);
    expect({ files: server.files(), rules: server.get("ufw-rules") }).toEqual({ files: [], rules: "" });
  });

  test("a firewall of the server's own that is not ufw is named in the log, with what to run, because nobody else can see it", async () => {
    const port = ownPort();
    const script = pastedScript([port], [newKey().name]);
    const server = newServer();
    // As on Oracle's Ubuntu: ssh is let in, and everybody else is turned away.
    server.set({ iptables: "-P INPUT ACCEPT\n-A INPUT -p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT\n-A INPUT -j REJECT --reject-with icmp-host-prohibited\n" });
    const { code, out, err } = await server.start(script);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toEndWith(`The relay runs on port ${port}.
This server has a firewall of its own that is not ufw, and monad does not change that one. If nobody reaches the relay, that can be why. To let port ${port} in, run here as root, whichever it is:
  firewalld: firewall-cmd --permanent --add-port=${port}/tcp && firewall-cmd --reload
  iptables: iptables -I INPUT -p tcp --dport ${port} -j ACCEPT, and then netfilter-persistent save if it has that, so that it stays
  nftables with rules of its own: let the port in there, above the line that turns away the rest
`);
    // Where ufw is on, its rule is made, and the rest of what stands there is ufw's own.
    server.ufw(true);
    expect((await server.start(script)).out).toEndWith(`The relay runs on port ${port}.\n`);
  });

  test("a system that it is not for hears so in the log, and nothing is changed", async () => {
    const server = newServer();
    writeFileSync(join(server.root, "etc/os-release"), 'NAME="Fedora Linux"\nID=fedora\n');
    const { code, out, err, path } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, out, err, files: server.files(), calls: server.calls() }).toEqual({ code: 1, out: BEGINS + lastWords(path), err: "monad: this is for Debian and Ubuntu only.\n", files: [], calls: [] });
  });

  test("without curl and wget it gets one by apt, also where apt is at work at first. Over ssh the person is told", async () => {
    const server = newServer();
    server.removeFetchers();
    server.set({ "apt-works": "" });
    const { code, out, err } = await server.start(pastedScript([ownPort()], [newKey().name]));
    expect({ code, err, files: server.files() }).toEqual({ code: 0, err: "", files: INSTALLED });
    expect(out).toContain("Neither curl nor wget is here to fetch Bun with, so apt installs curl.\nE: Could not get lock");
    expect(server.calls().filter((call) => call.startsWith("apt-get"))).toEqual(["apt-get update", "apt-get update", "apt-get install -y --no-install-recommends curl ca-certificates"]);
  });

  test("a script that was cut off or changed on its way does nothing, and says so", async () => {
    const whole = pastedScript([ownPort()], [newKey().name]);
    const broken = "monad: the start script did not arrive whole, so nothing was done. Delete this server at the provider, and order one with all of the script in that field.\n";
    const lines = whole.split("\n");
    // In the middle of what is packed, a line is missing or has another letter.
    const middle = lines.findIndex((line) => line.length === 120) + 40;
    for (const text of [lines.toSpliced(middle, 1).join("\n"), lines.with(middle, `${lines[middle]?.startsWith("A") ? "B" : "A"}${lines[middle]?.slice(1)}`).join("\n")]) {
      const folder = mkdtempSync(join(tmpdir(), "monad-paste-"));
      folders.push(folder);
      const path = join(folder, "part-001");
      writeFileSync(path, text);
      const run = Bun.spawnSync(["/usr/bin/env", "-i", "/bin/sh", path], { stdin: "ignore" });
      expect({ code: run.exitCode, out: run.stdout.toString() }).toEqual({ code: 1, out: BEGINS + broken });
    }
    // And cut off at any place behind its first words.
    for (const at of [middle, lines.length - 12, lines.length - 4, lines.length - 3]) {
      const folder = mkdtempSync(join(tmpdir(), "monad-paste-"));
      folders.push(folder);
      const path = join(folder, "part-001");
      writeFileSync(path, lines.slice(0, at).join("\n"));
      const run = Bun.spawnSync(["/usr/bin/env", "-i", "/bin/sh", path], { stdin: "ignore" });
      expect({ at, out: run.stdout.toString().replace(broken, "") }).toEqual({ at, out: BEGINS });
    }
  });
});

describe("into a clipboard", () => {
  /** A folder with programs of these names, each of which writes what it gets beside itself. */
  function programs(...names: string[]): string {
    const folder = mkdtempSync(join(tmpdir(), "monad-clipboard-"));
    folders.push(folder);
    for (const name of names) {
      writeFileSync(join(folder, name), `#!/bin/sh\necho "$@" >'${folder}/${name}.args'\nexec /bin/cat >'${folder}/${name}.got'\n`);
      chmodSync(join(folder, name), 0o755);
    }
    return folder;
  }

  test.skipIf(process.platform === "win32")("finds the program of the system that it runs on, and none where no screen is", () => {
    const PATH = programs("pbcopy", "clip.exe", "wl-copy", "xclip", "xsel");
    const named = (env: Record<string, string>, platform: NodeJS.Platform) => clipboardProgram({ PATH, ...env }, platform)?.map((word) => word.replace(`${PATH}/`, ""));
    expect(named({}, "darwin")).toEqual(["pbcopy"]);
    expect(named({}, "win32")).toEqual(["clip.exe"]);
    expect(named({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, "linux")).toEqual(["wl-copy"]);
    expect(named({ DISPLAY: ":0" }, "linux")).toEqual(["xclip", "-selection", "clipboard"]);
    expect(named({}, "linux")).toEqual(["clip.exe"]);
    rmSync(join(PATH, "clip.exe"));
    rmSync(join(PATH, "xclip"));
    expect(named({ DISPLAY: ":0" }, "linux")).toEqual(["xsel", "--clipboard", "--input"]);
    expect([named({}, "linux"), named({}, "freebsd")]).toEqual([undefined, undefined]);
  });

  test.skipIf(process.platform === "win32")("the program gets all of it, and one that fails or is not there is said", async () => {
    const folder = programs("pbcopy");
    const script = pastedScript([443], [newKey().name]);
    expect(await feed([join(folder, "pbcopy")], script)).toBe(true);
    expect(readFileSync(join(folder, "pbcopy.got"), "utf8")).toBe(script);
    expect(await feed(["/usr/bin/false"], script)).toBe(false);
    expect(await feed([join(folder, "nobody")], script)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("the terminal gets it as it takes a text for its clipboard, in tmux by tmux, and by itself where that is too old", async () => {
    const said: string[] = [];
    const write = (text: string): void => void said.push(text);
    const PATH = programs("tmux");
    const asked = `\u001b]52;c;${Buffer.from("a script\n").toString("base64")}\u0007`;
    await toTerminal(write, "a script\n", { PATH });
    expect({ said: said.splice(0), tmux: existsSync(join(PATH, "tmux.got")) }).toEqual({ said: [asked], tmux: false });
    await toTerminal(write, "a script\n", { PATH, TMUX: "/tmp/tmux-501/default,1,0" });
    expect({ said: said.splice(0), args: readFileSync(join(PATH, "tmux.args"), "utf8"), got: readFileSync(join(PATH, "tmux.got"), "utf8") }).toEqual({ said: [], args: "load-buffer -w -\n", got: "a script\n" });
    writeFileSync(join(PATH, "tmux"), "#!/bin/sh\nexit 1\n");
    await toTerminal(write, "a script\n", { PATH, TMUX: "x" });
    await toTerminal(write, "a script\n", { PATH: join(PATH, "nothing"), TMUX: "x" });
    expect(said).toEqual([asked, asked]);
  });
});
