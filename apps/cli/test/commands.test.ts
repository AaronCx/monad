import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewReport } from "@aaroncx/protocol";
import { parseChecksFlags } from "../src/checks.ts";
import { parseGcFlags, parseOlderThanDays } from "../src/gc.ts";
import { ghBin, parsePrArg, resolveTrust } from "../src/gh.ts";
import { formatReviewReport, parseReviewFlags, reviewExitCode } from "../src/review.ts";

/**
 * Flag parsing and exit-code mapping for the M2 commands. These are the
 * decisions a user feels immediately (a typo'd flag, a wrong exit code in a
 * hook or in CI), so they are unit tested away from the daemon.
 */

const ghDirs: string[] = [];
afterAll(() => {
  for (const dir of ghDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("--help behind a command", () => {
  const home = mkdtempSync(join(tmpdir(), "monad-help-"));
  ghDirs.push(home);
  const monad = async (...args: string[]) => {
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), ...args], { cwd: home, env: { ...process.env, HOME: home, MONAD_HOME: join(home, "state") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { out, err, code };
  };

  test.each(["run --help", "run -h", "attach --help", "review --help", "checks --help", "gc -h", "ls --help", "daemon --help", "daemon start --help", "device pair --help", "project add --help", "exec --help", "acp-stdio --help", "setup --help"])(
    "monad %s shows what there is and does nothing",
    async (line) => {
      const { out, err, code } = await monad(...line.split(" "));
      expect([out.startsWith("monad: sessions that outlive"), out.includes("Usage: monad <command>"), err, code]).toEqual([true, true, "", 0]);
      expect(existsSync(join(home, "state"))).toBe(false);
    },
    30_000,
  );

  test("where it is the value of a flag, it is that", async () => {
    // The instruction of an exec that is refused for its policy, before anything runs.
    const { err, code } = await monad("exec", "--policy", "sandbox", "--backend", "native:ollama/x", "--", "--help");
    expect([err.includes("--policy sandbox"), code]).toEqual([true, 2]);
  }, 30_000);
});

describe("parseReviewFlags", () => {
  test("takes a bare PR number with no flags", () => {
    expect(parseReviewFlags(["42"])).toEqual({
      pr: "42",
      full: false,
      post: false,
      fix: false,
      noInstall: false,
      backend: "claude-acp",
    });
  });

  test("takes a URL and every flag", () => {
    const flags = parseReviewFlags([
      "https://github.com/AaronCx/monad/pull/7",
      "--full",
      "--post",
      "--fix",
      "--no-install",
      "--backend",
      "claude",
    ]);
    expect(flags.pr).toBe("https://github.com/AaronCx/monad/pull/7");
    expect(flags.full).toBe(true);
    expect(flags.post).toBe(true);
    expect(flags.fix).toBe(true);
    expect(flags.noInstall).toBe(true);
    expect(flags.backend).toBe("claude-acp");
  });

  test("--trust and --no-trust set the level; --install opts into installing", () => {
    expect(parseReviewFlags(["1"]).trust).toBeUndefined();
    expect(parseReviewFlags(["1", "--trust"]).trust).toBe("trusted");
    expect(parseReviewFlags(["1", "--no-trust"]).trust).toBe("untrusted");
    expect(parseReviewFlags(["1", "--install"]).install).toBe(true);
    expect(() => parseReviewFlags(["1", "--install", "--no-install"])).toThrow(
      "mutually exclusive",
    );
  });

  test("rejects a missing PR, an unknown flag, a second PR, and another backend", () => {
    expect(() => parseReviewFlags([])).toThrow("needs a PR number or URL");
    expect(() => parseReviewFlags(["1", "--deep"])).toThrow("unknown flag --deep");
    expect(() => parseReviewFlags(["1", "2"])).toThrow("takes one PR");
    for (const [value, name] of [["codex", "Codex"], ["codex-acp", "Codex"], ["opencode", "opencode"], ["opencode-acp", "opencode"]] as const) {
      expect(() => parseReviewFlags(["1", "--backend", value])).toThrow(`${name} is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.`);
    }
    expect(() => parseReviewFlags(["1", "--backend", "native:ollama/m"])).toThrow("unknown backend native:ollama/m: a review runs only with claude-acp");
    expect(() => parseReviewFlags(["1", "--backend"])).toThrow("--backend needs a value: claude-acp, the only one for a review");
  });
});

describe("parsePrArg", () => {
  test("a bare number stays repo-relative; a URL carries its repo", () => {
    expect(parsePrArg("42")).toEqual({ number: 42 });
    expect(parsePrArg("https://github.com/AaronCx/monad/pull/7")).toEqual({
      number: 7,
      repo: "AaronCx/monad",
    });
    expect(parsePrArg("https://github.com/AaronCx/monad/pull/7/files")).toEqual({
      number: 7,
      repo: "AaronCx/monad",
    });
  });

  test("rejects anything else", () => {
    expect(() => parsePrArg("main")).toThrow("cannot parse main");
    expect(() => parsePrArg("0")).toThrow("cannot parse 0");
  });
});

describe("resolveTrust", () => {
  /**
   * Decision record 0009. The gh stand-in prints whatever permission the test
   * asked for, so the decision itself is what is under test, not gh. It is a
   * script run by the bun running these tests, which works on every OS where
   * a shebang script does not.
   */
  function fakeGh(permission: string, exitCode = 0): string[] {
    const dir = mkdtempSync(join(tmpdir(), "monad-trust-gh-"));
    ghDirs.push(dir);
    const path = join(dir, "gh.ts");
    writeFileSync(
      path,
      [`console.log(${JSON.stringify(permission)});`, `process.exit(${exitCode});`, ""].join("\n"),
    );
    return [process.execPath, path];
  }

  const sameRepoPr = {
    repo: "AaronCx/monad",
    number: 7,
    isCrossRepository: false,
    authorLogin: "AaronCx",
  };

  test("a same-repo PR from a writer is trusted", async () => {
    for (const permission of ["admin", "maintain", "write"]) {
      const result = await resolveTrust(fakeGh(permission), sameRepoPr, process.cwd());
      expect(result.trust).toBe("trusted");
      expect(result.reason).toContain(permission);
    }
  });

  test("a same-repo PR from a reader is untrusted", async () => {
    const result = await resolveTrust(fakeGh("read"), sameRepoPr, process.cwd());
    expect(result.trust).toBe("untrusted");
    expect(result.reason).toContain("read");
  });

  test("a fork PR is untrusted without asking gh anything", async () => {
    const result = await resolveTrust(
      fakeGh("admin"),
      { ...sameRepoPr, isCrossRepository: true },
      process.cwd(),
    );
    expect(result.trust).toBe("untrusted");
    expect(result.reason).toContain("fork");
  });

  test("an unknown origin, author, or failed permission lookup is untrusted", async () => {
    // isCrossRepository absent: gh did not say, so monad does not assume.
    expect(
      (await resolveTrust(fakeGh("admin"), { ...sameRepoPr, isCrossRepository: undefined }, process.cwd()))
        .trust,
    ).toBe("untrusted");
    expect(
      (await resolveTrust(fakeGh("admin"), { ...sameRepoPr, authorLogin: undefined }, process.cwd()))
        .trust,
    ).toBe("untrusted");
    expect(
      (await resolveTrust(fakeGh("boom", 1), sameRepoPr, process.cwd())).trust,
    ).toBe("untrusted");
  });

  test("an author login that is not a login is refused before it reaches argv", async () => {
    const result = await resolveTrust(
      fakeGh("admin"),
      { ...sameRepoPr, authorLogin: "../../../etc/passwd" },
      process.cwd(),
    );
    expect(result.trust).toBe("untrusted");
    expect(result.reason).toContain("author could not be identified");
  });
});

describe("ghBin", () => {
  test("MONAD_GH_BIN overrides the binary", () => {
    expect(ghBin({})).toEqual(["gh"]);
    expect(ghBin({ MONAD_GH_BIN: "  " })).toEqual(["gh"]);
    expect(ghBin({ MONAD_GH_BIN: "/tmp/fake-gh" })).toEqual(["/tmp/fake-gh"]);
  });

  test("a command line in MONAD_GH_BIN is split on whitespace, like MONAD_BACKEND_CMD", () => {
    expect(ghBin({ MONAD_GH_BIN: " /usr/local/bin/bun   fixtures/fake-gh.ts " })).toEqual([
      "/usr/local/bin/bun",
      "fixtures/fake-gh.ts",
    ]);
  });

  test("a path to an existing file is taken whole, spaces and all", () => {
    // Like C:\Program Files\GitHub CLI\gh.exe.
    const dir = mkdtempSync(join(tmpdir(), "monad gh bin "));
    ghDirs.push(dir);
    const gh = join(dir, "GitHub CLI", "gh.exe");
    mkdirSync(join(dir, "GitHub CLI"));
    writeFileSync(gh, "");
    expect(ghBin({ MONAD_GH_BIN: ` ${gh} ` })).toEqual([gh]);
  });
});

const REPORT: ReviewReport = {
  summary: "Looks fine.",
  verdict: "comment",
  checks_acknowledged: true,
  findings: [
    { path: "a.ts", line: 3, severity: "high", title: "unchecked index", body: "guard it" },
    { path: "b.ts", severity: "nit", title: "stray space", body: "trim it" },
  ],
};

describe("reviewExitCode", () => {
  test("0 for looks_good and comment with no failing check", () => {
    for (const verdict of ["looks_good", "comment"] as const) {
      expect(
        reviewExitCode({
          structured: true,
          report: { ...REPORT, verdict },
          checksFailed: false,
        }),
      ).toBe(0);
    }
  });

  test("1 for needs_changes, for a failing check, and for an unstructured report", () => {
    expect(
      reviewExitCode({
        structured: true,
        report: { ...REPORT, verdict: "needs_changes" },
        checksFailed: false,
      }),
    ).toBe(1);
    expect(reviewExitCode({ structured: true, report: REPORT, checksFailed: true })).toBe(1);
    expect(
      reviewExitCode({
        structured: false,
        report: { structured: false, raw: "no json block here" },
        checksFailed: false,
      }),
    ).toBe(1);
  });
});

describe("formatReviewReport", () => {
  test("summary, verdict, findings grouped by severity, then the checks table", () => {
    const printed = formatReviewReport(REPORT, "| check | status | findings |");
    expect(printed.indexOf("Looks fine.")).toBeLessThan(printed.indexOf("verdict: comment"));
    expect(printed.indexOf("high (1):")).toBeLessThan(printed.indexOf("nit (1):"));
    expect(printed).toContain("unchecked index (a.ts:3)");
    // A finding with no line prints the bare path.
    expect(printed).toContain("stray space (b.ts)");
    expect(printed.indexOf("| check | status | findings |")).toBeGreaterThan(
      printed.indexOf("nit (1):"),
    );
  });

  test("an unstructured report prints the raw text instead of pretending", () => {
    const printed = formatReviewReport({ structured: false, raw: "I forgot the json." }, "table");
    expect(printed).toContain("no parsable ReviewReport json block");
    expect(printed).toContain("I forgot the json.");
  });
});

describe("parseChecksFlags", () => {
  test("defaults to a base-branch run", () => {
    expect(parseChecksFlags([])).toEqual({ staged: false, full: false, json: false });
  });

  test("takes --staged, --base, --only, --full, --json", () => {
    expect(parseChecksFlags(["--staged", "--json"])).toMatchObject({ staged: true, json: true });
    expect(parseChecksFlags(["--base", "origin/main", "--full"])).toMatchObject({
      base: "origin/main",
      full: true,
    });
    expect(parseChecksFlags(["--only", "secrets, lint"]).only).toEqual(["secrets", "lint"]);
  });

  test("rejects a bad check name, a missing value, and --staged with --base", () => {
    expect(() => parseChecksFlags(["--only", "semantic"])).toThrow("unknown check semantic");
    expect(() => parseChecksFlags(["--base"])).toThrow("--base needs a ref");
    expect(() => parseChecksFlags(["--staged", "--base", "main"])).toThrow(
      "mutually exclusive",
    );
    expect(() => parseChecksFlags(["--fix"])).toThrow("unknown flag --fix");
  });
});

describe("parseOlderThanDays", () => {
  test("days, hours, and minutes", () => {
    expect(parseOlderThanDays("7d")).toBe(7);
    expect(parseOlderThanDays("12")).toBe(12);
    expect(parseOlderThanDays("12h")).toBeCloseTo(0.5, 10);
    expect(parseOlderThanDays("30m")).toBeCloseTo(30 / 1440, 10);
  });

  test("rejects junk", () => {
    expect(() => parseOlderThanDays("soon")).toThrow("cannot parse soon");
    expect(() => parseOlderThanDays("-1d")).toThrow("cannot parse -1d");
  });

  test("gc defaults to 7 days", () => {
    expect(parseGcFlags([])).toEqual({ olderThanDays: 7 });
    expect(parseGcFlags(["--older-than", "1d"])).toEqual({ olderThanDays: 1 });
    expect(() => parseGcFlags(["--older-than"])).toThrow("needs a duration");
    expect(() => parseGcFlags(["--all"])).toThrow("unknown flag --all");
  });
});
