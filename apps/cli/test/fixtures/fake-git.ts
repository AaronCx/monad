import { appendFileSync, existsSync } from "node:fs";

/**
 * A git that says it is $FAKE_GIT_VERSION. Compiled into an executable named
 * git (git.exe on Windows) and put first on PATH. Every call is appended to
 * $FAKE_GIT_LOG as a JSON line of its arguments; anything but `--version` is
 * passed to the real git at $FAKE_GIT_REAL. With $FAKE_GIT_HOLD it answers nothing until that file is there.
 */

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GIT_LOG ?? "", `${JSON.stringify(args)}\n`);
while (process.env.FAKE_GIT_HOLD && !existsSync(process.env.FAKE_GIT_HOLD)) {
  Bun.sleepSync(20);
}
if (args.length === 1 && args[0] === "--version") {
  console.log(`git version ${process.env.FAKE_GIT_VERSION}`);
  process.exit(0);
}
const real = Bun.spawnSync([process.env.FAKE_GIT_REAL ?? "", ...args], {
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(real.exitCode ?? 1);
