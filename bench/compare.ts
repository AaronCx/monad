/**
 * Keep or drop a change to monad's loop, by the rule in bench/JOURNAL.md.
 *
 *     bun bench/compare.ts <run> --baseline <commit> --change <commit>
 *
 * Both builds have to be harnesses of the same finished dev run. If an earlier
 * run has rows of the same two builds and came to no verdict, name it and say why
 * it does not count: --set-aside <run>=<reason>. Exit codes: 0 keep, 1 drop, 2 no
 * verdict.
 */
import { parseArgs } from "node:util";
import { type PlannedHarness, type Row, type Run, harnessName, isInfrastructure, readRuns, rowsMisfit } from "./lib/results.ts";
import { byTask, medianPerTask, signFlipP, totalTokens } from "./lib/stats.ts";
import { readSuite } from "./lib/suites.ts";

export const ALPHA = 0.05;
export const MAX_TOKEN_RATIO = 1.25;

/** The two sides cannot be compared. Not a verdict on the change. */
export class NoVerdict extends Error {}

export interface Comparison {
  keep: boolean;
  tasks: number;
  trials: number;
  baselinePassed: number;
  changePassed: number;
  better: number;
  worse: number;
  /** Mean over tasks of the difference in pass rate. */
  meanDifference: number;
  p: number;
  /** Null when it cannot be told because counts are missing. */
  tokenRatio: number | null;
  /** The conditions that were not met. */
  failed: string[];
  /** Earlier runs of the same two builds that came to no verdict. */
  setAside: SetAside[];
  /** Runs of the same two builds that were started earlier and finished later, as a repaired run is. */
  earlier: Earlier[];
  /** Tasks of the dev suite that the run left out for both, because they ask for more memory than Docker had. */
  leftOut: string[];
}

export interface Earlier {
  run: string;
  verdict: Comparison;
}

export interface SetAside {
  run: string;
  reason: string;
  /** How many trials each side has in it, and how many of them passed. */
  baseline: { rows: number; passed: number };
  change: { rows: number; passed: number };
}

const passed = (side: Row[]): number => side.filter((row) => row.passed).length;

/** Both sides must have every field here equal, across all rows. */
const SAME = ["split", "dataset", "dataset_version", "model", "endpoint_kind", "agent_timeout_cap_s"] as const;

function trialsPerTask(rows: Row[], side: string): number {
  const counts = new Set<number>();
  for (const trials of byTask(rows).values()) {
    const numbers = trials.map((row) => row.trial).sort((a, b) => a - b);
    if (numbers.some((number, index) => number !== index + 1)) {
      throw new NoVerdict(`the ${side} side has a missing or repeated trial`);
    }
    counts.add(trials.length);
  }
  if (counts.size !== 1) throw new NoVerdict(`the ${side} side has tasks with different numbers of trials`);
  return [...counts][0]!;
}

/**
 * `suite` is the whole dev suite, less what the run left out for memory by its fixed
 * rule: a verdict on a part somebody picked would depend on who picked it.
 */
export function compare(baseline: Row[], change: Row[], suite: string[]): Comparison {
  if (baseline.length === 0 || change.length === 0) throw new NoVerdict("one side has no rows");
  const rows = [...baseline, ...change];
  for (const field of SAME) {
    if (new Set(rows.map((row) => row[field])).size > 1) throw new NoVerdict(`the rows differ in ${field}`);
  }
  if (rows[0]!.split !== "dev") throw new NoVerdict("the holdout is never used to decide on a change");
  const broken = rows.filter(isInfrastructure).length;
  if (broken > 0) throw new NoVerdict(`${broken} trials have no valid result because the infrastructure failed; bun bench/run.ts --repair runs them again`);
  const before = byTask(baseline);
  const after = byTask(change);
  const wanted = [...suite].sort().join("\n");
  for (const [side, tasks] of [["baseline", before], ["change", after]] as const) {
    if ([...tasks.keys()].sort().join("\n") !== wanted) {
      throw new NoVerdict(`the ${side} side does not have exactly the tasks of the dev suite`);
    }
  }
  const trials = trialsPerTask(baseline, "baseline");
  if (trialsPerTask(change, "change") !== trials) throw new NoVerdict("the sides have different numbers of trials");

  const differences = [...before].map(([task, side]) => passed(after.get(task)!) - passed(side));
  const meanDifference = differences.reduce((sum, value) => sum + value, 0) / trials / differences.length;
  const p = signFlipP(differences);
  // Missing counts are held against the change: as nothing in the baseline, and
  // as more than anything in the change.
  const tokensBefore = medianPerTask(baseline, totalTokens, 0);
  const tokensAfter = medianPerTask(change, totalTokens, Number.POSITIVE_INFINITY);
  const tokenRatio = tokensBefore > 0 && Number.isFinite(tokensAfter) ? tokensAfter / tokensBefore : null;

  const failed: string[] = [];
  if (!(meanDifference > 0)) failed.push("the mean difference is not above zero");
  if (!(p < ALPHA)) failed.push(`p is not below ${ALPHA}`);
  if (tokenRatio === null) failed.push("too many token counts are missing to show that tokens did not rise");
  else if (tokenRatio > MAX_TOKEN_RATIO) failed.push(`median tokens per task rose by more than ${(MAX_TOKEN_RATIO - 1) * 100}%`);
  return {
    keep: failed.length === 0,
    tasks: differences.length,
    trials,
    baselinePassed: passed(baseline),
    changePassed: passed(change),
    better: differences.filter((value) => value > 0).length,
    worse: differences.filter((value) => value < 0).length,
    meanDifference,
    p,
    tokenRatio,
    failed,
    setAside: [],
    earlier: [],
    leftOut: [],
  };
}

/** How many tasks must improve, with none getting worse, for p to pass. */
export function fewestBetterTasks(alpha: number = ALPHA): number {
  let tasks = 1;
  while (signFlipP(Array(tasks).fill(1)) >= alpha) tasks++;
  return tasks;
}

export function smallestPassable(tasks: number, trials: number): string {
  const needed = fewestBetterTasks();
  if (needed > tasks) return `With ${tasks} tasks nothing can pass: it takes ${needed} better tasks.`;
  const points = ((100 * needed) / (tasks * trials)).toFixed(1);
  const p = signFlipP(Array(needed).fill(1)).toFixed(3);
  return `Smallest improvement that can pass: ${needed} of ${tasks} tasks better by one trial each and none worse, which is ${points} points of pass rate (p = ${p}). Every task that gets worse raises that.`;
}

const side = (run: Run, { id, version }: PlannedHarness): Row[] =>
  run.rows.filter((row) => row.harness === id && row.harness_version === version);

/** The monad build that a commit prefix names in a run. */
function findBuild(run: Run, prefix: string): PlannedHarness {
  const builds = run.manifest.plan.harnesses.filter(({ id }) => id === "monad-native");
  const matches = prefix.length < 7 ? [] : builds.filter(({ version }) => version.startsWith(prefix));
  if (matches.length !== 1) throw new NoVerdict(`run ${run.name} has ${matches.length} monad builds for "${prefix}"`);
  return matches[0]!;
}

/** Two builds are the same when their code is, whatever else the two commits change. */
export const sameBuild = (a: PlannedHarness, b: PlannedHarness): boolean =>
  a.id === b.id && (a.version === b.version || (a.code !== undefined && a.code === b.code));

/**
 * The comparison of two builds in one run. The first one counts: running the same
 * pair again until it passes would let chance decide, and nobody would have to
 * mean it. The same goes for giving up a run that looks bad and starting over, so
 * an earlier run without a verdict has to be named, with a reason, and its
 * numbers are shown next to the verdict. One that was started earlier and has a
 * verdict by now, because it was finished or repaired later, is no such run: it
 * cannot be set aside, and the change is kept only if it says so too.
 */
export function compareInRun(
  runs: Run[],
  name: string,
  baseline: string,
  change: string,
  suite: string[],
  reasons: Record<string, string> = {},
): Comparison {
  const run = runs.find((candidate) => candidate.name === name);
  if (!run) throw new NoVerdict(`there is no run ${name}`);
  const finished = run.manifest.finished_at;
  if (finished === null) throw new NoVerdict(`run ${name} is not finished`);
  const misfit = rowsMisfit(run.manifest.plan, run.rows);
  if (misfit) throw new NoVerdict(`the rows of run ${name} do not fit its plan: ${misfit}`);
  const before = findBuild(run, baseline);
  const after = findBuild(run, change);
  if (harnessName(before) === harnessName(after)) throw new NoVerdict("both sides are the same build");
  if (sameBuild(before, after)) throw new NoVerdict("both sides have the same code; the commits differ in something else");
  /** The tasks a run planned for, the same for every harness in it. */
  const tasksOf = (planned: Run): string[] => suite.filter((id) => !planned.manifest.plan.left_out.includes(id));
  const result = compare(side(run, before), side(run, after), tasksOf(run));
  result.leftOut = run.manifest.plan.left_out;

  const unexplained: string[] = [];
  for (const other of runs) {
    // One that was started after this verdict could be had cannot change it.
    if (other === run || other.manifest.started_at >= finished) continue;
    // The holdout decides nothing, so its numbers do not belong next to a verdict.
    if (other.manifest.plan.split === "holdout") continue;
    const rowsOf = (build: PlannedHarness): Row[] =>
      other.manifest.plan.harnesses.filter((own) => sameBuild(own, build)).flatMap((own) => side(other, own));
    const [left, right] = [rowsOf(before), rowsOf(after)];
    if (left.length === 0 || right.length === 0) continue;
    const verdict = other.manifest.finished_at === null ? undefined : verdictOf(left, right, tasksOf(other));
    if (verdict) {
      if (other.manifest.finished_at! < finished) {
        throw new NoVerdict(`run ${other.name} has decided on this pair already, and the first verdict counts`);
      }
      // Started later and finished later: this verdict was there first.
      if (other.manifest.started_at < run.manifest.started_at) result.earlier.push({ run: other.name, verdict });
      continue;
    }
    const count = (rows: Row[]) => ({ rows: rows.length, passed: passed(rows) });
    const entry = { run: other.name, reason: reasons[other.name] ?? "", baseline: count(left), change: count(right) };
    result.setAside.push(entry);
    if (entry.reason === "") unexplained.push(describeSetAside(entry));
  }
  if (unexplained.length > 0) {
    throw new NoVerdict(
      `these builds were run before, without a verdict. Say why that does not count, with --set-aside <run>=<reason>, or repair that run:\n${unexplained.join("\n")}`,
    );
  }
  const unknown = Object.keys(reasons).find((key) => !result.setAside.some((entry) => entry.run === key));
  if (unknown) throw new NoVerdict(`--set-aside ${unknown}: that is no earlier run of these builds without a verdict`);
  for (const { run: other, verdict } of result.earlier) {
    if (verdict.keep) continue;
    result.keep = false;
    result.failed.push(`run ${other}, which was started earlier, says drop`);
  }
  return result;
}

function verdictOf(baseline: Row[], change: Row[], suite: string[]): Comparison | undefined {
  try {
    return compare(baseline, change, suite);
  } catch (error) {
    if (error instanceof NoVerdict) return undefined;
    throw error;
  }
}

const describeSetAside = ({ run, baseline, change, reason }: SetAside): string =>
  `run ${run}, no verdict: baseline ${baseline.passed} of ${baseline.rows} trials passed, change ${change.passed} of ${change.rows}${reason && `. Set aside: ${reason}`}`;

export function describe(result: Comparison): string {
  const { tasks, trials, better, worse } = result;
  const all = tasks * trials;
  const rate = (passed: number) => `${passed} of ${all} (${((100 * passed) / all).toFixed(1)}%)`;
  const sign = result.meanDifference > 0 ? "+" : "";
  const { leftOut } = result;
  return [
    `baseline ${rate(result.baselinePassed)}, change ${rate(result.changePassed)}, over ${tasks} tasks with ${trials} trials each`,
    `${leftOut.length} tasks of the dev suite left out for both, because they ask for more memory than Docker has${leftOut.length > 0 ? `: ${leftOut.join(", ")}` : ""}`,
    `tasks: ${better} better, ${worse} worse, ${tasks - better - worse} the same`,
    `mean difference ${sign}${(100 * result.meanDifference).toFixed(1)} points, one-sided p = ${result.p.toFixed(4)}`,
    `median tokens per task: ${result.tokenRatio === null ? "not comparable" : `${result.tokenRatio.toFixed(2)} times the baseline`}`,
    smallestPassable(tasks, trials),
    ...result.setAside.map(describeSetAside),
    ...result.earlier.map(
      ({ run, verdict }) =>
        `run ${run}, started earlier and finished later: ${verdict.keep ? "KEEP" : "DROP"}, baseline ${verdict.baselinePassed} and change ${verdict.changePassed} trials passed, p = ${verdict.p.toFixed(4)}`,
    ),
    result.keep ? "KEEP" : `DROP: ${result.failed.join("; ")}`,
  ].join("\n");
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      options: {
        baseline: { type: "string" },
        change: { type: "string" },
        "set-aside": { type: "string", multiple: true },
      },
      allowPositionals: true,
    });
    if (positionals.length !== 1 || !values.baseline || !values.change) {
      throw new NoVerdict(
        "usage: bun bench/compare.ts <run> --baseline <commit> --change <commit> [--set-aside <run>=<reason>]",
      );
    }
    const reasons: Record<string, string> = {};
    for (const entry of values["set-aside"] ?? []) {
      const [name, ...reason] = entry.split("=") as [string, ...string[]];
      reasons[name] = reason.join("=").trim();
      if (reasons[name] === "") throw new NoVerdict(`--set-aside ${name} needs a reason: ${name}=<reason>`);
    }
    const result = compareInRun(readRuns(), positionals[0]!, values.baseline, values.change, readSuite("dev"), reasons);
    console.log(describe(result));
    process.exit(result.keep ? 0 : 1);
  } catch (error) {
    console.error(`no verdict: ${(error as Error).message}`);
    process.exit(2);
  }
}
