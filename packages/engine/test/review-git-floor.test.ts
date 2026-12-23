import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGitVersion } from "@aaroncx/checks";
import type { TrustLevel } from "@aaroncx/protocol";
import { runReviewPlaybook } from "../src/playbooks/review.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * Below git 2.38 the settings that keep git from running what a checkout
 * supplies do not hold (docs/architecture.md): `git worktree add` of a pull
 * request would run its code through a filter of the user's. So an untrusted
 * review does not start there, before any git of its own, and a trusted one
 * runs as before. setGitVersion stands in for `git --version`.
 */

let root: string;
let repoRoot: string;
let headSha: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "monad test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "monad test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "monad-review-git-floor-"));
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "base\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  git(seed, "checkout", "-q", "-b", "pr");
  writeFileSync(join(seed, "notes.txt"), "work\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "work");
  headSha = git(seed, "rev-parse", "HEAD");
  git(seed, "checkout", "-q", "main");
  const origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", seed, origin);
  git(origin, "update-ref", "refs/pull/7/head", headSha);
  repoRoot = join(root, "checkout");
  git(root, "clone", "-q", origin, repoRoot);
});

afterAll(async () => {
  await removeDir(root);
});

beforeEach(() => {
  setGitVersion("2.34.1");
});

afterEach(() => {
  setGitVersion(undefined);
});

async function review(trust: TrustLevel) {
  const monadHome = join(root, `home-${trust}`);
  const store = new SessionStore({ dbPath: ":memory:" });
  const manager = new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no vendor in this test");
    },
  });
  let error: unknown;
  try {
    await runReviewPlaybook(manager, {
      repoRoot,
      pr: {
        repo: "example/proj",
        number: 7,
        url: "https://github.com/example/proj/pull/7",
        title: "work",
        headSha,
        baseRef: "main",
      },
      trust,
      noInstall: true,
      env: { ...process.env, MONAD_HOME: monadHome },
    });
  } catch (caught) {
    error = caught;
  }
  const sessions = store.list().map((record) => record.trust);
  store.close();
  const worktrees = join(monadHome, "worktrees");
  return { error: String(error), sessions, worktrees: existsSync(worktrees) ? readdirSync(worktrees) : [] };
}

test("an untrusted review does not start, and fetches nothing", async () => {
  const { error, sessions, worktrees } = await review("untrusted");
  expect(error).toContain("untrusted code needs git 2.38 or later, and this is git 2.34.1");
  expect([sessions, worktrees]).toEqual([[], []]);
  expect(git(repoRoot, "for-each-ref", "refs/monad")).toBe("");
});

test("a trusted review runs on the same git, as far as the vendor", async () => {
  const { error, sessions, worktrees } = await review("trusted");
  expect(error).toContain("no vendor in this test");
  expect([sessions, worktrees.length]).toEqual([["trusted"], 1]);
});
