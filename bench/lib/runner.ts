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
 * - bench/.jobs/<run>/status.json: what the run is doing now, for status.ts.
 * - bench/.jobs/<run>/<number>/: Harbor's job directories, transcripts included.
 *
 * It starts by cleaning up after every earlier run that was cut off, not only
 * after the one it goes on with. An image or a container left on this disk by one
 * run would count as somebody else's in the next.
 *
 * In a holdout run the job directories and downloaded tasks are deleted as it
 * goes, and the whole work directory at the end. Only rows stay.
 *
 * Two kinds of try are void: not counted at all, and made again later. One during
 * which the model server was not ready from start to end, because its machine was
 * needed by someone else or it was lost; for a loss at most three times, because
 * the trial's own requests may be what brings the server down. And one during
 * which this machine, which runs the tools, containers and tests of every trial,
 * was too busy (see RunnerDeps.loadAverage); that one at most three times.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type HarborResult, type Outcome, OUT_OF_MEMORY, outcome, readHarborResult, spoiled, trialDirectory } from "../collect.ts";
import { type TrialUsage, startProxy } from "../proxy.ts";
import { pruneHoldout } from "./cache.ts";
import { type Docker, composeProject, imageName } from "./docker.ts";
import type { HarborJob } from "./harbor.ts";
import type { Harness } from "./harnesses.ts";
import { SETUP_TIMEOUT_SEC, type TrialSpec, effectiveTimeoutSec, jobConfig, jobTask, trialOrder } from "./job.ts";
import { type RunnerLock, lockRunner } from "./lock.ts";
import type { ModelServer } from "./model-server.ts";
import {
  INFRASTRUCTURE,
  type Row,
  type RunManifest,
  appendLine,
  clock,
  harnessName,
  isInfrastructure,
  manifestPath,
  readLines,
  readRuns,
  repairTail,
  rowTaskId,
  rowsMisfit,
  rowsPath,
  trialKey,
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
  server: ModelServer;
  /** Tasks per batch. Their images are on disk at the same time. */
  batchSize: number;
  minFreeBytes: number;
  proxyPort: number;
  resultsDir: string;
  workDir: string;
  taskCacheDir: string;
  /** Given when the caller holds the lock on `workDir` and `taskCacheDir` already. */
  lock?: RunnerLock;
}

export interface RunnerDeps {
  docker: Docker;
  startHarbor(configPath: string, logPath: string): HarborJob;
  /** Ends what an earlier runner's Harbor is still doing in this directory. */
  endOrphans(workDir: string): Promise<void>;
  /** Why this machine has no network, or undefined when it has. */
  networkProblem(): Promise<string | undefined>;
  freeBytes(): number;
  log(line: string): void;
  /** How long a fault of the machine may last before the run stops. */
  waitMs: number;
  /** The pause before a trial's second try, its third, and every later one. */
  pausesMs: number[];
  pollMs: number;
  networkPollMs: number;
  /** This machine's 1-minute load average. Only asked when the plan has a load rule. */
  loadAverage(): number;
  /** How often the load is sampled during a trial, and asked while waiting for it to fall. */
  loadPollMs: number;
  /** How long a trial waits for the load to fall before it starts anyway. */
  loadWaitMs: number;
  /** How often a wait that goes on is told again. */
  remindMs: number;
}

/** How often a trial is void because this machine was too busy, before its next try counts whatever the load. */
export const MAX_LOAD_VOIDS = 3;

/**
 * How often a trial is void because the model server was lost during it, before
 * such a try counts as a failure of the infrastructure. A server that crashes on
 * the trial's own requests would otherwise have it made again for ever. A server
 * taken down for someone else voids a try as often as it happens.
 */
export const MAX_LOST_VOIDS = 3;

/** Below this a trial may fail for want of disk, so it is given up and repeated later. */
const DISK_FLOOR_BYTES = 1e9;

/** What Harbor may take on top of its own time limits: the image's start, log copies, shutdown. */
const HARBOR_SLACK_SEC = 1800;

interface Attempt {
  job: string;
  started_at: string;
  /** The same for all attempts of one round of a batch, see runBatch. */
  round: string;
  /** Whether that round was of trials that had been tried before. */
  repeat: boolean;
  task_id: string;
  harness: string;
  harness_version: string;
  trial: number;
  outcome: Outcome;
  proxy: TrialUsage;
  /** What the harness itself counted. Only a cross-check, never in a row. */
  harness_count: { input: number | null; cached: number | null; output: number | null } | null;
  ended_at: string;
  /** Why the run ended with this try, when it did. */
  stop?: string;
  /** Set when the try does not count at all and is made again later. */
  void?: VoidKind;
  /** Set when the model server was lost during the try, and not taken down for someone else. */
  lost?: true;
  /** The 1-minute load average sampled during the try, or null without a load rule. */
  load: { mean: number; max: number } | null;
}

export type VoidKind = "server" | "load";

/** What the model server was when a try began. */
interface ServerMark {
  generation: number;
  yields: number;
}

/** The run cannot go on now. Nothing is lost, and the same command goes on later. */
class Stop extends Error {}

/** A job's directory, and the files next to it that start with the same number. */
const JOB_NAME = /^(\d{5})(\.|$)/;

/**
 * The load while the agent worked. Pulling an image and installing a harness do
 * not count, since some harnesses install far more than others. Neither do the
 * tests: they run a solution that works, and fail at once on one that does not,
 * so their load would void passes and keep failures. Without the agent's start
 * Harbor did not get to it, and the whole try counts. An agent too quick for a
 * sample of its own is stood for by the last one before it ended.
 */
function loadDuring(samples: { at: number; value: number }[], result: HarborResult | undefined): { mean: number; max: number } {
  const start = Date.parse(result?.agent_execution?.started_at ?? "");
  const end = Date.parse(result?.agent_execution?.finished_at ?? "");
  const before = samples.filter(({ at }) => Number.isNaN(end) || at <= end);
  const inside = before.filter(({ at }) => Number.isNaN(start) || at >= start);
  const values = [inside, before.slice(-1), samples.slice(0, 1)].find((some) => some.length > 0)!.map(({ value }) => value);
  const round2 = (value: number): number => Math.round(value * 100) / 100;
  return { mean: round2(values.reduce((sum, value) => sum + value, 0) / values.length), max: round2(Math.max(...values)) };
}

/**
 * Cuts a list into parts of `size` or one less. A last part of one task would have
 * nothing to show that the machine works when every trial of that task is invalid.
 */
export function batches<T>(items: T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let rest = items, left = Math.ceil(items.length / size); left > 0; left--) {
    const length = Math.ceil(rest.length / left);
    parts.push(rest.slice(0, length));
    rest = rest.slice(length);
  }
  return parts;
}

/** Runs until every trial has a row, or gives the reason it stopped before that. */
export async function runPlan(
  options: RunnerOptions,
  deps: RunnerDeps,
  signal: AbortSignal,
): Promise<string | undefined> {
  // Before anything else: nothing on disk and nothing in Docker may be touched
  // while another run is active.
  const lock = options.lock ?? lockRunner([options.workDir, options.taskCacheDir]);
  try {
    return await runLocked(options, deps, signal);
  } finally {
    if (!options.lock) lock.release();
  }
}

async function runLocked(options: RunnerOptions, deps: RunnerDeps, signal: AbortSignal): Promise<string | undefined> {
  const { manifest, dataset, harnesses, server, resultsDir } = options;
  const { plan } = manifest;
  const { docker, log } = deps;
  // Rows are written in the order tasks are run. In the order of holdout.txt, the
  // n-th label in a results file would be the n-th line of the list.
  const label = (task: Task): string => rowTaskId(plan.split, task.id);
  const tasks =
    plan.split === "holdout" ? options.tasks.toSorted((a, b) => (label(a) < label(b) ? -1 : 1)) : options.tasks;
  const proxy = startProxy({
    upstream: () => server.current(),
    port: options.proxyPort,
    model: plan.model,
    settings: plan.settings,
    maxOutputTokens: plan.max_output_tokens,
    oneAtATime: plan.serial_requests && plan.server.slots === 1,
  });

  const runDir = join(options.workDir, options.name);
  const attemptsPath = join(runDir, "attempts.jsonl");
  const rowsFile = rowsPath(resultsDir, options.name);
  const specs = trialOrder(tasks, harnesses, plan.trials);
  const specKey = (spec: TrialSpec<Task>): string =>
    trialKey({
      task_id: label(spec.task),
      harness: spec.harness.id,
      harness_version: spec.harness.version,
      trial: spec.trial,
    });

  let attempts: Attempt[] = [];
  const decided = new Set<string>();
  let jobNumber = 0;

  /** Job numbers that have anything on disk. */
  const jobsIn = (directory: string): string[] => [
    ...new Set((existsSync(directory) ? readdirSync(directory) : []).flatMap((entry) => JOB_NAME.exec(entry)?.[1] ?? [])),
  ];

  function readState(): void {
    mkdirSync(runDir, { recursive: true });
    for (const path of [rowsFile, attemptsPath]) {
      if (repairTail(path)) log("the last line of an interrupted write was cut off");
    }
    const rows = readLines<Row>(rowsFile);
    const planned = new Set(specs.map(specKey));
    const misfit =
      rowsMisfit(plan, rows) ??
      (rows.every((row) => planned.has(trialKey(row))) ? undefined : "there is a row of a task that this run does not have");
    if (misfit) throw new Error(`the rows of run ${options.name} do not fit its plan: ${misfit}`);
    for (const row of rows) decided.add(trialKey(row));
    attempts = readLines<Attempt>(attemptsPath);
    // A number is never used twice: what a killed run left under it is not ours.
    jobNumber = Math.max(0, ...[...attempts.map((attempt) => attempt.job), ...jobsIn(runDir)].map(Number));
  }

  /**
   * The tries of each trial that count toward the limit, and whether the last round
   * says that the machine is at fault. It does when nothing in it worked and more
   * than one task has been tried since something last did. Such a round says
   * nothing about its trials, so it does not count. One task alone may just be
   * impossible here, and its tries do count, or the run would never end. The same
   * goes for a repair, where only trials are left that failed before, for a round
   * of trials that were all void before, which the others went ahead of, and for a
   * round that a try ended by stopping the run: that try would be first again at
   * every start, and nothing after it would ever be tried.
   */
  function countTries(): { tries: Map<string, number>; machineFailed: boolean } {
    // An agent that ran out of memory had everything it needed up to then. So did
    // a try that counted because the server was lost during it: the machine
    // passed its checks before it, and the server came back after it.
    const worked = ({ outcome, lost, stop }: Attempt): boolean =>
      (lost === true && stop === undefined) || !isInfrastructure(outcome) || outcome.error === OUT_OF_MEMORY;
    const since = manifest.repairs.at(-1)?.at ?? "";
    const rounds = new Map<string, Attempt[]>();
    const everVoid = new Set<string>();
    // Rounds where every trial had a void try before: only trials that were held back, like a repeat.
    const heldBack = new Map<string, boolean>();
    for (const attempt of attempts) {
      if (attempt.ended_at <= since) continue;
      if (attempt.void) {
        everVoid.add(trialKey(attempt));
        continue;
      }
      rounds.set(attempt.round, [...(rounds.get(attempt.round) ?? []), attempt]);
      heldBack.set(attempt.round, (heldBack.get(attempt.round) ?? true) && everVoid.has(trialKey(attempt)));
    }
    const tries = new Map<string, number>();
    let machineFailed = false;
    let triedInVain = new Set<string>();
    for (const round of rounds.values()) {
      const last = round.findLastIndex(worked);
      if (last >= 0) triedInVain = new Set();
      for (const attempt of round.slice(last + 1)) triedInVain.add(attempt.task_id);
      const cut = round.some((attempt) => attempt.stop !== undefined);
      const firstLook = !round[0]!.repeat && !heldBack.get(round[0]!.round);
      machineFailed = !cut && last < 0 && firstLook && triedInVain.size > 1 && manifest.repairs.length === 0;
      if (machineFailed) continue;
      for (const attempt of round) tries.set(trialKey(attempt), (tries.get(trialKey(attempt)) ?? 0) + 1);
    }
    return { tries, machineFailed };
  }

  const stopIfAsked = (): void => {
    if (signal.aborted) throw new Stop("it was asked to stop");
  };

  /** Sleeps until the time is over, `wake` settles or the run is asked to stop. */
  const pause = (ms: number, wake?: Promise<void>): Promise<void> =>
    new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      signal.addEventListener("abort", end);
      void wake?.then(end);
      if (signal.aborted) end();
    });

  /** What the run does now, for status.ts. Rewritten whole at every change. */
  const status: { pid: number; waiting: { for: string; since: string } | null; trial_since: string | null } = {
    pid: process.pid,
    waiting: null,
    trial_since: null,
  };
  const statusPath = join(runDir, "status.json");
  const tellStatus = (change: Partial<typeof status>): void => {
    Object.assign(status, change);
    if (existsSync(runDir)) writeJson(statusPath, status);
  };

  /**
   * Says once what the run waits for, with the time, and again every `remindMs`
   * while the wait lasts, never more often. Nothing may hold a run without saying
   * so. status.ts always sees the latest reason.
   */
  function waiting(what: string): { remind(now?: string): void; done(): void } {
    const since = new Date();
    let told = Date.now();
    log(`waiting since ${clock(since)}: ${what}`);
    tellStatus({ waiting: { for: what, since: since.toISOString() } });
    return {
      remind(now = what) {
        if (now !== what) tellStatus({ waiting: { for: now, since: since.toISOString() } });
        what = now;
        if (Date.now() - told < deps.remindMs) return;
        told = Date.now();
        log(`still waiting, since ${clock(since)}: ${what}`);
      },
      done: () => tellStatus({ waiting: null }),
    };
  }

  /** Asks again and again until there is no problem, and gives the problem that stays. */
  async function outwait(problem: () => Promise<string | undefined>): Promise<string | undefined> {
    const giveUp = Date.now() + deps.waitMs;
    let wait: ReturnType<typeof waiting> | undefined;
    try {
      for (;;) {
        const now = await problem();
        if (!now) return undefined;
        stopIfAsked();
        if (Date.now() > giveUp) return now;
        if (wait) wait.remind(now);
        else wait = waiting(now);
        await pause(Math.min(5000, deps.waitMs / 10));
        stopIfAsked();
      }
    } finally {
      wait?.done();
    }
  }

  /** Waits, as long as it takes, until the model server is ready. */
  async function waitForServer(): Promise<void> {
    if (server.current()) return;
    const what = (): string => `the model server ${server.why()}`;
    const wait = waiting(what());
    try {
      while (!server.current()) {
        const ended = server.ended();
        if (ended) throw new Stop(ended);
        await pause(deps.remindMs, server.changed());
        stopIfAsked();
        if (!server.current()) wait.remind(what());
      }
    } finally {
      wait.done();
    }
  }

  const loadText = (value: number): string => value.toFixed(1);

  /** Waits, up to `loadWaitMs`, until this machine is quiet enough for a trial. */
  async function waitForLoad(): Promise<void> {
    if (!plan.load) return;
    const limit = plan.load.start * plan.load.cpus;
    const what = (): string => `the 1-minute load average is ${loadText(deps.loadAverage())}, and a trial starts under ${loadText(limit)}`;
    if (deps.loadAverage() < limit) return;
    const wait = waiting(what());
    const giveUp = Date.now() + deps.loadWaitMs;
    try {
      while (deps.loadAverage() >= limit) {
        if (Date.now() >= giveUp) {
          log(`the load stayed high for ${Math.round(deps.loadWaitMs / 60_000)} min; the trial starts anyway`);
          return;
        }
        await pause(deps.loadPollMs);
        stopIfAsked();
        wait.remind(what());
      }
    } finally {
      wait.done();
    }
  }

  /** Removes a job directory, and the containers if its Harbor was killed. */
  async function discardJob(directory: string): Promise<void> {
    const trial = trialDirectory(directory);
    const gone = trial === undefined || (await docker.removeTrial(trial));
    for (const path of [directory, `${directory}.config.json`, `${directory}.harbor.log`]) {
      rmSync(path, { recursive: true, force: true });
    }
    // The containers can only be found by the trial's name, so that stays, and
    // only that, until Docker has removed them.
    if (!gone) mkdirSync(join(directory, trial), { recursive: true });
  }

  /** The work directories of all runs, this one included. */
  const workDirs = (): { directory: string; holdout: boolean }[] => {
    const others = readRuns(resultsDir).filter((run) => run.name !== options.name);
    return [
      ...others.map(({ name, manifest }) => ({ name, holdout: manifest.plan.split === "holdout" })),
      { name: options.name, holdout: plan.split === "holdout" },
    ]
      .map(({ name, holdout }) => ({ directory: join(options.workDir, name), holdout }))
      .filter(({ directory }) => existsSync(directory));
  };

  /** Job directories that no attempt accounts for, and every one of a holdout run. */
  async function discardLeftovers(): Promise<void> {
    for (const { directory, holdout } of workDirs()) {
      const attemptsFile = join(directory, "attempts.jsonl");
      repairTail(attemptsFile);
      const known = new Set(holdout ? [] : readLines<Attempt>(attemptsFile).map((attempt) => attempt.job));
      for (const job of jobsIn(directory)) {
        const path = join(directory, job);
        const trial = trialDirectory(path);
        const onlyName = trial !== undefined && readdirSync(join(path, trial)).length === 0;
        if (!known.has(job) || onlyName) await discardJob(path);
      }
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
  const imagesPath = (directory: string): string => join(directory, "images.json");
  const readImages = (directory: string): Images | undefined =>
    existsSync(imagesPath(directory)) ? (JSON.parse(readFileSync(imagesPath(directory), "utf8")) as Images) : undefined;

  /** Writes down what is here and what this batch will bring, before it brings it. */
  async function expectImages(batch: Task[]): Promise<void> {
    let present: string[] | undefined;
    const problem = await outwait(async () => {
      present = await docker.images();
      return present ? undefined : "Docker does not answer";
    });
    if (!present) throw new Stop(problem!);
    // What could not be removed before is still ours, although it is present now.
    const left = readImages(runDir);
    const ours = left ? left.used.filter((image) => !left.before.includes(image)) : [];
    writeJson(imagesPath(runDir), {
      before: present.filter((image) => !ours.includes(image)),
      used: [...ours, ...batch.map((task) => imageName(task.docker_image))],
    });
  }

  /** Removes the images that our containers used and that were not there before them, for every run. */
  async function removeImages(): Promise<void> {
    // The lists stay, and the next start works through them.
    if (!(await docker.answers())) return;
    for (const { directory } of workDirs()) {
      const images = readImages(directory);
      if (!images) continue;
      const before = new Set(images.before);
      const ours = [...new Set(images.used)].filter((image) => !before.has(image));
      for (const image of ours) await docker.removeImage(image);
      // Docker keeps an image that something still uses, and one that is gone
      // needs no second try. Without an answer everything stays on the list.
      const after = await docker.images();
      const used = ours.filter((image) => after?.includes(image) ?? true);
      if (used.length > 0) writeJson(imagesPath(directory), { before: images.before, used });
      else rmSync(imagesPath(directory));
    }
  }

  /** What would keep a trial from a fair run if it started now. */
  async function machineProblem(): Promise<string | undefined> {
    const free = deps.freeBytes();
    if (free < options.minFreeBytes) {
      return `only ${(free / 1e9).toFixed(1)} GB of disk is free, under the limit of ${options.minFreeBytes / 1e9} GB`;
    }
    if (!(await docker.answers())) return "Docker does not answer";
    const network = await deps.networkProblem();
    if (network) return network;
    const upstream = server.current();
    if (!upstream) return `the model server ${server.why()}`;
    if (!(await serverAnswers(upstream))) return "the model server does not answer";
    // It may have been restarted since the last trial, with something else.
    const info = await inspectServer(upstream, plan.model, server.managed).catch((error: Error) => error);
    if (info instanceof Error) return `the model server cannot be told from another one: ${info.message}`;
    if (!isDeepStrictEqual(info, plan.server)) return "the model server is not the one this run started with";
    return completionProblem(upstream, plan.model, signal);
  }

  /**
   * Waits until a trial can start and get a fair run, and gives the state of the
   * model server it starts with. Throws when that does not come. The load comes
   * first, because its wait can be long, and what the machine checks find has to
   * hold when the trial starts.
   */
  async function checkMachine(): Promise<ServerMark> {
    for (;;) {
      stopIfAsked();
      await waitForServer();
      // A yield is also a change of generation, so the two are taken together.
      const mark = { generation: server.generation(), yields: server.yields() };
      const moved = (): boolean => server.generation() !== mark.generation;
      await waitForLoad();
      if (moved()) continue;
      const problem = await outwait(async () => (moved() ? undefined : machineProblem()));
      if (moved()) continue;
      if (problem) throw new Stop(problem);
      stopIfAsked();
      return mark;
    }
  }

  /** Voids of a trial since the last repair that `which` picks. */
  const voidsOf = (key: string, which: (attempt: Attempt) => boolean): number => {
    const since = manifest.repairs.at(-1)?.at ?? "";
    return attempts.filter((attempt) => which(attempt) && attempt.ended_at > since && trialKey(attempt) === key).length;
  };
  const loadVoids = (key: string): number => voidsOf(key, (attempt) => attempt.void === "load");
  const lostVoids = (key: string): number => voidsOf(key, (attempt) => attempt.void === "server" && attempt.lost === true);

  /**
   * One try at one trial. `stop` is set when the run has to end with it. A try
   * that a person cut short leaves no trace. One that the machine cut short
   * counts, or a harness that fills the disk would get new tries forever.
   */
  async function attempt(
    spec: TrialSpec<Task>,
    round: Pick<Attempt, "round" | "repeat">,
    mark: ServerMark,
  ): Promise<{ done: Attempt; stop: string | undefined }> {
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
    tellStatus({ trial_since: started.toISOString() });
    const loads: { at: number; value: number }[] = [];
    const sampleLoad = (): void => {
      if (plan.load) loads.push({ at: Date.now(), value: deps.loadAverage() });
    };
    sampleLoad();
    const loadTimer = setInterval(sampleLoad, deps.loadPollMs);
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
    let stop: string | undefined;
    let asked = false;
    // A try that the model server was taken from, or lost during, is never a result.
    const serverLost = (): boolean => server.generation() !== mark.generation || !server.current();
    while (running) {
      await Promise.race([exited, Bun.sleep(deps.pollMs)]);
      if (!running) break;
      const name = trialDirectory(jobDir);
      // Harbor writes this file the moment the agent times out or fails. From then
      // on the tests run, and the agent may still be alive in its container.
      if (name && existsSync(join(jobDir, name, "exception.txt"))) await trial.close();
      asked = signal.aborted;
      if (!asked && deps.freeBytes() < DISK_FLOOR_BYTES) stop = "the disk ran full during a trial";
      if (asked || stop || serverLost() || Date.now() - started.getTime() > limitSec * 1000) {
        await harbor.stop();
        await exited;
      }
    }
    const usage = await trial.close();
    clearInterval(networkTimer);
    clearInterval(loadTimer);
    sampleLoad();
    const result = readHarborResult(jobDir);
    const load = plan.load ? loadDuring(loads, result) : null;
    const trialName = trialDirectory(jobDir);
    const { images, outOfMemory, interrupted } = await containers(trialName);
    const expected = readImages(runDir);
    if (expected) writeJson(imagesPath(runDir), { ...expected, used: [...expected.used, ...images] });
    try {
      if (asked) stopIfAsked();
      stop ??= await outwait(async () =>
        (await docker.answers()) ? undefined : "Docker stopped answering during a trial",
      );
    } catch (error) {
      await discardJob(jobDir);
      throw error;
    }
    networkChecks.push(askNetwork());
    await Promise.all(networkChecks);
    const upstream = server.current();
    const serverWorks =
      usage.open_at_end === 0 ||
      (upstream !== undefined && !wasFailing(await completionProblem(upstream, plan.model), plan.server.kind));

    // A try that stopped the run counts, see countTries; any other may be void.
    // Decided after the last check of the server: a change during that check
    // would otherwise turn a void try into a counted one.
    const busy = load !== null && plan.load !== null && load.mean > plan.load.void * plan.load.cpus;
    const moved = serverLost();
    // Taken down for someone else, the server says nothing about the trial. Lost,
    // it may have been brought down by the trial's own requests.
    const lost = moved && server.yields() === mark.yields;
    const voided: VoidKind | undefined = stop
      ? undefined
      : moved
        ? !lost || lostVoids(specKey(spec)) < MAX_LOST_VOIDS
          ? "server"
          : undefined
        : busy && loadVoids(specKey(spec)) < MAX_LOAD_VOIDS
          ? "load"
          : undefined;
    // Harbor only warns when it cannot remove a container, and an agent left
    // behind would slow down every later trial. A try cut short for the model
    // server leaves nothing worth reading.
    if (stop || voided === "server") await discardJob(jobDir);
    else if (trialName) await docker.removeTrial(trialName);
    const own = result?.agent_result;
    const evidence = {
      result,
      usage,
      outOfMemory,
      dockerInterrupted: interrupted,
      proxyReachable: await reachable,
      serverWorks,
      networkFailures,
      harnessVersion: spec.harness.version,
    };
    const voidReason = {
      server: "the model server was not ready from the start of the try to its end",
      load: `this machine was too busy: a mean load of ${loadText(load?.mean ?? 0)}, over ${loadText((plan.load?.void ?? 0) * (plan.load?.cpus ?? 0))}`,
    };
    const done: Attempt = {
      job,
      started_at: started.toISOString(),
      ...round,
      task_id: label(spec.task),
      harness: spec.harness.id,
      harness_version: spec.harness.version,
      trial: spec.trial,
      outcome: stop
        ? spoiled(stop)
        : voided
          ? spoiled(voidReason[voided])
          : moved
            ? spoiled(`the model server was lost during the try, also after ${MAX_LOST_VOIDS} void tries`)
            : outcome(evidence),
      proxy: usage,
      harness_count: own
        ? { input: own.n_input_tokens, cached: own.n_cache_tokens, output: own.n_output_tokens }
        : null,
      ended_at: new Date().toISOString(),
      ...(stop ? { stop } : {}),
      ...(voided ? { void: voided } : {}),
      ...(lost ? { lost: true as const } : {}),
      load,
    };
    tellStatus({ trial_since: null });
    rmSync(configPath, { force: true });
    if (plan.split === "holdout") await discardJob(jobDir);
    return { done, stop };
  }

  function record(spec: TrialSpec<Task>, { outcome, proxy: usage, load }: Attempt): void {
    const row: Row = {
      dataset: plan.dataset,
      dataset_version: plan.dataset_version,
      split: plan.split,
      task_id: label(spec.task),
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
      queue_ms: usage.queue_ms,
      load_mean: load?.mean ?? null,
      load_max: load?.max ?? null,
      // Only after the last void does a try count whatever the load. A row without a result has nothing to mark.
      load_over_limit:
        !isInfrastructure(outcome) && load !== null && plan.load !== null && load.mean > plan.load.void * plan.load.cpus,
    };
    // From the file, because that is what everybody else reads.
    if (readLines<Row>(rowsFile).some((other) => trialKey(other) === trialKey(row))) {
      throw new Error(`a trial of run ${options.name} has a row already; something else writes to its results`);
    }
    appendLine(rowsFile, row);
    decided.add(trialKey(row));
  }

  function progress(spec: TrialSpec<Task>, { outcome, void: voided }: Attempt, final: boolean): void {
    const count = `${decided.size} of ${specs.length}`;
    // What a holdout task did is not for anyone's eyes.
    if (plan.split === "holdout") {
      log(`${count} trials done${voided ? `; a try was void (${voided})` : ""}`);
      return;
    }
    const { id, version } = spec.harness;
    const what = `${spec.task.id}, ${id} ${version.slice(0, 10)}, trial ${spec.trial}`;
    if (voided) {
      log(`${count}: ${what}: void, because ${outcome.error!.slice(INFRASTRUCTURE.length)}; it runs again later`);
      return;
    }
    const how = final ? "" : " (will be tried again)";
    log(`${count}: ${what}: ${outcome.passed ? "passed" : (outcome.error ?? "not passed")}${how}`);
  }

  /** Waits until the last invalid try is far enough away for another one to be worth it. */
  async function pauseBefore(round: TrialSpec<Task>[], tries: Map<string, number>): Promise<void> {
    const keys = new Set(round.map(specKey));
    const last = attempts.findLast((attempt) => keys.has(trialKey(attempt)))!;
    const most = Math.max(...round.map((spec) => tries.get(specKey(spec)) ?? 0));
    const length = deps.pausesMs[Math.min(most, deps.pausesMs.length) - 1] ?? 0;
    // Counted from the try itself, so that starting the run again does not skip it.
    const ms = Math.min(length, Date.parse(last.ended_at) + length - Date.now());
    if (ms <= 0) return;
    const what = `waiting ${Math.ceil(ms / 60_000)} min to try ${round.length} trials again; the last reason was "${last.outcome.error}"`;
    log(what);
    tellStatus({ waiting: { for: what, since: new Date().toISOString() } });
    await pause(ms);
    tellStatus({ waiting: null });
    stopIfAsked();
  }

  /**
   * Runs the open trials of a batch in rounds. Trials that were not tried yet go
   * first, which gives whatever spoiled the others time to pass. When only those
   * are left there is a pause before each round.
   */
  async function runBatch(batch: Task[]): Promise<void> {
    const open = (): TrialSpec<Task>[] =>
      specs.filter((spec) => batch.includes(spec.task) && !decided.has(specKey(spec)));
    if (open().length === 0) return;
    await checkMachine();
    await expectImages(batch);
    for (let left = open(); left.length > 0; left = open()) {
      const { tries } = countTries();
      const fresh = left.filter((spec) => !tries.has(specKey(spec)));
      const repeat = fresh.length === 0;
      if (repeat) await pauseBefore(left, tries);
      const round = String(jobNumber + 1).padStart(5, "0");
      let counted = false;
      for (const spec of repeat ? left : fresh) {
        const mark = await checkMachine();
        const { done, stop } = await attempt(spec, { round, repeat }, mark);
        const final =
          !done.void && (!isInfrastructure(done.outcome) || (tries.get(specKey(spec)) ?? 0) + 1 >= plan.max_attempts);
        const name = harnessName(spec.harness);
        const dropped = Object.entries(done.proxy.dropped);
        if (dropped.length > 0) {
          const counts = manifest.dropped[name] ?? {};
          for (const [field, count] of dropped) counts[field] = (counts[field] ?? 0) + count;
          manifest.dropped[name] = counts;
        }
        const { failed, refused } = done.proxy;
        const errors = !done.void && failed + refused > 0;
        if (errors) {
          const counts = manifest.server_errors[name] ?? { tries: 0, failed: 0, refused: 0 };
          manifest.server_errors[name] = {
            tries: counts.tries + 1,
            failed: counts.failed + failed,
            refused: counts.refused + refused,
          };
        }
        if (final) record(spec, done);
        else if (done.void) {
          const voids = manifest.voids[name] ?? { server: 0, load: 0 };
          voids[done.void]++;
          manifest.voids[name] = voids;
        } else manifest.repeats[name] = (manifest.repeats[name] ?? 0) + 1;
        if (!final || dropped.length > 0 || errors) writeJson(manifestPath(resultsDir, options.name), manifest);
        counted ||= !done.void;
        appendLine(attemptsPath, done);
        attempts.push(done);
        progress(spec, done, final);
        if (stop) throw new Stop(stop);
      }
      // Going on would spend the night on it. A round of void tries says nothing.
      if (counted && countTries().machineFailed) {
        const reason = attempts.at(-1)!.outcome.error;
        throw new Stop(`not one trial of a whole batch was valid; the last reason was "${reason}"`);
      }
    }
  }

  let stopped: string | undefined;
  try {
    readState();
    tellStatus({});
    await deps.endOrphans(options.workDir);
    const noDocker = await outwait(async () => ((await docker.answers()) ? undefined : "Docker does not answer"));
    // Files are deleted without Docker too. Its containers and images are not, so
    // without it there is no starting.
    await discardLeftovers();
    await removeImages();
    forgetHoldout();
    if (noDocker) throw new Stop(noDocker);
    for (const batch of batches(tasks, options.batchSize)) {
      await runBatch(batch);
      await removeImages();
      forgetHoldout();
    }
    manifest.finished_at = new Date().toISOString();
    writeJson(manifestPath(resultsDir, options.name), manifest);
    if (plan.split === "holdout") {
      rmSync(attemptsPath, { force: true });
      rmSync(statusPath, { force: true });
      // What is left is the name of an image or a container that Docker would not
      // remove yet. A later run needs it.
      if (readdirSync(runDir).length === 0) rmSync(runDir, { recursive: true });
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
  } finally {
    rmSync(statusPath, { force: true });
    await proxy.stop();
    await removeImages();
    forgetHoldout();
  }
  return stopped;
}
