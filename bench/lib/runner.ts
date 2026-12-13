/**
 * Runs a plan: every task, harness and trial, one at a time, in small batches of
 * tasks, until each trial has its row.
 *
 * What it remembers is on disk, so that it can be killed at any moment and
 * started again with the same command:
 *
 * - bench/results/<run>.jsonl: a row is written once, when its trial is decided.
 * - bench/.jobs/<run>/attempts.jsonl: every attempt, with the numbers that rows
 *   have no field for (requests, cached tokens, the harness's own count).
 * - bench/.jobs/<run>/images.json: the Docker images to remove after this batch.
 * - bench/.jobs/<run>/<number>/: Harbor's job directories, transcripts included.
 *
 * In a holdout run the job directories and downloaded tasks are deleted as it
 * goes, and the whole work directory at the end. Only rows stay.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Outcome, outcome, readHarborResult, trialDirectory } from "../collect.ts";
import { type TrialUsage, startProxy } from "../proxy.ts";
import { pruneHoldout } from "./cache.ts";
import { type Docker, composeProject, imageName } from "./docker.ts";
import type { HarborJob } from "./harbor.ts";
import type { Harness } from "./harnesses.ts";
import { SETUP_TIMEOUT_SEC, type TrialSpec, effectiveTimeoutSec, jobConfig, jobTask, trialOrder } from "./job.ts";
import {
  type Row,
  type RunManifest,
  appendLine,
  isInfrastructure,
  manifestPath,
  readLines,
  readRuns,
  repairTail,
  rowTaskId,
  rowsPath,
  writeJson,
} from "./results.ts";
import { completionProblem, inspectServer, serverAnswers, wasFailing } from "./server.ts";
import { type Dataset, type Task, readSuite } from "./suites.ts";

export interface RunnerOptions {
  name: string;
  manifest: RunManifest;
  dataset: Dataset;
  tasks: Task[];
  harnesses: Harness[];
  endpoint: URL;
  /** Tasks per batch. Their images are on disk at the same time. */
  batchSize: number;
  minFreeBytes: number;
  /** Fixed, so that a second runner cannot start: the port is the lock. */
  proxyPort: number;
  resultsDir: string;
  workDir: string;
  taskCacheDir: string;
}

export interface RunnerDeps {
  docker: Docker;
  startHarbor(configPath: string, logPath: string): HarborJob;
  /** Why this machine has no network, or undefined when it has. */
  networkProblem(): Promise<string | undefined>;
  freeBytes(): number;
  log(line: string): void;
  /** How long to wait for a model server that does not answer, before stopping. */
  serverWaitMs: number;
  pollMs: number;
  networkPollMs: number;
}

/** Below this a trial may fail for want of disk, so it is given up and repeated later. */
const DISK_FLOOR_BYTES = 1e9;

/** What Harbor may take on top of its own time limits: the image's start, log copies, shutdown. */
const HARBOR_SLACK_SEC = 1800;

interface Attempt {
  job: string;
  task_id: string;
  harness: string;
  harness_version: string;
  trial: number;
  outcome: Outcome;
  proxy: TrialUsage;
  /** What the harness itself counted. Only a cross-check, never in a row. */
  harness_count: { input: number | null; cached: number | null; output: number | null } | null;
  ended_at: string;
}

/** The run cannot go on now. Nothing is lost, and the same command goes on later. */
class Stop extends Error {}

const keyOf = (row: Pick<Row, "task_id" | "harness" | "harness_version" | "trial">): string =>
  JSON.stringify([row.task_id, row.harness, row.harness_version, row.trial]);

/** A job's directory, and the files next to it that start with the same number. */
const JOB_NAME = /^(\d{5})(\.|$)/;

/** Runs until every trial has a row, or gives the reason it stopped before that. */
export async function runPlan(
  options: RunnerOptions,
  deps: RunnerDeps,
  signal: AbortSignal,
): Promise<string | undefined> {
  const { manifest, dataset, tasks, harnesses, endpoint, resultsDir } = options;
  const { plan } = manifest;
  const { docker, log } = deps;
  // First of all, because it fails when another runner has the port. Nothing on
  // disk and nothing in Docker may be touched before that is known.
  const proxy = startProxy({
    upstream: endpoint.href,
    port: options.proxyPort,
    model: plan.model,
    sampling: plan.sampling,
    maxOutputTokens: plan.max_output_tokens,
  });

  const runDir = join(options.workDir, options.name);
  const attemptsPath = join(runDir, "attempts.jsonl");
  const imagesPath = join(runDir, "images.json");
  const rowsFile = rowsPath(resultsDir, options.name);
  mkdirSync(runDir, { recursive: true });

  for (const path of [rowsFile, attemptsPath]) {
    if (repairTail(path)) log("the last line of an interrupted write was cut off");
  }
  const decided = new Set(readLines<Row>(rowsFile).map(keyOf));
  const attempts = readLines<Attempt>(attemptsPath);
  const tries = (key: string): number => attempts.filter((attempt) => keyOf(attempt) === key).length;
  let jobNumber = attempts.reduce((last, attempt) => Math.max(last, Number(attempt.job)), 0);

  const specs = trialOrder(tasks, harnesses, plan.trials);
  const specKey = (spec: TrialSpec<Task>): string =>
    keyOf({
      task_id: rowTaskId(plan.split, spec.task.id),
      harness: spec.harness.id,
      harness_version: spec.harness.version,
      trial: spec.trial,
    });

  /** Removes a job directory, and the containers if its Harbor was killed. */
  async function discardJob(directory: string): Promise<void> {
    const trial = trialDirectory(directory);
    if (trial && !(await docker.answers())) {
      // The containers can only be found by the trial's name, so that stays, and
      // only that, until a later run can ask Docker.
      rmSync(directory, { recursive: true, force: true });
      mkdirSync(join(directory, trial), { recursive: true });
      return;
    }
    if (trial) await docker.removeTrial(trial);
    for (const path of [directory, `${directory}.config.json`, `${directory}.harbor.log`]) {
      rmSync(path, { recursive: true, force: true });
    }
  }

  /** Job directories that no attempt accounts for, and every one of a holdout run. */
  async function discardLeftovers(): Promise<void> {
    const known = new Set(attempts.map((attempt) => attempt.job));
    const runs = readRuns(resultsDir).filter((run) => run.manifest.plan.split === "holdout");
    for (const name of new Set([options.name, ...runs.map((run) => run.name)])) {
      const directory = join(options.workDir, name);
      const entries = existsSync(directory) ? readdirSync(directory) : [];
      const jobs = new Set(entries.flatMap((entry) => JOB_NAME.exec(entry)?.[1] ?? []));
      const keep = name === options.name && plan.split === "dev" ? known : new Set<string>();
      for (const job of jobs) if (!keep.has(job)) await discardJob(join(directory, job));
    }
  }

  const forgetHoldout = (): void => {
    const { taskCacheDir: cacheDir } = options;
    pruneHoldout({ cacheDir, org: dataset.task_org, dev: readSuite("dev"), holdout: readSuite("holdout") });
  };

  interface Images {
    before: string[];
    used: string[];
  }
  const readImages = (): Images | undefined =>
    existsSync(imagesPath) ? (JSON.parse(readFileSync(imagesPath, "utf8")) as Images) : undefined;

  /** Removes the images that our containers used and that were not there before them. */
  async function removeImages(): Promise<void> {
    const images = readImages();
    // Without Docker the list stays, and the next start works through it.
    if (!images || !(await docker.answers())) return;
    const before = new Set(images.before);
    for (const image of new Set(images.used)) if (!before.has(image)) await docker.removeImage(image);
    rmSync(imagesPath);
  }

  /** Throws unless a trial can start now and get a fair run. */
  async function checkMachine(): Promise<void> {
    if (signal.aborted) throw new Stop("it was asked to stop");
    const free = deps.freeBytes();
    if (free < options.minFreeBytes) {
      throw new Stop(`only ${(free / 1e9).toFixed(1)} GB of disk is free, under the limit of ${options.minFreeBytes / 1e9} GB`);
    }
    if (!(await docker.answers())) throw new Stop("Docker does not answer");
    const giveUp = Date.now() + deps.serverWaitMs;
    while (!(await serverAnswers(endpoint))) {
      if (Date.now() > giveUp) throw new Stop("the model server does not answer");
      if (signal.aborted) throw new Stop("it was asked to stop");
      await Bun.sleep(Math.min(5000, deps.serverWaitMs / 10));
    }
    // It may have been restarted since the last trial, with something else.
    const server = await inspectServer(endpoint, plan.model).catch(() => undefined);
    if (!isDeepStrictEqual(server, plan.server)) throw new Stop("the model server is not the one this run started with");
  }

  /** One try at one trial. Throws Stop, and leaves no trace, when the try itself was cut short. */
  async function attempt(spec: TrialSpec<Task>): Promise<Attempt> {
    const job = String(++jobNumber).padStart(5, "0");
    const jobDir = join(runDir, job);
    const timeoutSec = effectiveTimeoutSec(spec.task.agent_timeout_sec, plan.agent_timeout_cap_s);
    const trial = proxy.open(timeoutSec);
    const config = jobConfig({
      jobName: job,
      jobsDir: runDir,
      taskCacheDir: options.taskCacheDir,
      task: jobTask(spec.task, dataset),
      harness: spec.harness,
      model: {
        name: plan.model,
        context_window: plan.context_window,
        max_output_tokens: plan.max_output_tokens,
      },
      endpoint: { port: proxy.port, path: trial.path },
      agentTimeoutCapSec: plan.agent_timeout_cap_s,
    });
    const configPath = `${jobDir}.config.json`;
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const started = new Date();
    const limitSec =
      spec.task.build_timeout_sec + SETUP_TIMEOUT_SEC + timeoutSec + spec.task.verifier_timeout_sec + HARBOR_SLACK_SEC;
    let reachable: Promise<boolean | undefined> | undefined;
    const containers = docker.watchContainers(started, (project, id) => {
      const name = trialDirectory(jobDir);
      if (spec.harness.runs_on !== "container" || !name || project !== composeProject(name)) return;
      reachable ??= docker.reachesHost(id, "host.docker.internal", proxy.port);
    });
    const networkFailures: number[] = [];
    const askNetwork = async (): Promise<void> => {
      const now = Date.now();
      if (await deps.networkProblem()) networkFailures.push(now);
    };
    const networkChecks: Promise<void>[] = [];
    const networkTimer = setInterval(() => networkChecks.push(askNetwork()), deps.networkPollMs);
    const harborLog = plan.split === "dev" ? `${jobDir}.harbor.log` : "/dev/null";
    const harbor = deps.startHarbor(configPath, harborLog);
    let running = true;
    const exited = harbor.exited.then(() => {
      running = false;
    });
    let cutShort: string | undefined;
    while (running) {
      await Promise.race([exited, Bun.sleep(deps.pollMs)]);
      if (!running) break;
      const name = trialDirectory(jobDir);
      // Harbor writes this file the moment the agent times out or fails. From then
      // on the tests run, and the agent may still be alive in its container.
      if (name && existsSync(join(jobDir, name, "exception.txt"))) await trial.close();
      if (signal.aborted) cutShort = "it was asked to stop";
      else if (deps.freeBytes() < DISK_FLOOR_BYTES) cutShort = "the disk ran full during a trial";
      if (cutShort || Date.now() - started.getTime() > limitSec * 1000) {
        await harbor.stop();
        await exited;
      }
    }
    const usage = await trial.close();
    clearInterval(networkTimer);
    const trialName = trialDirectory(jobDir);
    const { images, outOfMemory, interrupted } = await containers(trialName);
    const open = readImages();
    if (open) writeJson(imagesPath, { ...open, used: [...open.used, ...images] });
    if (!cutShort && !(await docker.answers())) cutShort = "Docker stopped answering during a trial";
    if (cutShort) {
      await discardJob(jobDir);
      throw new Stop(cutShort);
    }
    // Harbor only warns when it cannot remove a container, and an agent left
    // behind would slow down every later trial.
    if (trialName) await docker.removeTrial(trialName);

    networkChecks.push(askNetwork());
    await Promise.all(networkChecks);
    const serverWorks =
      usage.open_at_end === 0 || !wasFailing(await completionProblem(endpoint, plan.model), plan.server.kind);
    const result = readHarborResult(jobDir);
    const own = result?.agent_result;
    const done: Attempt = {
      job,
      task_id: rowTaskId(plan.split, spec.task.id),
      harness: spec.harness.id,
      harness_version: spec.harness.version,
      trial: spec.trial,
      outcome: outcome({
        result,
        usage,
        outOfMemory,
        dockerInterrupted: interrupted,
        proxyReachable: await reachable,
        serverWorks,
        networkFailures,
        harnessVersion: spec.harness.version,
      }),
      proxy: usage,
      harness_count: own
        ? { input: own.n_input_tokens, cached: own.n_cache_tokens, output: own.n_output_tokens }
        : null,
      ended_at: new Date().toISOString(),
    };
    rmSync(configPath, { force: true });
    if (plan.split === "holdout") await discardJob(jobDir);
    return done;
  }

  function record(spec: TrialSpec<Task>, { outcome }: Attempt): void {
    const row: Row = {
      dataset: plan.dataset,
      dataset_version: plan.dataset_version,
      split: plan.split,
      task_id: rowTaskId(plan.split, spec.task.id),
      harness: spec.harness.id,
      harness_version: spec.harness.version,
      monad_commit: spec.harness.build?.commit ?? null,
      model: plan.model,
      endpoint_kind: plan.server.kind,
      trial: spec.trial,
      passed: outcome.passed,
      input_tokens: outcome.input_tokens,
      output_tokens: outcome.output_tokens,
      // Only endpoints without a price are allowed, see checkEndpoint.
      cost_usd: 0,
      wall_ms: outcome.wall_ms,
      scaffold_tokens: outcome.scaffold_tokens,
      error: outcome.error,
      agent_timeout_cap_s: plan.agent_timeout_cap_s,
    };
    appendLine(rowsFile, row);
    decided.add(keyOf(row));
  }

  function progress(spec: TrialSpec<Task>, { outcome }: Attempt, final: boolean): void {
    const count = `${decided.size} of ${specs.length}`;
    // What a holdout task did is not for anyone's eyes.
    if (plan.split === "holdout") {
      log(`${count} trials done`);
      return;
    }
    const { id, version } = spec.harness;
    const what = `${spec.task.id}, ${id} ${version.slice(0, 10)}, trial ${spec.trial}`;
    const how = final ? "" : " (will be tried again)";
    log(`${count}: ${what}: ${outcome.passed ? "passed" : (outcome.error ?? "not passed")}${how}`);
  }

  async function runBatch(batch: Task[]): Promise<void> {
    let pending = specs.filter((spec) => batch.includes(spec.task) && !decided.has(specKey(spec)));
    if (pending.length === 0) return;
    await checkMachine();
    writeJson(imagesPath, { before: await docker.images(), used: batch.map((task) => imageName(task.docker_image)) });
    // A trial without a valid result goes to the back, so that what broke it has
    // time to pass.
    for (let first = true; pending.length > 0; first = false) {
      const again: TrialSpec<Task>[] = [];
      let reason: string | null = null;
      for (const spec of pending) {
        await checkMachine();
        const done = await attempt(spec);
        const final = !isInfrastructure(done.outcome) || tries(specKey(spec)) + 1 >= plan.max_attempts;
        if (final) record(spec, done);
        else {
          again.push(spec);
          reason = done.outcome.error;
        }
        appendLine(attemptsPath, done);
        attempts.push(done);
        progress(spec, done, final);
      }
      // One task can be impossible on this machine. Two tasks failing for every
      // harness is the machine, and going on would spend the night on it.
      if (first && again.length === pending.length && new Set(again.map((spec) => spec.task)).size > 1) {
        throw new Stop(`not one trial of a whole batch was valid; the last reason was "${reason}"`);
      }
      pending = again;
    }
  }

  let stopped: string | undefined;
  try {
    await discardLeftovers();
    await removeImages();
    forgetHoldout();
    for (let start = 0; start < tasks.length; start += options.batchSize) {
      await runBatch(tasks.slice(start, start + options.batchSize));
      await removeImages();
      forgetHoldout();
    }
    manifest.finished_at = new Date().toISOString();
    writeJson(manifestPath(resultsDir, options.name), manifest);
    if (plan.split === "holdout") rmSync(runDir, { recursive: true, force: true });
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
  } finally {
    await proxy.stop();
    await removeImages();
    forgetHoldout();
  }
  return stopped;
}
