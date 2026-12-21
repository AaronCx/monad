import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneHoldout } from "../lib/cache.ts";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "monad-cache-"));
});
afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

function cached(...ids: string[]): void {
  for (const id of ids) {
    mkdirSync(join(cacheDir, "org", id, "digest"), { recursive: true });
    writeFileSync(join(cacheDir, "org", id, "digest", "task.toml"), "");
  }
}
const prune = () => pruneHoldout({ cacheDir, org: "org", dev: ["d1", "d2"], holdout: ["h1", "h2"] });

test("removes holdout tasks and keeps dev tasks", () => {
  cached("d1", "d2", "h1", "h2");
  expect(prune()).toEqual({ removed: 2, devLeft: 2 });
  expect(readdirSync(join(cacheDir, "org")).sort()).toEqual(["d1", "d2"]);
  expect(existsSync(join(cacheDir, "org", "d1", "digest", "task.toml"))).toBe(true);
  expect(prune()).toEqual({ removed: 0, devLeft: 2 });
});

test("an empty cache is fine", () => {
  expect(prune()).toEqual({ removed: 0, devLeft: 0 });
});

test("an unknown entry is reported by count after the holdout is gone", () => {
  cached("d1", "h1", "stranger");
  expect(prune).toThrow("1 cached entries belong to neither suite");
  expect(existsSync(join(cacheDir, "org", "h1"))).toBe(false);
  expect(existsSync(join(cacheDir, "org", "stranger"))).toBe(true);
});
