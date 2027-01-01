import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { win32 } from "node:path";

type Signal = "SIGTERM" | "SIGKILL";

export function killGroup(pid: number, signal: Signal): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Nothing is left of the group (ESRCH), or only zombies are (EPERM on macOS).
  }
}

/** Signals the group a child leads. win32 has no groups: there its process tree is killed, while it lives. */
export function signalTree(child: { pid: number; exitCode: number | null }, signal: Signal): void {
  if (process.platform !== "win32") {
    killGroup(child.pid, signal);
  } else if (child.exitCode === null) {
    const taskkill = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A process that runs. Another one can get its number later, and began at another moment then. */
export interface Running {
  pid: number;
  parent: number;
  began: string;
}

/** Of Linux, which says it in files: a small one has no `ps`. One that has ended and that nobody has taken away yet does not count. */
function inProc(pid: number): Running[] {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // What stands behind the name, in which there can be anything: the state, the parent, and the moment it began as the twentieth.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? [] : [{ pid, parent: Number(fields[1]), began: fields[19] as string }];
  } catch {
    return []; // It ended just now.
  }
}

/**
 * How long a `ps` may take. It takes some milliseconds, but one that hangs would hold up all of monadd, every session and every phone:
 * monadd waits for it on the spot, since a vendor's process must not end between the look and what comes after it.
 */
const PS_LIMIT_MS = 1_000;

/** Of macOS, where a program says it. */
function inPs(pids?: number[]): Running[] {
  const which = pids === undefined ? ["-x"] : ["-p", pids.join(",")];
  const { stdout } = Bun.spawnSync(["/bin/ps", ...which, "-o", "pid=,ppid=,lstart="], {
    env: { LC_ALL: "C", TZ: "UTC" },
    timeout: PS_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  return stdout.toString().split("\n").flatMap((row) => {
    const [, pid, parent, began] = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(row) ?? [];
    return began === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), began }];
  });
}

/**
 * The processes of this account, or those with these numbers and monadd. Undefined where the system does not say, which is not the same
 * as none: a sandbox around monadd can forbid `ps`, a Linux can have no /proc, no process or file can be free for the look, and a `ps`
 * can hang. On Windows monad does not ask: there is no `ps`, and a PowerShell in its place would be started before each message and at
 * each close.
 */
function processes(pids?: number[]): Running[] | undefined {
  const asked = pids && [process.pid, ...pids];
  let found: Running[] = [];
  try {
    if (process.platform === "linux") {
      found = (asked ?? readdirSync("/proc").map(Number).filter(Number.isInteger)).flatMap(inProc);
    } else if (process.platform !== "win32") {
      found = inPs(asked);
    }
  } catch {
    // Said below: monadd itself runs, and an answer without it is none.
  }
  return found.some(({ pid }) => pid === process.pid) ? found : undefined;
}

/**
 * What a process has started itself and still runs. Only while that one runs: afterwards they have another parent. None where the system
 * does not say: whoever waits for these waits for none.
 */
export const childrenOf = (parent: number): Running[] => (processes() ?? []).filter((one) => one.parent === parent);

/** Those of them that still run, without any other that got a number of theirs since. Undefined where the system does not say. */
function stillRunning(known: Running[]): Running[] | undefined {
  const now = known.length === 0 ? [] : processes(known.map(({ pid }) => pid));
  return now && known.filter(({ pid, began }) => now.some((one) => one.pid === pid && one.began === began));
}

/**
 * How long a program has to end once it was told to. Claude Code took up to three and a half seconds: one and a half for a command of
 * its own that does not listen, and two more for itself.
 */
const END_LIMIT_MS = 5_000;
/** What gets a SIGKILL is gone in a moment, or hangs in the system, where nobody can end it. */
const KILLED_LIMIT_MS = 1_000;

/**
 * Waits until these programs are gone, and ends those that do not end by themselves. They get a SIGTERM first where nobody has told them
 * (`isTold`), because Claude Code ends its commands at that, and not once its input is closed. No second one where somebody has: it
 * would cut short what the program still does. Where the system does not say who has their numbers now, they are waited for all the same,
 * as long as somebody has them, but nobody gets a signal. `name` is for monadd's log.
 */
export async function endPrograms(programs: Running[], isTold: boolean, name: string): Promise<void> {
  const limit = performance.now() + END_LIMIT_MS;
  let left = programs;
  const areGone = async (end: number): Promise<boolean> => {
    for (; ; await Bun.sleep(20)) {
      // Elsewhere that would be a `ps` each time. Linux counts one that has ended until somebody takes it away, and in a container nobody may.
      left = (process.platform === "linux" ? stillRunning(left) : undefined) ?? left.filter(({ pid }) => isRunning(pid));
      if (left.length === 0 || performance.now() > end) {
        return left.length === 0;
      }
    }
  };
  /** Signals those that are surely still the same, and says whether that is known. */
  const signal = (signal: Signal): boolean => {
    const same = stillRunning(left);
    left = same ?? left;
    for (const { pid } of same ?? []) {
      try {
        process.kill(pid, signal);
      } catch {
        // It ended just now.
      }
    }
    return same !== undefined;
  };
  if (!isTold) {
    signal("SIGTERM");
  }
  if (await areGone(limit)) {
    return;
  }
  const isSent = signal("SIGKILL");
  for (const { pid } of left) {
    const what = isSent ? "so monad ends it" : "and monad does not end it: the system does not say whether that number is still its own";
    console.error(`monadd: ${name} (${pid}) did not end, ${what}`);
  }
  if (isSent) {
    await areGone(limit + KILLED_LIMIT_MS);
  }
}
