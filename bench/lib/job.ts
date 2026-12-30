/**
 * Turns tasks, harnesses, a model and a trial count into Harbor job
 * configurations.
 *
 * One Harbor job is one trial. Harbor can run a whole matrix in one job, but
 * then the order, the retries and the endpoint belong to Harbor: it cannot give
 * each trial its own proxy path to count tokens by, or tell the agent the
 * timeout of the task it is on. Starting Harbor costs about a second.
 */
import { API_KEY_ENV } from "./harbor.ts";
import { type Harness, type Json, fill } from "./harnesses.ts";
import type { Dataset, Task } from "./suites.ts";

/** The part of a task Harbor and the adapters need. */
export interface JobTask {
  /** Harbor's full name, `<org>/<id>`. */
  name: string;
  digest: string;
  agent_timeout_sec: number;
  /** Recorded by Harbor as the trial's dataset. */
  source: string;
}

export interface Model {
  /** The name the server knows the model by. */
  name: string;
  context_window: number;
  max_output_tokens: number;
}

/** Where the proxy listens. `path` may identify the trial; it ends in /v1. */
export interface Endpoint {
  port: number;
  path: string;
  /** How a container reaches this machine. Docker on Linux needs the bridge address. */
  containerHost?: string;
}

export interface TrialSpec<T = JobTask> {
  task: T;
  harness: Harness;
  /** 1-indexed. */
  trial: number;
}

export function jobTask(task: Task, dataset: Dataset): JobTask {
  return {
    name: `${dataset.task_org}/${task.id}`,
    digest: task.digest,
    agent_timeout_sec: task.agent_timeout_sec,
    source: dataset.name,
  };
}

/**
 * The order to run a batch in. Every harness gets its turn before any harness
 * gets a second one, and the first turn rotates, so that a slow hour on this
 * machine, a cold image or a warm prompt cache does not always hit the same
 * harness.
 */
export function trialOrder<T>(tasks: T[], harnesses: Harness[], trials: number): TrialSpec<T>[] {
  const order: TrialSpec<T>[] = [];
  let turn = 0;
  for (const task of tasks) {
    for (let trial = 1; trial <= trials; trial++) {
      for (let i = 0; i < harnesses.length; i++) {
        order.push({ task, harness: harnesses[(turn + i) % harnesses.length]!, trial });
      }
      turn++;
    }
  }
  return order;
}

/** The cap lowers a long task timeout and never raises a short one, as Harbor's max_timeout_sec does. */
export function effectiveTimeoutSec(taskTimeoutSec: number, capSec: number | null): number {
  return capSec === null ? taskTimeoutSec : Math.min(taskTimeoutSec, capSec);
}

/**
 * Failures Harbor names by matching an agent's output against phrases such as
 * "rate limit" or "connection refused". Its default is to skip or void the
 * grade for these, and that depends on how much of the transcript a harness
 * happens to print. Here the verifier decides for every harness alike, and the
 * proxy, not the transcript, says whether the model server was down.
 */
const GRADE_ANYWAY = [
  "ApiError",
  "ApiRateLimitError",
  "ApiInternalServerError",
  "ApiOverloadedError",
  "ApiConnectionClosedError",
  "ApiResponseStalledError",
  "ApiConnectionError",
  "ApiUsageLimitError",
  "ApiProviderResourceNotFoundError",
  "UnknownApiError",
  "NetworkConnectionError",
  "AgentAuthenticationError",
  "AgentVersionTooOldError",
  "ModelNotFoundError",
  "UnsupportedModelParametersError",
  // LiteLLM's own names, raised when the agent runs inside Harbor (terminus-2).
  "APIConnectionError",
  "APIError",
  "APIResponseValidationError",
  "AuthenticationError",
  "BadRequestError",
  "InternalServerError",
  "NotFoundError",
  "PermissionDeniedError",
  "RateLimitError",
  "ServiceUnavailableError",
  "Timeout",
  "UnprocessableEntityError",
  "UnsupportedParamsError",
];
/**
 * harbor_monad/agent.py raises these when monad refused its arguments, or when its
 * binary could not be run at all. Neither is the agent's work, so neither may
 * become a score.
 */
const NEVER_GRADE = ["MonadRefusedError", "MonadCannotStartError"];

const errorPolicy: { [name: string]: Json } = {
  ...Object.fromEntries(
    GRADE_ANYWAY.map((name) => [name, { should_retry: false, should_grade: true, has_valid_reward: true }]),
  ),
  ...Object.fromEntries(
    NEVER_GRADE.map((name) => [name, { should_retry: false, should_grade: false, has_valid_reward: false }]),
  ),
};

/**
 * Installing a harness is not scored, so it gets far more time than Harbor's 360
 * seconds: most of them install Node first, and the amd64 images are translated
 * on this machine.
 */
export const SETUP_TIMEOUT_SEC = 1200;

export interface JobOptions {
  jobName: string;
  jobsDir: string;
  /** Where Harbor keeps task packages; taskCacheDir() outside tests. */
  taskCacheDir: string;
  task: JobTask;
  harness: Harness;
  model: Model;
  endpoint: Endpoint;
  agentTimeoutCapSec: number | null;
}

/** A Harbor JobConfig (src/harbor/models/job/config.py, schema 2) for one trial. */
export function jobConfig(options: JobOptions): { [key: string]: Json } {
  const { task, harness, model, endpoint, agentTimeoutCapSec } = options;
  const timeout = effectiveTimeoutSec(task.agent_timeout_sec, agentTimeoutCapSec);
  // host.docker.internal does not resolve on the host itself.
  const host = harness.runs_on === "host" ? "127.0.0.1" : (endpoint.containerHost ?? "host.docker.internal");
  const agent = fill(harness.agent, {
    version: harness.version,
    model: model.name,
    context_window: model.context_window,
    max_output_tokens: model.max_output_tokens,
    base_url: `http://${host}:${endpoint.port}${endpoint.path}`,
    // Claude Code puts /v1/messages behind its address by itself.
    root_url: `http://${host}:${endpoint.port}${endpoint.path.replace(/\/v1$/, "")}`,
    api_key_env: API_KEY_ENV,
    agent_timeout_sec: timeout,
    // No client may give up on a slow answer before the trial itself ends.
    request_timeout_sec: timeout,
    request_timeout_ms: timeout * 1000,
    ...(harness.build ? { commit: harness.build.commit, dist_dir: harness.build.dir } : {}),
  }) as { [key: string]: Json };
  // An environment holds text, also where the value is a number.
  if (agent.env) agent.env = Object.fromEntries(Object.entries(agent.env).map(([name, value]) => [name, String(value)]));
  return {
    schema_version: 2,
    job_name: options.jobName,
    jobs_dir: options.jobsDir,
    n_samples: 1,
    n_concurrent_trials: 1,
    quiet: true,
    // The runner repeats a trial, by one rule for every harness. Harbor's own
    // retries depend on the error names described above.
    retry: { max_retries: 0 },
    override_error_policy: errorPolicy,
    environment: { type: "docker", delete: true },
    agents: [
      {
        ...agent,
        override_setup_timeout_sec: SETUP_TIMEOUT_SEC,
        ...(agentTimeoutCapSec === null ? {} : { max_timeout_sec: agentTimeoutCapSec }),
      },
    ],
    tasks: [{ name: task.name, ref: task.digest, source: task.source, download_dir: options.taskCacheDir }],
  };
}
