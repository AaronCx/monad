import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonInfoPath, daemonPidPath, monadStateDir, refuseProxy } from "@aaroncx/engine";
import {
  DaemonInfoSchema,
  DaemonStatusSchema,
  ListSessionsResponseSchema,
  SetModeResponseSchema,
  type DaemonInfo,
  type DaemonStatus,
  type SessionMode,
  type SessionRecord,
} from "@aaroncx/protocol";
import { goneFrom } from "./starter.ts";
import { starterInUse } from "./starters.ts";

/**
 * Daemon discovery and lifecycle for the CLI. The daemon writes
 * $MONAD_HOME/monadd.json ({ port, pid, startedAt }) on startup; the CLI
 * reads it, verifies the pid is alive and /v1/status answers, and spawns
 * monadd detached when it is not.
 */

/** Overrides the monadd executable the CLI spawns (integration tests). */
export const DAEMON_BIN_ENV = "MONAD_DAEMON_BIN";

const DEFAULT_PORT = 7331;
const START_TIMEOUT_MS = 15_000;

export interface DaemonHandle {
  url: string;
  token: string;
  info: DaemonInfo;
  /** The system started it just now, which starts it again after a crash (decision record 0022). */
  byItself?: true;
}

export function readDaemonInfo(): DaemonInfo | undefined {
  try {
    const raw = readFileSync(daemonInfoPath(), "utf8");
    return DaemonInfoSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function readToken(): string | undefined {
  try {
    const token = readFileSync(join(monadStateDir(), "token"), "utf8").trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export async function fetchStatus(
  url: string,
  token: string,
  timeoutMs = 2_000,
): Promise<DaemonStatus | undefined> {
  try {
    const response = await fetch(`${url}/v1/status`, {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return undefined;
    }
    return DaemonStatusSchema.parse(await response.json());
  } catch {
    return undefined;
  }
}

/** GET /v1/sessions: every session the daemon knows, across repos. */
export async function fetchSessions(handle: DaemonHandle): Promise<SessionRecord[]> {
  const response = await fetch(`${handle.url}/v1/sessions`, {
    headers: authHeaders(handle.token),
  });
  if (!response.ok) {
    throw new Error(`GET /v1/sessions failed with ${response.status}`);
  }
  return ListSessionsResponseSchema.parse(await response.json()).sessions;
}

/**
 * POST /v1/sessions/<id>/mode: switches the stored mode, swaps the policy,
 * and sets the vendor mode on a live backend, or opens the vendor session
 * again when the new mode gets other session options. The daemon refuses
 * that while a turn runs and says so in the response body, which the error
 * thrown here carries. The mode-switch user prompt is the caller's job (it
 * goes over ACP, so it lands as a prompt event on the session's log).
 */
export async function setSessionMode(
  handle: DaemonHandle,
  sessionId: string,
  mode: SessionMode,
): Promise<SessionRecord> {
  const response = await fetch(`${handle.url}/v1/sessions/${sessionId}/mode`, {
    method: "POST",
    headers: { ...authHeaders(handle.token), "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) {
    const reason = await response
      .json()
      .then((body) => (body as { error?: unknown } | null)?.error)
      .catch(() => undefined);
    throw new Error(
      `POST /v1/sessions/${sessionId}/mode failed with ${response.status}${typeof reason === "string" && reason !== "" ? `: ${reason}` : ""}`,
    );
  }
  return SetModeResponseSchema.parse(await response.json()).session;
}

/**
 * Where monadd serves. Every request to it carries the daemon token, which opens every session, so this throws when
 * a proxy would get them. Call it where nothing takes the error for a monadd that does not answer.
 */
export function daemonUrl(port = DEFAULT_PORT): string {
  const url = `http://127.0.0.1:${port}`;
  refuseProxy(url);
  return url;
}

/** A handle to the running daemon, or undefined when none is alive. */
export async function findRunningDaemon(): Promise<DaemonHandle | undefined> {
  const info = readDaemonInfo();
  if (!info || !pidAlive(info.pid)) {
    return undefined;
  }
  const token = readToken();
  if (!token) {
    return undefined;
  }
  const url = daemonUrl(info.port);
  const status = await fetchStatus(url, token);
  return status ? { url, token, info } : undefined;
}

/**
 * Resolves what to exec for monadd: MONAD_DAEMON_BIN, then a monadd binary
 * next to this executable (compiled dist; `bun build --compile` names it
 * monadd.exe on Windows), then the daemon's main.ts run under bun
 * (development checkout). The options are injectable for tests.
 */
export function resolveDaemonCommand(
  options: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: Record<string, string | undefined>;
  } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const override = env[DAEMON_BIN_ENV]?.trim();
  if (override) {
    return override.split(/\s+/);
  }
  const sibling = join(dirname(execPath), platform === "win32" ? "monadd.exe" : "monadd");
  if (existsSync(sibling)) {
    return [sibling];
  }
  const devMain = join(import.meta.dir, "..", "..", "daemon", "src", "main.ts");
  if (existsSync(devMain)) {
    // In development the executable is bun itself.
    return [execPath, devMain];
  }
  throw new Error(
    "cannot find the monadd executable; place monadd next to monad or set MONAD_DAEMON_BIN",
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until a monadd that starts serves /v1/status. `ended` gives why the one that is meant no longer can, and `only` its pid, where it has to be that one. */
export async function waitForDaemon(ended: () => string | undefined = () => undefined, only: () => number | undefined = () => undefined): Promise<DaemonHandle> {
  const log = join(monadStateDir(), "monadd.log");
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const info = readDaemonInfo();
    const token = readToken();
    const pid = only();
    if (info && token && (pid === undefined ? pidAlive(info.pid) : info.pid === pid)) {
      const url = daemonUrl(info.port);
      if (await fetchStatus(url, token)) {
        return { url, token, info };
      }
    }
    const reason = ended();
    if (reason !== undefined) {
      throw new Error(`monadd ${reason} during startup; see ${log}`);
    }
    await sleep(100);
  }
  throw new Error(`monadd did not come up within ${START_TIMEOUT_MS / 1000}s; see ${log}`);
}

/**
 * Starts monadd and waits until it serves: by the system where that starts it by itself (`monad daemon install`), so that it comes
 * back after a crash, otherwise detached from this process.
 */
export async function startDaemon(port = DEFAULT_PORT): Promise<DaemonHandle> {
  daemonUrl(port); // Starts no monadd that this process could not talk to.
  const stateDir = monadStateDir();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // A stale info file from a dead daemon confuses discovery; clear it.
  const stale = readDaemonInfo();
  if (stale && !pidAlive(stale.pid)) {
    rmSync(daemonInfoPath(), { force: true });
  }

  const starter = port === DEFAULT_PORT && !process.env[DAEMON_BIN_ENV] ? starterInUse() : undefined;
  if (starter !== undefined) {
    const gone = goneFrom(starter);
    if (gone !== undefined) {
      console.error(`monad: monadd does not start by itself any more, because ${gone} is gone. Run monad daemon install again.`);
    } else if (await starter.start()) {
      return { ...(await waitForDaemon()), byItself: true };
    }
  }
  const command = resolveDaemonCommand();
  const logFd = openSync(join(stateDir, "monadd.log"), "a");
  // detached puts monadd (and the vendor agents it spawns) in its own
  // process group, so closing the terminal or tmux window that started it
  // cannot HUP the daemon tree. monadd ignoring SIGHUP is not enough: the
  // vendor node child dies on SIGHUP by default, which killed an in-flight
  // turn during acceptance testing.
  const [bin, ...args] = command;
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn(bin as string, [...args, "--port", String(port), "--foreground"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
  } finally {
    // monadd has its own handle now. Holding this one open would keep
    // monadd.log in use on Windows for as long as this process lives.
    closeSync(logFd);
  }
  proc.unref();
  let exited: number | null = null;
  proc.on("exit", (code) => {
    exited = code ?? -1;
  });
  exited ??= proc.exitCode ?? (proc.signalCode === null ? null : -1); // Bun sends no "exit" for one that was over before spawn returned (exec-file.ts).
  // It ends with 0 where another monadd has its port, as one that the system started in the same moment. That one is as good.
  const hasFoundAnother = (): boolean => {
    const info = exited === 0 ? readDaemonInfo() : undefined;
    return info !== undefined && pidAlive(info.pid);
  };
  return await waitForDaemon(
    () => (exited === null || hasFoundAnother() ? undefined : `exited with code ${exited}`),
    () => (hasFoundAnother() ? undefined : proc.pid),
  );
}

/** Returns a live daemon handle, starting monadd when necessary. */
export async function ensureDaemon(): Promise<DaemonHandle> {
  const running = await findRunningDaemon();
  if (running) {
    return running;
  }
  return await startDaemon();
}

/** What `monad daemon stop` did. */
export type StopResult =
  /** The daemon shut down gracefully (or was already on its way out). */
  | { outcome: "stopped" }
  /** The daemon did not take the shutdown request and was signalled. */
  | { outcome: "forced"; pid: number; reason: string }
  /** No daemon was running; stale discovery files, if any, were removed. */
  | { outcome: "not_running" };

export interface StopOptions {
  /**
   * How long POST /v1/shutdown may take to answer. Generous because Windows
   * reports a refused loopback connection only after retrying for about two
   * seconds, and a refusal must not be mistaken for a daemon that hangs.
   */
  requestTimeoutMs?: number;
  /** How long the daemon may take to exit once asked or signalled. */
  exitTimeoutMs?: number;
  /** After a refused connection, how long a live pid has to go away. */
  refusedGraceMs?: number;
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(100);
  }
}

/**
 * Removes monadd.json and monadd.pid if they still name `pid`. A daemon
 * started after the one being stopped writes its own files, and those stay.
 */
function removeDiscoveryFiles(pid: number): void {
  if (readDaemonInfo()?.pid === pid) {
    rmSync(daemonInfoPath(), { force: true });
  }
  try {
    if (readFileSync(daemonPidPath(), "utf8").trim() === String(pid)) {
      rmSync(daemonPidPath(), { force: true });
    }
  } catch {
    // No pid file.
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Nothing listens on the port (Bun's fetch says ConnectionRefused). */
function isRefused(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ConnectionRefused" || code === "ECONNREFUSED";
}

/** Something accepted the connection and then never answered or hung up. */
function notAnsweringReason(error: unknown, timeoutMs: number): string | undefined {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError") {
    return `POST /v1/shutdown got no answer within ${timeoutMs / 1000}s`;
  }
  const code = errorCode(error);
  if (code === "ECONNRESET" || code === "ConnectionClosed" || code === "EPIPE") {
    return "the connection closed before POST /v1/shutdown was answered";
  }
  return undefined;
}

/**
 * The fallback for a daemon that will not take the shutdown request:
 * SIGTERM, which is the graceful path on POSIX and TerminateProcess on
 * Windows. A hard kill leaves the discovery files behind, so they are
 * removed here once the pid is gone.
 */
async function forceStop(pid: number, reason: string, exitTimeoutMs: number): Promise<StopResult> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Gone between the check and the signal.
  }
  if (!(await waitForExit(pid, exitTimeoutMs))) {
    throw new Error(
      `monadd (pid ${pid}) did not exit within ${exitTimeoutMs / 1000}s after SIGTERM (${reason})`,
    );
  }
  removeDiscoveryFiles(pid);
  return { outcome: "forced", pid, reason };
}

/** `monad daemon stop`: the system would start again what only ended, so that is switched off first. */
export async function stopForGood(): Promise<StopResult> {
  const starter = starterInUse();
  const hadJob = await starter?.unload();
  const result = await stopDaemon();
  await starter?.clear?.();
  return hadJob && result.outcome === "not_running" ? { outcome: "stopped" } : result;
}

/**
 * Stops the daemon. It asks first, on every OS: POST /v1/shutdown with the
 * daemon token runs the daemon's graceful shutdown. A signal is the
 * fallback only for a daemon that is there but not answering, because on
 * Windows the signal is TerminateProcess, and the recorded pid may by now
 * belong to an unrelated process.
 *
 * - 2xx: wait for the pid to exit, then remove any discovery file left.
 * - 401 or 403: a daemon is listening that this token does not open (another
 *   MONAD_HOME, or a rotated token). Never signalled; throws.
 * - Any other answer (a redirect included, which is never followed): an
 *   older monadd without the route answers 404, but so does any server that
 *   took the port, and nothing proves the recorded pid is the listener. It
 *   answered, so it is never signalled, nothing is removed, and this throws.
 * - A timeout or a closed connection: something holds the port but does
 *   not answer. Signalled, reported forced.
 * - Refused (nothing listens on the recorded port) with the pid alive: the
 *   pid gets a short grace to exit, as a daemon already shutting down
 *   would. If it does, the files are removed and the stop reported. If it
 *   does not, it is never signalled, nothing is removed, and this throws.
 * - A dead pid: the files are removed and nothing is reported running.
 */
export async function stopDaemon(options: StopOptions = {}): Promise<StopResult> {
  const requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
  const exitTimeoutMs = options.exitTimeoutMs ?? 30_000;
  const refusedGraceMs = options.refusedGraceMs ?? 3_000;
  const info = readDaemonInfo();
  if (!info) {
    return { outcome: "not_running" };
  }
  if (!pidAlive(info.pid)) {
    removeDiscoveryFiles(info.pid);
    return { outcome: "not_running" };
  }
  const token = readToken();
  const url = daemonUrl(info.port);
  let answer: Response;
  try {
    answer = await fetch(`${url}/v1/shutdown`, {
      method: "POST",
      headers: token ? authHeaders(token) : {},
      // Only the listener on the recorded port answers for the daemon.
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (error) {
    if (isRefused(error)) {
      if (await waitForExit(info.pid, refusedGraceMs)) {
        removeDiscoveryFiles(info.pid);
        return { outcome: "stopped" };
      }
      throw new Error(
        `nothing is listening on port ${info.port}, where ${daemonInfoPath()} says monadd serves, ` +
          `yet its pid ${info.pid} is alive. Pids get reused, so that process may not be monadd: ` +
          `it was not signalled and no file was removed. If pid ${info.pid} is monadd, end it yourself; ` +
          `if it is not, delete ${daemonInfoPath()}.`,
      );
    }
    const reason = notAnsweringReason(error, requestTimeoutMs);
    if (reason !== undefined) {
      return await forceStop(info.pid, reason, exitTimeoutMs);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not reach monadd (pid ${info.pid}) on port ${info.port}: ${message}; it was not signalled`,
    );
  }
  await answer.body?.cancel();
  if (answer.ok) {
    if (!(await waitForExit(info.pid, exitTimeoutMs))) {
      throw new Error(
        `monadd (pid ${info.pid}) took POST /v1/shutdown but did not exit within ${exitTimeoutMs / 1000}s`,
      );
    }
    removeDiscoveryFiles(info.pid);
    return { outcome: "stopped" };
  }
  if (answer.status === 401 || answer.status === 403) {
    const tokenPath = join(monadStateDir(), "token");
    const sent = token ? `the token in ${tokenPath}` : `a request without a token (${tokenPath} is missing)`;
    const hint = "Is MONAD_HOME set to the state directory of the daemon you mean to stop?";
    throw new Error(
      `the daemon on port ${info.port} answered HTTP ${answer.status} to ${sent}, so it was not stopped or signalled. ${hint}`,
    );
  }
  throw new Error(
    `the listener on port ${info.port} answered HTTP ${answer.status} to POST /v1/shutdown, so pid ${info.pid} ` +
      `was not signalled and no file was removed. If pid ${info.pid} is an older monadd without that route, ` +
      `end it yourself; if nothing you started is listening there, delete ${daemonInfoPath()}.`,
  );
}
