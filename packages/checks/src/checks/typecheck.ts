import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult, Finding, TypecheckCheckConfig } from "../types";
import type { TrustLevel } from "../config/loader";
import { type CommandRunner, resolveTool, runCommand } from "../exec";
import { isOnPath } from "./on-path";
import { statusFromFindings } from "./status";

const DEFAULT_TIMEOUT_SECONDS = 300;

function readScripts(cwd: string): Record<string, string> | undefined {
  try {
    const raw = readFileSync(join(cwd, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
    return parsed.scripts;
  } catch {
    return undefined;
  }
}

/**
 * The compiler options that write a file even under --noEmit, switched off. A
 * tsconfig.json sets them and says where the file goes, which can be any file
 * of the user's: the build info of an incremental or a composite project, and
 * a trace. "null" takes an option out. tsBuildInfoFile alone writes nothing,
 * but TypeScript 4 reports one without the other two as an error. A tsc older
 * than 4.1 does not know --generateTrace and fails.
 */
const TSC_READ_ONLY = [
  "--incremental",
  "false",
  "--composite",
  "false",
  "--tsBuildInfoFile",
  "null",
  "--generateTrace",
  "null",
];

/**
 * Detect the repo's type checker, as the tool resolveTool finds and its
 * arguments, in order:
 *  1. a package.json script named `typecheck` or `type-check` (run via `bun run`)
 *  2. a tsconfig.json (`tsc --noEmit -p tsconfig.json`)
 *  3. a pyproject.toml with pyright or mypy on PATH (trusted only)
 *  4. nothing: skip with a note
 *
 * Detection reads the worktree, so under decision record 0009 it is itself a
 * place the reviewed PR could decide what monad executes. Dropping
 * `checks.typecheck.command` from an untrusted config is not enough on its
 * own: `bun run typecheck` runs whatever `scripts.typecheck` says, and
 * `mypy` loads the `plugins` named in the PR's own `pyproject.toml`. Both are
 * PR-authored code, so an untrusted run refuses them and says so. `pyright`
 * is refused too: it starts a Python interpreter to find imports, and that
 * the PR's config can choose neither that interpreter nor what it imports has
 * not been shown for the pyright monad would run. What is left is a fixed
 * command line reading a configuration format that cannot carry code: `tsc`
 * against `tsconfig.json`, which gets TSC_READ_ONLY as well.
 */
function detectTypechecker(
  cwd: string,
  trust: TrustLevel,
): { tool: string; args: string[]; kind: string } | { skip: string } {
  const untrusted = trust === "untrusted";
  const scripts = readScripts(cwd);
  if (scripts) {
    for (const name of ["typecheck", "type-check"]) {
      if (typeof scripts[name] === "string") {
        if (untrusted) {
          break; // The script body is written by the PR. Fall through to tsc.
        }
        return { tool: "bun", args: ["run", name], kind: `package.json ${name} script` };
      }
    }
  }
  if (existsSync(join(cwd, "tsconfig.json"))) {
    const args = ["--noEmit", "-p", "tsconfig.json"];
    return { tool: "tsc", args: untrusted ? [...args, ...TSC_READ_ONLY] : args, kind: "tsc" };
  }
  if (existsSync(join(cwd, "pyproject.toml"))) {
    if (untrusted) {
      return {
        skip: "untrusted PR: pyright and mypy are not run: mypy loads plugins from the PR's pyproject.toml, and pyright starts a Python interpreter, which nothing shows the PR's config cannot choose",
      };
    }
    if (isOnPath("pyright")) return { tool: "pyright", args: [], kind: "pyright" };
    if (isOnPath("mypy")) return { tool: "mypy", args: ["."], kind: "mypy" };
    return { skip: "pyproject.toml found but neither pyright nor mypy is on PATH" };
  }
  if (untrusted && scripts) {
    return {
      skip: "untrusted PR: the package.json typecheck script is not run, and no tsconfig.json was found",
    };
  }
  return { skip: "no typecheck script, tsconfig.json, or pyproject.toml found" };
}

/**
 * Parse tsc-style diagnostics: `file(line,col): error TSxxxx: message`.
 * Each becomes a Finding with rule "TS<code>".
 */
export function parseTscOutput(output: string): Finding[] {
  const findings: Finding[] = [];
  // tsc ends lines with os.EOL, CRLF on Windows, and the pattern's `(.*)$`
  // cannot match across the carriage return.
  for (const line of output.split(/\r?\n/)) {
    // Unambiguous by construction: the file part cannot contain "(", and
    // every run of spacing is bounded, so no input backtracks quadratically.
    const match = line.match(
      /^([^(\n]{1,4096})\((\d{1,9}),(\d{1,9})\):[ \t]{1,8}error[ \t]{1,8}TS(\d{1,9}):[ \t]{0,8}(.*)$/,
    );
    if (!match) continue;
    findings.push({
      file: match[1] ?? "",
      line: Number.parseInt(match[2] ?? "0", 10),
      rule: `TS${match[4]}`,
      message: (match[5] ?? "").trim(),
      severity: "high",
    });
  }
  return findings;
}

/**
 * Type checking is never diff-scoped: type errors propagate, so a changed file
 * can break a file the diff never touched.
 */
export async function checkTypecheck(config: TypecheckCheckConfig): Promise<CheckResult> {
  const context = config as TypecheckCheckConfig & { cwd?: string; trust?: TrustLevel; run?: CommandRunner };
  const cwd = context.cwd ?? process.cwd();
  const run = context.run ?? runCommand;
  // Default deny: an unset trust level is the untrusted one here, because the
  // only caller that omits it is one that did not think about it.
  const trust: TrustLevel = context.trust === "trusted" ? "trusted" : "untrusted";
  const timeoutSeconds = config.timeout ?? DEFAULT_TIMEOUT_SECONDS;

  let command: string;
  let argv: string[];
  let env: Record<string, string> | undefined;
  let kind: string;
  if (config.command) {
    command = config.command;
    argv = command.split(/\s+/);
    kind = "custom";
  } else {
    const detected = detectTypechecker(cwd, trust);
    if ("skip" in detected) {
      return {
        type: "typecheck",
        status: "pass",
        title: "Type Check",
        summary: "Type check skipped: no type checker detected",
        details: { skipped: true, reason: detected.skip },
      };
    }
    const tool = resolveTool(detected.tool, { trust, cwd });
    if ("skip" in tool) {
      return {
        type: "typecheck",
        status: "pass",
        title: "Type Check",
        summary: `Type check skipped: ${tool.skip}`,
        details: { skipped: true, reason: tool.skip, typechecker: detected.kind },
      };
    }
    argv = [...tool.argv, ...detected.args];
    env = tool.env;
    command = argv.join(" ");
    kind = detected.kind;
  }

  try {
    const result = await run(argv, { cwd, timeoutMs: timeoutSeconds * 1000, env });

    if (result.notStarted !== undefined) {
      return {
        type: "typecheck",
        status: "fail",
        title: "Type Check",
        summary: `Type check command could not start: ${result.notStarted}`,
        details: { command, error: result.notStarted },
      };
    }

    if (result.timedOut) {
      return {
        type: "typecheck",
        status: "fail",
        title: "Type Check",
        summary: `Type check timed out after ${timeoutSeconds}s (${command})`,
        details: { command, timeout: true, timeoutSeconds },
      };
    }

    if (result.exitCode === 0) {
      return {
        type: "typecheck",
        status: "pass",
        title: "Type Check",
        summary: `Type check passed (${kind})`,
        details: { command, exitCode: 0 },
      };
    }

    const findings = parseTscOutput(`${result.stdout}\n${result.stderr}`);

    if (findings.length === 0) {
      return {
        type: "typecheck",
        status: "fail",
        title: "Type Check",
        summary: `Type check failed (exit ${result.exitCode}, ${command})`,
        details: {
          command,
          exitCode: result.exitCode,
          stdout: result.stdout.substring(0, 2000),
          stderr: result.stderr.substring(0, 2000),
        },
      };
    }

    return {
      type: "typecheck",
      status: statusFromFindings(findings, { severity: config.severity }),
      title: "Type Check",
      summary: `Type check failed with ${findings.length} error(s) (${kind})`,
      details: {
        command,
        exitCode: result.exitCode,
        findings,
        errorCount: findings.length,
        stdout: result.stdout.substring(0, 2000),
        stderr: result.stderr.substring(0, 2000),
      },
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      type: "typecheck",
      status: "fail",
      title: "Type Check",
      summary: `Type check command failed to execute: ${errMsg}`,
      details: { command, error: errMsg },
    };
  }
}
