import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_KEY_ENV, harborCommand, harborEnv } from "../lib/harbor.ts";
import { type Harness, type Json, fill, readHarnessDefinitions, selectHarness } from "../lib/harnesses.ts";
import { type JobTask, effectiveTimeoutSec, jobConfig, jobTask, trialOrder } from "../lib/job.ts";
import { readDataset, suiteTasks } from "../lib/suites.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
// A finished build as bench/build.ts leaves it, minus the binaries.
const dist = mkdtempSync(join(tmpdir(), "monad-dist-"));
mkdirSync(join(dist, COMMIT));
writeFileSync(join(dist, COMMIT, "build.json"), JSON.stringify({ commit: COMMIT, code: "c0de", bun: "0", binaries: {} }));
afterAll(() => rmSync(dist, { recursive: true, force: true }));

const all = (): Harness[] =>
  Object.keys(readHarnessDefinitions()).map((id) => selectHarness(id === "monad-native" ? `${id}@${COMMIT}` : id, dist));

const task: JobTask = { name: "org/some-task", digest: "sha256:aa", agent_timeout_sec: 1800, source: "org/set" };
const config = (harness: Harness, cap: number | null = 900, timeout = task.agent_timeout_sec) =>
  jobConfig({
    jobName: "job",
    jobsDir: "/jobs",
    taskCacheDir: "/cache",
    task: { ...task, agent_timeout_sec: timeout },
    harness,
    model: { name: "org/model:9b", context_window: 32768, max_output_tokens: 8192 },
    endpoint: { port: 8081, path: "/t/k1/v1" },
    agentTimeoutCapSec: cap,
  });
const agentOf = (job: { [key: string]: Json }) => (job.agents as { [key: string]: Json }[])[0]!;

describe("selectHarness", () => {
  test("knows the harnesses of the brief, each with a pinned version", () => {
    expect(all().map((harness) => harness.id)).toEqual([
      "monad-native",
      "terminus-2",
      "opencode",
      "pi",
      "mini-swe-agent",
      "codex",
      "claude-code",
    ]);
    for (const harness of all()) expect(harness.version).toMatch(/^(\d+\.\d+\.\d+|[0-9a-f]{40})$/);
  });

  test("monad is a build, found by commit prefix", () => {
    const harness = selectHarness("monad-native@0123456", dist);
    expect(harness.version).toBe(COMMIT);
    expect(harness.build).toEqual({ commit: COMMIT, code: "c0de", dir: join(dist, COMMIT) });
  });

  test("refuses what it cannot pin", () => {
    expect(() => selectHarness("monad-native", dist)).toThrow("needs a commit");
    expect(() => selectHarness("monad-native@fffffff", dist)).toThrow("0 builds match fffffff");
    expect(() => selectHarness("monad-native@main", dist)).toThrow("not a commit");
    expect(() => selectHarness("pi@1.0.0", dist)).toThrow("is pinned to");
    expect(() => selectHarness("nope", dist)).toThrow("unknown harness");
    expect(() => selectHarness("toString", dist)).toThrow("unknown harness");
  });

  test("an unfinished build does not count", () => {
    const half = "1".repeat(40);
    mkdirSync(join(dist, half));
    expect(() => selectHarness(`monad-native@${half}`, dist)).toThrow("0 builds match");
  });
});

describe("fill", () => {
  test("keeps the type of a whole value and fills keys and longer strings", () => {
    expect(fill({ a: "$n", b: ["x/$s", true, null], $s: { c: 1 } }, { n: 5, s: "y" })).toEqual({
      a: 5,
      b: ["x/y", true, null],
      y: { c: 1 },
    });
  });
  test("an unknown name is an error", () => {
    expect(() => fill({ a: "$typo" }, {})).toThrow("$typo");
  });
});

describe("trialOrder", () => {
  const [a, b, c] = all() as [Harness, Harness, Harness];
  const order = trialOrder(["t1", "t2"], [a, b, c], 2);

  test("runs every harness, task and trial once", () => {
    expect(order).toHaveLength(12);
    expect(new Set(order.map((spec) => `${spec.task} ${spec.harness.id} ${spec.trial}`)).size).toBe(12);
  });

  test("gives every harness its turn before any gets a second, and rotates who goes first", () => {
    const rounds = [0, 3, 6, 9].map((start) => order.slice(start, start + 3));
    for (const round of rounds) {
      expect(new Set(round.map((spec) => spec.harness.id)).size).toBe(3);
      expect(new Set(round.map((spec) => `${spec.task} ${spec.trial}`)).size).toBe(1);
    }
    expect(rounds.map((round) => round[0]!.harness.id)).toEqual([a.id, b.id, c.id, a.id]);
  });
});

describe("jobConfig", () => {
  test("the cap lowers a long timeout, never raises a short one, and may be off", () => {
    expect(effectiveTimeoutSec(1800, 900)).toBe(900);
    expect(effectiveTimeoutSec(600, 900)).toBe(600);
    expect(effectiveTimeoutSec(1800, null)).toBe(1800);
  });

  test("every harness gets the same cap, limits and grading, and no retry of Harbor's own", () => {
    for (const harness of all()) {
      const job = config(harness);
      expect(agentOf(job).max_timeout_sec).toBe(900);
      expect(agentOf(job).override_setup_timeout_sec).toBe(1200);
      expect(job.n_samples).toBe(1);
      expect(job.n_concurrent_trials).toBe(1);
      expect(job.retry).toEqual({ max_retries: 0 });
      expect((job.override_error_policy as any).NetworkConnectionError).toEqual({
        should_retry: false,
        should_grade: true,
        has_valid_reward: true,
      });
      expect((job.override_error_policy as any).MonadRefusedError.has_valid_reward).toBe(false);
      expect((job.override_error_policy as any).MonadCannotStartError).toEqual({
        should_retry: false,
        should_grade: false,
        has_valid_reward: false,
      });
      expect(job.tasks).toEqual([{ name: "org/some-task", ref: "sha256:aa", source: "org/set", download_dir: "/cache" }]);
      // Nothing left to fill in, no sampling setting, and no key.
      const text = JSON.stringify(job);
      expect(text).not.toMatch(/\$[a-z_]+/);
      expect(text).not.toMatch(/temperature|top_p|top_k|penalty|seed/);
      expect(text).not.toContain(harborEnv({})[API_KEY_ENV]!);
      expect(text).toContain("org/model:9b");
      expect(agentOf(config(harness, null))).not.toHaveProperty("max_timeout_sec");
    }
  });

  test("points each harness at the proxy from where it runs", () => {
    for (const harness of all()) {
      const host = harness.runs_on === "host" ? "127.0.0.1" : "host.docker.internal";
      // Claude Code puts /v1/messages behind its address by itself.
      const path = harness.id === "claude-code" ? "/t/k1" : "/t/k1/v1";
      expect(JSON.stringify(config(harness))).toContain(`"http://${host}:8081${path}"`);
    }
    expect(all().filter((harness) => harness.runs_on === "host").map((harness) => harness.id)).toEqual(["terminus-2"]);
  });

  test("tells every harness but codex the output limit, and all of them the window", () => {
    for (const harness of all()) {
      const text = JSON.stringify(agentOf(config(harness)));
      // mini-swe-agent has no context management, so there is nothing to tell.
      expect(text.includes("32768")).toBe(harness.id !== "mini-swe-agent");
      expect(text.includes("8192")).toBe(harness.id !== "codex");
    }
  });

  test("monad learns the timeout Harbor will apply", () => {
    const monad = all()[0]!;
    expect((agentOf(config(monad)).kwargs as any).agent_timeout_sec).toBe(900);
    expect((agentOf(config(monad, 900, 600)).kwargs as any).agent_timeout_sec).toBe(600);
    expect((agentOf(config(monad, null)).kwargs as any).agent_timeout_sec).toBe(1800);
    expect((agentOf(config(monad)).kwargs as any).dist_dir).toBe(join(dist, COMMIT));
  });

  test("a suite task becomes a Harbor package reference", () => {
    const dataset = readDataset();
    const first = suiteTasks("dev")[0]!;
    const result = jobTask(first, dataset);
    expect(result.name === `${dataset.task_org}/${first.id}`).toBe(true);
    expect(result.digest).toBe(first.digest);
    expect(result.source).toBe(dataset.name);
  });
});

describe("starting Harbor", () => {
  test("the environment is an allowlist with telemetry off", () => {
    const env = harborEnv({
      PATH: "/bin",
      HOME: "/home/x",
      OPENAI_API_KEY: "sk-real",
      ANTHROPIC_API_KEY: "sk-real",
      HARBOR_API_KEY: "sk-harbor-real",
      CODEX_FORCE_AUTH_JSON: "1",
      HARBOR_TELEMETRY: "1",
    });
    expect(JSON.stringify(env)).not.toContain("real");
    expect(env).not.toHaveProperty("CODEX_FORCE_AUTH_JSON");
    expect(env.HARBOR_TELEMETRY).toBe("0");
    expect(env.PATH).toBe("/bin");
  });

  test("commands and flags that could publish are refused", () => {
    expect(harborCommand(["run", "-c", "x.json", "--yes"]).slice(-4)).toEqual(["run", "-c", "x.json", "--yes"]);
    for (const args of [[], ["upload", "jobs/x"], ["publish"], ["auth", "login"], ["hub"], ["job", "start"]]) {
      expect(() => harborCommand(args)).toThrow("may run from bench/");
    }
    for (const flag of ["--upload", "--launch", "--public", "--share=x", "--share-user", "--org", "--server", "--env-file"]) {
      expect(() => harborCommand(["run", flag])).toThrow("never uploads");
    }
  });
});
