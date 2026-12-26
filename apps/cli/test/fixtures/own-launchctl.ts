#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JOB } from "../../src/launchd.ts";

/**
 * The real launchctl with a job of the test's own, run as `<bun> own-launchctl.ts --state <dir> <launchctl's args>`
 * (MONAD_LAUNCHCTL_BIN can hold that command line). What is under test is what launchd does with the job, and no fake knows that.
 *
 * In <dir>: label is what the job is called in monad's place; home is the made-up HOME, which launchd would not give it; test is the
 * pid of the test; a file signed-out makes launchctl say what it says where nobody is signed in; calls.jsonl gets each call's
 * arguments. Once the test or its home is gone the job ends with 0, which is for good: a test that was killed leaves nothing that
 * starts again and again. launchd waits two seconds for the end of a monadd, and not thirty.
 */

const [flag, dir, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("own-launchctl: --state <dir> comes first");
  process.exit(2);
}
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify(args)}\n`);
if (existsSync(join(dir, "signed-out"))) {
  console.error("Could not find domain for user gui: 501");
  process.exit(112);
}
const [label, home, test] = ["label", "home", "test"].map((name) => readFileSync(join(dir, name), "utf8")) as [string, string, string];
// A file for each call: two installs at the same time would undo each other's changes, and the job would have monad's own name.
const own = join(dir, `own-${process.pid}.plist`);
if (args[0] === "bootstrap") {
  const plutil = (...change: string[]) => {
    const done = Bun.spawnSync(["/usr/bin/plutil", ...change]);
    if (done.exitCode !== 0) {
      throw new Error(`own-launchctl: plutil ${change[0]} ended with ${done.exitCode}: ${done.stdout}${done.stderr}`);
    }
    return done;
  };
  plutil("-convert", "xml1", "-o", own, args[2] as string);
  plutil("-replace", "Label", "-string", label, own);
  plutil("-insert", "EnvironmentVariables.HOME", "-string", home, own);
  const { stdout } = plutil("-extract", "ProgramArguments", "json", "-o", "-", own);
  const program = ["/bin/sh", "-c", 'cd "$0" && kill -0 "$1" || exit 0; shift; exec "$@"', home, test, ...JSON.parse(stdout.toString())];
  plutil("-replace", "ExitTimeOut", "-integer", "2", own);
  plutil("-replace", "ProgramArguments", "-json", JSON.stringify(program), own);
  if (plutil("-extract", "Label", "raw", "-o", "-", own).stdout.toString().trim() !== label) {
    throw new Error("own-launchctl: the job does not have the test's name");
  }
  args[2] = own;
}
const real = Bun.spawnSync(["/bin/launchctl", ...args.map((arg) => arg.replace(JOB, label))], { stdout: "inherit", stderr: "inherit" });
process.exit(real.exitCode);
