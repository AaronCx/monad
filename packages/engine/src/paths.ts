import { homedir } from "node:os";
import nodePath, { join } from "node:path";
import type { PathFlavor } from "./containment.ts";

/**
 * Environment variable overriding the monad state directory. Tests and
 * side-by-side daemons point it at a scratch directory; everything that
 * lives under ~/.monad (database, token, daemon info) follows it.
 */
export const MONAD_HOME_ENV = "MONAD_HOME";

/**
 * The monad state directory: $MONAD_HOME if set, else ~/.monad. Always
 * absolute: a relative MONAD_HOME is resolved here, against this process's
 * working directory, because what is under it is later compared with and
 * opened from other directories (git runs in the user's repository, the
 * vendor in a worktree), and containment.ts places no relative path. `path`
 * is node:path's win32 or posix, injectable for tests.
 */
export function monadStateDir(
  env: Record<string, string | undefined> = process.env,
  path: PathFlavor = nodePath,
): string {
  const override = env[MONAD_HOME_ENV]?.trim();
  return override ? path.resolve(override) : path.join(homedir(), ".monad");
}

/** Path of the daemon discovery file monadd writes ({ port, pid, startedAt }). */
export function daemonInfoPath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "monadd.json");
}

/** Path of the daemon pid file. */
export function daemonPidPath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "monadd.pid");
}
