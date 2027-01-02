import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSecrets } from "../src/checks/secrets";
import { commitsBetween, diffBetween, getStagedDiff } from "../src/index";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * monad parses what `git diff` prints, so it must be the same diff whatever
 * the user's git config says: one printed another way has no patch monad
 * recognizes, every changed file is then scanned whole, and the pre-commit
 * hook of docs/checks.md rejects a commit for a line that was there before.
 */

const OLD_SECRET = 'export const api_key = "synthetic-fixture-credential-000";';

/** Sixty lines, every fifth one blank, the first a secret. */
const LINES = Array.from({ length: 60 }, (_, i) =>
  i === 0 ? OLD_SECRET : i % 5 === 4 ? "" : `export const v${i + 1} = ${i};`,
);
const text = (lines: string[]) => `${lines.join("\n")}\n`;
/** LINES with the lines at `edits` changed. */
const edited = (...edits: number[]) =>
  text(LINES.map((line, i) => (edits.includes(i) ? `${line} // changed` : line)));

let dir: string;
/** Where the diffs run: below the top, for diff.relative. */
let cwd: string;
let base: string;
let head: string;

function git(...args: string[]): string {
  return gitWithInput("", ...args);
}

function gitWithInput(input: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    input,
    // Jobs on GitHub's machines hung twice in a git that a test waits for, and nobody knows why. With a limit the test is red by its name.
    timeout: 60_000,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();
}

/** Commits what is on disk, with a submodule `sub` at a commit of its own. */
function commit(submodule: string): string {
  git("add", "-A");
  git("update-index", "--add", "--cacheinfo", `160000,${submodule.repeat(40)},sub`);
  git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-diff-settings-"));
  cwd = join(dir, "src");
  mkdirSync(cwd);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.ts"), text(LINES));
  writeFileSync(join(dir, "old.ts"), text([...LINES].reverse()));
  // One list where diff algorithms disagree, and one where heuristics do.
  writeFileSync(join(dir, "list.ts"), text([..."cbcbda"]));
  writeFileSync(join(dir, "calls.ts"), text(["  {", "    a", "  },", "  {", "    b", "  },"]));
  base = commit("1");
  git("checkout", "-q", "-b", "pr");
  writeFileSync(join(dir, "a.ts"), edited(20, 40));
  writeFileSync(join(cwd, "copy.ts"), text(LINES));
  renameSync(join(dir, "old.ts"), join(dir, "new.ts"));
  writeFileSync(join(dir, "list.ts"), text([..."acbcdc"]));
  writeFileSync(
    join(dir, "calls.ts"),
    text(["  {", "    a", "  },", "  {", "    c", "  },", "  {", "    b", "  },"]),
  );
  // The pull request's own say about its submodule.
  writeFileSync(join(dir, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
  head = commit("2");
});

afterAll(async () => {
  await removeDir(dir);
});

const SETTINGS: Array<[key: string, value: string]> = [
  ["diff.noprefix", "true"],
  ["diff.mnemonicPrefix", "true"],
  ["diff.srcPrefix", "old/"],
  ["diff.dstPrefix", "new/"],
  ["color.ui", "always"],
  ["color.diff", "always"],
  ["diff.context", "25"],
  ["diff.interHunkContext", "20"],
  ["diff.renames", "false"],
  ["diff.renames", "copies"],
  ["diff.relative", "true"],
  ["diff.algorithm", "patience"],
  ["diff.indentHeuristic", "false"],
  ["diff.submodule", "log"],
  ["diff.ignoreSubmodules", "all"],
  ["diff.suppressBlankEmpty", "true"],
];

test("the fixture's diff is what git prints by default", async () => {
  const files = await diffBetween(base, head, cwd);
  expect(files.map((f) => [f.path, f.status])).toEqual([
    [".gitmodules", "added"],
    ["a.ts", "modified"],
    ["calls.ts", "modified"],
    ["list.ts", "modified"],
    ["new.ts", "renamed"],
    ["src/copy.ts", "added"],
    ["sub", "modified"],
  ]);
  const changed = files.find((f) => f.path === "a.ts");
  expect(changed?.addedLines?.map((line) => line.lineNo)).toEqual([21, 41]);
  expect(changed?.patch).toContain("@@ -18,7 +18,7 @@");
  // The secret is new in the copy alone.
  const { details } = await checkSecrets(files, { enabled: true, severity: "fail" });
  expect((details.findings as Array<{ file: string }>).map((f) => f.file)).toEqual(["src/copy.ts"]);
});

test.each(SETTINGS)("with %s=%s it is the same diff", async (key, value) => {
  const between = await diffBetween(base, head, cwd);
  git("reset", "-q", "--soft", base);
  try {
    const staged = await getStagedDiff(cwd);
    expect(staged).toEqual(between);
    git("config", key, value);
    expect(await diffBetween(base, head, cwd)).toEqual(between);
    expect(await getStagedDiff(cwd)).toEqual(staged);
  } finally {
    git("config", "--unset-all", key);
    git("reset", "-q", "--soft", head);
  }
});

test("with GIT_DIFF_OPTS in the environment it is the same diff", async () => {
  const between = await diffBetween(base, head, cwd);
  process.env.GIT_DIFF_OPTS = "--unified=25";
  try {
    expect(await diffBetween(base, head, cwd)).toEqual(between);
  } finally {
    process.env.GIT_DIFF_OPTS = "";
  }
});

// git checks each signature and prints what it found between the commits.
test("with log.showSignature=true a signed commit is one commit", async () => {
  const signed = git("cat-file", "commit", head).replace(
    "\n\n",
    "\ngpgsig -----BEGIN SSH SIGNATURE-----\n AA\n -----END SSH SIGNATURE-----\n\n",
  );
  const sha = gitWithInput(`${signed}\n`, "hash-object", "-t", "commit", "-w", "--stdin");
  git("config", "log.showSignature", "true");
  try {
    expect(git("log", "--format=%H", `${base}..${sha}`)).not.toBe(sha);
    expect((await commitsBetween(base, sha, cwd)).map((c) => c.sha)).toEqual([sha]);
  } finally {
    git("config", "--unset", "log.showSignature");
  }
});
