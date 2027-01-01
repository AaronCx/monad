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

/** Of macOS, where a program says it. */
function inPs(pids?: number[]): Running[] {
  const which = pids === undefined ? ["-x"] : ["-p", pids.join(",")];
  const { stdout } = Bun.spawnSync(["/bin/ps", ...which, "-o", "pid=,ppid=,lstart="], { env: { LC_ALL: "C", TZ: "UTC" } });
  return stdout.toString().split("\n").flatMap((row) => {
    const [, pid, parent, began] = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(row) ?? [];
    return began === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), began }];
  });
}

/**
 * The processes of this account, or those with these numbers. None where the system does not say. On Windows monad does not ask: there is
 * no `ps`, and a PowerShell in its place would be started before each message and at each close. Whoever waits for these waits for none.
 */
function processes(pids?: number[]): Running[] {
  if (process.platform === "win32") {
    return [];
  }
  try {
    return process.platform === "linux" ? (pids ?? readdirSync("/proc").map(Number).filter(Number.isInteger)).flatMap(inProc) : inPs(pids);
  } catch {
    return []; // A sandbox around monadd can forbid `ps`, and a Linux can have no /proc. A message goes out and a close goes on all the same.
  }
}

/** What a process has started itself and still runs. Only while that one runs: afterwards they have another parent. */
export const childrenOf = (parent: number): Running[] => processes().filter((one) => one.parent === parent);

/** Those of them that still run, without any other that got a number of theirs since. */
function stillRunning(known: Running[]): Running[] {
  const now = known.length === 0 ? [] : processes(known.map(({ pid }) => pid));
  return known.filter(({ pid, began }) => now.some((one) => one.pid === pid && one.began === began));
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
 * would cut short what the program still does. `name` is for monadd's log.
 */
export async function endPrograms(programs: Running[], isTold: boolean, name: string): Promise<void> {
  let left = stillRunning(programs);
  const areGone = async (limitMs: number): Promise<boolean> => {
    for (const end = performance.now() + limitMs; left.length > 0 && performance.now() < end; await Bun.sleep(20)) {
      // Elsewhere that would be a `ps` each time. Linux counts one that has ended until somebody takes it away, and in a container nobody may.
      left = process.platform === "linux" ? stillRunning(left) : left.filter(({ pid }) => isRunning(pid));
    }
    return left.length === 0;
  };
  const signal = (signal: Signal): void => {
    for (const { pid } of left) {
      try {
        process.kill(pid, signal);
      } catch {
        // It ended just now.
      }
    }
  };
  if (!isTold) {
    signal("SIGTERM");
  }
  if (await areGone(END_LIMIT_MS)) {
    return;
  }
  left = stillRunning(left);
  for (const { pid } of left) {
    console.error(`monadd: ${name} (${pid}) did not end, so monad ends it`);
  }
  signal("SIGKILL");
  await areGone(KILLED_LIMIT_MS);
}
