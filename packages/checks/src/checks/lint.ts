import type { ChangedFile, CheckResult, LintCheckConfig } from "../types";
import type { TrustLevel } from "../config/loader";
import { type CommandRunner, resolveTool, runCommand } from "../exec";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

const LINTABLE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py",
  ".swift",
  ".vue", ".svelte",
]);

function isLintable(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return false;
  return LINTABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

type LinterKind = "biome" | "eslint" | "ruff" | "swiftlint";

/**
 * The linter `cwd` is set up for: the tool, which resolveTool finds, and the
 * arguments that go before the files. An untrusted tree gets only one whose
 * configuration can neither carry code nor name a file to write (decision
 * record 0009), or null.
 */
export function detectLinter(
  cwd: string,
  trust: TrustLevel = "trusted",
): { kind: LinterKind; tool: string; args: string[] } | null {
  if (existsSync(join(cwd, "biome.json")) || existsSync(join(cwd, "biome.jsonc"))) {
    return { kind: "biome", tool: "biome", args: ["check"] };
  }
  const eslintConfigs = [
    ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json",
    ".eslintrc.yml", ".eslintrc.yaml",
    "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs",
  ];
  for (const config of eslintConfigs) {
    if (existsSync(join(cwd, config))) {
      // Decision record 0009: every eslint config format loads its parser,
      // plugins, and (for the flat and .js formats) the config file itself as
      // code from the worktree, so running eslint on an untrusted PR executes
      // the PR. The other linters here take a fixed command line and a
      // configuration format that cannot carry code.
      if (trust === "untrusted") {
        return null;
      }
      return { kind: "eslint", tool: "eslint", args: [] };
    }
  }
  if (existsSync(join(cwd, "pyproject.toml"))) {
    // ruff rewrites the files it checks when its config sets `fix` or
    // `fix-only`, each of which has an option of its own to turn it off, and
    // writes a cache where `cache-dir` says.
    const readOnly = trust === "untrusted" ? ["--no-fix", "--no-fix-only", "--no-cache"] : [];
    return { kind: "ruff", tool: "ruff", args: ["check", ...readOnly] };
  }
  if (existsSync(join(cwd, ".swiftlint.yml"))) {
    // Its config overwrites any file with `write_baseline`, which no option
    // turns off, and downloads another config with `parent_config`.
    if (trust === "untrusted") {
      return null;
    }
    return { kind: "swiftlint", tool: "swiftlint", args: ["lint", "--path"] };
  }
  return null;
}

export interface LintError {
  file?: string;
  line?: number;
  rule?: string;
  message: string;
}

/**
 * Whether `path` is, or goes through, a symlink in `cwd`, which may lead to
 * any file of the machine. Where letter case does not count, git may check out
 * `a -> ..` and `A/b.ts` as that one link, so a file can go through one too.
 */
function goesThroughLink(cwd: string, path: string): boolean {
  const names = path.split("/");
  try {
    return names.some((_, i) =>
      lstatSync(join(cwd, ...names.slice(0, i + 1)), { throwIfNoEntry: false })?.isSymbolicLink(),
    );
  } catch {
    return true; // Below a file, or too long: nothing a linter could read.
  }
}

/**
 * A changed file as a linter's argument. The pull request chose the name, so
 * one that starts like an option ("-") or a file of arguments ("@") is spelled
 * as a path, which no linter reads as anything else.
 */
function lintArgument(path: string): string {
  return /^[-@]/.test(path) ? `./${path}` : path;
}

/**
 * The git path a linter's output names, which is what the changed files it is
 * matched against carry: without the "./" that lintArgument adds, and on
 * Windows, where a linter may print `src\a.ts`, with "/". Elsewhere a backslash
 * can be part of a file name, so it is left alone.
 */
function lintPath(path: string, platform: NodeJS.Platform): string {
  return (platform === "win32" ? path.replaceAll("\\", "/") : path).replace(/^\.\//, "");
}

/** Findings from linter output. The platform is a parameter for tests. */
export function parseOutput(
  stdout: string,
  stderr: string,
  platform: NodeJS.Platform = process.platform,
): LintError[] {
  const errors: LintError[] = [];
  const output = `${stdout}\n${stderr}`;
  const lines = output.split("\n");

  for (const line of lines) {
    if (!line.trim()) continue;

    // Biome diagnostic header: "path.ts:2:7 lint/suspicious/noDoubleEquals ..."
    // (no "error" keyword, so it needs its own pattern).
    const biomeMatch = line.match(/^(.+?):(\d+):(\d+)\s+((?:lint|assist|syntax|format)\/[\w/.-]+)\b/);
    if (biomeMatch) {
      errors.push({
        file: lintPath(biomeMatch[1] ?? "", platform),
        line: Number.parseInt(biomeMatch[2] ?? "0", 10),
        rule: biomeMatch[4],
        message: biomeMatch[4] ?? "",
      });
      continue;
    }

    const match = line.match(/^(.+?):(\d+)(?::\d+)?:\s*(?:error|Error|ERR)\s*(.+)/);
    if (match) {
      const msg = (match[3] ?? "").trim();
      // Try to extract rule name from message (e.g. "no-unused-vars" or "(no-unused-vars)")
      const ruleMatch = msg.match(/\(?([\w-]+\/[\w-]+|[\w-]{3,})\)?$/);
      errors.push({
        file: lintPath(match[1] ?? "", platform),
        line: Number.parseInt(match[2] ?? "0", 10),
        rule: ruleMatch ? ruleMatch[1] : undefined,
        message: ruleMatch ? msg.replace(ruleMatch[0], '').trim() : msg,
      });
      continue;
    }

    const errorMatch = line.match(/^(?:error|Error|ERROR)[:\s]+(.+)/);
    if (errorMatch) {
      errors.push({ message: (errorMatch[1] ?? "").trim() });
    }
  }

  return errors;
}

export async function checkLint(
  files: ChangedFile[],
  config: LintCheckConfig,
): Promise<CheckResult> {
  const context = config as LintCheckConfig & { cwd?: string; trust?: TrustLevel; run?: CommandRunner };
  const cwd = context.cwd ?? process.cwd();
  const run = context.run ?? runCommand;
  // Default deny: the pipeline always injects a resolved level, so an absent
  // one means a caller that did not think about trust.
  const trust: TrustLevel = context.trust === "trusted" ? "trusted" : "untrusted";

  // Scope the linter to changed lintable files only; do not run against the whole repo.
  const lintableFiles = files
    .filter((f) => f.status !== "removed")
    .map((f) => f.path)
    .filter((path) => isLintable(path) && (trust === "trusted" || !goesThroughLink(cwd, path)));

  if (lintableFiles.length === 0) {
    return {
      type: "lint",
      status: "pass",
      title: "Lint & Type Check",
      summary: "No lintable changed files",
      details: { skipped: true, reason: "no lintable files in diff" },
    };
  }

  let argv: string[];
  let env: Record<string, string> | undefined;
  let kind: LinterKind | null = null;

  if (config.command) {
    argv = config.command.split(/\s+/);
  } else {
    const detected = detectLinter(cwd, trust);
    if (!detected) {
      const refused = detectLinter(cwd, "trusted");
      return {
        type: "lint",
        status: "pass",
        title: "Lint & Type Check",
        summary: refused
          ? `Lint skipped: ${refused.kind} is not run on an untrusted tree, whose config could misuse it`
          : "No linter configuration detected, skipping",
        details: { skipped: true },
      };
    }
    const tool = resolveTool(detected.tool, { trust, cwd });
    if ("skip" in tool) {
      return {
        type: "lint",
        status: "pass",
        title: "Lint & Type Check",
        summary: `Lint skipped: ${tool.skip}`,
        details: { skipped: true, reason: tool.skip, linter: detected.kind },
      };
    }
    // A file name is one argument whatever it holds, spaces included.
    argv = [...tool.argv, ...detected.args, ...lintableFiles.map(lintArgument)];
    env = tool.env;
    kind = detected.kind;
  }
  const command = argv.join(" ");

  try {
    const result = await run(argv, { cwd, env });

    if (result.notStarted !== undefined) {
      return {
        type: "lint",
        status: "fail",
        title: "Lint & Type Check",
        summary: `Lint command could not start: ${result.notStarted}`,
        details: { command, error: result.notStarted },
      };
    }

    if (result.exitCode === 0) {
      return {
        type: "lint",
        status: "pass",
        title: "Lint & Type Check",
        summary: `Lint check passed (${kind ?? "custom"}, ${lintableFiles.length} file(s))`,
        details: { command, checked: lintableFiles },
      };
    }

    const errors = parseOutput(result.stdout, result.stderr);
    // Filter findings to lines present in addedLines for each file. A change that doesn't
    // touch a file with pre-existing lint errors must not fail lint.
    const filtered = filterToAddedLines(errors, files);

    // If the linter exited non-zero with no parseable output, treat it as a command-level failure
    // (binary missing, config invalid, etc.) rather than swallowing the signal.
    if (errors.length === 0) {
      return {
        type: "lint",
        status: "fail",
        title: "Lint & Type Check",
        summary: `Lint command failed (exit ${result.exitCode}) with no parseable output`,
        details: {
          command,
          exitCode: result.exitCode,
          stdout: result.stdout.substring(0, 2000),
          stderr: result.stderr.substring(0, 2000),
        },
      };
    }

    if (filtered.length === 0) {
      return {
        type: "lint",
        status: "pass",
        title: "Lint & Type Check",
        summary: `Linter reported ${errors.length} pre-existing error(s); none on changed lines`,
        details: {
          command,
          checked: lintableFiles,
          preExisting: errors.length,
        },
      };
    }

    return {
      type: "lint",
      status: "fail",
      title: "Lint & Type Check",
      summary: `Lint check failed with ${filtered.length} error(s) on changed lines (${kind ?? "custom"})`,
      details: {
        command,
        findings: filtered.map((e) => ({
          file: e.file,
          line: e.line,
          rule: e.rule,
          message: e.message,
        })),
        errors: filtered,
        errorCount: filtered.length,
        preExisting: errors.length - filtered.length,
        stdout: result.stdout.substring(0, 2000),
        stderr: result.stderr.substring(0, 2000),
      },
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      type: "lint",
      status: "fail",
      title: "Lint & Type Check",
      summary: `Lint command failed to execute: ${errMsg}`,
      details: { error: errMsg },
    };
  }
}

function filterToAddedLines(errors: LintError[], files: ChangedFile[]): LintError[] {
  // Every file, also one without added lines, so that its errors are not
  // judged by another file whose path happens to match.
  const addedLineMap = new Map<string, Set<number> | undefined>();
  for (const file of files) {
    addedLineMap.set(file.path, file.addedLines && new Set(file.addedLines.map((l) => l.lineNo)));
  }

  return errors.filter((e) => {
    // Findings without file/line cannot be scoped — keep them (e.g., command-level failures).
    if (!e.file || e.line === undefined) return true;
    const lines = addedLineMap.has(e.file)
      ? addedLineMap.get(e.file)
      // Fallback: linter output may include "./path" or absolute paths; match by basename suffix.
      : [...addedLineMap.entries()].find(([p]) => e.file === p || e.file?.endsWith(`/${p}`) || p.endsWith(`/${e.file}`))?.[1];
    if (!lines) {
      // We don't have addedLines for this file — be permissive (could be a config-level finding).
      return true;
    }
    return lines.has(e.line);
  });
}
