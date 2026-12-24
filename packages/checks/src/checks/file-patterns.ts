import type { ChangedFile, CheckResult, FilePatternCheckConfig } from "../types";
import { withoutIgnorable } from "../ignorable";
import { statusFromFindings } from "./status";

// Directory artifact patterns are prefixed with `**/` so they match at ANY
// depth — `**/dist/**` blocks both `dist/x` and `packages/app/dist/x`. A bare
// `dist/**` compiles to `^dist/.*$`, which silently misses every sub-package
// copy (the common case in a monorepo — LastGate is itself one).
const DEFAULT_BLOCKED_PATTERNS = [
  ".env",
  ".env.*",
  "!.env.example",
  "**/node_modules/**",
  "**/__pycache__/**",
  ".DS_Store",
  "*.log",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/out/**",
  "**/.claude/**",
];

/**
 * The blocks that keep out what a tool loads by its name: a package's code in
 * node_modules, Claude Code's settings and hooks in .claude, and the .env
 * files. macOS and Windows open another letter case of such a path as the same
 * file, and a symlink or a submodule puts the whole directory in place, so
 * these match both. The others, the hygiene patterns (build, dist, *.log) and
 * the config's own, match a path as it is spelled.
 */
const SECURITY_BLOCKS = new Set([".env", ".env.*", "**/node_modules/**", "**/.claude/**"]);

/**
 * Simple glob matching without external dependencies.
 * Supports: *, **, ?, and basic character patterns.
 */
function globToRegex(pattern: string, flags: string): RegExp {
  let regex = "";
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.+/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i++;
    } else if (ch === ".") {
      regex += "\\.";
      i++;
    } else if (ch === "/" && i === pattern.length - 1) {
      regex += "/.*";
      i++;
    } else {
      regex += ch;
      i++;
    }
  }

  return new RegExp(`^${regex}$`, flags);
}

/**
 * A path the way macOS and Windows may match it: there `Node_Modules/.bin` is
 * `node_modules/.bin`. Like normalizeFileName in packages/engine, upper case
 * first, for the letters that fold onto an ASCII one only that way, and
 * without the code points HFS+ leaves out.
 */
function foldPath(path: string): string {
  return withoutIgnorable(path).toUpperCase().toLowerCase();
}

type Matches = (path: string) => boolean;

/**
 * Whether a whole path matches `glob`: as it is spelled, or for a security
 * block also where it names the same file when letter case does not count,
 * and with nothing in it, a line break included, keeping a "**" from matching.
 */
function globMatcher(glob: string, security: boolean): Matches {
  const regex = globToRegex(glob, security ? "is" : "");
  return (path) => regex.test(path) || (security && regex.test(foldPath(path)));
}

/** Whether a path matches one of the config's patterns, compiled once for all paths. */
function matcher(pattern: string, security: boolean): Matches {
  if (pattern.endsWith("/")) {
    const spelling = security ? foldPath : (path: string) => path;
    const prefix = spelling(pattern);
    return (filepath) => `${spelling(filepath)}/`.startsWith(prefix);
  }

  const matches = globMatcher(pattern, security);
  const basename = (filepath: string) => filepath.split("/").pop() ?? filepath;

  // Pattern like .env.* should match .env.local, .env.production, etc.
  if (pattern.startsWith(".env.") && pattern.includes("*")) {
    return (filepath) => matches(basename(filepath));
  }
  // Patterns without path separators match the basename, or the full path
  if (!pattern.includes("/")) {
    return (filepath) => matches(basename(filepath)) || matches(filepath);
  }
  return matches;
}

export async function checkFilePatterns(
  files: ChangedFile[],
  config: FilePatternCheckConfig,
): Promise<CheckResult> {
  const findings: Array<{ file: string; pattern: string }> = [];

  const blockedPatterns: string[] = [...DEFAULT_BLOCKED_PATTERNS];
  if (config.block) {
    blockedPatterns.push(...config.block);
  }

  const allowPatterns: string[] = [];
  const actualBlocked: string[] = [];

  for (const p of blockedPatterns) {
    if (p.startsWith("!")) {
      allowPatterns.push(p.slice(1));
    } else {
      actualBlocked.push(p);
    }
  }

  if (config.allow) {
    allowPatterns.push(...config.allow);
  }

  const allowed = allowPatterns.map((pattern) => matcher(pattern, false));
  const blocked = actualBlocked.map((pattern) => {
    const security = SECURITY_BLOCKS.has(pattern);
    return {
      pattern,
      matches: matcher(pattern, security),
      // "a/**" is everything in the directory `a`. A symlink or a submodule
      // called `a` brings all of that along, and its one entry is `a` itself.
      matchesDirectory:
        security && pattern.endsWith("/**") ? globMatcher(pattern.slice(0, -"/**".length), true) : undefined,
    };
  });

  for (const { path, status, kind } of files) {
    if (status === "removed" || allowed.some((matches) => matches(path))) continue;

    const hit = blocked.find(
      ({ matches, matchesDirectory }) =>
        matches(path) || (kind !== undefined && matchesDirectory?.(path)),
    );
    if (hit) {
      findings.push({ file: path, pattern: hit.pattern });
    }
  }

  // file_patterns findings are always high-severity (committing .env / *.pem /
  // a private key file is a real safety issue), so they propagate via the
  // shared statusFromFindings: with severity=fail (default) → fail; with
  // severity=warn → warn (the user opted out).
  const severitySources = findings.map(() => ({ severity: "high" as const }));
  return {
    type: "file_patterns",
    status: statusFromFindings(severitySources, { severity: config.severity }),
    title: "File Pattern Guard",
    summary: findings.length === 0
      ? "No blocked file patterns detected"
      : `Found ${findings.length} file(s) matching blocked patterns`,
    details: {
      findings: findings.map((f) => ({
        file: f.file,
        message: `Blocked file pattern: ${f.pattern}`,
        blockedBy: f.pattern,
      })),
      count: findings.length,
      checked: actualBlocked.slice(0, 10),
    },
  };
}
