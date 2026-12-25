import { CHECK_ORDER, defaultProfileFor, runCheckPipeline } from "./pipeline";
import { commitsBetween } from "./git/diff";
import { getDefaultConfig } from "./config/defaults";
import type { TrustLevel } from "./config/loader";
import { deepMerge } from "./config/merge";
import type { CommandRunner } from "./exec";
import type {
  ChangedFile,
  CheckProfile,
  CheckRunResults,
  CheckType,
  CommitInfo,
  PipelineConfig,
} from "./types";

export interface RunChecksInput {
  /** Worktree or repo root. */
  cwd: string;
  /** From diffBetween / getStagedDiff. */
  files: ChangedFile[];
  base?: string;
  head?: string;
  config?: Partial<PipelineConfig>;
  /** Default "fast". */
  profile?: CheckProfile;
  only?: CheckType[];
  /**
   * Whose code this is (decision record 0009). "untrusted" means `build` and
   * `test` never execute, whatever `profile` or `only` says; they report a
   * pass whose reason names the trust level. Defaults to "trusted": a direct
   * library call has no session behind it, and every session-facing caller
   * (the review playbook, the checks MCP mount, `monad checks`) passes the
   * level explicitly.
   */
  trust?: TrustLevel;
  /**
   * Whether a model reads what the checks say, or a report publishes it. An
   * untrusted run then starts no linter and no type checker: their
   * configuration is the pull request's, which can have them read any file of
   * the computer, and their messages quote it (decision record 0007). Only
   * `monad checks`, whose reader is the person who started it, leaves it out.
   */
  forModel?: boolean;
  /** How the checks start a program (shown.ts). runCommand when absent. */
  run?: CommandRunner;
  /**
   * Commits feeding the agent_patterns check. When omitted and both base and
   * head are set, they are derived via `git log base..head` in cwd; a staged
   * run passes an empty list (or nothing).
   */
  commits?: CommitInfo[];
}

export async function runChecks(input: RunChecksInput): Promise<CheckRunResults> {
  let commits = input.commits;
  if (commits === undefined) {
    commits =
      input.base && input.head
        ? await commitsBetween(input.base, input.head, input.cwd).catch(() => [])
        : [];
  }

  return runCheckPipeline(
    {
      files: input.files,
      commits,
      cwd: input.cwd,
      base: input.base,
      config: input.config,
    },
    {
      profile: input.profile ?? "fast",
      only: input.only,
      trust: input.trust,
      forModel: input.forModel,
      run: input.run,
    },
  );
}

export interface CheckListing {
  key: CheckType;
  enabled: boolean;
  severity: "fail" | "warn";
  profile: CheckProfile;
}

/**
 * The pipeline's entry table resolved against a config: every known check with
 * its effective enabled flag, severity, and run profile, in execution order.
 */
export function listChecks(config: Partial<PipelineConfig>): CheckListing[] {
  const merged = deepMerge(
    getDefaultConfig() as unknown as Record<string, unknown>,
    (config ?? {}) as Record<string, unknown>,
  ) as unknown as PipelineConfig;

  return CHECK_ORDER.map((key) => {
    const checkConfig = merged.checks[key];
    return {
      key: key as CheckType,
      enabled: checkConfig?.enabled ?? false,
      severity: checkConfig?.severity ?? "warn",
      profile: checkConfig?.profile ?? defaultProfileFor(key),
    };
  });
}
