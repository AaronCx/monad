/**
 * Writes bench/REPORT.md from bench/results/. Nothing in the report is typed by
 * hand, and a test fails when the committed page is not what this makes of the
 * committed rows.
 *
 *     bun bench/report.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readHarnessDefinitions } from "./lib/harnesses.ts";
import { INFRASTRUCTURE, type Plan, type Row, type Run, isInfrastructure, readRuns } from "./lib/results.ts";
import { medianPerTask, passRate, totalTokens } from "./lib/stats.ts";
import { BENCH_DIR, readDataset } from "./lib/suites.ts";

export const REPORT_PATH = join(BENCH_DIR, "REPORT.md");

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;
const thousands = (value: number): string => Math.round(value).toLocaleString("en-US");
const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const table = (header: string[], lines: string[][]): string[] => [
  `| ${header.join(" | ")} |`,
  `|${header.map(() => "---").join("|")}|`,
  ...lines.map((line) => `| ${line.map(cell).join(" | ")} |`),
];

const INTRO = `# Scoreboard

Written by \`bench/report.ts\` from the rows in \`bench/results/\`. Do not edit it.

How to read it:

- **Passed** is the share of all planned trials whose tests passed. A trial that never got a valid result,
  because the machine or the model server failed it every time, counts as not passed and is also shown in
  its own column.
- **The 95% interval** comes from drawing whole tasks again with repetition (10,000 times, fixed seed),
  because trials of one task are not independent. It says how much the result depends on which tasks are in
  the suite. An interval from 0% to 0% means that no task was ever solved. It does not mean that the true
  rate is known to be zero.
- **Tokens** are what the model server reported, counted by one proxy for every harness: input, cached
  input included, plus output. An unknown count is treated as larger than any known one, so missing data
  never makes a harness look cheaper.
- **Tokens and time per task** are medians over tasks of the median over a task's trials. Trials without a
  valid result have none and are left out. Time is the agent's own, without setup and tests.
- Harnesses are compared only inside one run. In a run they take turns on every task, so a slow hour hits
  all of them.
`;

const NO_RESULTS = `
## No results yet

No run has been made. This page has no numbers because there are none, and none will be filled in by hand.

A first result needs a model server, Docker and many hours; \`bench/README.md\` says how to start it.
`;

/** One line per harness and version, in the order of the plan. */
function harnessTable(plan: Plan, rows: Row[]): string[] {
  return table(
    ["Harness", "Version", "Passed", "Rate", "95% interval", "No valid result", "Median tokens per task", "Median time per task", "Cost"],
    plan.harnesses.map(({ id, version }) => {
      const own = rows.filter((row) => row.harness === id && row.harness_version === version);
      const { passed, trials, rate, low, high } = passRate(own);
      const tokens = medianPerTask(own, totalTokens, Number.POSITIVE_INFINITY);
      const wall = medianPerTask(own, (row) => row.wall_ms, Number.POSITIVE_INFINITY);
      const costs = own.map((row) => row.cost_usd);
      const cost = costs.includes(null) ? "unknown" : `$${costs.reduce<number>((sum, usd) => sum + usd!, 0).toFixed(2)}`;
      return [
        id,
        version.slice(0, 10),
        `${passed} of ${trials}`,
        percent(rate),
        `${percent(low)} to ${percent(high)}`,
        String(own.filter(isInfrastructure).length),
        Number.isFinite(tokens) ? thousands(tokens) : "unknown",
        Number.isFinite(wall) ? `${thousands(wall / 1000)} s` : "unknown",
        cost,
      ];
    }),
  );
}

function infrastructureLines(rows: Row[]): string[] {
  const reasons = new Map<string, number>();
  for (const row of rows.filter(isInfrastructure)) {
    const reason = `${row.harness}: ${row.error!.slice(INFRASTRUCTURE.length)}`;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  if (reasons.size === 0) return [];
  const lines = [...reasons].sort().map(([reason, count]) => `- ${reason} (${count})`);
  return ["", "Trials without a valid result, after the last attempt:", "", ...lines];
}

function runSection({ name, manifest, rows }: Run): string[] {
  const { plan, machine } = manifest;
  const suite = plan.split === "dev" ? "Dev suite" : "Holdout";
  const title = `### ${suite}, run ${name}`;
  const planned = plan.tasks * plan.trials * plan.harnesses.length;
  // Numbers from part of a run would depend on which tasks came first.
  if (manifest.finished_at === null) return [title, "", "Not finished. Its numbers appear when every trial has its row."];
  if (rows.length !== planned) throw new Error(`run ${name} says it is finished but has ${rows.length} of ${planned} rows`);

  const known = Object.keys(readHarnessDefinitions());
  const absent = known.filter((id) => !plan.harnesses.some((harness) => harness.id === id));
  const left = absent.map((id) => `- ${id}: ${plan.excluded[id] ?? "not part of this run"}`);
  const cap =
    plan.agent_timeout_cap_s === null
      ? "None. Every task has its own agent timeout."
      : `${thousands(plan.agent_timeout_cap_s)} s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.`;
  const server = [
    plan.server.kind,
    plan.server.build,
    plan.server.slots === null ? null : `${plan.server.slots} slot${plan.server.slots === 1 ? "" : "s"}`,
    `on ${plan.server.where}`,
  ];
  const sampling = Object.entries(plan.sampling).map(([setting, value]) => `${setting} ${value}`);
  return [
    title,
    "",
    ...harnessTable(plan, rows),
    ...infrastructureLines(rows),
    "",
    `- Tasks and trials: ${plan.tasks} tasks, ${plan.trials} trials each.`,
    `- Agent time cap: ${cap}`,
    `- Dataset: ${plan.dataset}, release ${plan.dataset_release}, \`${plan.dataset_version}\`.`,
    `- Model settings for every harness: window ${thousands(plan.context_window)} tokens, output at most ${thousands(plan.max_output_tokens)} per request, ${sampling.join(", ")}.`,
    `- Model server: ${server.filter((part) => part !== null).join(", ")}.`,
    `- Machine: ${machine.processor}, ${machine.memory_gb} GB, ${machine.system}. ${machine.docker}. One trial at a time.`,
    `- Dates: ${manifest.started_at.slice(0, 10)} to ${manifest.finished_at.slice(0, 10)}.`,
    ...(left.length > 0 ? ["", "Not in this table:", "", ...left] : []),
  ];
}

/** Everything a partial dev run is good for is in its .jobs directory; it is never a result. */
const isTryout = (run: Run, devTasks: number): boolean =>
  run.manifest.plan.split === "dev" && run.manifest.plan.tasks < devTasks;

export function renderReport(runs: Run[], devTasks = readDataset().dev_count): string {
  const real = runs.filter((run) => !isTryout(run, devTasks));
  const tryouts = runs.length - real.length;
  const parts = [INTRO];
  if (real.length === 0) parts.push(NO_RESULTS);
  for (const model of [...new Set(real.map((run) => run.manifest.plan.model))].sort()) {
    // Newest first.
    const sections = real.filter((run) => run.manifest.plan.model === model).reverse();
    parts.push(`\n## Model: ${model}\n`);
    for (const run of sections) parts.push(`\n${runSection(run).join("\n")}\n`);
  }
  if (tryouts > 0) parts.push(`\nTry-outs on part of the dev suite, which are not results: ${tryouts}.\n`);
  return parts.join("");
}

export function writeReport(): void {
  writeFileSync(REPORT_PATH, renderReport(readRuns()));
}

if (import.meta.main) {
  writeReport();
  console.log("report: wrote bench/REPORT.md");
}
