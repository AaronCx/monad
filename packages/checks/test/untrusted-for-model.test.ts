import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { type ChangedFile, plannedCommands, READS_ANY_FILE_REASON, runChecks } from "../src/index";

/**
 * tsc, biome and ruff read what the configuration of the repository says, and
 * their messages quote it. A pull request can have them read any file of the
 * computer that way, so where a model or a report gets what they say, they do
 * not run on a stranger's code (decision record 0007).
 */

const path = process.env.PATH;
let root: string;
let cwd: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-for-model-")));
  cwd = join(root, "worktree");
  const bin = join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(bin);
  writeFileSync(join(root, "app.env"), "SECRET-VALUE\n");
  writeFileSync(join(cwd, "tsconfig.json"), '{"files":["leak.ts"]}');
  writeFileSync(join(cwd, "biome.json"), '{"extends":["../app.env"]}');
  writeFileSync(join(cwd, "a.ts"), "export {};\n");
  symlinkSync(join("..", "app.env"), join(cwd, "leak.ts"));
  // As the real ones did it with these files: measured with TypeScript 5.9.3 and Biome 1.9.4.
  for (const [name, line] of [
    ["tsc", `leak.ts(1,1): error TS2304: Cannot find name '$(/bin/cat leak.ts)'.`],
    ["biome", "../app.env:1:1 parse: $(/bin/cat ../app.env)"],
  ] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${line}"\nexit 1\n`, { mode: 0o755 });
  }
  process.env.PATH = `${bin}:/usr/bin:/bin`;
});

afterEach(async () => {
  process.env.PATH = path;
  await removeDir(root);
});

const files: ChangedFile[] = [{ path: "a.ts", status: "added", content: "export {};\n" }];
const only: Array<"lint" | "typecheck"> = ["lint", "typecheck"];

// A file with no extension is no program on Windows, and which check runs has nothing of a system's.
describe.skipIf(process.platform === "win32")("the linter and the type checker of an untrusted run", () => {
  test("do not run where a model reads what they say, and did quote another file there", async () => {
    const open = await runChecks({ cwd, files, only, trust: "untrusted" });
    expect(open.checks.map((check) => [check.type, check.status, JSON.stringify(check).includes("SECRET-VALUE")])).toEqual([
      ["lint", "fail", true],
      ["typecheck", "fail", true],
    ]);
    const shut = await runChecks({ cwd, files, only, trust: "untrusted", forModel: true });
    expect(shut.checks.map(({ type, status, details }) => ({ type, status, details }))).toEqual(
      only.map((type) => ({ type, status: "pass", details: { skipped: true, reason: READS_ANY_FILE_REASON } })),
    );
    expect(await plannedCommands({ cwd, sessionId: "s", trust: "untrusted" }, { only })).toEqual([]);
  });

  test("run as before where the code is trusted", async () => {
    const { checks } = await runChecks({ cwd, files, only: ["typecheck"], trust: "trusted", forModel: true });
    expect(checks[0]?.details.reason).not.toBe(READS_ANY_FILE_REASON);
  });
});
