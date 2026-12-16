import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint } from "@aaroncx/checks";
import { makeFixtureRepo, type FixtureRepo } from "../../../packages/checks/test/fixtures/make-repo";

/**
 * monad checks as a user runs it: the real CLI entry point against the
 * planted fixture repo. No daemon, no session, no vendor agent, no network.
 * Only cheap diff-scoped checks are selected so the command stays a wiring
 * test; packages/checks owns the per-check assertions.
 */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, args: string[]): RunResult {
  const proc = Bun.spawnSync([process.execPath, CLI_MAIN, ...args], {
    cwd,
    env: { ...process.env },
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

let repo: FixtureRepo;

beforeAll(() => {
  repo = makeFixtureRepo();
  // The fixture repo has no node_modules; point lint at this monorepo's
  // biome so a --full run here would still work, and prove the loader reads
  // .monad.yml from cwd.
  writeFileSync(
    join(repo.dir, ".monad.yml"),
    [
      "version: 1",
      "checks:",
      "  lint:",
      "    enabled: true",
      "    severity: fail",
      `    command: ${repo.biomeBin} check ${repo.planted.lintError.file}`,
      "",
    ].join("\n"),
  );
}, 120_000);

afterAll(() => {
  if (repo) {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

describe("monad checks", () => {
  test("--base main --only secrets --json exits 1 with the planted finding", () => {
    const result = runCli(repo.dir, ["checks", "--base", "main", "--only", "secrets", "--json"]);
    expect(result.code).toBe(1);
    const results = JSON.parse(result.stdout) as {
      checks: Array<{ type: string; status: string; details: Record<string, unknown> }>;
      hasFailures: boolean;
    };
    expect(results.checks.map((check) => check.type)).toEqual(["secrets"]);
    expect(results.hasFailures).toBe(true);
    const findings = results.checks[0]?.details.findings as Array<{ file: string; line: number }>;
    expect(findings).toContainEqual(
      expect.objectContaining({
        file: repo.planted.secret.file,
        line: repo.planted.secret.line,
      }),
    );
  });

  test("without --json it prints the checks table", () => {
    const result = runCli(repo.dir, ["checks", "--base", "main", "--only", "file_patterns"]);
    expect(result.stdout).toContain("| check | status | findings |");
    expect(result.stdout).toContain(repo.planted.envFile.file);
  });

  test("--staged sees the index, which is what a pre-commit hook runs", () => {
    writeFileSync(
      join(repo.dir, "src/staged-secret.ts"),
      ['// staged fixture file', 'export const api_key = "synthetic-fixture-credential-001";', ""].join(
        "\n",
      ),
    );
    execFileSync("git", ["add", "src/staged-secret.ts"], { cwd: repo.dir });
    const result = runCli(repo.dir, ["checks", "--staged", "--only", "secrets", "--json"]);
    expect(result.code).toBe(1);
    const results = JSON.parse(result.stdout) as {
      checks: Array<{ details: Record<string, unknown> }>;
    };
    const findings = results.checks[0]?.details.findings as Array<{ file: string; line: number }>;
    expect(findings).toContainEqual(
      expect.objectContaining({ file: "src/staged-secret.ts", line: 2 }),
    );
    execFileSync("git", ["reset", "-q"], { cwd: repo.dir });
    rmSync(join(repo.dir, "src/staged-secret.ts"), { force: true });
  });

  test("--untrusted takes the config from the base, not from the branch it judges", () => {
    const config = join(repo.dir, ".monad.yml");
    const before = readFileSync(config);
    writeFileSync(config, 'allow: ["src/**"]\n');
    try {
      const args = ["checks", "--base", "main", "--only", "secrets", "--json"];
      expect(runCli(repo.dir, args).code).toBe(0);
      expect(runCli(repo.dir, [...args, "--untrusted"]).code).toBe(1);
    } finally {
      writeFileSync(config, before);
    }
  });

  test("a bad flag fails with a message, not a stack trace", () => {
    const result = runCli(repo.dir, ["checks", "--only", "semantic"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("monad: unknown check semantic");
    expect(result.stderr).not.toContain("at ");
  });
});

/**
 * The pre-commit hook of docs/checks.md, fired by a real `git commit`. The
 * checks' own git commands run no hook (decision record 0009), and that must
 * not reach the commit that started them: the user's hook still runs, and
 * what it checks is the index being committed.
 */
describe("monad checks --staged as the user's pre-commit hook", () => {
  const SECRET = 'export const api_key = "synthetic-fixture-credential-002";\n';
  let root: string;
  let main: string;

  const gitIn = (cwd: string, ...args: string[]) => {
    const proc = Bun.spawnSync(["git", "-c", "user.name=f", "-c", "user.email=f@example.invalid", ...args], {
      cwd,
      env: { ...process.env },
    });
    return { code: proc.exitCode, output: `${proc.stdout}${proc.stderr}` };
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "monad-pre-commit-"));
    main = join(root, "main");
    mkdirSync(join(main, ".husky"), { recursive: true });
    gitIn(main, "init", "-q", "-b", "main");
    gitIn(main, "config", "core.autocrlf", "false");
    writeFileSync(join(main, "a.ts"), "export const a = 1;\n");
    // sh runs it on every OS: quoted, with forward slashes.
    const command = [process.execPath, CLI_MAIN].map((p) => `'${p.replaceAll("\\", "/")}'`).join(" ");
    const hook = join(main, ".husky", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\nexec ${command} checks --staged --only secrets,file_patterns\n`);
    chmodSync(hook, 0o755);
    gitIn(main, "add", "-A");
    gitIn(main, "update-index", "--chmod=+x", ".husky/pre-commit");
    expect(gitIn(main, "commit", "-q", "-m", "base").code).toBe(0);
    // Relative, as husky sets it, so a linked worktree has the hook too.
    gitIn(main, "config", "core.hooksPath", ".husky");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each(["the main checkout", "a linked worktree"])("in %s", (where) => {
    let cwd = main;
    if (where === "a linked worktree") {
      cwd = join(root, "linked");
      expect(gitIn(main, "worktree", "add", "-q", "-b", "linked", cwd).code).toBe(0);
    }
    writeFileSync(join(cwd, "b.ts"), `// ${where}\n`);
    gitIn(cwd, "add", "b.ts");
    const clean = gitIn(cwd, "commit", "-m", "clean");
    expect(clean.output).toContain("No secrets detected");
    expect(clean.code).toBe(0);

    // -a commits from an index of its own, which only the hook's environment names.
    writeFileSync(join(cwd, "b.ts"), SECRET);
    const blocked = gitIn(cwd, "commit", "-a", "-m", "secret");
    expect(blocked.output).toContain("b.ts:1");
    expect(blocked.code).not.toBe(0);
    expect(gitIn(cwd, "log", "--format=%s", "-1").output.trim()).toBe("clean");
  }, 60_000);
});

/**
 * `monad checks --untrusted --staged` on a pull request's changes staged in
 * the user's checkout (`git merge --squash`, or `gh pr diff | git apply
 * --index`): the checkout then holds the pull request's `.monad.yml` and
 * baseline, staged with the rest. Neither may decide what is reported about
 * the change (decision record 0009), so both are read at HEAD, the commit
 * the staged change goes on top of.
 */
describe("monad checks --untrusted --staged", () => {
  const SECRET = 'export const api_key = "synthetic-fixture-credential-003";\n';
  const ONLY = ["--only", "secrets,file_patterns", "--json"];
  let root: string;

  const gitIn = (cwd: string, ...args: string[]) => {
    const proc = Bun.spawnSync(["git", "-c", "user.name=f", "-c", "user.email=f@example.invalid", ...args], {
      cwd,
      env: { ...process.env },
    });
    expect(proc.exitCode).toBe(0);
  };

  /** The secrets check's status and findings, and the exit code. */
  const secrets = (cwd: string, args: string[]) => {
    const result = runCli(cwd, ["checks", ...args, ...ONLY]);
    const checks = (
      JSON.parse(result.stdout) as {
        checks: Array<{
          type: string;
          status: string;
          details: { findings?: Array<Record<string, unknown>> };
        }>;
      }
    ).checks;
    const check = checks.find((entry) => entry.type === "secrets");
    return { code: result.code, status: check?.status, findings: check?.details.findings ?? [] };
  };

  /**
   * A repository whose main has `atHead` in its one commit, and a pull
   * request adding SECRET and `theirs`, squash-merged into main's index.
   */
  const staged = (atHead: Record<string, string>, theirs: Record<string, string>) => {
    const dir = mkdtempSync(join(root, "repo-"));
    gitIn(dir, "init", "-q", "-b", "main");
    gitIn(dir, "config", "core.autocrlf", "false");
    for (const [path, content] of Object.entries({ "README.md": "base\n", ...atHead })) {
      writeFileSync(join(dir, path), content);
    }
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "base");
    gitIn(dir, "checkout", "-q", "-b", "pr");
    mkdirSync(join(dir, "src"), { recursive: true });
    for (const [path, content] of Object.entries({ "src/config.ts": SECRET, ...theirs })) {
      writeFileSync(join(dir, path), content);
    }
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "their pull request");
    gitIn(dir, "checkout", "-q", "main");
    gitIn(dir, "merge", "-q", "--squash", "pr");
    return dir;
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "monad-untrusted-staged-"));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ["checks.secrets.enabled: false", "checks:\n  secrets:\n    enabled: false\n"],
    ["checks.secrets.allow", "checks:\n  secrets:\n    allow: ['src/**']\n"],
    ["a top-level allow", "allow: ['src/**']\n"],
    ["checks.secrets.severity: warn", "checks:\n  secrets:\n    severity: warn\n"],
  ])("a staged .monad.yml with %s does not quiet the staged secret", (_name, yaml) => {
    const dir = staged({}, { ".monad.yml": yaml });
    // Trusted, the checkout's config is the user's, so it decides.
    expect(secrets(dir, ["--staged"]).code).toBe(0);
    const untrusted = secrets(dir, ["--untrusted", "--staged"]);
    expect([untrusted.code, untrusted.status]).toEqual([1, "fail"]);
    expect(untrusted.findings).toContainEqual(
      expect.objectContaining({ file: "src/config.ts", line: 1 }),
    );
  }, 30_000);

  test("the config at HEAD is the one that counts", () => {
    const dir = staged(
      { ".monad.yml": "checks:\n  secrets:\n    severity: warn\n" },
      { ".monad.yml": "checks:\n  secrets:\n    severity: fail\n" },
    );
    const untrusted = secrets(dir, ["--untrusted", "--staged"]);
    expect([untrusted.code, untrusted.status]).toEqual([0, "warn"]);
  }, 30_000);

  test("a staged baseline does not count, and the one at HEAD does", () => {
    const [finding] = secrets(staged({}, {}), ["--staged"]).findings;
    const baseline = `${JSON.stringify({
      version: 1,
      fingerprints: [
        fingerprint({
          check: "secrets",
          file: String(finding?.file),
          rule: String(finding?.pattern),
          redactedMatch: String(finding?.match),
        }),
      ],
    })}\n`;

    const theirs = staged({}, { ".monad-baseline.json": baseline });
    expect(secrets(theirs, ["--staged"]).code).toBe(0);
    expect(secrets(theirs, ["--untrusted", "--staged"]).code).toBe(1);

    const ours = staged({ ".monad-baseline.json": baseline }, {});
    expect(secrets(ours, ["--untrusted", "--staged"]).code).toBe(0);
  }, 60_000);

  test("before the first commit the defaults hold", () => {
    const dir = mkdtempSync(join(root, "unborn-"));
    gitIn(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/config.ts"), SECRET);
    writeFileSync(join(dir, ".monad.yml"), "checks:\n  secrets:\n    enabled: false\n");
    gitIn(dir, "add", "-A");
    expect(secrets(dir, ["--staged"]).code).toBe(0);
    const untrusted = secrets(dir, ["--untrusted", "--staged"]);
    expect([untrusted.code, untrusted.status]).toEqual([1, "fail"]);
  }, 30_000);
});
