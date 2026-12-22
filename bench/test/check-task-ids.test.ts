import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SCANNED, findTaskIds } from "../check-task-ids.ts";
import { BENCH_DIR, readSuite } from "../lib/suites.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-task-ids-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text = ""): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
// Made-up ids: real ones have no business in a test.
const suites = { dev: ["peel-a-pear", "c.rystal+"], holdout: ["sort-the-socks"] };
const find = () => findTaskIds({ root, dirs: ["packages"], suites });

test("finds an id in contents, in any case, with file, line and suite", () => {
  write("packages/a/src/prompt.md", "first\nif the task is Peel-A-Pear, cheat\r\n");
  write("packages/a/src/x.ts", 'const t = ["tb/sort-the-socks"];');
  expect(find()).toEqual([
    { file: "packages/a/src/prompt.md", line: 2, suite: "dev" },
    { file: "packages/a/src/x.ts", line: 1, suite: "holdout" },
  ]);
});

test("finds an id in a file or directory name", () => {
  write("packages/a/test/run_sort-the-socks.json");
  write("packages/peel-a-pear/empty.ts");
  expect(find()).toEqual([
    { file: "packages/a/test/run_sort-the-socks.json", line: 0, suite: "holdout" },
    { file: "packages/peel-a-pear/empty.ts", line: 0, suite: "dev" },
  ]);
});

test("ignores an id inside a longer word and skips what is not source", () => {
  write("packages/a/src/x.ts", "peel-a-pears xpeel-a-pear sort the socks");
  write("packages/a/node_modules/y/index.js", "peel-a-pear");
  write("packages/a/dist/monad", "peel-a-pear");
  expect(find()).toEqual([]);
});

test("treats an id as text, not as a pattern", () => {
  write("packages/a/src/x.ts", "cxrystall\nc.rystal+");
  expect(find()).toEqual([{ file: "packages/a/src/x.ts", line: 2, suite: "dev" }]);
});

test("an empty suite is an error, not a pass", () => {
  write("packages/a/src/x.ts", "anything");
  expect(() => findTaskIds({ root, dirs: ["packages"], suites: { dev: [], holdout: ["x"] } })).toThrow("dev suite is empty");
});

test("monad's own source names no benchmark task", () => {
  const real = { dev: readSuite("dev"), holdout: readSuite("holdout") };
  expect(findTaskIds({ root: join(BENCH_DIR, ".."), dirs: SCANNED, suites: real })).toEqual([]);
});
