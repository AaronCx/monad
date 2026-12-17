/** Rows and runs for tests. Task names are made up. */
import type { Plan, Row, Run } from "../lib/results.ts";

export const BASELINE = "a".repeat(40);
export const CHANGE = "b".repeat(40);

export function row(over: Partial<Row> = {}): Row {
  return {
    dataset: "org/set",
    dataset_version: "sha256:aa",
    split: "dev",
    task_id: "t1",
    harness: "monad-native",
    harness_version: BASELINE,
    monad_commit: BASELINE,
    model: "test-model",
    endpoint_kind: "llama-server",
    trial: 1,
    passed: false,
    input_tokens: 900,
    output_tokens: 100,
    cost_usd: 0,
    wall_ms: 60_000,
    scaffold_tokens: 700,
    error: null,
    agent_timeout_cap_s: 900,
    queue_ms: 0,
    load_mean: 3.5,
    load_max: 6,
    load_over_limit: false,
    ...over,
  };
}

/** The hash of the code in a build. Two commits differ in it unless a test says otherwise. */
export const codeOf = (commit: string): string => `code of ${commit.slice(0, 7)}`;

/** One row per trial: `passes[i]` trials of task i pass. */
export function side(commit: string, passes: number[], trials = 3, over: Partial<Row> = {}): Row[] {
  return passes.flatMap((count, task) =>
    Array.from({ length: trials }, (_, index) =>
      row({
        task_id: `t${task + 1}`,
        harness_version: commit,
        monad_commit: commit,
        trial: index + 1,
        passed: index < count,
        ...over,
      }),
    ),
  );
}

export const suiteOf = (tasks: number): string[] => Array.from({ length: tasks }, (_, index) => `t${index + 1}`);

/** A run named after a day starts on its evening and ends the next morning. */
export function run(name: string, rows: Row[], plan: Partial<Plan> = {}, finished = true): Run {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(name)?.[0] ?? "2026-12-20";
  const started = Date.parse(`${day}T20:00:00.000Z`);
  const harnesses = [...new Set(rows.map((entry) => JSON.stringify([entry.harness, entry.harness_version])))].map(
    (text) => {
      const [id, version] = JSON.parse(text) as [string, string];
      return id === "monad-native" ? { id, version, code: codeOf(version) } : { id, version };
    },
  );
  return {
    name,
    rows,
    manifest: {
      plan: {
        split: "dev",
        tasks: new Set(rows.map((entry) => entry.task_id)).size,
        left_out: [],
        trials: Math.max(0, ...rows.map((entry) => entry.trial)),
        agent_timeout_cap_s: 900,
        max_attempts: 3,
        dataset: "org/set",
        dataset_version: "sha256:aa",
        dataset_release: "1.0, revision 1",
        model: "test-model",
        context_window: 32768,
        max_output_tokens: 8192,
        settings: { temperature: 0.6 },
        serial_requests: true,
        load: { start: 1.5, void: 2, cpus: 10 },
        server: { kind: "llama-server", build: "b1-abc", context_window: 32768, slots: 1, where: "this machine" },
        harnesses,
        excluded: {},
        ...plan,
      },
      machine: { processor: "Some CPU", memory_gb: 16, system: "darwin 27 arm64", docker: "Docker 1, 10 CPUs, 7.7 GiB" },
      tooling_commit: "c".repeat(40),
      started_at: new Date(started).toISOString(),
      finished_at: finished ? new Date(started + 12 * 3600_000).toISOString() : null,
      repeats: {},
      voids: {},
      dropped: {},
      server_errors: {},
      repairs: [],
    },
  };
}
