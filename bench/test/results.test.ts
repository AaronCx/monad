import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Row,
  appendLine,
  clock,
  nextRunName,
  readLines,
  readRuns,
  reopen,
  repairTail,
  rowTaskId,
  rowsMisfit,
  rowsPath,
} from "../lib/results.ts";
import { readSuite } from "../lib/suites.ts";
import { BASELINE, CHANGE, run, side } from "./rows.ts";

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
  // Rows whose run file is gone are not written to either.
  writeFileSync(join(root, "2026-12-04.jsonl"), "{}\n");
  expect(nextRunName(root, new Date(2026, 11, 4))).toBe("2026-12-04-2");
});

describe("rows and their plan", () => {
  const rows = [...side(BASELINE, [1, 0]), ...side(CHANGE, [1, 0])];
  const { plan } = run("2026-12-20", rows).manifest;
  const change = (index: number, over: Partial<Row>) => rows.map((row, at) => (at === index ? { ...row, ...over } : row));

  test("fit, also when some are still missing", () => {
    expect(rowsMisfit(plan, rows)).toBeUndefined();
    expect(rowsMisfit(plan, rows.slice(5))).toBeUndefined();
  });

  test("do not fit when one of them is of anything else, and the answer names no task", () => {
    const others: [Partial<Row>, string][] = [
      [{ model: "other" }, "row 3 has another model than the plan"],
      [{ agent_timeout_cap_s: 3600 }, "row 3 has another agent_timeout_cap_s than the plan"],
      [{ dataset_version: "sha256:bb" }, "row 3 has another dataset_version than the plan"],
      [{ split: "holdout" }, "row 3 has another split than the plan"],
      [{ endpoint_kind: "openai-compatible" }, "row 3 has another endpoint_kind than the plan"],
      [{ harness_version: "c".repeat(40) }, "row 3 is of a harness or version that is not in the plan"],
      [{ trial: 4 }, "row 3 is of trial 4, and the plan has 3"],
      [{ trial: 1 }, "row 3 repeats a trial that has a row already"],
      [{ task_id: "t9" }, "there are rows of 3 tasks, and the plan has 2"],
    ];
    for (const [over, reason] of others) expect(rowsMisfit(plan, change(2, over))).toBe(reason);
  });
});

test("taking up a run again removes the invalid rows and no others", () => {
  const rows = side(BASELINE, [3, 0]).map((row, index) => (index % 2 ? { ...row, error: "infrastructure: x" } : row));
  const broken = run("2026-11-01", rows);
  writeFileSync(rowsPath(root, broken.name), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  expect(reopen(broken, root, new Date("2026-11-03T00:00:00.000Z"))).toBe(3);
  const [again] = readRuns(root);
  expect(again!.rows).toEqual(rows.filter((row) => row.error === null));
  expect(again!.manifest.finished_at).toBeNull();
  expect(again!.manifest.repairs).toEqual([{ at: "2026-11-03T00:00:00.000Z", trials: 3 }]);
  expect(reopen(again!, root, new Date())).toBe(0);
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

test("a moment is told in local time, the day with it", () => {
  // Built from local parts, so the test holds in every time zone.
  expect(clock(new Date(2026, 11, 16, 9, 5, 59))).toBe("2026-12-16 09:05");
  expect(clock(new Date(2027, 0, 1, 0, 0))).toBe("2027-01-01 00:00");
});
