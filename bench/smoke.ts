/**
 * Proves the path through Harbor with its public hello-world task and no model:
 * the oracle agent, then monad's adapter with a stub binary that ends in every
 * way `monad exec` can end. Needs Docker and the network, so it is not part of
 * `bun test`. Run it after changing the adapter or the Harbor version.
 *
 *     bun bench/smoke.ts [--jobs-dir <dir>] [case ...]
 */
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harborCommand, harborEnv } from "./lib/harbor.ts";
import { type Harness, type Json, readHarnessDefinitions } from "./lib/harnesses.ts";
import { type JobTask, jobConfig } from "./lib/job.ts";
import { BENCH_DIR } from "./lib/suites.ts";

const HELLO_WORLD: JobTask = {
  name: "hello-world/hello-world",
  digest: "sha256:38d7a077f07fbee8efc78db5dec9a72f82e727510ad1dcfeac0b55fa845256b7",
  agent_timeout_sec: 120,
  source: "smoke",
};

interface Expectation {
  reward: number;
  exception: string | null;
  input_tokens: number | null;
  status?: string | null;
  problem?: string | null;
}
const CASES: Record<string, Expectation> = {
  oracle: { reward: 1, exception: null, input_tokens: null },
  ok: { reward: 1, exception: null, input_tokens: 2100, status: "end_turn", problem: null },
  limit: { reward: 1, exception: null, input_tokens: 2100, status: "max_steps", problem: null },
  error: { reward: 0, exception: "NonZeroAgentExitCodeError", input_tokens: 2100, status: "error", problem: null },
  "no-summary": { reward: 1, exception: null, input_tokens: null, status: null, problem: "missing" },
  "half-summary": { reward: 1, exception: null, input_tokens: null, status: null, problem: "unreadable" },
  // Any positive count will do: how many steps fit before the kill varies.
  hang: { reward: 0, exception: "AgentTimeoutError", input_tokens: Number.NaN, status: "running", problem: null },
};

const args = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "monad-bench-smoke-"));
let jobsDir = join(work, "jobs");
if (args[0] === "--jobs-dir") {
  jobsDir = resolve(args[1] ?? "");
  args.splice(0, 2);
}
const selected = args.length > 0 ? args : Object.keys(CASES);

const stubDir = join(work, "stub");
mkdirSync(stubDir);
mkdirSync(jobsDir, { recursive: true });
for (const name of ["monad-linux-x64", "monad-linux-arm64"]) {
  copyFileSync(join(BENCH_DIR, "test", "stub", "monad-stub.sh"), join(stubDir, name));
  chmodSync(join(stubDir, name), 0o755);
}

function harness(name: string): Harness {
  if (name === "oracle") return { id: "oracle", version: "0", runs_on: "host", agent: { name: "oracle" } };
  const definition = readHarnessDefinitions()["monad-native"]!;
  return {
    ...definition,
    agent: { ...definition.agent, env: { MONAD_STUB_MODE: name } },
    id: "monad-native",
    version: "stub",
    build: { commit: "stub", code: "stub", dir: stubDir },
  };
}

async function runCase(name: string, expected: Expectation): Promise<string[]> {
  const jobName = `smoke-${name}`;
  rmSync(join(jobsDir, jobName), { recursive: true, force: true });
  const config = jobConfig({
    jobName,
    jobsDir,
    taskCacheDir: join(work, "tasks"),
    task: HELLO_WORLD,
    harness: harness(name),
    model: { name: "stub-model", context_window: 32768, max_output_tokens: 8192 },
    // Nothing listens there, and nothing calls it.
    endpoint: { port: 9, path: "/v1" },
    agentTimeoutCapSec: name === "hang" ? 20 : 900,
  });
  const configPath = join(work, `${jobName}.json`);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const harbor = Bun.spawn(harborCommand(["run", "-c", configPath, "--yes", "--quiet"]), {
    env: harborEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = (await Promise.all([new Response(harbor.stdout).text(), new Response(harbor.stderr).text()])).join("");
  if ((await harbor.exited) !== 0) return [`harbor exited ${harbor.exitCode}: ${output.slice(-2000)}`];

  const trial = readdirSync(join(jobsDir, jobName), { withFileTypes: true }).find((entry) => entry.isDirectory());
  if (!trial) return ["no trial directory"];
  type Result = {
    verifier_result: { rewards: { reward: number } } | null;
    exception_info: { exception_type: string } | null;
    reward_valid: boolean;
    agent_result: { n_input_tokens: number | null; metadata: { monad?: Record<string, Json> } | null } | null;
  };
  const result = JSON.parse(readFileSync(join(jobsDir, jobName, trial.name, "result.json"), "utf8")) as Result;
  const problems: string[] = [];
  const check = (what: string, got: unknown, want: unknown) => {
    if (got !== want) problems.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };
  check("reward", result.verifier_result?.rewards.reward, expected.reward);
  check("reward_valid", result.reward_valid, true);
  check("exception", result.exception_info?.exception_type ?? null, expected.exception);
  const tokens = result.agent_result?.n_input_tokens ?? null;
  if (Number.isNaN(expected.input_tokens)) check("input_tokens > 0", (tokens ?? 0) > 0, true);
  else check("input_tokens", tokens, expected.input_tokens);
  const monad = result.agent_result?.metadata?.monad;
  if (expected.status !== undefined) check("status", monad?.status, expected.status);
  if (expected.problem !== undefined) check("summary_problem", monad?.summary_problem, expected.problem);
  return problems;
}

let failed = 0;
try {
  for (const name of selected) {
    const expected = CASES[name];
    if (!expected) throw new Error(`unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
    const started = Date.now();
    const problems = await runCase(name, expected);
    console.log(`${problems.length === 0 ? "ok  " : "FAIL"} ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
    for (const problem of problems) console.log(`     ${problem}`);
    if (problems.length > 0) failed++;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
