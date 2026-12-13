import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readRuns } from "../lib/results.ts";
import { REPORT_PATH, renderReport } from "../report.ts";
import { BASELINE, CHANGE, run, side } from "./rows.ts";

const twentyFive = (...passes: number[]) => [...passes, ...Array(25 - passes.length).fill(0)];
const pi = { harness: "pi", harness_version: "1.10.0", monad_commit: null };

describe("the report", () => {
  test("the committed page is what the committed rows give", () => {
    expect(readFileSync(REPORT_PATH, "utf8").replaceAll("\r\n", "\n")).toBe(renderReport(readRuns()));
  });

  test("without runs it says so and has no table", () => {
    const text = renderReport([]);
    expect(text).toContain("## No results yet");
    expect(text).not.toContain("|---");
  });

  test("has a row per harness with rate, interval, failures, tokens, time and cost", () => {
    const monad = side(BASELINE, twentyFive(3, 3, 3, 3, 3), 3, { input_tokens: 11_900, wall_ms: 90_000 });
    const other = side("", twentyFive(1), 3, pi);
    other[74] = { ...other[74]!, input_tokens: null, output_tokens: null, wall_ms: null, error: "infrastructure: the model server was down" };
    const text = renderReport([run("2026-12-20", [...monad, ...other], { excluded: { codex: "no /v1/responses" } })]);
    expect(text).toContain("## Model: test-model");
    expect(text).toContain("### Dev suite, run 2026-12-20");
    // 15 of 75, with 5 of 25 tasks solved every time: 4% to 36%, as in stats.test.ts.
    expect(text).toContain(
      "| monad-native | aaaaaaaaaa | 15 of 75 | 20.0% | 4.0% to 36.0% | 0 | 12,000 | 90 s | $0.00 |",
    );
    expect(text).toMatch(/\| pi \| 1\.10\.0 \| 1 of 75 \| 1\.3% \| 0\.0% to \d\.\d% \| 1 \| 1,000 \| 60 s \| \$0\.00 \|/);
    expect(text).toContain("- pi: the model server was down (1)");
    expect(text).toContain("900 s for every harness");
    expect(text).toContain("not comparable to the public leaderboard");
    expect(text).toContain("25 tasks, 3 trials each");
    expect(text).toContain("release 1.0, revision 1, `sha256:aa`");
    expect(text).toContain("llama-server, b1-abc, 1 slot, on this machine");
    expect(text).toContain("- codex: no /v1/responses");
    expect(text).toContain("- terminus-2: not part of this run");
  });

  test("keeps runs apart, newest first, and models in sections of their own", () => {
    const first = run("2026-12-20", side(BASELINE, twentyFive(1)));
    const second = run("2026-12-21", side(CHANGE, twentyFive(2)));
    const third = run("2026-12-22", side(BASELINE, twentyFive(3)), { model: "another" });
    const text = renderReport([first, second, third]);
    const at = (what: string) => text.indexOf(what);
    expect(at("## Model: another")).toBeLessThan(at("## Model: test-model"));
    expect(at("run 2026-12-21")).toBeLessThan(at("run 2026-12-20"));
    expect(text).not.toContain("6 of 150");
  });

  test("an unfinished run is named but has no numbers", () => {
    const text = renderReport([run("2026-12-20", side(BASELINE, twentyFive(3)), {}, false)]);
    expect(text).toContain("### Dev suite, run 2026-12-20");
    expect(text).toContain("Not finished");
    expect(text).not.toContain("|---");
  });

  test("a finished run with a row missing is an error, not a smaller run", () => {
    const rows = side(BASELINE, twentyFive(3));
    const broken = { ...run("2026-12-20", rows), rows: rows.slice(1) };
    expect(() => renderReport([broken])).toThrow("has 74 of 75 rows");
  });

  test("a try-out is not a result", () => {
    const text = renderReport([run("2026-12-20", side(BASELINE, [3, 3]))]);
    expect(text).toContain("## No results yet");
    expect(text).toContain("which are not results: 1");
    expect(text).not.toContain("6 of 6");
  });

  test("the holdout is shown as one number per harness", () => {
    const rows = side(BASELINE, Array(64).fill(1), 5, { split: "holdout" }).map((row) => ({
      ...row,
      task_id: `holdout-${row.task_id}`,
    }));
    const text = renderReport([run("2026-12-27", rows, { split: "holdout" })]);
    expect(text).toContain("### Holdout, run 2026-12-27");
    expect(text).toContain("| 64 of 320 | 20.0% |");
    expect(text).not.toContain("holdout-");
  });

  test("an unknown token median is called unknown", () => {
    const text = renderReport([run("2026-12-20", side(BASELINE, twentyFive(1), 3, { output_tokens: null }))]);
    expect(text).toContain("| 0 | unknown | 60 s |");
  });
});
