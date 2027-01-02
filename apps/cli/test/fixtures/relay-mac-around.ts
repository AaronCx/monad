import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What stands around a whole `monad relay install --here` that runs as a program: a Mac that says what it is told, and a monadd
 * of a test.
 */

/**
 * The programs that a Mac is asked by, as a command line for MONAD_MAC_PROGRAMS, with its files in `folder`. Only the sandbox is
 * the real one. No router is asked: what dns-sd was told is in the file `asked`, and its answer is what a file `router` has, or none.
 * The firewall is on, and so is FileVault, of which a file `slow` has it say so only after some seconds.
 */
export function macPrograms(folder: string): string {
  const path = join(folder, "programs.sh");
  writeFileSync(
    path,
    `case "$1" in
  sandbox-exec) shift; exec /usr/bin/sandbox-exec "$@" ;;
  dns-sd) echo "$@" >> "${join(folder, "asked")}"; [ ! -f "${join(folder, "router")}" ] || cat "${join(folder, "router")}" ;;
  fdesetup) [ ! -f "${join(folder, "slow")}" ] || sleep 5; echo true ;;
  socketfilterfw) echo "Firewall is enabled. (State = 1)" ;;
  *) exit 1 ;;
esac
`,
  );
  return `/bin/sh ${path}`;
}

/**
 * A monadd on a free port for the monad of `home`, for MONAD_DAEMON_BIN. It is in its test mode whoever starts it, launchd too:
 * without that its door for the home network would be at its real port. It takes that mode only where its files are not in the
 * usual folder of its own HOME.
 */
export function monaddInTestMode(home: string, folder: string): string {
  const path = join(folder, "monadd");
  const program = `"${process.execPath}" "${join(import.meta.dir, "monadd-any-port.ts")}"`;
  writeFileSync(path, `#!/bin/sh\nexport MONAD_HOME="${join(home, ".monad")}" HOME="${join(folder, "nobody")}" MONAD_APP_TEST=1\nexec ${program} "$@"\n`, { mode: 0o755 });
  return path;
}
