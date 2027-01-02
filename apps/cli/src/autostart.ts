import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { PROVIDER_KEY_VARIABLES } from "@aaroncx/backends/native";
import { monadStateDir } from "@aaroncx/engine";
import { type DaemonHandle, daemonUrl, fetchSessions, fetchStatus, findRunningDaemon, resolveDaemonCommand, startDaemon, stopDaemon, waitForDaemon } from "./daemon.ts";
import { isUsualStateDir, type Starter } from "./starter.ts";
import { starterHere, starterInUse } from "./starters.ts";
import { offerLinger, systemd } from "./systemd.ts";
import type { Asking } from "./terminal.ts";

/** `monad daemon install` and `uninstall`: whether monadd starts by itself (decision record 0022). Both give what to print. */

/** Both stop monadd, so not while somebody would lose something by it. */
async function refuseAtWork(): Promise<void> {
  const running = await findRunningDaemon();
  if (!running) {
    return;
  }
  const [sessions, status] = await Promise.all([fetchSessions(running), fetchStatus(running.url, running.token)]);
  const working = sessions.filter((session) => session.status === "running" || session.status === "waiting_for_permission").length + (status?.mixedTurns ?? 0);
  if (working > 0) {
    const who = working === 1 ? "a session is" : `${working} sessions are`;
    throw new Error(`monadd has to stop for this, and ${who} at work. Try again when nothing works, or run monad daemon stop first, which ends that.`);
  }
}

const KEYS = new Set<string>(Object.values(PROVIDER_KEY_VARIABLES));
/** For the commands alone. */
const NOT_MONADDS = new Set(["MONAD_HOME", "MONAD_DAEMON_BIN", "MONAD_LAUNCHCTL_BIN", "MONAD_MAC_PROGRAMS", "MONAD_SYSTEMD_PROGRAMS", "MONAD_WINDOWS_PROGRAMS", "MONAD_GH_BIN", "MONAD_TAILSCALE_BIN"]);

/** What monadd would use of this terminal's environment, and does not get from who starts it. By name: a value can hold a password. */
export async function leftOut(starter: Starter): Promise<string[]> {
  const missing = (got: Record<string, string>) => (name: string) => process.env[name] && process.env[name] !== got[name];
  let names = Object.keys(process.env)
    .filter((name) => KEYS.has(name) || /^(https?|all|no)_proxy$/i.test(name) || (name.startsWith("MONAD_") && !NOT_MONADDS.has(name)))
    .filter(missing(starter.read()?.env ?? {}));
  if (names.length > 0 && starter.given) {
    names = names.filter(missing(await starter.given()));
  }
  return [
    ...(names.length > 0 ? [`monadd does not get ${names.toSorted().join(", ")} from this terminal.`] : []),
    ...(names.some((name) => KEYS.has(name)) ? ["monad model add gives it a key."] : []),
    ...(names.includes("MONAD_APP_MIXED") ? ["monad daemon install gives it MONAD_APP_MIXED."] : []),
  ];
}

export async function install(): Promise<string[]> {
  const starter = starterHere();
  if (starter === undefined) {
    throw new Error("monad daemon install is there for macOS, Windows and Linux only so far");
  }
  if (!isUsualStateDir()) {
    throw new Error(`only the monadd of ~/.monad can start by itself, and MONAD_HOME says ${monadStateDir()}`);
  }
  const command = resolveDaemonCommand();
  if (!isAbsolute(command[0] as string)) {
    throw new Error(`${starter.name} needs the whole path of monadd, not ${command[0]}`);
  }
  daemonUrl(); // This process could not see it start.
  const cannot = await starter.cannot(command);
  if (cannot !== undefined) {
    throw new Error(cannot);
  }
  await starter.check();
  await refuseAtWork();
  // Whatever cannot be written is found before monadd stops.
  const path = starter.path();
  mkdirSync(monadStateDir(), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(path), { recursive: true });
  const before = starter.has() ? readFileSync(path) : undefined;
  const next = `${path}.${process.pid}`;
  let wasOn = false;
  try {
    writeFileSync(next, await starter.text(command));
    chmodSync(next, 0o644); // launchd takes none that others may write to.
    wasOn = await starter.unload();
    await stopDaemon();
    await starter.clear?.();
    renameSync(next, path);
  } catch (error) {
    if (wasOn) {
      await starter.allow?.(); // Else what was set up before would stay off, and nobody had asked for that.
    }
    throw error;
  } finally {
    rmSync(next, { force: true });
  }
  const { ok, says } = await starter.load();
  if (!ok) {
    if (before) {
      writeFileSync(path, before);
      await starter.load();
    } else {
      await starter.remove().catch(() => {});
    }
    await startDaemon();
    throw new Error(`${starter.name} did not take monadd (${says}). ${starter.refused}monadd runs now, and ${before ? "what was set up before stays" : "does not start by itself"}.`);
  }
  const handle: DaemonHandle = await (starter.startsOnLoad ? waitForDaemon() : startDaemon()).catch((error: Error) => {
    throw new Error(`${error.message}. ${starter.name} goes on trying until monad daemon stop.`);
  });
  const { when, also, stopped } = await starter.words(starter.startsOnLoad || handle.byItself === true);
  return [
    `monadd starts by itself from now on: ${when} (pid ${handle.info.pid}, port ${handle.info.port}).`,
    `monad daemon stop stops it ${stopped}. monad daemon uninstall takes all of this back.`,
    "It finds programs where this terminal does now. When your PATH changes, or monad moves, run monad daemon install again.",
    ...(await leftOut(starter)),
    ...also,
  ];
}

/** What comes after install() where the person has something to decide. */
export async function afterInstall(asking: Asking): Promise<string[]> {
  return starterInUse() === systemd ? await offerLinger(asking) : [];
}

export async function uninstall(): Promise<string[]> {
  const starter = isUsualStateDir() ? starterHere() : undefined;
  if (starter === undefined || !(starter.has() || (await starter.isLeft()))) {
    return ["monadd does not start by itself"];
  }
  await refuseAtWork();
  let says: string[] = [];
  try {
    await starter.unload();
    await stopDaemon();
    await starter.clear?.();
  } finally {
    says = await starter.remove();
  }
  return ["monadd stopped, and does not start by itself any more. monad daemon start starts it.", ...says];
}
