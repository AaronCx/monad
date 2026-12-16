import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Harness, readHarnessDefinitions } from "../lib/harnesses.ts";
import { type Task, readDataset, suiteTasks, tooLarge } from "../lib/suites.ts";
import { rowTaskId } from "../lib/results.ts";
import type { ServerInfo } from "../lib/server.ts";
import { fixedServer } from "../lib/model-server.ts";
import { findRepairable, findUnfinished, goOn, makePlan, parseArguments, serverAtStart, stopCode } from "../run.ts";
import { startFakeLlama } from "./fake-llama.ts";
import { FakeServer } from "./fake-model-server.ts";
import { BASELINE, CHANGE, codeOf, row, run } from "./rows.ts";

const root = mkdtempSync(join(tmpdir(), "monad-run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const noBudget = join(root, "none.json");
const models = join(root, "models");
mkdirSync(models);
const settings = { temperature: 0.6, top_p: 0.95, top_k: 20, reasoning_effort: "high" };
writeFileSync(
  join(models, "m.json"),
  JSON.stringify({ served_name: "org/m:9b", context_length: 32768, output_limit: 8192, settings }),
);

const needed = ["--endpoint", "http://127.0.0.1:8081/v1", "--model", "m", "--harness", "pi"];
const parse = (...more: string[]) => parseArguments([...needed, ...more], noBudget, models);

describe("arguments", () => {
  test("defaults", () => {
    expect(parse()).toMatchObject({
      split: "dev",
      trials: 3,
      capSec: 900,
      batchSize: 3,
      harnesses: ["pi"],
      excluded: {},
      model: { served_name: "org/m:9b", context_length: 32768, output_limit: 8192, settings },
      serialRequests: true,
      dryRun: false,
    });
    expect(parse("--parallel-requests").serialRequests).toBe(false);
    expect(parse().load).toEqual({ start: 1.5, void: 2 });
    expect(parse("--start-load", "1", "--void-load", "2.5").load).toEqual({ start: 1, void: 2.5 });
    const managed = parseArguments(["--server-cmd", "./serve --gpu", "--model", "m", "--harness", "pi"], noBudget, models);
    expect(managed).toMatchObject({ endpoint: undefined, serverCmd: "./serve --gpu" });
    expect(parse("--suite", "holdout").trials).toBe(5);
    expect(parse("--cap", "none").capSec).toBeNull();
    expect(parse("--exclude", "codex=no /v1/responses, a=b").excluded).toEqual({ codex: "no /v1/responses, a=b" });
  });

  test("refuses what would make a run unfair or unclear", () => {
    // --server-cmd is the other way to name the server; one of the two is missing.
    expect(() => parseArguments(["--model", "m", "--harness", "pi"], noBudget, models)).toThrow(
      "give either --endpoint or --server-cmd",
    );
    expect(() => parse("--server-cmd", "./serve")).toThrow("give either --endpoint or --server-cmd");
    expect(() => parse("--start-load", "0")).toThrow("--start-load must be a number above zero");
    expect(() => parse("--void-load", "two")).toThrow("--void-load must be a number above zero");
    expect(() => parse("--suite", "holdout", "--limit", "3")).toThrow("whole or not at all");
    expect(() => parse("--suite", "all")).toThrow("dev or holdout");
    expect(() => parse("--exclude", "codex")).toThrow("needs a reason");
    expect(() => parse("--exclude", "pi=slow")).toThrow("both in and excluded");
    expect(() => parse("--exclude", "nope=x")).toThrow("no such harness");
    // Settings come only from the model's file, which models.test.ts checks.
    expect(() => parse("--sampling", '{"temperature":0}')).toThrow();
    expect(() => parse("--context", "65536")).toThrow();
    expect(() => parseArguments([...needed.slice(0, 3), "nope", "--harness", "pi"], noBudget, models)).toThrow(
      "there is no bench/models/nope.json",
    );
    expect(() => parse("--trials", "0")).toThrow("above zero");
    expect(() => parse("--cap", "900s")).toThrow("above zero");
    expect(() => parse("--nope")).toThrow();
    expect(() => parse("--new", "--repair", "2026-12-20")).toThrow("opposites");
    const paid = [...needed];
    paid[1] = "https://api.openai.com/v1";
    expect(() => parseArguments(paid, noBudget)).toThrow("needs bench/budget.json");
  });
});

describe("the plan", () => {
  const server = {
    kind: "llama-server",
    build: "b1",
    context_window: 32768,
    slots: 1,
    where: "this machine",
  } as const;
  const monad = (version: string): Harness => ({
    ...readHarnessDefinitions()["monad-native"]!,
    id: "monad-native",
    version,
    build: { commit: version, code: codeOf(version), dir: "/dist" },
  });
  const plan = (
    harnesses: Harness[],
    more: string[] = [],
    on: typeof server | { [key: string]: any } = server,
    leftOut: Task[] = [],
  ) => {
    const args = parse(...more);
    const tasks = suiteTasks(args.split).filter((task) => !leftOut.some((left) => left.id === task.id));
    return makePlan(args, { dataset: readDataset(), tasks, leftOut, harnesses, server: on as typeof server, cpus: 10 });
  };

  test("leaves out what needs more memory than Docker has, by the rule: ids for dev, labels for the holdout", () => {
    const docker = 8319438848;
    const dev = tooLarge(suiteTasks("dev"), docker);
    expect(dev.length).toBeGreaterThan(0);
    const devPlan = plan([monad(BASELINE)], [], server, dev);
    expect(devPlan.left_out).toEqual(dev.map((task) => task.id));
    expect(devPlan.tasks + devPlan.left_out.length).toBe(readDataset().dev_count);
    const holdout = tooLarge(suiteTasks("holdout"), docker);
    const holdoutPlan = plan([monad(BASELINE)], ["--suite", "holdout"], server, holdout);
    expect(holdoutPlan.left_out).toEqual(holdout.map((task) => rowTaskId("holdout", task.id)).sort());
    // Booleans, so that a failure prints no id.
    expect(holdout.some((task) => JSON.stringify(holdoutPlan).includes(task.id))).toBe(false);
  });

  test("takes two monad builds, and not the same one twice", () => {
    expect(plan([monad(BASELINE), monad(CHANGE)]).harnesses).toHaveLength(2);
    expect(() => plan([monad(BASELINE), monad(BASELINE)])).toThrow("listed twice");
  });

  test("takes the window and settings from the model file, and not more window than the server has", () => {
    expect(plan([monad(BASELINE)])).toMatchObject({
      model: "org/m:9b",
      context_window: 32768,
      max_output_tokens: 8192,
      settings,
      serial_requests: true,
      load: { start: 1.5, void: 2, cpus: 10 },
    });
    expect(plan([monad(BASELINE)], [], { ...server, context_window: 65536 }).context_window).toBe(32768);
    expect(plan([monad(BASELINE)], [], { ...server, context_window: null }).context_window).toBe(32768);
    expect(() => plan([monad(BASELINE)], [], { ...server, context_window: 16384 })).toThrow(
      "context_length 32768 is more than the server's 16384",
    );
  });

  test("does not change which tasks an unfinished run has", () => {
    const results = join(root, "memory");
    mkdirSync(results);
    const all = plan([monad(BASELINE)]);
    writeFileSync(join(results, "2026-12-01.run.json"), JSON.stringify(run("2026-12-01", [], all, false).manifest));
    expect(findUnfinished(all, results)?.name).toBe("2026-12-01");
    // Docker has less memory now.
    const fewer = plan([monad(BASELINE)], [], server, tooLarge(suiteTasks("dev"), 8319438848));
    expect(() => findUnfinished(fewer, results)).toThrow("left out 0 tasks for memory, and Docker's memory would leave out");
  });

  test("finds its own unfinished run, and only that", () => {
    const results = join(root, "results");
    mkdirSync(results);
    const wanted = plan([monad(BASELINE)]);
    const save = (name: string, over: object, finished: boolean) =>
      writeFileSync(join(results, `${name}.run.json`), JSON.stringify(run(name, [], { ...wanted, ...over }, finished).manifest));
    save("2026-12-01", {}, true);
    save("2026-12-02", { trials: 5 }, false);
    expect(findUnfinished(wanted, results)).toBeUndefined();
    save("2026-12-03", {}, false);
    expect(findUnfinished(wanted, results)?.name).toBe("2026-12-03");
    // The same settings on a rebuilt server are not the same run.
    const moved = plan([monad(BASELINE)], [], { ...server, build: "b2" });
    expect(() => findUnfinished(moved, results)).toThrow("run 2026-12-03 has the same settings but was started on another server");
  });

  test("takes up a finished run only for its invalid trials, and only with the same settings", () => {
    const results = join(root, "repair");
    mkdirSync(results);
    const wanted = plan([monad(BASELINE)]);
    const save = (name: string, error: string | null, finished = true, repaired = false) => {
      const { manifest } = run(name, [], wanted, finished);
      if (repaired) manifest.repairs.push({ at: "2026-12-05T08:00:00.000Z", trials: 1 });
      writeFileSync(join(results, `${name}.run.json`), JSON.stringify(manifest));
      writeFileSync(join(results, `${name}.jsonl`), `${JSON.stringify(row({ error }))}\n`);
    };
    save("2026-12-01", "infrastructure: x");
    save("2026-12-02", "AgentTimeoutError");
    save("2026-12-03", "infrastructure: x", false);
    expect(findRepairable(wanted, "2026-12-01", results).name).toBe("2026-12-01");
    expect(() => findRepairable(wanted, "2026-12-02", results)).toThrow("every trial of run 2026-12-02 has a valid result");
    expect(() => findRepairable(wanted, "2026-12-03", results)).toThrow("go on with it without --repair");
    expect(() => findRepairable(wanted, "2026-12-04", results)).toThrow("there is no run 2026-12-04");
    const longer = plan([monad(BASELINE)], ["--cap", "1800"]);
    expect(() => findRepairable(longer, "2026-12-01", results)).toThrow("other settings or on another server");
    // A repair that stopped early goes on with the same command.
    save("2026-12-05", null, false, true);
    expect(findRepairable(wanted, "2026-12-05", results).manifest.finished_at).toBeNull();
    expect(() => findRepairable(longer, "2026-12-05", results)).toThrow("other settings or on another server");
  });

  test("stops with exit code 4, not 3, when the server command will not stay up", () => {
    const fixed = fixedServer(new URL("http://127.0.0.1:8081/v1"));
    expect(stopCode(fixed)).toBe(3);
    expect(stopCode({ ...fixed, ended: () => "the server command ended 3 times within an hour" })).toBe(4);
  });

  test("says which command goes on with a run that stopped early", () => {
    expect(goOn([...needed, "--repair", "2026-12-05"])).toBe("The same command goes on from here");
    // Given again, --new would start yet another run.
    expect(goOn([...needed, "--new", "--exclude", "codex=it's slow"])).toBe(
      "To go on from here: bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model m --harness pi --exclude 'codex=it'\\''s slow'",
    );
  });
});

describe("the model server when a run starts", () => {
  const info: ServerInfo = { kind: "llama-server", build: "b13171-abcdef", context_window: 32768, slots: 1, where: "this machine" };

  test("is waited for while it does not answer as a run needs, and said once", async () => {
    const llama = startFakeLlama();
    // Still loading: llama-server answers /props with 503 for a while.
    llama.propsFailure = 503;
    const lines: string[] = [];
    const server = fixedServer(new URL(llama.url));
    const options = { waitMs: 2000, log: (line: string) => lines.push(line) };
    expect(await serverAtStart(server, "test-model", new AbortController().signal, options)).toEqual(info);
    expect(lines).toEqual([
      expect.stringMatching(
        /^waiting since \d{4}-\d\d-\d\d \d\d:\d\d: the model server does not answer as a run needs: the server answered \/props with status 503$/,
      ),
    ]);
    llama.stop();
  });

  test("gives the reason when it does not answer in time, for a run that stops with exit code 3", async () => {
    const llama = startFakeLlama();
    llama.stop();
    const options = { waitMs: 100, log: () => {} };
    const reason = await serverAtStart(fixedServer(new URL(llama.url)), "test-model", new AbortController().signal, options);
    expect(reason).toStartWith("the model server does not answer as a run needs: ");
  });

  test("is waited for without a limit when it is taken away while it is asked", async () => {
    const llama = startFakeLlama();
    const gone = startFakeLlama();
    gone.stop();
    // Ready at an address that does not answer yet, and then taken away.
    const server = new FakeServer(gone.url);
    const started = Date.now();
    setTimeout(() => server.yieldTo("a game"), 50);
    setTimeout(() => server.set(llama.url), 600);
    const options = { waitMs: 200, log: () => {} };
    expect(await serverAtStart(server, "test-model", new AbortController().signal, options)).toEqual(info);
    // Longer than the limit for a server that does not answer.
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
    llama.stop();
  });
});
