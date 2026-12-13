import { describe, expect, test } from "bun:test";
import { NoVerdict, compare, compareInRun, describe as explain, fewestBetterTasks, smallestPassable } from "../compare.ts";
import { random } from "../lib/stats.ts";
import { BASELINE, CHANGE, run, side, suiteOf } from "./rows.ts";

/** 25 tasks: the first ones as given, the rest never solved. */
const of25 = (...passes: number[]): number[] => [...passes, ...Array(25 - passes.length).fill(0)];
const suite = suiteOf(25);
const judge = (before: number[], after: number[], tokens = 900) =>
  compare(side(BASELINE, before), side(CHANGE, after, 3, { input_tokens: tokens }), suite);

describe("the keep rule", () => {
  test("five tasks better and none worse is the least that passes", () => {
    const result = judge(of25(), of25(1, 1, 1, 1, 1));
    expect(result).toMatchObject({ keep: true, p: 1 / 32, better: 5, worse: 0, failed: [], tokenRatio: 1 });
    expect(result.meanDifference).toBeCloseTo(5 / 75);
    // Four tasks, even from never to always, is 1/16.
    expect(judge(of25(), of25(3, 3, 3, 3))).toMatchObject({ keep: false, p: 1 / 16 });
  });

  test("one task worse undoes five better", () => {
    // Sizes are all 1 and the sum is 4 of 6: 1 + 6 of 64 patterns reach it.
    expect(judge(of25(0, 0, 0, 0, 0, 1), of25(1, 1, 1, 1, 1, 0))).toMatchObject({ keep: false, p: 7 / 64, worse: 1 });
  });

  test("no change and a worse change are dropped", () => {
    expect(judge(of25(1, 2), of25(1, 2))).toMatchObject({ keep: false, p: 1, meanDifference: 0 });
    const worse = judge(of25(1, 1, 1, 1, 1), of25());
    expect(worse.keep).toBe(false);
    expect(worse.failed).toContain("the mean difference is not above zero");
  });

  test("tokens may rise by a quarter and no more", () => {
    const better = of25(1, 1, 1, 1, 1);
    // 1,000 tokens per trial in the baseline; output stays at 100.
    expect(judge(of25(), better, 1150)).toMatchObject({ keep: true, tokenRatio: 1.25 });
    expect(judge(of25(), better, 1151).failed).toEqual(["median tokens per task rose by more than 25%"]);
  });

  test("missing counts are held against the change on either side", () => {
    const better = of25(1, 1, 1, 1, 1);
    const unknown = { input_tokens: null };
    const few = side(CHANGE, better).map((row, index) => (index < 30 ? { ...row, ...unknown } : row));
    expect(compare(side(BASELINE, of25()), few, suite)).toMatchObject({ keep: true, tokenRatio: 1 });
    const many = side(CHANGE, better, 3, unknown);
    expect(compare(side(BASELINE, of25()), many, suite)).toMatchObject({ keep: false, tokenRatio: null });
    const blind = side(BASELINE, of25(), 3, unknown);
    expect(compare(blind, side(CHANGE, better), suite)).toMatchObject({ keep: false, tokenRatio: null });
  });

  test("says what the smallest passable improvement is", () => {
    expect(fewestBetterTasks()).toBe(5);
    expect(smallestPassable(25, 3)).toContain("5 of 25 tasks better by one trial each and none worse");
    expect(smallestPassable(25, 3)).toContain("6.7 points");
    expect(smallestPassable(4, 3)).toContain("nothing can pass");
    const text = explain(judge(of25(1), of25(1, 1, 1, 1, 1, 1)));
    expect(text).toContain("baseline 1 of 75 (1.3%), change 6 of 75 (8.0%)");
    expect(text).toContain("one-sided p = 0.0313");
    expect(text.endsWith("KEEP")).toBe(true);
  });
});

describe("how often chance passes", () => {
  /** Share of simulated comparisons that are kept, where `lift` is added to every task's pass rate. */
  function keptShare(lift: number, rounds: number): number {
    const next = random(7);
    const trial = (rate: number) => (next() < rate ? 1 : 0);
    let kept = 0;
    for (let round = 0; round < rounds; round++) {
      const rates = Array.from({ length: 25 }, () => 0.05 + 0.35 * next());
      const passes = (extra: number) => rates.map((rate) => trial(rate + extra) + trial(rate + extra) + trial(rate + extra));
      if (judge(passes(0), passes(lift)).keep) kept++;
    }
    return kept / rounds;
  }

  test("a change that does nothing is kept in fewer than 5% of runs", () => {
    const share = keptShare(0, 4000);
    // 4,000 rounds put the estimate within 0.7 points, twice its standard error.
    expect(share).toBeLessThan(0.057);
    expect(share).toBeGreaterThan(0.01);
  });

  test("a change that does a lot is usually kept", () => {
    expect(keptShare(0.2, 500)).toBeGreaterThan(0.8);
  });
});

describe("no verdict", () => {
  const good = () => ({ before: side(BASELINE, of25()), after: side(CHANGE, of25(1, 1, 1, 1, 1)) });
  const refuses = (before: ReturnType<typeof side>, after: ReturnType<typeof side>, reason: string) => {
    expect(() => compare(before, after, suite)).toThrow(NoVerdict);
    expect(() => compare(before, after, suite)).toThrow(reason);
  };

  test("different or missing tasks", () => {
    const { before, after } = good();
    refuses(before, after.slice(3), "exactly the tasks of the dev suite");
    refuses(before.slice(3), after.slice(3), "exactly the tasks of the dev suite");
    const other = after.map((row) => (row.task_id === "t25" ? { ...row, task_id: "t99" } : row));
    refuses(before, other, "exactly the tasks of the dev suite");
    refuses([], after, "no rows");
  });

  test("different, missing or repeated trials", () => {
    const { before, after } = good();
    refuses(before, after.slice(0, -1), "different numbers of trials");
    refuses(before, after.slice(1), "missing or repeated trial");
    refuses(before, [...after, after[0]!], "missing or repeated trial");
    refuses(side(BASELINE, of25(), 2), after, "different numbers of trials");
  });

  test("another model, dataset version, time cap or server kind", () => {
    const { before, after } = good();
    for (const change of [
      { model: "other" },
      { dataset_version: "sha256:bb" },
      { agent_timeout_cap_s: null },
      { endpoint_kind: "openai-compatible" },
    ]) {
      refuses(before, after.map((row) => ({ ...row, ...change })), `differ in ${Object.keys(change)[0]}`);
    }
  });

  test("an infrastructure failure on either side", () => {
    const { before, after } = good();
    const broken = { error: "infrastructure: the sandbox ran out of memory" };
    refuses([{ ...before[0]!, ...broken }, ...before.slice(1)], after, "1 trials have no valid result");
    refuses(before, [{ ...after[0]!, ...broken }, ...after.slice(1)], "1 trials have no valid result");
    // A timeout is an ordinary failure.
    expect(compare(before.map((row) => ({ ...row, error: "AgentTimeoutError" })), after, suite).keep).toBe(true);
  });

  test("the holdout", () => {
    const { before, after } = good();
    const holdout = (rows: typeof before) => rows.map((row) => ({ ...row, split: "holdout" as const }));
    refuses(holdout(before), holdout(after), "never used to decide");
  });
});

describe("compareInRun", () => {
  const rows = [...side(BASELINE, of25()), ...side(CHANGE, of25(1, 1, 1, 1, 1))];
  const decide = (runs: ReturnType<typeof run>[], name = "2026-12-21") =>
    compareInRun(runs, name, BASELINE.slice(0, 7), CHANGE.slice(0, 7), suite);

  test("finds both builds in one finished run", () => {
    expect(decide([run("2026-12-21", rows)]).keep).toBe(true);
    expect(() => decide([run("2026-12-21", rows, {}, false)])).toThrow("is not finished");
    expect(() => decide([])).toThrow("there is no run");
    expect(() => compareInRun([run("a", rows)], "a", "fffffff", CHANGE, suite)).toThrow('0 monad builds for "fffffff"');
    expect(() => compareInRun([run("a", rows)], "a", "a", CHANGE, suite)).toThrow('0 monad builds for "a"');
    expect(() => compareInRun([run("a", rows)], "a", CHANGE, CHANGE, suite)).toThrow("the same build");
  });

  test("the first verdict on a pair counts, not the best one", () => {
    const lost = run("2026-12-20", [...side(BASELINE, of25()), ...side(CHANGE, of25())]);
    expect(() => decide([lost, run("2026-12-21", rows)])).toThrow("run 2026-12-20 has decided on this pair already");
    expect(decide([lost, run("2026-12-21", rows)], "2026-12-20").keep).toBe(false);
  });

  test("an earlier run without a verdict does not count", () => {
    const broken = rows.map((row, index) => (index === 0 ? { ...row, error: "infrastructure: x" } : row));
    expect(decide([run("2026-12-20", broken), run("2026-12-21", rows)]).keep).toBe(true);
  });
});
