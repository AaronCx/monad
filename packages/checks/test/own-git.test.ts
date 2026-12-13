import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defineConfigHooks,
  git,
  type HostileRepo,
  makeHostileRepo,
  PLANTED,
  RUNS_CONFIG_HOOKS,
} from "../../engine/test/fixtures/hostile-repo.ts";
import { runGit } from "../src/git/run";
import { commitsBetween, diffBetween, getStagedDiff, loadConfigAtRef } from "../src/index";
import type { ChangedFile } from "../src/types";

/**
 * The checks' own git commands run nothing the worktree or a pull request's
 * .gitattributes picks (decision record 0009): no hook, no fsmonitor, no
 * directory that only looks like a bare repository, no external diff and no
 * textconv driver. Every test runs the raw git command first, so a canary
 * that stays silent under monad is known to be armed.
 */

const ADDED = "export const added = 1;";

let repo: HostileRepo;
/** The canary log repo.ran() reads, as git's config parser and sh take it. */
let log: string;

beforeEach(() => {
  repo = makeHostileRepo();
  log = join(repo.root, "canaries.log").replaceAll("\\", "/");
});

afterEach(() => {
  repo.dispose();
});

/** The pull request checked out, with `app.ts` staged on top of it. */
function stagedWorktree(): string {
  const path = join(repo.root, "wt");
  const noHooks = ["-c", "core.hooksPath=.git/hooks"];
  git(repo.main, ...noHooks, "worktree", "add", "-q", "--detach", path, repo.prSha);
  writeFileSync(join(path, "app.ts"), `${ADDED}\n`);
  git(path, ...noHooks, "add", "app.ts");
  expect(repo.ran()).toEqual([]);
  return path;
}

function addedText(files: ChangedFile[], path: string): string[] | undefined {
  return files.find((f) => f.path === path)?.addedLines?.map((line) => line.text);
}

test("a staged diff runs no fsmonitor named by a relative path", async () => {
  const wt = stagedWorktree();
  // A pull request file stands in for the user's fsmonitor script. Once the
  // index carries git's fsmonitor data, every command that reads it asks.
  git(repo.main, "config", "core.fsmonitor", ".husky/_/reference-transaction");
  git(wt, "update-index", "--fsmonitor");
  repo.ran();
  git(wt, "diff", "--cached");
  expect(repo.ran()).toContain("reference-transaction");

  expect(addedText(await getStagedDiff(wt), "app.ts")).toEqual([ADDED]);
  expect(repo.ran()).toEqual([]);
});

test("a directory of the pull request built like a bare repository is not taken for one", async () => {
  const planted = join(stagedWorktree(), PLANTED);
  git(planted, "diff", "--cached");
  expect(repo.ran()).toEqual(["planted-fsmonitor"]);

  // `git diff` refuses in its own words: with no repository it wants two paths.
  await expect(getStagedDiff(planted)).rejects.toThrow("git diff failed");
  await expect(diffBetween(repo.baseSha, repo.prSha, planted)).rejects.toThrow("git diff failed");
  await expect(commitsBetween(repo.baseSha, repo.prSha, planted)).rejects.toThrow("bare repository");
  await expect(loadConfigAtRef(planted, repo.baseSha)).rejects.toThrow("bare repository");
  expect(repo.ran()).toEqual([]);
});

// None of the commands this package runs was seen to fire a hook, so this
// runs one that does through the helper all of them go through.
describe.each([
  { where: "under a relative core.hooksPath", arm: () => {}, supported: true },
  { where: "named in the user's config", arm: defineConfigHooks, supported: RUNS_CONFIG_HOOKS },
])("a hook $where", ({ arm, supported }) => {
  test.skipIf(!supported)("does not run", async () => {
    const wt = stagedWorktree();
    arm(repo);
    const addEntry = ["update-index", "--add", "--cacheinfo"];
    const blob = git(wt, "rev-parse", "HEAD:package.json");
    git(wt, ...addEntry, `100644,${blob},one.json`);
    expect(repo.ran()).toContain("post-index-change");

    await runGit([...addEntry, `100644,${blob},two.json`], wt);
    expect(repo.ran()).toEqual([]);
    expect(git(wt, "ls-files", "two.json")).toBe("two.json");
  });
});

describe("a diff driver", () => {
  /** Commits `.gitattributes` and `app.ts` in the user's checkout and stages one more line. */
  function driverRepo(): { base: string; head: string } {
    git(repo.main, "config", "core.hooksPath", ".git/hooks");
    const base = git(repo.main, "rev-parse", "HEAD");
    writeFileSync(join(repo.main, ".gitattributes"), "*.ts diff=hide\n");
    writeFileSync(join(repo.main, "app.ts"), `${ADDED}\n`);
    git(repo.main, "add", "-A");
    git(repo.main, "commit", "-q", "-m", "a pull request");
    writeFileSync(join(repo.main, "app.ts"), `${ADDED}\n${ADDED}\n`);
    git(repo.main, "add", "-A");
    expect(existsSync(log)).toBe(false);
    return { base, head: git(repo.main, "rev-parse", "HEAD") };
  }

  // git starts each through sh with the file names appended as arguments.
  test.each([
    ["the textconv of a driver .gitattributes names", "diff.hide.textconv", "wc -c"],
    ["the command of a driver .gitattributes names", "diff.hide.command", "true"],
    ["diff.external", "diff.external", "true"],
  ])("%s does not run, and cannot replace the patch", async (_what, key, command) => {
    const { base, head } = driverRepo();
    git(repo.main, "config", key, `echo driver >> '${log}'; ${command}`);
    expect(git(repo.main, "diff", base, head)).not.toContain(ADDED);
    expect(repo.ran()).toEqual(["driver"]);

    expect(addedText(await diffBetween(base, head, repo.main), "app.ts")).toEqual([ADDED]);
    expect(addedText(await getStagedDiff(repo.main), "app.ts")).toEqual([ADDED]);
    expect(repo.ran()).toEqual([]);
  });
});
