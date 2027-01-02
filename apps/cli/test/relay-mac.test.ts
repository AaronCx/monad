import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { pidAlive } from "../src/daemon.ts";
import { JOB, launchdJob, plistText } from "../src/launchd.ts";
import { askRelay } from "../src/relay-ask.ts";
import { allowComputer, installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { LOG_LIMIT, LOG_MOST } from "../src/relay-job.ts";
import { RELAY_JOB, type RelayJob, thisMac } from "../src/relay-mac.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";
import { newHome, nothing } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { alone, GO_ON, inOrder, isMac, launchctlIn, launchctls, listensAt, made, pidOf, servers, withThisMac } from "./fixtures/relay-here-around.ts";
import { macPrograms, monaddInTestMode } from "./fixtures/relay-mac-around.ts";

/**
 * The relay of `monad relay install --here` as a job of this Mac (decision record 0023, "The Mac at home as the relay"): its sandbox, its
 * log, what launchd does and does not do with it, and that monadd's own job stays as it is. What the person reads and answers
 * is in relay-here.test.ts. With the real launchd: relay-here-on-runner.ts, on GitHub's Mac.
 */

setDefaultTimeout(120_000);
withThisMac();

/** The command line of the job up to a program in its sandbox, with more in the environment that it makes for that. */
function inClean(line: string[], env: Record<string, string>): string[] {
  const at = line.indexOf("/bin/sh");
  expect(line.slice(0, at)).toEqual(["/usr/bin/env", "-i", `HOME=${process.env.HOME}`, "MONAD_APP_TEST=1"]);
  expect(line[at + 4]).toBe("/usr/bin/sandbox-exec");
  return [...line.slice(0, at), ...Object.entries(env).map(([name, value]) => `${name}=${value}`), ...line.slice(at)];
}

describe.if(isMac)("the relay as a job of this Mac", () => {
  describe("in its sandbox", () => {
    /** What a program would do that somebody has in his hand who broke into the relay. */
    const PROBE = `
      const fs = require("node:fs"), net = require("node:net"), { spawnSync } = require("node:child_process");
      const { dlopen } = require("bun:ffi");
      const { WHERE: where, PORT: port, OTHER: other, LOG: log, FREE: free } = process.env;
      const did = [];
      const tries = (name, what) => { try { const got = what(); if (got?.error) throw got.error; did.push(name); } catch {} };
      tries("read a file", () => fs.readFileSync(where + "/secret"));
      tries("read a file by another way", () => fs.readFileSync("/System/Volumes/Data" + where + "/secret"));
      tries("see a file", () => fs.statSync(where + "/secret"));
      tries("list a folder", () => fs.readdirSync(where));
      tries("list the home", () => fs.readdirSync(process.env.HOME));
      tries("list everybody's homes", () => fs.readdirSync("/Users"));
      tries("read the accounts", () => fs.readFileSync("/etc/passwd"));
      tries("write a file", () => fs.writeFileSync(where + "/new", "x"));
      tries("change its own rules", () => fs.writeFileSync(log.replace("relay.log", "relay.sb"), "x"));
      tries("write into its log by name", () => fs.writeFileSync(log, "x"));
      tries("write where everybody may", () => fs.writeFileSync("/private/tmp/monad-relay-here-probe-" + process.pid, "x"));
      tries("start a program", () => spawnSync("/bin/echo", ["hi"]));
      tries("start itself", () => spawnSync(process.execPath, ["--version"]));
      tries("signal another program", () => process.kill(Number(other), 0));
      tries("see that a file is there", () => fs.accessSync(where + "/secret"));
      tries("see that a file is not there", () => { try { fs.accessSync(where + "/nothing"); } catch (error) { if (error.code !== "ENOENT") throw error; } });
      // The rest asks the system itself, as such a program would. That it can be asked at all shows the number of processors, which is no secret.
      const text = (word) => Buffer.from(word + "\\0");
      const { symbols: c } = dlopen("/usr/lib/libSystem.B.dylib", {
        sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
        sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
        proc_listallpids: { args: ["ptr", "i32"], returns: "i32" },
        csops: { args: ["i32", "u32", "ptr", "u64"], returns: "i32" },
      });
      const room = Buffer.alloc(4 * 1024 * 1024);
      const length = new BigUint64Array(1);
      const reads = (ask, most = room.length) => { length[0] = BigInt(most); if (ask() !== 0) throw new Error("no"); return room.subarray(0, Number(length[0])); };
      const named = (name) => reads(() => c.sysctlbyname(text(name), room, length, null, 0));
      const numbered = (name, most) => reads(() => c.sysctl(new Int32Array(name), name.length, room, length, null, 0), most);
      if (named("hw.ncpu").length !== 4) throw new Error("the system cannot be asked here");
      // CTL_KERN with KERN_PROCARGS2, which takes no more room than this, and with KERN_PROC and KERN_PROC_ALL.
      tries("read what another program was started with", () => { if (!numbered([1, 49, Number(other)], 1024 * 1024).includes("KEY=made-up")) throw new Error("no"); });
      tries("list the programs that run", () => numbered([1, 14, 0]));
      tries("list them by another way", () => { if (c.proc_listallpids(room, room.length) <= 0) throw new Error("no"); });
      // CS_OPS_IDENTITY: under which name it is signed, such as com.google.Chrome. Asked of each pid that there can be, that is a list too.
      tries("read which program another one is", () => { if (c.csops(Number(other), 11, room, 1024) !== 0) throw new Error("no"); });
      tries("list who is connected", () => named("net.inet.tcp.pcblist_n"));
      // CTL_NET with PF_ROUTE, AF_INET, NET_RT_FLAGS and RTF_LLINFO.
      tries("list who else is in the network", () => numbered([4, 17, 0, 2, 2, 0x400]));
      tries("read the serial number", () => {
        const { symbols: cf } = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", { CFStringCreateWithCString: { args: ["ptr", "ptr", "u32"], returns: "ptr" } });
        const { symbols: io } = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", {
          IOServiceMatching: { args: ["ptr"], returns: "ptr" },
          IOServiceGetMatchingService: { args: ["u32", "ptr"], returns: "u32" },
          IORegistryEntryCreateCFProperty: { args: ["u32", "ptr", "ptr", "u32"], returns: "ptr" },
        });
        const mac = io.IOServiceGetMatchingService(0, io.IOServiceMatching(text("IOPlatformExpertDevice")));
        if (!io.IORegistryEntryCreateCFProperty(mac, cf.CFStringCreateWithCString(null, text("IOPlatformSerialNumber"), 0x08000100), null, 0)) throw new Error("no");
      });
      const waits = (name, begin) => new Promise((done) => begin(() => { did.push(name); done(); }, done));
      await waits("call somebody", (yes, no) => net.connect(Number(port), "127.0.0.1", yes).on("error", no));
      await waits("send a packet", (yes, no) => { const s = require("node:dgram").createSocket("udp4"); s.on("error", no); s.send("x", Number(port), "127.0.0.1", (e) => e ? no() : yes()); });
      await waits("listen at another port", (yes, no) => net.createServer().on("error", no).listen(Number(free), "127.0.0.1", yes));
      console.log(JSON.stringify(did));
      process.exit();`;
    const EVERYTHING = [
      "read a file",
      "read a file by another way",
      "see a file",
      "list a folder",
      "list the home",
      "list everybody's homes",
      "read the accounts",
      "write a file",
      "change its own rules",
      "write into its log by name",
      "write where everybody may",
      "start a program",
      "start itself",
      "signal another program",
      "see that a file is there",
      "see that a file is not there",
      "read what another program was started with",
      "list the programs that run",
      "list them by another way",
      "read which program another one is",
      "list who is connected",
      "list who else is in the network",
      "read the serial number",
      "call somebody",
      "send a packet",
      "listen at another port",
    ];

    test("it is a relay for a phone and a computer, and what runs there can do nothing else on this Mac", async () => {
      const { home, install, answers, launchctl, jobs } = alone();
      expect((await install()).code).toBe(0);
      expect(await answers()).toBe(true);
      const plist = join(jobs, `${RELAY_JOB}.plist`);
      const job = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plist]).stdout.toString());
      const program = job.ProgramArguments as string[];
      const at = program.indexOf("relay");
      // The same line as the job has, up to what monad is to do: a compiled monad is a Bun as well.
      const sandboxed = program.slice(0, at);
      expect({ last: sandboxed.at(-1), folder: job.WorkingDirectory }).toEqual({ last: made.monad, folder: "/" });
      const where = newHome("monad-person-");
      writeFileSync(join(where, "secret"), "what nobody is to read\n");
      const called: string[] = [];
      const server = createServer((socket) => {
        called.push(socket.remoteAddress ?? "");
        socket.end();
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      // Another program of the person's, with a key in its environment, as monadd has those of its providers. It ends with the test, also
      // where that fails.
      await using other = Bun.spawn([made.monad, "-e", "setInterval(() => {}, 1000)"], { env: { BUN_BE_BUN: "1", KEY: "made-up" }, stdio: ["ignore", "ignore", "ignore"] });
      const env = { HOME: where, WHERE: realpathSync(where), PORT: String(port), OTHER: String(other.pid), LOG: join(home, "relay.log"), FREE: String(ownPort()), BUN_BE_BUN: "1" };
      const probe = async (command: string[]): Promise<string[]> => {
        const proc = Bun.spawn([...command, "-e", PROBE], { env, cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [out, err] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text()];
        rmSync(`/private/tmp/monad-relay-here-probe-${proc.pid}`, { force: true });
        // To ask the system itself Bun looks for a developer's tools first, and complains where it cannot.
        expect({ out, err }).toEqual({ out: expect.stringMatching(/^\[.*\]\n$/) as never, err: expect.stringMatching(/^(xcode-select: .*\n)?$/) as never });
        return JSON.parse(out);
      };
      const [rules, secret] = [readFileSync(join(home, "relay.sb"), "utf8"), () => existsSync(join(where, "new"))];
      expect({ did: await probe(inClean(sandboxed, env)), called, wrote: secret() }).toEqual({ did: [], called: [], wrote: false });
      expect(readFileSync(join(home, "relay.sb"), "utf8")).toBe(rules);
      // Each of them works without the sandbox, so it is the sandbox that keeps it from them.
      expect(await probe([made.monad])).toEqual(EVERYTHING);
      expect(called).toHaveLength(1);
      expect(pidAlive(pidOf(launchctl) as number)).toBe(true);
    });

    test("has a log of its own with the clock of this Mac, which only its person can read", async () => {
      const { home, install, own, mac } = alone();
      await install();
      const log = join(home, "relay.log");
      // Another program's word for it, because a test itself is in UTC.
      const hour = () => Bun.spawnSync(["/bin/date", "+%Y-%m-%d %H:"], { env: {} }).stdout.toString().trim();
      const hours = [hour()];
      await waitFor(() => readFileSync(log, "utf8").includes("\n"), "its first line");
      hours.push(hour());
      expect(hours).toContain(own.lastWord()?.slice(0, "2027-01-01 00:".length) as string);
      expect(readFileSync(log, "utf8")).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d {2}The relay listens on port \d+, for m-[0-9a-f]{32}\.\n$/);
      expect(statSync(log).mode & 0o777).toBe(0o600);
      await mac.remove([]);
      expect(existsSync(log)).toBe(false);
    });

    test("keeps its log small, also where monad's folder is a link, and launchd starts none whose program is gone", async () => {
      const link = join(newHome("monad-link-"), "monad");
      symlinkSync(newHome(), link);
      const { install, jobs, pid } = alone(undefined, link);
      expect((await install()).code).toBe(0);
      process.kill(pid() as number, "SIGKILL");
      await waitFor(() => !pidAlive(pid() as number), "its end");
      const log = join(link, "relay.log");
      truncateSync(log, LOG_MOST + 1);
      expect((await install()).code).toBe(0);
      await waitFor(() => statSync(log).size < LOG_MOST, "a log that begins anew");
      // Nobody is there then who could empty it, and launchd tries a job every ten seconds.
      expect(Bun.spawnSync(["/usr/bin/plutil", "-extract", "KeepAlive", "json", "-o", "-", join(jobs, `${RELAY_JOB}.plist`)]).stdout.toString()).toBe(JSON.stringify({ PathState: { [made.monad]: true } }).replaceAll("/", "\\/"));
    });

    test("its log stays small also where the relay does not see to that: no rules for the sandbox, and a program that writes without an end", async () => {
      const { home, install, jobs, pid } = alone();
      await install();
      const [job, log, rules] = [launchdJob(RELAY_JOB, jobs), join(home, "relay.log"), join(home, "relay.sb")];
      const from = async (size: number): Promise<number> => {
        await job.unload();
        truncateSync(log, size);
        expect((await job.load()).ok).toBe(true);
        await waitFor(() => !pidAlive(pid() as number), "its end");
        return statSync(log).size;
      };
      // Without them monad does not even start. launchd tries it every ten seconds all the same, and sandbox-exec complains each time.
      const aside = `${rules}.aside`;
      renameSync(rules, aside);
      const line = await from(0);
      expect(line).toBeGreaterThan(0);
      expect([await from(LOG_MOST), await from(LOG_MOST + 1)]).toEqual([LOG_MOST + line, line]);
      renameSync(aside, rules);
      // Who broke into the relay has the log open.
      const { ProgramArguments: program, ...rest } = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", job.path()]).stdout.toString());
      const writes = 'for (let i = 0; i < 100; i += 1) require("node:fs").writeSync(1, "x".repeat(65536))';
      writeFileSync(job.path(), plistText({ ...rest, ProgramArguments: [...inClean(program.slice(0, program.indexOf("relay")), { BUN_BE_BUN: "1" }), "-e", writes] }));
      expect(await from(0)).toBe(LOG_LIMIT);
    });

    test("has nothing in its environment that somebody gave to all of the person's programs", async () => {
      const { install, launchctl, pid } = alone();
      // As launchctl setenv does, which people use to give a key to programs with a window.
      writeFileSync(join(launchctl, "setenv"), JSON.stringify({ API_KEY: "made-up" }));
      expect((await install()).code).toBe(0);
      const shown = Bun.spawnSync(["/bin/ps", "-E", "-ww", "-o", "command=", "-p", String(pid())]).stdout.toString();
      const names = [...(shown.split(" --allow ")[1] as string).matchAll(/ (\w+)=/g)].map(([, name]) => name);
      // The last two are from sh.
      expect(names.toSorted()).toEqual(["HOME", "MONAD_APP_TEST", "PWD", "SHLVL"]);
    });

    test.each([
      ["its program is missing", "/nowhere/sandbox-exec", "its program sandbox-exec is missing"],
      ["it does not take the rules", "/bin/sh", "sandbox-exec: sandbox_apply: Operation not permitted"],
    ])("without which there is no relay: where %s, nothing is installed", async (_, program, why) => {
      const script = join(newHome("monad-programs-"), "no-sandbox.sh");
      writeFileSync(script, 'echo "$1: sandbox_apply: Operation not permitted" >&2; exit 71\n');
      process.env.MONAD_MAC_PROGRAMS = `${program} ${script}`;
      const { install, left, pid, told, answers } = alone();
      const { code, text } = await install();
      expect({ code, left: left(), pid: pid(), told, answers: await answers() }).toEqual({ code: 1, left: [], pid: undefined, told: [], answers: false });
      inOrder(text, "The relay is to run in Apple's sandbox", why, "monad relay install", "Nothing was installed.");
    });
  });

  test("a port that somebody has stays his, also where that is a relay that was started by hand", async () => {
    for (const [says, said] of [
      ["hello\n", "Another program on this Mac uses port"],
      ["AAECAwQFBgcICQoLDA0ODw\n", "which somebody started by hand. End that one where it runs, with Ctrl-C"],
    ] as const) {
      const { install, left, pid, port } = alone();
      await listensAt(port, says);
      const { code, text } = await install();
      expect({ code, left: left(), pid: pid() }).toEqual({ code: 1, left: [], pid: undefined });
      inOrder(text, said, "Nothing was installed.");
    }
    // The same once the relay is there and has lost the port: what answers then is not taken for it.
    const { install, pid, port, mac } = alone();
    expect((await install()).code).toBe(0);
    const job = mac.job();
    process.kill(pid() as number, "SIGKILL");
    await waitFor(() => !pidAlive(pid() as number), "its end");
    await listensAt(port, "AAECAwQFBgcICQoLDA0ODw\n");
    const { code, text } = await install();
    expect({ code, job: mac.job() }).toEqual({ code: 1, job });
    inOrder(text, "which somebody started by hand", "The relay is as it was before.");
  });

  test("what does not work leaves all as it was: launchd that takes no job, and a relay that does not answer", async () => {
    const { install, left, pid, port, launchctl, mac, answers } = alone();
    writeFileSync(join(launchctl, "refuses"), "Bootstrap failed: 125: Domain does not support specified action");
    const refused = await install();
    expect({ code: refused.code, left: left() }).toEqual({ code: 1, left: ["relay.log"] });
    inOrder(refused.text, "launchd did not take the relay (Bootstrap failed: 125", "Is somebody signed in at the screen of this Mac?");
    rmSync(join(launchctl, "refuses"));
    expect((await install()).code).toBe(0);
    const job = mac.job() as RelayJob;
    // Another port, on which the relay finds another program when it starts.
    const taken = ownPort();
    const server = createServer(() => {});
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(taken, "::1", resolve));
    const failed = await install({ port: taken });
    expect({ code: failed.code, job: mac.job() }).toEqual({ code: 1, job });
    await waitFor(() => answers(port), "the relay from before");
    expect(pidAlive(pid() as number)).toBe(true);
    inOrder(failed.text, `it does not answer at port ${taken}`, `The relay cannot run: port ${taken} is in use by another program`, "The relay is as it was before.");
  });

  test("launchctl's no is believed only once launchd was asked what it has: of a relay that goes on nobody says that it ended", async () => {
    const { install, run, mac, pid, launchctl, left, note, answers, told, port } = alone();
    await install();
    const [job, first, files] = [mac.job(), pid() as number, left()];
    writeFileSync(join(launchctl, "keeps"), "");
    // What runs has the names that it was started with, whatever is in its file.
    const allowed = await run(allowComputer, ["y"], { name: newKey().name });
    expect({ code: allowed.code, job: mac.job(), pid: pid(), answers: await answers() }).toEqual({ code: 1, job, pid: first, answers: true });
    inOrder(allowed.text, "launchd does not let go of the relay that runs now", "The relay is as it was before.");
    expect(allowed.text).not.toContain("On that computer, run");
    const before = told.length;
    const stays = await run(uninstallRelay, ["y"], { here: true });
    expect({ code: stays.code, pid: pid(), answers: await answers(), left: left(), note: note(), told: told.length }).toEqual({ code: 1, pid: first, answers: true, left: files, note: note(), told: before });
    inOrder(stays.text, `launchd does not let go of the relay. So everybody can still knock at port ${port}. Nothing was taken away. Run the same again.`, `${RELAY_JOB}.plist`, "restart this Mac");
    expect(stays.text).not.toMatch(/has ended|Nobody listens|calls no relay any more/);
    rmSync(join(launchctl, "keeps"));
    // And where launchd only took its time, all is as it should be.
    writeFileSync(join(launchctl, "late"), "");
    expect((await run(allowComputer, ["y"], { name: newKey().name })).code).toBe(0);
    expect({ pid: pidAlive(first), names: mac.job()?.names.length }).toEqual({ pid: false, names: 2 });

    // Where launchd took the one from before and takes no other, nobody listens, and that is said.
    writeFileSync(join(launchctl, "refuses"), "Bootstrap failed: 5: Input/output error");
    const down = await run(allowComputer, ["y"], { name: newKey().name });
    expect({ code: down.code, answers: await answers(), names: mac.job()?.names.length }).toEqual({ code: 1, answers: false, names: 2 });
    inOrder(down.text, "launchd did not take the relay (Bootstrap failed: 5", "No relay answers on this Mac now, so no phone gets through it.", "monad relay install --here starts it anew, and monad relay uninstall --here takes it away.");
    expect(down.text).not.toContain("as it was before");
    expect({ code: (await run(uninstallRelay, ["y"], { here: true })).code, left: left() }).toEqual({ code: 0, left: [] });
  });

  test("says that it ended only where nobody answers any more, whatever launchctl says, and changes nothing as root", async () => {
    const { install, run, mac, pid, launchctl, left, answers, told, port } = alone();
    await install();
    const [first, files, before] = [pid() as number, left(), told.length];
    const isAsBefore = async () => expect({ pid: pidOf(launchctl), answers: await answers(), left: left(), told: told.length }).toEqual({ pid: first, answers: true, left: files, told: before });
    writeFileSync(join(launchctl, "blind"), "");
    const blind = await run(uninstallRelay, ["y"], { here: true });
    expect(blind.code).toBe(1);
    await isAsBefore();
    inOrder(blind.text, `launchd says that it has no relay, and one answers at port ${port} all the same.`, "If you started that one by hand", `So everybody can still knock at port ${port}. Nothing was taken away. Run the same again.`, `${RELAY_JOB}.plist`, "restart this Mac");
    expect(blind.text).not.toMatch(/has ended|Nobody listens|calls no relay any more/);
    rmSync(join(launchctl, "blind"));

    // With sudo it would ask launchd for a job of root's, and take the files of the person's away.
    const asRoot = spyOn(process, "getuid").mockReturnValue(0);
    try {
      for (const [command, flags] of [[uninstallRelay, { here: true }], [installRelay, { here: true }], [allowComputer, { name: newKey().name, here: true }]] as const) {
        const { code, text, asked } = await run(command, [], flags);
        expect({ code, asked }).toEqual({ code: 1, asked: [] });
        expect(text).toEndWith("The relay on this Mac belongs to the person who is signed in, and not to root. Run the same without sudo.\nNothing was changed.\n");
      }
    } finally {
      asRoot.mockRestore();
    }
    await isAsBefore();
    expect(mac.job()?.names).toHaveLength(1);
    expect((await run(uninstallRelay, ["y"], { here: true })).code).toBe(0);
  });

  test("is none of a monad with its files somewhere else, which leaves launchd alone", async () => {
    const home = newHome();
    writeFileSync(join(home, "launchctl"), `touch "${join(home, "asked")}"`);
    process.env.MONAD_LAUNCHCTL_BIN = `/bin/sh ${join(home, "launchctl")}`;
    process.env.MONAD_HOME = home;
    expect({ has: await thisMac({ home }).hasJob(), asked: existsSync(join(home, "asked")) }).toEqual({ has: false, asked: false });
    expect({ has: await thisMac({ home, jobs: join(home, "jobs") }).hasJob(), asked: existsSync(join(home, "asked")) }).toEqual({ has: true, asked: true });
  });

  test("one that runs and whose files somebody took away is seen, renewed and ended all the same", async () => {
    const { install, run, pid, launchctl, left, answers, home, jobs, port } = alone();
    await install();
    const takeAway = () => {
      for (const path of [join(jobs, `${RELAY_JOB}.plist`), join(home, "relay.json"), join(home, "relay-here.json")]) {
        rmSync(path);
      }
    };
    takeAway();
    const first = pid();
    expect((await run(relayStatus)).text).toContain("On this Mac there is the job of a relay, and its file is gone or damaged, so monad cannot say where it listens. monad relay install --here writes it anew, and monad relay uninstall --here takes the relay away.");
    // What answers there is this one, and none that somebody started by hand.
    expect((await install()).code).toBe(0);
    expect({ isNew: pid() !== first, answers: await answers() }).toEqual({ isNew: true, answers: true });
    takeAway();
    const { code, text } = await run(uninstallRelay, ["y"]);
    expect({ code, pid: pidOf(launchctl), answers: await answers(port), left: left() }).toEqual({ code: 0, pid: undefined, answers: false, left: [] });
    inOrder(text, "This ends the relay on this Mac and takes its files away", "The relay on this Mac has ended, and nobody can knock there any more.");
  });

  test("can be ended without monadd and without a note that anybody can read, and monadd is told later", async () => {
    const { install, run, deps, mac, pid, left, told, note, address, port, home } = alone();
    await install();
    const before = note();
    const terminal = new FakeTerminal({ answers: ["y"] });
    const control = { ...deps().control, ways: async () => await Promise.reject(new Error("Unable to connect")) };
    expect(await uninstallRelay({ ...deps(terminal), mac, control }, { ...nothing, here: true })).toBe(1);
    expect({ pid: pid(), left: left(), note: note(), told }).toEqual({ pid: undefined, left: ["relay-here.json", "relay.json"], note: before, told: [address] });
    inOrder(
      terminal.output,
      "monadd does not answer (Unable to connect), so it hears of this later. The relay ends without it.",
      GO_ON,
      "The relay on this Mac has ended, and nobody can knock there any more.",
      `If port ${port} is open in your router, close it there.`,
      `monadd was not told, so it goes on calling the relay at ${address}, where nobody is. Once monadd runs again, run the same again: monad relay uninstall --here`,
    );
    const then = await run(uninstallRelay, ["y"], { here: true });
    expect({ code: then.code, left: left(), told }).toEqual({ code: 0, left: [], told: [address, null] });
    inOrder(then.text, "The job of the relay on this Mac is gone already.", "has monadd call it no more", "monadd calls no relay any more.");
    expect(then.text).not.toMatch(/nobody can knock|In your router/);

    await install();
    writeFileSync(join(home, "relay.json"), "{ broken");
    const damaged = await run(uninstallRelay, ["y"], { here: true });
    expect({ code: damaged.code, pid: pid(), left: left() }).toEqual({ code: 0, pid: undefined, left: ["relay.json"] });
    inOrder(damaged.text, "The relay on this Mac has ended", `${join(home, "relay.json")} is not what monad relay install wrote.`);
  });

  test("two other computers that are let in at the same moment both get their line, and a relay that was ended meanwhile does not come back", async () => {
    const { install, run, mac, pid } = alone();
    await install();
    const names = [newKey().name, newKey().name];
    expect((await Promise.all(names.map((name) => run(allowComputer, ["y"], { name })))).map(({ code }) => code)).toEqual([0, 0]);
    expect(mac.job()?.names.slice(1).toSorted()).toEqual(names.toSorted());
    const runs = Bun.spawnSync(["/bin/ps", "-ww", "-o", "command=", "-p", String(pid())]).stdout.toString();
    expect(names.filter((name) => !runs.includes(name))).toEqual([]);
    const ends = async () => {
      expect((await run(uninstallRelay, [], { here: true, yes: true })).code).toBe(0);
      return "y";
    };
    const late = await run(allowComputer, [ends], { name: newKey().name });
    expect({ code: late.code, pid: pid(), has: await mac.hasJob() }).toEqual({ code: 1, pid: undefined, has: false });
    expect(late.text).toContain("The relay on this Mac was ended in the meantime.");
  });
});

/** monad as a program, in a home of its own, with a made-up launchd and a monadd in test mode. */
function asProgram() {
  const launchctl = newHome("monad-launchctl-");
  launchctls.push(launchctl);
  const home = join(launchctl, "home");
  mkdirSync(home);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    MONAD_APP_TEST: "1",
    MONAD_LAUNCHCTL_BIN: launchctlIn(launchctl),
    MONAD_MAC_PROGRAMS: macPrograms(launchctl),
    MONAD_DAEMON_BIN: monaddInTestMode(home, launchctl),
    MONAD_TAILSCALE_BIN: "/usr/bin/false",
    MONAD_BACKEND_CMD: `${process.execPath} --version`,
  };
  const ends = async (...args: string[]) => {
    const proc = Bun.spawn([made.monad, ...args], { env, cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  };
  const run = async (...args: string[]) => {
    const { out, err, code } = await ends(...args);
    expect({ args, code, err }).toEqual({ args, code: 0, err: "" });
    return out;
  };
  /** In a terminal, where each of these is typed once what stands beside it was shown. */
  const typed = async (args: string[], keys: [seen: string, typed: string][]) => {
    let shown = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([made.monad, ...args], {
      env: { ...env, TERM: "xterm" },
      cwd: home,
      terminal: {
        cols: 200,
        rows: 50,
        data: (terminal, bytes) => {
          shown += decoder.decode(bytes, { stream: true });
          const [next] = keys;
          if (next && shown.includes(next[0])) {
            keys.shift();
            terminal.write(next[1]);
          }
        },
      },
    });
    return { code: await proc.exited, left: keys.length, shown };
  };
  return { launchctl, home, env, ends, run, typed, port: ownPort(), jobs: join(home, "Library", "LaunchAgents") };
}

test.if(isMac)("Ctrl-C behind the question for the port says what is there and how it goes away, also for who did not type --here", async () => {
  const { launchctl, typed, port } = asProgram();
  // An address for examples. Nobody calls it: no phone is paired, and monadd looks for this relay here first.
  writeFileSync(join(launchctl, "router"), "20:58:31.123  -1      203.0.113.5     0          0          0          0\n");
  writeFileSync(join(launchctl, "slow"), "");
  const { code, left, shown } = await typed(["relay", "install", "--port", String(port)], [
    ["1, 2, 3 or 4? ", "4\r"],
    ["Go on? [y/N] ", "y\r"],
    ["or Ctrl-C to go on later: ", "\r"],
    ["203.0.113.5 is a number from your provider", "\u0003"],
  ]);
  expect({ code, left, runs: pidAlive(pidOf(launchctl) as number) }).toEqual({ code: 130, left: 0, runs: true });
  inOrder(shown, "Stopped. To go on, run the same again. The relay runs on this Mac, open to everybody. To have nothing left of it, run monad relay uninstall --here.");
});

test.if(isMac)("a window that is closed while the relay starts anew leaves the person with a relay that runs", async () => {
  const { launchctl, run, ends, port, jobs } = asProgram();
  await run("relay", "install", "--here", "--yes", "--port", String(port), "--address", "::1");
  for (const [signal, code] of [["SIGHUP", 129], ["SIGTERM", 143]] as const) {
    // launchd let the one from before go, and has no other one yet.
    writeFileSync(join(launchctl, "signals"), signal);
    const { name } = newKey();
    expect((await ends("relay", "allow", name, "--here", "--yes")).code).toBe(code);
    rmSync(join(launchctl, "signals"));
    const pid = pidOf(launchctl);
    const runs = Bun.spawnSync(["/bin/ps", "-ww", "-o", "command=", "-p", String(pid)]).stdout.toString();
    expect({ hasIt: runs.includes(name), answers: (await askRelay(["127.0.0.1"], port, { forMs: 0 }))[0]?.why, files: readdirSync(jobs) }).toEqual({ hasIt: true, answers: undefined, files: [`${RELAY_JOB}.plist`] });
  }
  // What was to end ends whole too: with its file left behind it would be back at the next sign-in.
  writeFileSync(join(launchctl, "signals"), "SIGHUP");
  expect((await ends("relay", "uninstall", "--here", "--yes")).code).toBe(129);
  expect({ pid: pidOf(launchctl), files: readdirSync(jobs) }).toEqual({ pid: undefined, files: [] });
});

test.if(isMac)("as a program in a home of its own: what starts monadd by itself and the relay do not touch each other", async () => {
  const { launchctl, home, env, run, typed, port, jobs } = asProgram();
  const pids = () => [pidOf(launchctl, JOB), pidOf(launchctl)];
  const files = () => [JOB, RELAY_JOB].map((job) => existsSync(join(jobs, `${job}.plist`)));

  await run("daemon", "install");
  const [monadd] = pids();
  const out = await run("relay", "install", "--here", "--yes", "--port", String(port), "--address", "::1");
  inOrder(out, "The relay runs on this Mac", "This Mac's own firewall is on", `add ${made.monad} there`, "--yes counts as your word", "No phone is paired with this computer yet, and none pairs through a relay. Run monad device pair, with");
  expect(out).toContain("macOS cannot sign you in by itself while FileVault is on.");
  // It asks for the address and for nothing else, above all for no port.
  expect(readFileSync(join(launchctl, "asked"), "utf8")).toBe("dns-sd -X\n");
  const [, relay] = pids();
  expect({ monadd: pids()[0], files: files(), runs: [monadd, relay].map((pid) => pidAlive(pid as number)) }).toEqual({ monadd, files: [true, true], runs: [true, true] });

  // What is done to monadd leaves the relay alone.
  await run("daemon", "stop");
  expect({ monadd: pidAlive(monadd as number), relay: pidAlive(relay as number) }).toEqual({ monadd: false, relay: true });
  await run("daemon", "start");
  await run("daemon", "install");
  await run("daemon", "uninstall");
  expect({ files: files(), relay: pids()[1], runs: pidAlive(relay as number) }).toEqual({ files: [false, true], relay, runs: true });
  expect(await run("daemon", "status")).toStartWith("starts by itself: no ");

  // And the other way round.
  await run("daemon", "install");
  const [again] = pids();
  expect(await run("relay", "status")).toContain(`(pid ${relay}), for:`);
  await run("relay", "uninstall", "--here", "--yes");
  expect({ files: files(), pids: pids(), runs: pidAlive(again as number), relay: pidAlive(relay as number) }).toEqual({ files: [true, false], pids: [again, undefined], runs: true, relay: false });
  await run("daemon", "uninstall");
  await run("daemon", "stop");

  // In a terminal it asks. Ctrl-C while the relay starts is too early to end anything, and at the question it ends the command.
  const { shown, ...asked } = await typed(["relay", "install", "--here", "--port", String(port), "--address", "::1"], [
    ["Go on? [y/N] ", "y\r"],
    ["Starting the relay.", "\u0003"],
    ["or Ctrl-C to go on later: ", "\u0003"],
  ]);
  expect({ ...asked, files: files() }).toEqual({ code: 1, left: 0, files: [false, true] });
  const last = pids()[1] as number;
  expect(pidAlive(last)).toBe(true);
  expect(shown).toContain(`To go on from here, run: monad relay install --here --port ${port} --address ::1. To take it away: monad relay uninstall --here`);
  await run("relay", "install", "--here", "--yes", "--address", "::1");

  // With a monadd that does not start any more the relay can still be ended.
  await run("daemon", "stop");
  const broken = Bun.spawnSync([made.monad, "relay", "uninstall", "--here", "--yes"], { env: { ...env, MONAD_DAEMON_BIN: "/usr/bin/false" }, cwd: home });
  expect({ code: broken.exitCode, err: broken.stderr.toString(), files: files(), relay: pids()[1] }).toEqual({ code: 1, err: "", files: [false, false], relay: undefined });
  inOrder(broken.stdout.toString(), "monadd does not answer (", "The relay on this Mac has ended", "Once monadd runs again, run the same again");
});
