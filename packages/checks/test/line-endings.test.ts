import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSecrets } from "../src/checks/secrets";
import { diffBetween } from "../src/index";
import type { ChangedFile, SecretCheckConfig } from "../src/types";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * Carriage returns in real git diffs. monad diffs blob to blob, so a CRLF
 * checkout adds none; carriage returns come from the committed bytes, on
 * any OS. Every repo here is driven with core.autocrlf=false so the bytes
 * written are the bytes committed, whatever the machine's git config says
 * (a Windows runner may set autocrlf=true system-wide), and the content is
 * built in code, never taken from this repository's own checkout.
 */

const SECRET_LINE = 'export const api_key = "synthetic-fixture-credential-000";';
const config: SecretCheckConfig = { enabled: true, severity: "fail" };

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) {
    await removeDir(dir);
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

/** A repo with `base` committed, then `head` written over it and committed. */
function repo(
  base: Record<string, string>,
  head: Record<string, string>,
): { dir: string; baseSha: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "monad-eol-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries({ "README.md": "base\n", ...base })) {
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  for (const [path, content] of Object.entries(head)) {
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "head");
  return { dir, baseSha, headSha: git(dir, "rev-parse", "HEAD") };
}

function findingsOf(details: Record<string, unknown>): Array<{ file: string; line: number; pattern: string }> {
  return details.findings as Array<{ file: string; line: number; pattern: string }>;
}

function byPath(files: ChangedFile[], path: string): ChangedFile {
  const found = files.find((f) => f.path === path);
  if (!found) {
    throw new Error(`no changed file ${path}`);
  }
  return found;
}

describe("a bare carriage return in file content", () => {
  test("cannot forge another file's patch and hide its added lines from the secret scan", async () => {
    const { dir, baseSha, headSha } = repo(
      {},
      {
        "real.ts": `export const ok = 1;\n${SECRET_LINE}\n`,
        // Sorts after real.ts. Git splits lines on LF only, so the CR stays
        // inside one added line of z.ts.
        "z.ts": "export const x = 1;\rdiff --git a/real.ts b/real.ts\nexport const y = 2;\n",
      },
    );
    const files = await diffBetween(baseSha, headSha, dir);
    expect(byPath(files, "real.ts").addedLines).toEqual([
      { lineNo: 1, text: "export const ok = 1;" },
      { lineNo: 2, text: SECRET_LINE },
    ]);
    const result = await checkSecrets(files, config);
    expect(findingsOf(result.details)).toContainEqual(
      expect.objectContaining({ file: "real.ts", line: 2 }),
    );
  });
});

describe("a file committed with CRLF line endings", () => {
  test("added lines, line numbers and secret findings come out as for LF", async () => {
    const crlf = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;
    const { dir, baseSha, headSha } = repo(
      { "crlf.ts": crlf("line one", "", "line three") },
      { "crlf.ts": crlf("line one", "", SECRET_LINE, "line three", "// fixture-marker-7") },
    );
    const files = await diffBetween(baseSha, headSha, dir);
    const changed = byPath(files, "crlf.ts");
    // The blob really is CRLF, so the patch carries the carriage returns.
    expect(changed.patch).toContain(`+${SECRET_LINE}\r\n`);
    expect(changed.addedLines).toEqual([
      { lineNo: 3, text: SECRET_LINE },
      { lineNo: 5, text: "// fixture-marker-7" },
    ]);
    const result = await checkSecrets(files, {
      ...config,
      custom_patterns: [{ name: "Fixture marker", pattern: "fixture-marker-[0-9]+$" }],
    });
    expect(
      findingsOf(result.details)
        .map((f) => `${f.file}:${f.line}:${f.pattern}`)
        .sort(),
    ).toEqual(["crlf.ts:3:Generic API Key Assignment", "crlf.ts:5:Fixture marker"]);
  });
});
