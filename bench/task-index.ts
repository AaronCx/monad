/**
 * Writes bench/suites/tasks.json from the full task cache, once, after the
 * split and before the holdout tasks are deleted.
 *
 *     bun bench/task-index.ts
 *
 * It copies the fields of `Task` (lib/suites.ts) out of each task.toml and
 * prints a count. Nothing else in a task directory is opened.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DIFFICULTIES,
  type Difficulty,
  TASK_INDEX_PATH,
  type Task,
  readDataset,
  readSuite,
  taskCacheDir,
} from "./lib/suites.ts";

if (existsSync(TASK_INDEX_PATH)) {
  console.error("task-index: suites/tasks.json exists already, and the dataset is pinned; nothing to do");
  process.exit(1);
}

type Table = Record<string, unknown>;
const table = (value: unknown): Table => (value ?? {}) as Table;

function text(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new Error("a task.toml lacks a text field the runner needs");
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !(value > 0)) throw new Error("a task.toml lacks a limit the runner needs");
  return value;
}

const dataset = readDataset();
const orgDir = join(taskCacheDir(), dataset.task_org);
const tasks: Task[] = [];
for (const id of readdirSync(orgDir).sort()) {
  const digests = readdirSync(join(orgDir, id));
  if (digests.length !== 1 || !/^[0-9a-f]{64}$/.test(digests[0]!)) {
    throw new Error("a cached task does not hold exactly one digest; start from a clean cache");
  }
  const doc = Bun.TOML.parse(readFileSync(join(orgDir, id, digests[0]!, "task.toml"), "utf8")) as Table;
  const environment = table(doc.environment);
  const difficulty = text(table(doc.metadata).difficulty) as Difficulty;
  if (!DIFFICULTIES.includes(difficulty)) throw new Error("a task has an unknown difficulty");
  tasks.push({
    id,
    digest: `sha256:${digests[0]}`,
    difficulty,
    docker_image: text(environment.docker_image),
    agent_timeout_sec: positive(table(doc.agent).timeout_sec),
    verifier_timeout_sec: positive(table(doc.verifier).timeout_sec),
    build_timeout_sec: positive(environment.build_timeout_sec),
    cpus: positive(environment.cpus),
    memory_mb: positive(environment.memory_mb),
    storage_mb: positive(environment.storage_mb),
  });
}

const known = new Set([...readSuite("dev"), ...readSuite("holdout")]);
if (tasks.length !== dataset.task_count || tasks.some((task) => !known.has(task.id))) {
  throw new Error("the cache and the suites do not list the same tasks");
}
// One task per line keeps the file readable without a formatter.
writeFileSync(TASK_INDEX_PATH, `[\n${tasks.map((task) => `  ${JSON.stringify(task)}`).join(",\n")}\n]\n`);
console.log(`task-index: wrote ${tasks.length} tasks`);
