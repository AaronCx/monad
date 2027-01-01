import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awakePath, readAwake, saveAwake } from "../src/awake-setting.ts";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-awake-setting-"));
  dirs.push(dir);
  return dir;
}

describe("awake.json", () => {
  test("keeps the setting in MONAD_HOME, for the person's eyes only", () => {
    const home = join(tempHome(), "not", "there yet");
    const path = awakePath({ MONAD_HOME: home });
    expect(path).toBe(join(home, "awake.json"));
    for (const setting of ["always", "never", "turns"] as const) {
      saveAwake(setting, path);
      expect(readAwake(path)).toBe(setting);
    }
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test("is the default where there is none, and where nobody can make anything of it", () => {
    const path = join(tempHome(), "awake.json");
    expect(readAwake(path)).toBe("turns");
    for (const text of ["", "{", '{"awake":"sometimes"}', '"always"']) {
      writeFileSync(path, text);
      expect(readAwake(path)).toBe("turns");
    }
    // A later monad may say more in it.
    writeFileSync(path, '{"awake":"always","until":"noon"}');
    expect(readAwake(path)).toBe("always");
  });
});
