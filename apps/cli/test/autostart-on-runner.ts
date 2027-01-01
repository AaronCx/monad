#!/usr/bin/env bun
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { waitFor } from "../../daemon/test/helpers.ts";
import { opensWindow, taskText } from "../src/windows-task.ts";

/**
 * `monad daemon install` for real, with the Task Scheduler of this Windows or the systemd of this Linux (decision record 0022), and the
 * compiled programs. The tests beside it have stand-ins for both. It works on the account that runs it, in its usual ~/.monad and with the
 * usual ports, so it is for CI, whose machines are thrown away.
 *
 *   bun apps/cli/test/autostart-on-runner.ts <the compiled monad> <the compiled monadd>
 *
 * It cannot sign out and in again, and cannot see a screen: the trigger of the sign-in is only read back, and whether a window comes up is
 * asked of Windows.
 */

const [monad, monadd] = process.argv.slice(2);
const isWindows = process.platform === "win32";
const state = join(homedir(), ".monad");
if (process.env.GITHUB_ACTIONS !== "true" || !(isWindows || process.platform === "linux") || !monad || !monadd || existsSync(state)) {
  console.error("This has monadd start by itself in the account that runs it. It is for GitHub's Windows and Linux machines, where no ~/.monad is yet, and takes the paths of monad and monadd.");
  process.exit(2);
}

/** By its whole name, as a program knows its own path: TEMP on GitHub's Windows has a short one in it (C:\Users\RUNNER~1). */
const work = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-by-itself-")));
/** Everything that a path may have in it on this system, and that somebody has to escape. */
const bin = join(work, isWindows ? "my 'best' & 100% $HOME programs ü 中" : `my "best" & 'other' 100% $HOME $$ %h back\\slash programs ü 中`);
const own = (name: string) => join(bin, isWindows ? `${name}.exe` : name);

interface Ran {
  code: number;
  out: string;
  err: string;
}

const text = (bytes: ArrayBuffer): string => {
  const head = new Uint8Array(bytes);
  return new TextDecoder(head[1] === 0 || (head[0] === 0xff && head[1] === 0xfe) ? "utf-16" : "utf-8").decode(bytes);
};

/** Runs a program, and hands back what it said. */
async function run(args: string[], more: Record<string, string | undefined> = {}): Promise<Ran> {
  const program = Bun.spawn(args, { cwd: work, env: { ...process.env, ...more }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(program.stdout).arrayBuffer(), new Response(program.stderr).arrayBuffer(), program.exited]);
  return { code, out: text(out).replaceAll("\r\n", "\n"), err: text(err).replaceAll("\r\n", "\n") };
}

function check(what: string, seen: unknown, wanted: unknown): void {
  if (!Bun.deepEquals(seen, wanted)) {
    throw new Error(`${what}\n  wanted: ${JSON.stringify(wanted)}\n  seen:   ${JSON.stringify(seen)}`);
  }
  console.log(`  ok: ${what}`);
}

/** `monad daemon ...`, in front of whoever reads the log. */
async function daemon(command: string, wanted = 0, more: Record<string, string | undefined> = {}): Promise<Ran> {
  console.log(`\n$ monad daemon ${command}`);
  const ran = await run([own("monad"), "daemon", command], more);
  console.log(ran.out + ran.err);
  check(`it ended with ${wanted}`, ran.code, wanted);
  return ran;
}

const served = (): number | undefined => {
  try {
    return JSON.parse(readFileSync(join(state, "monadd.json"), "utf8")).pid;
  } catch {
    return undefined;
  }
};
const runs = (pid: number | undefined): boolean => {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
};
const isGone = async (pid: number | undefined) => await waitFor(() => !runs(pid), `the end of ${pid}`, 30_000);
const another = async (than: number, forMs: number) => await waitFor(() => served() !== than && runs(served()), "another monadd", forMs);
/** monadd as somebody starts it who knows nothing of the rest. */
async function byHand(): Promise<number> {
  const program = Bun.spawn([own("monadd"), "--foreground"], { cwd: work, stdio: ["ignore", "ignore", "ignore"] });
  await waitFor(() => served() === program.pid, "the monadd that was started by hand", 30_000);
  return program.pid;
}

const powershell = async (script: string): Promise<string> => {
  const { code, out, err } = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`]);
  if (code !== 0) {
    throw new Error(`PowerShell ended with ${code}: ${err}\n${script}`);
  }
  return out.trim();
};

async function onWindows(): Promise<void> {
  // Git brings a whoami of its own, which comes first in some shells and knows nothing of this.
  const { out: account } = await run([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), "/user", "/fo", "csv", "/nh"]);
  const sid = account.match(/S-1-[\d-]+/)?.[0] as string;
  check("this account has a number", sid !== undefined, true);
  const name = `monadd-${sid}`;
  const schtasks = async (...args: string[]) => await run(["schtasks", ...args]);
  const xml = async () => (await schtasks("/query", "/tn", name, "/xml")).out;
  const isOn = async () => !/<Enabled>false<\/Enabled>/.test((await xml()).match(/<Settings>[\s\S]*<\/Settings>/)?.[0] ?? "<Enabled>false</Enabled>");
  const lastResult = async () => Number(await powershell(`(Get-ScheduledTaskInfo -TaskName '${name}').LastTaskResult`));
  /** The value of monad's in the list of what starts at a sign-in. Not by way of reg, which has no letters such as these where its output goes into a pipe. */
  const listed = async () => (await powershell("(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).monadd")) || undefined;
  /** The programs of this folder that run now. */
  const ours = async () => JSON.parse((await powershell(`ConvertTo-Json @(Get-CimInstance Win32_Process -Filter "Name='monadd.exe'" | Select-Object ProcessId, ParentProcessId, CommandLine, Priority, SessionId)`)) || "[]") as Array<{ ProcessId: number; ParentProcessId: number; CommandLine: string; Priority: number; SessionId: number }>;

  check("monadd is a program without a console, and monad is one with", [opensWindow(own("monadd")), opensWindow(own("monad"))], [false, true]);
  console.log((await run(["query", "session"])).out);

  const { out } = await daemon("install");
  check("Windows started it itself, because this account is signed in", out.includes("Windows started nothing now"), false);
  const task = await xml();
  console.log(task);
  for (const [what, is] of Object.entries({
    "it starts at the sign-in of this account": /<LogonTrigger>[\s\S]*<UserId>[\s\S]*<\/LogonTrigger>/,
    "and every five minutes": /<TimeTrigger>[\s\S]*<Interval>PT5M<\/Interval>[\s\S]*<\/TimeTrigger>/,
    "a second one is not started": /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/,
    "also on battery": /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>[\s\S]*<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/,
    "without an end": /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/,
    "with no password": /<LogonType>InteractiveToken<\/LogonType>/,
  })) {
    check(what, is.test(task), true);
  }
  check("with no more rights than others", /HighestAvailable/.test(task), false);

  const first = served() as number;
  const both = await ours();
  const inner = both.find(({ ProcessId }) => ProcessId === first);
  const outer = both.find(({ ProcessId }) => ProcessId === inner?.ParentProcessId);
  check("monadd runs under the program that Windows started", [both.length, outer?.CommandLine.endsWith("--by-itself")], [2, true]);
  check("none of them is slowed down", both.map(({ Priority }) => Priority), [8, 8]);
  check("they are where this account is signed in, and not among the services", both.some(({ SessionId }) => SessionId === 0), false);
  const windows = `ConvertTo-Json @(${both.map(({ ProcessId }) => `(Get-Process -Id ${ProcessId}).MainWindowHandle.ToInt64()`).join(", ")})`;
  check("none of them has a window", JSON.parse(await powershell(windows)), [0, 0]);
  const consoles = await powershell(`@(Get-CimInstance Win32_Process -Filter "Name='conhost.exe'" | Where-Object { $_.ParentProcessId -in ${both.map(({ ProcessId }) => ProcessId).join(",")} }).Count`);
  check("or a console", consoles, "0");
  check("status says so", (await daemon("status")).out.startsWith("starts by itself: yes\n"), true);

  await schtasks("/run", "/tn", name);
  await Bun.sleep(3_000);
  check("what comes every five minutes finds it at work", [served(), (await ours()).length], [first, 2]);

  await daemon("stop");
  check("a stop switches the task off", [await isOn(), await ours()], [false, []]);
  await daemon("status");
  await daemon("start");
  const second = served() as number;
  check("a start switches it on again, and Windows starts monadd", [await isOn(), (await ours()).length], [true, 2]);

  console.log("\nmonadd is killed, and the task is made to come every minute for this, and not every five.");
  const faster = join(work, "faster.xml");
  writeFileSync(faster, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskText(own("monadd"), sid).replace("PT5M", "PT1M"), "utf16le")]));
  process.kill(second, "SIGKILL");
  await isGone(second);
  await waitFor(async () => (await ours()).length === 0, "the end of the program around it", 30_000);
  console.log(`  the task is shown as ended with ${await lastResult()}`);
  check("Windows takes the task with another time", (await schtasks("/create", "/tn", name, "/xml", faster, "/f")).code, 0);
  await another(second, 130_000);
  console.log(`  ok: monadd is there again (pid ${served()})`);

  await daemon("stop");
  const hand = await byHand();
  await daemon("start"); // It finds that one, and has the task start monadd again from now on.
  check("the task is on again", await isOn(), true);
  await schtasks("/run", "/tn", name);
  await Bun.sleep(3_000);
  await waitFor(async () => (await ours()).length === 1, "the end of what the task started", 30_000);
  check("beside a monadd of somebody's the task ends, and is not shown as failed", [served(), await lastResult()], [hand, 0]);

  await daemon("install");
  check("installed again it is the only one", [runs(hand), (await ours()).length, /PT5M/.test(await xml())], [false, 2, true]);
  await daemon("uninstall");
  const nothing = async () => [(await schtasks("/query", "/tn", name)).code, await listed(), existsSync(join(state, "by-itself.json")), await ours()];
  check("nothing of it is left", await nothing(), [1, undefined, false, []]);

  console.log("\nWindows does not take the task: that part is made up, and the list of what starts at a sign-in is the real one.");
  const refusing = join(work, "refusing.ts");
  writeFileSync(
    refusing,
    `const [program, ...args] = process.argv.slice(2);
if (program === "schtasks") { console.error("made up: access is denied"); process.exit(1); }
process.exit(Bun.spawnSync([process.env.SystemRoot + "\\\\System32\\\\" + program + ".exe", ...args], { stdio: ["ignore", "inherit", "inherit"] }).exitCode);\n`,
  );
  const refused = { MONAD_WINDOWS_PROGRAMS: `${process.execPath} ${refusing}` };
  await daemon("install", 0, refused);
  const line = await listed();
  check("monadd is in that list", line, `"${own("monadd")}" --by-itself`);
  await daemon("status", 0, refused);
  const signIn = () => Bun.spawn(["cmd.exe", "/d", "/s", "/c", `"${line}"`], { cwd: work, windowsVerbatimArguments: true, stdio: ["ignore", "ignore", "ignore"] });
  await daemon("stop", 0, refused);
  await signIn().exited;
  await Bun.sleep(3_000);
  check("after a stop the line of that list starts nothing", [served(), await ours()], [undefined, []]);
  await daemon("start", 0, refused);
  const third = served() as number;
  process.kill(third, "SIGKILL");
  await isGone(third);
  const cmd = signIn();
  await another(third, 30_000);
  console.log("  ok: after a crash it starts monadd");
  await daemon("uninstall", 0, refused);
  await cmd.exited;
  check("nothing of it is left", await nothing(), [1, undefined, false, []]);

  await asNobodySpecial();
}

/**
 * Whether Windows takes such a task from an account that is no administrator, as most people's programs are: this one is. Nothing hangs on
 * the answer, because monadd then goes into the list of what starts at a sign-in. So it is only said.
 */
async function asNobodySpecial(): Promise<void> {
  console.log("\nThe same task from an account that is no administrator");
  const shared = join(process.env.PUBLIC ?? "C:\\Users\\Public", "monad-task.xml");
  const sid = await powershell(
    `$p = ConvertTo-SecureString '${crypto.randomUUID()}aA1!' -AsPlainText -Force; New-LocalUser monad-plain -Password $p | Out-Null; Add-LocalGroupMember -SID S-1-5-32-545 -Member monad-plain -ErrorAction SilentlyContinue; New-Object Management.Automation.PSCredential("$env:COMPUTERNAME\\monad-plain", $p) | Export-Clixml '${join(work, "plain.xml").replaceAll("'", "''")}'; (Get-LocalUser monad-plain).SID.Value`,
  );
  writeFileSync(shared, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskText(own("monadd"), sid), "utf16le")]));
  for (const words of [`/create /tn monadd-${sid} /xml ${shared} /f`, `/query /tn monadd-${sid}`, `/change /tn monadd-${sid} /disable`, `/delete /tn monadd-${sid} /f`]) {
    const said = await powershell(
      `$c = Import-Clixml '${join(work, "plain.xml").replaceAll("'", "''")}'; $o = '${join(work, "plain.txt")}'; $e = '${join(work, "plain-err.txt")}'; $r = Start-Process schtasks.exe -ArgumentList '${words}' -Credential $c -WorkingDirectory C:\\ -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $o -RedirectStandardError $e; "$($r.ExitCode) $(Get-Content $o -Raw) $(Get-Content $e -Raw)"`,
    ).catch((error: Error) => `it could not be tried: ${error.message}`);
    console.log(`  schtasks ${words}\n    ${said.trim().replace(/\s+/g, " ")}`);
    if (!said.startsWith("0 ")) {
      console.log(`::warning::An account without an administrator's rights: schtasks ${words.split(" ")[0]} did not work.`);
    }
  }
  rmSync(shared, { force: true });
}

async function onLinux(): Promise<void> {
  const uid = process.getuid?.();
  const unit = join(homedir(), ".config", "systemd", "user", "monadd.service");
  const wants = join(dirname(unit), "default.target.wants", "monadd.service");
  const hasLink = () => lstatSync(wants, { throwIfNoEntry: false }) !== undefined; // Also one that leads nowhere.
  /** As monad finds the systemd of an account, where nothing in the environment leads to it. */
  const outside = { XDG_RUNTIME_DIR: undefined, DBUS_SESSION_BUS_ADDRESS: undefined };
  const systemctl = async (...args: string[]) => await run(["systemctl", "--user", ...args], { ...outside, XDG_RUNTIME_DIR: `/run/user/${uid}` });
  const answers = async () => (await systemctl("show-environment")).code === 0;
  const property = async (name: string) => (await systemctl("show", "monadd.service", "--value", "--property", name)).out.trim();
  const lingers = async () => (await run(["loginctl", "show-user", String(uid), "--property=Linger"])).out.trim() === "Linger=yes";
  console.log((await run(["systemctl", "--version"])).out);

  // The runner is a service, and no sign-in. Whether its account has a systemd all the same is a matter of the image.
  if (await answers()) {
    console.log("::warning::This account has a systemd of its own already, so what monad says without one was not tried here.");
  } else {
    const { err } = await daemon("install", 1, outside);
    const command = err.match(/sudo loginctl enable-linger "\$\(id -un\)"/)?.[0];
    check("without a systemd for the account it says what to run, and changes nothing", [command !== undefined, existsSync(unit), existsSync(state)], [true, false, false]);
    check("and that works", (await run(["sh", "-c", command as string])).code, 0);
    await waitFor(answers, "the systemd of this account", 30_000);
  }
  if (!(await lingers())) {
    check("this account lingers from now on", (await run(["sh", "-c", 'sudo -n loginctl enable-linger "$(id -un)"'])).code, 0);
  }

  await daemon("install", 0, outside);
  const first = served() as number;
  check("systemd started it, out of a folder with such a name", [Number(await property("MainPID")), readlinkSync(`/proc/${first}/exe`)], [first, own("monadd")]);
  const verified = await run(["systemd-analyze", "--user", "verify", unit], { XDG_RUNTIME_DIR: `/run/user/${uid}` });
  console.log(verified.out + verified.err); // Of other units of this machine too.
  check("systemd finds nothing wrong with the unit", (verified.out + verified.err).split("\n").filter((line) => line.includes("monadd")), []);
  check("it has taken what stands there", await Promise.all(["Restart", "KillMode", "OOMPolicy", "UnitFileState"].map(property)), ["on-failure", "mixed", "continue", "enabled"]);
  check("its log is where it always is", readFileSync(join(state, "monadd.log"), "utf8").includes("listening on http://127.0.0.1:"), true);
  const environment = readFileSync(`/proc/${first}/environ`, "utf8").split("\0");
  check("it has the PATH of whoever installed it, and nothing else of this terminal", [environment.some((each) => each === `PATH=${[...new Set(process.env.PATH?.split(":"))].filter((each) => each.startsWith("/")).join(":")}`), environment.some((each) => each.startsWith("GITHUB_"))], [true, false]);
  check("status says so", (await daemon("status")).out.startsWith("starts by itself: yes\n"), true);

  console.log("\nmonadd is killed, and comes back by itself.");
  process.kill(first, "SIGKILL");
  await another(first, 60_000);
  check("it is systemd's again", Number(await property("MainPID")), served());

  await daemon("stop");
  await Bun.sleep(13_000); // Longer than systemd waits before it starts one again.
  check("a stop is a stop", [await property("ActiveState"), served()], ["inactive", undefined]);
  await daemon("status");
  await daemon("start");
  check("a start is systemd's", Number(await property("MainPID")), served());

  await daemon("stop");
  const hand = await byHand();
  await systemctl("start", "monadd.service");
  await waitFor(async () => (await property("ActiveState")) === "inactive", "the end of the second one", 30_000);
  check("beside a monadd of somebody's the service ends, and is not shown as failed", [served(), await property("Result"), await property("ExecMainStatus")], [hand, "success", "0"]);

  await daemon("install");
  check("installed again it is the only one", [runs(hand), Number(await property("MainPID"))], [false, served()]);
  const last = served();
  await daemon("uninstall");
  check("nothing of it is left", [runs(last), existsSync(unit), hasLink(), await property("LoadState")], [false, false, false, "not-found"]);

  console.log("\nThe same from where systemd does not answer, as after su.");
  await daemon("install");
  const kept = served();
  check("systemd has a link to it", hasLink(), true);
  const { out } = await daemon("uninstall", 0, { ...outside, XDG_RUNTIME_DIR: work });
  check("nothing of it is left either, and it says what systemd does not know", [out.includes("systemd did not answer here"), runs(kept), existsSync(unit), hasLink()], [true, false, false, false]);
  check("which it does once it reads its files again", [(await systemctl("daemon-reload")).code, await property("LoadState")], [0, "not-found"]);
  check("what the person switched on for the account stays", await lingers(), true);
}

/** For whoever has to find out from the log alone. */
async function whatIsThere(): Promise<void> {
  const look = isWindows
    ? [["powershell.exe", "-NoProfile", "-Command", "Get-ScheduledTask -TaskName 'monadd*' | Get-ScheduledTaskInfo | Format-List"], ["tasklist", "/v", "/fi", "imagename eq monadd.exe"]]
    : [["systemctl", "--user", "status", "--no-pager", "--full", "monadd.service"], ["sudo", "-n", "journalctl", "--no-pager", "--lines=60"]];
  for (const command of look) {
    const { out, err } = await run(command, isWindows ? {} : { XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` });
    console.log(`\n# ${command.join(" ")}\n${out}${err}`);
  }
  for (const name of ["by-itself.json", "monadd.json", "monadd.log"]) {
    const path = join(state, name);
    console.log(`\n# ${path}\n${existsSync(path) ? readFileSync(path, "utf8") : "is not there"}`);
  }
}

let code = 1;
mkdirSync(bin);
copyFileSync(monad, own("monad"));
copyFileSync(monadd, own("monadd"));
try {
  await (isWindows ? onWindows() : onLinux());
  console.log("\nAll of it held.");
  code = 0;
} catch (error) {
  console.log(`\n::error::${(error as Error).message.split("\n")[0]}\n${(error as Error).stack}`);
  await whatIsThere();
}
await run([own("monad"), "daemon", "uninstall"]);
await run([own("monad"), "daemon", "stop"]);
process.exit(code);
