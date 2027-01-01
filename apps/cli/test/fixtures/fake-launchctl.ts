#!/usr/bin/env bun
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stand-in for launchctl, run as `<bun> fake-launchctl.ts --state <dir> <launchctl's args>` (MONAD_LAUNCHCTL_BIN can hold that
 * command line), for tests of what is asked and said around the job. It tells launchd nothing: it starts the program of the job
 * itself, in the HOME that it has, and keeps its pid in <dir>. What launchd does with a job only launchd knows (own-launchctl.ts).
 */
const [flag, dir, command, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("fake-launchctl: --state <dir> comes first");
  process.exit(2);
}
const pidPath = join(dir, "pid");
const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8")) : undefined;
if (command === "print" && pid !== undefined) {
  console.log(`\tpid = ${pid}`);
} else if (command === "bootstrap" && pid === undefined) {
  const { stdout } = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", args[1] as string]);
  const job = JSON.parse(stdout.toString());
  const monadd = Bun.spawn(job.ProgramArguments, { env: { HOME: process.env.HOME, ...job.EnvironmentVariables }, stdio: ["ignore", "ignore", "ignore"], detached: true });
  monadd.unref();
  writeFileSync(pidPath, String(monadd.pid));
} else if (command === "bootout" && pid !== undefined) {
  process.kill(pid);
  rmSync(pidPath);
} else {
  process.exit(3);
}
