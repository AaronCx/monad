#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * A stand-in for launchctl, run as `<bun> fake-launchctl.ts --state <dir> <launchctl's args>` (MONAD_LAUNCHCTL_BIN can hold that
 * command line), for tests of what is asked and said around a job. It tells launchd nothing: it starts the program of the job
 * itself once, in the HOME that it has, with the job's limit for files, and keeps its pid in <dir>, for each job in a file of its
 * own. A file `setenv` there has what somebody told launchd with launchctl setenv, which every job gets. A file `refuses` has it
 * take none, in the words of that file, and a file `keeps` has it let none go. With `late` it lets one go and says no all the same,
 * as launchctl does where launchd is still at it. With `blind` it does not find the job that it has, as where it looks in the jobs of
 * another user. Once it let one go, it sends whoever called it the signal that a file `signals` has: a window can be closed in just
 * that moment. What launchd does with a job only launchd knows (own-launchctl.ts).
 */
const [flag, dir, command, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("fake-launchctl: --state <dir> comes first");
  process.exit(2);
}
/** Of "gui/501/sh.monad.monadd", and of the path of that one's file. */
const label = command === "bootstrap" ? basename(args[1] as string, ".plist") : (args[0] as string).split("/").at(-1);
const pidPath = join(dir, `${label}.pid`);
const pid = existsSync(pidPath) && !existsSync(join(dir, "blind")) ? Number(readFileSync(pidPath, "utf8")) : undefined;
/** One that ended by itself has no pid, and launchd knows it still. */
function isAlive(): boolean {
  try {
    return process.kill(pid as number, 0);
  } catch {
    return false;
  }
}
if (command === "print" && pid !== undefined) {
  console.log(isAlive() ? `\tpid = ${pid}` : "\tstate = spawn scheduled");
} else if (command === "bootstrap" && pid === undefined) {
  if (existsSync(join(dir, "refuses"))) {
    console.error(readFileSync(join(dir, "refuses"), "utf8"));
    process.exit(5);
  }
  const { stdout } = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", args[1] as string]);
  const job = JSON.parse(stdout.toString());
  const [out, err] = [job.StandardOutPath, job.StandardErrorPath].map((path) => openSync(path, "a")) as [number, number];
  const setenv = existsSync(join(dir, "setenv")) ? JSON.parse(readFileSync(join(dir, "setenv"), "utf8")) : {};
  const most = job.HardResourceLimits?.FileSize;
  // macOS's sh counts in kilobytes. What takes its place has the limit too.
  const limited = most === undefined ? [] : ["/bin/sh", "-c", `ulimit -f ${most / 1024} && exec "$0" "$@"`];
  const started = Bun.spawn([...limited, ...job.ProgramArguments], {
    env: { HOME: process.env.HOME, ...setenv, ...job.EnvironmentVariables },
    cwd: job.WorkingDirectory ?? "/",
    stdio: ["ignore", out, err],
    detached: true,
  });
  started.unref();
  closeSync(out);
  closeSync(err);
  writeFileSync(pidPath, String(started.pid));
} else if (command === "bootout" && pid !== undefined) {
  if (existsSync(join(dir, "keeps"))) {
    console.error("Boot-out failed: 36: Operation now in progress");
    process.exit(36);
  }
  if (isAlive()) {
    process.kill(pid);
  }
  for (const until = performance.now() + 10_000; performance.now() < until && isAlive(); ) {
    await Bun.sleep(20);
  }
  rmSync(pidPath);
  if (existsSync(join(dir, "signals"))) {
    process.kill(process.ppid, readFileSync(join(dir, "signals"), "utf8") as NodeJS.Signals);
  }
  if (existsSync(join(dir, "late"))) {
    console.error("Boot-out failed: 36: Operation now in progress");
    process.exit(36);
  }
} else {
  process.exit(3);
}
