import type { Socket } from "node:net";

/** What monad's doors and its relay have in common (decision record 0023): who goes when too many are there, and how two connections become one. */

/** Of those who are here, each with where it comes from: the first of the address that has the most. A flood so pushes out only its own. */
export function firstOfMost<T>(here: ReadonlyMap<T, string>): T | undefined {
  const counts = new Map<string, number>();
  for (const address of here.values()) {
    counts.set(address, (counts.get(address) ?? 0) + 1);
  }
  const most = Math.max(...counts.values());
  return [...here].find(([, address]) => counts.get(address) === most)?.[0];
}

/**
 * Carries bytes both ways between two connections until one of them ends, or until nothing moved for `quietMs`. A side that takes
 * nothing brakes the other. Calls `moved` when something came.
 *
 * On macOS Bun 1.3.14 can lose the last bytes of a side: when it ended while it was braked, more than 512 KiB of them still wait in the
 * system, and other connections have something to read at the same moment (measured; decision record 0023, "What gets worse").
 */
export function joinSockets(one: Socket, other: Socket, quietMs: number, moved: () => void): void {
  for (const [from, to] of [[one, other], [other, one]] as const) {
    from.on("error", () => {});
    // Ended and not cut: the last bytes may still be on their way. Bun does not say "end" of one that is cut while nobody reads it.
    from.on("close", () => to.end());
    // Bun 1.3.14 sends no more to one that ended. But while something still waits for it here, it says no "close" of it and keeps no time limit.
    from.on("end", () => from.destroy());
    from.setTimeout(quietMs, () => from.destroy());
    from.on("data", moved);
    from.pipe(to);
  }
}
