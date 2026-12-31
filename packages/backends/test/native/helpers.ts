import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secrets } from "../../src/native/output.ts";
import type { ToolContext } from "../../src/native/tools/index.ts";
import { ProcessTable, shellEnvironment } from "../../src/native/tools/shell.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

export const WINDOWS = process.platform === "win32";
export const SECRET = "sk-test-0123456789abcdef";

const made: { root: string; procs: ProcessTable }[] = [];

export interface Session {
  /** Holds cwd, outside and the state directory; real paths, so titles and paths compare exactly. */
  root: string;
  cwd: string;
  outside: string;
  stateDir: string;
  ctx: ToolContext;
}

/** A session directory, a directory beside it, and a state directory holding the session's scratch. */
export function makeSession(overrides: Partial<ToolContext> = {}): Session {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-native-")));
  const [cwd, outside, stateDir] = ["repo", "outside", "state"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [cwd, outside, stateDir]) {
    mkdirSync(dir, { mode: 0o700 });
  }
  const scratchDir = join(stateDir, "scratch", "session-1");
  const procs = new ProcessTable(scratchDir);
  made.push({ root, procs });
  const secrets = new Secrets([]);
  const env = shellEnvironment("minimal", process.env, cwd, secrets);
  const ctx = { cwd, toolCallId: "call_1", stateDir, scratchDir, env, secrets, procs, ...overrides };
  return { root, cwd, outside, stateDir, ctx };
}

export async function cleanUp(): Promise<void> {
  for (const { root, procs } of made.splice(0)) {
    await procs.close("kill");
    await removeDir(root);
  }
}

export const NEVER = new AbortController().signal;

/** Waits for a condition the operating system reaches on its own time. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting until ${what}`);
    }
    await Bun.sleep(20);
  }
}

/**
 * Those of `pids` that still run after `limitMs`. What was just ended can still be seen for some milliseconds, above all on Linux where
 * somebody else has to reap it, so a test that asks whether a program is gone asks more than once.
 */
export async function stillAlive(pids: () => number[], limitMs = 10_000): Promise<number[]> {
  for (const end = Date.now() + limitMs; pids().some(alive) && Date.now() < end; ) {
    await Bun.sleep(5);
  }
  return pids().filter(alive);
}

/**
 * Ends programs that belong together, parents first in the list, as if in one moment. Where one goes, the others end by themselves,
 * so on a slow computer the next one was gone before its turn. Held still first, none can. The children go first, because the system
 * sends a hangup to those of a parent that is gone. Not on Windows.
 */
export function killTogether(pids: number[]): void {
  pids.forEach((pid) => process.kill(pid, "SIGSTOP"));
  pids.toReversed().forEach((pid) => process.kill(pid, "SIGKILL"));
}

/** A zombie is not alive: in a container with no init, killed orphans are never reaped. */
export function alive(pid: number): boolean {
  if (!WINDOWS) {
    const { stdout } = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    return /^[^Z]/.test(stdout.trim());
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
