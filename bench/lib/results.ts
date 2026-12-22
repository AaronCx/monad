/**
 * What a run leaves behind, in bench/results/:
 *
 * - `<run>.jsonl`, one row per trial. The run is named after the day it started,
 *   with a number after the second run of a day.
 * - `<run>.run.json`, what was run and on what, so that rows can be read later.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Json } from "./harnesses.ts";
import type { ServerInfo } from "./server.ts";
import { BENCH_DIR, type SuiteName } from "./suites.ts";

export const RESULTS_DIR = join(BENCH_DIR, "results");

/** Starts the `error` of a trial that has no valid result. Nothing else may start with it. */
export const INFRASTRUCTURE = "infrastructure: ";

/** The fields are fixed by the R1 brief. */
export interface Row {
  dataset: string;
  dataset_version: string;
  split: SuiteName;
  /** For holdout rows an opaque label, see rowTaskId. */
  task_id: string;
  harness: string;
  harness_version: string;
  monad_commit: string | null;
  model: string;
  endpoint_kind: string;
  trial: number;
  passed: boolean;
  /** Includes cached tokens. Null when it is not known, never zero. */
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  /** The agent's own time: no setup, no tests. */
  wall_ms: number | null;
  scaffold_tokens: number | null;
  error: string | null;
  /** The cap that was set for every harness; null is no cap. */
  agent_timeout_cap_s: number | null;
  /** How long its requests waited in the proxy for an earlier one of the same trial. */
  queue_ms: number;
  /**
   * This machine's 1-minute load average while the agent worked, sampled every
   * 10 s; null where it is not watched.
   */
  load_mean: number | null;
  load_max: number | null;
  /** The mean was over the plan's limit, and the trial counted anyway because it had been void too often. */
  load_over_limit: boolean;
}

export const isInfrastructure = (row: Pick<Row, "error">): boolean => row.error?.startsWith(INFRASTRUCTURE) ?? false;

/** What makes a trial the same trial within its run. */
export const trialKey = (row: Pick<Row, "task_id" | "harness" | "harness_version" | "trial">): string =>
  JSON.stringify([row.task_id, row.harness, row.harness_version, row.trial]);

/**
 * A holdout row does not name its task. The label is stable, so rows still group
 * by task, and whoever opens a results file learns nothing about which holdout
 * tasks fail. It keeps people and agents from reading it by accident; it is not a
 * secret.
 */
export function rowTaskId(split: SuiteName, id: string): string {
  if (split === "dev") return id;
  return `holdout-${createHash("sha256").update(`holdout row:${id}`).digest("hex").slice(0, 12)}`;
}

export interface PlannedHarness {
  id: string;
  version: string;
  /** monad only: a hash of the code in the build. Two commits with the same code are one thing to measure. */
  code?: string;
}

/** Everything that has to be equal for two parts of a run to be one run. */
export interface Plan {
  split: SuiteName;
  /** Fewer than the suite has when tasks are left out, or in a try-out (`--limit`). */
  tasks: number;
  /**
   * Tasks that ask for more memory than Docker has here, left out for every harness
   * when the run was planned: ids for dev, labels (rowTaskId) for the holdout.
   */
  left_out: string[];
  trials: number;
  agent_timeout_cap_s: number | null;
  max_attempts: number;
  dataset: string;
  dataset_version: string;
  dataset_release: string;
  /** As the server lists it. */
  model: string;
  context_window: number;
  max_output_tokens: number;
  /** What bench/models/<file>.json sends on every request. */
  settings: Record<string, Json>;
  /** A trial's requests are passed on one after the other when the server has one slot. */
  serial_requests: boolean;
  /**
   * The machine load rule, in times the number of CPUs: a trial starts below
   * `start`, and is void when its mean load is above `void`. Null on Windows,
   * which has no load average.
   */
  load: { start: number; void: number; cpus: number } | null;
  server: ServerInfo;
  harnesses: PlannedHarness[];
  /** Harness id to the reason it is not in this run. */
  excluded: Record<string, string>;
}

/** The machine in general terms: nothing that tells whose it is. */
export interface Machine {
  processor: string;
  memory_gb: number;
  system: string;
  docker: string;
}

export interface RunManifest {
  plan: Plan;
  machine: Machine;
  /** Commit of this repo that the runner came from. */
  tooling_commit: string;
  started_at: string;
  finished_at: string | null;
  /** Tries that had no valid result and were made again, by `harnessName`. */
  repeats: Record<string, number>;
  /**
   * Tries that did not count at all, by `harnessName` and kind: the model server
   * was taken away, or this machine was too busy.
   */
  voids: Record<string, { server: number; load: number }>;
  /** Fields of requests that the proxy did not pass on, by `harnessName` and name, and how often. */
  dropped: Record<string, Record<string, number>>;
  /**
   * Requests that the model server answered with an error, by `harnessName`: those it failed on (500), those it
   * refused (4xx), and in how many tries. Void tries are not in it.
   */
  server_errors: Record<string, { tries: number; failed: number; refused: number }>;
  /** Each time the invalid trials of the finished run were taken up again, and how many there were. */
  repairs: { at: string; trials: number }[];
}

export const harnessName = ({ id, version }: Pick<PlannedHarness, "id" | "version">): string => `${id} ${version}`;

export interface Run {
  name: string;
  manifest: RunManifest;
  rows: Row[];
  /** What a person has to say about the run, from `<run>.note.md`. The report shows it under the table. */
  note?: string;
}

export const rowsPath = (resultsDir: string, run: string): string => join(resultsDir, `${run}.jsonl`);
export const manifestPath = (resultsDir: string, run: string): string => join(resultsDir, `${run}.run.json`);
export const notePath = (resultsDir: string, run: string): string => join(resultsDir, `${run}.note.md`);

function writeAndSync(path: string, flag: "a" | "w", text: string): void {
  const file = openSync(path, flag);
  try {
    writeSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** Appends one line and waits until it is on the disk, so that a power cut costs at most one trial. */
export function appendLine(path: string, value: object): void {
  writeAndSync(path, "a", `${JSON.stringify(value)}\n`);
}

/** Replaces a file in one step: after a power cut there is the old one or the new one. */
function replaceFile(path: string, text: string): void {
  writeAndSync(`${path}.tmp`, "w", text);
  renameSync(`${path}.tmp`, path);
}

export function writeJson(path: string, value: object): void {
  replaceFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Cuts off a last line that was not written to its end. Returns whether there was one. */
export function repairTail(path: string): boolean {
  if (!existsSync(path)) return false;
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(0x0a) + 1;
  if (end === bytes.length) return false;
  truncateSync(path, end);
  return true;
}

/** Every line counts: one that cannot be read is an error, not a trial less. */
export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  return lines
    .filter((line) => line !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line) as T;
      } catch {
        throw new Error(`line ${index + 1} of ${path} is not JSON`);
      }
    });
}

/**
 * Why these rows cannot be of a run with this plan, or undefined when they can.
 * A table over rows of two models would look like any other. The answer gives
 * the number of a row and never its task.
 */
export function rowsMisfit(plan: Plan, rows: Row[]): string | undefined {
  const same = {
    split: plan.split,
    dataset: plan.dataset,
    dataset_version: plan.dataset_version,
    model: plan.model,
    endpoint_kind: plan.server.kind,
    agent_timeout_cap_s: plan.agent_timeout_cap_s,
  } as const;
  const harnesses = new Set(plan.harnesses.map(harnessName));
  const keys = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const where = `row ${index + 1}`;
    for (const [field, value] of Object.entries(same)) {
      if (row[field as keyof typeof same] !== value) return `${where} has another ${field} than the plan`;
    }
    if (!harnesses.has(harnessName({ id: row.harness, version: row.harness_version }))) {
      return `${where} is of a harness or version that is not in the plan`;
    }
    if (!Number.isInteger(row.trial) || row.trial < 1 || row.trial > plan.trials) {
      return `${where} is of trial ${row.trial}, and the plan has ${plan.trials}`;
    }
    if (keys.has(trialKey(row))) return `${where} repeats a trial that has a row already`;
    keys.add(trialKey(row));
  }
  const tasks = new Set(rows.map((row) => row.task_id)).size;
  return tasks > plan.tasks ? `there are rows of ${tasks} tasks, and the plan has ${plan.tasks}` : undefined;
}

/**
 * Takes up the trials of a finished run that never got a valid result. Their rows
 * go, the run counts as unfinished, and they get their tries anew. This is no
 * second chance for a harness: a trial is found invalid without looking at whether
 * it passed. Gives the number of trials.
 */
export function reopen({ name, manifest, rows }: Run, resultsDir: string, now: Date): number {
  const valid = rows.filter((row) => !isInfrastructure(row));
  const trials = rows.length - valid.length;
  if (trials === 0) return 0;
  manifest.finished_at = null;
  manifest.repairs.push({ at: now.toISOString(), trials });
  // In this order. The other way round, a crash in between would leave a finished
  // run with rows missing.
  writeJson(manifestPath(resultsDir, name), manifest);
  replaceFile(rowsPath(resultsDir, name), valid.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return trials;
}

const RUN_NAME = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.run\.json$/;

/** All runs, oldest first. */
export function readRuns(resultsDir: string = RESULTS_DIR): Run[] {
  const names = existsSync(resultsDir) ? readdirSync(resultsDir) : [];
  return names
    .flatMap((file) => {
      const [, day, number] = RUN_NAME.exec(file) ?? [];
      return day ? [{ name: file.slice(0, -".run.json".length), day, number: Number(number ?? 1) }] : [];
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.number - b.number)
    .map(({ name }) => ({
      name,
      manifest: JSON.parse(readFileSync(manifestPath(resultsDir, name), "utf8")) as RunManifest,
      rows: readLines<Row>(rowsPath(resultsDir, name)),
      ...(existsSync(notePath(resultsDir, name)) && {
        note: readFileSync(notePath(resultsDir, name), "utf8").replaceAll("\r\n", "\n").trim(),
      }),
    }));
}

const pad = (value: number) => String(value).padStart(2, "0");

/** A moment as a person here reads it: the local day and time to the minute. */
export const clock = (at: Date): string =>
  `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;

export function nextRunName(resultsDir: string, now: Date): string {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  for (let number = 1; ; number++) {
    const name = number === 1 ? day : `${day}-${number}`;
    // Rows without a run file are somebody's results too, and must not be added to.
    if (!existsSync(manifestPath(resultsDir, name)) && !existsSync(rowsPath(resultsDir, name))) return name;
  }
}
