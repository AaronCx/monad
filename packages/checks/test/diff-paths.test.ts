import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkFilePatterns } from "../src/checks/file-patterns";
import { checkSecrets } from "../src/checks/secrets";
import { commitsBetween, diffBetween, getStagedDiff, loadConfigAtRef } from "../src/index";
import type { SecretCheckConfig } from "../src/types";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * File names in real git diffs. Every file a pull request adds or changes
 * gets its own patch and its own content, whatever its name, so its added
 * lines are what the scanners read.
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
  return gitWithInput(dir, undefined, ...args);
}

function gitWithInput(dir: string, input: string | Buffer | undefined, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    input,
    // Jobs on GitHub's machines hung twice in a git that a test waits for, and nobody knows why. With a limit the test is red by its name.
    timeout: 60_000,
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

/**
 * A repo built from trees alone, with no checkout: names no file system here
 * has to accept, as raw bytes, each with its content.
 */
function treeRepo(
  base: Array<[name: string | Buffer, content: string | Buffer]>,
  head: Array<[name: string | Buffer, content: string | Buffer]>,
): { dir: string; baseSha: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "monad-diff-trees-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  const commit = (files: typeof base, ...parents: string[]) => {
    const lines = files.map(([name, content]) => {
      const blob = gitWithInput(dir, content, "hash-object", "-w", "--stdin");
      return Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), Buffer.from(name), Buffer.from("\0")]);
    });
    const tree = gitWithInput(dir, Buffer.concat(lines), "mktree", "-z");
    return git(dir, "commit-tree", tree, "-m", "c", ...parents.flatMap((p) => ["-p", p]));
  };
  const baseSha = commit(base);
  return { dir, baseSha, headSha: commit(head, baseSha) };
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

// git hands names over as bytes, and decoding one that is not valid UTF-8 puts
// U+FFFD where the bytes were: another name may decode to the same string.
describe("a name that does not say which file it is", () => {
  const invalid = (byte: number) => Buffer.from([0x61, byte, 0x2e, 0x74, 0x73]);
  const literal = "a\uFFFD.ts";
  const HARMLESS = "export const ok = 1;\n";

  test("two invalid names that decode alike are each scanned from their own content", async () => {
    const { dir, baseSha, headSha } = treeRepo(
      [],
      [
        [invalid(0xfe), HARMLESS],
        [invalid(0xff), `${SECRET_LINE}\n`],
      ],
    );
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.map((f) => [f.path, f.content])).toEqual([
      [literal, HARMLESS],
      [literal, `${SECRET_LINE}\n`],
    ]);
    const { status, details } = await checkSecrets(files, config);
    expect(status).toBe("fail");
    expect((details.findings as Array<{ pattern: string }>).map((f) => f.pattern)).toEqual([
      "Ambiguous File Name",
      "Ambiguous File Name",
      "Generic API Key Assignment",
    ]);
  });

  test("a valid name holding U+FFFD cannot answer for an invalid one", async () => {
    const { dir, baseSha, headSha } = treeRepo(
      [],
      [
        [literal, HARMLESS],
        [invalid(0xff), `${SECRET_LINE}\n`],
      ],
    );
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.map((f) => f.content)).toEqual([HARMLESS, `${SECRET_LINE}\n`]);
  });

  test("one such name is never a clean pass, whatever the file holds", async () => {
    const { dir, baseSha, headSha } = treeRepo([], [[invalid(0xff), HARMLESS]]);
    const result = await checkSecrets(await diffBetween(baseSha, headSha, dir), config);
    expect(result.status).toBe("fail");
    expect(result.details.findings).toEqual([
      expect.objectContaining({ file: literal, pattern: "Ambiguous File Name", severity: "high" }),
    ]);
  });
});

describe("a file whose content cannot be read", () => {
  // One line over 64 MiB, the most monad reads from one git command.
  const tooBig = Buffer.alloc(64 * 1024 * 1024 + 2, "x\n");
  const quoted = 'a"b.ts';

  test("is scanned from its patch when it has one", async () => {
    const { dir, baseSha, headSha } = treeRepo(
      [["a.ts", tooBig]],
      [["a.ts", Buffer.concat([tooBig, Buffer.from(`${SECRET_LINE}\n`)])]],
    );
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.map((f) => [f.content, f.addedLines?.map((line) => line.text)])).toEqual([
      ["", [SECRET_LINE]],
    ]);
  }, 60_000);

  test("fails the diff when it has none, instead of passing unscanned", async () => {
    const { dir, baseSha, headSha } = treeRepo(
      [[quoted, tooBig]],
      [[quoted, Buffer.concat([tooBig, Buffer.from(`${SECRET_LINE}\n`)])]],
    );
    await expect(diffBetween(baseSha, headSha, dir)).rejects.toThrow(`cannot read ${quoted}`);
  }, 60_000);

  test("passes unscanned when git would call it binary", async () => {
    const binary = Buffer.from(tooBig);
    binary[7999] = 0;
    const { dir, baseSha, headSha } = treeRepo([["README.md", "base\n"]], [[quoted, binary]]);
    const files = await diffBetween(baseSha, headSha, dir);
    expect(files.filter((f) => f.status === "added").map((f) => [f.path, f.content])).toEqual([
      [quoted, ""],
    ]);
  }, 60_000);
});

test("the content of a file that became a symlink is the link's target", async () => {
  const { dir } = baseRepo({ "a.ts": "export const a = 1;\n" });
  const blob = gitWithInput(dir, "elsewhere", "hash-object", "-w", "--stdin");
  git(dir, "update-index", "--cacheinfo", `120000,${blob},a.ts`);
  // git prints a type change as two patches, which leaves the file without one.
  expect((await getStagedDiff(dir)).map((f) => [f.path, f.patch, f.content])).toEqual([
    ["a.ts", "", "elsewhere"],
  ]);
});

test("a removed file and a submodule have no content to read", async () => {
  const removal = treeRepo([['a"b.ts', "gone\n"]], []);
  const removed = await diffBetween(removal.baseSha, removal.headSha, removal.dir);
  expect(removed.map((f) => [f.path, f.status, f.patch, f.content])).toEqual([
    ['a"b.ts', "removed", "", ""],
  ]);

  const { dir } = baseRepo({});
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  const staged = await getStagedDiff(dir);
  expect(staged.map((f) => [f.path, f.content])).toEqual([["sub", ""]]);
  expect(staged[0]?.patch).toContain("+Subproject commit 1111");
  // git's own diff has a summary where the patch is, with this setting.
  git(dir, "config", "diff.submodule", "log");
  expect(await getStagedDiff(dir)).toEqual(staged);
});

// git asks which one is meant, unless it is told, and refuses to guess. A pull
// request knows its merge base and every blob in it.
describe("a file of the worktree named like a revision", () => {
  test("is not taken for the revision", async () => {
    const named = { ".monad.yml": "review:\n  max_findings: 7\n", "a.ts": "export const a = 1;\n" };
    const { dir, baseSha, headSha } = repo(named, (d) => {
      const sha = git(d, "rev-parse", "HEAD");
      write(d, {
        [sha]: "x\n",
        [git(d, "rev-parse", "HEAD:a.ts")]: "x\n",
        [`${sha}..HEAD`]: "x\n",
        HEAD: "x\n",
        // Which hides the patch, so a.ts is compared by its two blobs.
        ".gitattributes": "*.ts -diff\n",
        "a.ts": `export const a = 1;\n${SECRET_LINE}\n`,
      });
      if (process.platform !== "win32") {
        write(d, { [`${sha}:.monad.yml`]: "x\n" });
      }
    });
    for (const head of [headSha, "HEAD"]) {
      const files = await diffBetween(baseSha, head, dir);
      expect(files.find((f) => f.path === "a.ts")?.addedLines).toEqual([{ lineNo: 2, text: SECRET_LINE }]);
      expect((await commitsBetween(baseSha, head, dir)).map((c) => c.sha)).toEqual([headSha]);
    }
    expect((await loadConfigAtRef(dir, baseSha)).config.review?.max_findings).toBe(7);
  });
});

test("a symlink and a submodule are told from a regular file, also where one replaces another", async () => {
  const { dir, baseSha } = baseRepo({ "a.ts": "x\n", "tools/.bin/biome": "x\n" });
  const target = gitWithInput(dir, "tools", "hash-object", "-w", "--stdin");
  const link = (path: string) => ["--cacheinfo", `120000,${target},${path}`];
  git(dir, "rm", "-q", "--cached", "a.ts");
  git(dir, "update-index", "--add", ...link("node_modules"), ...link("a.ts"));
  for (const path of ["dist", ".claude"]) {
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${path}`);
  }
  const staged = await getStagedDiff(dir);
  expect(staged.map((f) => [f.path, f.kind, f.content])).toEqual([
    [".claude", "submodule", ""],
    ["a.ts", "symlink", "tools"],
    ["dist", "submodule", ""],
    ["node_modules", "symlink", "tools"],
  ]);
  git(dir, "commit", "-q", "-m", "head");
  expect(await diffBetween(baseSha, "HEAD", dir)).toEqual(staged);

  // Blocked where a security block's directory is; `dist` is a hygiene
  // pattern, which matches only paths, as it always did.
  const { details } = await checkFilePatterns(staged, { enabled: true, severity: "fail" });
  expect((details.findings as Array<{ file: string }>).map((f) => f.file)).toEqual([".claude", "node_modules"]);
});

describe("the staged diff", () => {
  test("reads an unmerged path, which has no staged content, from the working tree", async () => {
    const { dir } = baseRepo({ "a.ts": "export const a = 1;\n" });
    git(dir, "checkout", "-q", "-b", "theirs");
    write(dir, { "a.ts": "export const a = 2;\n" });
    git(dir, "commit", "-q", "-a", "-m", "theirs");
    git(dir, "checkout", "-q", "main");
    write(dir, { "a.ts": "export const a = 3;\n" });
    git(dir, "commit", "-q", "-a", "-m", "ours");
    expect(() => git(dir, "merge", "-q", "theirs")).toThrow();
    write(dir, { "a.ts": `${SECRET_LINE}\n` });
    const files = await getStagedDiff(dir);
    expect(files.map((f) => [f.path, f.patch, f.content])).toEqual([["a.ts", "", `${SECRET_LINE}\n`]]);
  });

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
