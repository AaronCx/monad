import { execFile } from "node:child_process";
import { join } from "node:path";

/** A git setting as [key, value]. */
type GitSetting = readonly [key: string, value: string];

/**
 * The git settings that keep git from running what the directory it works
 * in supplies (decision record 0009), whatever the user's config says:
 *
 * - core.hooksPath names a directory that cannot exist, because its parent
 *   is the file of the program running monad, so git finds no hook. The
 *   user's own value may be relative (husky v9 sets `.husky/_`), and git
 *   resolves that in the worktree, where a pull request commits the hooks;
 *   a hook of the user's own may read its task list from there.
 * - core.fsmonitor can name a command, relative in the same way.
 * - safe.bareRepository=explicit (git 2.38 on) keeps git from taking a
 *   directory that only looks like a bare repository for one. A pull request
 *   can commit such a directory, config file included, and a config file
 *   names commands.
 *
 * Given on the command line (SAFE_GIT_ARGS) or through the environment
 * (safeGitEnv), they win over every config file. They do not cover a filter or
 * diff driver: those are commands from the user's own config, and a pull
 * request's .gitattributes selects one by name, so a driver the user configured
 * with a relative path runs the pull request's file. The diffs in diff.ts turn
 * diff drivers off themselves.
 */
const SAFE_GIT_CONFIG: readonly GitSetting[] = [
  ["core.hooksPath", join(process.execPath, "no-hooks")],
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
];

/** SAFE_GIT_CONFIG as the options that go between `git` and its subcommand. */
export const SAFE_GIT_ARGS: readonly string[] = SAFE_GIT_CONFIG.flatMap(([key, value]) => [
  "-c",
  `${key}=${value}`,
]);

/**
 * The settings that turn off the hooks the user's config defines itself
 * (hook.<name>.command, git 2.54 on). core.hooksPath does not touch those and
 * git has no one switch for them, so each is disabled by its name. Such a
 * command may name a file of the repository, or be a hook manager that reads
 * its tasks from there, and in a pull request's worktree both are the pull
 * request's.
 *
 * Rejects when git cannot say what is configured, because a command git runs
 * next might still run a hook. Nothing matching (exit code 1) and no git at
 * all are answers.
 */
async function configuredHooksOff(
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<GitSetting[]> {
  const query = ["config", "--name-only", "-z", "--get-regexp", "^hook\\."];
  const options = { cwd, env: env as NodeJS.ProcessEnv, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  const keys = await new Promise<string[]>((resolve, reject) => {
    execFile("git", [...SAFE_GIT_ARGS, ...query], options, (error, stdout, stderr) => {
      if (error && error.code !== 1 && error.code !== "ENOENT") {
        reject(new Error(`git config failed: ${String(stderr).trim() || String(error)}`));
      } else {
        resolve(String(stdout).split("\0"));
      }
    });
  });
  // Between the section and the variable: a name may hold dots of its own.
  const names = keys.map((key) => /^hook\.(.+)\.[^.]+$/s.exec(key)?.[1]);
  return [...new Set(names)]
    .filter((name) => name !== undefined)
    .map((name) => [`hook.${name}.enabled`, "false"]);
}

/**
 * The environment variables that keep any git started with `env` in or below
 * `cwd` from running what that directory supplies: SAFE_GIT_CONFIG and
 * configuredHooksOff, as GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n and
 * GIT_CONFIG_VALUE_n after any that `env` has. git reads those at the level of
 * its command line from 2.31 on; an older git ignores them. The command line
 * itself would not do for a name: `-c` ends the key at the first "=", and a
 * hook's name may hold one.
 *
 * It is what the config says now, read for `cwd`: a hook the user defines
 * later, or one that an includeIf brings in for another branch or directory,
 * is not in it.
 */
export async function safeGitEnv(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> {
  const settings = [...SAFE_GIT_CONFIG, ...(await configuredHooksOff(cwd, env))];
  const first = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(first + settings.length) };
  for (const [index, [key, value]] of settings.entries()) {
    added[`GIT_CONFIG_KEY_${first + index}`] = key;
    added[`GIT_CONFIG_VALUE_${first + index}`] = value;
  }
  return added;
}

/** What a git command printed, and the error that cut it short, if any. */
export interface GitOutput {
  stdout: Buffer;
  error?: Error;
}

/**
 * Runs one git command with SAFE_GIT_ARGS and safeGitEnv. Every git command in
 * this package goes through here, whatever the session's trust: the checks read
 * a repository, which needs no hook of the user's. A caller with many commands
 * for one directory passes one `safeEnv` to all of them.
 *
 * node child_process (works under both node and bun): a published CLI may run
 * under node, where Bun.spawn does not exist.
 */
async function execGit(
  args: string[],
  cwd: string,
  safeEnv?: Record<string, string>,
): Promise<GitOutput> {
  const argv = [...SAFE_GIT_ARGS, ...args];
  const env = { ...process.env, ...(safeEnv ?? (await safeGitEnv(cwd))) };
  const options = { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "buffer" } as const;
  return new Promise((resolve) => {
    execFile("git", argv, options, (error, stdout, stderr) => {
      if (error) {
        // Named by its subcommand, which follows a leading "-c name=value".
        // A git that could not start, or printed too much, left no stderr.
        const name = args[args[0] === "-c" ? 2 : 0];
        const reason = String(stderr).trim() || String(error);
        resolve({ stdout, error: new Error(`git ${name} failed: ${reason}`) });
      } else {
        resolve({ stdout });
      }
    });
  });
}

/** One git command's stdout as text; rejects when it fails. */
export async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout, error } = await execGit(args, cwd);
  if (error) {
    throw error;
  }
  return stdout.toString("utf8");
}

export async function tryRunGit(args: string[], cwd: string): Promise<string | undefined> {
  try {
    return await runGit(args, cwd);
  } catch {
    return undefined;
  }
}

/**
 * A blob's bytes, by the object id git gave it, read with `safeEnv`
 * (safeGitEnv's for `cwd`). Never rejects: an unreadable blob, or one over the
 * 64 MiB read here, comes back with `error` set and `stdout` holding what
 * arrived.
 */
export function readBlob(
  oid: string,
  cwd: string,
  safeEnv: Record<string, string>,
): Promise<GitOutput> {
  return execGit(["cat-file", "blob", oid], cwd, safeEnv);
}
