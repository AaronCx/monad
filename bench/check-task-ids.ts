/**
 * Fails when a benchmark task id appears in monad's own source, in a file name
 * or in file contents. The native loop must not special-case a task, and an id
 * is the first thing a special case needs.
 *
 *     bun bench/check-task-ids.ts
 *
 * There is no exemption list on purpose. If an id ever collides with ordinary
 * code, that is for a person to judge, not for this script to skip.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BENCH_DIR, type SuiteName, readSuite } from "./lib/suites.ts";

export const SCANNED = ["packages", "apps", "bench/harbor_monad"];
const SKIPPED = new Set(["node_modules", "dist", ".turbo", "__pycache__"]);

export interface Hit {
  file: string;
  /** 1-indexed; 0 when the file or directory name itself carries the id. */
  line: number;
  suite: SuiteName;
}

/**
 * Matches an id as a whole token, in any case. Only a letter or a digit next to
 * it makes it a different token, so `x_<id>.md` and `tb/<id>` both count.
 */
function matcher(ids: string[]): RegExp {
  const escaped = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![a-z0-9])(?:${escaped.join("|")})(?![a-z0-9])`, "i");
}

function* files(dir: string): Generator<string> {
  // Sorted, since the order is the file system's and differs between machines.
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

export function findTaskIds(options: {
  root: string;
  dirs: string[];
  suites: Record<SuiteName, string[]>;
}): Hit[] {
  const matchers = (Object.entries(options.suites) as [SuiteName, string[]][]).map(([suite, ids]) => {
    // An empty alternation matches everywhere, and an empty list means a broken suite file.
    if (ids.length === 0) throw new Error(`the ${suite} suite is empty`);
    return { suite, pattern: matcher(ids) };
  });
  const hits: Hit[] = [];
  for (const dir of options.dirs) {
    for (const path of files(join(options.root, dir))) {
      const file = relative(options.root, path).split(sep).join("/");
      const lines = readFileSync(path, "utf8").split("\n");
      for (const { suite, pattern } of matchers) {
        if (pattern.test(file)) hits.push({ file, line: 0, suite });
        lines.forEach((text, index) => {
          if (pattern.test(text)) hits.push({ file, line: index + 1, suite });
        });
      }
    }
  }
  return hits;
}

if (import.meta.main) {
  const suites = { dev: readSuite("dev"), holdout: readSuite("holdout") };
  const hits = findTaskIds({ root: join(BENCH_DIR, ".."), dirs: SCANNED, suites });
  for (const hit of hits) {
    const where = hit.line === 0 ? `${hit.file} (the name)` : `${hit.file}:${hit.line}`;
    console.error(`${where}: names a task of the ${hit.suite} suite`);
  }
  if (hits.length > 0) {
    console.error(`check-task-ids: ${hits.length} match(es). Source must not know benchmark tasks by id.`);
    process.exit(1);
  }
  console.log(`check-task-ids: ${suites.dev.length + suites.holdout.length} ids, no match in ${SCANNED.join(", ")}`);
}
