import { describe, test, expect } from "bun:test";
import { checkLint, detectLinter, parseOutput } from "../lint";
import type { ChangedFile, LintCheckConfig } from "../../types";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fakeTool, resolveBiome } from "../../../test/fixtures/make-repo";

const defaultConfig: LintCheckConfig = {
  enabled: true,
  severity: "fail",
};

function file(path: string, content: string): ChangedFile {
  return { path, content, status: "added" };
}

describe("Lint & Type Checker", () => {
  test("passes when no linter config detected (skip gracefully)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      const config = { ...defaultConfig, cwd: tmpDir } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.status).toBe("pass");
      expect(result.summary).toContain("No linter configuration detected");
      expect((result.details as any).skipped).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("uses custom command override when provided", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      // A command that exits 0 on every OS: the bun running these tests, not
      // an echo binary a Windows PATH does not have. The check splits its
      // command on whitespace, so the -e code contains none.
      const config = { ...defaultConfig, command: `${process.execPath} -e console.log('ok')`, cwd: tmpDir } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.status).toBe("pass");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("fails when custom command returns non-zero exit code", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      const config = { ...defaultConfig, command: `${process.execPath} -e process.exit(1)`, cwd: tmpDir } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.status).toBe("fail");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // The two tests that run bunx put a tool on PATH for it to find, outside the
  // linted directory. Without one bunx asks the npm registry, which for
  // `biome` is an unrelated package (docs/status.md, "Found while
  // establishing the baseline", item 1). bunx took seconds on GitHub's
  // Windows runner, against bun's default timeout of 5 s.
  const BUNX_DOWNLOAD_TIMEOUT_MS = 60_000;
  const path = process.env.PATH;

  test("auto-detects biome.json", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      writeFileSync(join(tmpDir, "biome.json"), '{}');
      process.env.PATH = `${dirname(resolveBiome())}${delimiter}${path}`;
      const config = { ...defaultConfig, cwd: tmpDir } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      // The key thing is it didn't skip — it attempted to run biome.
      expect(result.type).toBe("lint");
      expect((result.details as any).skipped).toBeUndefined();
    } finally {
      process.env.PATH = path;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, BUNX_DOWNLOAD_TIMEOUT_MS);

  // Trust is explicit here because checkLint now defaults to "untrusted"
  // (decision record 0009), and eslint is the one detected linter that loads
  // code from the tree it is linting.
  test("auto-detects .eslintrc.json when trusted", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    const tools = mkdtempSync(join(tmpdir(), "lint-tools-"));
    try {
      writeFileSync(join(tmpDir, ".eslintrc.json"), '{}');
      fakeTool(tools, "eslint");
      process.env.PATH = `${tools}${delimiter}${path}`;
      const config = { ...defaultConfig, cwd: tmpDir, trust: "trusted" } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.type).toBe("lint");
      expect((result.details as any).skipped).toBeUndefined();
    } finally {
      process.env.PATH = path;
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  }, BUNX_DOWNLOAD_TIMEOUT_MS);

  test("does not run eslint on an untrusted tree", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      // A flat config IS executable JavaScript, and every eslint config
      // format resolves its parser and plugins out of the linted tree.
      writeFileSync(join(tmpDir, "eslint.config.js"), "export default [];\n");
      const config = { ...defaultConfig, cwd: tmpDir, trust: "untrusted" } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.status).toBe("pass");
      expect((result.details as any).skipped).toBe(true);
      expect(detectLinter(tmpDir, "untrusted")).toBeNull();
      expect(detectLinter(tmpDir, "trusted")?.kind).toBe("eslint");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("untrusted still detects the linters whose config cannot carry code", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      writeFileSync(join(tmpDir, "biome.json"), "{}");
      expect(detectLinter(tmpDir, "untrusted")?.kind).toBe("biome");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("auto-detects pyproject.toml (ruff)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    // Untrusted, so it runs only a ruff found outside the tree it lints.
    const tools = mkdtempSync(join(tmpdir(), "lint-tools-"));
    try {
      writeFileSync(join(tmpDir, "pyproject.toml"), '[tool.ruff]\nline-length = 88');
      fakeTool(tools, "ruff");
      process.env.PATH = `${tools}${delimiter}${path}`;
      const config = { ...defaultConfig, cwd: tmpDir } as any;
      const files = [file("src/main.py", "import os")];
      const result = await checkLint(files, config);
      expect(result.type).toBe("lint");
      expect((result.details as any).skipped).toBeUndefined();
    } finally {
      process.env.PATH = path;
      rmSync(tmpDir, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  });

  test("handles non-existent command gracefully", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "lint-test-"));
    try {
      const config = { ...defaultConfig, command: "nonexistent_linter_binary", cwd: tmpDir } as any;
      const files = [file("src/index.ts", "const x = 1;")];
      const result = await checkLint(files, config);
      expect(result.status).toBe("fail");
      expect(result.type).toBe("lint");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("parseOutput file paths", () => {
  const biome = "src\\sub\\a.ts:2:7 lint/suspicious/noDoubleEquals  FIXABLE";
  const eslint = "C:\\repo\\src\\b.ts:3:1: error Unexpected var (no-var)";

  test("on Windows, backslashes become the forward slashes git paths use", () => {
    expect(parseOutput(`${biome}\r\n${eslint}\r\n`, "", "win32")).toEqual([
      {
        file: "src/sub/a.ts",
        line: 2,
        rule: "lint/suspicious/noDoubleEquals",
        message: "lint/suspicious/noDoubleEquals",
      },
      { file: "C:/repo/src/b.ts", line: 3, rule: "no-var", message: "Unexpected var" },
    ]);
  });

  // What biome 1.9.4 wrote to stderr on GitHub's windows-latest runner for a
  // file with a lint and a format error, given as `path`. It prints the path
  // the way it was given and ends its lines with LF there too. Only the long
  // horizontal rules are cut short here.
  const captured = (path: string) =>
    [
      `${path}:2:12 lint/suspicious/noDoubleEquals  FIXABLE  ━━━━`,
      "",
      "  × Use === instead of ==",
      "  ",
      "    1 │ export function check(x: number): boolean {",
      "  > 2 │   return x == 1;",
      "      │            ^^",
      "    3 │ }",
      "    4 │ ",
      "  ",
      "  i == is only allowed when comparing against null",
      "  ",
      "    1 │ export function check(x: number): boolean {",
      "  > 2 │   return x == 1;",
      "      │            ^^",
      "    3 │ }",
      "    4 │ ",
      "  ",
      "  i Using == may be unsafe if you are relying on type coercion",
      "  ",
      "  i Unsafe fix: Use ===",
      "  ",
      "    2 │ ··return·x·===·1;",
      "      │              +   ",
      "",
      `${path} format ━━━━`,
      "",
      "  × Formatter would have printed the following content:",
      "  ",
      "    1 1 │   export function check(x: number): boolean {",
      "    2   │ - ··return·x·==·1;",
      "      2 │ + → return·x·==·1;",
      "    3 3 │   }",
      "    4 4 │   ",
      "  ",
      "",
      "check ━━━━",
      "",
      "  × Some errors were emitted while running checks.",
      "  ",
      "",
      "",
    ].join("\n");

  test("biome's own output on Windows gives the finding its git path, however the file was named", () => {
    const stdout = "Checked 1 file in 2ms. No fixes applied.\nFound 2 errors.\n";
    const finding = {
      file: "src/lint-error.ts",
      line: 2,
      rule: "lint/suspicious/noDoubleEquals",
      message: "lint/suspicious/noDoubleEquals",
    };
    for (const path of ["src/lint-error.ts", "src\\lint-error.ts"]) {
      expect([path, parseOutput(stdout, captured(path), "win32")]).toEqual([path, [finding]]);
    }
  });

  test("elsewhere a backslash is part of the name and stays", () => {
    expect(parseOutput(biome, "", "linux").map((e) => e.file)).toEqual(["src\\sub\\a.ts"]);
  });
});
