/**
 * Keep or drop a change that goes on after a cut answer, by the second rule in bench/JOURNAL.md.
 *
 *     bun bench/compare-cut.ts <run> [<second run>] [--server-log <file>]
 *
 * Only the new build runs: rounds 1 and 2 are a run with --trials 2, rounds 3 to 5 one with --trials 3. With the first
 * run alone this is the look after round 2. The events are in no row, only in monad's summaries in the runs' folders in
 * bench/.jobs. So this works only where the runs were made, and before those are removed.
 *
 * --server-log names a file with what the model server's log says, a JSON line for each try: {"run": "2026-12-20",
 * "job": "00012", "at_limit": 1}, the last being the number of answers at the output limit. It decides nothing.
 *
 * Exit codes: 0 keep, 1 drop, 2 no verdict, 3 go on with rounds 3 to 5. A change that was judged before and is now on
 * a newer main looks like a new one here. Its first verdict counts all the same.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { trialDirectory } from "./collect.ts";
import { ALPHA, MAX_TOKEN_RATIO, NoVerdict, fewestBetterTasks, sameBuild } from "./compare.ts";
import { type Plan, type PlannedHarness, type Row, type Run, type RunManifest, isInfrastructure, readLines, readRuns, rowsMisfit, trialKey } from "./lib/results.ts";
import { byTask, median, medianPerTask, signFlipP, totalTokens } from "./lib/stats.ts";
import { BENCH_DIR, readSuite } from "./lib/suites.ts";

/** Trials per task in the two runs. */
const ROUNDS = [2, 3] as const;
/** With fewer saved trials than this after round 2 the run ends. */
const LEAST_SAVED = 2;
/** From so many trials with an event on, one turn at least has to have gone on. Fewer can all have had no room for that. */
const ENOUGH_TO_TELL = 5;

/** What monad itself wrote about a trial. Null where it wrote nothing. */
export interface Own {
  /** Answers that ended at the output limit with no call in them, the events of the rule. */
  events: number | null;
  /** Up to and including the first of them. */
  first: Pick<Row, "input_tokens" | "output_tokens" | "wall_ms">;
  /** Whether the turn ended as done. */
  done: boolean;
  /** Whether the turn ended at its first event, as that of the old build does. */
  stayed: boolean;
}

/**
 * The names in monad's summary stand here and nowhere else. A count can be missing, but a summary without the names is
 * of a build that this rule is not for, or they have changed. Taken for missing counts, that would end in a drop.
 */
export function readOwn({ status, diagnostics }: Record<string, any>): Own {
  const { cutAnswers, atFirstCut } = diagnostics ?? {};
  const isNamed = atFirstCut === null || ["input_tokens", "output_tokens"].every((name) => Object.hasOwn(Object(atFirstCut), name));
  if (cutAnswers === undefined || (cutAnswers > 0 && !isNamed)) {
    throw new NoVerdict("monad's summary does not say how many answers were cut, or not what was used up to the first");
  }
  const count = (value: any): number | null => (Number.isInteger(value) && value >= 0 ? value : null);
  return {
    events: count(cutAnswers),
    first: {
      input_tokens: count(atFirstCut?.input_tokens),
      output_tokens: count(atFirstCut?.output_tokens),
      wall_ms: count(atFirstCut?.wall_ms),
    },
    done: status === "end_turn",
    stayed: status === "max_tokens" && cutAnswers === 1,
  };
}

/** Of a trial that left no summary, or one that cannot be read. The rule says what a missing count is worth. */
const NOTHING: Own = { events: null, first: { input_tokens: null, output_tokens: null, wall_ms: null }, done: false, stayed: false };

export interface Trial extends Row, Own {
  /** 1 to 5. `trial` is its number within its own run. */
  round: number;
  /** Where its transcript is, below bench/.jobs. */
  job: string;
  /** Answers at the output limit by the server's log. Null when nobody said. */
  at_limit: number | null;
}

export interface Verdict {
  decision: "keep" | "drop" | "go on";
  /** The conditions that were not met. */
  failed: string[];
  /** What was judged: rounds 1 and 2 until the look has let the run go on, then all five. */
  trials: Trial[];
  /** Null after round 2, and the ratio also when it cannot be told. */
  p: number | null;
  tokenRatio: number | null;
}

/**
 * Without monad's own count, a trial counts as what helps the change least: when it passed, as one without an event,
 * which the old build passes too, and else as one with an event, after no tokens at all.
 */
const hadEvent = ({ events, passed }: Trial): boolean => (events === null ? !passed : events > 0);
const hadKnownEvent = ({ events }: Trial): boolean => events !== null && events > 0;
const isSaved = (trial: Trial): boolean => trial.passed && hadEvent(trial);

/** The trial as the old build would have had it: over at its first event, and not passed. */
const endedThere = (trial: Trial): Row => (hadEvent(trial) ? { ...trial, ...trial.first, passed: false } : trial);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
const passes = (rows: Row[]): number => rows.filter((row) => row.passed).length;

/** The rule itself, for trials that pickRuns has let through. */
export function judge(all: Trial[]): Verdict {
  const early = all.filter(({ round }) => round <= ROUNDS[0]);
  const look = { trials: early, p: null, tokenRatio: null };
  if (early.filter(isSaved).length < LEAST_SAVED) {
    return { ...look, decision: "drop", failed: [`fewer than ${LEAST_SAVED} saved trials after round ${ROUNDS[0]}`] };
  }
  if (early.length === all.length) return { ...look, decision: "go on", failed: [] };

  // A task without a saved trial has the difference 0, which changes no sum.
  const p = signFlipP([...byTask(all.filter(isSaved)).values()].map((trials) => trials.length));
  // Missing counts are held against the change, as in compare.ts. A trial without an event is the same for both builds, so
  // what is missing there is one number, and nothing at all is what helps the change least.
  const old = all.map(endedThere);
  const now = sum(all.map((trial) => totalTokens(trial) ?? (hadEvent(trial) ? Number.POSITIVE_INFINITY : 0)));
  const then = sum(old.map((row) => totalTokens(row) ?? 0));
  // Divided once: from two divisions 1.25 times can come out as a hair more.
  const ratio = (now * passes(old)) / (then * passes(all));
  const tokenRatio = Number.isFinite(ratio) ? ratio : null;
  const failed: string[] = [];
  if (!(p < ALPHA)) failed.push(`p is not below ${ALPHA}`);
  if (tokenRatio === null) failed.push("a token count is missing, so nothing shows that tokens per passed trial did not rise");
  else if (tokenRatio > MAX_TOKEN_RATIO) failed.push(`tokens per passed trial rose by more than ${(MAX_TOKEN_RATIO - 1) * 100}%`);
  return { decision: failed.length === 0 ? "keep" : "drop", failed, trials: all, p, tokenRatio };
}

/** What all five rounds have in common besides the build, in the journal's words. */
const common = (plan: Plan): [string, unknown][] => [
  ["model file", [plan.model, plan.context_window, plan.max_output_tokens, plan.settings]],
  ["dataset version", [plan.dataset, plan.dataset_version]],
  ["time cap", plan.agent_timeout_cap_s],
  ["kind of server", plan.server.kind],
  ["tasks", plan.left_out],
];

function hasTrialsOf({ manifest, rows }: Run, build: PlannedHarness): boolean {
  const versions = manifest.plan.harnesses.filter((own) => sameBuild(own, build)).map((own) => own.version);
  return rows.some((row) => versions.includes(row.harness_version));
}

/** What the rule does not ask to be equal in the two runs, and a reader should know. */
const unasked = ({ plan, tooling_commit }: RunManifest): Record<string, unknown> => ({
  ...plan.server,
  serial_requests: plan.serial_requests,
  load: plan.load,
  tooling_commit,
});

/** What there is to say about the picked runs beside the verdict. */
export function remarks(runs: Run[], picked: Run[]): string[] {
  const [first, last] = [picked[0]!.manifest, picked.at(-1)!.manifest];
  const later = runs.filter(
    (run) => run.manifest.plan.split === "dev" && run.manifest.started_at > last.started_at && hasTrialsOf(run, first.plan.harnesses[0]!),
  );
  const theirs = unasked(last);
  const differ = Object.entries(unasked(first)).filter(([name, value]) => !isDeepStrictEqual(value, theirs[name]));
  return [
    ...(later.length > 0 ? [`runs of this build that were begun later and do not count: ${later.map(({ name }) => name).join(", ")}`] : []),
    ...(differ.length > 0 ? [`the two runs differ in what the rule does not ask for: ${differ.map(([name]) => name).join(", ")}`] : []),
  ];
}

/** The runs with these names, when they are what the rule asks for: whole, valid, of one build and equal in the rest. */
export function pickRuns(runs: Run[], names: string[], suite: string[]): Run[] {
  const picked = names.map((name, index) => {
    const run = runs.find((candidate) => candidate.name === name);
    if (!run) throw new NoVerdict(`there is no run ${name}`);
    const { rows, manifest } = run;
    const { plan } = manifest;
    if (plan.split !== "dev") throw new NoVerdict("the holdout is never used to decide on a change");
    if (manifest.finished_at === null) throw new NoVerdict(`run ${name} is not finished`);
    const misfit = rowsMisfit(plan, rows);
    if (misfit) throw new NoVerdict(`the rows of run ${name} do not fit its plan: ${misfit}`);
    if (plan.harnesses.length !== 1 || plan.harnesses[0]!.id !== "monad-native") {
      throw new NoVerdict(`run ${name} is not of one monad build and nothing else`);
    }
    if (plan.trials !== ROUNDS[index]) {
      throw new NoVerdict(`run ${name} has ${plan.trials} trials of each task, where the rule has a run with --trials ${ROUNDS[index]}`);
    }
    const tasks = suite.filter((id) => !plan.left_out.includes(id)).sort();
    if (!isDeepStrictEqual([...byTask(rows).keys()].sort(), tasks)) {
      throw new NoVerdict(`run ${name} does not have exactly the tasks of the dev suite`);
    }
    if (rows.length !== tasks.length * plan.trials) throw new NoVerdict(`run ${name} has a trial without a row`);
    const broken = rows.filter(isInfrastructure).length;
    if (broken > 0) {
      throw new NoVerdict(`${broken} trials of run ${name} have no valid result; bun bench/run.ts --repair runs them again`);
    }
    return run;
  });
  const [first, last] = [picked[0]!.manifest, picked.at(-1)!.manifest];
  const build = first.plan.harnesses[0]!;
  if (first !== last) {
    if (first.started_at >= last.started_at) throw new NoVerdict("rounds 3 to 5 were started before rounds 1 and 2");
    if (!sameBuild(build, last.plan.harnesses[0]!)) throw new NoVerdict("the two runs are of different builds");
    const others = new Map(common(last.plan));
    for (const [what, value] of common(first.plan)) {
      if (!isDeepStrictEqual(value, others.get(what))) throw new NoVerdict(`the two runs differ in the ${what}`);
    }
  }
  for (const other of runs) {
    const { plan, started_at } = other.manifest;
    // One that was begun after these cannot stand in for one of them, so it changes nothing (see remarks).
    if (picked.includes(other) || plan.split === "holdout" || started_at >= last.started_at) continue;
    if (hasTrialsOf(other, build)) {
      throw new NoVerdict(
        `run ${other.name} has trials of this build too. The first verdict counts, and a run that was begun is finished or repaired, not begun again`,
      );
    }
  }
  return picked;
}

/** The part of a line of attempts.jsonl (lib/runner.ts) that leads from a row to its folder. */
interface Try extends Pick<Row, "task_id" | "harness" | "harness_version" | "trial"> {
  job: string;
  outcome: Pick<Row, "error">;
}

function readSummary(jobDir: string): Record<string, any> | undefined {
  try {
    return JSON.parse(readFileSync(join(jobDir, trialDirectory(jobDir) ?? "", "agent", "monad-summary.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** A run whose files in results/ were removed was begun all the same. Its folder tells. */
export function refuseRemoved(runs: Run[], picked: Run[], workDir: string): void {
  const versions = picked.map(({ manifest }) => manifest.plan.harnesses[0]!.version);
  const names = runs.map(({ name }) => name);
  const folders = existsSync(workDir) ? readdirSync(workDir).filter((name) => !names.includes(name)) : [];
  for (const name of folders) {
    const tries = readLines<Try>(join(workDir, name, "attempts.jsonl"));
    if (tries.some((each) => versions.includes(each.harness_version) && !isInfrastructure(each.outcome))) {
      throw new NoVerdict(`${join(workDir, name)} has trials of this build, and there is no run ${name}. A run that was begun is not given up`);
    }
  }
}

/** The rows of the runs, with the round, and with what monad and the server's log say about each trial. */
export function readTrials(picked: Run[], workDir: string, serverLog?: string): Trial[] {
  const lines = serverLog === undefined ? [] : readLines<{ run: string; job: string; at_limit: number }>(serverLog);
  if (serverLog !== undefined && lines.length === 0) throw new NoVerdict(`there is nothing in ${serverLog}`);
  const atLimit = new Map(lines.map(({ run, job, at_limit }) => [`${run}/${job}`, at_limit]));
  return picked.flatMap(({ name, rows }, index) => {
    const tries = readLines<Try>(join(workDir, name, "attempts.jsonl"));
    const trials = rows.map((row) => {
      // The try that the row is from. The others of the trial are void, or have no valid result either.
      const [own, ...more] = tries.filter((each) => trialKey(each) === trialKey(row) && !isInfrastructure(each.outcome));
      if (more.length > 0) {
        throw new NoVerdict(`a trial of run ${name} was made again although it had a valid result: ${[own!, ...more].map(({ job }) => job).join(", ")}`);
      }
      const job = `${name}/${own?.job}`;
      const summary = own && readSummary(join(workDir, job));
      return {
        ...row,
        ...(summary ? readOwn(summary) : NOTHING),
        round: index === 0 ? row.trial : ROUNDS[0] + row.trial,
        job,
        at_limit: atLimit.get(job) ?? null,
      };
    });
    // No missing counts either: the run was made elsewhere, or its folder has been removed.
    if (trials.every(({ events }) => events === null)) {
      throw new NoVerdict(`no trial of run ${name} has a summary of monad in ${join(workDir, name)}`);
    }
    // The switch for going on is in harbor_monad/agent.py. That comes with the runner, and no hash of the build tells of it.
    const cut = trials.filter(hadKnownEvent);
    if (cut.length >= ENOUGH_TO_TELL && cut.every(({ stayed }) => stayed)) {
      throw new NoVerdict(
        `all ${cut.length} turns of run ${name} with a cut answer ended there, so the change was not on. Was it run with bench/ of the change's own commit?`,
      );
    }
    return trials;
  });
}

const thousands = (value: number): string => Math.round(value).toLocaleString("en-US");
const times = (ratio: number | null): string => (ratio !== null && Number.isFinite(ratio) ? `${ratio.toFixed(2)} times` : "not known");

/** What the journal wants beside the verdict. */
function beside(trials: Trial[]): string[] {
  const old = trials.map(endedThere);
  // Only what monad has counted. The verdict takes a trial without its count for the worse (hadEvent), which would be a wrong number here.
  const cut = trials.filter(hadKnownEvent);
  const lost = cut.filter((trial) => !trial.passed);
  const savedIn = (round: number): number => trials.filter((trial) => trial.round === round && isSaved(trial)).length;
  const rounds = [...new Set(trials.map(({ round }) => round))].sort();
  const medianTokens = medianPerTask(trials, totalTokens, Number.POSITIVE_INFINITY) / medianPerTask(old, totalTokens, 0);
  // Nothing stands in for a missing time, because it decides nothing: such a trial is left out on both sides.
  const timed = trials.filter((trial) => trial.wall_ms !== null && endedThere(trial).wall_ms !== null);
  const time = (rows: Row[]): number => sum(rows.map((row) => row.wall_ms!));
  const after = lost.map((trial) => (totalTokens(trial) ?? Number.NaN) - (totalTokens(endedThere(trial)) ?? Number.NaN));
  const known = after.filter(Number.isFinite);
  const compared = trials.filter(({ at_limit, events }) => at_limit !== null && events !== null);
  const differ = compared.filter(({ at_limit, events }) => at_limit !== events);
  return [
    `median tokens per task, to the same trials ended at their first event: ${times(medianTokens)}`,
    `time per trial, to the same: ${times(time(timed) / time(timed.map(endedThere)))}, ${(time(timed) / timed.length / 60_000).toFixed(1)} min on average; not known for ${trials.length - timed.length}`,
    `trials with an event: ${cut.length} of ${trials.length}, on ${byTask(cut).size} tasks; not known for ${trials.filter(({ events }) => events === null).length}`,
    `went on after it: ${cut.filter(({ stayed }) => !stayed).length}; saved in each round: ${rounds.map(savedIn).join(", ")}`,
    `not saved: ${lost.length}, with ${thousands(sum(known))} tokens after the event, ${known.length > 0 ? thousands(median(known)) : 0} in the median trial; not known for ${lost.length - known.length}`,
    `not saved, but ended as done, with a wrong result: ${lost.filter(({ done }) => done).length}`,
    compared.length === 0
      ? "the server's log and monad's own count of events were not compared; --server-log does that"
      : `the server's log and monad's own count of events differ in ${differ.length} of ${compared.length} trials`,
    ...differ.map(({ job, at_limit, events }) => `  ${job}: ${at_limit} answers at the limit in the log, ${events} events`),
  ];
}

export function describe({ decision, failed, trials, p, tokenRatio }: Verdict, leftOut: string[], notes: string[] = []): string {
  const early = trials.filter(({ round }) => round <= ROUNDS[0]);
  const saved = trials.filter(isSaved);
  const look = `after round ${ROUNDS[0]}: ${early.filter(isSaved).length} saved trials of ${early.length}, and it takes ${LEAST_SAVED} to go on`;
  // Nothing else is decided by the look, so nothing else is said.
  if (decision === "go on") return [look, "GO ON with rounds 3 to 5"].join("\n");
  const passed = passes(trials);
  const missing = trials.filter((trial) => trial.events === null || [trial, endedThere(trial)].some((row) => totalTokens(row) === null));
  return [
    `${passed} of ${trials.length} trials passed, and ${passed - saved.length} of them without an event, over ${byTask(trials).size} tasks`,
    `${leftOut.length} tasks of the dev suite left out, because they ask for more memory than Docker has${leftOut.length > 0 ? `: ${leftOut.join(", ")}` : ""}`,
    look,
    ...(p === null
      ? []
      : [
          `saved trials: ${saved.length} on ${byTask(saved).size} tasks, one-sided p = ${p.toFixed(4)}; it takes ${fewestBetterTasks()} tasks`,
          `all tokens for each passed trial, to the same trials ended at their first event: ${times(tokenRatio)}`,
        ]),
    `trials with a count missing, which is held against the change: ${missing.length}`,
    "Beside the verdict, without deciding anything:",
    ...[...beside(trials), ...notes].map((line) => `  ${line}`),
    decision === "keep" ? "KEEP" : `DROP: ${failed.join("; ")}`,
  ].join("\n");
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      options: { "server-log": { type: "string" } },
      allowPositionals: true,
    });
    if (positionals.length < 1 || positionals.length > 2) {
      throw new NoVerdict("usage: bun bench/compare-cut.ts <run with --trials 2> [<run with --trials 3>] [--server-log <file>]");
    }
    const [runs, workDir] = [readRuns(), join(BENCH_DIR, ".jobs")];
    const picked = pickRuns(runs, positionals, readSuite("dev"));
    refuseRemoved(runs, picked, workDir);
    const verdict = judge(readTrials(picked, workDir, values["server-log"]));
    console.log(describe(verdict, picked[0]!.manifest.plan.left_out, remarks(runs, picked)));
    process.exit({ keep: 0, drop: 1, "go on": 3 }[verdict.decision]);
  } catch (error) {
    console.error(`no verdict: ${(error as Error).message}`);
    process.exit(2);
  }
}
