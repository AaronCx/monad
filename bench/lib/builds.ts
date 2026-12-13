/** The monad binaries under test: bench/dist/<commit>/, written by bench/build.ts. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BENCH_DIR } from "./suites.ts";

export const DIST_DIR = join(BENCH_DIR, "dist");

/**
 * File name to Bun target. x64 is the baseline build: the task images are amd64
 * and run under translation on Apple silicon, where AVX2 is not a given.
 * harbor_monad/agent.py picks a file by machine and libc.
 */
export const TARGETS: Record<string, string> = {
  "monad-linux-x64": "bun-linux-x64-baseline",
  "monad-linux-x64-musl": "bun-linux-x64-baseline-musl",
  "monad-linux-arm64": "bun-linux-arm64",
  "monad-linux-arm64-musl": "bun-linux-arm64-musl",
};

export interface BuildManifest {
  commit: string;
  /**
   * SHA-256 of the CLI bundled and minified, which is the same for two commits that
   * differ only in documents, comments or tests. The binaries cannot tell that.
   */
  code: string;
  bun: string;
  binaries: Record<string, { sha256: string; bytes: number }>;
}

export function readManifest(dir: string): BuildManifest | undefined {
  const path = join(dir, "build.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as BuildManifest) : undefined;
}

/** The finished build whose commit starts with `prefix`. */
export function findBuild(prefix: string, distDir: string = DIST_DIR): { commit: string; code: string; dir: string } {
  if (!/^[0-9a-f]{7,40}$/.test(prefix)) throw new Error(`not a commit: ${prefix} (give at least 7 hex digits)`);
  const names = existsSync(distDir) ? readdirSync(distDir).filter((name) => name.startsWith(prefix)) : [];
  const builds = names.filter((name) => readManifest(join(distDir, name))?.commit === name);
  if (builds.length !== 1) {
    throw new Error(`${builds.length} builds match ${prefix}; run bun bench/build.ts --ref ${prefix}`);
  }
  const dir = join(distDir, builds[0]!);
  return { commit: builds[0]!, code: readManifest(dir)!.code, dir };
}
