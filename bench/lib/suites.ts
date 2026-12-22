/**
 * The pinned dataset, the two suites and the task index.
 *
 * The index holds only what a run needs to know about a task without opening
 * its directory: id, digest, difficulty, image name and numeric limits. That is
 * what lets the holdout tasks stay off this disk between holdout runs.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BENCH_DIR = join(import.meta.dir, "..");

export type SuiteName = "dev" | "holdout";
export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export interface Dataset {
  name: string;
  ref: string;
  revision: number;
  release: string;
  task_org: string;
  task_count: number;
  dev_count: number;
  split_seed: number;
}

export interface Task {
  id: string;
  /** Content digest of the task package, `sha256:<hex>`. Harbor fetches by it. */
  digest: string;
  difficulty: Difficulty;
  docker_image: string;
  agent_timeout_sec: number;
  verifier_timeout_sec: number;
  build_timeout_sec: number;
  cpus: number;
  memory_mb: number;
  storage_mb: number;
}

export function readDataset(): Dataset {
  return JSON.parse(readFileSync(join(BENCH_DIR, "dataset.json"), "utf8")) as Dataset;
}

export function parseSuite(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

export function readSuite(name: SuiteName): string[] {
  return parseSuite(readFileSync(join(BENCH_DIR, "suites", `${name}.txt`), "utf8"));
}

export const TASK_INDEX_PATH = join(BENCH_DIR, "suites", "tasks.json");

export function readTaskIndex(): Map<string, Task> {
  const tasks = JSON.parse(readFileSync(TASK_INDEX_PATH, "utf8")) as Task[];
  return new Map(tasks.map((task) => [task.id, task]));
}

/**
 * The tasks that ask for more memory than Docker has here. Every harness would run
 * out of it, so they are left out of a run for all, when the run is planned, by
 * this rule and no other.
 */
export const tooLarge = (tasks: Task[], dockerMemoryBytes: number): Task[] =>
  tasks.filter((task) => task.memory_mb * 2 ** 20 > dockerMemoryBytes);

/** The tasks of one suite, in suite order. */
export function suiteTasks(name: SuiteName): Task[] {
  const index = readTaskIndex();
  return readSuite(name).map((id) => {
    const task = index.get(id);
    // The id stays out of the message: it may be a holdout id.
    if (!task) throw new Error(`a task of the ${name} suite is missing from suites/tasks.json`);
    return task;
  });
}

/** Where Harbor keeps downloaded tasks. Outside the repo, so no grep, index or commit reaches it. */
export function taskCacheDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.MONAD_BENCH_CACHE || join(homedir(), ".cache", "monad-bench"), "tasks");
}
