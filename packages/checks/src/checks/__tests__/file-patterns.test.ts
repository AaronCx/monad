import { describe, test, expect } from "bun:test";
import { checkFilePatterns } from "../file-patterns";
import type { ChangedFile, FilePatternCheckConfig } from "../../types";

const defaultConfig: FilePatternCheckConfig = {
  enabled: true,
  severity: "fail",
};

function file(path: string, status: "added" | "modified" = "added"): ChangedFile {
  return { path, content: "content", status };
}

describe("File Pattern Guard", () => {
  // === Should FAIL ===

  test("blocks .env file", async () => {
    const result = await checkFilePatterns([file(".env")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks .env.production", async () => {
    const result = await checkFilePatterns([file(".env.production")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks node_modules file", async () => {
    const result = await checkFilePatterns([file("node_modules/some-package/index.js")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks .claude/settings.json", async () => {
    const result = await checkFilePatterns([file(".claude/settings.json")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks __pycache__ file", async () => {
    const result = await checkFilePatterns([file("__pycache__/module.cpython-311.pyc")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks .DS_Store", async () => {
    const result = await checkFilePatterns([file(".DS_Store")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks dist/bundle.js", async () => {
    const result = await checkFilePatterns([file("dist/bundle.js")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks build/output.css", async () => {
    const result = await checkFilePatterns([file("build/output.css")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks .next/cache/something", async () => {
    const result = await checkFilePatterns([file(".next/cache/something")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks *.log files", async () => {
    const result = await checkFilePatterns([file("npm-debug.log")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("blocks error.log", async () => {
    const result = await checkFilePatterns([file("error.log")], defaultConfig);
    expect(result.status).toBe("fail");
  });

  // === Should PASS ===

  test("allows .env.example (default exception)", async () => {
    const result = await checkFilePatterns([file(".env.example")], defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("allows normal source files", async () => {
    const files = [
      file("src/index.ts"),
      file("src/App.tsx"),
      file("lib/utils.py"),
      file("README.md"),
    ];
    const result = await checkFilePatterns(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("allows small assets like favicon", async () => {
    const result = await checkFilePatterns([file("public/favicon.ico")], defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("skips removed files", async () => {
    const files: ChangedFile[] = [{ path: ".env", content: "SECRET=abc", status: "removed" }];
    const result = await checkFilePatterns(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  // === Other spellings of a blocked path ===

  const blockedBy = async (files: ChangedFile[], config = defaultConfig) => {
    const { details } = await checkFilePatterns(files, config);
    return (details.findings as any[]).map((f) => `${f.file} ${f.blockedBy}`);
  };

  test("blocks a symlink or a submodule standing where a blocked directory is", async () => {
    const kinds = ["symlink", "submodule"] as const;
    for (const kind of kinds) {
      const entry = (path: string): ChangedFile => ({ ...file(path), content: "elsewhere", kind });
      expect(
        await blockedBy([entry("node_modules"), entry("packages/a/dist"), entry(".claude"), entry("Build")]),
      ).toEqual([
        "node_modules **/node_modules/**",
        "packages/a/dist **/dist/**",
        ".claude **/.claude/**",
        "Build **/build/**",
      ]);
      expect(await blockedBy([entry("src/builder"), entry("docs"), entry("pkg/vendor")])).toEqual([]);
      // A pattern from the top of the repository stays one.
      const config = { ...defaultConfig, block: ["vendor/**"] };
      expect(await blockedBy([entry("vendor"), entry("pkg/vendor")], config)).toEqual(["vendor vendor/**"]);
    }
  });

  test("allows a regular file named like a blocked directory", async () => {
    expect(await blockedBy([file("scripts/build"), file("bin/dist"), file("out")])).toEqual([]);
  });

  test("blocks a path in any letter case, as macOS and Windows open it", async () => {
    const paths = ["Node_Modules/.bin/biome", ".ENV", "app/.Env.Local", "ERROR.LOG", "a/DIST/x.js", ".ds_store"];
    expect((await blockedBy(paths.map((path) => file(path)))).map((f) => f.split(" ")[0])).toEqual(paths);
    // U+017F is an "s" to a filesystem that ignores case, and HFS+ drops U+200C.
    expect(await blockedBy([file("node_module\u017F/a.js"), file(".clau\u200Cde/settings.json")])).toHaveLength(2);
    const config = { ...defaultConfig, block: ["*.pem", "Secrets/", "Stra\u00DFe/**"] };
    const own = ["key.PEM", "secrets/a.txt", "SECRETS", "Stra\u00DFe/a.txt"];
    expect(await blockedBy(own.map((path) => file(path)), config)).toHaveLength(4);
  });

  test("blocks a path with a line break in it", async () => {
    const paths = ["node_modules/a\nb/index.js", "dist/a\u2028.js", "a\nb/node_modules/i.js", "x\r/build/y"];
    expect(await blockedBy(paths.map((path) => file(path)))).toHaveLength(4);
  });

  test("allows only the spelling an allow pattern has", async () => {
    const config = { ...defaultConfig, allow: ["dist/**", "fixtures/**"] };
    expect(await blockedBy([file("dist/a.js"), file("Dist/a.js"), file("dist/a\nb")], config)).toEqual([
      "Dist/a.js **/dist/**",
      "dist/a\nb **/dist/**",
    ]);
    expect(await blockedBy([file(".env.example"), file(".ENV.example")])).toEqual([".ENV.example .env.*"]);
    expect(await blockedBy([{ ...file("dist"), kind: "symlink" }], config)).toEqual(["dist **/dist/**"]);
  });

  // === Config ===

  test("custom block patterns from config", async () => {
    const config: FilePatternCheckConfig = {
      ...defaultConfig,
      block: ["*.sqlite"],
    };
    const result = await checkFilePatterns([file("data/app.sqlite")], config);
    expect(result.status).toBe("fail");
  });

  test("custom allow overrides block pattern", async () => {
    const config: FilePatternCheckConfig = {
      ...defaultConfig,
      allow: [".env.test"],
    };
    const result = await checkFilePatterns([file(".env.test")], config);
    expect(result.status).toBe("pass");
  });

  test("reports correct blocked pattern in findings", async () => {
    const result = await checkFilePatterns([file(".env"), file("dist/out.js")], defaultConfig);
    expect(result.status).toBe("fail");
    const findings = (result.details as any).findings as any[];
    expect(findings.length).toBe(2);
  });
});
