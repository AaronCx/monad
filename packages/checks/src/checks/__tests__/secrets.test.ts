import { describe, test, expect } from "bun:test";
import { checkSecrets } from "../secrets";
import type { ChangedFile, SecretCheckConfig } from "../../types";

const defaultConfig: SecretCheckConfig = {
  enabled: true,
  severity: "fail",
};

function file(path: string, content: string, status: "added" | "modified" = "added"): ChangedFile {
  return { path, content, status };
}

describe("a path holding U+FFFD", () => {
  const CLEAN = "export const ok = 1;";
  const patterns = async (files: ChangedFile[], config: SecretCheckConfig) => {
    const result = await checkSecrets(files, config);
    return [result.status, (result.details.findings as any[]).map((f) => f.pattern)];
  };

  test("is reported even when the file is clean or skipped for its extension", async () => {
    const ambiguous = ["Ambiguous File Name"];
    expect(await patterns([file("a\uFFFD.ts", CLEAN)], defaultConfig)).toEqual(["fail", ambiguous]);
    expect(await patterns([file("a\uFFFD.png", "")], defaultConfig)).toEqual(["fail", ambiguous]);
    expect(await patterns([file("a\uFFFD.ts", CLEAN)], { ...defaultConfig, severity: "warn" })).toEqual([
      "warn",
      ambiguous,
    ]);
  });

  test("does not stand in for what the file's first line holds", async () => {
    const entropic = 'x = "aB3$kL9!mN2@pQ5#rS8^tU1&vW4*xY7";';
    expect((await patterns([file("plain.ts", entropic)], defaultConfig))[1]).toEqual(["High Entropy String"]);
    expect(await patterns([file("a\uFFFD.ts", entropic)], defaultConfig)).toEqual([
      "fail",
      ["Ambiguous File Name", "High Entropy String"],
    ]);
  });

  test("is not reported for a removed file or a path the config allows", async () => {
    const removed: ChangedFile = { path: "a\uFFFD.ts", content: "", status: "removed" };
    expect(await patterns([removed], defaultConfig)).toEqual(["pass", []]);
    const allow = { ...defaultConfig, allow: ["vendor/**"] };
    expect(await patterns([file("vendor/a\uFFFD.ts", CLEAN)], allow)).toEqual(["pass", []]);
  });
});

describe("Secret Scanner", () => {
  // === Should FAIL ===

  test("detects AWS access key", async () => {
    const files = [file("src/config.ts", 'const key = "AKIAIOSFODNN7EXAMPLE";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).length).toBeGreaterThan(0);
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("AWS"))).toBe(true);
  });

  test("detects GitHub PAT", async () => {
    const files = [file("src/auth.ts", 'const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijkl";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("GitHub"))).toBe(true);
  });

  test("detects OpenAI project key", async () => {
    const files = [file("src/ai.ts", 'const key = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("OpenAI"))).toBe(true);
  });

  test("detects Anthropic key", async () => {
    const files = [file("src/ai.ts", 'const key = "sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("Anthropic"))).toBe(true);
  });

  test("detects Stripe live key", async () => {
    const prefix = "sk_" + "live_";
    const files = [file("src/billing.ts", `const key = "${prefix}ABCDEFGHIJKLMNOPQRSTUVWXYZab";`)];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("Stripe"))).toBe(true);
  });

  test("detects private key header", async () => {
    const files = [file("certs/key.pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQ...")];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("Private Key"))).toBe(true);
  });

  test("detects PostgreSQL connection string", async () => {
    const files = [file("src/db.ts", 'const url = "postgres://user:password@host:5432/db";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("PostgreSQL"))).toBe(true);
  });

  test("detects generic password assignment", async () => {
    const files = [file("src/config.ts", 'password = "my_super_secret_123!"')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern.includes("Password"))).toBe(true);
  });

  test("detects Supabase JWT", async () => {
    // Synthetic fixture: standard JWT header + redacted payload/signature so it
    // exercises the Supabase JWT regex without embedding a service_role token that
    // provider secret-scanners flag as a real credential.
    const files = [file("src/config.ts", 'SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.REDACTED_TEST_PAYLOAD.REDACTED_TEST_SIGNATURE')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("entropy-only finding caps at warn (medium severity) even with severity=fail", async () => {
    // High-entropy random-looking token — flags entropy scanner but not any regex pattern.
    const files = [file("src/config.ts", 'const val = "Zk3$mP9xQ2qR7wN4vBjc8F5tY6uHpI";')];
    const result = await checkSecrets(files, defaultConfig);
    // PR-2: medium-severity findings cap at warn even when severity=fail. The old behaviour
    // hard-blocked on a single entropy guess.
    expect(result.status).toBe("warn");
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "High Entropy String")).toBe(true);
  });

  test("setting severity=warn downgrades even high-confidence regex matches to warn", async () => {
    const warnConfig: SecretCheckConfig = { enabled: true, severity: "warn" };
    const files = [file("src/config.ts", 'const key = "AKIAIOSFODNN7EXAMPLE";')];
    const result = await checkSecrets(files, warnConfig);
    expect(result.status).toBe("warn");
  });

  test("entropy_threshold config silences findings below the new threshold", async () => {
    const looseConfig: SecretCheckConfig = { enabled: true, severity: "fail", entropy_threshold: 7.0 };
    const files = [file("src/config.ts", 'const val = "aK3$mP9xL2qR7wN4vB8jcF5tY6u";')];
    const result = await checkSecrets(files, looseConfig);
    expect(result.status).toBe("pass");
  });

  test("PR-3: path allowlist silences findings in matched files", async () => {
    const cfg: SecretCheckConfig = { enabled: true, severity: "fail" };
    const files = [file("config.example", 'const key = "AKIAIOSFODNN7EXAMPLE";')];
    const result = await checkSecrets(files, cfg, { allow: ["**/*.example"] });
    expect(result.status).toBe("pass");
    expect((result.details.findings as any[]).length).toBe(0);
  });

  test("PR-3: per-check allow merges with top-level allow", async () => {
    const cfg: SecretCheckConfig = {
      enabled: true,
      severity: "fail",
      allow: ["**/fixtures/**"],
    };
    const files = [file("packages/x/fixtures/key.ts", 'const key = "AKIAIOSFODNN7EXAMPLE";')];
    const result = await checkSecrets(files, cfg);
    expect(result.status).toBe("pass");
  });

  test("PR-3: inline // lastgate-ignore suppresses a finding", async () => {
    const cfg: SecretCheckConfig = { enabled: true, severity: "fail" };
    const files = [file("src/x.ts", 'const k = "AKIAIOSFODNN7EXAMPLE"; // lastgate-ignore')];
    const result = await checkSecrets(files, cfg);
    expect(result.status).toBe("pass");
  });

  test("PR-3: baseline fingerprint suppresses a previously-accepted finding", async () => {
    const cfg: SecretCheckConfig = { enabled: true, severity: "fail" };
    const files = [file("src/x.ts", 'const k = "AKIAIOSFODNN7EXAMPLE";')];

    // First run with no baseline → fail, collect fingerprints
    const first = await checkSecrets(files, cfg);
    expect(first.status).toBe("fail");
    const { fingerprint } = await import("../../config/allowlist");
    const fingerprints = (first.details.findings as any[]).map((f) =>
      fingerprint({ check: "secrets", file: f.file, rule: f.pattern, redactedMatch: f.match }),
    );
    const baseline = new Set(fingerprints);

    // Second run with baseline → pass (all findings suppressed)
    const second = await checkSecrets(files, cfg, { baseline });
    expect(second.status).toBe("pass");
  });

  // === Should PASS ===

  test("passes normal TypeScript code with no secrets", async () => {
    const files = [file("src/utils.ts", `
export function add(a: number, b: number): number {
  return a + b;
}
const greeting = "Hello World";
`)];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("passes env var reference (process.env)", async () => {
    const files = [file("src/config.ts", 'const key = process.env.API_KEY;')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("passes .env.example with placeholders", async () => {
    const files = [file(".env.example", "API_KEY=your_key_here\nDATABASE_URL=your_database_url")];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("passes short high-entropy string under 20 chars", async () => {
    const files = [file("src/config.ts", 'const id = "xK9mP2qL";')];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("scans a file with a binary extension for known shapes, not for random-looking strings", async () => {
    // The pull request picks the name, so the name cannot hide a key.
    const files = [file("assets/image.png", "AKIAIOSFODNN7EXAMPLE some binary content")];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    const random = 'const x = "xK9aQz7LmW2pRt5VbN8cYd4Hf6Gj3Ss1Tu0Ee";';
    expect((await checkSecrets([file("src/a.ts", random)], defaultConfig)).status).toBe("warn");
    expect((await checkSecrets([file("assets/a.png", random)], defaultConfig)).status).toBe("pass");
  });

  test("skips removed files", async () => {
    const files: ChangedFile[] = [{ path: "src/old.ts", content: 'const key = "AKIAIOSFODNN7EXAMPLE";', status: "removed" }];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  test("passes empty file", async () => {
    const files = [file("src/empty.ts", "")];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("pass");
  });

  // === Custom Patterns ===

  test("detects custom pattern from config", async () => {
    const config: SecretCheckConfig = {
      ...defaultConfig,
      custom_patterns: [{
        name: "Internal Billing Key",
        pattern: "INTERNAL_[A-Z]+_KEY=[A-Za-z0-9]{32,}",
        severity: "critical",
      }],
    };
    const files = [file("src/billing.ts", "INTERNAL_BILLING_KEY=abcdefghijklmnopqrstuvwxyz123456")];
    const result = await checkSecrets(files, config);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "Internal Billing Key")).toBe(true);
  });

  test("skips invalid custom pattern instead of throwing", async () => {
    const config: SecretCheckConfig = {
      ...defaultConfig,
      custom_patterns: [
        { name: "Broken Regex", pattern: "(unclosed[group", severity: "critical" },
        { name: "Valid Key", pattern: "VALID_KEY=[A-Za-z0-9]{16,}", severity: "critical" },
      ],
    };
    const files = [file("src/keys.ts", "VALID_KEY=abcdefghijklmnop1234")];
    const result = await checkSecrets(files, config);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "Valid Key")).toBe(true);
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "Broken Regex")).toBe(false);
  });

  test("skips custom patterns longer than 256 chars", async () => {
    const config: SecretCheckConfig = {
      ...defaultConfig,
      custom_patterns: [{
        name: "Oversized Pattern",
        pattern: "A".repeat(300),
        severity: "critical",
      }],
    };
    const files = [file("src/keys.ts", "A".repeat(300))];
    const result = await checkSecrets(files, config);
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "Oversized Pattern")).toBe(false);
  });

  test("does not run custom patterns against very long lines", async () => {
    const config: SecretCheckConfig = {
      ...defaultConfig,
      custom_patterns: [{
        name: "Marker Key",
        pattern: "MARKER_KEY=[A-Za-z0-9]{16,}",
        severity: "critical",
      }],
    };
    const longLine = `MARKER_KEY=abcdefghijklmnop1234 ${"x ".repeat(3000)}`;
    const files = [file("src/long.ts", longLine)];
    const result = await checkSecrets(files, config);
    expect((result.details.findings as any[]).some((f: any) => f.pattern === "Marker Key")).toBe(false);
  });

  // === Edge Cases ===

  test("reports multiple secrets on different lines", async () => {
    const files = [file("src/config.ts", `
const aws = "AKIAIOSFODNN7EXAMPLE";
const gh = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijkl";
password = "my_super_secret_123!"
`)];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).length).toBeGreaterThanOrEqual(3);
  });

  test("detects multiline private key", async () => {
    const files = [file("certs/server.key", `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgHcTz6sE2I2yPB
-----END RSA PRIVATE KEY-----`)];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
  });

  test("handles very large file without timeout", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 10000; i++) {
      lines.push(`const line${i} = "normal code line ${i}";`);
    }
    lines.push('const secret = "AKIAIOSFODNN7EXAMPLE";');
    const files = [file("src/large.ts", lines.join("\n"))];
    const result = await checkSecrets(files, defaultConfig);
    expect(result.status).toBe("fail");
    expect((result.details.findings as any[]).length).toBeGreaterThan(0);
  });
});

describe("Secret Scanner on CRLF content", () => {
  const secret = 'export const api_key = "synthetic-fixture-credential-000";';
  const crlf = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;
  const marker = { name: "Fixture marker", pattern: "fixture-marker-[0-9]+$" };
  const findings = (result: { details: Record<string, unknown> }) =>
    result.details.findings as Array<{ file: string; line: number; pattern: string }>;

  test("a built-in pattern hits on the right line of whole-file content", async () => {
    const result = await checkSecrets([file("src/a.ts", crlf("// one", "const two = 2;", secret))], defaultConfig);
    expect(findings(result).map((f) => f.line)).toEqual([3]);
  });

  test("a custom $-anchored pattern hits a CRLF line", async () => {
    const result = await checkSecrets(
      [file("src/a.ts", crlf("const one = 1;", "// fixture-marker-123"))],
      { ...defaultConfig, custom_patterns: [marker] },
    );
    expect(findings(result)).toContainEqual(
      expect.objectContaining({ file: "src/a.ts", line: 2, pattern: "Fixture marker" }),
    );
  });

  test("the same holds for UTF-16 text, whose carriage return has a NUL behind it", async () => {
    const utf16 = Buffer.from(crlf("const one = 1;", "// fixture-marker-123"), "utf16le").toString("utf8");
    const result = await checkSecrets([file("src/a.ts", utf16)], {
      ...defaultConfig,
      custom_patterns: [marker],
    });
    expect(findings(result).map((f) => `${f.line}:${f.pattern}`)).toEqual(["2:Fixture marker"]);
  });

  test("the same holds for added lines parsed from a patch of a CRLF file", async () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,3 @@",
      " const one = 1;\r",
      `+${secret}\r`,
      "+// fixture-marker-123\r",
      "",
    ].join("\n");
    const changed: ChangedFile = {
      path: "src/a.ts",
      status: "modified",
      content: crlf("const one = 1;", secret, "// fixture-marker-123"),
      patch,
    };
    const result = await checkSecrets([changed], { ...defaultConfig, custom_patterns: [marker] });
    expect(findings(result).map((f) => `${f.line}:${f.pattern}`).sort()).toEqual([
      "2:Generic API Key Assignment",
      "3:Fixture marker",
    ]);
  });

  test("monad-ignore comments on CRLF lines still suppress", async () => {
    const result = await checkSecrets(
      [
        file(
          "src/a.ts",
          crlf(`${secret} // monad-ignore`, "// monad-ignore-next-line", secret, secret),
        ),
      ],
      defaultConfig,
    );
    expect(findings(result).map((f) => f.line)).toEqual([4]);
  });
});

/**
 * The daemon scans a pull request on the event loop that serves every
 * session, and the pull request chooses what there is to find.
 */
describe("a file with very many findings", () => {
  const KEY = (i: number) => `AKIA${String(i).padStart(16, "0")}`;
  const lines = (n: number, line: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => line(i)).join("\n");

  test.each([
    ["one a line", lines(16_000, (i) => `k${i}=${KEY(i)}`), 16_000],
    ["high entropy ones", lines(16_000, (i) => `${i}xK9aQz7LmW2pRt5VbN8cYd4Hf6Gj3Ss1Tu0Ee`), 16_000],
    ["all on one line", `pwd='${"x".repeat(8)}' `.repeat(50_000), 50_000],
  ])("%s: the time grows with the file, not with its square", async (_what, content, count) => {
    const started = performance.now();
    const result = await checkSecrets([file("a.ts", content)], defaultConfig);
    expect(result.details.count).toBe(count);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 120_000);

  test("the event loop keeps turning", async () => {
    let turns = 0;
    const timer = setInterval(() => turns++, 1);
    await checkSecrets([file("a.ts", `${lines(2_000, KEY)}\n${"a\n".repeat(300_000)}`)], defaultConfig);
    clearInterval(timer);
    expect(turns).toBeGreaterThan(0);
  }, 120_000);

  test("a hundred are listed, then the most severe of the others", async () => {
    const content = lines(150, (i) => (i === 120 ? KEY(i) : `password = 'fixture-${i}'`));
    const { status, summary, details } = await checkSecrets(
      [file("a.ts", content), file("b.ts", KEY(7))],
      defaultConfig,
    );
    expect([status, details.count]).toEqual(["fail", 151]);
    expect(summary).toBe("Found 151 potential secret(s) including CRITICAL");
    const findings = details.findings as any[];
    expect(findings.slice(0, 100).map((f) => `${f.file}:${f.line}`)).toEqual(
      Array.from({ length: 100 }, (_, i) => `a.ts:${i + 1}`),
    );
    expect(findings.slice(100)).toEqual([
      {
        file: "a.ts",
        line: 121,
        pattern: "AWS Access Key ID",
        match: "AKIA***0120",
        severity: "critical",
        message: "the most severe of 50 more in this file",
      },
      expect.objectContaining({ file: "b.ts", line: 1 }),
    ]);
  });
});
