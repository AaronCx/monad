import { describe, test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkTypecheck, parseTscOutput } from "../typecheck";
import type { Finding } from "../../types";

const defaultConfig = { enabled: true, severity: "fail" as const, timeout: 60 };

/**
 * The typechecker is DETECTED by reading package.json, so dropping
 * `checks.typecheck.command` from an untrusted config does not stop the PR
 * from choosing what runs: `bun run typecheck` runs whatever the PR wrote in
 * `scripts.typecheck` (decision record 0009).
 */
describe("Type Check trust boundary", () => {
  function repoWithTypecheckScript(): { dir: string; canary: string } {
    const dir = mkdtempSync(join(tmpdir(), "typecheck-trust-"));
    const canary = join(dir, "CANARY");
    // Forward slashes: on Windows bun runs scripts through Bun Shell, where a
    // backslash is an escape, so a native path would make the trusted run
    // touch some other file and the untrusted "absent" checks pass vacuously.
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", scripts: { typecheck: `touch ${canary.replaceAll("\\", "/")}` } }),
    );
    return { dir, canary };
  }

  test("untrusted does not run the PR's package.json typecheck script", async () => {
    const { dir, canary } = repoWithTypecheckScript();
    try {
      const result = await checkTypecheck({ ...defaultConfig, cwd: dir, trust: "untrusted" } as never);
      expect(result.status).toBe("pass");
      expect((result.details as { skipped?: boolean }).skipped).toBe(true);
      expect(String((result.details as { reason?: string }).reason)).toContain(
        "untrusted PR: the package.json typecheck script is not run",
      );
      expect(existsSync(canary)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an absent trust level is the untrusted one: default deny", async () => {
    const { dir, canary } = repoWithTypecheckScript();
    try {
      const result = await checkTypecheck({ ...defaultConfig, cwd: dir } as never);
      expect((result.details as { skipped?: boolean }).skipped).toBe(true);
      expect(existsSync(canary)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("trusted still runs it, which is the M2 behavior", async () => {
    const { dir, canary } = repoWithTypecheckScript();
    try {
      const result = await checkTypecheck({ ...defaultConfig, cwd: dir, trust: "trusted" } as never);
      expect((result.details as { command?: string }).command).toBe("bun run typecheck");
      expect(existsSync(canary)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("untrusted runs neither pyright nor mypy, whatever is installed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "typecheck-trust-"));
    try {
      writeFileSync(join(dir, "pyproject.toml"), "[tool.pyright]\n");
      const result = await checkTypecheck({ ...defaultConfig, cwd: dir, trust: "untrusted" } as never);
      expect([result.status, result.details.skipped, result.details.command]).toEqual(["pass", true, undefined]);
      expect(String(result.details.reason)).toContain("pyright and mypy are not run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an explicit config command is a trusted-only field and still wins", async () => {
    const { dir, canary } = repoWithTypecheckScript();
    // Exits 0 on every OS: the bun running these tests, not a true binary a
    // Windows PATH does not have.
    const command = `${process.execPath} -e process.exit(0)`;
    try {
      const result = await checkTypecheck({
        ...defaultConfig,
        cwd: dir,
        trust: "trusted",
        command,
      } as never);
      expect((result.details as { command?: string }).command).toBe(command);
      expect(existsSync(canary)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseTscOutput", () => {
  const diagnostics = [
    "src/a.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(10,1): error TS2304: Cannot find name 'x'.",
    "",
  ];
  const expected: Finding[] = [
    {
      file: "src/a.ts",
      line: 2,
      rule: "TS2322",
      message: "Type 'string' is not assignable to type 'number'.",
      severity: "high",
    },
    { file: "src/b.ts", line: 10, rule: "TS2304", message: "Cannot find name 'x'.", severity: "high" },
  ];

  test("reads LF output", () => {
    expect(parseTscOutput(diagnostics.join("\n"))).toEqual(expected);
  });

  test("reads CRLF output, which tsc writes on Windows", () => {
    expect(parseTscOutput(diagnostics.join("\r\n"))).toEqual(expected);
  });
});
