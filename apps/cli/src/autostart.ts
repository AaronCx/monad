import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { PROVIDER_KEY_VARIABLES } from "@aaroncx/backends/native";
import { monadStateDir } from "@aaroncx/engine";
import { daemonUrl, fetchSessions, fetchStatus, findRunningDaemon, resolveDaemonCommand, startDaemon, stopDaemon, waitForDaemon } from "./daemon.ts";
import { hasJob, isUsualStateDir, jobEnv, jobPath, jobText, loadedJob, loadJob, readJob, unloadJob } from "./launchd.ts";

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
const NOT_MONADDS = new Set(["MONAD_HOME", "MONAD_DAEMON_BIN", "MONAD_LAUNCHCTL_BIN", "MONAD_GH_BIN", "MONAD_TAILSCALE_BIN"]);

/** What monadd would use of this terminal's environment, and does not get from launchd. By name: a value can hold a password. */
export function leftOut(got = readJob()?.EnvironmentVariables ?? {}): string[] {
  const names = Object.keys(process.env).filter(
    (name) => process.env[name] && process.env[name] !== got[name] && (KEYS.has(name) || /^(https?|all|no)_proxy$/i.test(name) || (name.startsWith("MONAD_") && !NOT_MONADDS.has(name))),
  );
  return [
    ...(names.length > 0 ? [`monadd does not get ${names.toSorted().join(", ")} from this terminal.`] : []),
    ...(names.some((name) => KEYS.has(name)) ? ["monad model add gives it a key."] : []),
    ...(names.includes("MONAD_APP_MIXED") ? ["monad daemon install gives it MONAD_APP_MIXED."] : []),
  ];
}

export async function install(): Promise<string[]> {
  if (process.platform !== "darwin") {
    throw new Error("monad daemon install is there for macOS only so far");
  }
  if (!isUsualStateDir()) {
    throw new Error(`only the monadd of ~/.monad can start by itself, and MONAD_HOME says ${monadStateDir()}`);
  }
  const command = resolveDaemonCommand();
  if (!isAbsolute(command[0] as string)) {
    throw new Error(`launchd needs the whole path of monadd, not ${command[0]}`);
  }
  daemonUrl(); // This process could not see it start.
  await refuseAtWork();
  // Whatever cannot be written is found before monadd stops.
  mkdirSync(monadStateDir(), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(jobPath()), { recursive: true });
  const before = hasJob() ? readFileSync(jobPath()) : undefined;
  const next = `${jobPath()}.${process.pid}`;
  try {
    writeFileSync(next, jobText(command));
    chmodSync(next, 0o644); // launchd takes none that others may write to.
    await unloadJob();
    await stopDaemon();
    renameSync(next, jobPath());
  } finally {
    rmSync(next, { force: true });
  }
  const { ok, says } = await loadJob();
  // It has one already where somebody else ran this command in the same moment.
  if (!ok && !(await loadedJob())) {
    if (before) {
      writeFileSync(jobPath(), before);
    } else {
      rmSync(jobPath());
    }
    await startDaemon();
    throw new Error(
      `launchd did not take monadd (${says}). Is somebody signed in at the screen of this Mac? monadd runs now, and ${before ? "what was set up before stays" : "does not start by itself"}.`,
    );
  }
  const { info } = await waitForDaemon().catch((error: Error) => {
    throw new Error(`${error.message}. launchd goes on trying until monad daemon stop.`);
  });
  return [
    `monadd starts by itself from now on: when you sign in to this Mac, and again when it ends without being asked to (pid ${info.pid}, port ${info.port}).`,
    "monad daemon stop stops it until you sign in again or a monad command needs it. monad daemon uninstall takes all of this back.",
    "It finds programs where this terminal does now. When your PATH changes, or monad moves, run monad daemon install again.",
    ...leftOut(jobEnv()),
    "When a session first reads in Documents, Desktop, Downloads or on another disk, macOS asks for monadd at the screen of this Mac, and the session waits.",
  ];
}

export async function uninstall(): Promise<string[]> {
  if (!hasJob() && !(process.platform === "darwin" && isUsualStateDir() && (await loadedJob()))) {
    return ["monadd does not start by itself"];
  }
  await refuseAtWork();
  await unloadJob();
  rmSync(jobPath(), { force: true });
  await stopDaemon();
  return ["monadd stopped, and does not start by itself any more. monad daemon start starts it."];
}
