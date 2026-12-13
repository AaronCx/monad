import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Docker, composeProject } from "../lib/docker.ts";
import type { HarborJob } from "../lib/harbor.ts";
import { type Harness, readHarnessDefinitions } from "../lib/harnesses.ts";
import { type Plan, type Row, type RunManifest, manifestPath, readLines, rowTaskId, rowsPath } from "../lib/results.ts";
import { runPlan } from "../lib/runner.ts";
import { type Task, readDataset, suiteTasks } from "../lib/suites.ts";
import { FakeDocker } from "./fake-docker.ts";
import { type FakeLlama, startFakeLlama } from "./fake-llama.ts";
import fixtures from "./fixtures/trials.json";
import { BASELINE, CHANGE, codeOf } from "./rows.ts";

/**
 * How one attempt goes. "asked" stays running until it is told to stop. "crash"
 * ends before the first request, and "blip" fails after it got past an outage.
 */
type Behaviour = "pass" | "fail" | "setup-failure" | "timeout" | "oom" | "asked" | "crash" | "blip";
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
let free: number;
/** What is wrong with the network, if anything. */
let network: string | undefined;
let behave: (call: Call) => Behaviour;
/** Called while an attempt is running. */
let during: (call: Call, jobDir: string) => void;
let stop: AbortController;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-runner-"));
  mkdirSync(join(root, "results"));
  llama = startFakeLlama();
  docker = new FakeDocker(["ubuntu:24.04", "someone/else:1"]);
  calls = [];
  lines = [];
  free = 50e9;
  network = undefined;
  behave = () => "pass";
  during = () => {};
  stop = new AbortController();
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
      body: JSON.stringify({ messages: [], temperature: 0 }),
    }).then((answer) => answer.text());

  const work = async (): Promise<void> => {
    mkdirSync(trialDir, { recursive: true });
    // The task is downloaded, and its image is pulled.
    mkdirSync(join(root, "cache", dataset.task_org, task), { recursive: true });
    const image = suites().find((entry) => entry.id === task)!.docker_image;
    if (!docker.images.includes(image)) docker.images.push(image);
    docker.event("create", composeProject(trialName), image);
    docker.event("start", composeProject(trialName), image);
    const behaviour = behave(call);
    const write = (fixture: keyof typeof fixtures, over: object = {}) => {
      const result = structuredClone(fixtures[fixture]) as Record<string, any>;
      result.agent_info.version = version;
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
    await ask();
    during(call, jobDir);
    if (behaviour === "asked") return stopped;
    if (behaviour === "oom") docker.event("oom", composeProject(trialName), image);
    if (behaviour === "timeout") {
      writeFileSync(join(trialDir, "exception.txt"), "AgentTimeoutError");
      // The agent lives on in its container while the tests run.
      for (let i = 0; i < 200; i++) {
        if ((await ask()).includes("this trial is over")) break;
        await Bun.sleep(5);
      }
    }
    const fixture = { pass: "smoke-ok", fail: "smoke-error", timeout: "smoke-hang", oom: "oom", blip: "smoke-error" } as const;
    // The tests ran just now.
    const now = new Date().toISOString();
    write(fixture[behaviour], { verifier: { started_at: now, finished_at: now } });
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
}
function go(setup: Setup = {}) {
  const { split = "dev", tasks = 2, trials = 1, harnesses = [pi], batchSize = 1 } = setup;
  const { proxyPort = 0, build = "b13171-abcdef" } = setup;
  const chosen = suiteTasks(split).slice(0, tasks);
  const plan: Plan = {
    split,
    tasks,
    trials,
    agent_timeout_cap_s: 900,
    max_attempts: 3,
    dataset: dataset.name,
    dataset_version: dataset.ref,
    dataset_release: "x",
    model: "test-model",
    context_window: 32768,
    max_output_tokens: 8192,
    sampling: { temperature: 0.6 },
    server: { kind: "llama-server", build, context_window: 32768, slots: 1, where: "this machine" },
    harnesses: harnesses.map(({ id, version }) => ({ id, version })),
    excluded: {},
  };
  const manifest: RunManifest = {
    plan,
    machine: { processor: "x", memory_gb: 16, system: "x", docker: "x" },
    tooling_commit: "x",
    started_at: "2026-12-20T00:00:00.000Z",
    finished_at: null,
    repeats: {},
    repairs: [],
  };
  const results = join(root, "results");
  writeFileSync(manifestPath(results, name), JSON.stringify(manifest));
  return runPlan(
    {
      name,
      manifest,
      dataset,
      tasks: chosen,
      harnesses,
      endpoint: new URL(llama.url),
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
      networkProblem: async () => network,
      freeBytes: () => free,
      log: (line) => lines.push(line),
      serverWaitMs: 50,
      pollMs: 10,
      networkPollMs: 10,
    },
    stop.signal,
  );
}
const rows = (): Row[] => readLines<Row>(rowsPath(join(root, "results"), name));
const finishedAt = () =>
  (JSON.parse(readFileSync(manifestPath(join(root, "results"), name), "utf8")) as RunManifest).finished_at;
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

  test("a timed out agent cannot use the model while the tests run", async () => {
    behave = () => "timeout";
    await go({ tasks: 1 });
    expect(rows()).toMatchObject([{ passed: false, error: "AgentTimeoutError" }]);
    const [attempt] = readLines<{ proxy: { late: number } }>(join(root, "jobs", name, "attempts.jsonl"));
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
    // Fixed, and the same command: the two go on with the tries they have left.
    behave = () => "pass";
    expect(await go({ tasks: 4, batchSize: 2 })).toBeUndefined();
    expect(rows()).toHaveLength(4);
  });
});

describe("what is a result and what is not", () => {
  test("an outage that the harness got past does not give its failure another try", async () => {
    behave = () => "blip";
    await go({ tasks: 1 });
    expect(calls).toHaveLength(1);
    expect(rows()).toMatchObject([{ passed: false, error: "NonZeroAgentExitCodeError" }]);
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
      during = () => {
        network = calls.length === 1 ? "the network is down (no answer from pypi.org)" : undefined;
      };
      await go({ tasks: 1 });
      const attempts = readLines<{ outcome: Row }>(join(root, "jobs", name, "attempts.jsonl"));
      expect(attempts.map((attempt) => attempt.outcome.error)).toEqual([
        "infrastructure: the network was down while the tests ran",
        behaviour === "pass" ? null : "NonZeroAgentExitCodeError",
      ]);
    }
  });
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
    expect(await go()).toBe("the disk ran full during a trial");
    expect(rows()).toEqual([]);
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
    expect(rows()[0]!.task_id).toBe(rowTaskId("holdout", ids("holdout")[0]!));
    // Transcripts go after every trial, not at the end.
    expect(jobsWhileRunning).toBe(1);
    expect(existsSync(join(root, "jobs", name))).toBe(false);
    expect(readdirSync(join(root, "cache", dataset.task_org))).toEqual([]);

    // Booleans, so that a failure here prints no id either.
    const written = [...lines, ...readdirSync(join(root, "results")).map((file) => readFileSync(join(root, "results", file), "utf8"))];
    const leaks = ids("holdout").filter((id) => written.some((text) => text.includes(id))).length;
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
