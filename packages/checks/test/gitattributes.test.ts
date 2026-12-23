import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkLint } from "../src/checks/lint";
import { checkSecrets } from "../src/checks/secrets";
import { diffBetween, getStagedDiff } from "../src/index";
import type { ChangedFile, LintCheckConfig, SecretCheckConfig } from "../src/types";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * A pull request's own .gitattributes can tell git to call a text file
 * binary ("-diff", "binary", a driver the user marked binary). git then
 * prints "Binary files ... differ" where the added lines would be, and that
 * must not keep them from the checks. Every repo is checked out at the head
 * commit, as a review's worktree is.
 */

const SECRET_LINE = 'export const api_key = "synthetic-fixture-credential-000";';
const TEXT = `export const ok = 1;\n${SECRET_LINE}\n`;
const config: SecretCheckConfig = { enabled: true, severity: "fail" };

let dir: string;

function git(...args: string[]): string {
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

/** Writes and stages `files`. */
function stage(files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
}

/** Commits `files` and returns the sha. */
function commit(files: Record<string, string | Buffer>): string {
  stage(files);
  git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-attributes-"));
  git("init", "-q", "-b", "main");
  // A driver of the user's own that a pull request can name.
  git("config", "diff.image.binary", "true");
});

afterEach(async () => {
  await removeDir(dir);
});

function byPath(files: ChangedFile[], path: string): ChangedFile {
  const found = files.find((f) => f.path === path);
  if (!found) {
    throw new Error(`no changed file ${path}`);
  }
  return found;
}

async function secretFindings(files: ChangedFile[]): Promise<string[]> {
  const { details } = await checkSecrets(files, config);
  return (details.findings as Array<{ file: string; line: number }>).map((f) => `${f.file}:${f.line}`);
}

describe.each(["*.ts -diff\n", "*.ts binary\n", "*.ts diff=image\n"])("with %j", (attributes) => {
  test("a text file's new content is scanned whole", async () => {
    const base = commit({ "README.md": "base\n", "changed.ts": "export const ok = 1;\n" });
    const head = commit({ ".gitattributes": attributes, "added.ts": TEXT, "changed.ts": TEXT });
    expect(git("diff", base, head)).toContain("Binary files /dev/null and b/added.ts differ");

    const files = await diffBetween(base, head, dir);
    // No hunk says which lines are new, and in a new file every one is.
    expect(byPath(files, "added.ts")).toEqual({
      path: "added.ts",
      status: "added",
      content: TEXT,
      patch: "",
      addedLines: undefined,
    });
    expect(await secretFindings(files)).toEqual(["added.ts:2", "changed.ts:2"]);
  });

  test("of a changed text file only the added lines are scanned", async () => {
    // The secret was there before, on a line the pull request leaves alone.
    const edited = { "old.ts": `${TEXT}export const more = 1;\n`, "new.ts": TEXT };
    const base = commit({ "old.ts": TEXT, "new.ts": "export const ok = 1;\n" });
    // For every path, so also for an object id standing in for one.
    const everywhere = attributes.replace("*.ts", "*");
    const head = commit({ ".gitattributes": everywhere, ...edited });
    expect(git("diff", base, head)).toContain("Binary files a/old.ts and b/old.ts differ");

    const files = await diffBetween(base, head, dir);
    // Still no patch: what git prints for the path has no hunk to point at.
    expect(byPath(files, "old.ts")).toEqual({
      path: "old.ts",
      status: "modified",
      content: edited["old.ts"],
      patch: "",
      addedLines: [{ lineNo: 3, text: "export const more = 1;" }],
    });
    expect(await secretFindings(files)).toEqual(["new.ts:2"]);

    git("reset", "-q", "--soft", base);
    expect(await secretFindings(await getStagedDiff(dir))).toEqual(["new.ts:2"]);
  });

  test("a staged text file's new content is scanned whole", async () => {
    commit({ "README.md": "base\n" });
    stage({ ".gitattributes": attributes, "added.ts": TEXT });
    expect(await secretFindings(await getStagedDiff(dir))).toEqual(["added.ts:2"]);
  });
});

test("a binary file replaced by a text one is scanned whole", async () => {
  // git calls the pair binary when either side is.
  const base = commit({ "data.ts": Buffer.from("\0\x01\x02") });
  const head = commit({ "data.ts": TEXT });
  expect(git("diff", base, head)).toContain("Binary files a/data.ts and b/data.ts differ");
  expect(await secretFindings(await diffBetween(base, head, dir))).toEqual(["data.ts:2"]);
});

// The pull request writes that NUL as easily as the attribute.
describe("text git calls binary for a NUL in its first 8000 bytes", () => {
  /** UTF-16 in either byte order, with its byte order mark. */
  const utf16 = (text: string, order: "le" | "be") => {
    const bytes = Buffer.from(`\uFEFF${text}`, "utf16le");
    return order === "le" ? bytes : bytes.swap16();
  };
  // A secret no pattern knows, only its entropy.
  const ENTROPIC = 'const s = "xK9aQz7LmW2pRt5VbN8cYd4Hf6Gj3Ss1Tu0Ee";';

  test.each([
    ["in a comment", (text: string) => Buffer.from(`// \0\n${text}`), 1],
    ["at its end", (text: string) => Buffer.from(`${text}\0`), 0],
    ["little-endian UTF-16", (text: string) => utf16(text, "le"), 0],
    ["big-endian UTF-16 with CRLF", (text: string) => utf16(text.replaceAll("\n", "\r\n"), "be"), 0],
  ])("%s is scanned, and a changed file for its added lines only", async (_what, encode, shift) => {
    const old = `${SECRET_LINE}\n${"// filler\n".repeat(3)}`;
    const base = commit({ "changed.ts": encode(old), "README.md": "base\n" });
    const head = commit({ "changed.ts": encode(`${old}${TEXT}`), "added.ts": encode(`${ENTROPIC}\n${TEXT}`) });
    expect(git("diff", base, head)).toContain("Binary files a/changed.ts and b/changed.ts differ");
    const found = [`added.ts:${1 + shift}`, `added.ts:${3 + shift}`, `changed.ts:${6 + shift}`];

    const files = await diffBetween(base, head, dir);
    expect(await secretFindings(files)).toEqual(found);
    // Nothing to anchor a comment to, as on GitHub.
    expect(files.map((f) => f.patch)).toEqual(["", ""]);
    git("reset", "-q", "--soft", base);
    expect(await secretFindings(await getStagedDiff(dir))).toEqual(found);
  });

  test("wherever the NUL is, and under an attribute that says text or binary", async () => {
    const withNulAt = (at: number) => {
      // Two bytes a character, so a position in bytes is not one in text.
      const bytes = Buffer.from(`// ${"é".repeat(4100)}\n${TEXT}`);
      bytes[at] = 0;
      return bytes;
    };
    const base = commit({ "README.md": "base\n" });
    const files = { "last.ts": withNulAt(7999), "past.ts": withNulAt(8000) };
    for (const attributes of ["", "*.ts -diff\n", "*.ts diff\n"]) {
      const head = commit({ ...files, ".gitattributes": attributes });
      expect(await secretFindings(await diffBetween(base, head, dir))).toEqual(["last.ts:3", "past.ts:3"]);
    }
  });

  test("an ignore marker in it still counts", async () => {
    const base = commit({ "README.md": "base\n" });
    const marked = `// monad-ignore-next-line\n${SECRET_LINE}\n${SECRET_LINE} // monad-ignore\n`;
    const head = commit({ "a.ts": utf16(marked, "le") });
    expect(await secretFindings(await diffBetween(base, head, dir))).toEqual([]);
  });
});

test("what is binary is searched for secrets of a known shape, not for random-looking strings", async () => {
  const random = "xK9aQz7LmW2pRt5VbN8cYd4Hf6Gj3Ss1Tu0Ee";
  const base = commit({ "README.md": "base\n" });
  const bytes = (text: string) => Buffer.concat([Buffer.from([0, 1, 0xfe]), Buffer.from(text), Buffer.from([0xff, 2])]);
  const head = commit({ "a.dat": bytes(random), "b.dat": bytes(SECRET_LINE), "c.png": bytes(SECRET_LINE) });
  // A name on the binary list hides nothing: the pull request picks it.
  expect(await secretFindings(await diffBetween(base, head, dir))).toEqual(["b.dat:1", "c.png:1"]);
});

test("a binary file too large to read is reported as not scanned", async () => {
  const tooBig = Buffer.alloc(64 * 1024 * 1024 + 2);
  const base = commit({ "README.md": "base\n" });
  const head = commit({ "big.ts": tooBig, "big.mp4": tooBig, "src/app.ts": "export const a = 1;\n" });
  const files = await diffBetween(base, head, dir);
  const { status, details } = await checkSecrets(files, config);
  // Under any name it is a warning, which does not say "pass" and does not
  // block a commit for a large model or archive of a type the list lacks.
  expect([status, details.count]).toEqual(["warn", 2]);
  expect(details.findings).toEqual([
    expect.objectContaining({ file: "big.mp4", pattern: "File Not Scanned", severity: "low" }),
    expect.objectContaining({ file: "big.ts", pattern: "File Not Scanned", severity: "low" }),
  ]);
  expect((await checkSecrets(files, { ...config, allow: ["big.mp4"] })).status).toBe("warn");
  expect((await checkSecrets(files, { ...config, allow: ["big.*"] })).status).toBe("pass");
}, 60_000);

test("a file renamed unchanged under the attribute is not scanned as new", async () => {
  const base = commit({ ".gitattributes": "*.ts -diff\n", "old.ts": TEXT });
  git("mv", "old.ts", "new.ts");
  const files = await diffBetween(base, commit({}), dir);
  expect(files.map((f) => [f.path, f.status, f.addedLines])).toEqual([["new.ts", "renamed", []]]);
});

test("a text file called binary and too large to read fails the diff", async () => {
  const base = commit({ "README.md": "base\n" });
  const tooBig = Buffer.alloc(64 * 1024 * 1024 + 2, "x\n");
  const head = commit({ ".gitattributes": "*.ts -diff\n", "big.ts": tooBig });
  await expect(diffBetween(base, head, dir)).rejects.toThrow("cannot read big.ts");
}, 60_000);

test("lint errors in a file called binary count, whatever another file's added lines are", async () => {
  const base = commit({ "README.md": "base\n" });
  const head = commit({
    ".gitattributes": "/config.ts -diff\n",
    "config.ts": TEXT,
    // Its path ends in the other's, which is how an unknown path is looked up.
    "src/config.ts": "export const one = 1;\n",
    "lint.mts": 'console.log("config.ts:2:1 lint/suspicious/fixture");\nprocess.exit(1);\n',
  });
  const lintConfig = {
    enabled: true,
    severity: "fail",
    command: `${process.execPath} lint.mts`,
    cwd: dir,
  } as LintCheckConfig;
  const result = await checkLint(await diffBetween(base, head, dir), lintConfig);
  expect([result.status, result.details.errorCount]).toEqual(["fail", 1]);
});
