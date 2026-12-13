import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  git,
  type HostileRepo,
  makeHostileRepo,
  PLANTED,
} from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { repoRootOf } from "../src/review.ts";

let repo: HostileRepo;

beforeEach(() => {
  repo = makeHostileRepo();
});

afterEach(() => {
  repo.dispose();
});

test("repoRootOf is the checkout the directory is in", async () => {
  expect(realpathSync.native(await repoRootOf(repo.main))).toBe(repo.main);
  await expect(repoRootOf(repo.root)).rejects.toThrow("is not inside a git repository");
});

test("repoRootOf does not let a planted bare repository name the repo root", async () => {
  // `monad review` run below a checked-out pull request: the planted config's
  // core.worktree would choose the directory worktrees are created from.
  git(repo.main, "-c", "core.hooksPath=.git/hooks", "checkout", "-q", "--detach", repo.prSha);
  const planted = join(repo.main, PLANTED);
  git(planted, "config", "--file", "config", "core.worktree", repo.root);
  expect(realpathSync.native(git(planted, "rev-parse", "--show-toplevel"))).toBe(repo.root);

  await expect(repoRootOf(planted)).rejects.toThrow("is not inside a git repository");
});
