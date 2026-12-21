/**
 * Deletes the holdout tasks from the local task cache. Run it once after the
 * split; the runner does the same at the end of every holdout run.
 *
 *     bun bench/prune-holdout.ts
 */
import { pruneHoldout } from "./lib/cache.ts";
import { lockRunner } from "./lib/lock.ts";
import { readDataset, readSuite, taskCacheDir } from "./lib/suites.ts";

// A holdout run has tasks in the cache that it is using.
lockRunner([taskCacheDir()]);
const result = pruneHoldout({
  cacheDir: taskCacheDir(),
  org: readDataset().task_org,
  dev: readSuite("dev"),
  holdout: readSuite("holdout"),
});
console.log(`removed ${result.removed} holdout task directories; ${result.devLeft} dev tasks stay cached`);
