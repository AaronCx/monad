import { Database } from "bun:sqlite";

export interface TurnOptions {
  /** So long the others wait for one that hangs, and then go on beside it. */
  limitMs: number;
  /** Who waits for a turn and is ended stops to wait. */
  signal?: AbortSignal;
}

/**
 * Does `work` once nobody else does work with the same file at `path`, also no other program of monad's. The turn is a lock of SQLite's
 * on that file, which stays empty. It goes with the program that has it, however that ended. Who waits has the file open, so it is
 * never deleted: who comes next would make another one, and have a turn of his own.
 */
export async function inTurn<T>(path: string, { limitMs, signal }: TurnOptions, work: () => Promise<T>): Promise<T> {
  const turn = new Database(path, { create: true });
  try {
    for (const end = performance.now() + limitMs; !takes(turn) && performance.now() < end; ) {
      await Bun.sleep(20);
      signal?.throwIfAborted();
    }
    return await work();
  } finally {
    turn.close();
  }
}

function takes(turn: Database): boolean {
  try {
    turn.run("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "SQLITE_BUSY") {
      throw error;
    }
    return false;
  }
}
