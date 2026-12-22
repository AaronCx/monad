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
import {
  INFRASTRUCTURE,
  type Plan,
  type Row,
  type Run,
  harnessName,
  isInfrastructure,
  readRuns,
  rowsMisfit,
} from "./lib/results.ts";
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
- **Repeated tries** were spoiled by the machine, the network or the model server, and made again. That is
  decided without looking at whether the tests passed, so a spoiled try that had passed is made again too.
  An outage in the middle of a trial that the harness got past stays in its result.
- **Void tries** did not count at all and were made again, because the model server was taken away during
  the try or this machine was too busy. They are shown per harness, next to the trials that counted over the
  load limit, so that a harness that is hit more often than the others can be seen.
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
function harnessTable({ manifest: { plan, repeats, voids }, rows }: Run): string[] {
  return table(
    [
      ...["Harness", "Version", "Passed", "Rate", "95% interval", "No valid result"],
      ...["Median tokens per task", "Median time per task", "Cost", "Repeated tries"],
      ...["Void tries, server", "Void tries, load", "Counted over the load limit"],
    ],
    plan.harnesses.map(({ id, version }) => {
      const own = rows.filter((row) => row.harness === id && row.harness_version === version);
      const { passed, trials, rate, low, high } = passRate(own);
      const tokens = medianPerTask(own, totalTokens, Number.POSITIVE_INFINITY);
      const wall = medianPerTask(own, (row) => row.wall_ms, Number.POSITIVE_INFINITY);
      const costs = own.map((row) => row.cost_usd);
      const cost = costs.includes(null) ? "unknown" : `$${costs.reduce<number>((sum, usd) => sum + usd!, 0).toFixed(2)}`;
      const name = harnessName({ id, version });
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
        String(repeats[name] ?? 0),
        String(voids[name]?.server ?? 0),
        String(voids[name]?.load ?? 0),
        String(own.filter((row) => row.load_over_limit).length),
      ];
    }),
  );
}

/** Counts rows by what `read` makes of them, under a heading. Nothing when there are no rows. */
function countLines(heading: string, rows: Row[], read: (row: Row) => string): string[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const line = read(row);
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  if (counts.size === 0) return [];
  return ["", heading, "", ...[...counts].sort().map(([line, count]) => `- ${line} (${count})`)];
}

/**
 * How trials ended that did not end normally. A harness that cannot work at all in
 * this setup gets valid results, all of them failures, and this is where it shows.
 */
function endingLines(rows: Row[]): string[] {
  const silent = (row: Row): string => (row.input_tokens === 0 ? ", before any request to the model" : "");
  const versions = new Map(rows.map((row) => [row.harness, new Set<string>()]));
  for (const row of rows) versions.get(row.harness)!.add(row.harness_version);
  const who = ({ harness, harness_version }: Row): string =>
    versions.get(harness)!.size > 1 ? `${harness} ${harness_version.slice(0, 10)}` : harness;
  return [
    ...countLines("Trials without a valid result, after the last attempt:", rows.filter(isInfrastructure), (row) =>
      `${who(row)}: ${row.error!.slice(INFRASTRUCTURE.length)}`,
    ),
    ...countLines(
      "Trials that ended with an error, which is a result:",
      rows.filter((row) => row.error !== null && !isInfrastructure(row)),
      (row) => `${who(row)}: ${row.error}${silent(row)}`,
    ),
  ];
}

/**
 * Fields of requests that the proxy did not pass on, by harness. A harness that
 * needed one of them did not work here as it would elsewhere.
 */
function droppedLines({ manifest: { plan, dropped } }: Run): string[] {
  const lines = plan.harnesses.flatMap(({ id, version }) => {
    const fields = Object.entries(dropped[harnessName({ id, version })] ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
    if (fields.length === 0) return [];
    return [`- ${id} ${version.slice(0, 10)}: ${fields.map(([field, count]) => `${field} (${count})`).join(", ")}`];
  });
  if (lines.length === 0) return [];
  return ["", "Fields of requests that the proxy dropped, because they are not on its list:", "", ...lines];
}

/**
 * Harnesses whose requests the model server answered with an error. Such a trial
 * is a result like any other, so a fault in how the server is set up looks like a
 * weak harness everywhere but here.
 */
function serverErrorLines({ manifest: { plan, server_errors } }: Run): string[] {
  const lines = plan.harnesses.flatMap(({ id, version }) => {
    const counts = server_errors[harnessName({ id, version })];
    if (!counts) return [];
    const { tries, failed, refused } = counts;
    return [
      `- ${id} ${version.slice(0, 10)}: ${failed + refused} requests in ${tries} tries (${failed} the server failed on, ${refused} it refused)`,
    ];
  });
  if (lines.length === 0) return [];
  return [
    "",
    "Requests that the model server answered with an error. The trials count. A harness with many may have met a fault of the server's setup, and not its own limits; a conversation longer than the window is refused too:",
    "",
    ...lines,
  ];
}

function runSection(run: Run): string[] {
  const { name, manifest, rows } = run;
  const { plan, machine } = manifest;
  const suite = plan.split === "dev" ? "Dev suite" : "Holdout";
  const title = `### ${suite}, run ${name}`;
  const planned = plan.tasks * plan.trials * plan.harnesses.length;
  const misfit = rowsMisfit(plan, rows);
  if (misfit) throw new Error(`the rows of run ${name} do not fit its plan: ${misfit}`);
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
  const settings = Object.entries(plan.settings).map(([setting, value]) => `${setting} ${JSON.stringify(value)}`);
  const serial = plan.serial_requests && plan.server.slots === 1;
  const voids = (kind: "server" | "load"): number =>
    Object.values(manifest.voids).reduce((sum, counts) => sum + counts[kind], 0);
  return [
    title,
    "",
    ...harnessTable(run),
    ...(run.note ? ["", "Written by hand about this run:", "", run.note] : []),
    ...endingLines(rows),
    ...droppedLines(run),
    ...serverErrorLines(run),
    "",
    `- Tasks and trials: ${plan.tasks} tasks, ${plan.trials} trials each.`,
    `- Left out for every harness, because they ask for more memory than Docker has here: ${leftOut(plan)}.`,
    `- Agent time cap: ${cap}`,
    `- Dataset: ${plan.dataset}, release ${plan.dataset_release}, \`${plan.dataset_version}\`.`,
    `- Model settings for every harness: window ${thousands(plan.context_window)} tokens, output at most ${thousands(plan.max_output_tokens)} per request, ${settings.join(", ")}.`,
    `- Requests of one trial: ${serial ? "passed on one after the other, because the server has one slot" : "passed on as they came"}.`,
    `- Machine load: ${loadRule(plan, rows)}`,
    `- Void tries, not counted and made again: ${voids("server")} because the model server was taken away during the try, ${voids("load")} because this machine was too busy.`,
    `- Model server: ${server.filter((part) => part !== null).join(", ")}.`,
    `- Machine: ${machine.processor}, ${machine.memory_gb} GB, ${machine.system}. ${machine.docker}. One trial at a time.`,
    `- Dates: ${manifest.started_at.slice(0, 10)} to ${manifest.finished_at.slice(0, 10)}.`,
    ...manifest.repairs.map(
      ({ at, trials }) => `- Repaired on ${at.slice(0, 10)}: ${trials} trials without a valid result were run again, later than the rest.`,
    ),
    ...(left.length > 0 ? ["", "Not in this table:", "", ...left] : []),
  ];
}

/** The load rule as the plan had it, and how many trials counted although it was broken. */
function loadRule({ load }: Plan, rows: Row[]): string {
  if (!load) return "not watched, because Windows has no load average.";
  const over = rows.filter((row) => row.load_over_limit).length;
  return `a trial starts when the 1-minute load average is under ${load.start} times the ${load.cpus} CPUs, and is void when its mean is over ${load.void} times, three times at most. Trials that counted with a mean over that: ${over}.`;
}

/** How many tasks, and for dev which. */
function leftOut({ split, left_out }: Plan): string {
  if (left_out.length === 0) return "none";
  return `${left_out.length} task${left_out.length === 1 ? "" : "s"}${split === "dev" ? ` (${left_out.join(", ")})` : ""}`;
}

/** Everything a partial dev run is good for is in its .jobs directory; it is never a result. */
const isTryout = (run: Run, devTasks: number): boolean =>
  run.manifest.plan.split === "dev" && run.manifest.plan.tasks + run.manifest.plan.left_out.length < devTasks;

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
