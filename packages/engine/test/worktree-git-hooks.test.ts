import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TrustLevel } from "@aaroncx/protocol";
import {
  createWorktree,
  ensureFixBranch,
  fetchPullRequestHead,
  removeWorktree,
  resolveBaseSha,
  SAFE_GIT_ARGS,
} from "../src/worktree.ts";
import {
  defineConfigHooks,
  git,
  type HostileRepo,
  makeHostileRepo,
  PLANTED,
  RUNS_CONFIG_HOOKS,
} from "./fixtures/hostile-repo.ts";

/**
 * monad's own git commands run no hook, no fsmonitor, and never take a
 * directory of the worktree for a repository (decision record 0009): the
 * review of a pull request starts with `git worktree add`, before any trust
 * level or policy is consulted. Every test runs the raw git command first,
 * so a canary that stays silent under monad is known to be armed.
 */

let repo: HostileRepo;
let env: Record<string, string | undefined>;

beforeEach(() => {
  repo = makeHostileRepo();
  env = { MONAD_HOME: join(repo.root, "monad-home") };
});

afterEach(() => {
  repo.dispose();
});

/** A worktree of the pull request made with no hook running. */
function quietWorktree(name: string): string {
  const path = join(repo.root, name);
  const noHooks = `core.hooksPath=${join(repo.root, "none")}`;
  git(repo.main, "-c", noHooks, "worktree", "add", "-q", "--detach", path, repo.prSha);
  expect(repo.ran()).toEqual([]);
  return path;
}

describe.each([
  { where: "under a relative core.hooksPath", arm: () => {}, supported: true },
  { where: "named in the user's config", arm: defineConfigHooks, supported: RUNS_CONFIG_HOOKS },
])("a pull request's hooks $where", ({ arm, supported }) => {
  test.skipIf(!supported)("createWorktree runs none of them", async () => {
    arm(repo);
    git(repo.main, "worktree", "add", "-q", "--detach", join(repo.root, "raw"), repo.prSha);
    expect(repo.ran()).toEqual(
      expect.arrayContaining(["post-index-change", "reference-transaction"]),
    );

    const { path } = await createWorktree({
      repoRoot: repo.main,
      sha: repo.prSha,
      sessionId: "hooks",
      env,
    });
    expect(repo.ran()).toEqual([]);
    expect(git(path, "rev-parse", "HEAD")).toBe(repo.prSha);

    await removeWorktree({ repoRoot: repo.main, path });
    expect(repo.ran()).toEqual([]);
  });

  test.skipIf(!supported)("ensureFixBranch runs none of them", async () => {
    const raw = quietWorktree("raw");
    const worktreePath = quietWorktree("wt");
    arm(repo);
    git(raw, "checkout", "-b", "raw-branch");
    // post-index-change fires too when git also rewrites the index, which
    // depends on file times.
    expect(repo.ran()).toEqual(expect.arrayContaining(["post-checkout", "reference-transaction"]));

    const branchName = "monad/fix/pr-7-0000000";
    expect(await ensureFixBranch({ worktreePath, branchName })).toEqual({ created: true });
    expect(repo.ran()).toEqual([]);
    expect(git(worktreePath, "symbolic-ref", "--short", "HEAD")).toBe(branchName);
  });
});

test("a directory of the pull request built like a bare repository is not taken for one", async () => {
  const planted = join(quietWorktree("wt"), PLANTED);
  git(planted, "status");
  expect(repo.ran()).toEqual(["planted-fsmonitor"]);

  await expect(
    ensureFixBranch({ worktreePath: planted, branchName: "monad/fix/pr-7-0000000" }),
  ).rejects.toThrow("bare repository");
  expect(repo.ran()).toEqual([]);
});

// The user's own .git/info/attributes picks the filter here; the pull request's
// .gitattributes can too. Its command is a file of the tree being checked out.
test("createWorktree runs a filter driver for a trusted pull request only", async () => {
  git(repo.main, "config", "core.hooksPath", ".git/hooks");
  git(repo.main, "config", "filter.f.smudge", "sh .husky/_/post-checkout; tr a-z A-Z");
  git(repo.main, "config", "filter.f.required", "true");
  writeFileSync(join(repo.main, ".git", "info", "attributes"), "package.json filter=f\n");
  const create = async (sessionId: string, trust?: TrustLevel) => {
    const { path } = await createWorktree({
      repoRoot: repo.main,
      sha: repo.prSha,
      sessionId,
      env,
      trust,
    });
    return readFileSync(join(path, "package.json"), "utf8");
  };

  // What Git LFS needs: the content the filter makes, not what git stores.
  expect(await create("trusted", "trusted")).toContain('"UNDER-REVIEW"');
  expect(repo.ran()).toEqual(["post-checkout"]);

  expect(await create("untrusted", "untrusted")).toContain('"under-review"');
  expect(await create("unnamed")).toContain('"under-review"');
  expect(repo.ran()).toEqual([]);
});

// `git status` asks the fsmonitor and rewrites a stale index. None of the
// commands worktree.ts runs today was seen to ask it, so this runs git itself
// with monad's arguments.
test("git with SAFE_GIT_ARGS runs no fsmonitor named by a relative path", () => {
  const wt = quietWorktree("wt");
  // A pull request file stands in for the user's fsmonitor script.
  git(repo.main, "config", "core.fsmonitor", ".husky/_/reference-transaction");
  git(wt, "status");
  expect(repo.ran()).toContain("reference-transaction");
  git(wt, ...SAFE_GIT_ARGS, "status");
  expect(repo.ran()).toEqual([]);
});

test("the user's own hooks do not run on monad's bookkeeping either", async () => {
  // The same hooks, installed where git init puts them.
  const hooks = join(repo.main, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  cpSync(join(quietWorktree("wt"), ".husky", "_"), hooks, { recursive: true });
  git(repo.main, "config", "--unset", "core.hooksPath");
  git(repo.main, "remote", "add", "origin", repo.main);
  git(repo.main, "update-ref", "refs/pull/7/head", repo.prSha);
  expect(repo.ran()).toContain("reference-transaction");

  const { headSha } = await fetchPullRequestHead({ repoRoot: repo.main, number: 7 });
  expect(headSha).toBe(repo.prSha);
  const { baseSha } = await resolveBaseSha({ repoRoot: repo.main, baseRef: "main", headSha });
  expect(baseSha).toBe(repo.baseSha);
  const { path } = await createWorktree({
    repoRoot: repo.main,
    sha: headSha,
    sessionId: "own",
    env,
  });
  await ensureFixBranch({ worktreePath: path, branchName: "monad/fix/pr-7-0000000" });
  await removeWorktree({ repoRoot: repo.main, path });
  expect(repo.ran()).toEqual([]);
});
