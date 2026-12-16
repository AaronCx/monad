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
 * After yielded or gone it may say ready again, with another url and key. The
 * url has to be a loopback, private or tailnet address, as for --endpoint. The
 * key goes to the server in a header and nowhere else: not into a log, a row, a
 * report, a file that stays or a command line. Lines the runner does not
 * understand are ignored and never printed, because they may hold the key. The
 * command's standard error is not read at all, for the same reason: a key may be
 * there before any ready line has told the runner what to hide.
 *
 * The child ends with the runner, also after kill -9 of the runner: see
 * server-guard.ts.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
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

/** Starts the server command through the guard. `log` gets every change of state, with every key it ever gave replaced. */
export function startServerCommand(command: string, log: (line: string) => void, budgetPath?: string): ModelServer {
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

  // A session of its own, so that a signal for the runner's group does not reach it.
  const guard: ChildProcess = spawn(process.execPath, [GUARD, command], { stdio: ["pipe", "pipe", "ignore"], detached: true });
  const exited = new Promise<void>((resolve) => {
    guard.on("exit", (code) => {
      ended = `the server command ended (exit code ${code ?? "none"})`;
      upstream = undefined;
      reason = "is gone with its command";
      change();
      resolve();
    });
  });

  const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void): void => {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop()!;
      for (const part of parts) if (part.trim() !== "") onLine(part);
    });
  };
  lines(guard.stdout!, (text) => {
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
  });

  return {
    current: () => upstream,
    generation: () => generation,
    yields: () => yields,
    why: () => (upstream ? "" : reason),
    changed: () => new Promise((resolve) => waiters.push(resolve)),
    ended: () => ended,
    managed: true,
    stop: async () => {
      // Closing the pipe is the guard's sign to end the command.
      guard.stdin!.end();
      if (await Promise.race([exited.then(() => true), Bun.sleep(STOP_MS).then(() => false)])) return;
      guard.kill("SIGKILL");
      await exited;
      waiters = [];
    },
  };
}
