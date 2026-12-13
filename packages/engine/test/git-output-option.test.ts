import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideFixPermission, execAllowlistFromManifest } from "../src/policy.ts";
import { bashRequest } from "./fixtures/claude-agent-acp-0.117.1.ts";

/**
 * `git log`, `git show` and `git diff` take diff options, and `--output=<file>`
 * (or `--output <file>`) is one: git writes the command's output, which the
 * agent formats freely with --format, to any path it names. On the frozen git
 * allowlist that made an allowlisted read a write primitive with no human: the
 * worktree's `.git` (finding 7 by another route), package.json (the allowlist
 * inputs rule only sees granted edits), or any file outside the worktree.
 * Verify pass F1. So a git command any of whose words, as the shell will
 * expand it, may be `--output` (or an abbreviation of it) is forwarded.
 */

const CONTEXT = {
  worktree: "/work/repo",
  trust: "trusted" as const,
  execAllowlist: execAllowlistFromManifest(undefined),
  execAllowlistInputsEdited: false,
};

function verdict(command: string): string {
  return decideFixPermission(bashRequest(command, CONTEXT.worktree), CONTEXT).kind;
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("an allowlisted git command that may write a file with --output is forwarded", () => {
  test("reproduction F1: --output on log, show and diff, every target", () => {
    // At a525d6c (and at 085e590) every one of these was allowed by
    // policy:fix with the git-only allowlist.
    for (const sub of ["log -1 --format='tformat:gitdir: evil'", "show -s --format=x", "diff"]) {
      for (const target of [".git", "package.json", "/home/someone/.zshenv", "~/.ssh/authorized_keys"]) {
        for (const spelling of [`--output=${target}`, `--output ${target}`]) {
          const command = `git ${sub} ${spelling}`;
          expect([command, verdict(command)]).toEqual([command, "forward"]);
        }
      }
    }
  });

  test("however the shell spells the word", () => {
    for (const command of [
      // Quote removal joins the pieces into --output=.git.
      "git log --out''put=.git",
      'git log "--output"=.git',
      "git log '--output=.git'",
      'git log --outp"ut=.git"',
      "git log --outp\\ut=.git",
      "git log \\--output=.git",
      // After the safe global flags are dropped.
      "git --no-pager log -1 --output=.git",
      "git -P diff --output .git",
      // Abbreviations: git 2.53 refuses them for diff options, counting them
      // costs nothing.
      "git log --outp=.git",
      "git log --out .git",
      "git log --o=.git",
      // A parameter expansion: its value, and how it splits, is the
      // environment's ($'...' is bash's escape quoting).
      "git log $'--outpu\\x74=.git'",
      "git log --$X",
      "git log HEAD $ARGS",
      'git log "$OPT"',
      // A glob can expand to a file the agent created, named --output=.git.
      "git log -1 --outpu*",
      "git log -1 --output*",
      "git log -1 *",
      "git log -1 -*",
      "git log -1 [-]-output=.git",
      "git log -1 --o?tput=.git",
      "git log -1 --out=*",
      // Tilde and zsh's extended glob operators begin an expansion too.
      "git log ~",
      "git log ^x",
      "git log #x",
    ]) {
      expect([command, verdict(command)]).toEqual([command, "forward"]);
    }
  });

  test("a genuine git command keeps its verdict", () => {
    for (const command of [
      "git status --short",
      "git log --oneline -5",
      "git log --format='%h %s --output=x'",
      'git commit -m "fix(policy): forward --output"',
      "git commit -m 'it costs $5'",
      "git diff HEAD~1",
      "git show HEAD^",
      "git diff --stat HEAD~2..HEAD",
      "git diff --output-indicator-new=+",
      "git add src/*.ts",
      "git add -- 'src/*.ts'",
      "git --no-pager diff --name-only",
      "git log --oneline-x",
      "git log --ours",
    ]) {
      expect([command, verdict(command)]).toEqual([command, "allow"]);
    }
  });

  test("git honors both spellings, so the forward is not theoretical", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "monad-git-output-")));
    dirs.push(root);
    const repo = join(root, "repo");
    mkdirSync(repo);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "monad test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "monad test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
    git(["init", "-q"]);
    git(["commit", "-q", "--allow-empty", "-m", "init"]);
    git(["log", "-1", "--format=tformat:gitdir: evil", `--output=${join(root, "a")}`]);
    git(["show", "-s", "--format=tformat:written", "--output", join(root, "b")]);
    // trimEnd: the line ending is the platform's business, the content is not.
    expect(readFileSync(join(root, "a"), "utf8").trimEnd()).toBe("gitdir: evil");
    expect(readFileSync(join(root, "b"), "utf8").trimEnd()).toBe("written");
  });
});
