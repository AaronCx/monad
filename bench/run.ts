/**
 * Runs harnesses on a suite against one model server, and goes on with an
 * unfinished run when it is given the same arguments again.
 *
 *     bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <name> \
 *       --harness monad-native@<commit> --harness pi --harness terminus-2
 *
 * Exit codes: 0 finished, 1 an error, 3 stopped early (run the same command to
 * go on).
 */
import { mkdirSync, statfsSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Docker, realDocker } from "./lib/docker.ts";
import { endOrphans, startHarborJob } from "./lib/harbor.ts";
import { type Harness, readHarnessDefinitions, selectHarness } from "./lib/harnesses.ts";
import { effectiveTimeoutSec } from "./lib/job.ts";
import { networkProblem } from "./lib/network.ts";
import {
  type Plan,
  RESULTS_DIR,
  type RunManifest,
  harnessName,
  manifestPath,
  nextRunName,
  readRuns,
  writeJson,
} from "./lib/results.ts";
import { runPlan } from "./lib/runner.ts";
import { type ServerInfo, checkEndpoint, inspectServer } from "./lib/server.ts";
import { BENCH_DIR, type Dataset, type SuiteName, type Task, readDataset, suiteTasks, taskCacheDir } from "./lib/suites.ts";
import { writeReport } from "./report.ts";

const USAGE = `usage: bun bench/run.ts --endpoint <url> --model <name> --harness <id[@commit]> [--harness ...]

  --endpoint URL      the model server, ending in /v1; only loopback, private and tailnet addresses
  --model NAME        as the server lists it
  --harness ID        an entry of bench/harnesses.json; monad-native@<commit> for a build. Repeat it
  --exclude ID=WHY    a harness left out, and the reason the report will give. Repeat it
  --suite NAME        dev (default) or holdout
  --trials N          per task and harness; default 3 for dev, 5 for holdout
  --cap SECONDS       agent time cap for every harness, default 900; "none" for the tasks' own timeouts
  --context N         the model's window, if the server does not say
  --max-output N      output limit of one request, default 8192
  --sampling JSON     default {"temperature":0.6,"top_p":0.95,"top_k":20}
  --limit N           only the first N dev tasks, for trying things out; cannot be compared
  --batch N           tasks whose images are on disk at the same time, default 3
  --min-free-gb N     stop when less disk is free, default 6
  --port N            of the counting proxy, default 18390. Only one run can hold it
  --new               start over although an unfinished run has the same settings
  --dry-run           print the plan and stop`;

const DEFAULT_SAMPLING = { temperature: 0.6, top_p: 0.95, top_k: 20 };
const MAX_ATTEMPTS = 3;

export interface Arguments {
  endpoint: URL;
  model: string;
  harnesses: string[];
  excluded: Record<string, string>;
  split: SuiteName;
  trials: number;
  capSec: number | null;
  contextWindow: number | undefined;
  maxOutputTokens: number;
  sampling: Record<string, number>;
  limit: number | undefined;
  batchSize: number;
  minFreeGb: number;
  port: number;
  startNew: boolean;
  dryRun: boolean;
}

export function parseArguments(argv: string[], budgetPath?: string): Arguments {
  const many = { type: "string", multiple: true } as const;
  const one = { type: "string" } as const;
  const { values } = parseArgs({
    args: argv,
    options: {
      endpoint: one,
      model: one,
      harness: many,
      exclude: many,
      suite: one,
      trials: one,
      cap: one,
      context: one,
      "max-output": one,
      sampling: one,
      limit: one,
      batch: one,
      "min-free-gb": one,
      port: one,
      new: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  const whole = (name: keyof typeof values, fallback?: number): number | undefined => {
    const text = values[name] as string | undefined;
    if (text === undefined) return fallback;
    if (!/^[1-9]\d{0,8}$/.test(text)) throw new Error(`--${name} must be a whole number above zero`);
    return Number(text);
  };
  if (!values.endpoint) throw new Error("--endpoint is missing");
  if (!values.model) throw new Error("--model is missing");
  if (!values.harness) throw new Error("--harness is missing");
  const split = values.suite ?? "dev";
  if (split !== "dev" && split !== "holdout") throw new Error("--suite must be dev or holdout");
  const limit = whole("limit");
  if (limit !== undefined && split === "holdout") throw new Error("the holdout runs whole or not at all");

  const excluded: Record<string, string> = {};
  for (const entry of values.exclude ?? []) {
    const [id, ...reason] = entry.split("=") as [string, ...string[]];
    if (!Object.hasOwn(readHarnessDefinitions(), id)) throw new Error(`--exclude ${id}: no such harness`);
    if (values.harness.some((spec) => spec.split("@")[0] === id)) throw new Error(`${id} is both in and excluded`);
    if (reason.join("=").trim() === "") throw new Error(`--exclude ${id} needs a reason: ${id}=<reason>`);
    excluded[id] = reason.join("=").trim();
  }
  let sampling: unknown = DEFAULT_SAMPLING;
  if (values.sampling !== undefined) {
    try {
      sampling = JSON.parse(values.sampling);
    } catch {
      throw new Error("--sampling must be JSON");
    }
  }
  const plainNumbers =
    typeof sampling === "object" &&
    sampling !== null &&
    !Array.isArray(sampling) &&
    Object.values(sampling).every((value) => typeof value === "number");
  if (!plainNumbers) throw new Error("--sampling must be an object of numbers");
  if ("seed" in (sampling as object)) throw new Error("--sampling: with a fixed seed, trials would repeat each other");
  return {
    endpoint: checkEndpoint(values.endpoint, budgetPath),
    model: values.model,
    harnesses: values.harness,
    excluded,
    split,
    trials: whole("trials", split === "dev" ? 3 : 5)!,
    capSec: values.cap === "none" ? null : whole("cap", 900)!,
    contextWindow: whole("context"),
    maxOutputTokens: whole("max-output", 8192)!,
    sampling: sampling as Record<string, number>,
    limit,
    batchSize: whole("batch", 3)!,
    minFreeGb: whole("min-free-gb", 6)!,
    port: whole("port", 18390)!,
    startNew: values.new ?? false,
    dryRun: values["dry-run"] ?? false,
  };
}

export function makePlan(
  args: Arguments,
  parts: { dataset: Dataset; tasks: Task[]; harnesses: Harness[]; server: ServerInfo },
): Plan {
  const { dataset, tasks, harnesses, server } = parts;
  const versions = harnesses.map(({ id, version, build }) => ({ id, version, ...(build ? { code: build.code } : {}) }));
  if (new Set(versions.map(harnessName)).size !== versions.length) {
    throw new Error("a harness is listed twice with the same version");
  }
  const window = args.contextWindow ?? server.context_window;
  if (!window) throw new Error("the server does not say how large its context window is; give --context");
  if (server.context_window && window > server.context_window) {
    throw new Error(`--context ${window} is more than the server's ${server.context_window}`);
  }
  return {
    split: args.split,
    tasks: tasks.length,
    trials: args.trials,
    agent_timeout_cap_s: args.capSec,
    max_attempts: MAX_ATTEMPTS,
    dataset: dataset.name,
    dataset_version: dataset.ref,
    dataset_release: `${dataset.release}, revision ${dataset.revision}`,
    model: args.model,
    context_window: window,
    max_output_tokens: args.maxOutputTokens,
    sampling: args.sampling,
    server,
    harnesses: versions,
    excluded: args.excluded,
  };
}

/**
 * The unfinished run with exactly this plan, if there is one. Settings that match
 * but for the server are an error: half a run on another build or another window
 * is not a run, and starting over without a word would hide the first half.
 */
export function findUnfinished(plan: Plan, resultsDir: string): { name: string; manifest: RunManifest } | undefined {
  const unfinished = readRuns(resultsDir).filter(({ manifest }) => manifest.finished_at === null);
  const run = unfinished.filter(({ manifest }) => isDeepStrictEqual(manifest.plan, plan)).at(-1);
  if (run) return run;
  const { server } = plan;
  const near = unfinished.find(({ manifest }) => isDeepStrictEqual({ ...manifest.plan, server }, plan));
  if (near) {
    throw new Error(
      `run ${near.name} has the same settings but was started on another server (${JSON.stringify(near.manifest.plan.server)}, now ${JSON.stringify(server)}); bring that one back, or give --new`,
    );
  }
  return undefined;
}

/** The proxy's port is what keeps two runs from measuring each other. Asked before anything is written. */
function requireFreePort(port: number): void {
  try {
    void Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
  } catch {
    throw new Error(`port ${port} is in use: another run is active, or choose another --port`);
  }
}

function describePlan(plan: Plan, tasks: Task[]): string {
  const seconds = tasks.reduce(
    (sum, task) => sum + effectiveTimeoutSec(task.agent_timeout_sec, plan.agent_timeout_cap_s),
    0,
  );
  const hours = (seconds * plan.trials * plan.harnesses.length) / 3600;
  const harnesses = plan.harnesses.map(({ id, version }) => `${id} ${version.slice(0, 10)}`).join(", ");
  return [
    `${plan.tasks} ${plan.split} tasks, ${plan.trials} trials, ${harnesses}`,
    `${plan.tasks * plan.trials * plan.harnesses.length} trials; at most ${hours.toFixed(0)} hours of agent time, without setup and tests`,
  ].join("\n");
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const dataset = readDataset();
  const tasks = suiteTasks(args.split).slice(0, args.limit);
  const harnesses = args.harnesses.map((spec) => selectHarness(spec));
  const server = await inspectServer(args.endpoint, args.model);
  const plan = makePlan(args, { dataset, tasks, harnesses, server });
  console.log(describePlan(plan, tasks));
  if (args.dryRun) return 0;

  const docker = new Docker(realDocker);
  mkdirSync(RESULTS_DIR, { recursive: true });
  requireFreePort(args.port);
  let run = args.startNew ? undefined : findUnfinished(plan, RESULTS_DIR);
  if (run) console.log(`run ${run.name}: going on where it stopped`);
  else {
    const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: BENCH_DIR }).stdout.toString().trim();
    const manifest: RunManifest = {
      plan,
      machine: {
        processor: cpus()[0]?.model ?? "unknown",
        memory_gb: Math.round(totalmem() / 2 ** 30),
        system: `${process.platform} ${release().split(".")[0]} ${process.arch}`,
        docker: await docker.describe(),
      },
      tooling_commit: commit,
      started_at: new Date().toISOString(),
      finished_at: null,
      repeats: {},
      repairs: [],
    };
    run = { name: nextRunName(RESULTS_DIR, new Date()), manifest };
    writeJson(manifestPath(RESULTS_DIR, run.name), manifest);
    console.log(`run ${run.name}: started`);
  }
  writeReport();

  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => {
      if (!stop.signal.aborted) console.log("stopping; this can take a minute");
      stop.abort();
    });
  }
  const stopped = await runPlan(
    {
      ...run,
      dataset,
      tasks,
      harnesses,
      endpoint: args.endpoint,
      batchSize: args.batchSize,
      minFreeBytes: args.minFreeGb * 1e9,
      proxyPort: args.port,
      resultsDir: RESULTS_DIR,
      workDir: join(BENCH_DIR, ".jobs"),
      taskCacheDir: taskCacheDir(),
    },
    {
      docker,
      startHarbor: startHarborJob,
      endOrphans,
      networkProblem,
      freeBytes: () => {
        const disk = statfsSync(BENCH_DIR);
        return disk.bavail * disk.bsize;
      },
      log: (line) => console.log(line),
      waitMs: 30 * 60_000,
      pausesMs: [5 * 60_000, 15 * 60_000],
      pollMs: 500,
      networkPollMs: 30_000,
    },
    stop.signal,
  );
  if (stopped) {
    console.log(`run ${run.name}: stopped, because ${stopped}. The same command goes on from here`);
    return 3;
  }
  writeReport();
  console.log(`run ${run.name}: finished; see bench/REPORT.md`);
  return 0;
}

if (import.meta.main) {
  if (process.argv.length === 2) {
    console.error(USAGE);
    process.exit(1);
  }
  try {
    process.exit(await main());
  } catch (error) {
    console.error(`run: ${(error as Error).message}`);
    process.exit(1);
  }
}
