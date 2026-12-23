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
 * (safeGitEnv), they win over every config file. The hooks and drivers that
 * config names itself have no such setting: commandOff has those.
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
 * Keeps git from fetching an object that the repository misses. In a clone made
 * with --filter git does that by itself, for a `git status` too, and with the
 * program that the repository's own config names for the remote (decision record
 * 0009). git knows the variable from 2.45 on.
 *
 * Not part of safeGitEnv: the review of a pull request in such a clone has to
 * fetch to make its worktree.
 */
export const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: "1" } as const;

/**
 * For monad's own git where nothing has to be fetched: an older git reaches no
 * remote either, because no protocol is allowed. Not an empty value, which is
 * none on Windows. And one that no alias can be called: git would run the
 * repository's `alias.remote-none` for a remote of an allowed protocol "none".
 */
export const NO_REMOTE = { ...NO_LAZY_FETCH, GIT_ALLOW_PROTOCOL: "no_protocol" } as const;

/**
 * Stands in for an external diff command, which has no off value: the diff git
 * itself makes. git passes the path, then the old file and the new file, each
 * followed by its blob id and mode.
 */
const PLAIN_DIFF =
  'plain_diff() { echo "diff of $1"; git diff --no-index --no-ext-diff --no-textconv -- "$2" "$5"; :; }; plain_diff';

/**
 * Stands in for a textconv command, which has no off value either: the file as
 * it is, or its blob id when it is binary. In the C locale grep calls only a
 * NUL binary, as git does, and not text in another encoding.
 */
const PLAIN_TEXT =
  'plain_text() { if LC_ALL=C grep -qI -e "" -- "$1"; then cat -- "$1"; else echo "binary $(git hash-object --no-filters -- "$1")"; fi; }; plain_text';

/**
 * Stands in for a merge driver, which has no off value either: the three-way
 * merge git itself makes, into the file git names first, as a driver leaves
 * it. Its exit code is the number of conflicts, and a driver's is zero only
 * for a clean merge.
 */
const PLAIN_MERGE = "git merge-file --marker-size=%L %A %O %B";

/**
 * The settings that turn off the command one key of the user's config names, or
 * none when it names no command of these:
 *
 * - A hook the config defines itself (hook.<name>.command, git 2.54 on).
 *   core.hooksPath does not touch it, and git has no one switch for them all.
 * - A filter driver. `required` goes off with it, or git would fail instead.
 * - A diff driver's command or textconv, and diff.external.
 * - A merge driver. git runs one wherever it merges a file, which is not only
 *   a merge someone asked for: with log.diffMerges=remerge a `git show -m`,
 *   which only reads, merges each merge commit again.
 *
 * Attributes pick a driver by its name, and a pull request commits
 * .gitattributes. All of these commands are the user's own, but one may name a
 * file of the repository, as a relative path or `python -m <module>` does, or
 * `npx <tool>` with the repository's node_modules/.bin, or be a hook manager
 * that reads its tasks from there, and in a pull request's worktree that is the
 * pull request's.
 */
function commandOff(key: string): GitSetting[] {
  // Between the section and the variable: a name may hold dots of its own.
  const [, section, name, variable = ""] = /^([^.]+)\.(?:(.*)\.)?([^.]+)$/s.exec(key) ?? [];
  if (key === "diff.external" || (section === "diff" && name !== undefined && variable === "command")) {
    return [[key, PLAIN_DIFF]];
  }
  if (name === undefined) {
    return [];
  }
  if (section === "hook") {
    return [[`hook.${name}.enabled`, "false"]];
  }
  if (section === "filter" && ["clean", "smudge", "process"].includes(variable)) {
    return [
      [key, ""],
      [`filter.${name}.required`, "false"],
    ];
  }
  if (section === "diff" && variable === "textconv") {
    // Without its cache, which would keep this output for the driver's.
    return [
      [key, PLAIN_TEXT],
      [`diff.${name}.cachetextconv`, "false"],
    ];
  }
  if (section === "merge" && variable === "driver") {
    return [[key, PLAIN_MERGE]];
  }
  return [];
}

/**
 * How long git may take to say its version or to read its config. It takes
 * milliseconds, but the PATH can lead to a network drive that is gone, and a
 * repository that came as an archive can hold a pipe where git looks for a
 * file: git then waits for good.
 */
const ANSWER_TIMEOUT_MS = 10_000;

/** What ends one git that only answers: its time, or `signal`. */
interface GitWait {
  timeout: number;
  signal?: AbortSignal;
}

/**
 * What one `git config` prints in `cwd`, split at its NUL bytes.
 *
 * Rejects when git cannot say what is configured, or is ended before it has,
 * because a command git runs next might still run one of them. Nothing matching
 * (exit code 1) and no git at all are answers.
 */
async function readConfig(
  cwd: string,
  env: Record<string, string | undefined>,
  wait: GitWait,
  ...query: string[]
): Promise<string[]> {
  const options = {
    cwd,
    env: env as NodeJS.ProcessEnv,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...wait,
    killSignal: "SIGKILL",
  } as const;
  return await new Promise((resolve, reject) => {
    execFile("git", [...SAFE_GIT_ARGS, "config", "-z", ...query], options, (error, stdout, stderr) => {
      if (error && error.code !== 1 && error.code !== "ENOENT") {
        reject(new Error(`git config failed: ${String(stderr).trim() || String(error)}`));
      } else {
        resolve(String(stdout).split("\0"));
      }
    });
  });
}

/** commandOff for every key the config has where git is about to run. */
async function configuredCommandsOff(
  cwd: string,
  env: Record<string, string | undefined>,
  wait: GitWait,
): Promise<GitSetting[]> {
  const keys = await readConfig(cwd, env, wait, "--name-only", "--get-regexp", "^(hook|filter|diff|merge)\\.");
  // A Map, since two keys of one name turn off the same thing.
  return [...new Map(keys.flatMap(commandOff))];
}

/**
 * The settings for a repository whose own config can be a stranger's, as in an
 * unpacked archive. They hold in every other one that git looks into, too.
 *
 * - What git runs to sign and to check a signature is what the user configured,
 *   or else git's own. A plain `git log` checks signatures where the repository
 *   has log.showSignature or a format that asks for it.
 * - No maintenance after a commit: it runs gc.recentObjectsHook.
 */
async function strangersConfigOff(
  cwd: string,
  env: Record<string, string | undefined>,
  wait: GitWait,
): Promise<GitSetting[]> {
  const settings = new Map([
    ["maintenance.auto", "false"],
    ["gpg.program", "gpg"],
    ["gpg.x509.program", "gpgsm"],
    ["gpg.ssh.program", "ssh-keygen"],
    ["gpg.ssh.defaultkeycommand", ""],
  ]);
  const found = await readConfig(cwd, env, wait, "--show-scope", "--get-regexp", "^gpg\\.");
  // By turns where an entry is from, and the key with its value on the next line.
  for (let index = 1; index < found.length; index += 2) {
    const [, given = "", value] = /^([^\n]*)\n(.*)$/s.exec(found[index] as string) ?? [];
    const key = given === "gpg.openpgp.program" ? "gpg.program" : given; // Two names of one setting.
    if (value !== undefined && settings.has(key) && !["local", "worktree"].includes(found[index - 1] as string)) {
      settings.set(key, value);
    }
  }
  return [...settings];
}

/**
 * The environment variables that keep any git started with `env` in or below
 * `cwd` from running what that directory supplies: SAFE_GIT_CONFIG and
 * configuredCommandsOff, as GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n and
 * GIT_CONFIG_VALUE_n after any that `env` has. git reads those at the level of
 * its command line from 2.31 on; an older git ignores them. The command line
 * itself would not do for a name: `-c` ends the key at the first "=", and a
 * name may hold one.
 *
 * `keepFilters` leaves filter drivers on, for a checkout that needs them (Git
 * LFS is one). `strangersConfig` says that the config of the repository itself
 * can be a stranger's (strangersConfigOff); it needs git 2.26. `timeoutMs` is how
 * long each git may take to read its config. Past it, and once `signal` is
 * aborted, that git is killed and this rejects.
 *
 * It is what the config says now, read for `cwd`: a command the user configures
 * later, or one that an includeIf brings in for another branch or directory, is
 * not in it, nor one of a repository below `cwd` or of a submodule. Nor are the
 * commands git runs only to reach a remote (core.sshCommand, credential.helper),
 * and without `strangersConfig` those to sign or check a signature.
 */
export async function safeGitEnv(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  {
    keepFilters = false,
    strangersConfig = false,
    timeoutMs = ANSWER_TIMEOUT_MS,
    signal,
  }: { keepFilters?: boolean; strangersConfig?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Record<string, string>> {
  const wait = { timeout: timeoutMs, signal };
  const off = await configuredCommandsOff(cwd, env, wait);
  const settings = [
    ...SAFE_GIT_CONFIG,
    ...(keepFilters ? off.filter(([key]) => !key.startsWith("filter.")) : off),
    ...(strangersConfig ? await strangersConfigOff(cwd, env, wait) : []),
  ];
  const first = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(first + settings.length) };
  for (const [index, [key, value]] of settings.entries()) {
    added[`GIT_CONFIG_KEY_${first + index}`] = key;
    added[`GIT_CONFIG_VALUE_${first + index}`] = value;
  }
  return added;
}

/**
 * The oldest git that keeps every setting above: safeGitEnv's reach git through
 * GIT_CONFIG_COUNT, which git reads from 2.31 on, and safe.bareRepository is
 * 2.38's. An older git ignores them and runs the filters, drivers and bare
 * repository config they turn off, which is the code a pull request supplies.
 */
const UNTRUSTED_GIT_FLOOR = [2, 38] as const;

/** gitVersion's answers, by the PATH each was read with. */
const versionReads = new Map<string, Promise<string | undefined>>();
let versionSet: Promise<string | undefined> | undefined;

/** The version on the `git version` line of what `git --version` printed ("2.39.5"). */
export function parseGitVersion(output: string): string | undefined {
  return /^git version (\d+\.\d+(?:\.\d+)?)/m.exec(output)?.[1];
}

/**
 * The version of the git that `env` finds first on its PATH ("2.39.5"), read
 * once per PATH value. Undefined when no git answers within `timeoutMs`, or none
 * says its version. One that gave no answer is asked anew the next time: the
 * drive that it is on may be there again.
 */
export function gitVersion(
  env: Record<string, string | undefined> = process.env,
  timeoutMs = ANSWER_TIMEOUT_MS,
): Promise<string | undefined> {
  if (versionSet) {
    return versionSet;
  }
  // Every variable Windows would take for PATH, whatever its capitalization.
  const path = JSON.stringify(Object.entries(env).filter(([name]) => name.toUpperCase() === "PATH"));
  let read = versionReads.get(path);
  if (!read) {
    const options = { env: env as NodeJS.ProcessEnv, windowsHide: true, timeout: timeoutMs, killSignal: "SIGKILL" } as const;
    read = new Promise((resolve) => {
      execFile("git", ["--version"], options, (error, stdout) => {
        if (error) {
          versionReads.delete(path);
        }
        resolve(error ? undefined : parseGitVersion(String(stdout)));
      });
    });
    versionReads.set(path, read);
  }
  return read;
}

/** For tests: what gitVersion answers from now on, for any PATH. Undefined reads git again. */
export function setGitVersion(version: string | undefined): void {
  versionSet = version === undefined ? undefined : Promise.resolve(version);
  versionReads.clear();
}

/**
 * Rejects when the git that `env` finds is older than UNTRUSTED_GIT_FLOOR, with
 * a message that names the version found and the version needed. Work on
 * untrusted code (a review, a session's vendor, a checks run) calls it with
 * the environment its git will run with, before it runs any git. Trusted work
 * needs none of those settings and runs on any git.
 */
export async function requireUntrustedGit(env: Record<string, string | undefined> = process.env): Promise<void> {
  const found = await gitVersion(env);
  const [major = 0, minor = 0] = (found ?? "").split(".").map(Number);
  const [needMajor, needMinor] = UNTRUSTED_GIT_FLOOR;
  if (major > needMajor || (major === needMajor && minor >= needMinor)) {
    return;
  }
  const what = found === undefined ? "`git --version` gave no version" : `this is git ${found}`;
  throw new Error(
    `untrusted code needs git ${needMajor}.${needMinor} or later, and ${what}: an older git ignores the settings that keep the code it checks out from running. Update git; trusted work runs on this one`,
  );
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
  // GIT_DIFF_OPTS wins over the --unified a diff is asked for with.
  const env = { ...process.env, ...(safeEnv ?? (await safeGitEnv(cwd))), GIT_DIFF_OPTS: "" };
  const options = { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "buffer" } as const;
  return new Promise((resolve) => {
    execFile("git", argv, options, (error, stdout, stderr) => {
      if (error) {
        // Named by its subcommand, which follows any "-c name=value" pairs.
        // A git that could not start, or printed too much, left no stderr.
        const name = args.find((arg, i) => arg !== "-c" && args[i - 1] !== "-c");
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
