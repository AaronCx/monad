import { copyFile, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustLevel } from "../config/loader";
import { type CommandRunner, runCommand } from "../exec";
import type { ChangedFile, CheckResult, DependencyCheckConfig } from "../types";

/** The lockfiles an audit reads, whichever the project has. */
const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

/** Copies every package.json below `from` to the same place below `to`. */
async function copyManifests(from: string, to: string): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
      await copyManifests(join(from, entry.name), join(to, entry.name));
    } else if (entry.isFile() && entry.name === "package.json") {
      await mkdir(to, { recursive: true });
      await copyFile(join(from, entry.name), join(to, entry.name));
    }
  }
}

/**
 * Copies what an audit of `cwd` is about into `dir`, and nothing else, for
 * auditing code nobody vouches for (decision record 0009): the lockfile, and
 * every manifest, without which no auditor takes a workspace's lockfile. A
 * package manager takes the registry it asks, and the credential it sends,
 * from an .npmrc, a bunfig.toml or an .env where it runs, and those can put any
 * variable of this process's environment in that credential. The user's own
 * configuration still applies.
 *
 * Only regular files: a symlink could name any file of the machine.
 */
async function copyAuditInputs(cwd: string, dir: string): Promise<void> {
  for (const name of LOCKFILES) {
    if ((await lstat(join(cwd, name)).catch(() => undefined))?.isFile()) {
      await copyFile(join(cwd, name), join(dir, name));
    }
  }
  await copyManifests(cwd, dir);
}

/** The JSON object an auditor printed, which may follow a banner. */
function printedJson(output: string): object | undefined {
  try {
    return JSON.parse(output.slice(Math.max(0, output.indexOf("{"))));
  } catch {
    return undefined;
  }
}

interface VulnerabilityFinding {
  package: string;
  severity: string;
  title: string;
  url?: string;
}

function parseNpmAuditJson(output: string): VulnerabilityFinding[] {
  const findings: VulnerabilityFinding[] = [];
  try {
    const data = JSON.parse(output);

    if (data.vulnerabilities) {
      for (const [pkg, info] of Object.entries(data.vulnerabilities)) {
        const vuln = info as { severity: string; via: Array<{ title?: string; url?: string }> };
        const via = Array.isArray(vuln.via) ? vuln.via[0] : undefined;
        findings.push({
          package: pkg,
          severity: vuln.severity ?? "unknown",
          title: (via && typeof via === "object" && via.title) ? via.title : `Vulnerability in ${pkg}`,
          url: via && typeof via === "object" ? via.url : undefined,
        });
      }
    }

    if (data.advisories) {
      for (const advisory of Object.values(data.advisories)) {
        const adv = advisory as { module_name: string; severity: string; title: string; url: string };
        findings.push({
          package: adv.module_name,
          severity: adv.severity,
          title: adv.title,
          url: adv.url,
        });
      }
    }
  } catch {
    // Non-JSON output
  }
  return findings;
}

/**
 * Parse `bun audit --json` output. bun uses its own schema — a top-level object
 * keyed by package name, each value an array of advisory objects — which the
 * npm parser cannot read, and it prints a version banner before the JSON body.
 * Exported for unit testing against a captured fixture.
 */
export function parseBunAuditJson(output: string): VulnerabilityFinding[] {
  const findings: VulnerabilityFinding[] = [];
  const start = output.indexOf("{");
  if (start === -1) return findings;
  try {
    const data = JSON.parse(output.slice(start)) as Record<string, unknown>;
    for (const [pkg, advisories] of Object.entries(data)) {
      if (!Array.isArray(advisories)) continue;
      for (const a of advisories) {
        if (!a || typeof a !== "object") continue;
        const adv = a as { title?: string; url?: string; severity?: string };
        findings.push({
          package: pkg,
          severity: adv.severity ?? "unknown",
          title: adv.title ?? `Vulnerability in ${pkg}`,
          url: adv.url,
        });
      }
    }
  } catch {
    // Non-JSON output
  }
  return findings;
}

/**
 * package.json keys that cannot affect dependency resolution. A change confined
 * to these never requires a lockfile update — bun.lock records only the
 * workspace name and dependency graph, so `bun install` after a license or
 * repository edit leaves it byte-identical and the drift warning would be
 * unsatisfiable. Includes the nested keys of the allowed object-valued fields
 * (repository/bugs/author/funding: type, url, email, directory). "name" is
 * deliberately absent: bun.lock mirrors the workspace name, so renames are
 * real drift.
 */
const NON_RESOLUTION_PACKAGE_KEYS = new Set([
  "version",
  "description",
  "keywords",
  "homepage",
  "bugs",
  "license",
  "author",
  "contributors",
  "funding",
  "repository",
  "private",
  "type",
  "url",
  "email",
  "directory",
]);

/**
 * True when every added/removed line of a package.json patch is confined to
 * metadata fields that cannot change the dependency graph. Line-based on
 * purpose: any resolution-relevant block (dependencies, workspaces, overrides,
 * …) enters a diff through its own key line, which is not allowlisted, so
 * keyless structural lines (`{`, `},`) and bare array-element strings are
 * neutral. Undecidable input — no patch, or an unrecognized line — returns
 * false so the caller keeps flagging drift.
 */
export function isMetadataOnlyPackageJsonChange(patch: string | undefined): boolean {
  if (!patch) return false;
  let sawChange = false;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (!raw.startsWith("+") && !raw.startsWith("-")) continue;
    sawChange = true;
    const line = raw.slice(1).trim();
    if (line === "" || /^[{}\[\],]+$/.test(line)) continue;
    const key = line.match(/^"([^"]+)"\s*:/)?.[1];
    if (key !== undefined) {
      if (!NON_RESOLUTION_PACKAGE_KEYS.has(key)) return false;
      continue;
    }
    if (/^"[^"]*",?$/.test(line)) continue;
    return false;
  }
  return sawChange;
}

export async function checkDependencies(
  files: ChangedFile[],
  config: DependencyCheckConfig,
): Promise<CheckResult> {
  const context = config as DependencyCheckConfig & { cwd?: string; trust?: TrustLevel; run?: CommandRunner };
  const cwd = context.cwd ?? process.cwd();
  const run = context.run ?? runCommand;
  const issues: Array<{ message: string; severity: string; file?: string }> = [];

  const changedPaths = files.map((f) => f.path);

  const packageJsonChanged = changedPaths.some((f) =>
    f === "package.json" || f.endsWith("/package.json"),
  );
  const requirementsTxtChanged = changedPaths.some((f) =>
    f === "requirements.txt" || f.endsWith("/requirements.txt"),
  );

  if (!packageJsonChanged && !requirementsTxtChanged) {
    return {
      type: "dependencies",
      status: "pass",
      title: "Dependency Auditor",
      summary: "No dependency files changed",
      details: { skipped: true },
    };
  }

  if (packageJsonChanged) {
    const lockfileChanged = changedPaths.some((f) =>
      f === "bun.lockb" || f === "bun.lock" ||
      f === "package-lock.json" || f === "yarn.lock" || f === "pnpm-lock.yaml" ||
      f.endsWith("/bun.lockb") || f.endsWith("/bun.lock") ||
      f.endsWith("/package-lock.json") || f.endsWith("/yarn.lock") || f.endsWith("/pnpm-lock.yaml"),
    );

    const metadataOnly = files
      .filter((f) => f.path === "package.json" || f.path.endsWith("/package.json"))
      .every((f) => isMetadataOnlyPackageJsonChange(f.patch));

    if (!lockfileChanged && !metadataOnly) {
      issues.push({
        message: "package.json changed but lockfile was not updated. Run your package manager to update the lockfile.",
        severity: "high",
        file: "package.json",
      });
    }

    // Run audit
    let auditFindings: VulnerabilityFinding[] = [];
    // Default deny: the pipeline always injects a resolved level, so an absent
    // one means a caller that did not think about trust.
    const inputs =
      context.trust === "trusted" ? undefined : await mkdtemp(join(tmpdir(), "monad-audit-inputs-"));
    const where = inputs === undefined ? { cwd } : { cwd: inputs, place: "a copy of its lockfile and package.json files" };
    /** Why an auditor never started, for the issue that says no audit ran. */
    const unstarted: string[] = [];

    try {
      if (inputs !== undefined) {
        await copyAuditInputs(cwd, inputs);
      }
      // Prefer bun's native auditor (this engine and its repos are bun-based).
      // `bun audit` exits NON-ZERO precisely when it finds vulnerabilities, so
      // its output must be parsed regardless of exit code — the old code threw
      // bun's findings away and re-ran npm with a parser that can't read bun's
      // (or, on a bun-only repo, npm's) schema. Fall back to npm audit only when
      // bun produced no JSON at all (older bun / not installed).
      const bunAudit = await run(["bun", "audit", "--json"], where);
      if (bunAudit.notStarted !== undefined) {
        unstarted.push(`bun could not start: ${bunAudit.notStarted}`);
      }
      if (printedJson(bunAudit.stdout)) {
        auditFindings = parseBunAuditJson(bunAudit.stdout);
      } else {
        const npmAudit = await run(["npm", "audit", "--json"], where);
        if (npmAudit.notStarted !== undefined) {
          unstarted.push(`npm could not start: ${npmAudit.notStarted}`);
        }
        const report = printedJson(npmAudit.stdout);
        // npm says in JSON too that it has no result.
        if (!report || !("vulnerabilities" in report || "advisories" in report)) {
          throw new Error("no audit result");
        }
        auditFindings = parseNpmAuditJson(npmAudit.stdout);
      }
    } catch {
      const why = unstarted.length > 0 ? `: ${unstarted.join("; ")}` : "";
      issues.push({
        message: `Could not run dependency audit (neither bun audit nor npm audit gave a result${why})`,
        severity: "low",
      });
    } finally {
      if (inputs !== undefined) {
        await rm(inputs, { recursive: true, force: true });
      }
    }

    const failOn = config.fail_on ?? "critical";
    const severityOrder = ["low", "moderate", "high", "critical"];
    const failThreshold = severityOrder.indexOf(failOn);

    for (const vuln of auditFindings) {
      const vulnLevel = severityOrder.indexOf(vuln.severity);
      const isBlocking = vulnLevel >= failThreshold;

      issues.push({
        message: `${vuln.severity.toUpperCase()}: ${vuln.package} - ${vuln.title}${vuln.url ? ` (${vuln.url})` : ""}`,
        severity: isBlocking ? "high" : "medium",
      });
    }
  }

  if (requirementsTxtChanged) {
    issues.push({
      message: "requirements.txt changed. Consider running a vulnerability scan (e.g., pip-audit).",
      severity: "low",
    });
  }

  const hasBlocking = issues.some((f) => f.severity === "high" || f.severity === "critical");

  return {
    type: "dependencies",
    status: hasBlocking ? "fail" : issues.length > 0 ? "warn" : "pass",
    title: "Dependency Auditor",
    summary: issues.length === 0
      ? "Dependency check passed"
      : `Found ${issues.length} dependency issue(s)`,
    details: {
      findings: issues.map(i => ({
        file: i.file,
        message: i.message,
        severity: i.severity,
      })),
      issues,
      count: issues.length,
    },
  };
}
