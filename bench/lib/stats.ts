/**
 * The numbers of the report and of the keep rule. The unit is always the task:
 * trials of one task succeed and fail together, so counting them as independent
 * would make every result look more certain than it is.
 */
import { type Row, isInfrastructure } from "./results.ts";

export function byTask(rows: Row[]): Map<string, Row[]> {
  const tasks = new Map<string, Row[]>();
  for (const row of rows) tasks.set(row.task_id, [...(tasks.get(row.task_id) ?? []), row]);
  return tasks;
}

export function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Median over tasks of the median over a task's trials. `read` gives null for an
 * unknown value, and `unknown` is the value that stands in for it. The caller
 * picks the one that cannot flatter: infinity says "at least as much as any
 * other". Trials without a valid result have nothing to measure and are left out.
 */
export function medianPerTask(rows: Row[], read: (row: Row) => number | null, unknown: number): number {
  const valid = rows.filter((row) => !isInfrastructure(row));
  return median([...byTask(valid).values()].map((trials) => median(trials.map((row) => read(row) ?? unknown))));
}

export const totalTokens = (row: Row): number | null =>
  row.input_tokens === null || row.output_tokens === null ? null : row.input_tokens + row.output_tokens;

/** mulberry32. Seeded, so that a report made twice from the same rows is the same. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const SEED = 20261213;
const RESAMPLES = 10_000;

export interface PassRate {
  passed: number;
  trials: number;
  rate: number;
  /** A 95% interval. */
  low: number;
  high: number;
}

/**
 * The share of trials that passed, with a cluster bootstrap over tasks: draw as
 * many tasks as there are, with repetition, take all their trials, 10,000 times,
 * and keep the middle 95% of the rates. A trial without a valid result is a trial
 * that did not pass.
 */
export function passRate(rows: Row[]): PassRate {
  const tasks = [...byTask(rows).values()].map((trials) => ({
    passed: trials.filter((row) => row.passed).length,
    trials: trials.length,
  }));
  const next = random(SEED);
  const rates: number[] = [];
  for (let i = 0; i < RESAMPLES; i++) {
    let passed = 0;
    let trials = 0;
    for (let j = 0; j < tasks.length; j++) {
      const task = tasks[Math.floor(next() * tasks.length)]!;
      passed += task.passed;
      trials += task.trials;
    }
    rates.push(passed / trials);
  }
  rates.sort((a, b) => a - b);
  const passed = rows.filter((row) => row.passed).length;
  return {
    passed,
    trials: rows.length,
    rate: passed / rows.length,
    low: rates[Math.floor(RESAMPLES * 0.025)]!,
    high: rates[Math.ceil(RESAMPLES * 0.975) - 1]!,
  };
}

/**
 * One-sided sign-flip permutation test on per-task differences, which have to be
 * whole numbers (passed trials). If the change did nothing, each difference is as
 * likely to have the opposite sign. The answer is the share of all sign patterns
 * whose sum is at least the sum seen. It is exact: the distribution of the sum is
 * built up task by task, so there is no sampling and no seed.
 */
export function signFlipP(differences: number[]): number {
  if (!differences.every(Number.isInteger)) throw new Error("signFlipP needs whole numbers");
  const observed = differences.reduce((sum, value) => sum + value, 0);
  let sums = new Map([[0, 1]]);
  for (const size of differences.map(Math.abs).filter((value) => value > 0)) {
    const next = new Map<number, number>();
    for (const [sum, share] of sums) {
      for (const signed of [sum + size, sum - size]) next.set(signed, (next.get(signed) ?? 0) + share / 2);
    }
    sums = next;
  }
  let p = 0;
  for (const [sum, share] of sums) if (sum >= observed) p += share;
  return p;
}
