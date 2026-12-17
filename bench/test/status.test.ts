import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifestPath, rowsPath } from "../lib/results.ts";
import { describeRun } from "../status.ts";
import { BASELINE, run, side } from "./rows.ts";

const root = mkdtempSync(join(tmpdir(), "monad-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every file under a directory, with its content. */
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, readFileSync(path, "utf8")];
      }),
  );

describe("status", () => {
  test("says what is done, left, waited for and void, and touches nothing", () => {
    const results = join(root, "results");
    const jobs = join(root, "jobs");
    const name = "2026-12-20";
    mkdirSync(join(jobs, name), { recursive: true });
    mkdirSync(results);
    // Four planned trials, one of them done.
    const rows = side(BASELINE, [1, 0, 0, 0], 1);
    const { manifest } = run(name, rows, {}, false);
    manifest.voids = { [`monad-native ${BASELINE}`]: { server: 1, load: 1 }, "pi 1.10.0": { server: 0, load: 1 } };
    manifest.repeats = { [`monad-native ${BASELINE}`]: 3 };
    manifest.server_errors = { "pi 1.10.0": { tries: 2, failed: 5, refused: 1 } };
    writeFileSync(manifestPath(results, name), JSON.stringify(manifest));
    // And the runner is in the middle of writing the second.
    writeFileSync(rowsPath(results, name), `${JSON.stringify(rows[0])}\n${JSON.stringify(rows[1]).slice(0, 30)}`);
    const since = new Date().toISOString();
    const waiting = { for: "the model server was taken down for someone else: a game", since };
    writeFileSync(join(jobs, name, "status.json"), JSON.stringify({ pid: process.pid, waiting, trial_since: null }));
    const attempt = (start: number, minutes: number) => ({
      started_at: new Date(start).toISOString(),
      ended_at: new Date(start + minutes * 60_000).toISOString(),
    });
    writeFileSync(
      join(jobs, name, "attempts.jsonl"),
      `${JSON.stringify(attempt(0, 10))}\n${JSON.stringify({ ...attempt(600_000, 20), void: "server" })}\n`,
    );
    const before = snapshot(root);

    const text = describeRun(results, jobs).join("\n");
    expect(text).toContain(`run ${name}, dev: 4 trials (4 tasks, 1 trials, 1 harnesses), running (process ${process.pid})`);
    expect(text).toContain("done 1, left 3; tries made again after a fault: 3; void tries: 1 for the model server, 2 for a busy machine");
    expect(text).toContain("the model server answered requests of pi 1.10.0 with an error: 6 in 2 tries");
    expect(text).toMatch(/now: waiting since \d{4}-\d\d-\d\d \d\d:\d\d: the model server was taken down for someone else: a game/);
    // 30 minutes for one trial so far, three to go.
    expect(text).toContain("to go: about 1.5 hours, at 30.0 min per trial so far, tries and voids included");
    expect(snapshot(root)).toEqual(before);

    // A runner that is gone is not running, whatever its status file says.
    writeFileSync(join(jobs, name, "status.json"), JSON.stringify({ pid: 2 ** 22 + 7, waiting, trial_since: null }));
    expect(describeRun(results, jobs, name)[0]).toEndWith("not running; the same command goes on with it");
    expect(describeRun(results, jobs, "2026-12-01")).toEqual(["there is no run 2026-12-01"]);
    expect(describeRun(join(root, "none"), jobs)).toEqual(["there is no run yet"]);
  });

  test("names no holdout task", () => {
    const results = join(root, "holdout");
    mkdirSync(results);
    const rows = side(BASELINE, [1, 1], 1, { split: "holdout" }).map((row, index) => ({ ...row, task_id: `holdout-label${index}` }));
    const name = "2026-12-27";
    writeFileSync(manifestPath(results, name), JSON.stringify(run(name, rows, { split: "holdout" }).manifest));
    writeFileSync(rowsPath(results, name), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const text = describeRun(results, join(root, "no-jobs")).join("\n");
    expect(text).toContain("holdout: 2 trials");
    expect(text).toContain("done 2, left 0");
    expect(text).not.toContain("label");
  });
});
