import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Trial, describe as explain, judge, pickRuns, readOwn, readTrials, refuseRemoved, remarks } from "../compare-cut.ts";
import { NoVerdict } from "../compare.ts";
import type { Plan, Row, Run } from "../lib/results.ts";
import { BASELINE, CHANGE, codeOf, row, run, side, suiteOf } from "./rows.ts";

const TASKS = 24;
/** 1,000 tokens and a minute, which every trial here has when nothing else is said. */
const USUAL = { input_tokens: 900, output_tokens: 100, wall_ms: 60_000 };
const NOTHING = { input_tokens: null, output_tokens: null, wall_ms: null };
const lost: Partial<Trial> = { events: 1, first: USUAL };
const saved: Partial<Trial> = { ...lost, passed: true };

/** 24 tasks in five rounds, without an event. The last four tasks pass always, the others never. `special` is by "task/round". */
function trials(special: Record<string, Partial<Trial>>, rounds = 5): Trial[] {
  return suiteOf(TASKS).flatMap((task_id, index) =>
    Array.from({ length: rounds }, (_, at) => ({
      ...row({ task_id, passed: index >= 20, ...USUAL }),
      ...{ round: at + 1, job: `a/${task_id}-${at + 1}`, at_limit: null },
      ...{ events: 0, first: NOTHING, done: false, stayed: false },
      ...special[`t${index + 1}/${at + 1}`],
    })),
  );
}
const five = { "t1/1": saved, "t2/2": saved, "t3/3": saved, "t4/4": saved, "t5/5": saved };
const { "t5/5": _, ...four } = five;

describe("the second rule", () => {
  const journal = readFileSync(join(import.meta.dir, "..", "JOURNAL.md"), "utf8").replace(/\s+/g, " ");
  const rule = /## A second rule, .*?(?= ## How to run one)/.exec(journal)![0];

  test("is in the journal word for word as it was fixed on 2026-12-31", () => {
    // Nothing in it is changed any more. Whoever wants another rule writes a new one.
    expect(createHash("sha256").update(rule).digest("hex")).toBe("f857320c59fee148a2eece1d9c9ed9c476c18905661b8770d94bb6877306761e");
  });

  test("the numbers here are the journal's", () => {
    expect(rule).toContain("With fewer than 2 saved trials in the 48, the run ends and the verdict is drop. With 2 or more it goes on");
    expect(rule).toContain("one with `--trials 2`, then the look, then one with `--trials 3`");
    expect(rule).toContain("gives p < 0.05, with the saved trials of each task as its difference");
    expect(rule).toContain("are at most 1.25 times the same number with every trial ended at its first event");
    expect(rule).toContain("with five it is 1/32 = 0.031, and with four 0.063. It takes five tasks, however many trials were saved");
  });

  test("saved trials on five tasks are kept, and on four they are not, however many", () => {
    expect(judge(trials(five))).toMatchObject({ decision: "keep", failed: [], p: 1 / 32 });
    expect(judge(trials(four))).toMatchObject({ decision: "drop", failed: ["p is not below 0.05"], p: 1 / 16 });
    const all = Object.fromEntries([1, 2, 3, 4].flatMap((task) => [1, 2, 3, 4, 5].map((round) => [`t${task}/${round}`, saved])));
    expect(judge(trials(all))).toMatchObject({ decision: "drop", p: 1 / 16 });
  });

  test("a trial without an event is worth nothing, passed or not, and one with an event only when it passed", () => {
    const passes = Object.fromEntries([5, 6, 7, 8].map((task) => [`t${task}/1`, { passed: true }]));
    expect(judge(trials({ ...four, ...passes }))).toMatchObject({ decision: "drop", p: 1 / 16 });
    expect(judge(trials({ ...four, "t5/5": lost, "t6/1": lost }))).toMatchObject({ decision: "drop", p: 1 / 16 });
    // Two cut answers in one trial are one saved trial.
    expect(judge(trials({ ...four, "t1/1": { ...saved, events: 2 } }))).toMatchObject({ p: 1 / 16 });
  });

  test("the look after round 2 stops with fewer than 2 saved trials, and else decides nothing", () => {
    expect(judge(trials({ "t1/1": saved, "t2/2": lost }, 2))).toMatchObject({
      decision: "drop",
      failed: ["fewer than 2 saved trials after round 2"],
      p: null,
      tokenRatio: null,
    });
    expect(judge(trials({ "t1/1": saved, "t1/2": saved }, 2))).toMatchObject({ decision: "go on", failed: [], p: null });
    // Not even costs that no round to come could make good.
    const dear = { ...saved, input_tokens: 10_000_000 };
    expect(judge(trials({ "t1/1": dear, "t2/1": dear }, 2)).decision).toBe("go on");
  });

  test("what came after a look that stops does not count", () => {
    const late = { "t1/1": saved, "t2/3": saved, "t3/3": saved, "t4/4": saved, "t5/5": saved, "t6/5": saved };
    const verdict = judge(trials(late));
    expect(verdict).toMatchObject({ decision: "drop", p: null });
    expect(verdict.trials.length).toBe(48);
    // And the trials of rounds 1 and 2 count in the end.
    expect(judge(trials({ ...late, "t7/2": saved }))).toMatchObject({ decision: "keep", p: 1 / 128 });
  });

  test("tokens for each passed trial may rise by a quarter and no more", () => {
    // 20 pass without an event at 120,000 tokens in all, which is 6,000 each. With the 5 saved ones, 187,500 is 7,500 each.
    const cost = (input_tokens: number) => judge(trials(Object.fromEntries(Object.keys(five).map((key) => [key, { ...saved, input_tokens }]))));
    expect(cost(14_400)).toMatchObject({ decision: "keep", tokenRatio: 1.25 });
    expect(cost(14_401)).toMatchObject({ decision: "drop", failed: ["tokens per passed trial rose by more than 25%"] });
    // It is the tokens up to the event that the other side has, and not those of the whole trial.
    const early = { ...saved, first: { ...USUAL, input_tokens: 0 } };
    const ratio = judge(trials({ ...four, "t5/5": early })).tokenRatio!;
    expect(ratio).toBeCloseTo(120_000 / 25 / (119_100 / 20));
    // Exactly 1.25 times is not more, also where neither side is a whole number: 5,000,050 / 15 against 2,400,024 / 9.
    const edge = trials({}).map((trial, index) => {
      const isSaved = index < 30 && index % 5 === 0;
      const used = { input_tokens: { 0: 2_600_026, 119: 2_400_024 }[index] ?? 0, output_tokens: 0 };
      return { ...trial, ...used, passed: isSaved || index > 110, events: isSaved ? 1 : 0, first: { ...USUAL, input_tokens: 0, output_tokens: 0 } };
    });
    expect(judge(edge)).toMatchObject({ decision: "keep", tokenRatio: 1.25 });
    // The trials that were not saved cost too.
    expect(judge(trials({ ...five, "t6/1": { ...lost, input_tokens: 200_000 } }))).toMatchObject({ decision: "drop", p: 1 / 32 });
  });
});

describe("a missing count is held against the change", () => {
  test("the proxy's count of a trial with an event", () => {
    const [own, other] = [{ ...five, "t1/1": { ...saved, output_tokens: null } }, { ...five, "t9/3": { ...lost, output_tokens: null } }];
    for (const verdict of [judge(trials(own)), judge(trials(other))]) {
      expect(verdict).toMatchObject({ decision: "drop", p: 1 / 32, tokenRatio: null });
      expect(verdict.failed).toEqual(["a token count is missing, so nothing shows that tokens per passed trial did not rise"]);
    }
  });

  test("the proxy's count of a trial without one is the same number for both builds, and none is the worst that it can be", () => {
    const dear = Object.fromEntries(Object.keys(five).map((key) => [key, { ...saved, input_tokens: 14_000 }]));
    const at = (count: number | null) => judge(trials({ ...dear, "t24/1": { passed: true, input_tokens: count, output_tokens: count } }));
    expect(at(null).tokenRatio).toBeCloseTo(184_500 / 25 / (119_000 / 20));
    expect(at(null).tokenRatio).toBe(at(0).tokenRatio as number);
    expect(at(null).tokenRatio).toBeGreaterThan(at(500).tokenRatio as number);
    expect(at(null).decision).toBe("keep");
    expect(explain(at(null), [])).toContain("trials with a count missing, which is held against the change: 1");
  });

  test("the tokens up to an event: the old build would have used none", () => {
    // A saved trial stays one. Its 1,000 tokens are missing from what 20 passes would have cost.
    const blind = { ...saved, first: { ...USUAL, output_tokens: null } };
    const verdict = judge(trials({ ...five, "t1/1": blind }));
    expect(verdict.tokenRatio).toBeCloseTo(120_000 / 25 / (119_000 / 20));
    expect(explain(verdict, [])).toContain("trials with a count missing, which is held against the change: 1");
  });

  test("monad's count of events: a passed trial was not saved, and another one had an event", () => {
    const unknown = { events: null, first: NOTHING };
    expect(judge(trials({ ...five, "t5/5": { ...unknown, passed: true } }))).toMatchObject({ decision: "drop", p: 1 / 16 });
    const verdict = judge(trials({ ...five, "t6/1": unknown }));
    expect(verdict.tokenRatio).toBeCloseTo(120_000 / 25 / (119_000 / 20));
  });
});

describe("what is said beside the verdict", () => {
  const long = { input_tokens: 2900, wall_ms: 180_000 };
  const some = {
    "t1/1": { ...saved, at_limit: 2, events: 2 },
    "t1/2": saved,
    "t2/1": { ...lost, ...long, done: true, at_limit: 1 },
    "t2/2": { ...lost, input_tokens: 5900, at_limit: 2, stayed: true },
    "t2/4": { ...lost, ...long, first: NOTHING },
    "t3/4": { at_limit: 1 },
    "t4/1": { done: true },
    "t5/1": { events: null, first: NOTHING },
  };

  test("all that the journal lists", () => {
    const text = explain(judge(trials(some)), ["t99"]);
    expect(text.split("\n")).toEqual([
      "22 of 120 trials passed, and 20 of them without an event, over 24 tasks",
      "1 tasks of the dev suite left out, because they ask for more memory than Docker has: t99",
      "after round 2: 2 saved trials of 48, and it takes 2 to go on",
      "saved trials: 2 on 1 tasks, one-sided p = 0.5000; it takes 5 tasks",
      // 129,000 tokens for 22 passes against 118,000 for 20.
      "all tokens for each passed trial, to the same trials ended at their first event: 0.99 times",
      "trials with a count missing, which is held against the change: 2",
      "Beside the verdict, without deciding anything:",
      "  median tokens per task, to the same trials ended at their first event: 1.00 times",
      // 120 minutes against 118, and the two trials whose event has no time are in neither.
      "  time per trial, to the same: 1.02 times, 1.0 min on average; not known for 2",
      "  trials with an event: 5 of 120, on 2 tasks; not known for 1",
      "  went on after it: 4; saved in each round: 1, 1, 0, 0, 0",
      "  not saved: 3, with 7,000 tokens after the event, 3,500 in the median trial; not known for 1",
      "  not saved, but ended as done, with a wrong result: 1",
      "  the server's log and monad's own count of events differ in 2 of 4 trials",
      "  " + "  a/t2-2: 2 answers at the limit in the log, 1 events",
      "  " + "  a/t3-4: 1 answers at the limit in the log, 0 events",
      "DROP: p is not below 0.05",
    ]);
    expect(explain(judge(trials(some)), [], ["a note"]).split("\n").slice(-2)).toEqual(["  a note", "DROP: p is not below 0.05"]);
  });

  test("the median tokens per task and the time, against the same trials ended at their first event", () => {
    // Every trial of every task had an event and went on to three times its tokens and its time.
    const all = Object.fromEntries(trials({}).map(({ task_id, round }) => [`${task_id}/${round}`, { ...lost, ...long, passed: true }]));
    const text = explain(judge(trials(all)), []);
    expect(text).toContain("median tokens per task, to the same trials ended at their first event: 3.00 times");
    expect(text).toContain("time per trial, to the same: 3.00 times, 3.0 min on average");
    expect(text).toContain("--server-log");
    expect(text).toContain("0 tasks of the dev suite left out");
  });

  test("a look that lets the run go on says only that", () => {
    expect(explain(judge(trials({ "t1/1": saved, "t2/2": saved }, 2)), [])).toBe(
      "after round 2: 2 saved trials of 48, and it takes 2 to go on\nGO ON with rounds 3 to 5",
    );
    expect(explain(judge(trials({}, 2)), []).endsWith("DROP: fewer than 2 saved trials after round 2")).toBe(true);
  });
});

describe("no verdict", () => {
  const suite = suiteOf(TASKS);
  const passes = Array(TASKS).fill(1);
  const [A, B] = ["2026-12-20", "2026-12-21"];
  const made = (name: string, rounds: number, plan: Partial<Plan> = {}, over: Partial<Row> = {}, commit = CHANGE): Run =>
    run(name, side(commit, passes, rounds, over), plan);
  const pick = (runs: Run[], names = [A, B]) => pickRuns(runs, names, suite).map(({ name }) => name);
  const refuses = (runs: Run[], reason: string, names = [A, B]) => {
    expect(() => pick(runs, names)).toThrow(NoVerdict);
    expect(() => pick(runs, names)).toThrow(reason);
  };
  const [a, b] = [made(A, 2), made(B, 3)];

  test("none of it: the first run, and both", () => {
    expect(pick([a], [A])).toEqual([A]);
    expect(pick([a, b])).toEqual([A, B]);
    // The second run changes nothing about the look.
    expect(pick([a, b], [A])).toEqual([A]);
  });

  test("a run that is not there, not finished, or of the holdout", () => {
    refuses([a], `there is no run ${B}`);
    refuses([a, run(B, b.rows, {}, false)], `run ${B} is not finished`);
    refuses([made(A, 2, { split: "holdout" }, { split: "holdout" })], "the holdout is never used", [A]);
  });

  test("other rounds than two and then three", () => {
    refuses([made(A, 3), b], `run ${A} has 3 trials of each task, where the rule has a run with --trials 2`);
    refuses([a, made(B, 2)], `run ${B} has 2 trials of each task, where the rule has a run with --trials 3`);
    refuses([made(A, 5)], "5 trials", [A]);
    refuses([made(B, 2), made(A, 3)], "rounds 3 to 5 were started before rounds 1 and 2", [B, A]);
  });

  test("a trial without a valid result, or without a row", () => {
    const broken = b.rows.map((own, index) => (index === 7 ? { ...own, error: "infrastructure: x" } : own));
    refuses([a, { ...b, rows: broken }], `1 trials of run ${B} have no valid result`);
    refuses([a, { ...b, rows: b.rows.slice(1) }], `run ${B} has a trial without a row`);
    refuses([{ ...a, rows: [...a.rows, a.rows[0]!] }, b], "do not fit its plan");
    // A timeout is an ordinary failure.
    expect(pick([a, made(B, 3, {}, { error: "AgentTimeoutError" })])).toEqual([A, B]);
  });

  test("another build, model file, dataset version, time cap, kind of server or tasks", () => {
    refuses([a, made(B, 3, {}, {}, BASELINE)], "of different builds");
    const server = { ...a.manifest.plan.server, kind: "openai-compatible" as const };
    const cases: [string, Partial<Plan>, Partial<Row>][] = [
      ["model file", { model: "other" }, { model: "other" }],
      ["model file", { context_window: 4096 }, {}],
      ["model file", { max_output_tokens: 10_000 }, {}],
      ["model file", { settings: { temperature: 1 } }, {}],
      ["dataset version", { dataset_version: "sha256:bb" }, { dataset_version: "sha256:bb" }],
      ["time cap", { agent_timeout_cap_s: null }, { agent_timeout_cap_s: null }],
      ["kind of server", { server }, { endpoint_kind: "openai-compatible" }],
    ];
    for (const [what, plan, over] of cases) refuses([a, made(B, 3, plan, over)], `the two runs differ in the ${what}`);
    // Left out for memory by the fixed rule, in one run and not in the other.
    const without = (own: Run) => run(own.name, own.rows.filter((each) => each.task_id !== "t24"), { left_out: ["t24"] });
    refuses([a, without(b)], "the two runs differ in the tasks");
    expect(pick([without(a), without(b)])).toEqual([A, B]);
  });

  test("other tasks than the dev suite, or other builds beside it", () => {
    const part = run(A, a.rows.filter((own) => own.task_id !== "t24"));
    refuses([part, b], `run ${A} does not have exactly the tasks of the dev suite`);
    refuses([run(A, [...a.rows, ...side(BASELINE, passes, 2)]), b], `run ${A} is not of one monad build and nothing else`);
    refuses([run(A, a.rows.map((own) => ({ ...own, harness: "pi" }))), b], `run ${A} is not of one monad build`);
  });

  test("the same code under another commit is the same build", () => {
    const again = made(B, 3, {}, {}, BASELINE);
    again.manifest.plan.harnesses[0]!.code = codeOf(CHANGE);
    expect(pick([a, again])).toEqual([A, B]);
  });

  test("earlier trials of the same build: the first verdict counts, and nothing is begun again", () => {
    const before = "2026-12-18";
    refuses([made(before, 2), a, b], `run ${before} has trials of this build too`);
    refuses([made(before, 2), a], `run ${before} has trials of this build too`, [A]);
    // Also when it was given up, or was an experiment under the first rule.
    refuses([run(before, a.rows.slice(0, 5), {}, false), a, b], `run ${before} has trials`);
    refuses([run(before, [...side(BASELINE, passes), ...side(CHANGE, passes)]), a, b], `run ${before} has trials`);
    refuses([a, b, { ...made("2026-12-21-2", 3), manifest: { ...b.manifest, started_at: "2026-12-21T19:00:00.000Z" } }], "run 2026-12-21-2 has trials");
    // Not a run that never made a trial, one of another build, the holdout, or one that came after this verdict.
    const empty = { ...made(before, 2), rows: [] };
    const holdout = made("2026-12-19", 3, { split: "holdout" }, { split: "holdout" });
    expect(pick([empty, made("2026-12-17", 3, {}, {}, BASELINE), holdout, a, b, made("2026-12-25", 2)])).toEqual([A, B]);
  });

  test("a run that was begun while rounds 3 to 5 went on cannot stand in for them, and takes no verdict away", () => {
    const beside = { ...made("2026-12-21-2", 3), manifest: { ...b.manifest, started_at: "2026-12-21T21:00:00.000Z" } };
    expect(pick([a, b, beside])).toEqual([A, B]);
    expect(remarks([a, b, beside], [a, b])).toEqual(["runs of this build that were begun later and do not count: 2026-12-21-2"]);
    refuses([a, b, beside], `run ${B} has trials of this build too`, [A, "2026-12-21-2"]);
  });

  test("what the rule does not ask to be equal in both runs is told, and decides nothing", () => {
    expect(remarks([a, b], [a, b])).toEqual([]);
    const server = { ...a.manifest.plan.server, build: "b2", slots: 4 };
    const other = made(B, 3, { server, serial_requests: !a.manifest.plan.serial_requests, load: { start: 1, void: 9, cpus: 10 } });
    other.manifest.tooling_commit = "f".repeat(40);
    expect(pick([a, other])).toEqual([A, B]);
    expect(remarks([a, other], [a, other])).toEqual([
      "the two runs differ in what the rule does not ask for: build, slots, serial_requests, load, tooling_commit",
    ]);
    const holdout = made("2026-12-26", 3, { split: "holdout" }, { split: "holdout" });
    expect(remarks([a, b, made("2026-12-25", 3, {}, {}, BASELINE), holdout], [a])).toEqual([`runs of this build that were begun later and do not count: ${B}`]);
  });
});

describe("what monad wrote", () => {
  const root = mkdtempSync(join(tmpdir(), "monad-cut-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const first = { input_tokens: 700, output_tokens: 90, wall_ms: 30_000 };

  const summary = (cutAnswers: unknown, atFirstCut: unknown = null, status = "timeout") => ({ status, diagnostics: { cutAnswers, atFirstCut } });

  test("the names in its summary", () => {
    expect(readOwn(summary(2, first, "end_turn"))).toEqual({ events: 2, first, done: true, stayed: false });
    expect(readOwn(summary(0))).toEqual({ events: 0, first: NOTHING, done: false, stayed: false });
    // An event whose numbers are missing, which is held against the change.
    expect(readOwn(summary(1))).toEqual({ events: 1, first: NOTHING, done: false, stayed: false });
    expect(readOwn(summary(1, { ...first, wall_ms: null, input_tokens: null }))).toMatchObject({ events: 1, first: { input_tokens: null } });
    expect(readOwn(summary("2", { ...first, input_tokens: -1 }))).toMatchObject({ events: null, first: { input_tokens: null, output_tokens: 90 } });
    // Names that are not there at all are no missing numbers: with other names every change would be dropped.
    for (const other of [{}, { diagnostics: { scaffoldEstimated: false } }, { diagnostics: { cutAnswers: 1, other: first } }, summary(1, { input: 700, output: 90 })]) {
      expect(() => readOwn(other)).toThrow(NoVerdict);
    }
  });

  const NO_RESULT = { error: "infrastructure: x" };
  /** A run's folder as lib/runner.ts leaves it: the lines of attempts.jsonl, each with the summary of its try. */
  function folder(name: string, tries: { row: Row; over?: object; own?: object }[]): void {
    mkdirSync(join(root, name), { recursive: true });
    const lines = tries.map(({ row, over, own }, index) => {
      const job = String(index + 1).padStart(5, "0");
      const agent = join(root, name, job, "task__abc", "agent");
      mkdirSync(agent, { recursive: true });
      if (own) writeFileSync(join(agent, "monad-summary.json"), JSON.stringify(own));
      return `${JSON.stringify({ ...row, job, outcome: { error: row.error }, ...over })}\n`;
    });
    writeFileSync(join(root, name, "attempts.jsonl"), lines.join(""));
  }

  test("is read from the try that the row is from, and the rounds go on in the second run", () => {
    const [one, two] = [side(CHANGE, [0], 2), side(CHANGE, [0], 3)];
    folder("one", [
      { row: one[0]!, over: { outcome: NO_RESULT }, own: summary(7, first) },
      { row: one[0]!, over: { void: "server", outcome: NO_RESULT }, own: summary(8, first) },
      { row: one[0]!, own: summary(1, first) },
      { row: one[1]!, own: summary(0) },
      { row: one[1]!, over: { void: "load", outcome: NO_RESULT }, own: summary(9, first) },
    ]);
    // The last trial's only try is one without a valid result: the machine stopped before the good one was written down.
    folder("two", [{ row: two[0]!, own: summary(0) }, { row: two[1]! }, { row: two[2]!, over: { outcome: NO_RESULT }, own: summary(0) }]);
    const log = join(root, "log.jsonl");
    writeFileSync(log, `${JSON.stringify({ run: "one", job: "00003", at_limit: 2 })}\n`);
    const found = readTrials([run("one", one), run("two", two)], root, log);
    expect(found.map(({ round, job, events, at_limit }) => [round, job, events, at_limit])).toEqual([
      [1, "one/00003", 1, 2],
      [2, "one/00004", 0, null],
      [3, "two/00001", 0, null],
      [4, "two/00002", null, null],
      [5, "two/undefined", null, null],
    ]);
    expect(found[0]).toMatchObject({ first, done: false });
    expect(() => readTrials([run("one", one)], root, join(root, "no such file"))).toThrow("there is nothing in");
  });

  test("a run without its folder, or of a build that does not count, gets no verdict and not a drop", () => {
    const rows = side(CHANGE, [0], 2);
    expect(() => readTrials([run("gone", rows)], root)).toThrow(NoVerdict);
    expect(() => readTrials([run("gone", rows)], root)).toThrow("no trial of run gone has a summary of monad in");
    folder("silent", rows.map((row) => ({ row, own: { status: "end_turn", diagnostics: { scaffoldEstimated: false } } })));
    expect(() => readTrials([run("silent", rows)], root)).toThrow("does not say how many answers were cut");
  });

  test("a run in which no turn went on after a cut answer was run without the change, and gets no verdict", () => {
    const rows = side(CHANGE, [0, 0, 0], 2);
    const ended = summary(1, first, "max_tokens");
    const read = (name: string, owns: object[]) => {
      folder(name, rows.map((row, index) => ({ row, own: owns[index] ?? summary(0) })));
      return readTrials([run(name, rows)], root).filter(({ stayed }) => stayed).length;
    };
    expect(() => read("off", Array(5).fill(ended))).toThrow(NoVerdict);
    expect(() => read("off", Array(5).fill(ended))).toThrow("all 5 turns of run off with a cut answer ended there, so the change was not on");
    // One that went on shows that it was on, also when that one was cut again or ran out of time. And four are too few to tell.
    expect(read("on", [...Array(5).fill(ended), summary(4, first, "max_tokens")])).toBe(5);
    expect(read("late", [...Array(5).fill(ended), summary(1, first, "timeout")])).toBe(5);
    expect(read("few", Array(4).fill(ended))).toBe(4);
  });

  test("a trial that was made again although it had a valid result gets no verdict", () => {
    const rows = side(CHANGE, [1], 2);
    folder("again", [{ row: { ...rows[0]!, passed: false, error: "AgentTimeoutError" }, own: summary(0) }, ...rows.map((row) => ({ row, own: summary(0) }))]);
    expect(() => readTrials([run("again", rows)], root)).toThrow(NoVerdict);
    expect(() => readTrials([run("again", rows)], root)).toThrow("a trial of run again was made again although it had a valid result: 00001, 00002");
  });

  test("the folder of a run whose files were removed tells that it was begun", () => {
    const work = join(root, "work");
    const [own, other] = [run("2026-12-20", side(CHANGE, [0], 2)), run("2026-12-19", side(BASELINE, [0], 2))];
    const leave = (name: string, tries: Parameters<typeof folder>[1]) => folder(join("work", name), tries);
    leave("2026-12-20", own.rows.map((row) => ({ row })));
    leave("2026-12-18", other.rows.map((row) => ({ row })));
    leave("2026-12-17", [{ row: own.rows[0]!, over: { outcome: NO_RESULT } }]);
    writeFileSync(join(work, "runner.lock"), "");
    const check = () => refuseRemoved([own, other], [own], work);
    expect(check).not.toThrow();
    leave("2026-12-16", [{ row: own.rows[0]! }]);
    expect(check).toThrow(NoVerdict);
    expect(check).toThrow("has trials of this build, and there is no run 2026-12-16");
    expect(() => refuseRemoved([own], [own], join(root, "no such folder"))).not.toThrow();
  });
});
