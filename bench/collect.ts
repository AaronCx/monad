/**
 * Turns what one trial left behind into the part of its result row that can
 * differ between trials. Every way a trial can end is decided here, in one place
 * and by one rule for all harnesses.
 *
 * The line that matters is between a result and a try that was never fair. Only
 * the second is repeated, and two things keep that from improving a score:
 *
 * - It is decided without looking at whether the tests passed. If only failures
 *   were repeated, every fault of the machine would turn some of them into passes.
 * - A doubt is a result. A harness that gets another try for its own failure gets
 *   a better score for it, so there has to be a sign that the machine was at fault.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { INFRASTRUCTURE } from "./lib/results.ts";
import type { TrialUsage } from "./proxy.ts";

interface Timing {
  started_at: string | null;
  finished_at: string | null;
}

/** The parts of Harbor's trial result.json (schema 1) that are used here. */
export interface HarborResult {
  agent_info: { version: string | null } | null;
  agent_result: {
    n_input_tokens: number | null;
    n_cache_tokens: number | null;
    n_output_tokens: number | null;
    metadata: { monad?: { scaffold_tokens: number | null } } | null;
  } | null;
  verifier_result: { rewards: { reward?: number } | null } | null;
  /** The first exception of the trial. Harbor drops every later one. */
  exception_info: { exception_type: string; exception_message: string } | null;
  agent_execution: Timing | null;
  verifier: Timing | null;
  reward_valid: boolean;
}

/** The directory of the one trial in a job directory. Its name is Harbor's name for the trial. */
export function trialDirectory(jobDir: string): string | undefined {
  if (!existsSync(jobDir)) return undefined;
  return readdirSync(jobDir, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.includes("__"))
    ?.name;
}

/** Undefined when Harbor did not get as far as writing it. */
export function readHarborResult(jobDir: string): HarborResult | undefined {
  const trial = trialDirectory(jobDir);
  const path = trial && join(jobDir, trial, "result.json");
  if (!path || !existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as HarborResult;
  } catch {
    return undefined;
  }
}

export interface Evidence {
  result: HarborResult | undefined;
  usage: TrialUsage;
  /** Docker reported that a container of this trial ran out of memory. */
  outOfMemory: boolean;
  /** Docker stopped reporting in the middle of the trial, as it does when it is restarted. */
  dockerInterrupted: boolean;
  /** Whether the task's container got an answer from the proxy. Undefined when nobody found out. */
  proxyReachable: boolean | undefined;
  /** Whether the model server could complete a request right after the trial. */
  serverWorks: boolean;
  /** The moments, in ms since 1970, at which this machine had no network. */
  networkFailures: number[];
  /** The version that was asked for. */
  harnessVersion: string;
}

/** The part of a row that one trial decides. */
export interface Outcome {
  passed: boolean;
  input_tokens: number | null;
  output_tokens: number | null;
  wall_ms: number | null;
  scaffold_tokens: number | null;
  error: string | null;
}

/**
 * What Harbor records when the tests could not be started, or when it was told to
 * stop itself. No agent causes these by name. Any other exception without a
 * verdict is a result: either the tests ran and gave none, or the agent had failed
 * before them, and then Harbor does not say what became of the tests.
 */
const TESTS_NOT_RUN = ["AddTestsDirError", "DownloadVerifierDirError", "EnvironmentStartTimeoutError", "CancelledError"];

/** The network is asked every 30 seconds, so it was gone for about that long around a failure. */
const NETWORK_MARGIN_MS = 30_000;

/**
 * The exit code of the agent's command. Only the start of the message is read,
 * because what follows may quote the transcript.
 */
function exitCode(result: HarborResult): number | undefined {
  const message = result.exception_info?.exception_message ?? "";
  const [, harbor, monad] = /^(?:Command failed \(exit (\d+)\)|monad exec exited (\d+))/.exec(message) ?? [];
  const code = harbor ?? monad;
  return code === undefined ? undefined : Number(code);
}

function networkDownDuringTests({ result, networkFailures }: Evidence): boolean {
  const start = Date.parse(result?.verifier?.started_at ?? "");
  const end = Date.parse(result?.verifier?.finished_at ?? "");
  return networkFailures.some((at) => at > start - NETWORK_MARGIN_MS && at < end + NETWORK_MARGIN_MS);
}

const RAN_OUT_OF_MEMORY = "the sandbox ran out of memory";
export const OUT_OF_MEMORY = INFRASTRUCTURE + RAN_OUT_OF_MEMORY;

/** Why a trial is no valid measurement, or undefined when it is one. Never looks at whether it passed. */
function infrastructureFailure(evidence: Evidence): string | undefined {
  const { result, usage, harnessVersion } = evidence;
  if (!result) return "Harbor left no result";
  const exception = result.exception_info?.exception_type;
  if (!result.agent_execution) return `the trial did not get to the agent (${exception ?? "no reason given"})`;
  if (exception === "MonadRefusedError") return "monad exec refused its arguments";
  if (exception === "MonadCannotStartError") return "the monad binary could not be run";
  const version = result.agent_info?.version;
  if (version && version !== harnessVersion) return `version ${version} ran instead of ${harnessVersion}`;

  if (usage.requests === 0) {
    if (evidence.proxyReachable === false) return "the container could not reach the model server";
    // One that crashed or hung before it asked has failed. One that ended as if
    // all was well is not set up right, and a pass would not be the model's.
    if (!exception) return "the harness never called the model";
  } else {
    if (usage.refused === usage.requests) return "the model server refused every request";
    // An error 500 may be about what the model wrote, and a harness may give up at
    // the first one. Only a server that also fails right after is at fault.
    const answeredNone = usage.refused + usage.failed + usage.server_down === usage.requests;
    if (answeredNone && !evidence.serverWorks) return "the model server answered no request";
  }
  // An outage that the harness got past is part of the result. One at the end cut
  // the trial off. Where a request was left open, the server itself has to show
  // that it still works.
  if (usage.down_at_end > 0 || (usage.open_at_end > 0 && !evidence.serverWorks)) return "the model server was down";
  // 137 is a process that was killed. With any other code the agent went on after
  // one of its commands ran out of memory, and that is part of working on the task.
  if (evidence.outOfMemory && exitCode(result) === 137) return RAN_OUT_OF_MEMORY;
  if (networkDownDuringTests(evidence)) return "the network was down while the tests ran";

  if (result.verifier_result?.rewards?.reward === undefined) {
    if (evidence.dockerInterrupted) return "Docker was interrupted";
    if (!exception || TESTS_NOT_RUN.includes(exception)) return `no verdict (${exception ?? "no reward"})`;
    return undefined;
  }
  return result.reward_valid ? undefined : `Harbor voided the verdict (${exception})`;
}

/** What a trial without a valid result leaves. */
export function spoiled(reason: string): Outcome {
  const nothing = { input_tokens: null, output_tokens: null, wall_ms: null, scaffold_tokens: null };
  return { passed: false, ...nothing, error: INFRASTRUCTURE + reason };
}

export function outcome(evidence: Evidence): Outcome {
  const { result, usage } = evidence;
  const failure = infrastructureFailure(evidence);
  if (failure) return spoiled(failure);
  const { agent_execution: time, agent_result: agent, exception_info: exception, verifier_result: verifier } = result!;
  const wall = Date.parse(time?.finished_at ?? "") - Date.parse(time?.started_at ?? "");
  return {
    passed: (verifier?.rewards?.reward ?? 0) >= 1,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    wall_ms: Number.isFinite(wall) ? wall : null,
    scaffold_tokens: agent?.metadata?.monad?.scaffold_tokens ?? null,
    // Only the name: the message may quote the transcript.
    error: exception?.exception_type ?? null,
  };
}
