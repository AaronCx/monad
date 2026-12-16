import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Harness, readHarnessDefinitions } from "../lib/harnesses.ts";
import { readDataset, suiteTasks } from "../lib/suites.ts";
import { findRepairable, findUnfinished, goOn, makePlan, parseArguments } from "../run.ts";
import { BASELINE, CHANGE, codeOf, row, run } from "./rows.ts";

const root = mkdtempSync(join(tmpdir(), "monad-run-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const noBudget = join(root, "none.json");

const needed = ["--endpoint", "http://127.0.0.1:8081/v1", "--model", "m", "--harness", "pi"];
const parse = (...more: string[]) => parseArguments([...needed, ...more], noBudget);

describe("arguments", () => {
  test("defaults", () => {
    expect(parse()).toMatchObject({
      split: "dev",
      trials: 3,
      capSec: 900,
      maxOutputTokens: 8192,
      batchSize: 3,
      harnesses: ["pi"],
      excluded: {},
      sampling: { temperature: 0.6, top_p: 0.95, top_k: 20 },
      dryRun: false,
    });
    expect(parse("--suite", "holdout").trials).toBe(5);
    expect(parse("--cap", "none").capSec).toBeNull();
    expect(parse("--exclude", "codex=no /v1/responses, a=b").excluded).toEqual({ codex: "no /v1/responses, a=b" });
  });

  test("refuses what would make a run unfair or unclear", () => {
    expect(() => parseArguments(["--model", "m", "--harness", "pi"], noBudget)).toThrow("--endpoint is missing");
    expect(() => parse("--suite", "holdout", "--limit", "3")).toThrow("whole or not at all");
    expect(() => parse("--suite", "all")).toThrow("dev or holdout");
    expect(() => parse("--exclude", "codex")).toThrow("needs a reason");
    expect(() => parse("--exclude", "pi=slow")).toThrow("both in and excluded");
    expect(() => parse("--exclude", "nope=x")).toThrow("no such harness");
    expect(() => parse("--sampling", '{"seed":1}')).toThrow("repeat each other");
    expect(() => parse("--sampling", '{"temperature":"hot"}')).toThrow("object of numbers");
    expect(() => parse("--sampling", "hot")).toThrow("must be JSON");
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
  const plan = (harnesses: Harness[], more: string[] = [], on: typeof server | { [key: string]: any } = server) =>
    makePlan(parse(...more), { dataset: readDataset(), tasks: suiteTasks("dev"), harnesses, server: on as typeof server });

  test("takes two monad builds, and not the same one twice", () => {
    expect(plan([monad(BASELINE), monad(CHANGE)]).harnesses).toHaveLength(2);
    expect(() => plan([monad(BASELINE), monad(BASELINE)])).toThrow("listed twice");
  });

  test("takes the window from the server, and not more than it has", () => {
    expect(plan([monad(BASELINE)]).context_window).toBe(32768);
    expect(plan([monad(BASELINE)], ["--context", "16384"]).context_window).toBe(16384);
    expect(() => plan([monad(BASELINE)], ["--context", "65536"])).toThrow("more than the server's 32768");
    expect(() => plan([monad(BASELINE)], [], { ...server, context_window: null })).toThrow("give --context");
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

  test("says which command goes on with a run that stopped early", () => {
    expect(goOn([...needed, "--repair", "2026-12-05"])).toBe("The same command goes on from here");
    // Given again, --new would start yet another run.
    expect(goOn([...needed, "--new", "--exclude", "codex=it's slow"])).toBe(
      "To go on from here: bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model m --harness pi --exclude 'codex=it'\\''s slow'",
    );
  });
});
