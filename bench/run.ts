/**
 * Runs harnesses on a suite against one model server, and goes on with an
 * unfinished run when it is given the same arguments again.
 *
 *     bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <file> \
 *       --harness monad-native@<commit> --harness pi --harness terminus-2
 *
 * In place of --endpoint, --server-cmd <command> starts a child that owns the
 * model server and says where it is (lib/model-server.ts).
 *
 * Exit codes: 0 finished, 1 an error, 3 stopped early, 4 stopped because the
 * server command ended three times within an hour. After 3 the message says
 * which command goes on: the same one, or for a run started with --new the same
 * one without it. Doing that again and again is safe. After 4 the server command
 * has to be mended first.
 */
import { mkdirSync, statfsSync } from "node:fs";
import { availableParallelism, cpus, loadavg, release, totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Docker, realDocker } from "./lib/docker.ts";
import { endOrphans, startHarborJob } from "./lib/harbor.ts";
import { type Harness, readHarnessDefinitions, selectHarness } from "./lib/harnesses.ts";
import { effectiveTimeoutSec } from "./lib/job.ts";
import { type RunnerLock, lockRunner } from "./lib/lock.ts";
import { type ModelServer, fixedServer, startServerCommand } from "./lib/model-server.ts";
import { type ModelFile, readModel } from "./lib/models.ts";
import { networkProblem } from "./lib/network.ts";
import {
  type Plan,
  RESULTS_DIR,
  type Run,
  type RunManifest,
  clock,
  harnessName,
  isInfrastructure,
  manifestPath,
  nextRunName,
  readRuns,
  reopen,
  rowTaskId,
  writeJson,
} from "./lib/results.ts";
import { runPlan } from "./lib/runner.ts";
import { type ServerInfo, type Upstream, checkEndpoint, inspectServer } from "./lib/server.ts";
import {
  BENCH_DIR,
  type Dataset,
  type SuiteName,
  type Task,
  readDataset,
  suiteTasks,
  taskCacheDir,
  tooLarge,
} from "./lib/suites.ts";
import { writeReport } from "./report.ts";

const USAGE = `usage: bun bench/run.ts --endpoint <url> --model <file> --harness <id[@commit]> [--harness ...]

  --endpoint URL      the model server, ending in /v1; only loopback, private and tailnet addresses
  --server-cmd CMD    in place of --endpoint: a long-lived command that owns the model server and says
                      where it is, one JSON line at a time (bench/README.md)
  --model FILE        bench/models/FILE.json: the name the server lists, the window, the output limit
                      and the settings every request is sent
  --harness ID        an entry of bench/harnesses.json; monad-native@<commit> for a build. Repeat it
  --exclude ID=WHY    a harness left out, and the reason the report will give. Repeat it
  --suite NAME        dev (default) or holdout
  --trials N          per task and harness; default 3 for dev, 5 for holdout
  --cap SECONDS       agent time cap for every harness, default 900; "none" for the tasks' own timeouts
  --parallel-requests pass two requests of one trial on together, also to a server with one slot
  --start-load X      a trial starts when the 1-minute load average is under X times the CPUs, default 1.5
  --void-load X       a trial whose mean load is over X times the CPUs is void and run again, default 2
  --limit N           only the first N dev tasks, for trying things out; cannot be compared
  --batch N           tasks whose images are on disk at the same time, default 3
  --min-free-gb N     stop when less disk is free, default 6
  --port N            of the counting proxy, default 18390
  --new               start over although an unfinished run has the same settings
  --repair RUN        run the trials of a finished run again that never got a valid result. The other
                      arguments are those the run was started with
  --notify PROGRAM    called with one line of text when the run finishes or stops
  --dry-run           print the plan and stop`;

const MAX_ATTEMPTS = 3;
const MINUTE_MS = 60_000;

export interface Arguments {
  /** Exactly one of these two. */
  endpoint: URL | undefined;
  serverCmd: string | undefined;
  model: ModelFile;
  harnesses: string[];
  excluded: Record<string, string>;
  split: SuiteName;
  trials: number;
  capSec: number | null;
  serialRequests: boolean;
  /** Times the number of CPUs. */
  load: { start: number; void: number };
  limit: number | undefined;
  batchSize: number;
  minFreeGb: number;
  port: number;
  startNew: boolean;
  repair: string | undefined;
  notify: string | undefined;
  dryRun: boolean;
}

export function parseArguments(argv: string[], budgetPath?: string, modelsDir?: string): Arguments {
  const many = { type: "string", multiple: true } as const;
  const one = { type: "string" } as const;
  const { values } = parseArgs({
    args: argv,
    options: {
      endpoint: one,
      "server-cmd": one,
      model: one,
      harness: many,
      exclude: many,
      suite: one,
      trials: one,
      cap: one,
      "parallel-requests": { type: "boolean" },
      "start-load": one,
      "void-load": one,
      limit: one,
      batch: one,
      "min-free-gb": one,
      port: one,
      new: { type: "boolean" },
      repair: one,
      notify: one,
      "dry-run": { type: "boolean" },
    },
  });
  const whole = (name: keyof typeof values, fallback?: number): number | undefined => {
    const text = values[name] as string | undefined;
    if (text === undefined) return fallback;
    if (!/^[1-9]\d{0,8}$/.test(text)) throw new Error(`--${name} must be a whole number above zero`);
    return Number(text);
  };
  const factor = (name: "start-load" | "void-load", fallback: number): number => {
    const text = values[name];
    if (text === undefined) return fallback;
    if (!/^\d{1,3}(\.\d{1,3})?$/.test(text) || Number(text) === 0) throw new Error(`--${name} must be a number above zero`);
    return Number(text);
  };
  if (!values.endpoint === !values["server-cmd"]) throw new Error("give either --endpoint or --server-cmd");
  if (!values.model) throw new Error("--model is missing");
  if (!values.harness) throw new Error("--harness is missing");
  const split = values.suite ?? "dev";
  if (split !== "dev" && split !== "holdout") throw new Error("--suite must be dev or holdout");
  if (values.new && values.repair !== undefined) throw new Error("--new and --repair are opposites");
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
  return {
    endpoint: values.endpoint === undefined ? undefined : checkEndpoint(values.endpoint, budgetPath),
    serverCmd: values["server-cmd"],
    model: readModel(values.model, modelsDir),
    harnesses: values.harness,
    excluded,
    split,
    trials: whole("trials", split === "dev" ? 3 : 5)!,
    capSec: values.cap === "none" ? null : whole("cap", 900)!,
    serialRequests: !values["parallel-requests"],
    load: { start: factor("start-load", 1.5), void: factor("void-load", 2) },
    limit,
    batchSize: whole("batch", 3)!,
    minFreeGb: whole("min-free-gb", 6)!,
    port: whole("port", 18390)!,
    startNew: values.new ?? false,
    repair: values.repair,
    notify: values.notify,
    dryRun: values["dry-run"] ?? false,
  };
}

export function makePlan(
  args: Arguments,
  parts: {
    dataset: Dataset;
    tasks: Task[];
    leftOut: Task[];
    harnesses: Harness[];
    server: ServerInfo;
    /** Null where there is no load average, on Windows. */
    cpus: number | null;
  },
): Plan {
  const { dataset, tasks, leftOut, harnesses, server, cpus } = parts;
  const versions = harnesses.map(({ id, version, build }) => ({ id, version, ...(build ? { code: build.code } : {}) }));
  if (new Set(versions.map(harnessName)).size !== versions.length) {
    throw new Error("a harness is listed twice with the same version");
  }
  const { served_name, context_length: window, output_limit, settings } = args.model;
  if (server.context_window && window > server.context_window) {
    throw new Error(`the model file's context_length ${window} is more than the server's ${server.context_window}`);
  }
  return {
    split: args.split,
    tasks: tasks.length,
    // Sorted for the holdout, where the order of the suite would say which is which.
    left_out:
      args.split === "dev" ? leftOut.map((task) => task.id) : leftOut.map((task) => rowTaskId("holdout", task.id)).sort(),
    trials: args.trials,
    agent_timeout_cap_s: args.capSec,
    max_attempts: MAX_ATTEMPTS,
    dataset: dataset.name,
    dataset_version: dataset.ref,
    dataset_release: `${dataset.release}, revision ${dataset.revision}`,
    model: served_name,
    context_window: window,
    max_output_tokens: output_limit,
    settings,
    serial_requests: args.serialRequests,
    load: cpus === null ? null : { ...args.load, cpus },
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
  const { server, tasks, left_out } = plan;
  const near = unfinished.find(({ manifest }) => isDeepStrictEqual({ ...manifest.plan, server }, plan));
  if (near) {
    throw new Error(
      `run ${near.name} has the same settings but was started on another server (${JSON.stringify(near.manifest.plan.server)}, now ${JSON.stringify(server)}); bring that one back, or give --new`,
    );
  }
  // Which tasks a run has is decided once, before it has results.
  const moved = unfinished.find(({ manifest }) => isDeepStrictEqual({ ...manifest.plan, tasks, left_out }, plan));
  if (moved) {
    throw new Error(
      `run ${moved.name} has the same settings but left out ${moved.manifest.plan.left_out.length} tasks for memory, and Docker's memory would leave out ${left_out.length} now; give Docker the memory it had, or give --new`,
    );
  }
  return undefined;
}

/**
 * The run to take up again, if it is the one these arguments describe: a finished
 * one with trials that have no valid result, or a repair that stopped early.
 */
export function findRepairable(plan: Plan, name: string, resultsDir: string): Run {
  const run = readRuns(resultsDir).find((candidate) => candidate.name === name);
  if (!run) throw new Error(`there is no run ${name}`);
  const { finished_at, repairs } = run.manifest;
  if (finished_at === null && repairs.length === 0) throw new Error(`run ${name} is not finished; go on with it without --repair`);
  if (!isDeepStrictEqual(run.manifest.plan, plan)) {
    throw new Error(`run ${name} was made with other settings or on another server; see bench/results/${name}.run.json`);
  }
  if (finished_at !== null && !run.rows.some(isInfrastructure)) throw new Error(`every trial of run ${name} has a valid result`);
  return run;
}

/** A word for the shell, quoted only when it has to be. */
const quote = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** What goes on with a run that stopped early. --new would start yet another run. */
export function goOn(argv: string[]): string {
  if (!argv.includes("--new")) return "The same command goes on from here";
  const rest = argv.filter((arg) => arg !== "--new").map(quote);
  return `To go on from here: bun bench/run.ts ${rest.join(" ")}`;
}

/** The lock says that no other run is active, so this is some other program. Asked before anything is written. */
function requireFreePort(port: number): void {
  try {
    void Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
  } catch {
    throw new Error(`another program uses port ${port}; choose a free one with --port`);
  }
}

/** The exit code of a run that stopped early: 4 when its server command will not stay up, else 3. */
export const stopCode = (server: ModelServer): number => (server.ended() ? 4 : 3);

/** Tells whoever is not watching. A hook that fails must not change how the run ended. */
function notify(program: string | undefined, text: string): void {
  if (!program) return;
  try {
    const { exitCode } = Bun.spawnSync([program, `monad bench: ${text}`], { timeout: MINUTE_MS, stdio: ["ignore", "ignore", "ignore"] });
    if (exitCode !== 0) console.error(`run: ${program} failed`);
  } catch {
    console.error(`run: ${program} could not be started`);
  }
}

function describePlan(plan: Plan, tasks: Task[]): string {
  const seconds = tasks.reduce(
    (sum, task) => sum + effectiveTimeoutSec(task.agent_timeout_sec, plan.agent_timeout_cap_s),
    0,
  );
  const hours = (seconds * plan.trials * plan.harnesses.length) / 3600;
  const harnesses = plan.harnesses.map(({ id, version }) => `${id} ${version.slice(0, 10)}`).join(", ");
  const { left_out } = plan;
  const which = plan.split === "dev" && left_out.length > 0 ? `: ${left_out.join(", ")}` : "";
  return [
    `${plan.tasks} ${plan.split} tasks, ${plan.trials} trials, ${harnesses}`,
    `${left_out.length} tasks left out for every harness, because they ask for more memory than Docker has${which}`,
    `${plan.tasks * plan.trials * plan.harnesses.length} trials; at most ${hours.toFixed(0)} hours of agent time, without setup and tests`,
  ].join("\n");
}

/** Docker's memory, which decides which tasks a run can have. Waits for Docker as the runner does. */
async function dockerMemory(docker: Docker, signal: AbortSignal): Promise<number | undefined> {
  const giveUp = Date.now() + 30 * MINUTE_MS;
  for (let told = false; Date.now() < giveUp && !signal.aborted; told = true) {
    const memory = await docker.memoryBytes().catch(() => undefined);
    if (memory !== undefined) return memory;
    if (!told) console.log(`waiting since ${clock(new Date())}: Docker does not answer`);
    await Bun.sleep(5000);
  }
  return undefined;
}

/** Waits, as long as it takes, until the model server is ready, and says so every 30 minutes. */
async function firstReady(
  server: ModelServer,
  signal: AbortSignal,
  aborted: Promise<void>,
  log: (line: string) => void,
): Promise<Upstream | string> {
  const since = clock(new Date());
  let told = 0;
  while (!server.current()) {
    const ended = server.ended();
    if (ended) return ended;
    if (signal.aborted) return "it was asked to stop";
    if (Date.now() - told >= 30 * MINUTE_MS) {
      log(`${told ? "still waiting, since" : "waiting since"} ${since}: the model server ${server.why()}`);
      told = Date.now();
    }
    await Promise.race([server.changed(), Bun.sleep(30 * MINUTE_MS), aborted]);
  }
  return server.current()!;
}

/**
 * What the model server is, asked when a run starts as the runner asks before
 * every trial: a server that is not ready, or that is taken away while it is
 * asked, is waited for without a limit, and one that does not answer as it should
 * for up to `waitMs`. Gives the reason when it does not come.
 */
export async function serverAtStart(
  server: ModelServer,
  model: string,
  signal: AbortSignal,
  { waitMs = 30 * MINUTE_MS, log = (line: string) => console.log(line) } = {},
): Promise<ServerInfo | string> {
  const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  let wait: { since: number; generation: number } | undefined;
  for (;;) {
    const ready = await firstReady(server, signal, aborted, log);
    if (typeof ready === "string") return ready;
    const generation = server.generation();
    const info = await inspectServer(ready, model, server.managed).catch((error: Error) => error);
    if (!(info instanceof Error)) return info;
    // Taken away or moved while it was asked: it is waited for again, without a limit.
    if (server.generation() !== generation) continue;
    const problem = `the model server does not answer as a run needs: ${info.message}`;
    if (wait?.generation !== generation) {
      wait = { since: Date.now(), generation };
      log(`waiting since ${clock(new Date(wait.since))}: ${problem}`);
    } else if (Date.now() - wait.since > waitMs) return problem;
    if (signal.aborted) return "it was asked to stop";
    await Promise.race([server.changed(), Bun.sleep(Math.min(5000, waitMs / 10)), aborted]);
  }
}

async function main(args: Arguments, stop: AbortSignal): Promise<number> {
  const dataset = readDataset();
  const docker = new Docker(realDocker);
  const memory = await dockerMemory(docker, stop);
  if (memory === undefined) {
    console.log(`run: stopped, because ${stop.aborted ? "it was asked to stop" : "Docker does not answer"}. ${goOn(process.argv.slice(2))}`);
    return 3;
  }
  const suite = suiteTasks(args.split);
  const leftOut = tooLarge(suite, memory);
  const tasks = suite.filter((task) => !leftOut.includes(task)).slice(0, args.limit);
  const harnesses = args.harnesses.map((spec) => selectHarness(spec));
  const workDir = join(BENCH_DIR, ".jobs");
  // Held until this process ends. A server command is started only by the one run
  // that may be active.
  let lock: RunnerLock | undefined;
  if (args.serverCmd !== undefined) lock = lockRunner([workDir, taskCacheDir()]);
  const server: ModelServer =
    args.serverCmd === undefined
      ? fixedServer(args.endpoint!)
      : startServerCommand(args.serverCmd, (line) => console.log(line));
  try {
    const info = await serverAtStart(server, args.model.served_name, stop);
    if (typeof info === "string") {
      const text = `run: stopped, because ${info}. ${goOn(process.argv.slice(2))}`;
      console.log(text);
      if (!stop.aborted) notify(args.notify, text);
      return stopCode(server);
    }
    const cpus = process.platform === "win32" ? null : availableParallelism();
    const plan = makePlan(args, { dataset, tasks, leftOut, harnesses, server: info, cpus });
    console.log(describePlan(plan, tasks));
    if (args.dryRun) return 0;
    lock ??= lockRunner([workDir, taskCacheDir()]);
    return await runIt(args, { plan, dataset, tasks, harnesses, server, docker, workDir, lock }, stop);
  } finally {
    await server.stop();
  }
}

async function runIt(
  args: Arguments,
  parts: {
    plan: Plan;
    dataset: Dataset;
    tasks: Task[];
    harnesses: Harness[];
    server: ModelServer;
    docker: Docker;
    workDir: string;
    lock: RunnerLock;
  },
  stop: AbortSignal,
): Promise<number> {
  const { plan, dataset, tasks, harnesses, server, docker, workDir, lock } = parts;
  mkdirSync(RESULTS_DIR, { recursive: true });
  requireFreePort(args.port);
  let run: { name: string; manifest: RunManifest } | undefined;
  if (args.repair !== undefined) {
    const broken = findRepairable(plan, args.repair, RESULTS_DIR);
    if (broken.manifest.finished_at === null) console.log(`run ${broken.name}: going on with its repair where it stopped`);
    else console.log(`run ${broken.name}: ${reopen(broken, RESULTS_DIR, new Date())} trials without a valid result are run again`);
    run = broken;
  } else if (!args.startNew) {
    run = findUnfinished(plan, RESULTS_DIR);
    if (run) console.log(`run ${run.name}: going on where it stopped`);
  }
  if (!run) {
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
      voids: {},
      dropped: {},
      server_errors: {},
      repairs: [],
    };
    run = { name: nextRunName(RESULTS_DIR, new Date()), manifest };
    writeJson(manifestPath(RESULTS_DIR, run.name), manifest);
    console.log(`run ${run.name}: started`);
  }
  writeReport();

  const stopped = await runPlan(
    {
      ...run,
      dataset,
      tasks,
      harnesses,
      server,
      batchSize: args.batchSize,
      minFreeBytes: args.minFreeGb * 1e9,
      proxyPort: args.port,
      resultsDir: RESULTS_DIR,
      workDir,
      taskCacheDir: taskCacheDir(),
      lock,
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
      waitMs: 30 * MINUTE_MS,
      pausesMs: [5 * MINUTE_MS, 15 * MINUTE_MS],
      pollMs: 500,
      networkPollMs: 30_000,
      loadAverage: () => loadavg()[0]!,
      loadPollMs: 10_000,
      loadWaitMs: 45 * MINUTE_MS,
      remindMs: 30 * MINUTE_MS,
    },
    stop,
  );
  if (stopped) {
    const text = `run ${run.name}: stopped, because ${stopped}. ${goOn(process.argv.slice(2))}`;
    console.log(text);
    if (!stop.aborted) notify(args.notify, text);
    return stopCode(server);
  }
  writeReport();
  const invalid = readRuns().find(({ name }) => name === run.name)!.rows.filter(isInfrastructure).length;
  const rest = invalid === 0 ? "" : `. ${invalid} trials have no valid result; the same command with --repair ${run.name} runs them again`;
  const text = `run ${run.name}: finished; see bench/REPORT.md${rest}`;
  console.log(text);
  notify(args.notify, text);
  return 0;
}

if (import.meta.main) {
  if (process.argv.length === 2) {
    console.error(USAGE);
    process.exit(1);
  }
  let args: Arguments | undefined;
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => {
      if (stop.signal.aborted) {
        console.log("stopped at once; the next start cleans up what is left");
        process.exit(3);
      }
      console.log("stopping; this can take a minute. Once more stops at once");
      stop.abort();
    });
  }
  try {
    args = parseArguments(process.argv.slice(2));
    process.exit(await main(args, stop.signal));
  } catch (error) {
    const text = `run: ${(error as Error).message}`;
    console.error(text);
    notify(args?.notify, text);
    process.exit(1);
  }
}
