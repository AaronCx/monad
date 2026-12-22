import { describe, expect, test } from "bun:test";
import { medianPerTask, passRate, random, signFlipP, totalTokens } from "../lib/stats.ts";
import { BASELINE, row, side } from "./rows.ts";

describe("signFlipP", () => {
  test("small cases counted by hand", () => {
    // Nothing changed: the sum is 0 whatever the signs are.
    expect(signFlipP([])).toBe(1);
    expect(signFlipP([0, 0, 0])).toBe(1);
    // One task: + or -, and only + reaches the sum.
    expect(signFlipP([2])).toBe(1 / 2);
    // All tasks better: one of 2^n patterns, whatever the sizes.
    expect(signFlipP([1, 1, 1, 1, 1])).toBe(1 / 32);
    expect(signFlipP([3, 1, 2, 1, 3])).toBe(1 / 32);
    // {1,1,-1}: sum 1. Of 8 patterns, one has sum 3 and three have sum 1.
    expect(signFlipP([1, 1, -1])).toBe(4 / 8);
    // {3,1}: sums 4, 2, -2, -4. Seen: 3 - 1 = 2.
    expect(signFlipP([3, -1])).toBe(2 / 4);
    // Worse everywhere: every pattern reaches the lowest sum.
    expect(signFlipP([-1, -1])).toBe(1);
    expect(() => signFlipP([0.5])).toThrow("whole numbers");
  });

  test("is exact where counting patterns is feasible", () => {
    const differences = [3, -1, 2, 0, 1, -2, 1, 1, 3, -1, 2];
    const sizes = differences.map(Math.abs);
    const observed = differences.reduce((sum, value) => sum + value, 0);
    let reached = 0;
    for (let pattern = 0; pattern < 2 ** sizes.length; pattern++) {
      const sum = sizes.reduce((total, size, index) => total + (pattern & (1 << index) ? size : -size), 0);
      if (sum >= observed) reached++;
    }
    expect(signFlipP(differences)).toBeCloseTo(reached / 2 ** sizes.length, 12);
  });
});

describe("passRate", () => {
  test("counts every trial, also one without a valid result", () => {
    const rows = side(BASELINE, [3, 0, 1]);
    rows[8] = { ...rows[8]!, error: "infrastructure: the model server was down" };
    const result = passRate(rows);
    expect(result).toMatchObject({ passed: 4, trials: 9 });
    expect(result.rate).toBeCloseTo(4 / 9);
  });

  test("is the same every time, and has no width when all tasks agree", () => {
    const rows = side(BASELINE, [3, 0, 1, 2, 0]);
    expect(passRate(rows)).toEqual(passRate(rows));
    expect(passRate(side(BASELINE, [0, 0, 0]))).toMatchObject({ rate: 0, low: 0, high: 0 });
  });

  test("resamples tasks, not trials", () => {
    // 5 of 25 tasks always pass, 20 never do. As 75 independent trials the 95%
    // interval would be about 11% to 29%. With 25 independent units it is the
    // binomial one for n = 25, p = 0.2: 1 to 9 tasks, so 4% to 36%.
    const { rate, low, high } = passRate(side(BASELINE, [...Array(5).fill(3), ...Array(20).fill(0)]));
    expect(rate).toBeCloseTo(0.2);
    expect(low).toBeCloseTo(0.04, 5);
    expect(high).toBeCloseTo(0.36, 5);
  });
});

describe("medianPerTask", () => {
  const rows = [
    ...[10, 20, 900].map((input, index) => row({ task_id: "a", trial: index + 1, input_tokens: input, output_tokens: 0 })),
    ...[40, 50, 60].map((input, index) => row({ task_id: "b", trial: index + 1, input_tokens: input, output_tokens: 1 })),
    ...[5, 5, 5].map((input, index) => row({ task_id: "c", trial: index + 1, input_tokens: input, output_tokens: 0 })),
  ];
  const tokens = (of: typeof rows) => medianPerTask(of, totalTokens, Number.POSITIVE_INFINITY);

  test("is the median over tasks of the median over trials", () => {
    // Per task: 20, 51, 5.
    expect(tokens(rows)).toBe(20);
  });

  test("an unknown count sorts as the largest, so it cannot lower the median", () => {
    const unknown = rows.map((entry) => (entry.task_id === "c" ? { ...entry, output_tokens: null } : entry));
    expect(tokens(unknown)).toBe(51);
    const mostly = unknown.map((entry) => (entry.task_id === "a" ? { ...entry, input_tokens: null } : entry));
    expect(tokens(mostly)).toBe(Number.POSITIVE_INFINITY);
  });

  test("trials without a valid result have nothing to measure", () => {
    const broken = rows.map((entry) =>
      entry.task_id === "a" ? { ...entry, input_tokens: null, error: "infrastructure: x" } : entry,
    );
    expect(tokens(broken)).toBe((51 + 5) / 2);
  });
});

test("random is uniform enough and repeats", () => {
  const draw = (seed: number) => Array.from({ length: 10_000 }, random(seed));
  const values = draw(1);
  expect(values).toEqual(draw(1));
  expect(values).not.toEqual(draw(2));
  expect(values.reduce((sum, value) => sum + value, 0) / values.length).toBeCloseTo(0.5, 1);
  expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...values)).toBeLessThan(1);
});
