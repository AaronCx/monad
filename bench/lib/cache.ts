/** Keeps the holdout tasks off the local disk. */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface PruneResult {
  removed: number;
  devLeft: number;
}

/**
 * Deletes every cached holdout task and reports counts, never ids. Anything in
 * the cache that is in neither suite is an error: it would mean the cache and
 * the lists come from different datasets.
 */
export function pruneHoldout(options: {
  cacheDir: string;
  org: string;
  dev: string[];
  holdout: string[];
}): PruneResult {
  const orgDir = join(options.cacheDir, options.org);
  if (!existsSync(orgDir)) return { removed: 0, devLeft: 0 };
  const dev = new Set(options.dev);
  const holdout = new Set(options.holdout);
  let removed = 0;
  for (const name of readdirSync(orgDir)) {
    if (!holdout.has(name)) continue;
    if (!TASK_ID.test(name)) throw new Error("a suite entry is not a plain task id");
    rmSync(join(orgDir, name), { recursive: true, force: true });
    removed++;
  }
  const left = readdirSync(orgDir);
  const unknown = left.filter((name) => !dev.has(name)).length;
  if (unknown > 0) {
    throw new Error(`${unknown} cached entries belong to neither suite; delete ${orgDir} and fetch again`);
  }
  return { removed, devLeft: left.length };
}
