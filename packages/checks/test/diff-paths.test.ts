import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSecrets } from "../src/checks/secrets";
import { diffBetween } from "../src/index";
import type { SecretCheckConfig } from "../src/types";

/**
 * File names in real git diffs. Every file a pull request adds or changes
 * gets its own patch and its own content, whatever its name, so its added
 * lines are what the scanners read.
 */

const SECRET_LINE = 'export const api_key = "synthetic-fixture-credential-000";';
const config: SecretCheckConfig = { enabled: true, severity: "fail" };

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** A repo with `base` committed, then `change` applied and committed. */
function repo(
  base: Record<string, string>,
  change: (dir: string) => void,
): { dir: string; baseSha: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "monad-diff-paths-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, { "README.md": "base\n", ...base });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  change(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "head");
  return { dir, baseSha, headSha: git(dir, "rev-parse", "HEAD") };
}

async function secretFindings(dir: string, baseSha: string, headSha: string): Promise<string[]> {
  const result = await checkSecrets(await diffBetween(baseSha, headSha, dir), config);
  const findings = result.details.findings as Array<{ file: string; line: number }>;
  return findings.map((f) => `${f.file}:${f.line}`);
}

describe("a file name holding ' b/'", () => {
  test("cannot hand another file's patch to the file that holds a secret", async () => {
    // git prints "diff --git a/q b/x b/q b/q b/x b/q" and
    // "diff --git a/x b/q b/x b/q"; read lazily, each header names the other.
    const { dir, baseSha, headSha } = repo({}, (d) =>
      write(d, { "x b/q": "harmless\n", "q b/x b/q": `${SECRET_LINE}\n` }),
    );
    expect(await secretFindings(dir, baseSha, headSha)).toEqual(["q b/x b/q:1"]);
  });
});
