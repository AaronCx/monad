import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Evidence, type HarborResult, outcome, readHarborResult, trialDirectory } from "../collect.ts";
import type { TrialUsage } from "../proxy.ts";
import fixtures from "./fixtures/trials.json";

// Real results of Harbor 0.28.0 on its hello-world task, cut down to the parts
// that matter. Expectations are worked out by hand from the files.
type Name = keyof typeof fixtures;
const real = (name: Name): HarborResult => structuredClone(fixtures[name]) as HarborResult;

const usage: TrialUsage = {
  requests: 3,
  input_tokens: 5000,
  cached_tokens: 4000,
  output_tokens: 200,
  uncounted: 0,
  refused: 0,
  failed: 0,
  server_down: 0,
  down_at_end: 0,
  open_at_end: 0,
  late: 0,
  queued: 0,
  queue_ms: 0,
  dropped: {},
};
type Over = Partial<Omit<Evidence, "result" | "usage">> & { usage?: Partial<TrialUsage> };
const judge = (
  result: HarborResult | undefined,
  over: Over = {},
) =>
  outcome({
    outOfMemory: false,
    dockerInterrupted: false,
    proxyReachable: true,
    serverWorks: true,
    networkFailures: [],
    harnessVersion: result?.agent_info?.version ?? "stub",
    ...over,
    result,
    usage: { ...usage, ...over.usage },
  });
const failed = (result: HarborResult, type: string): HarborResult => ({
  ...result,
  verifier_result: null,
  reward_valid: false,
  exception_info: { exception_type: type, exception_message: "" },
});
/** One request, refused, failed or cut off before any answer. */
const none = { requests: 1, input_tokens: null, output_tokens: null };
const NOON = "2026-12-13T12:00:00.000Z";
const at = (seconds: number) => Date.parse(NOON) + seconds * 1000;
/** Tests that ran from noon for a minute. */
const tested = (result: HarborResult): HarborResult => ({
  ...result,
  verifier: { started_at: NOON, finished_at: new Date(at(60)).toISOString() },
});

describe("valid results", () => {
  test("passed: the proxy's tokens, Harbor's clock, monad's scaffold count", () => {
    expect(judge(real("smoke-ok"))).toEqual({
      passed: true,
      // The harness itself said 2100 and 90. That is not what a row gets.
      input_tokens: 5000,
      output_tokens: 200,
      // 15:43:10.455011 to 15:43:10.665848; Date keeps milliseconds.
      wall_ms: 210,
      scaffold_tokens: 700,
      error: null,
    });
  });

  test("stopped by its own limit, and still passed", () => {
    expect(judge(real("smoke-limit"))).toMatchObject({ passed: true, error: null });
  });

  test("another harness has no scaffold count", () => {
    expect(judge(real("cmp-terminus-2"))).toMatchObject({ passed: true, scaffold_tokens: null, wall_ms: 1698 });
    expect(judge(real("cmp-codex"))).toMatchObject({ passed: true, scaffold_tokens: null });
  });

  test("a missing summary costs only the scaffold count", () => {
    expect(judge(real("smoke-no-summary"))).toMatchObject({ passed: true, input_tokens: 5000, scaffold_tokens: null });
  });

  test("a timeout is an ordinary failure", () => {
    expect(judge(real("smoke-hang"))).toMatchObject({ passed: false, error: "AgentTimeoutError", wall_ms: 20006 });
    // Also when some command of the agent ran out of memory on the way.
    expect(judge(real("smoke-hang"), { outOfMemory: true }).error).toBe("AgentTimeoutError");
  });

  test("a timeout with the tests passing is a pass", () => {
    const result = { ...real("smoke-hang"), verifier_result: { rewards: { reward: 1 } } };
    expect(judge(result)).toMatchObject({ passed: true, error: "AgentTimeoutError" });
  });

  test("an agent that fails is an ordinary failure, and its message is not copied", () => {
    expect(judge(real("smoke-error"))).toMatchObject({ passed: false, error: "NonZeroAgentExitCodeError" });
  });

  test("tests that end without a verdict are a failure, not another try", () => {
    for (const type of ["VerifierTimeoutError", "RewardFileNotFoundError"]) {
      expect(judge(failed(real("smoke-ok"), type))).toMatchObject({ passed: false, error: type, input_tokens: 5000 });
    }
  });

  test("unknown token counts stay unknown", () => {
    const unknown = { input_tokens: null, output_tokens: null, uncounted: 1 };
    expect(judge(real("smoke-hang"), { usage: unknown })).toMatchObject({ input_tokens: null, output_tokens: null });
  });

  test("a partial reward is not a pass", () => {
    const result = { ...real("smoke-ok"), verifier_result: { rewards: { reward: 0.9 } } };
    expect(judge(result)).toMatchObject({ passed: false, error: null });
  });

  test("a pass stands, even if the server or the memory failed on the way", () => {
    const over = { usage: { server_down: 1 }, outOfMemory: true };
    expect(judge(real("smoke-ok"), over)).toMatchObject({ passed: true, error: null });
  });

  test("and so does a failure", () => {
    // A 503 that the harness got past, and a command that was killed for lack of
    // memory, after which the agent went on and gave up on its own.
    const over = { usage: { server_down: 1 }, outOfMemory: true };
    expect(judge(real("smoke-error"), over)).toMatchObject({ passed: false, error: "NonZeroAgentExitCodeError" });
    expect(judge(real("smoke-hang"), over)).toMatchObject({ passed: false, error: "AgentTimeoutError" });
  });

  test("an agent that failed has failed, also when its tests give no verdict", () => {
    // Both real: the agent left a stuck apt-get behind, and the tests ran into
    // their time limit. Harbor keeps the first exception only.
    expect(judge(real("tests-stuck"))).toMatchObject({ passed: false, error: "VerifierTimeoutError" });
    expect(judge(real("timeout-tests-stuck"))).toMatchObject({ passed: false, error: "AgentTimeoutError" });
    const crashed = { ...real("smoke-error"), verifier_result: null, reward_valid: false };
    expect(judge(crashed)).toMatchObject({ passed: false, error: "NonZeroAgentExitCodeError" });
    // An agent that breaks the shell of its container: Harbor cannot even start.
    expect(judge(failed(real("smoke-ok"), "RuntimeError"))).toMatchObject({ passed: false, error: "RuntimeError" });
  });

  test("a harness that crashes or hangs before its first request has failed", () => {
    const silent = { usage: { requests: 0, input_tokens: 0, output_tokens: 0 } };
    expect(judge(real("smoke-error"), silent)).toMatchObject({ error: "NonZeroAgentExitCodeError", input_tokens: 0 });
    expect(judge(real("smoke-hang"), silent)).toMatchObject({ error: "AgentTimeoutError" });
    // Not found out is not a sign of anything.
    expect(judge(real("smoke-error"), { ...silent, proxyReachable: undefined }).error).toBe("NonZeroAgentExitCodeError");
  });

  test("an error 500 on every request is the harness's own when the server works right after", () => {
    // One malformed answer, and a harness that gives up at the first one.
    const once = { usage: { ...none, failed: 1, open_at_end: 1 } };
    expect(judge(real("smoke-error"), once)).toMatchObject({ passed: false, error: "NonZeroAgentExitCodeError" });
  });

  test("a request that the timeout cut off says nothing against a server that works", () => {
    const cut = { usage: { ...none, open_at_end: 1 } };
    expect(judge(real("smoke-hang"), cut)).toMatchObject({ passed: false, error: "AgentTimeoutError" });
  });

  test("a network that failed at another time is no excuse", () => {
    const networkFailures = [at(-31), at(91)];
    expect(judge(tested(real("smoke-error")), { networkFailures }).error).toBe("NonZeroAgentExitCodeError");
  });
});

describe("infrastructure failures", () => {
  const nothing = { passed: false, input_tokens: null, output_tokens: null, wall_ms: null, scaffold_tokens: null };
  const cases: [string, ReturnType<typeof outcome>, string][] = [
    ["Harbor died", judge(undefined), "Harbor left no result"],
    [
      "the environment did not start",
      judge({ ...failed(real("smoke-ok"), "EnvironmentStartTimeoutError"), agent_execution: null, agent_result: null }),
      "the trial did not get to the agent (EnvironmentStartTimeoutError)",
    ],
    ["monad refused its arguments", judge(real("cmp-monad-native-1c849bc")), "monad exec refused its arguments"],
    [
      "the monad binary could not be run",
      judge(failed(real("smoke-error"), "MonadCannotStartError")),
      "the monad binary could not be run",
    ],
    [
      "the agent was killed for lack of memory",
      judge(real("oom"), { outOfMemory: true }),
      "the sandbox ran out of memory",
    ],
    [
      "the model server went away",
      judge(real("smoke-hang"), { usage: { server_down: 2, down_at_end: 1, open_at_end: 1 } }),
      "the model server was down",
    ],
    [
      "the model server hung on the last request",
      judge(real("smoke-hang"), { usage: { open_at_end: 1 }, serverWorks: false }),
      "the model server was down",
    ],
    [
      "the model server failed on every request",
      judge(real("smoke-error"), { usage: { requests: 5, refused: 1, failed: 3, server_down: 1 }, serverWorks: false }),
      "the model server answered no request",
    ],
    [
      "the container could not get to the proxy",
      judge(real("smoke-error"), { usage: { requests: 0 }, proxyReachable: false }),
      "the container could not reach the model server",
    ],
    [
      "the network went away while the tests ran",
      judge(tested(real("smoke-error")), { networkFailures: [at(70)] }),
      "the network was down while the tests ran",
    ],
    [
      "Docker was restarted",
      judge({ ...real("smoke-error"), verifier_result: null, reward_valid: false }, { dockerInterrupted: true }),
      "Docker was interrupted",
    ],
    ["Harbor was stopped", judge(failed(real("smoke-ok"), "CancelledError")), "no verdict (CancelledError)"],
    [
      "the verifier could not run",
      judge(failed(real("smoke-ok"), "AddTestsDirError")),
      "no verdict (AddTestsDirError)",
    ],
    ["the model was never asked", judge(real("smoke-ok"), { usage: { requests: 0 } }), "the harness never called the model"],
    [
      "the server refused everything",
      judge(real("smoke-error"), { usage: { requests: 2, refused: 2 } }),
      "the model server refused every request",
    ],
    [
      "another version was installed",
      judge(real("cmp-codex"), { harnessVersion: "0.177.3" }),
      "version 0.177.4 ran instead of 0.177.3",
    ],
    [
      "Harbor does not trust the verdict",
      judge({ ...real("smoke-error"), reward_valid: false }),
      "Harbor voided the verdict (NonZeroAgentExitCodeError)",
    ],
  ];
  for (const [name, result, reason] of cases) {
    test(name, () => expect(result).toEqual({ ...nothing, error: `infrastructure: ${reason}` }));
  }

  test("exit code 137 without Docker's word for it is the agent's own failure", () => {
    expect(judge(real("oom"))).toMatchObject({ passed: false, error: "NonZeroAgentExitCodeError" });
  });

  test("the exit code of another harness is read from Harbor's message, and not from the transcript in it", () => {
    const exited = (message: string) =>
      judge({ ...real("smoke-error"), exception_info: { exception_type: "ApiError", exception_message: message } }, { outOfMemory: true });
    expect(exited("Command failed (exit 137): pi run\nstdout: \nstderr: ").error).toBe("infrastructure: the sandbox ran out of memory");
    expect(exited("Command failed (exit 1): pi run\nstdout: Command failed (exit 137): make").error).toBe("ApiError");
  });

  test("are told without looking at whether the tests passed", () => {
    const faults: Over[] = [
      { usage: { down_at_end: 1 } },
      { usage: { open_at_end: 1 }, serverWorks: false },
      { usage: { requests: 2, failed: 2 }, serverWorks: false },
      { usage: { requests: 2, refused: 2 } },
      { usage: { requests: 0 }, proxyReachable: false },
      { networkFailures: [at(30)] },
      { harnessVersion: "other" },
    ];
    const killed = { ...real("oom"), agent_info: real("smoke-ok").agent_info };
    for (const [result, over] of [...faults.map((fault) => [real("smoke-ok"), fault] as const), [killed, { outOfMemory: true }] as const]) {
      const errors = [0, 1].map((reward) => judge(tested({ ...result, verifier_result: { rewards: { reward } } }), over).error);
      expect(errors[0]).toStartWith("infrastructure: ");
      expect(errors[1]).toBe(errors[0]!);
    }
  });
});

describe("reading a job directory", () => {
  const root = mkdtempSync(join(tmpdir(), "monad-collect-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("finds the one trial, and says so when there is nothing to read", () => {
    const job = join(root, "00001");
    expect(trialDirectory(job)).toBeUndefined();
    expect(readHarborResult(job)).toBeUndefined();
    mkdirSync(join(job, "some-task__Ab12Cd3"), { recursive: true });
    expect(trialDirectory(job)).toBe("some-task__Ab12Cd3");
    expect(readHarborResult(job)).toBeUndefined();
    const path = join(job, "some-task__Ab12Cd3", "result.json");
    writeFileSync(path, '{"agent_info": {"versi');
    expect(readHarborResult(job)).toBeUndefined();
    writeFileSync(path, JSON.stringify(fixtures["smoke-ok"]));
    expect(readHarborResult(job)?.reward_valid).toBe(true);
  });
});
