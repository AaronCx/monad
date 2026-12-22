import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readRuns } from "../lib/results.ts";
import { REPORT_PATH, renderReport } from "../report.ts";
import { harnessName } from "../lib/results.ts";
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
      "| monad-native | aaaaaaaaaa | 15 of 75 | 20.0% | 4.0% to 36.0% | 0 | 12,000 | 90 s | $0.00 | 0 | 0 | 0 | 0 |",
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
    const third = run("2026-12-22", side(BASELINE, twentyFive(3), 3, { model: "another" }), { model: "another" });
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

  test("rows that are not of the run are an error, however many there are", () => {
    const rows = side(BASELINE, twentyFive(3));
    const mixed = rows.map((row, index) => (index % 2 ? { ...row, agent_timeout_cap_s: 3600 } : row));
    expect(() => renderReport([{ ...run("2026-12-20", rows), rows: mixed }])).toThrow(
      "the rows of run 2026-12-20 do not fit its plan: row 2 has another agent_timeout_cap_s",
    );
    const twice = [...rows.slice(1), rows[1]!];
    expect(() => renderReport([{ ...run("2026-12-20", rows), rows: twice }])).toThrow("repeats a trial");
  });

  test("shows what was tried again, what was repaired, and how trials ended that did not end normally", () => {
    const first = side(BASELINE, twentyFive(3)).map((row, index) =>
      index < 3 ? row : { ...row, error: "NonZeroAgentExitCodeError", input_tokens: 0, output_tokens: 0 },
    );
    const second = side(CHANGE, twentyFive(3)).map((row, index) => (index < 70 ? row : { ...row, error: "AgentTimeoutError" }));
    const both = run("2026-12-20", [...first, ...second]);
    both.manifest.repeats[harnessName({ id: "monad-native", version: CHANGE })] = 7;
    both.manifest.repairs.push({ at: "2026-12-24T10:00:00.000Z", trials: 4 });
    const text = renderReport([both]);
    expect(text).toContain("| Cost | Repeated tries |");
    expect(text).toMatch(/\| aaaaaaaaaa \|.*\| \$0\.00 \| 0 \| 0 \| 0 \| 0 \|\n/);
    expect(text).toMatch(/\| bbbbbbbbbb \|.*\| \$0\.00 \| 7 \| 0 \| 0 \| 0 \|\n/);
    expect(text).toContain("- Repaired on 2026-12-24: 4 trials without a valid result were run again, later than the rest.");
    // A harness that never worked has valid results, so the table alone looks like a bad harness.
    expect(text).toContain("- monad-native aaaaaaaaaa: NonZeroAgentExitCodeError, before any request to the model (72)");
    expect(text).toContain("- monad-native bbbbbbbbbb: AgentTimeoutError (5)");
  });

  test("names the tasks left out for memory, and a run without them is still a result", () => {
    const rows = side(BASELINE, twentyFive(3)).filter((row) => row.task_id !== "t25");
    const text = renderReport([run("2026-12-20", rows, { left_out: ["t25"] })]);
    expect(text).not.toContain("## No results yet");
    expect(text).toContain("- Left out for every harness, because they ask for more memory than Docker has here: 1 task (t25).");
    expect(renderReport([run("2026-12-20", side(BASELINE, twentyFive(3)))])).toContain("more memory than Docker has here: none.");
    const holdout = side(BASELINE, Array(57).fill(1), 5, { split: "holdout" });
    const labels = ["holdout-aaa", "holdout-bbb"];
    const hidden = renderReport([run("2026-12-27", holdout, { split: "holdout", left_out: labels })]);
    expect(hidden).toContain("more memory than Docker has here: 2 tasks.");
    expect(hidden).not.toContain("holdout-aaa");
  });

  test("says how the machine's load was watched, and what was void, per harness and in all", () => {
    const monad = side(BASELINE, twentyFive(3)).map((row, index) => (index < 2 ? { ...row, load_over_limit: true } : row));
    const other = side("", twentyFive(1), 3, pi).map((row, index) => (index < 1 ? { ...row, load_over_limit: true } : row));
    const watched = run("2026-12-20", [...monad, ...other]);
    watched.manifest.voids = {
      [harnessName({ id: "monad-native", version: BASELINE })]: { server: 3, load: 5 },
      [harnessName({ id: "pi", version: "1.10.0" })]: { server: 1, load: 2 },
    };
    const text = renderReport([watched]);
    expect(text).toContain("| Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |");
    expect(text).toMatch(/\| monad-native \| aaaaaaaaaa \|.*\| 0 \| 3 \| 5 \| 2 \|\n/);
    expect(text).toMatch(/\| pi \| 1\.10\.0 \|.*\| 0 \| 1 \| 2 \| 1 \|\n/);
    expect(text).toContain(
      "- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 3.",
    );
    expect(text).toContain(
      "- Void tries, not counted and made again: 4 because the model server was taken away during the try, 7 because this machine was too busy.",
    );
    const windows = renderReport([run("2026-12-20", side(BASELINE, twentyFive(3)), { load: null })]);
    expect(windows).toContain("- Machine load: not watched, because Windows has no load average.");
  });

  test("names the fields of requests that the proxy dropped, per harness", () => {
    const both = run("2026-12-20", [...side(BASELINE, twentyFive(3)), ...side("", twentyFive(1), 3, pi)]);
    expect(renderReport([both])).not.toContain("proxy dropped");
    both.manifest.dropped = { [harnessName({ id: "pi", version: "1.10.0" })]: { top_k: 4, logit_bias: 12 } };
    const text = renderReport([both]);
    expect(text).toContain("Fields of requests that the proxy dropped, because they are not on its list:\n\n- pi 1.10.0: logit_bias (12), top_k (4)\n");
    expect(text).not.toContain("- monad-native aaaaaaaaaa:");
  });

  test("names the harnesses whose requests the model server answered with an error", () => {
    const both = run("2026-12-20", [...side(BASELINE, twentyFive(3)), ...side("", twentyFive(1), 3, pi)]);
    expect(renderReport([both])).not.toContain("answered with an error");
    both.manifest.server_errors = { [harnessName({ id: "pi", version: "1.10.0" })]: { tries: 4, failed: 30, refused: 2 } };
    const text = renderReport([both]);
    expect(text).toContain("- pi 1.10.0: 32 requests in 4 tries (30 the server failed on, 2 it refused)\n");
    expect(text).not.toContain("- monad-native aaaaaaaaaa:");
  });

  test("shows what a person wrote about a finished run, right under its table", () => {
    const rows = side(BASELINE, twentyFive(3));
    const text = renderReport([{ ...run("2026-12-20", rows), note: "One number is not fair." }, run("2026-12-21", rows)]);
    expect(text.match(/Written by hand/g)).toHaveLength(1);
    expect(text).toMatch(/\|\n\nWritten by hand about this run:\n\nOne number is not fair\.\n/);
    expect(text.indexOf("run 2026-12-20")).toBeLessThan(text.indexOf("Written by hand"));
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
