import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Docker, composeProject } from "../lib/docker.ts";
import type { HarborJob } from "../lib/harbor.ts";
import { type Harness, readHarnessDefinitions } from "../lib/harnesses.ts";
import { lockRunner } from "../lib/lock.ts";
import {
  type Plan,
  type Row,
  type RunManifest,
  appendLine,
  manifestPath,
  readLines,
  readRuns,
  reopen,
  rowTaskId,
  rowsPath,
} from "../lib/results.ts";
import { batches, runPlan } from "../lib/runner.ts";
import { type Task, readDataset, suiteTasks } from "../lib/suites.ts";
import { FakeDocker } from "./fake-docker.ts";
import { FakeServer } from "./fake-model-server.ts";
import { type FakeLlama, startFakeLlama } from "./fake-llama.ts";
import fixtures from "./fixtures/trials.json";
import { BASELINE, CHANGE, codeOf } from "./rows.ts";

/**
 * How one attempt goes. "asked" stays running until it is told to stop. "crash"
 * ends before the first request, "blip" fails after it got past an outage, and
 * "malformed" fails after its only request got an error 500.
 */
type Behaviour = "pass" | "fail" | "setup-failure" | "timeout" | "oom" | "asked" | "crash" | "blip" | "malformed";
interface Call {
  task: string;
  harness: string;
  trial: number;
  /** 1 for the first time this trial is started. */
  attempt: number;
}

const dataset = readDataset();
const harness = (version: string): Harness => ({
  ...readHarnessDefinitions()["monad-native"]!,
  id: "monad-native",
  version,
  build: { commit: version, code: codeOf(version), dir: "/dist" },
});
const pi: Harness = { ...readHarnessDefinitions().pi!, id: "pi" };

let root: string;
let llama: FakeLlama;
let docker: FakeDocker;
let calls: Call[];
let lines: string[];
/** Called with each of them. */
let said: (line: string) => void;
let free: number;
/** What is wrong with the network, if anything. */
let network: string | undefined;
/** Called whenever the runner looks at the disk, which it does first when it checks the machine. */
let checking: () => void;
let pausesMs: number[];
let waitMs: number;
/** The directories whose orphans were ended, and how often Docker had been called by then. */
let orphans: [string, number][];
let behave: (call: Call) => Behaviour;
/** Called while an attempt is running. */
let during: (call: Call, jobDir: string) => void;
/** Installing the harness, before the agent starts. Without it the agent's times are the fixture's. */
let install: (() => Promise<void>) | undefined;
/** How long the agent works after its first request, and how long the tests take. */
let agentMs: number;
let testsMs: number;
/** Called when the tests start, after the agent has ended. */
let testing: () => void;
/** Fields that the fake harness adds to its requests. */
let extra: object;
let stop: AbortController;
/** The 1-minute load average this machine reports. */
let load: number;
let loadWaitMs: number;
let remindMs: number;
let server: FakeServer;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-runner-"));
  mkdirSync(join(root, "results"));
  llama = startFakeLlama();
  docker = new FakeDocker(["ubuntu:24.04", "someone/else:1"]);
  calls = [];
  lines = [];
  said = () => {};
  free = 50e9;
  network = undefined;
  checking = () => {};
  pausesMs = [0];
  waitMs = 50;
  orphans = [];
  behave = () => "pass";
  during = () => {};
  install = undefined;
  agentMs = 0;
  testsMs = 0;
  testing = () => {};
  extra = {};
  stop = new AbortController();
  load = 3;
  loadWaitMs = 50;
  remindMs = 60_000;
  server = new FakeServer(llama.url);
});
afterEach(() => {
  llama.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Does to the disk, to Docker and to the proxy what Harbor and a harness would do. */
function fakeHarbor(configPath: string): HarborJob {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const agent = config.agents[0];
  const task = (config.tasks[0].name as string).split("/")[1]!;
  const id = agent.name ?? "monad-native";
  const version = agent.kwargs.version as string;
  const name = `${id} ${version.slice(0, 1)}`;
  const same = calls.filter((call) => call.task === task && call.harness === name);
  const call = { task, harness: name, trial: 0, attempt: 0 };
  // The job does not say which trial it is, so trials are told apart by the order of first starts.
  call.trial = same.length + 1;
  calls.push(call);
  const trialName = `${task.slice(0, 32)}__Ab12Cd3`;
  const jobDir = join(config.jobs_dir, config.job_name);
  const trialDir = join(jobDir, trialName);
  const url = (agent.base_url ?? agent.kwargs.endpoint).replace("host.docker.internal", "127.0.0.1");
  let asked: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const ask = () =>
    fetch(`${url}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ messages: [], temperature: 0, ...extra }),
    }).then((answer) => answer.text());

  const work = async (): Promise<void> => {
    mkdirSync(trialDir, { recursive: true });
    // The task is downloaded, and its image is pulled.
    mkdirSync(join(root, "cache", dataset.task_org, task), { recursive: true });
    const image = suites().find((entry) => entry.id === task)!.docker_image;
    if (!docker.images.includes(image)) docker.images.push(image);
    docker.event("create", composeProject(trialName), image);
    docker.event("start", composeProject(trialName), image);
    await install?.();
    const agentStarted = Date.now();
    let agentEnded = agentStarted;
    const behaviour = behave(call);
    const write = (fixture: keyof typeof fixtures, over: object = {}) => {
      const result = structuredClone(fixtures[fixture]) as Record<string, any>;
      result.agent_info.version = version;
      const agent = result.agent_execution;
      if (install && agent) {
        result.agent_execution = { started_at: new Date(agentStarted).toISOString(), finished_at: new Date(agentEnded).toISOString() };
      }
      writeFileSync(join(trialDir, "result.json"), JSON.stringify({ ...result, ...over }));
    };
    if (behaviour === "setup-failure") {
      const exception_info = { exception_type: "AgentSetupTimeoutError" };
      return write("smoke-ok", { agent_execution: null, verifier_result: null, exception_info, reward_valid: false });
    }
    if (behaviour === "crash") return write("smoke-error");
    if (behaviour === "blip") {
      llama.next({ prompt: 1, cached: 0, output: 1, status: 503 });
      await ask();
    }
    // An error 500 about what the model wrote, and a harness that gives up on it.
    if (behaviour === "malformed") llama.next({ prompt: 1, cached: 0, output: 1, status: 500 });
    await ask();
    during(call, jobDir);
    if (behaviour === "asked") return stopped;
    if (agentMs > 0) await Bun.sleep(agentMs);
    if (behaviour === "oom") docker.event("oom", composeProject(trialName), image);
    if (behaviour === "timeout") {
      writeFileSync(join(trialDir, "exception.txt"), "AgentTimeoutError");
      // The agent lives on in its container while the tests run.
      for (let i = 0; i < 200; i++) {
        if ((await ask()).includes("this trial is over")) break;
        await Bun.sleep(5);
      }
    }
    const fixture = {
      pass: "smoke-ok",
      fail: "smoke-error",
      timeout: "smoke-hang",
      oom: "oom",
      blip: "smoke-error",
      malformed: "smoke-error",
    } as const;
    // The tests ran just now. Times are whole milliseconds, so they begin in a later one than the agent's last.
    agentEnded = Date.now();
    while (testsMs > 0 && Date.now() === agentEnded) await Bun.sleep(1);
    const tests = new Date().toISOString();
    testing();
    if (testsMs > 0) await Bun.sleep(testsMs);
    write(fixture[behaviour], { verifier: { started_at: tests, finished_at: new Date().toISOString() } });
  };
  return {
    exited: work(),
    stop: async () => {
      asked();
    },
  };
}

const suites = (): Task[] => [...suiteTasks("dev"), ...suiteTasks("holdout")];

const name = "2026-12-20";
interface Setup {
  split?: "dev" | "holdout";
  tasks?: number;
  trials?: number;
  harnesses?: Harness[];
  batchSize?: number;
  proxyPort?: number;
  /** The build of the model server that the run started with. */
  build?: string;
  /** The load rule, or null for none. */
  loadRule?: Plan["load"];
}
function go(setup: Setup = {}) {
  const { split = "dev", tasks = 2, trials = 1, harnesses = [pi], batchSize = 1 } = setup;
  const { proxyPort = 0, build = "b13171-abcdef", loadRule = null } = setup;
  const chosen = suiteTasks(split).slice(0, tasks);
  const plan: Plan = {
    split,
    tasks,
    left_out: [],
    trials,
    agent_timeout_cap_s: 900,
    max_attempts: 3,
    dataset: dataset.name,
    dataset_version: dataset.ref,
    dataset_release: "x",
    model: "test-model",
    context_window: 32768,
    max_output_tokens: 8192,
    settings: { temperature: 0.6 },
    serial_requests: true,
    load: loadRule,
    server: { kind: "llama-server", build, context_window: 32768, slots: 1, where: "this machine" },
    harnesses: harnesses.map(({ id, version }) => ({ id, version })),
    excluded: {},
  };
  const results = join(root, "results");
  const saved = manifestPath(results, name);
  const fresh: RunManifest = {
    plan,
    machine: { processor: "x", memory_gb: 16, system: "x", docker: "x" },
    tooling_commit: "x",
    started_at: "2026-12-20T00:00:00.000Z",
    finished_at: null,
    repeats: {},
    voids: {},
    dropped: {},
    server_errors: {},
    repairs: [],
  };
  // Like run.ts: a second start goes on with the run file of the first.
  const manifest = existsSync(saved) ? (JSON.parse(readFileSync(saved, "utf8")) as RunManifest) : fresh;
  writeFileSync(saved, JSON.stringify(manifest));
  return runPlan(
    {
      name,
      manifest,
      dataset,
      tasks: chosen,
      harnesses,
      server,
      batchSize,
      minFreeBytes: 6e9,
      proxyPort,
      resultsDir: results,
      workDir: join(root, "jobs"),
      taskCacheDir: join(root, "cache"),
    },
    {
      docker: new Docker(docker.command),
      startHarbor: fakeHarbor,
      endOrphans: async (workDir) => void orphans.push([workDir, docker.calls.length]),
      networkProblem: async () => network,
      freeBytes: () => {
        checking();
        return free;
      },
      log: (line) => {
        lines.push(line);
        said(line);
      },
      waitMs,
      pausesMs,
      pollMs: 10,
      networkPollMs: 10,
      loadAverage: () => load,
      loadPollMs: 10,
      loadWaitMs,
      remindMs,
    },
    stop.signal,
  );
}
const rows = (): Row[] => readLines<Row>(rowsPath(join(root, "results"), name));
const runFile = () => JSON.parse(readFileSync(manifestPath(join(root, "results"), name), "utf8")) as RunManifest;
const finishedAt = () => runFile().finished_at;
interface LoggedAttempt {
  job: string;
  ended_at: string;
  outcome: { error: string | null };
  proxy: { late: number };
}
const attemptLog = () => readLines<LoggedAttempt>(join(root, "jobs", name, "attempts.jsonl"));
const ids = (split: "dev" | "holdout" = "dev") => suiteTasks(split).map((task) => task.id);

describe("a run", () => {
  test("leaves one complete row per trial", async () => {
    llama.next({ prompt: 4000, cached: 1000, output: 60 });
    expect(await go({ tasks: 1, harnesses: [harness(BASELINE)] })).toBeUndefined();
    expect(rows()).toEqual([
      {
        dataset: "terminal-bench/terminal-bench-2-1",
        dataset_version: dataset.ref,
        split: "dev",
        task_id: ids()[0]!,
        harness: "monad-native",
        harness_version: BASELINE,
        monad_commit: BASELINE,
        model: "test-model",
        endpoint_kind: "llama-server",
        trial: 1,
        passed: true,
        input_tokens: 4000,
        output_tokens: 60,
        cost_usd: 0,
        wall_ms: 210,
        scaffold_tokens: 700,
        error: null,
        agent_timeout_cap_s: 900,
        queue_ms: 0,
        load_mean: null,
        load_max: null,
        load_over_limit: false,
      },
    ]);
    expect(finishedAt()).not.toBeNull();
    // The harness asked for temperature 0.
    expect(llama.requests[0]!.temperature).toBe(0.6);
  });

  test("gives every harness its turn on a task before any gets a second, two monad builds included", async () => {
    await go({ tasks: 2, trials: 2, batchSize: 1, harnesses: [harness(BASELINE), harness(CHANGE), pi] });
    const order = calls.map((call) => `${ids().indexOf(call.task)} ${call.harness}`);
    expect(order).toEqual([
      ...["0 monad-native a", "0 monad-native b", "0 pi 1"],
      ...["0 monad-native b", "0 pi 1", "0 monad-native a"],
      // The turn goes on across batches: a new batch does not start with the first harness again.
      ...["1 pi 1", "1 monad-native a", "1 monad-native b"],
      ...["1 monad-native a", "1 monad-native b", "1 pi 1"],
    ]);
    expect(rows().filter((row) => row.monad_commit === CHANGE)).toHaveLength(4);
    expect(rows().filter((row) => row.harness === "pi").every((row) => row.monad_commit === null)).toBe(true);
  });

  test("counts per harness the fields of requests that the proxy did not pass on", async () => {
    extra = { logit_bias: { "1": 5 }, grammar: "root ::= x" };
    expect(await go({ tasks: 2 })).toBeUndefined();
    expect(llama.requests.some((request) => "logit_bias" in request || "grammar" in request)).toBe(false);
    expect(runFile().dropped).toEqual({ "pi 1.10.0": { logit_bias: 2, grammar: 2 } });
  });

  test("counts per harness the requests that the model server answered with an error, and the tries they were in", async () => {
    // The first task's only request is refused. The second has an error 500 and then an answer. The third is fine.
    llama.next({ prompt: 1, cached: 0, output: 1, status: 400 });
    behave = (call) => (call.task === ids()[1] ? "malformed" : "pass");
    expect(await go({ tasks: 3 })).toBeUndefined();
    expect(runFile().server_errors).toEqual({ "pi 1.10.0": { tries: 2, failed: 1, refused: 1 } });
  });

  test("a timed out agent cannot use the model while the tests run", async () => {
    behave = () => "timeout";
    await go({ tasks: 1 });
    expect(rows()).toMatchObject([{ passed: false, error: "AgentTimeoutError" }]);
    const [attempt] = attemptLog();
    expect(attempt!.proxy.late).toBeGreaterThan(0);
  });
});

describe("trials without a valid result", () => {
  test("are tried again after the rest of the batch, and the valid try counts", async () => {
    behave = (call) => (call.task === ids()[0] && call.trial === 1 ? "setup-failure" : "fail");
    await go({ tasks: 2, batchSize: 2 });
    expect(calls.map((call) => ids().indexOf(call.task))).toEqual([0, 1, 0]);
    expect(rows()).toMatchObject([
      { task_id: ids()[1], passed: false, error: "NonZeroAgentExitCodeError" },
      { task_id: ids()[0], passed: false, error: "NonZeroAgentExitCodeError" },
    ]);
  });

  test("are given up after three tries and still get a row", async () => {
    behave = (call) => (call.task === ids()[0] ? "oom" : "pass");
    expect(await go({ tasks: 2, batchSize: 2 })).toBeUndefined();
    expect(calls.filter((call) => call.task === ids()[0])).toHaveLength(3);
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({
      task_id: ids()[0],
      passed: false,
      input_tokens: null,
      error: "infrastructure: the sandbox ran out of memory",
    });
  });

  test("stop the run when nothing in a batch works, before any of them is final", async () => {
    behave = () => "setup-failure";
    const reason = await go({ tasks: 4, batchSize: 2 });
    expect(reason).toContain("not one trial of a whole batch was valid");
    expect(reason).toContain("AgentSetupTimeoutError");
    expect(calls).toHaveLength(2);
    expect(rows()).toEqual([]);
    // Started again and again, as something that watches the run might do: the
    // tries are not used up, because they say nothing about the two tasks.
    for (let i = 0; i < 3; i++) expect(await go({ tasks: 4, batchSize: 2 })).toContain("not one trial");
    expect(rows()).toEqual([]);
    behave = () => "pass";
    expect(await go({ tasks: 4, batchSize: 2 })).toBeUndefined();
    expect(rows()).toHaveLength(4);
    expect(runFile().repeats).toEqual({ "pi 1.10.0": 8 });
  });

  test("stop the run at the second task in a row with nothing to show, also in batches of one", async () => {
    behave = () => "setup-failure";
    for (let i = 0; i < 4; i++) {
      expect(await go({ tasks: 4, batchSize: 1 })).toContain("not one trial of a whole batch was valid");
      // The first task may be impossible here. After the second, it is the machine.
      expect(rows().map((row) => row.task_id)).toEqual([ids()[0]!]);
    }
    expect(calls.map((call) => ids().indexOf(call.task))).toEqual([0, 0, 0, 1, 1, 1, 1]);
    // One task that is impossible does not stop a run in which others work.
    behave = (call) => (call.task === ids()[2] ? "setup-failure" : "pass");
    expect(await go({ tasks: 4, batchSize: 1 })).toBeUndefined();
    expect(rows().map((row) => row.passed)).toEqual([false, true, false, true]);
  });

  test("get a pause that grows before every further try, also across a restart", async () => {
    pausesMs = [150, 300];
    behave = () => "oom";
    expect(await go({ tasks: 1 })).toBeUndefined();
    const ended = () => attemptLog().map((attempt) => Date.parse(attempt.ended_at));
    const [first, second, third] = ended() as [number, number, number];
    expect(second - first).toBeGreaterThanOrEqual(150);
    expect(third - second).toBeGreaterThanOrEqual(300);
    expect(rows()).toHaveLength(1);
    expect(lines[0]).toContain("(will be tried again)");
    expect(lines[1]).toBe(
      'waiting 1 min to try 1 trials again; the last reason was "infrastructure: the sandbox ran out of memory"',
    );

    // Stopped in the pause, it stops at once, and the next start waits for the rest of it.
    rmSync(rowsPath(join(root, "results"), name));
    rmSync(join(root, "jobs"), { recursive: true });
    pausesMs = [60_000];
    said = (line) => {
      if (line.startsWith("waiting 1 min")) setTimeout(() => stop.abort(), 20);
    };
    const started = Date.now();
    expect(await go({ tasks: 1 })).toBe("it was asked to stop");
    expect(Date.now() - started).toBeLessThan(10_000);
    stop = new AbortController();
    calls = [];
    expect(await go({ tasks: 1 })).toBe("it was asked to stop");
    expect(calls).toEqual([]);
  });

  test("that are impossible do not keep a repaired run from finishing again", async () => {
    // One harness cannot be installed here, on any task.
    behave = (call) => (call.harness.startsWith("pi") ? "setup-failure" : "pass");
    const setup = { tasks: 2, batchSize: 2, harnesses: [pi, harness(BASELINE)] };
    expect(await go(setup)).toBeUndefined();
    const results = join(root, "results");
    expect(reopen(readRuns(results)[0]!, results, new Date())).toBe(2);
    expect(await go(setup)).toBeUndefined();
    expect(rows()).toHaveLength(4);
    expect(finishedAt()).not.toBeNull();
  });

  test("of a finished run can be taken up again, and only those", async () => {
    behave = (call) => (call.task === ids()[1] ? "oom" : "pass");
    expect(await go({ tasks: 3, batchSize: 3 })).toBeUndefined();
    expect(rows().filter((row) => row.error !== null)).toHaveLength(1);
    const results = join(root, "results");
    expect(reopen(readRuns(results)[0]!, results, new Date())).toBe(1);
    expect(finishedAt()).toBeNull();
    // The tries from before do not count: this one gets another chance for each.
    calls = [];
    behave = (call) => (call.attempt === 0 && calls.length < 3 ? "oom" : "fail");
    expect(await go({ tasks: 3, batchSize: 3 })).toBeUndefined();
    expect(calls.map((call) => ids().indexOf(call.task))).toEqual([1, 1, 1]);
    expect(rows()).toHaveLength(3);
    expect(rows()[2]).toMatchObject({ task_id: ids()[1], error: "NonZeroAgentExitCodeError" });
    expect(finishedAt()).not.toBeNull();
    expect(runFile().repairs).toHaveLength(1);
  });
});

describe("what is a result and what is not", () => {
  test("an outage that the harness got past does not give its failure another try", async () => {
    behave = () => "blip";
    await go({ tasks: 1 });
    expect(calls).toHaveLength(1);
    expect(rows()).toMatchObject([{ passed: false, error: "NonZeroAgentExitCodeError" }]);
  });

  test("an error 500 about the output on the only request is a failure, with one try, when the server works", async () => {
    behave = () => "malformed";
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(rows()).toMatchObject([{ passed: false, error: "NonZeroAgentExitCodeError" }]);
  });

  test("a server that begins to fail on everything spoils the trial and stops the run", async () => {
    behave = (call) => {
      if (call.task === ids()[1]) llama.broken = true;
      return "fail";
    };
    expect(await go({ tasks: 4, batchSize: 2 })).toBe("the model server fails on every request (status 500)");
    // It still answers /models and /props. Only the trial before it broke has a row.
    expect(rows().map((row) => row.task_id)).toEqual([ids()[0]!]);
    expect(attemptLog().at(-1)!.outcome.error).toBe("infrastructure: the model server answered no request");
    llama.broken = false;
    behave = () => "fail";
    expect(await go({ tasks: 4, batchSize: 2 })).toBeUndefined();
    expect(rows()).toHaveLength(4);
  });

  test("a crash before the first request is the harness's own, unless its container could not get out", async () => {
    behave = () => "crash";
    await go({ tasks: 1, harnesses: [pi] });
    expect(rows()).toMatchObject([{ passed: false, input_tokens: 0, error: "NonZeroAgentExitCodeError" }]);
    rmSync(rowsPath(join(root, "results"), name));
    docker.reach = "monad-bench:no-answer";
    await go({ tasks: 1, harnesses: [pi] });
    expect(rows()).toMatchObject([{ error: "infrastructure: the container could not reach the model server" }]);
  });

  test("tests that ran without a network are repeated, whatever they said", async () => {
    for (const behaviour of ["pass", "fail"] as const) {
      rmSync(rowsPath(join(root, "results"), name), { force: true });
      rmSync(join(root, "jobs"), { recursive: true, force: true });
      behave = () => behaviour;
      calls = [];
      waitMs = 2000;
      during = () => {
        if (calls.length > 1) return;
        network = "the network is down (no answer from pypi.org)";
        setTimeout(() => {
          network = undefined;
        }, 60);
      };
      expect(await go({ tasks: 1 })).toBeUndefined();
      expect(attemptLog().map((attempt) => attempt.outcome.error)).toEqual([
        "infrastructure: the network was down while the tests ran",
        behaviour === "pass" ? null : "NonZeroAgentExitCodeError",
      ]);
    }
  });

  test("a restart of Docker in the middle is not the harness's failure", async () => {
    during = () => {
      if (calls.length === 1) docker.restart();
    };
    behave = () => (calls.length === 1 ? "setup-failure" : "pass");
    await go({ tasks: 1 });
    expect(rows()).toMatchObject([{ passed: true }]);
    expect(calls).toHaveLength(2);
  });
});

test("batches are as even as they can be", () => {
  const sizes = (items: number, size: number) => batches(Array(items).fill(0), size).map((batch) => batch.length);
  // Not eight threes and a single task.
  expect(sizes(25, 3)).toEqual([3, 3, 3, 3, 3, 3, 3, 2, 2]);
  expect(sizes(64, 3).every((size) => size >= 2)).toBe(true);
  expect(sizes(4, 3)).toEqual([2, 2]);
  expect(sizes(2, 3)).toEqual([2]);
  expect(sizes(3, 1)).toEqual([1, 1, 1]);
  expect(sizes(0, 3)).toEqual([]);
  expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
});

describe("going on after a stop", () => {
  test("repeats no trial that has a row, and repeats the one that was cut off", async () => {
    let started = 0;
    during = () => {
      if (++started === 3) stop.abort();
    };
    behave = () => (started === 2 ? "asked" : "pass");
    expect(await go({ tasks: 4, batchSize: 2 })).toBe("it was asked to stop");
    expect(rows().map((row) => row.task_id)).toEqual(ids().slice(0, 2));
    expect(finishedAt()).toBeNull();
    // The third left nothing behind.
    expect(readdirSync(join(root, "jobs", name)).sort()).toEqual(["00001", "00002", "attempts.jsonl"]);

    calls = [];
    stop = new AbortController();
    during = () => {};
    behave = () => "pass";
    expect(await go({ tasks: 4, batchSize: 2 })).toBeUndefined();
    expect(calls.map((call) => ids().indexOf(call.task))).toEqual([2, 3]);
    expect(rows().map((row) => row.task_id)).toEqual(ids().slice(0, 4));
  });

  test("survives a power cut: half a line, a job without an owner, images of the old batch", async () => {
    await go({ tasks: 2 });
    const path = rowsPath(join(root, "results"), name);
    const [first, second] = readFileSync(path, "utf8").split("\n") as [string, string];
    writeFileSync(path, `${first}\n${second.slice(0, 40)}`);
    const runDir = join(root, "jobs", name);
    mkdirSync(join(runDir, "00009", "some-task__Zz99Yy8"), { recursive: true });
    docker.images.push("ours/old:1");
    writeFileSync(join(runDir, "images.json"), JSON.stringify({ before: ["ubuntu:24.04"], used: ["ours/old:1", "ubuntu:24.04"] }));
    docker.leftovers = { container: ["c9"] };
    docker.calls = [];
    calls = [];

    expect(await go({ tasks: 2 })).toBeUndefined();
    expect(calls.map((call) => ids().indexOf(call.task))).toEqual([1]);
    expect(rows().map((row) => row.task_id)).toEqual(ids().slice(0, 2));
    expect(existsSync(join(runDir, "00009"))).toBe(false);
    expect(docker.calls).toContainEqual([
      ...["container", "ls", "--all", "--quiet", "--filter"],
      "label=com.docker.compose.project=some-task__zz99yy8__env",
    ]);
    expect(docker.removed[0]).toBe("ours/old:1");
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1"]);
  });

  test("a second runner touches nothing, whatever its port", async () => {
    const first = go({ tasks: 2, trials: 2 });
    const before = docker.calls.length;
    await expect(go({ tasks: 2, trials: 2 })).rejects.toThrow("another run is active");
    expect(docker.calls.slice(before).filter(([object]) => object === "container")).toEqual([]);
    expect(await first).toBeUndefined();
    expect(rows()).toHaveLength(4);
    // The lock went with the run. A caller that holds it passes it on.
    const lock = lockRunner([join(root, "jobs"), join(root, "cache")]);
    await expect(go()).rejects.toThrow("another run is active");
    lock.release();
    expect(await go({ tasks: 2, trials: 2 })).toBeUndefined();
  });

  test("a trial never gets a second row, not even from something else that writes there", async () => {
    during = (call) => {
      if (call.task !== ids()[1]) return;
      appendLine(rowsPath(join(root, "results"), name), { ...rows()[0]!, task_id: call.task });
    };
    await expect(go({ tasks: 2 })).rejects.toThrow("has a row already");
    expect(rows()).toHaveLength(2);
  });

  test("rows of another run are not taken for its own", async () => {
    await go({ tasks: 2 });
    const path = rowsPath(join(root, "results"), name);
    const own = rows();
    const write = (changed: object) =>
      writeFileSync(path, own.map((row) => `${JSON.stringify({ ...row, ...changed })}\n`).join(""));
    write({ model: "another" });
    await expect(go({ tasks: 2 })).rejects.toThrow("row 1 has another model than the plan");
    writeFileSync(path, `${JSON.stringify({ ...own[0]!, task_id: ids()[7] })}\n`);
    await expect(go({ tasks: 2 })).rejects.toThrow("a task that this run does not have");
  });

  test("ends an orphaned Harbor before it cleans up, and never uses its job number again", async () => {
    mkdirSync(join(root, "jobs", name, "00007", "task__Zz99Yy8"), { recursive: true });
    await go({ tasks: 1 });
    expect(orphans).toEqual([[join(root, "jobs"), 0]]);
    expect(attemptLog().map((attempt) => attempt.job)).toEqual(["00008"]);
  });

  test("a second runner on the same port touches nothing", async () => {
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    // The other one is in the middle of writing a row.
    const path = rowsPath(join(root, "results"), name);
    appendFileSync(path, '{"half');
    await expect(go({ proxyPort: other.port! })).rejects.toThrow();
    expect(docker.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe('{"half');
    await other.stop(true);
  });
});

describe("Docker images", () => {
  test("go after each batch: those the tasks brought in, and no others", async () => {
    const tasks = suiteTasks("dev");
    // The second task's image was on this machine before the run.
    docker.images.push(tasks[1]!.docker_image);
    let most = 0;
    const pull = (image: string) => docker.images.includes(image) || docker.images.push(image);
    during = (call) => {
      // Somebody else pulls an image in the middle of the run.
      if (call.task === tasks[2]!.id) pull("another/session:2");
      // And one task has a second container with an image of its own.
      if (call.task === tasks[3]!.id) {
        pull("redis:7");
        docker.event("create", composeProject(`${call.task.slice(0, 32)}__Ab12Cd3`), "redis:7");
        docker.event("create", "another-project", "another/session:2");
      }
      most = Math.max(most, tasks.filter((task) => docker.images.includes(task.docker_image)).length);
    };
    await go({ tasks: 5, batchSize: 2, trials: 2 });
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1", tasks[1]!.docker_image, "another/session:2"]);
    expect(docker.removed).toEqual([...[0, 2, 3].map((index) => tasks[index]!.docker_image), "redis:7", tasks[4]!.docker_image]);
    // Two of the batch, and the one that was there before.
    expect(most).toBeLessThanOrEqual(3);
    // One name per removal, no --force, and never a prune.
    expect(docker.calls.filter(([object, verb]) => object === "image" && verb === "rm").every((call) => call.length === 3)).toBe(true);
    expect(docker.calls.some((call) => call.includes("prune"))).toBe(false);
  });

  test("that an earlier run left behind go too, whichever run is started next", async () => {
    // Somebody gave up a dev run in the middle of a batch.
    const old = join(root, "jobs", "2026-12-01");
    mkdirSync(join(old, "00004", "task__Zz99Yy8"), { recursive: true });
    writeFileSync(join(old, "images.json"), JSON.stringify({ before: ["ubuntu:24.04"], used: ["ours/old:1"] }));
    const manifest = { plan: { split: "dev" }, finished_at: null };
    writeFileSync(manifestPath(join(root, "results"), "2026-12-01"), JSON.stringify(manifest));
    docker.images.push("ours/old:1");
    // Docker does not let go of it yet.
    docker.used = ["ours/old:1"];
    during = () => {
      docker.used = [];
    };
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1"]);
    expect(existsSync(join(old, "images.json"))).toBe(false);
    expect(existsSync(join(old, "00004"))).toBe(false);
    expect(docker.calls.some((call) => call.at(-1)!.includes("task__zz99yy8"))).toBe(true);
  });

  test("stay on the list while something uses them, also after the next batch has begun", async () => {
    const [first, second] = suiteTasks("dev") as [Task, Task];
    docker.used = [first.docker_image];
    await go({ tasks: 2 });
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1", first.docker_image]);
    const list = JSON.parse(readFileSync(join(root, "jobs", name, "images.json"), "utf8"));
    expect(list.used).toEqual([first.docker_image]);
    expect(list.before).not.toContain(second.docker_image);
    docker.used = [];
    await go({ tasks: 2 });
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1"]);
  });

  test("also go when the run stops early", async () => {
    const image = suiteTasks("dev")[0]!.docker_image;
    during = () => {
      free = 5e9;
    };
    expect(await go({ tasks: 1, trials: 2 })).toContain("only 5.0 GB of disk is free");
    expect(docker.removed).toEqual([image]);
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1"]);
  });
});

describe("a machine in trouble stops the run, without a row for what it spoiled", () => {
  test("little disk before a trial", async () => {
    free = 5.9e9;
    expect(await go()).toBe("only 5.9 GB of disk is free, under the limit of 6 GB");
    expect(calls).toEqual([]);
  });

  test("a full disk during a trial", async () => {
    behave = () => "asked";
    during = () => {
      free = 0.5e9;
    };
    expect(await go({ tasks: 1 })).toBe("the disk ran full during a trial");
    expect(rows()).toEqual([]);
    expect(attemptLog().map((attempt) => attempt.outcome.error)).toEqual(["infrastructure: the disk ran full during a trial"]);
    // A harness that fills the disk does not get new tries forever.
    for (let i = 0; i < 2; i++) {
      free = 50e9;
      expect(await go({ tasks: 1 })).toBe("the disk ran full during a trial");
    }
    expect(rows()).toMatchObject([{ passed: false, error: "infrastructure: the disk ran full during a trial" }]);
  });

  test("a full disk counts also as the first try of a round after tasks that never worked", async () => {
    /** Starts the run again, as something that watches it would, until it finishes. */
    const untilFinished = async (setup: Setup): Promise<number> => {
      for (let starts = 1; starts <= 20; starts++) {
        free = 50e9;
        if ((await go(setup)) === undefined) return starts;
      }
      throw new Error("the run never finished");
    };
    const full = "infrastructure: the disk ran full during a trial";
    // One task cannot start here, and the next one fills the disk.
    behave = (call) => (call.task === ids()[0] ? "setup-failure" : "asked");
    during = () => {
      free = 0.5e9;
    };
    expect(await untilFinished({ tasks: 2, batchSize: 1 })).toBe(4);
    expect(calls.filter((call) => call.task === ids()[1])).toHaveLength(3);
    expect(rows()[1]).toMatchObject({ task_id: ids()[1], error: full });

    // The first two of a batch fill the disk, and the third, which works, is reached.
    rmSync(rowsPath(join(root, "results"), name));
    rmSync(manifestPath(join(root, "results"), name));
    rmSync(join(root, "jobs"), { recursive: true });
    calls = [];
    const fills = (call: Call) => ids().indexOf(call.task) < 2;
    behave = (call) => (fills(call) ? "asked" : "pass");
    during = (call) => {
      if (fills(call)) free = 0.5e9;
    };
    await untilFinished({ tasks: 3, batchSize: 3 });
    expect(calls.map((call) => ids().indexOf(call.task)).toSorted()).toEqual([0, 0, 0, 1, 1, 1, 2]);
    expect(rows().map((row) => [ids().indexOf(row.task_id), row.error])).toEqual([
      [2, null],
      [0, full],
      [1, full],
    ]);
  });

  test("but not a fault that passes", async () => {
    waitMs = 2000;
    const soon = (repair: () => void) => setTimeout(repair, 50);
    const faults = [
      () => {
        docker.up = false;
        soon(() => {
          docker.up = true;
        });
      },
      () => {
        free = 5e9;
        soon(() => {
          free = 50e9;
        });
      },
      () => {
        network = "the network is down (no answer from pypi.org)";
        soon(() => {
          network = undefined;
        });
      },
      () => {
        llama.propsFailure = 504;
      },
    ];
    // Each one between two trials: at the first check after a new row. A timer could fire as late as in the next test.
    let seen = 0;
    checking = () => {
      if (rows().length === seen) return;
      seen = rows().length;
      faults.shift()?.();
    };
    expect(await go({ tasks: 5 })).toBeUndefined();
    expect(faults).toEqual([]);
    expect(rows()).toHaveLength(5);
    expect(rows().every((row) => row.passed)).toBe(true);
  });

  test("no network", async () => {
    network = "the network is down (no answer from pypi.org)";
    expect(await go()).toBe("the network is down (no answer from pypi.org)");
    expect(calls).toEqual([]);
  });

  test("no Docker", async () => {
    docker.up = false;
    expect(await go()).toBe("Docker does not answer");
  });

  test("Docker gone during a trial", async () => {
    during = () => {
      docker.up = false;
    };
    expect(await go()).toBe("Docker stopped answering during a trial");
    expect(rows()).toEqual([]);
    // What could not be removed is removed by the next start, which still knows it.
    expect(docker.images).toHaveLength(3);
    docker.up = true;
    docker.calls = [];
    during = () => {};
    expect(await go()).toBeUndefined();
    const project = `label=com.docker.compose.project=${composeProject(`${ids()[0]!.slice(0, 32)}__Ab12Cd3`)}`;
    expect(docker.calls.find((call) => call[0] === "container")).toEqual(["container", "ls", "--all", "--quiet", "--filter", project]);
    expect(docker.images).toEqual(["ubuntu:24.04", "someone/else:1"]);
    expect(rows()).toHaveLength(2);
  });

  test("another model server than the one it started with", async () => {
    expect(await go({ build: "b1" })).toBe("the model server is not the one this run started with");
    expect(calls).toEqual([]);
  });

  test("no model server", async () => {
    llama.stop();
    expect(await go()).toBe("the model server does not answer");
    expect(calls).toEqual([]);
  });
});

describe("a model server that a server command manages", () => {
  const statusFile = () => join(root, "jobs", name, "status.json");
  const voidKinds = () => attemptLog().map((attempt) => (attempt as { void?: string }).void ?? null);

  test("a try that it was taken from is void, whatever it did, and voids do not use up tries", async () => {
    // Taken away and back four times, more than the three tries a trial has, and
    // more than the voids a loss of the server may cause.
    behave = () => (calls.length <= 4 ? "asked" : "pass");
    during = () => {
      if (calls.length > 4) return;
      server.yieldTo("a game");
      setTimeout(() => server.set(llama.url), 30);
    };
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(calls).toHaveLength(5);
    expect(rows()).toMatchObject([{ passed: true, error: null }]);
    expect(voidKinds()).toEqual(["server", "server", "server", "server", null]);
    expect(runFile().voids).toEqual({ "pi 1.10.0": { server: 4, load: 0 } });
    expect(runFile().repeats).toEqual({});
    expect(lines[0]).toContain(": void, because the model server was not ready from the start of the try to its end; it runs again later");
    const waits = lines.filter((line) => line.includes("waiting since"));
    expect(waits).toHaveLength(4);
    expect(waits[0]).toMatch(/^waiting since \d{4}-\d\d-\d\d \d\d:\d\d: the model server was taken down for someone else: a game$/);
  });

  test("a trial that brings the server down at every try ends with a row, not in a loop, also across a restart", async () => {
    let cut = true;
    // Its own request crashes the server, and the command brings it back at once.
    const third = () => cut && calls.length === 3;
    const [own, url] = [server, llama.url]; // The last timer may fire in the next test.
    during = () => {
      // A person stops the run in the third try, which leaves no trace.
      if (third()) return void setTimeout(() => stop.abort(), 20);
      own.set(undefined, "was lost: it crashed");
      setTimeout(() => own.set(url), 15);
    };
    behave = () => {
      // Far more tries than any limit, so that a run without one ends here.
      if (calls.length > 12) stop.abort();
      return third() ? "asked" : "pass";
    };
    expect(await go({ tasks: 1 })).toBe("it was asked to stop");
    expect(voidKinds()).toEqual(["server", "server"]);
    cut = false;
    stop = new AbortController();
    expect(await go({ tasks: 1 })).toBeUndefined();
    // Three voids, then three tries that count, and a row without a result, although the harness passed.
    expect(calls).toHaveLength(7);
    expect(voidKinds()).toEqual(["server", "server", "server", null, null, null]);
    expect(rows()).toMatchObject([
      { passed: false, error: "infrastructure: the model server was lost during the try, also after 3 void tries" },
    ]);
    expect(runFile().voids).toEqual({ "pi 1.10.0": { server: 3, load: 0 } });
    expect(runFile().repeats).toEqual({ "pi 1.10.0": 2 });
  });

  test("a harness that brings the server down at every try, on several tasks, gets rows and does not hold up the others", async () => {
    // One harness's requests crash the server, and the command brings it back at once.
    const [own, url] = [server, llama.url]; // The last timer may fire in the next test.
    during = (call) => {
      if (!call.harness.startsWith("pi")) return;
      own.set(undefined, "was lost: it crashed");
      setTimeout(() => own.set(url), 15);
    };
    behave = () => {
      // Far more tries than any limit, so that a run that never ends stops here.
      if (calls.length > 40) stop.abort();
      return "pass";
    };
    expect(await go({ tasks: 2, batchSize: 2, harnesses: [pi, harness(BASELINE)] })).toBeUndefined();
    const lost = "infrastructure: the model server was lost during the try, also after 3 void tries";
    expect(rows().map((row) => [row.harness, row.passed, row.error]).toSorted()).toEqual([
      ["monad-native", true, null],
      ["monad-native", true, null],
      ["pi", false, lost],
      ["pi", false, lost],
    ]);
    expect(runFile().repeats).toEqual({ "pi 1.10.0": 4 });
  });

  test("a harness that never starts, and whose first tries were void, gets rows and does not hold up the others", async () => {
    const [own, url] = [server, llama.url];
    let taken = 0;
    behave = (call) => {
      if (calls.length > 30) stop.abort();
      if (!call.harness.startsWith("pi")) return "pass";
      if (++taken > 2) return "setup-failure";
      own.yieldTo("a game");
      setTimeout(() => own.set(url), 15);
      return "asked";
    };
    expect(await go({ tasks: 2, batchSize: 2, harnesses: [pi, harness(BASELINE)] })).toBeUndefined();
    expect(rows().map((row) => [row.harness, row.passed, row.error?.split(":")[0]]).toSorted()).toEqual([
      ["monad-native", true, undefined],
      ["monad-native", true, undefined],
      ["pi", false, "infrastructure"],
      ["pi", false, "infrastructure"],
    ]);
  });

  test("a try it was taken from is void also after three losses", async () => {
    during = () => {
      if (calls.length > 4) return;
      if (calls.length === 4) server.yieldTo("a game");
      else server.set(undefined, "was lost: it crashed");
      setTimeout(() => server.set(llama.url), 15);
    };
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(voidKinds()).toEqual(["server", "server", "server", "server", null]);
    expect(rows()).toMatchObject([{ passed: true, error: null }]);
  });

  test("a try is void, not counted, when the server is taken away while it is checked right after the try", async () => {
    // The only request fails, so the server has to show after the try that it still works.
    behave = () => (calls.length === 1 ? "malformed" : "pass");
    during = () => {
      if (calls.length > 1) return;
      llama.onCompletion = () => {
        llama.onCompletion = undefined;
        // It goes down in the middle of that check.
        llama.broken = true;
        server.yieldTo("a game");
        setTimeout(() => {
          llama.broken = false;
          server.set(llama.url);
        }, 15);
      };
    };
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(voidKinds()).toEqual(["server", null]);
    expect(rows()).toMatchObject([{ passed: true, error: null }]);
    expect(runFile().repeats).toEqual({});
  });

  test("a pass is void too when the server went away and came back during the try", async () => {
    during = () => {
      if (calls.length === 1) server.set(llama.url);
    };
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(voidKinds()).toEqual(["server", null]);
    expect(rows()).toHaveLength(1);
  });

  test("before a trial the run waits for it without a limit, says so with the time, and again every so often", async () => {
    server.set(undefined, "was lost: the tunnel broke");
    remindMs = 150;
    let status: { waiting: { for: string } | null } | undefined;
    setTimeout(() => {
      status = JSON.parse(readFileSync(statusFile(), "utf8"));
      server.set(llama.url);
    }, 400);
    // Far longer than a fault of the machine may last (waitMs is 50).
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(rows()).toHaveLength(1);
    const waits = lines.filter((line) => line.includes("the model server was lost: the tunnel broke"));
    expect(waits[0]).toMatch(/^waiting since \d{4}-\d\d-\d\d \d\d:\d\d: the model server was lost/);
    expect(waits.slice(1).length).toBeGreaterThanOrEqual(1);
    expect(waits.slice(1).every((line) => line.startsWith("still waiting, since"))).toBe(true);
    expect(waits.length).toBeLessThanOrEqual(4);
    expect(status?.waiting?.for).toBe("the model server was lost: the tunnel broke");
    // Gone when the run ends.
    expect(existsSync(statusFile())).toBe(false);
  });

  test("a try that also stopped the run counts as a stop, not as a void", async () => {
    during = () => {
      server.set(llama.url);
      docker.up = false;
    };
    expect(await go({ tasks: 1 })).toBe("Docker stopped answering during a trial");
    expect(attemptLog()).toMatchObject([{ stop: "Docker stopped answering during a trial" }]);
    expect(voidKinds()).toEqual([null]);
  });

  test("a server command that ends stops the run", async () => {
    server.end("the server command ended (exit code 1)");
    expect(await go({ tasks: 1 })).toBe("the server command ended (exit code 1)");
    expect(calls).toEqual([]);
  });
});

describe("a busy machine", () => {
  const rule = { start: 1.5, void: 2, cpus: 2 };
  const loads = () => attemptLog().map((attempt) => (attempt as { void?: string }).void ?? null);

  test("a trial waits for the load to fall, and says what it waits for", async () => {
    load = 3.5;
    loadWaitMs = 5000;
    setTimeout(() => {
      load = 1;
    }, 150);
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    expect(lines[0]).toMatch(/^waiting since .*: the 1-minute load average is 3\.5, and a trial starts under 3\.0$/);
    expect(rows()).toMatchObject([{ passed: true, load_mean: 1, load_max: 1, load_over_limit: false }]);
  });

  test("the machine is checked after the wait for the load, not before it", async () => {
    load = 1;
    loadWaitMs = 5000;
    during = () => {
      if (calls.length > 1) return;
      // After this trial the next one waits for the load, and the disk fills up in the meantime.
      load = 3.5;
      setTimeout(() => {
        free = 5e9;
        load = 1;
      }, 300);
    };
    expect(await go({ tasks: 2, batchSize: 2, loadRule: rule })).toBe("only 5.0 GB of disk is free, under the limit of 6 GB");
    expect(calls).toHaveLength(1);
  });

  test("and starts anyway when it does not fall in time", async () => {
    load = 3.5;
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    expect(lines).toContain("the load stayed high for 0 min; the trial starts anyway");
    // Over the start limit, under the void limit: it counts.
    expect(rows()).toMatchObject([{ passed: true, load_mean: 3.5, load_over_limit: false }]);
  });

  test("a trial with a mean load over the limit is void, passed or not, three times at most, and then counts, marked", async () => {
    load = 4.5;
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    expect(loads()).toEqual(["load", "load", "load", null]);
    expect(rows()).toMatchObject([{ passed: true, load_mean: 4.5, load_max: 4.5, load_over_limit: true }]);
    expect(runFile().voids).toEqual({ "pi 1.10.0": { server: 0, load: 3 } });
    expect(lines.find((line) => line.includes("void"))).toContain(
      "void, because this machine was too busy: a mean load of 4.5, over 4.0; it runs again later",
    );
  });

  test("the mean and the highest load of the trial go into its row", async () => {
    load = 1;
    install = () => Bun.sleep(5);
    agentMs = 150;
    during = () => {
      setTimeout(() => {
        load = 3.9;
      }, 60);
    };
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    const [row] = rows();
    expect(row!.load_max).toBe(3.9);
    expect(row!.load_mean!).toBeGreaterThan(1);
    expect(row!.load_mean!).toBeLessThan(3.9);
    expect(loads()).toEqual([null]);
  });

  test("tests that load the machine do not void the try: they do when a solution works, and not when it fails at once", async () => {
    load = 1;
    install = () => Bun.sleep(5);
    testsMs = 100;
    testing = () => {
      load = 100;
    };
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    expect(loads()).toEqual([null]);
    expect(rows()).toMatchObject([{ passed: true, load_mean: 1, load_over_limit: false }]);
  });

  test("a row without a result is not counted over the limit", async () => {
    load = 100;
    behave = () => "setup-failure";
    await go({ tasks: 1, loadRule: rule });
    expect(rows()).toMatchObject([{ passed: false, load_over_limit: false }]);
  });

  test("the load of a trial is taken from the agent's start to its end, not while the harness is installed", async () => {
    load = 1;
    install = async () => {
      load = 100;
      await Bun.sleep(100);
      load = 1;
      // So that no sample of the install has the same time as the agent's start,
      // also where the clock moves in steps of 16 ms (Windows).
      await Bun.sleep(40);
    };
    agentMs = 100;
    expect(await go({ tasks: 1, loadRule: rule })).toBeUndefined();
    expect(loads()).toEqual([null]);
    expect(rows()).toMatchObject([{ passed: true, load_mean: 1, load_max: 1, load_over_limit: false }]);
  });

  test("without a load rule nothing is watched", async () => {
    load = 100;
    expect(await go({ tasks: 1 })).toBeUndefined();
    expect(rows()).toMatchObject([{ load_mean: null, load_max: null, load_over_limit: false }]);
  });
});

describe("the holdout", () => {
  test("leaves rows without task names, and nothing else", async () => {
    let jobsWhileRunning = 0;
    during = (_, jobDir) => {
      jobsWhileRunning = Math.max(jobsWhileRunning, readdirSync(join(jobDir, "..")).filter((entry) => /^\d{5}$/.test(entry)).length);
    };
    behave = (call) => (call.task === ids("holdout")[0] ? "fail" : "pass");
    expect(await go({ split: "holdout", tasks: 3, trials: 2, batchSize: 2 })).toBeUndefined();
    expect(rows()).toHaveLength(6);
    expect(rows().filter((row) => row.passed)).toHaveLength(4);
    expect(new Set(rows().map((row) => row.task_id)).size).toBe(3);
    // In an order of their own: in the order of holdout.txt, the n-th label would
    // be the n-th line of the list.
    const labels = ids("holdout").slice(0, 3).map((id) => rowTaskId("holdout", id));
    const written = [...new Set(rows().map((row) => row.task_id))];
    expect(written.toSorted()).toEqual(labels.toSorted());
    expect(written).not.toEqual(labels);
    // Transcripts go after every trial, not at the end.
    expect(jobsWhileRunning).toBe(1);
    expect(existsSync(join(root, "jobs", name))).toBe(false);
    expect(readdirSync(join(root, "cache", dataset.task_org))).toEqual([]);

    // Booleans, so that a failure here prints no id either.
    const texts = [...lines, ...readdirSync(join(root, "results")).map((file) => readFileSync(join(root, "results", file), "utf8"))];
    const leaks = ids("holdout").filter((id) => texts.some((text) => text.includes(id))).length;
    expect(leaks).toBe(0);
    expect(lines.at(-1)).toBe("6 of 6 trials done");
  });

  test("what an interrupted holdout run left is deleted by the next run, whichever that is", async () => {
    const old = join(root, "jobs", "2026-12-01", "00004");
    mkdirSync(join(old, "task__Zz99Yy8"), { recursive: true });
    const manifest = { plan: { split: "holdout" }, finished_at: null };
    writeFileSync(manifestPath(join(root, "results"), "2026-12-01"), JSON.stringify(manifest));
    const cached = join(root, "cache", dataset.task_org, ids("holdout")[0]!);
    mkdirSync(cached, { recursive: true });
    await go({ tasks: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(cached)).toBe(false);
    // A dev run keeps its own.
    expect(existsSync(join(root, "jobs", name, "00001"))).toBe(true);
  });
});
