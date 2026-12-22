import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewPrInput } from "@aaroncx/protocol";
import { runReviewPlaybook } from "../src/playbooks/review.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * Trust is resolved for the pull request gh describes, while the playbook
 * fetches refs/pull/<n>/head from origin. In a fork's checkout origin is the
 * fork, and anyone can open its pull request with the same number as a
 * maintainer's pull request upstream (decision record 0009). So a review
 * goes on only when the head origin gives is the commit gh named: a commit id
 * names its content, and that content is what the trust was resolved for.
 *
 * The stranger's pull request carries a manifest, and the installer here is
 * a stand-in that leaves a canary whenever it runs, so the trusted review's
 * install shows whether the stranger's tree got that far.
 */

let root: string;
let repoRoot: string;
let maintainerSha: string;
let strangerSha: string;
let canary: string;
let installer: string;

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
  root = mkdtempSync(join(tmpdir(), "monad-review-head-"));
  canary = join(root, "installer-ran");
  // Run by the bun running these tests, so it works where a shell script does not.
  const fakeBun = join(root, "fake-bun.ts");
  writeFileSync(
    fakeBun,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(canary)}, process.cwd() + "\\n");\n`,
  );
  installer = `${process.execPath} ${fakeBun}`;

  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "base\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  // upstream#7: a maintainer's branch on the repository itself.
  git(seed, "checkout", "-q", "-b", "maintainer");
  writeFileSync(join(seed, "notes.txt"), "maintainer work\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "maintainer work");
  maintainerSha = git(seed, "rev-parse", "HEAD");
  // fork#7: anyone's, with a manifest whose install runs its scripts.
  git(seed, "checkout", "-q", "main");
  git(seed, "checkout", "-q", "-b", "stranger");
  writeFileSync(join(seed, "package.json"), '{ "name": "stranger", "scripts": { "preinstall": "x" } }\n');
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "stranger");
  strangerSha = git(seed, "rev-parse", "HEAD");
  git(seed, "checkout", "-q", "main");

  // The user's fork is origin, and its refs/pull/7/head is the stranger's.
  const fork = join(root, "fork.git");
  git(root, "clone", "-q", "--bare", seed, fork);
  git(fork, "update-ref", "refs/pull/7/head", strangerSha);
  repoRoot = join(root, "checkout");
  git(root, "clone", "-q", fork, repoRoot);
});

afterAll(async () => {
  await removeDir(root);
});

function upstreamPr(headSha: string): ReviewPrInput {
  return {
    repo: "upstream/proj",
    number: 7,
    url: "https://github.com/upstream/proj/pull/7",
    title: "maintainer work",
    headSha,
    baseRef: "main",
  };
}

/** The directories the installer ran in below the monad home named `home`. */
function installsIn(home: string): string[] {
  const lines = existsSync(canary) ? readFileSync(canary, "utf8").split("\n") : [];
  return lines.filter((line) => line.includes(home));
}

async function review(
  monadHome: string,
  headSha: string,
): Promise<{ error: unknown; store: SessionStore }> {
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
      pr: upstreamPr(headSha),
      // What resolveTrust answers for a maintainer's branch on the repository.
      trust: "trusted",
      env: { ...process.env, MONAD_HOME: monadHome, MONAD_BUN_BIN: installer },
    });
  } catch (caught) {
    error = caught;
  }
  return { error, store };
}

test("a trusted review whose origin head is not the one gh named stops before the worktree", async () => {
  const monadHome = join(root, "home-mismatch");
  const { error, store } = await review(monadHome, maintainerSha);

  expect(String(error)).toContain(maintainerSha);
  expect(String(error)).toContain(strangerSha);
  expect(String(error)).toContain("upstream/proj#7");
  expect(installsIn("home-mismatch")).toEqual([]);
  expect(store.list()).toEqual([]);
  const worktrees = join(monadHome, "worktrees");
  expect(existsSync(worktrees) ? readdirSync(worktrees) : []).toEqual([]);
  store.close();
});

test("the same review of the head gh named installs, so the canary above is armed", async () => {
  const { error, store } = await review(join(root, "home-match"), strangerSha);

  // It gets as far as the vendor, which this test does not have.
  expect(String(error)).toContain("no vendor in this test");
  expect(installsIn("home-match")).toHaveLength(1);
  expect(store.list().map((record) => [record.trust, record.head])).toEqual([["trusted", strangerSha]]);
  store.close();
});
