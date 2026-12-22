import { existsSync } from "node:fs";
import { join } from "node:path";
import { type CommandRunner, runCommand } from "../exec";
import type { CheckResult, BuildCheckConfig } from "../types";

/**
 * Build verifier. Runs in `cwd`, which is the repo root or the review worktree;
 * the LastGate clone-to-tempdir path is gone on purpose (monad always has a
 * checkout to build in).
 *
 * Command resolution: explicit `command` from config wins; else a repo with a
 * package.json builds with `bun run build`; else `Package.swift` builds with
 * `swift build`; else `pyproject.toml` skips with a note (no standard build
 * step); else skip.
 */
export async function checkBuild(config: BuildCheckConfig): Promise<CheckResult> {
  const timeoutMs = (config.timeout ?? 120) * 1000;
  const context = config as BuildCheckConfig & { cwd?: string; run?: CommandRunner };
  const cwd = context.cwd ?? process.cwd();
  const run = context.run ?? runCommand;

  // Detection first, custom command second: a directory with nothing buildable
  // skips even when a command is configured (ported LastGate behavior).
  const hasPackageJson = existsSync(join(cwd, "package.json"));
  const hasPackageSwift = existsSync(join(cwd, "Package.swift"));
  if (!hasPackageJson && !hasPackageSwift) {
    if (existsSync(join(cwd, "pyproject.toml"))) {
      return {
        type: "build",
        status: "pass",
        title: "Build Verifier",
        summary: "Build check skipped: Python project with no standard build step",
        details: { skipped: true, reason: "pyproject.toml has no standard build command" },
      };
    }
    return {
      type: "build",
      status: "pass",
      title: "Build Verifier",
      summary: "Build check skipped — no package.json in working directory",
      details: { command: config.command ?? "bun run build", skipped: true, reason: "no package.json" },
    };
  }

  const command = config.command ?? (hasPackageJson ? "bun run build" : "swift build");

  try {
    const { exitCode, stdout, stderr, timedOut, notStarted } = await run(command.split(/\s+/), {
      cwd,
      timeoutMs,
    });

    if (notStarted !== undefined) {
      return {
        type: "build",
        status: "fail",
        title: "Build Verifier",
        summary: `Build command could not start: ${notStarted}`,
        details: { command, error: notStarted },
      };
    }

    if (timedOut) {
      return {
        type: "build",
        status: "fail",
        title: "Build Verifier",
        summary: `Build timed out after ${config.timeout ?? 120}s (${command})`,
        details: { command, timeout: true, timeoutSeconds: config.timeout ?? 120 },
      };
    }

    if (exitCode === 0) {
      return {
        type: "build",
        status: "pass",
        title: "Build Verifier",
        summary: `Build passed (${command})`,
        details: { command, exitCode, output: "Build completed successfully" },
      };
    }

    const output = (`${stdout}\n${stderr}`).trim();
    const errorLines = output
      .split("\n")
      .filter((line) => /error|Error|ERROR|failed|Failed|FAILED/.test(line))
      .slice(0, 20);

    return {
      type: "build",
      status: "fail",
      title: "Build Verifier",
      summary: `Build failed with exit code ${exitCode} (${command})`,
      details: {
        command,
        exitCode,
        errorLines,
        output: (`${stdout}\n${stderr}`).trim().substring(0, 2000),
        stdout: stdout.substring(0, 2000),
        stderr: stderr.substring(0, 2000),
      },
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      type: "build",
      status: "fail",
      title: "Build Verifier",
      summary: `Build command failed to execute: ${errMsg}`,
      details: { command, error: errMsg },
    };
  }
}
