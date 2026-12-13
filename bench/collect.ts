/**
 * Turns what one trial left behind into the part of its result row that can
 * differ between trials. Every way a trial can end is decided here, in one place
 * and by one rule for all harnesses.
 *
 * The line that matters is between "did not solve the task" and "was never a fair
 * try". Only the second is repeated, so a doubt must not land there: a harness
 * that gets a second try for its own failure gets a better score for it. That is
 * also why a trial that passed is never thrown away for what else went wrong.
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
  exception_info: { exception_type: string } | null;
  agent_execution: Timing | null;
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
 * The tests ran, or were started, and gave no verdict. Whatever the agent left
 * behind did that, as far as anyone can tell, so it is a failure and not a fault
 * of the machine. Harbor does not repeat these either.
 */
const NO_VERDICT = [
  "VerifierTimeoutError",
  "RewardFileNotFoundError",
  "RewardFileEmptyError",
  "VerifierOutputParseError",
];

/** Why a trial is no valid measurement, or undefined when it is one. */
function infrastructureFailure({ result, usage, outOfMemory, harnessVersion }: Evidence): string | undefined {
  if (!result) return "Harbor left no result";
  const exception = result.exception_info?.exception_type;
  if (!result.agent_execution) return `the trial did not get to the agent (${exception ?? "no reason given"})`;
  if (exception === "MonadRefusedError") return "monad exec refused its arguments";
  const version = result.agent_info?.version;
  if (version && version !== harnessVersion) return `version ${version} ran instead of ${harnessVersion}`;
  // A pass without the model would be as wrong as a failure without it.
  if (usage.requests === 0) return "the harness never called the model";
  if (usage.refused === usage.requests) return "the model server refused every request";

  const reward = result.verifier_result?.rewards?.reward;
  if (reward === undefined && !NO_VERDICT.includes(exception ?? "")) return `no verdict (${exception ?? "no reward"})`;
  if (reward !== undefined && !result.reward_valid) return `Harbor voided the verdict (${exception})`;
  if (reward !== undefined && reward >= 1) return undefined;

  if (usage.server_down > 0) return "the model server was down";
  // A command of the agent may run out of memory without ending the agent. That
  // is part of working on the task.
  if (outOfMemory && exception && exception !== "AgentTimeoutError") return "the sandbox ran out of memory";
  return undefined;
}

export function outcome(evidence: Evidence): Outcome {
  const { result, usage } = evidence;
  const failure = infrastructureFailure(evidence);
  if (failure) {
    const nothing = { input_tokens: null, output_tokens: null, wall_ms: null, scaffold_tokens: null };
    return { passed: false, ...nothing, error: INFRASTRUCTURE + failure };
  }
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
