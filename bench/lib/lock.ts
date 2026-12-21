/**
 * One run at a time on this machine. Two would halve each other's speed, take
 * each other's containers and tasks for left over, and write each trial twice.
 *
 * The lock is an open SQLite transaction, because the system ends that with the
 * process, however the process ends. A file with a process id in it would stay
 * behind after a crash and have to be judged.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** Keeps every held lock from being collected as garbage, which would end it. */
const locks = new Set<Database>();

export interface RunnerLock {
  release(): void;
}

/** Locks every directory that a run changes things in, or fails when another run holds one. */
export function lockRunner(directories: string[]): RunnerLock {
  const held: Database[] = [];
  const release = (): void => {
    for (const lock of held.splice(0)) {
      lock.close();
      locks.delete(lock);
    }
  };
  try {
    for (const directory of new Set(directories)) {
      mkdirSync(directory, { recursive: true });
      const lock = new Database(join(directory, "runner.lock"));
      held.push(lock);
      locks.add(lock);
      lock.run("BEGIN EXCLUSIVE");
    }
  } catch (error) {
    release();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    throw new Error("another run is active on this machine; wait for it to end, or stop it with Ctrl-C in its terminal");
  }
  return { release };
}
