#!/usr/bin/env bun
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_PORT } from "@aaroncx/protocol";
import { bootDaemon, endDaemon, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { caller, computerAt, connectLine, JOINED, newKey } from "./fixtures/relay-ends.ts";

/**
 * `monad relay install` for real, and everything that comes after it (decision record 0023, "A server by one command"): the compiled monad,
 * the real script as root, systemd, ufw and npm's Bun, with this machine as the server. Only ssh is made up (fixtures/fake-ssh.ts): what it
 * would run on the server it runs here. So this changes the machine that it runs on, and is for CI, whose machines are thrown away. Each
 * limit of the service is looked at where Linux has it, in /proc, so none stands in the unit that was not seen to hold. The last relay comes
 * without ssh, by the start script for the order of a server ("A server without ssh").
 *
 *   bun apps/cli/test/relay-on-runner.ts <the compiled monad>
 */

const [monad] = process.argv.slice(2);
if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux" || !monad) {
  console.error("This installs a service on the machine that it runs on. It is for GitHub's Linux machines, and takes the path of monad.");
  process.exit(2);
}

const SERVICE = "monad-relay.service";
const UNIT = `/etc/systemd/system/${SERVICE}`;
const TARGET = "me@this-runner";
const [USUAL_PORT, SECOND_PORT, DENIED_PORT] = [443, 8443, 8444];
/** Some of GitHub's machines have a program of their own at 443 (`outbound-proxy`, 127.0.0.2). There it is another port that needs the right to it. */
const isTaken = (await Bun.$`ss -Hltn sport = :${USUAL_PORT}`.text()).trim() !== "";
const FIRST_PORT = isTaken ? 444 : USUAL_PORT;
const AT_FIRST_PORT = isTaken ? ["--port", String(FIRST_PORT)] : [];
/** What the start script takes, which nobody tells that the other one is taken. */
const PASTED_PORT = isTaken ? RELAY_PORT : USUAL_PORT;
/** What was in ufw before monad came, as on a server that somebody uses. */
const RULES_BEFORE = [`deny ${DENIED_PORT}/tcp comment 'not from outside'`, "allow 22/tcp", `allow ${SECOND_PORT}/tcp comment 'my own page'`];

const work = mkdtempSync(join(tmpdir(), "monad-on-this-machine-"));
const home = join(work, "home");
const sshState = join(work, "ssh");
mkdirSync(sshState);
writeFileSync(join(sshState, "host"), "127.0.0.1");
// The test mode is monadd's and monad's alone: it lets them take 127.0.0.1 for a server. The service on the server knows nothing of it.
const ENV = { HOME: home, MONAD_HOME: home, MONAD_APP_TEST: "1", MONAD_SSH_BIN: `${process.execPath} ${join(import.meta.dir, "fixtures", "fake-ssh.ts")} --state ${sshState}` };

/** Runs a program in front of whoever reads the log, and hands back what it said. */
async function run(args: string[], env: Record<string, string> = {}) {
  const program = Bun.spawn(args, { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text(), program.exited]);
  return { code, out, err };
}

/** As root, for a look. */
async function root(...args: string[]): Promise<string> {
  const { code, out, err } = await run(["sudo", "-n", ...args]);
  if (code !== 0) {
    throw new Error(`sudo ${args.join(" ")} ended with ${code}: ${err}`);
  }
  return out.trim();
}

function check(what: string, seen: unknown, wanted: unknown): void {
  if (!Bun.deepEquals(seen, wanted)) {
    throw new Error(`${what}\n  wanted: ${JSON.stringify(wanted)}\n  seen:   ${JSON.stringify(seen)}`);
  }
  console.log(`  ok: ${what}`);
}

async function relay(wanted: number, ...args: string[]): Promise<string> {
  console.log(`\n$ monad relay ${args.join(" ")}`);
  const { code, out, err } = await run([monad as string, "relay", ...args], ENV);
  console.log(out + err);
  check(`it ended with ${wanted}`, code, wanted);
  return out;
}

const property = async (name: string): Promise<string> => await root("systemctl", "show", SERVICE, "--value", "--property", name);
const ufwRules = async (): Promise<string[]> => (await root("ufw", "show", "added")).split("\n").filter((line) => line.startsWith("ufw ")).sort();

/**
 * Everything on this machine with the relay's name, and what listens at its ports. Not the empty folder that systemd makes for each such
 * service in memory: that of Ubuntu 22.04 leaves it there until the next restart. What systemd keeps of a service is four folders deep at
 * most (/etc/systemd/system/multi-user.target.wants), and all of GitHub's tools below that took the first look up to three minutes.
 */
async function traces(): Promise<{ files: string; loaded: string; listens: string }> {
  return {
    files: await root("sh", "-c", "find /opt /etc /run /var /usr /tmp /home -maxdepth 5 -xdev -name '*monad-relay*' -not -path '/home/runner/work/*' -not -path '/run/systemd/propagate/*' | sort"),
    loaded: await root("systemctl", "list-units", "--all", "--no-legend", "--plain", "monad-relay*"),
    listens: await root("sh", "-c", `ss -Hltn '( ${[...new Set([FIRST_PORT, SECOND_PORT, PASTED_PORT])].map((port) => `sport = :${port}`).join(" or ")} )'`),
  };
}

/** The address of this machine in its network: that the relay is not only on loopback. */
const outside = (): string => {
  const found = Object.values(networkInterfaces()).flatMap((list) => list ?? []).find(({ family, internal }) => family === "IPv4" && !internal);
  return found?.address ?? "127.0.0.1";
};

async function answersAt(port: number): Promise<void> {
  const addresses = [...new Set(["127.0.0.1", outside()])];
  check(`monad's relay answers at port ${port} of ${addresses.join(" and ")}`, await askRelay(addresses, port, { forMs: 30_000 }), addresses.map((address) => ({ address })));
}

/** What systemd was told, as Linux has it for the process that runs. */
async function limits(port: number): Promise<void> {
  const pid = await property("MainPID");
  const status = Object.fromEntries((await root("cat", `/proc/${pid}/status`)).split("\n").map((line) => line.split(/:\s+/) as [string, string]));
  check("it is not root", status.Uid?.split("\t").includes("0"), false);
  // Bit 10 is CAP_NET_BIND_SERVICE.
  const right = port < 1024 ? "0000000000000400" : "0000000000000000";
  check("it has the right to its port where that needs one, and no other", [status.CapPrm, status.CapEff, status.CapBnd, status.CapAmb], [right, right, right, right]);
  check("it cannot get more rights, and its calls for other kinds of connections are turned away", [status.NoNewPrivs, status.Seccomp], ["1", "2"]);
  check("its memory has a limit", await root("cat", `/sys/fs/cgroup/system.slice/${SERVICE}/memory.max`), String(256 * 1024 * 1024));
  // In its own view of the disk, even root may not write there.
  const within = async (command: string): Promise<string> => (await run(["sudo", "-n", "nsenter", "--target", pid, "--mount", "sh", "-c", command])).out.trim();
  check("it sees nobody's home", await within("ls -A /home /root | grep -v ':$' | grep ."), "");
  check("it can write nowhere that lasts", await within("for each in /opt/monad-relay /etc /usr /var/lib; do touch $each/monad-was-here 2>/dev/null && echo $each; done"), "");
  const memory = Number(/\d+/.exec(status.VmHWM ?? "")?.[0]);
  console.log(`  it needed ${Math.round(memory / 1024)} MB at most so far`);
}

/** A computer and a phone that meet there, and a megabyte that goes through. */
async function joins(port: number, key: ReturnType<typeof newKey>): Promise<void> {
  const computer = await computerAt(port, key);
  const phone = caller(port, connectLine(key.name));
  await waitFor(() => computer.numbers().length === 1, "the phone's number");
  const end = caller(port, `DIAL ${computer.numbers()[0]}\n`);
  await waitFor(() => phone.text === JOINED, "the relay's 200");
  end.socket.write(Buffer.alloc(1024 * 1024, "a"));
  await waitFor(() => phone.size === JOINED.length + 1024 * 1024, "the megabyte");
  console.log("  ok: a phone and a computer meet there, and a megabyte arrives");
  for (const { socket } of [phone, end, computer.line]) {
    socket.destroy();
  }
}

/**
 * Where npm does not answer, the start script tries for five minutes by itself, and that long has the whole step of CI. GitHub would end it
 * before anything of what the script said was in the log. So it is ended here first, and then it takes back what it did, as after any TERM.
 */
const START_S = 100;

/** Runs the start script as cloud-init does on a server that starts for the first time: as root, with no environment, no terminal and no input. */
async function startsWith(script: string): Promise<string> {
  const path = join(work, "part-001");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  console.log(`\n# ${path}, as root, with an empty environment`);
  const { code, out, err } = await run(["sudo", "-n", "timeout", "--kill-after=20", String(START_S), "env", "-i", "/bin/sh", "-c", 'exec "$0" <&-', path]);
  console.log(out + err);
  // 124 is what timeout says where it had to end it.
  check(`it ended with 0, and by itself within ${START_S} seconds`, code, 0);
  return out;
}

async function everything(daemon: TestDaemon, hasUfw: boolean): Promise<void> {
  const before = await traces();
  const rules = hasUfw ? await ufwRules() : [];
  check("nothing of monad's relay is here yet", before.loaded + before.listens, "");

  if (isTaken) {
    check(`where another program has port ${USUAL_PORT}, it would take the relay's own`, (await relay(1, "install", TARGET)).includes(`at port ${RELAY_PORT}`), true);
    await relay(1, "install", TARGET, "--port", String(USUAL_PORT), "--yes");
    check("where somebody wants that port all the same, nothing is changed", [hasUfw ? await ufwRules() : [], await traces()], [rules, before]);
  }

  const asked = await relay(1, "install", TARGET, ...AT_FIRST_PORT);
  check("without a yes it only says what it would do", [asked.includes(`at port ${FIRST_PORT}`), await traces()], [true, before]);

  if (hasUfw) {
    check("ufw has the rules that this test gave it", rules, RULES_BEFORE.map((rule) => `ufw ${rule}`).sort());
    await relay(1, "install", TARGET, "--port", String(DENIED_PORT), "--yes");
    check("where somebody closed the port in ufw, nothing is changed", [await ufwRules(), await traces()], [rules, before]);
  }

  // GitHub's machine lets everybody write there, by rules that each new folder in it gets too. No usual server does, so it is made like one.
  if (/^d.......w|^d.........\+/.test(await root("ls", "-ld", "/opt"))) {
    await relay(1, "install", TARGET, ...AT_FIRST_PORT, "--yes");
    check("where others can write into /opt, nothing is changed", [hasUfw ? await ufwRules() : [], await traces()], [rules, before]);
    await root("setfacl", "--remove-all", "--remove-default", "/opt");
    await root("chmod", "755", "/opt");
  }

  const installed = await relay(0, "install", TARGET, ...AT_FIRST_PORT, "--yes");
  check("it says where the relay is", installed.includes(`The relay runs, and this computer reaches it at 127.0.0.1:${FIRST_PORT}.`), true);
  await answersAt(FIRST_PORT);
  await limits(FIRST_PORT);
  check("it starts with the machine", (await run(["systemctl", "is-enabled", SERVICE])).out.trim(), "enabled");
  if (hasUfw) {
    check("ufw lets it in, by a rule that says whose it is", await ufwRules(), [...rules, `ufw allow ${FIRST_PORT}/tcp comment 'monad relay'`].sort());
  }

  console.log("\nThe service is started anew.");
  await root("systemctl", "restart", SERVICE);
  await answersAt(FIRST_PORT);

  console.log("\nThe relay is killed, and comes back by itself.");
  const pid = await property("MainPID");
  await root("kill", "-9", pid);
  await waitFor(async () => !["0", pid].includes(await property("MainPID")), "another process of the relay", 30_000);
  await answersAt(FIRST_PORT);
  await relay(0, "status", TARGET);

  const key = newKey();
  await relay(0, "allow", key.name, "--yes");
  await joins(FIRST_PORT, key);

  const again = await relay(0, "install", TARGET, "--port", String(SECOND_PORT), "--yes");
  check("an update does not fetch Bun again", again.includes("Fetching"), false);
  await answersAt(SECOND_PORT);
  await joins(SECOND_PORT, key);
  await limits(SECOND_PORT);
  check("nobody answers at the port before", (await askRelay(["127.0.0.1"], FIRST_PORT, { forMs: 0 }))[0]?.why, "it takes no connection (ECONNREFUSED)");
  if (hasUfw) {
    check("ufw lets the old port in no more, and the rule that somebody else made for the new one is as it was", await ufwRules(), rules);
  }

  const takeOff = async (...target: string[]): Promise<void> => {
    await relay(0, "uninstall", ...target, "--all", "--yes");
    // systemd forgets a unit a moment after its file is gone.
    await waitFor(async () => Bun.deepEquals(await traces(), before), "nothing to be left", 10_000).catch(() => {});
    check("nothing of it is left", await traces(), before);
    if (hasUfw) {
      check("ufw has its rules of before", await ufwRules(), rules);
    }
  };
  await takeOff();

  const pasted = await run([monad as string, "relay", "install", "--paste", "--allow", key.name], ENV);
  console.log(`\n$ monad relay install --paste --allow ${key.name}\n${pasted.err}`);
  check("what it prints fits into the field of every provider", [pasted.code, pasted.out.startsWith("#!/bin/sh\n"), pasted.out.length < 16 * 1024], [0, true, true]);
  await startsWith(pasted.out);
  check("run once more, it does not fetch Bun again", (await startsWith(pasted.out)).includes("Fetching"), false);
  await answersAt(PASTED_PORT);
  await limits(PASTED_PORT);
  await joins(PASTED_PORT, key);
  if (hasUfw) {
    check("ufw lets it in as well", await ufwRules(), [...rules, `ufw allow ${PASTED_PORT}/tcp comment 'monad relay'`].sort());
  }
  const found = await relay(0, "install", "--address", "127.0.0.1", "--yes");
  check("the command finds it by the address alone, and its port by itself", found.includes(`The relay runs, and this computer reaches it at 127.0.0.1:${PASTED_PORT}.`), true);
  await relay(0, "status");
  await relay(1, "uninstall", "--yes");

  // From here on with ssh, for which that relay is monad's own like any other.
  await relay(0, "status", TARGET);
  console.log("\nSomebody removes the service's file by hand, and the relay goes on without it.");
  await root("rm", UNIT);
  await root("systemctl", "daemon-reload");
  await answersAt(PASTED_PORT);
  await takeOff(TARGET);
  const ways = (await (await fetch(`http://127.0.0.1:${daemon.port}/v1/app/ways`, { headers: { Authorization: `Bearer ${daemon.token}` } })).json()) as { relay?: unknown };
  check("monadd calls no relay", ways.relay, undefined);
  await relay(1, "status", TARGET);
}

/** For whoever has to find out from the log alone. */
async function whatIsThere(): Promise<void> {
  for (const command of [
    `systemctl status --no-pager --full ${SERVICE}`,
    `journalctl --no-pager --lines=60 --unit=${SERVICE}`,
    `cat ${UNIT}`,
    "ls -la /opt/monad-relay",
    "ss -Hltnp",
    "ufw status verbose",
    `cat ${join(sshState, "ssh-calls")}`,
  ]) {
    const { out, err } = await run(["sudo", "-n", "sh", "-c", command]);
    console.log(`\n# ${command}\n${out}${err}`);
  }
}

let code = 1;
const hasUfw = (await run(["sudo", "-n", "sh", "-c", "command -v ufw"])).code === 0;
if (hasUfw) {
  // On, as on a server whose owner was careful. ssh's port is among its rules, and this is the last step of its job.
  for (const rule of RULES_BEFORE) {
    await root("sh", "-c", `ufw ${rule}`);
  }
  await root("ufw", "--force", "enable");
} else {
  console.log("::warning::This machine has no ufw, so what monad does with a firewall was not tried here.");
}
const daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
try {
  await everything(daemon, hasUfw);
  console.log("\nAll of it held.");
  code = 0;
} catch (error) {
  console.log(`\n::error::${(error as Error).message.split("\n")[0]}\n${(error as Error).stack}`);
  await whatIsThere();
} finally {
  await endDaemon(daemon);
  if (hasUfw) {
    await root("ufw", "--force", "disable");
  }
}
process.exit(code);
