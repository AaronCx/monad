/**
 * Says how a run is going, in a few lines, without touching it: no lock, no
 * writes, and a line that is still being written is left out.
 *
 *     bun bench/status.ts [run]       # the newest run without a name
 *
 * Trials done and left, what the run waits for, void tries by kind, and the
 * hours to go at the pace so far. Counts only, for every run: no task and no
 * result, so it is as safe for a holdout run as for a dev run.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RESULTS_DIR, type RunManifest, clock, manifestPath, rowsPath } from "./lib/results.ts";
import { BENCH_DIR } from "./lib/suites.ts";

const RUN_NAME = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.run\.json$/;

/** Complete lines only: the runner may be writing the last one. */
function lines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
}

function read<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    // Another user's process is alive too.
    return (error as { code?: string }).code === "EPERM";
  }
};

interface Attempt {
  started_at?: string;
  ended_at: string;
  void?: string;
}

interface Status {
  pid: number;
  waiting: { for: string; since: string } | null;
  trial_since: string | null;
}

/** The lines status.ts prints for a run, or for the newest one. */
export function describeRun(resultsDir: string, workDir: string, wanted?: string): string[] {
  const names = (existsSync(resultsDir) ? readdirSync(resultsDir) : [])
    .flatMap((file) => {
      const [, day, number] = RUN_NAME.exec(file) ?? [];
      return day ? [{ name: file.slice(0, -".run.json".length), day, number: Number(number ?? 1) }] : [];
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.number - b.number)
    .map(({ name }) => name);
  const name = wanted ?? names.at(-1);
  if (!name || !names.includes(name)) return [wanted ? `there is no run ${wanted}` : "there is no run yet"];
  const manifest = read<RunManifest>(manifestPath(resultsDir, name));
  if (!manifest) return [`run ${name}: its run file cannot be read just now`];
  const { plan } = manifest;
  const planned = plan.tasks * plan.trials * plan.harnesses.length;
  const done = lines<object>(rowsPath(resultsDir, name)).length;
  const runDir = join(workDir, name);
  const status = read<Status>(join(runDir, "status.json"));
  const running = status !== undefined && alive(status.pid);
  const state =
    manifest.finished_at !== null
      ? `finished ${clock(new Date(manifest.finished_at))}`
      : running
        ? `running (process ${status.pid})`
        : "not running; the same command goes on with it";

  const repeated = Object.values(manifest.repeats).reduce((sum, count) => sum + count, 0);
  const voids = { server: 0, load: 0 };
  for (const counts of Object.values(manifest.voids ?? {})) {
    voids.server += counts.server;
    voids.load += counts.load;
  }
  const out = [
    `run ${name}, ${plan.split}: ${planned} trials (${plan.tasks} tasks, ${plan.trials} trials, ${plan.harnesses.length} harnesses), ${state}`,
    `done ${done}, left ${planned - done}; tries made again after a fault: ${repeated}; void tries: ${voids.server} for the model server, ${voids.load} for a busy machine`,
  ];
  for (const [name, { tries, failed, refused }] of Object.entries(manifest.server_errors)) {
    out.push(`the model server answered requests of ${name.slice(0, 30)} with an error: ${failed + refused} in ${tries} tries`);
  }
  if (running && status.waiting) out.push(`now: waiting since ${clock(new Date(status.waiting.since))}: ${status.waiting.for}`);
  else if (running && status.trial_since) out.push(`now: a trial, since ${clock(new Date(status.trial_since))}`);

  const spent = lines<Attempt>(join(runDir, "attempts.jsonl"))
    .filter((attempt) => attempt.started_at !== undefined)
    .reduce((sum, attempt) => sum + Date.parse(attempt.ended_at) - Date.parse(attempt.started_at!), 0);
  if (planned === done) return out;
  if (done === 0 || spent === 0) out.push("to go: not known until a trial is done");
  else {
    const perTrial = spent / done;
    out.push(
      `to go: about ${((perTrial * (planned - done)) / 3_600_000).toFixed(1)} hours, at ${(perTrial / 60_000).toFixed(1)} min per trial so far, tries and voids included`,
    );
  }
  return out;
}

if (import.meta.main) {
  const wanted = process.argv[2];
  console.log(describeRun(RESULTS_DIR, join(BENCH_DIR, ".jobs"), wanted).join("\n"));
}
