import { describe, test, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { isOnPath } from "../on-path";

/**
 * The typecheck and test checks used to detect pyright, mypy and pytest by
 * testing for a file named exactly that in each PATH directory. On Windows
 * the tool is pyright.cmd or mypy.exe, so detection never matched and both
 * checks skipped silently. The tool here is what each OS would install: a
 * .cmd shim on Windows, an executable file elsewhere.
 */
describe("isOnPath", () => {
  function binDirWithTool(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), "on-path-"));
    const windows = process.platform === "win32";
    const file = join(dir, windows ? `${name}.cmd` : name);
    writeFileSync(file, windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
    return dir;
  }

  test("finds a tool by its bare name in any PATH directory", () => {
    const dir = binDirWithTool("monad-fake-tool");
    try {
      expect(isOnPath("monad-fake-tool", dir)).toBe(true);
      const elsewhere = join(dir, "missing");
      expect(isOnPath("monad-fake-tool", [elsewhere, dir].join(delimiter))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is false for a tool on no PATH directory, and for an empty PATH", () => {
    const dir = binDirWithTool("monad-fake-tool");
    try {
      expect(isOnPath("monad-absent-tool", dir)).toBe(false);
      expect(isOnPath("monad-fake-tool", "")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
