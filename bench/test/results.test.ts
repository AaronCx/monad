import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLine, nextRunName, readLines, readRuns, repairTail, rowTaskId } from "../lib/results.ts";
import { readSuite } from "../lib/suites.ts";
import { run } from "./rows.ts";

const root = mkdtempSync(join(tmpdir(), "monad-results-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("an interrupted write costs its own line only", () => {
  const path = join(root, "rows.jsonl");
  expect(repairTail(path)).toBe(false);
  appendLine(path, { a: 1 });
  appendLine(path, { a: 2 });
  expect(repairTail(path)).toBe(false);
  writeFileSync(path, `${readFileSync(path, "utf8")}{"a":`);
  // A reader says so instead of leaving a trial out.
  expect(() => readLines(path)).toThrow("line 3");
  expect(repairTail(path)).toBe(true);
  expect(readLines<{ a: number }>(path)).toEqual([{ a: 1 }, { a: 2 }]);
  expect(readLines(join(root, "none.jsonl"))).toEqual([]);
});

test("a run is named after its day, and the next one of that day gets a number", () => {
  const evening = new Date(2026, 11, 20, 23, 30);
  for (const name of ["2026-12-20", "2026-12-20-2", "2026-12-20-3"]) {
    expect(nextRunName(root, evening)).toBe(name);
    writeFileSync(join(root, `${name}.run.json`), JSON.stringify(run(name, []).manifest));
  }
  writeFileSync(join(root, "2026-12-20-10.run.json"), JSON.stringify(run("x", []).manifest));
  writeFileSync(join(root, "2026-12-03.run.json"), JSON.stringify(run("x", []).manifest));
  writeFileSync(join(root, "notes.run.json"), "{}");
  const names = ["2026-12-03", "2026-12-20", "2026-12-20-2", "2026-12-20-3", "2026-12-20-10"];
  expect(readRuns(root).map((entry) => entry.name)).toEqual(names);
});

describe("task labels in rows", () => {
  test("dev tasks keep their name, holdout tasks get a stable label of their own", () => {
    const [dev] = readSuite("dev");
    expect(rowTaskId("dev", dev!)).toBe(dev!);
    const holdout = readSuite("holdout");
    const labels = holdout.map((id) => rowTaskId("holdout", id));
    expect(new Set(labels).size).toBe(64);
    expect(labels.every((label) => /^holdout-[0-9a-f]{12}$/.test(label))).toBe(true);
    expect(labels).toEqual(holdout.map((id) => rowTaskId("holdout", id)));
  });
});

test("the committed results and report name no holdout task", () => {
  const holdout = readSuite("holdout");
  const rows = readRuns().flatMap((entry) => entry.rows);
  // Counts, so that a failure prints no name.
  expect(rows.filter((row) => holdout.includes(row.task_id)).length).toBe(0);
  const words = new Set(readFileSync(join(import.meta.dir, "..", "REPORT.md"), "utf8").split(/[^A-Za-z0-9._-]+/));
  expect(holdout.filter((id) => words.has(id)).length).toBe(0);
});
