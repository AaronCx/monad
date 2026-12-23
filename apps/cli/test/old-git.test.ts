import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/**
 * monad on a machine whose git is too old for untrusted work: the git first on
 * PATH says it is 2.34.1, Ubuntu 22.04's, and passes every other command to
 * the real one. Below 2.38 git ignores settings monad relies on to keep a
 * pull request's code from running (docs/architecture.md), so an untrusted
 * checks run does not start, and a plain one runs as before.
 */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_GIT = fileURLToPath(new URL("./fixtures/fake-git.ts", import.meta.url));
const REAL_GIT = Bun.which("git") ?? "git";
/** Windows spells it Path, and a second key of another case would be a second variable. */
const PATH_KEY = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

let root: string;
let repo: string;
let bin: string;
let log: string;

function git(...args: string[]): void {
  execFileSync(REAL_GIT, args, {
    cwd: repo,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "monad test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "monad test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "monad-old-git-"));
  bin = join(root, "bin");
  log = join(root, "git-calls.jsonl");
  // An executable, so execFile finds it on every OS (git.exe on Windows).
  const build = Bun.spawnSync([process.execPath, "build", "--compile", FAKE_GIT, "--outfile", join(bin, "git")]);
  expect([build.exitCode, build.exitCode === 0 ? "" : build.stderr.toString()]).toEqual([0, ""]);

  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "feature");
}, 60_000);

afterAll(async () => {
  // Windows can hold the program that was just built and run for a moment longer.
  await removeDir(root);
});

/** `monad checks` of feature against main, with the old git first on PATH, and the git commands it ran. */
function checks(...args: string[]) {
  rmSync(log, { force: true });
  const run = Bun.spawnSync([process.execPath, CLI_MAIN, "checks", "--base", "main", "--only", "secrets", ...args], {
    cwd: repo,
    env: {
      ...process.env,
      [PATH_KEY]: `${bin}${delimiter}${process.env[PATH_KEY] ?? ""}`,
      FAKE_GIT_LOG: log,
      FAKE_GIT_REAL: REAL_GIT,
      FAKE_GIT_VERSION: "2.34.1",
    },
  });
  const calls = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
    : [];
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString(), calls };
}

test("monad checks --untrusted refuses before it runs any other git", () => {
  const { code, stdout, stderr, calls } = checks("--untrusted");
  expect([code, stdout]).toEqual([1, ""]);
  expect(stderr).toContain("monad: untrusted code needs git 2.38 or later, and this is git 2.34.1");
  expect(calls).toEqual([["--version"]]);
}, 30_000);

test("plain monad checks runs on the same git", () => {
  const { code, stdout, stderr, calls } = checks();
  expect([code, stderr]).toEqual([0, ""]);
  expect(stdout).toContain("secrets");
  // Its git commands went through the old git, and none asked its version.
  expect(calls.length).toBeGreaterThan(1);
  expect(calls).not.toContainEqual(["--version"]);
}, 30_000);
