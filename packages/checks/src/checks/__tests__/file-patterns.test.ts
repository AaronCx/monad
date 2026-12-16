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

  // The security blocks: node_modules and .claude hold what a tool loads by
  // its name, and so does the .env family.
  test("blocks a symlink or a submodule standing where a security block's directory is", async () => {
    const kinds = ["symlink", "submodule"] as const;
    for (const kind of kinds) {
      const entry = (path: string): ChangedFile => ({ ...file(path), content: "elsewhere", kind });
      expect(await blockedBy([entry("node_modules"), entry("packages/a/node_modules"), entry(".claude")])).toEqual([
        "node_modules **/node_modules/**",
        "packages/a/node_modules **/node_modules/**",
        ".claude **/.claude/**",
      ]);
      expect(await blockedBy([entry("src/builder"), entry("docs"), entry("pkg/vendor")])).toEqual([]);
    }
  });

  test("allows a regular file named like a blocked directory", async () => {
    expect(await blockedBy([file("scripts/build"), file("bin/dist"), file("out"), file("lib/node_modules")])).toEqual(
      [],
    );
  });

  test("blocks a security block's path in any letter case, as macOS and Windows open it", async () => {
    const paths = ["Node_Modules/.bin/biome", ".ENV", "app/.Env.Local", "a/.CLAUDE/settings.json"];
    expect((await blockedBy(paths.map((path) => file(path)))).map((f) => f.split(" ")[0])).toEqual(paths);
    // U+017F is an "s" to a filesystem that ignores case, and HFS+ drops U+200C.
    expect(await blockedBy([file("node_module\u017F/a.js"), file(".clau\u200Cde/settings.json")])).toHaveLength(2);
  });

  test("blocks a security block's path with a line break in it", async () => {
    const paths = ["node_modules/a\nb/index.js", ".claude/a\u2028.json", "a\nb/node_modules/i.js", "x\r/.claude/y"];
    expect(await blockedBy(paths.map((path) => file(path)))).toHaveLength(4);
  });

  // The hygiene patterns and the config's own match as they did before.
  test("matches every other pattern as it is spelled, and only a path", async () => {
    const paths = [
      "Sources/Build/BuildPlan.swift",
      "Build/IOS/Info.plist",
      "Source/Out/Writer.cs",
      "Dist/README.md",
      "Docs/Changelog.LOG",
      "Packages/Next/.Next/x",
      "lib/__PYCACHE__/x",
      ".ds_store",
      "dist/a\u2028.js",
      "x\r/build/y",
    ];
    expect(await blockedBy(paths.map((path) => file(path)))).toEqual([]);
    const links = (["symlink", "submodule"] as const).flatMap((kind) =>
      ["dist", "third_party/build", "Build", "out"].map((path): ChangedFile => ({ ...file(path), kind })),
    );
    expect(await blockedBy(links)).toEqual([]);
    expect(await blockedBy([file("build/x.js"), file("a/dist/y.js"), file("error.log")])).toEqual([
      "build/x.js **/build/**",
      "a/dist/y.js **/dist/**",
      "error.log *.log",
    ]);
    const config = { ...defaultConfig, block: ["*.pem", "Secrets/", "vendor/**"] };
    const own = ["key.PEM", "secrets/a.txt", "SECRETS", "Vendor/a.js", "key.pem", "Secrets/a.txt", "vendor/a.js"];
    expect(await blockedBy([...own.map((path) => file(path)), { ...file("vendor"), kind: "symlink" }], config)).toEqual([
      "key.pem *.pem",
      "Secrets/a.txt Secrets/",
      "vendor/a.js vendor/**",
    ]);
  });

  test("allows only the spelling an allow pattern has", async () => {
    const config = { ...defaultConfig, allow: ["node_modules/**", "fixtures/**"] };
    const files = [file("node_modules/a.js"), file("Node_Modules/a.js"), file("node_modules/a\nb")];
    expect(await blockedBy(files, config)).toEqual([
      "Node_Modules/a.js **/node_modules/**",
      "node_modules/a\nb **/node_modules/**",
    ]);
    expect(await blockedBy([file(".env.example"), file(".ENV.example")])).toEqual([".ENV.example .env.*"]);
    expect(await blockedBy([{ ...file("node_modules"), kind: "symlink" }], config)).toEqual([
      "node_modules **/node_modules/**",
    ]);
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
