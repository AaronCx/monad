import { execFile } from "node:child_process";
import { join } from "node:path";

/**
 * The git settings that keep git from running what the directory it works
 * in supplies (decision record 0009), as [key, value] pairs:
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
 * Given on the command line (SAFE_GIT_ARGS, here and in packages/engine) or
 * through the environment (packages/backends), they win over every config
 * file. They do not cover a filter or diff driver: those are commands from the
 * user's own config, and a pull request's .gitattributes selects one by name,
 * so a driver the user configured with a relative path runs the pull request's
 * file. The diffs in diff.ts turn diff drivers off themselves.
 */
export const SAFE_GIT_CONFIG: readonly (readonly [key: string, value: string])[] = [
  ["core.hooksPath", join(process.execPath, "no-hooks")],
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
];

/** SAFE_GIT_CONFIG as the options that go between `git` and its subcommand. */
export const SAFE_GIT_ARGS: readonly string[] = SAFE_GIT_CONFIG.flatMap(([key, value]) => [
  "-c",
  `${key}=${value}`,
]);

/** What a git command printed, and the error that cut it short, if any. */
export interface GitOutput {
  stdout: Buffer;
  error?: Error;
}

/**
 * Runs one git command with SAFE_GIT_ARGS. Every git command in this package
 * goes through here, whatever the session's trust: the checks read a
 * repository, which needs no hook of the user's.
 *
 * node child_process (works under both node and bun): a published CLI may run
 * under node, where Bun.spawn does not exist.
 */
function execGit(args: string[], cwd: string): Promise<GitOutput> {
  const argv = [...SAFE_GIT_ARGS, ...args];
  const options = { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "buffer" } as const;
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
 * A blob's bytes, by the object id git gave it. Never rejects: an unreadable
 * blob, or one over the 64 MiB read here, comes back with `error` set and
 * `stdout` holding what arrived.
 */
export function readBlob(oid: string, cwd: string): Promise<GitOutput> {
  return execGit(["cat-file", "blob", oid], cwd);
}
