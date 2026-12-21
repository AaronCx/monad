import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BENCH_DIR,
  DIFFICULTIES,
  type Task,
  parseSuite,
  readDataset,
  readSuite,
  readTaskIndex,
  suiteTasks,
  tooLarge,
} from "../lib/suites.ts";

const dataset = readDataset();
const index = readTaskIndex();
const dev = readSuite("dev");
const holdout = readSuite("holdout");

describe("the committed split", () => {
  test("covers the dataset once", () => {
    expect(dev).toHaveLength(dataset.dev_count);
    expect(new Set([...dev, ...holdout]).size).toBe(dataset.task_count);
    expect(dev.length + holdout.length).toBe(dataset.task_count);
    expect(index.size).toBe(dataset.task_count);
  });

  // The same rule as bench/split.py, so an edited list or a second split fails here.
  test("is the one the seed gives", () => {
    const tasks = [...index.values()];
    const exact = DIFFICULTIES.map((difficulty) => {
      const count = tasks.filter((task) => task.difficulty === difficulty).length;
      return (count * dataset.dev_count) / dataset.task_count;
    });
    const quotas = exact.map(Math.floor);
    const missing = dataset.dev_count - quotas.reduce((sum, quota) => sum + quota, 0);
    const byRemainder = [...DIFFICULTIES.keys()].sort((a, b) => exact[b]! - quotas[b]! - (exact[a]! - quotas[a]!));
    for (const i of byRemainder.slice(0, missing)) quotas[i]!++;
    expect(quotas).toEqual([1, 16, 8]);

    const key = (id: string) => createHash("sha256").update(`${dataset.split_seed}:${id}`).digest("hex");
    const expected = DIFFICULTIES.flatMap((difficulty, i) =>
      tasks
        .filter((task) => task.difficulty === difficulty)
        .map((task) => task.id)
        .sort((a, b) => (key(a) < key(b) ? -1 : 1))
        .slice(0, quotas[i]),
    ).sort();
    // Compared as one boolean, so a failure does not print task ids.
    expect(JSON.stringify(dev) === JSON.stringify(expected)).toBe(true);
  });

  test("names the dataset and the seed in both headers", () => {
    for (const suite of ["dev", "holdout"]) {
      const text = readFileSync(join(BENCH_DIR, "suites", `${suite}.txt`), "utf8");
      expect(text).toContain(`# dataset: ${dataset.name}@${dataset.ref}\n`);
      expect(text).toContain(`# seed: ${dataset.split_seed},`);
    }
  });
});

test("every task has what a run needs", () => {
  for (const task of [...suiteTasks("dev"), ...suiteTasks("holdout")]) {
    expect(task.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(task.docker_image.length).toBeGreaterThan(0);
    for (const limit of [task.agent_timeout_sec, task.verifier_timeout_sec, task.build_timeout_sec, task.cpus, task.memory_mb]) {
      expect(limit).toBeGreaterThan(0);
    }
  }
});

test("a suite file may have comments, blank lines and CRLF", () => {
  expect(parseSuite("# header\r\n\r\none\r\n  two  \r\n#three\n")).toEqual(["one", "two"]);
});

test("a task is left out when it asks for more memory than Docker has, and only then", () => {
  const task = (memory_mb: number) => ({ id: `t${memory_mb}`, memory_mb }) as Task;
  const tasks = [task(2048), task(4096), task(8192)];
  // Docker Desktop with 8 GB set reports a little less than 8 GiB.
  expect(tooLarge(tasks, 8319438848).map((left) => left.id)).toEqual(["t8192"]);
  expect(tooLarge(tasks, 8 * 2 ** 30)).toEqual([]);
  expect(tooLarge(tasks, 3 * 2 ** 30).map((left) => left.id)).toEqual(["t4096", "t8192"]);
});
