import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import nodePath, { dirname, join, resolve } from "node:path";
import { execFile, NO_LAZY_FETCH, NO_REMOTE, requireUntrustedGit, SAFE_GIT_ARGS, safeGitEnv, setGitVersion } from "@aaroncx/checks";
import type { TrustLevel } from "@aaroncx/protocol";
import type { PathFlavor } from "./containment.ts";
import { monadStateDir } from "./paths.ts";

/**
 * Review worktrees: detached git checkouts under ~/.monad/worktrees, one per
 * session, so a review never touches the user's main checkout.
 *
 * What monad writes into the main repo, and nothing else:
 * 1. refs/monad/pr/<n>, the namespaced ref a PR head is materialized as.
 * 2. .git/worktrees/<name>, git's own bookkeeping for a registered
 *    worktree; `git worktree add` cannot exist without it, and
 *    removeWorktree unregisters it again.
 * 3. refs/remotes/origin/<baseRef> plus the fetched objects, from the
 *    `git fetch origin <baseRef>` that resolveBaseSha needs before it can
 *    compute a merge base. Fetching a remote-tracking ref is the ordinary
 *    meaning of a fetch and is the same write `git fetch` would make on its
 *    own.
 * None of the three touch the working tree, the index, HEAD, a local
 * branch, a stash, or a config value. A dirty main checkout stays exactly
 * as dirty as it was.
 *
 * Install strategy per decision record 0008: symlinking node_modules from
 * the main checkout is structurally broken under bun's isolated linker and
 * is never performed. `auto` and `install` both run
 * `bun install --frozen-lockfile` in the worktree (about 0.1 s warm); a
 * frozen-install failure surfaces as a loud error, never a mutated install.
 */

/**
 * PR numbers and branch names arrive from `gh pr view` on a repo monad did
 * not write, so they are untrusted input to a git command line. git treats
 * a leading dash as an option, and options such as --upload-pack turn a
 * fetch into arbitrary command execution on this machine. Validate both
 * before they reach argv rather than trusting the caller.
 */
function assertPrNumber(number: number): string {
  const digits = String(number);
  if (!/^[1-9][0-9]{0,8}$/.test(digits)) {
    throw new Error(`not a PR number: ${digits}`);
  }
  return digits;
}

/** Conservative git ref name: no leading dash, no option or path traversal. */
function assertRefName(name: string, what: string): string {
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,254}$/.test(name) || name.includes("..")) {
    throw new Error(`${what} is not a valid git ref name: ${name}`);
  }
  return name;
}

/** Overrides the bun binary the installer runs; tests point it at a script. */
export const MONAD_BUN_BIN_ENV = "MONAD_BUN_BIN";

/**
 * The installer's command line: MONAD_BUN_BIN if set, else `bun`. A value
 * naming an existing file is that one path, spaces and all. Anything else is
 * split on whitespace like MONAD_BACKEND_CMD, so it can be a command such as
 * `<bun> <fake-bun.ts>`, which runs on every OS where a shell script does
 * not.
 */
export function bunCommand(env: Record<string, string | undefined> = process.env): string[] {
  const override = env[MONAD_BUN_BIN_ENV]?.trim();
  if (!override) {
    return ["bun"];
  }
  return existsSync(override) ? [override] : override.split(/\s+/);
}

export type InstallStrategy = "auto" | "symlink" | "install" | "none";

/** What actually happened; "symlink" is never performed (decision 0008). */
export type PerformedInstallStrategy = "install" | "none";

export interface InstallResult {
  installStrategy: PerformedInstallStrategy;
  /** Wall-clock milliseconds spent installing; 0 when skipped. */
  installMs: number;
  /** Non-fatal notes, e.g. the decision 0008 downgrade of "symlink". */
  warnings: string[];
}

/**
 * Payload shape of the worktree_ready event the review playbook appends
 * (stage 3). Kept here so the playbook and its tests share one contract.
 */
export interface WorktreeReadyPayload {
  path: string;
  installStrategy: PerformedInstallStrategy;
  installMs: number;
  /** The session's trust level, so the transcript says why install was skipped. */
  trust?: TrustLevel;
  /** Non-fatal notes from the install decision. */
  warnings?: string[];
}

// What every git command of monad's own carries (decision record 0009).
// Defined in packages/checks, the lowest package that runs git.
export { NO_LAZY_FETCH, NO_REMOTE, SAFE_GIT_ARGS, safeGitEnv };
// The git those need, which untrusted work checks for first, and what tests
// answer for its version.
export { requireUntrustedGit, setGitVersion };

/**
 * A git that has to reach no remote: it gets none (NO_REMOTE), and is killed
 * past `timeout` and once `signal` is aborted. A repository can hold a pipe
 * where git looks for a file, and git waits for good on one.
 */
interface LocalGit {
  /** In milliseconds. CHECKOUT_LIMIT_MS by default, or MONAD_CHECKOUT_LIMIT_MS, for tests. */
  timeout?: number;
  /** Ends the wait at once, also where a kill does not end that git, on a network drive that is gone say. */
  signal?: AbortSignal;
  /** It may fetch an object that the repository misses, within its limit. */
  mayFetch?: boolean;
}

/** How long git may take to write or remove all files of a copy, or to look at each: a large one on a slow disk needs minutes. */
const CHECKOUT_LIMIT_MS = 10 * 60_000;
/** The same where it handles no file of the repository's, as for a git that only answers (packages/checks). */
const BOOKKEEPING_LIMIT_MS = 10_000;

/**
 * Runs one of monad's own git commands, for a trusted and an untrusted
 * session alike: it is bookkeeping, which needs no hook or driver of the
 * user's and must run none of a pull request's (`git worktree add` and `git
 * checkout -b` both fire hooks). Only a trusted checkout passes `keepFilters`.
 * Without `local` it may fetch, and take as long as the network does.
 */
async function git(args: string[], cwd: string, keepFilters = false, local?: LocalGit): Promise<string> {
  const argv = [...SAFE_GIT_ARGS, ...args];
  const env = { ...process.env, ...(await safeGitEnv(cwd, process.env, { keepFilters, signal: local?.signal })), ...(local && !local.mayFetch && NO_REMOTE) };
  const timeout = local?.timeout ?? (Number(process.env.MONAD_CHECKOUT_LIMIT_MS) || CHECKOUT_LIMIT_MS);
  const ends = local && ({ timeout, signal: local.signal, killSignal: "SIGKILL" } as const);
  return await new Promise((resolvePromise, rejectPromise) => {
    execFile("git", argv, { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...ends }, (error, stdout, stderr) => {
      if (error) {
        rejectPromise(new Error(`git ${args.join(" ")} failed: ${String(stderr).trim() || String(error)}`, { cause: error }));
      } else {
        resolvePromise(stdout);
      }
    });
  });
}

async function tryGit(args: string[], cwd: string, local?: LocalGit): Promise<string | undefined> {
  try {
    return await git(args, cwd, false, local);
  } catch {
    return undefined;
  }
}

/**
 * Stable key for a repo's worktree directory: a short hash of the origin
 * URL, falling back to the resolved absolute path for repos with no origin.
 * Rejects when git cannot read the config.
 */
export async function repoKey(repoRoot: string, signal?: AbortSignal): Promise<string> {
  const local = { timeout: BOOKKEEPING_LIMIT_MS, signal };
  const origin = await git(["config", "--get", "remote.origin.url"], repoRoot, false, local).catch((error: Error) => {
    if ((error.cause as { code?: unknown } | undefined)?.code !== 1) {
      throw error;
    }
    return ""; // The config names none.
  });
  const source = origin.trim() || resolve(repoRoot);
  return createHash("sha256").update(source).digest("hex").slice(0, 12);
}

/**
 * Root directory holding every monad worktree ($MONAD_HOME/worktrees).
 * `path` is monadStateDir's.
 */
export function worktreesRoot(
  env: Record<string, string | undefined> = process.env,
  path: PathFlavor = nodePath,
): string {
  return path.join(monadStateDir(env, path), "worktrees");
}

export interface CreateWorktreeInput {
  repoRoot: string;
  /** The commit to check out; the worktree is always detached, never a branch. */
  sha: string;
  sessionId: string;
  /**
   * Whose code `sha` is (decision record 0009). Any level but "trusted", an
   * absent one included, checks the files out as git stores them, with none of
   * the user's filter drivers: a Git LFS file stays its pointer.
   */
  trust?: TrustLevel;
  env?: Record<string, string | undefined>;
}

/**
 * Creates the session's detached worktree at
 * $MONAD_HOME/worktrees/<repoKey>/<sessionId>. Fails loudly if the path is
 * already occupied (session ids are unique; a leftover means a gc bug).
 */
export async function createWorktree(input: CreateWorktreeInput): Promise<{ path: string }> {
  const key = await repoKey(input.repoRoot);
  const path = join(worktreesRoot(input.env), key, input.sessionId);
  if (existsSync(path)) {
    throw new Error(`worktree path already exists: ${path}`);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const add = ["worktree", "add", "--detach", path, input.sha];
  await git(add, input.repoRoot, input.trust === "trusted");
  return { path };
}

/**
 * Removes a worktree through git so the main repo's bookkeeping stays clean;
 * falls back to deleting the directory plus `git worktree prune` when git
 * refuses (already-broken registration, dirty tree in a force removal).
 */
export async function removeWorktree(input: { repoRoot: string; path: string }): Promise<void> {
  const removed = await tryGit(["worktree", "remove", "--force", input.path], input.repoRoot, {});
  if (removed === undefined) {
    await rm(input.path, { recursive: true, force: true });
    await tryGit(["worktree", "prune"], input.repoRoot, {});
  }
}

/**
 * Materializes a PR head as the namespaced ref refs/monad/pr/<n> and returns
 * its sha. The refspec is forced so a re-review after the PR was force
 * pushed updates the ref instead of failing non-fast-forward.
 */
export async function fetchPullRequestHead(input: {
  repoRoot: string;
  number: number;
}): Promise<{ headSha: string; ref: string }> {
  const number = assertPrNumber(input.number);
  const ref = `refs/monad/pr/${number}`;
  await git(["fetch", "origin", `+refs/pull/${number}/head:${ref}`], input.repoRoot);
  const headSha = (await git(["rev-parse", ref], input.repoRoot)).trim();
  return { headSha, ref };
}

/**
 * The merge base of a PR against its base branch: fetch the base ref from
 * origin, then merge-base origin/<baseRef> with the head sha. The fetch
 * updates refs/remotes/origin/<baseRef> in the main repo (item 3 of the
 * write list at the top of this file); no local branch and no working tree
 * is touched.
 */
export async function resolveBaseSha(input: {
  repoRoot: string;
  baseRef: string;
  headSha: string;
}): Promise<{ baseSha: string }> {
  const baseRef = assertRefName(input.baseRef, "base ref");
  await git(["fetch", "origin", baseRef], input.repoRoot);
  const baseSha = (
    await git(["merge-base", `origin/${baseRef}`, input.headSha], input.repoRoot)
  ).trim();
  return { baseSha };
}

/**
 * One file as it exists at a git ref, or undefined when it cannot be read
 * there. This is how a decision reads a file the worktree also contains
 * without letting the worktree answer: `git show <ref>:<path>` reads the
 * committed object, not the working copy (decision record 0009).
 *
 * Undefined covers both "the commit has no such file" and "git could not
 * answer", deliberately: every caller treats an unreadable file as the empty,
 * most restrictive input, so a failure here can only narrow permissions. It is
 * also what comes of a git that `signal` ended. A caller that keeps what it
 * gets looks at the signal first.
 */
export async function readFileAtRef(
  cwd: string,
  ref: string,
  path: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,254}$/.test(ref) || ref.includes("..")) {
    return undefined;
  }
  return await tryGit(["show", `${ref}:${path}`], cwd, { signal, mayFetch: true });
}

export interface InstallWorktreeDepsInput {
  /** The worktree path dependencies are installed into. */
  path: string;
  /** From review.install config. Default "auto". */
  strategy?: InstallStrategy;
  env?: Record<string, string | undefined>;
  /**
   * Whose code the worktree holds (decision record 0009). Installing runs
   * the tree's own lifecycle scripts, so an untrusted worktree is never
   * installed unless a human asked for it. Absent means trusted, the M2
   * behavior: this is a library entry point whose caller chose the path.
   * Default deny lives at the session boundary, where the review playbook
   * resolves an absent trust level to untrusted before calling in.
   */
  trust?: TrustLevel;
  /** --install: a human overriding the untrusted default, knowingly. */
  force?: boolean;
}

/** Printed when an untrusted worktree is left uninstalled. */
export const UNTRUSTED_INSTALL_SKIPPED =
  "untrusted PR: dependencies were not installed, so lint and typecheck are limited to what " +
  "runs without node_modules";

/** Printed when --install overrides that. */
export const UNTRUSTED_INSTALL_FORCED =
  "--install on an untrusted PR: bun install runs this PR's own lifecycle scripts " +
  "(preinstall, postinstall) on this machine";

/**
 * Applies the install strategy to a fresh worktree, per decision 0008:
 * - `auto` and `install`: always `bun install --frozen-lockfile` in the
 *   worktree. No symlink fast path exists, even with byte-identical
 *   lockfiles (root-only symlinks break bun's isolated linker and can make
 *   dependents resolve the MAIN checkout's sources).
 * - `symlink` (from config): warns citing decision 0008 and installs.
 * - `none`: skips; dependent checks report skipped.
 * - Non-JS repos (no package.json): none is implied.
 * - An untrusted worktree (decision record 0009): none, whatever the
 *   strategy says, unless `force` (the --install flag) is set. Installing
 *   executes the tree's own lifecycle scripts, which is a code-execution
 *   decision, not a performance one.
 * A frozen-install failure throws with the installer output; it must never
 * degrade into a lockfile-mutating install.
 */
export async function installWorktreeDeps(input: InstallWorktreeDepsInput): Promise<InstallResult> {
  const env = input.env ?? process.env;
  const strategy = input.strategy ?? "auto";
  const trust: TrustLevel = input.trust ?? "trusted";
  const warnings: string[] = [];

  if (!existsSync(join(input.path, "package.json"))) {
    return { installStrategy: "none", installMs: 0, warnings };
  }
  if (strategy === "none") {
    return { installStrategy: "none", installMs: 0, warnings };
  }
  if (trust === "untrusted") {
    if (!input.force) {
      return { installStrategy: "none", installMs: 0, warnings: [UNTRUSTED_INSTALL_SKIPPED] };
    }
    warnings.push(UNTRUSTED_INSTALL_FORCED);
  }
  if (strategy === "symlink") {
    warnings.push(
      'review.install "symlink" is not supported (decision 0008: root-only node_modules ' +
        "symlinks break bun's isolated linker and can resolve the main checkout's sources); " +
        "running bun install --frozen-lockfile instead",
    );
  }

  const [bunBin = "bun", ...bunArgs] = bunCommand(env);
  const startedAt = performance.now();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    execFile(
      bunBin,
      [...bunArgs, "install", "--frozen-lockfile"],
      { cwd: input.path, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(
            new Error(
              [
                `bun install --frozen-lockfile failed in ${input.path}; the worktree's`,
                "lockfile does not match its manifest (or the installer broke) and monad",
                "will not fall back to a lockfile-mutating install:",
                String(stderr).trim() || String(stdout).trim(),
              ].join(" "),
            ),
          );
        } else {
          resolvePromise();
        }
      },
    );
  });
  const installMs = Math.round(performance.now() - startedAt);
  return { installStrategy: "install", installMs, warnings };
}

/** monad/fix/pr-<n>-<shortsha>: the branch fix mode commits on. */
export function fixBranchName(pr: { number: number; headSha: string }): string {
  return `monad/fix/pr-${pr.number}-${pr.headSha.slice(0, 7)}`;
}

/**
 * Lazily puts a detached fix worktree on its branch. Review worktrees are
 * detached on purpose; the branch appears on the FIRST granted edit of a fix
 * session, at the current HEAD, so an untouched review leaves no branch
 * behind. Idempotent: an already-attached HEAD (this branch or any other) is
 * left alone.
 */
export async function ensureFixBranch(input: {
  worktreePath: string;
  branchName: string;
}): Promise<{ created: boolean }> {
  const attached = await tryGit(["symbolic-ref", "--quiet", "HEAD"], input.worktreePath);
  if (attached !== undefined) {
    return { created: false };
  }
  await git(["checkout", "-b", input.branchName], input.worktreePath);
  return { created: true };
}

/** A branch name's part from a title: plain lower-case words of letters and digits, at most 40 characters. */
export function branchSlug(title: string): string {
  const words = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  let slug = "";
  for (const word of words) {
    const next = slug === "" ? word : `${slug}-${word}`;
    if (next.length > 40) {
      break;
    }
    slug = next;
  }
  return slug === "" ? (words[0]?.slice(0, 40) ?? "") : slug;
}

/** monad/<short name>-<six hex digits of the session id>: the branch of a session's own copy of a folder. */
export function copyBranchName(title: string, sessionId: string): string {
  const tail = sessionId.replaceAll("-", "").slice(-6);
  return `monad/${branchSlug(title) || "session"}-${tail}`;
}

/** Where monadd makes the folder of a plain chat: a directory of its own under the worktrees root. */
export function chatFolder(sessionId: string, env: Record<string, string | undefined> = process.env): string {
  return join(worktreesRoot(env), "chat", sessionId);
}

/** Why a session has no copy of its own: its folder's branch has no commit with which one could begin. */
export class NoCommitError extends Error {}

/** How a git ended by itself. Undefined where it was killed, or did not start. */
const exitCode = (error: unknown): number | undefined => {
  const { code } = ((error as Error).cause ?? {}) as { code?: unknown };
  return typeof code === "number" ? code : undefined;
};

/**
 * Whether the branch that a registered folder is on has no commit yet. False where git does not say. The commit itself is
 * not looked at: a repository can say that it has its objects elsewhere, and name the program that gets them.
 */
export async function lacksCommit(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await git(["rev-parse", "--verify", "--quiet", "HEAD"], repoRoot, false, { timeout: BOOKKEEPING_LIMIT_MS, signal });
    return false;
  } catch (error) {
    return exitCode(error) === 1; // 128 for what is no repository, or one that git cannot read.
  }
}

/**
 * A session's own copy of a registered folder (decision record 0014): a new git worktree on a new branch
 * `monad/<short name>-<id>` at the folder's current HEAD, at $MONAD_HOME/worktrees/<repoKey>/<sessionId>, made
 * with monad's own git (no hook, no fsmonitor, no filter or driver of the repository or the user runs: the files
 * are checked out as git stores them) and with no install. Nothing is fetched for it, so it fails where the
 * repository misses a file of that commit. Each git has a limit (LocalGit), and `signal` ends the one that runs.
 * Rejects with NoCommitError where there is none yet.
 *
 * The files are written by a git of their own, not by `git worktree add`: that one starts another git for them, which
 * a kill would leave behind, and with none to write it has no reason to take long.
 */
export async function createOwnCopy(input: {
  repoRoot: string;
  sessionId: string;
  title: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}): Promise<{ path: string; branch: string }> {
  const { repoRoot, signal } = input;
  const key = await repoKey(repoRoot, signal);
  const path = join(worktreesRoot(input.env), key, input.sessionId);
  if (existsSync(path)) {
    throw new Error(`worktree path already exists: ${path}`);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const branch = copyBranchName(input.title, input.sessionId);
  try {
    await git(["worktree", "add", "--no-checkout", "-b", branch, path, "HEAD"], repoRoot, false, { timeout: BOOKKEEPING_LIMIT_MS, signal });
    await git(["reset", "--hard", "--quiet", "--no-recurse-submodules"], path, false, { signal });
  } catch (error) {
    // Where the first git was ended before it made anything, the next one would only wait for the same file.
    if (existsSync(path)) {
      await discardOwnCopy({ repoRoot, path, branch });
    } else if (exitCode(error) !== undefined && (await lacksCommit(repoRoot, signal))) {
      throw new NoCommitError("the folder's branch has no commit yet", { cause: error });
    }
    throw error;
  }
  return { path, branch };
}

/** Takes back a copy that no session ever used (its start was refused on the way): the worktree and its branch. */
export async function discardOwnCopy(input: { repoRoot: string; path: string; branch: string }): Promise<void> {
  await removeWorktree({ repoRoot: input.repoRoot, path: input.path });
  await tryGit(["branch", "-D", input.branch], input.repoRoot, { timeout: BOOKKEEPING_LIMIT_MS });
}

/**
 * Removes a session's own copy only when it holds no work: nothing uncommitted, nothing untracked and no file the
 * repository ignores (`git worktree remove` without force refuses the first two, but deletes the last), by monad's
 * own git, and then through `git worktree remove` without force. Its branch stays. Also kept: one with commits that
 * no branch or tag has (made on a detached HEAD), because they would go with it, and one with files that git was told
 * not to look at (skip-worktree, assume-unchanged), because the status says nothing about those. Nothing is fetched to
 * find that out: a copy that git cannot judge without it is kept. False when it was kept.
 */
async function removeCleanCopy(path: string, repoRoot: string): Promise<boolean> {
  const status = await tryGit(
    ["status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"],
    path,
    {},
  );
  if (status === undefined || status.trim() !== "") {
    return false;
  }
  const onlyHere = await tryGit(["rev-list", "-n", "1", "HEAD", "--not", "--branches", "--tags", "--remotes"], path, {});
  if (onlyHere === undefined || onlyHere.trim() !== "") {
    return false;
  }
  const files = await tryGit(["ls-files", "-v"], path, {});
  if (files === undefined || files.split("\n").some((line) => line !== "" && !line.startsWith("H "))) {
    return false;
  }
  return (await tryGit(["worktree", "remove", path], repoRoot, {})) !== undefined;
}

/** Parses a worktree's .git file to find the main repo root, if possible. */
async function mainRepoRootOf(worktreePath: string): Promise<string | undefined> {
  try {
    const gitFile = (await readFile(join(worktreePath, ".git"), "utf8")).trim();
    const match = gitFile.match(/^gitdir:\s*(.+)$/m);
    const gitdir = match?.[1]?.trim();
    if (!gitdir) {
      return undefined;
    }
    // <repoRoot>/.git/worktrees/<name> is the registered layout.
    const marker = "/.git/worktrees/";
    const markerIdx = gitdir.indexOf(marker);
    if (markerIdx === -1) {
      return undefined;
    }
    return gitdir.slice(0, markerIdx) || undefined;
  } catch {
    return undefined;
  }
}

export interface GcWorktreesInput {
  /** Only worktrees at least this old (directory mtime) are removed. */
  olderThanDays: number;
  /**
   * Whether a session is closed. Only closed sessions' worktrees are ever
   * removed; event logs are never touched by gc.
   */
  isSessionClosed: (sessionId: string) => boolean;
  /**
   * Whether a session reviews a pull request: only its worktree is removed by force, as before. Every other one
   * (a session's own copy of a registered folder, decision record 0014) is removed only when it holds no
   * uncommitted or untracked work and no ignored file, and its branch stays. Absent: none is a review's.
   */
  isReviewSession?: (sessionId: string) => boolean;
  env?: Record<string, string | undefined>;
}

/**
 * Removes worktrees belonging to closed sessions older than the cutoff.
 * Directory names under $MONAD_HOME/worktrees are <repoKey>/<sessionId>, so
 * the session id is recoverable without a database join here. The folders of
 * plain chats (`chat/<sessionId>`) are no worktrees and stay. A review's
 * worktree goes by force; any other only when it is clean (removeCleanCopy).
 */
export async function gcWorktrees(input: GcWorktreesInput): Promise<{ removed: string[] }> {
  const root = worktreesRoot(input.env);
  const removed: string[] = [];
  const cutoffMs = Date.now() - input.olderThanDays * 24 * 60 * 60 * 1000;
  let repoKeys: string[];
  try {
    repoKeys = await readdir(root);
  } catch {
    return { removed };
  }
  for (const key of repoKeys) {
    if (key === "chat") {
      continue;
    }
    const keyDir = join(root, key);
    let sessionIds: string[];
    try {
      sessionIds = await readdir(keyDir);
    } catch {
      continue;
    }
    for (const sessionId of sessionIds) {
      const path = join(keyDir, sessionId);
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(path)).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs > cutoffMs || !input.isSessionClosed(sessionId)) {
        continue;
      }
      const repoRoot = await mainRepoRootOf(path);
      if (input.isReviewSession?.(sessionId) !== true) {
        if (repoRoot !== undefined && (await removeCleanCopy(path, repoRoot))) {
          removed.push(path);
        }
        continue;
      }
      if (repoRoot !== undefined) {
        await removeWorktree({ repoRoot, path });
      } else {
        await rm(path, { recursive: true, force: true });
      }
      removed.push(path);
    }
    // Tidy an emptied repoKey directory; failure (still occupied) is fine.
    await rmdir(keyDir).catch(() => {});
  }
  return { removed };
}
