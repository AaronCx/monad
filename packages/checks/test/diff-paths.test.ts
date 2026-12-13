import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSecrets } from "../src/checks/secrets";
import { diffBetween, getStagedDiff } from "../src/index";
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

/** A repo with `base` committed. */
function baseRepo(base: Record<string, string>): { dir: string; baseSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "monad-diff-paths-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, { "README.md": "base\n", ...base });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return { dir, baseSha: git(dir, "rev-parse", "HEAD") };
}

/** A repo with `base` committed, then `change` applied and committed. */
function repo(
  base: Record<string, string>,
  change: (dir: string) => void,
): { dir: string; baseSha: string; headSha: string } {
  const { dir, baseSha } = baseRepo(base);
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

const FORTY_LINES = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};\n`).join("");

describe("a renamed file", () => {
  test("is its destination path, with its own patch and content", async () => {
    const { dir, baseSha, headSha } = repo({ "src/config.ts": FORTY_LINES }, (d) => {
      git(d, "mv", "src/config.ts", "src/settings.ts");
      write(d, { "src/settings.ts": `${FORTY_LINES}${SECRET_LINE}\n` });
    });
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.map((f) => [f.path, f.status])).toEqual([["src/settings.ts", "renamed"]]);
    // Only the line the rename added, read from its own patch.
    expect(files[0]?.addedLines).toEqual([{ lineNo: 41, text: SECRET_LINE }]);
    expect(files[0]?.content).toBe(`${FORTY_LINES}${SECRET_LINE}\n`);
    expect(await secretFindings(dir, baseSha, headSha)).toEqual(["src/settings.ts:41"]);
  });

  test("renamed to a non-ASCII name keeps its own patch", async () => {
    const { dir, baseSha, headSha } = repo({ "src/config.ts": FORTY_LINES }, (d) => {
      git(d, "mv", "src/config.ts", "src/réglages.ts");
      write(d, { "src/réglages.ts": `${FORTY_LINES}${SECRET_LINE}\n` });
    });
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files[0]?.addedLines).toEqual([{ lineNo: 41, text: SECRET_LINE }]);
    expect(await secretFindings(dir, baseSha, headSha)).toEqual(["src/réglages.ts:41"]);
  });
});

describe("a name git would print quoted", () => {
  test("non-ASCII: the file's own path, patch and content", async () => {
    const { dir, baseSha, headSha } = repo({ "src/café.ts": "export const a = 1;\n" }, (d) =>
      write(d, { "src/café.ts": `export const a = 1;\n${SECRET_LINE}\n` }),
    );
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.map((f) => f.path)).toEqual(["src/café.ts"]);
    expect(files[0]?.addedLines).toEqual([{ lineNo: 2, text: SECRET_LINE }]);
    expect(await secretFindings(dir, baseSha, headSha)).toEqual(["src/café.ts:2"]);
  });

  // Windows file names cannot hold a double quote or a backslash. That such
  // a header is never keyed, so the file is scanned whole, is asserted on
  // every OS by the splitPatchByFile unit tests.
  test.skipIf(process.platform === "win32")(
    'a double quote or a backslash: the file is scanned whole from its own content',
    async () => {
      const name = 'src/a"b\\c.ts';
      const { dir, baseSha, headSha } = repo({ [name]: "export const a = 1;\n" }, (d) =>
        write(d, { [name]: `export const a = 1;\n${SECRET_LINE}\n` }),
      );
      const files = await diffBetween(baseSha, headSha, dir);
      expect(files.map((f) => [f.path, f.patch])).toEqual([[name, ""]]);
      expect(files[0]?.content).toBe(`export const a = 1;\n${SECRET_LINE}\n`);
      expect(await secretFindings(dir, baseSha, headSha)).toEqual([`${name}:2`]);
    },
  );
});

describe("the staged diff", () => {
  test("names a staged rename by its destination, with its own patch", async () => {
    const { dir } = baseRepo({ "src/config.ts": FORTY_LINES });
    git(dir, "mv", "src/config.ts", "src/settings.ts");
    write(dir, { "src/settings.ts": `${FORTY_LINES}${SECRET_LINE}\n` });
    git(dir, "add", "-A");
    const files = await getStagedDiff(dir);
    expect(files.map((f) => [f.path, f.status])).toEqual([["src/settings.ts", "renamed"]]);
    expect(files[0]?.addedLines).toEqual([{ lineNo: 41, text: SECRET_LINE }]);
  });
});
