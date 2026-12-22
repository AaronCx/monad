/**
 * Where the model server is, and whether it is ready.
 *
 * With --endpoint it is fixed. With --server-cmd a long-lived child owns the
 * server, and says how it is on its standard output, one JSON object per line:
 *
 *     {"state":"ready","url":"http://127.0.0.1:PORT/v1","key":"..."}
 *     {"state":"yielded","why":"..."}   taken down, because its machine is needed by someone else
 *     {"state":"gone","why":"..."}      lost
 *
 * After yielded or gone it may say ready again, with another url and key. A
 * ready line with the url and key it has already is no change. The
 * url has to be a loopback, private or tailnet address, as for --endpoint. The
 * key goes to the server in a header and nowhere else: not into a log, a row, a
 * report, a file that stays or a command line. Lines the runner does not
 * understand are ignored and never printed, because they may hold the key. The
 * command's standard error is not read at all, for the same reason: a key may be
 * there before any ready line has told the runner what to hide.
 *
 * The child ends with the runner, also after kill -9 of the runner: see
 * server-guard.ts. A child that ends by itself is started again after a pause.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { clock } from "./results.ts";
import { type Upstream, checkEndpoint } from "./server.ts";

export interface ModelServer {
  /** Where the server is, or undefined while it is not ready. */
  current(): Upstream | undefined;
  /** Grows with every change of state. A trial in which it grew did not have one server throughout. */
  generation(): number;
  /**
   * How often it was taken down for someone else. Every one of these is also a
   * change of state. Any other change is a loss, which a trial may cause itself.
   */
  yields(): number;
  /** Why it is not ready, in words that follow "the model server". */
  why(): string;
  /** Settles at the next change of state. */
  changed(): Promise<void>;
  /** Why the server command ended, once it has. A run cannot go on without it. */
  ended(): string | undefined;
  /** Whether a server command manages it, so that it may move. */
  managed: boolean;
  stop(): Promise<void>;
}

/** A server at a fixed address, always taken for ready: the runner's own checks find out when it is not. */
export function fixedServer(url: URL): ModelServer {
  return {
    current: () => ({ url }),
    generation: () => 0,
    yields: () => 0,
    why: () => "",
    changed: () => new Promise(() => {}),
    ended: () => undefined,
    managed: false,
    stop: async () => {},
  };
}

const GUARD = join(import.meta.dir, "server-guard.ts");
/** How long the guard has to end the command when asked. Its own grace is 10 s. */
const STOP_MS = 20_000;

type Line =
  | { state: "ready"; url: string; key?: string }
  | { state: "yielded" | "gone"; why?: string };

function parseLine(text: string): Line | undefined {
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof line !== "object" || line === null) return undefined;
  const { state, url, key, why } = line as Record<string, unknown>;
  if (state === "ready" && typeof url === "string" && (key === undefined || typeof key === "string")) {
    return { state, url, ...(key ? { key } : {}) };
  }
  if ((state === "yielded" || state === "gone") && (why === undefined || typeof why === "string")) {
    return { state, ...(why ? { why } : {}) };
  }
  return undefined;
}

/** The pauses before a command that ended is started again: after its first end, its second, and every later one. */
export const RESTART_PAUSES_MS = [60_000, 300_000, 900_000];
/** A command that ends this often within an hour does not work, and the run stops. */
const ENDS_PER_HOUR = 3;
const HOUR_MS = 3_600_000;

/**
 * Starts the server command through the guard. `log` gets every change of state,
 * with every key it ever gave replaced. A command that ends by itself is started
 * again after a pause, see RESTART_PAUSES_MS, until it has ended three times
 * within an hour. Then ended() says so.
 */
export function startServerCommand(
  command: string,
  log: (line: string) => void,
  budgetPath?: string,
  pausesMs: number[] = RESTART_PAUSES_MS,
): ModelServer {
  const keys = new Set<string>();
  const scrub = (text: string): string => [...keys].reduce((rest, key) => rest.replaceAll(key, "<key>"), text);
  let upstream: Upstream | undefined;
  let reason = "is not ready yet";
  let generation = 0;
  let yields = 0;
  let ended: string | undefined;
  let waiters: (() => void)[] = [];
  const change = (): void => {
    generation++;
    for (const resolve of waiters.splice(0)) resolve();
  };

  const ends: number[] = [];
  let stopping = false;
  let running = false;
  let restart: Timer | undefined;
  let guard: ChildProcess;
  let exited: Promise<void> = Promise.resolve();

  function launch(): void {
    // A session of its own, so that a signal for the runner's group does not reach it.
    const child = spawn(process.execPath, [GUARD, command], { stdio: ["pipe", "pipe", "ignore"], detached: true });
    guard = child;
    running = true;
    exited = new Promise<void>((resolve) => {
      child.on("exit", (code) => {
        running = false;
        onEnd(`exit code ${code ?? "none"}`);
        resolve();
      });
    });
    // What an ended command printed last is not about the server any more.
    lines(child.stdout!, (text) => {
      if (running && guard === child) onLine(text);
    });
  }

  function onEnd(how: string): void {
    upstream = undefined;
    reason = "is gone with its command";
    const now = Date.now();
    ends.push(now);
    const recent = ends.filter((at) => now - at < HOUR_MS).length;
    if (stopping) ended = `the server command ended (${how})`;
    else if (recent >= ENDS_PER_HOUR) ended = `the server command ended ${recent} times within an hour, the last time with ${how}`;
    else {
      const pause = pausesMs[Math.min(ends.length, pausesMs.length) - 1]!;
      const at = clock(new Date(now + pause));
      reason = `is gone with its command, which is started again at ${at}`;
      log(`the server command ended (${how}); it is started again at ${at}`);
      restart = setTimeout(launch, pause);
    }
    change();
  }

  const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void): void => {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop()!;
      for (const part of parts) if (part.trim() !== "") onLine(part);
    });
  };
  const onLine = (text: string): void => {
    const line = parseLine(text);
    if (!line) {
      log("the server command printed a line that is not part of the protocol; it is ignored");
      return;
    }
    if (line.state === "ready") {
      if (line.key) keys.add(line.key);
      try {
        const url = checkEndpoint(line.url, budgetPath, "the url of the server command");
        // Said again, what is true already changes nothing: a try must not be void for it.
        if (upstream?.url.href === url.href && upstream.key === line.key) return;
        upstream = { url, ...(line.key ? { key: line.key } : {}) };
        log("the model server is ready");
      } catch (error) {
        upstream = undefined;
        reason = `gave a url that cannot be used: ${(error as Error).message}`;
        log(`the model server ${reason}`);
      }
    } else {
      upstream = undefined;
      if (line.state === "yielded") yields++;
      reason = `${line.state === "yielded" ? "was taken down for someone else" : "was lost"}${line.why ? `: ${scrub(line.why)}` : ""}`;
      log(`the model server ${reason}`);
    }
    change();
  };
  launch();

  return {
    current: () => upstream,
    generation: () => generation,
    yields: () => yields,
    why: () => (upstream ? "" : reason),
    changed: () => new Promise((resolve) => waiters.push(resolve)),
    ended: () => ended,
    managed: true,
    stop: async () => {
      stopping = true;
      clearTimeout(restart);
      if (!running) return;
      // Closing the pipe is the guard's sign to end the command.
      guard.stdin!.end();
      if (await Promise.race([exited.then(() => true), Bun.sleep(STOP_MS).then(() => false)])) return;
      guard.kill("SIGKILL");
      await exited;
      waiters = [];
    },
  };
}
