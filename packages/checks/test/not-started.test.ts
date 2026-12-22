import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/exec";
import { runChecks } from "../src/index";
import type { CheckType, PipelineConfig } from "../src/index";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * A command that never started is a failing check that says so and why, not
 * "exit 1 with no parseable output" (R1 Unit 3).
 */

const MISSING = "monad-no-such-program";
const path = process.env.PATH;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-not-started-"));
});

afterEach(async () => {
  process.env.PATH = path;
  await removeDir(dir);
});

test("runCommand says why a command never started, and only then", async () => {
  const missing = await runCommand([MISSING], { cwd: dir });
  expect([missing.exitCode, missing.timedOut]).toEqual([1, false]);
  expect(missing.notStarted).toContain(MISSING);

  const nowhere = await runCommand([process.execPath, "-e", "0"], { cwd: join(dir, "absent") });
  expect(nowhere.notStarted).toBeString();

  const ran = await runCommand([process.execPath, "-e", "process.exit(3)"], { cwd: dir });
  expect([ran.exitCode, ran.notStarted]).toEqual([3, undefined]);
});

test.each([
  ["lint", "Lint command could not start", "fail"],
  ["typecheck", "Type check command could not start", "fail"],
  ["build", "Build command could not start", "fail"],
  // Failing tests warn unless the config says otherwise, and so do these.
  ["test", "Test command could not start", "warn"],
] as const)("%s names a command that could not start, and why", async (check: CheckType, summary, status) => {
  writeFileSync(join(dir, "package.json"), "{}\n");
  const config = { checks: { [check]: { enabled: true, command: MISSING } } } as Partial<PipelineConfig>;
  const files = [{ path: "a.ts", status: "added" as const, content: "export {};\n" }];
  const { checks } = await runChecks({ cwd: dir, files, config, trust: "trusted", profile: "full", only: [check] });
  expect(checks[0]?.status).toBe(status);
  expect(checks[0]?.summary).toStartWith(`${summary}: `);
  expect(checks[0]?.summary).toContain(MISSING);
});

test.each(["warn", "fail"] as const)("a test command that could not start takes severity %s, as one that fails does", async (severity) => {
  writeFileSync(join(dir, "package.json"), "{}\n");
  for (const command of [MISSING, `${process.execPath} run ${MISSING}`]) {
    const config = { checks: { test: { enabled: true, command, severity } } } as Partial<PipelineConfig>;
    const { checks } = await runChecks({ cwd: dir, files: [], config, trust: "trusted", profile: "full", only: ["test"] });
    expect([command, checks[0]?.status]).toEqual([command, severity]);
  }
});

test("the dependency audit names an auditor that could not start", async () => {
  writeFileSync(join(dir, "package.json"), '{"name":"x"}\n');
  process.env.PATH = dir; // Where there is no bun and no npm.
  const files = ["package.json", "bun.lock"].map((name) => ({ path: name, status: "modified" as const, content: "" }));
  const { checks } = await runChecks({ cwd: dir, files, trust: "trusted", only: ["dependencies"] });
  expect(JSON.stringify(checks[0]?.details.findings)).toContain("bun could not start");
});
