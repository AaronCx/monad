import type { AddedLine, ChangedFile, CheckContext, CheckResult, FindingSeverity, SecretCheckConfig } from "../types";
import { SECRET_PATTERNS, type SecretPattern } from "../scanners/regex-patterns";
import { calculateEntropy, extractTokens } from "../scanners/entropy";
import { parseAddedLines, splitLines } from "../diff/parse";
import { statusFromFindings } from "./status";
import { fingerprint, isLineIgnored, isPathAllowed } from "../config/allowlist";

const DEFAULT_ENTROPY_THRESHOLD = 4.8;
const DEFAULT_ENTROPY_SEVERITY: FindingSeverity = "medium";

/**
 * Effective entropy floor for a token, scaled to its character set. The default
 * threshold (4.8) exceeds the maximum Shannon entropy of a hex string
 * (log2(16) = 4.0), so a pure-hex secret — a hex API key or a 32+ char token —
 * could NEVER trip the entropy fallback; a genuine 40-char AWS secret access
 * key (base64-ish) scores ~4.71, also under 4.8. Lower the floor for those two
 * charset classes so real secrets are caught. Short hex (colors, sha fragments)
 * stays under the 20-char length gate in extractTokens. The floor is capped by
 * the configured threshold so a stricter user/pack setting still wins.
 */
function effectiveEntropyFloor(token: string, configured: number): number {
  // Pure hex, long enough to be key-like (max entropy is only 4.0).
  if (/^[0-9a-fA-F]+$/.test(token)) {
    return token.length >= 32 ? Math.min(configured, 3.0) : configured;
  }
  // base64 / base64url alphabet (also the shape of an AWS secret access key).
  if (/^[A-Za-z0-9+/=_-]+$/.test(token) && token.length >= 32) {
    return Math.min(configured, 4.0);
  }
  return configured;
}

// Guards for untrusted custom patterns sourced from the PR's .lastgate.yml.
const MAX_CUSTOM_PATTERN_LENGTH = 256;
const MAX_CUSTOM_PATTERN_LINE_LENGTH = 4096;

/** Findings listed for one file. One more then stands for all the others. */
const MAX_FINDINGS_PER_FILE = 100;

/** How long a scan may hold the event loop, which in the daemon serves every session. */
const MAX_BLOCK_MS = 25;

const SEVERITIES: FindingSeverity[] = ["low", "medium", "high", "critical"];

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg", ".webp",
  ".mp3", ".mp4", ".wav", ".avi", ".mov", ".mkv", ".webm",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar", ".xz",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".exe", ".dll", ".so", ".dylib", ".bin",
  ".pyc", ".pyo", ".class", ".o", ".obj",
  ".sqlite", ".db", ".lock",
]);

/**
 * The bytes of a blob git-lfs's smudge filter reads to decide whether it is a
 * pointer (lfs/pointer.go DecodeFrom): it decides on them alone, whatever
 * follows.
 */
const LFS_POINTER_MAX = 1024;

/** Any number of a Git LFS pointer's extension lines. */
const LFS_EXTENSIONS = String.raw`(?:ext-\d-\w[^ \n]* sha256:[0-9a-f]{64}\n)*`;

/**
 * A Git LFS pointer's lines as git-lfs reads them (lfs/pointer.go): the
 * version, by the spec's URL or either one it had before, the object id and
 * the size, in that order, with extension lines anywhere before the size.
 */
const LFS_POINTER = new RegExp(
  String.raw`^${LFS_EXTENSIONS}version (?:https://git-lfs\.github\.com/spec/v1|https://hawser\.github\.com/spec/v1|http://git-media\.io/v/2)\n${LFS_EXTENSIONS}oid sha256:[0-9a-f]{64}\n${LFS_EXTENSIONS}size [+-]?\d+$`,
);

/**
 * Whether git-lfs takes `content` for a pointer, and so its smudge filter puts
 * an object from the LFS server in its place: content whose first
 * LFS_POINTER_MAX bytes are LFS_POINTER once the white space around them,
 * each line's last CR and the empty lines are gone. What follows those bytes
 * is still scanned for secrets of a known shape. Where it is unsure it says yes: a finding
 * about a file that is no pointer after all costs less than a pass for one
 * that is.
 */
function isLfsPointer(content: string): boolean {
  // A UTF-16 unit stands for one byte or more, so the slice holds the bytes
  // git-lfs reads; a character cut at the last byte decodes to U+FFFD, which is
  // no white space, as in Go.
  const bytes = new TextEncoder().encode(content.slice(0, LFS_POINTER_MAX));
  const head = new TextDecoder().decode(bytes.subarray(0, LFS_POINTER_MAX));
  const lines = head
    .replace(/^[\s\u0085]+|[\s\u0085]+$/g, "")
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line !== "");
  return LFS_POINTER.test(lines.join("\n"));
}

function isBinaryFile(filename: string): boolean {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex === -1) return false;
  const ext = filename.substring(dotIndex).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

/**
 * A line of binary content, not of text: it holds a control character that is
 * no white space, or a byte that is not valid UTF-8 (U+FFFD) anywhere but at
 * its start, where a UTF-16 file has its byte order mark.
 */
const BINARY_LINE = /[^\P{Cc}\s]|(?<!^\uFFFD?)\uFFFD/u;

/**
 * A line of a file holding NUL bytes, without them. One NUL in a comment
 * changes nothing about the rest of a source file, and ASCII text saved as
 * UTF-16 or UTF-32 is that text with NULs in between.
 */
function withoutNuls(line: string): string {
  return line.replaceAll("\0", "").replace(/\r$/, "");
}

function redact(value: string): string {
  if (value.length <= 12) {
    return `${value.substring(0, 2)}***${value.substring(value.length - 2)}`;
  }
  return `${value.substring(0, 4)}***${value.substring(value.length - 4)}`;
}

interface Finding {
  file: string;
  /** Absent on a finding about the file's name. */
  line?: number;
  pattern: string;
  match: string;
  severity: FindingSeverity;
  message?: string;
}

/**
 * Scans the added lines of every file. A pull request decides how much there
 * is to scan and how much is found, so the work is linear in both, and the
 * event loop gets a turn every MAX_BLOCK_MS.
 */
export async function checkSecrets(
  files: ChangedFile[],
  config: SecretCheckConfig,
  context?: CheckContext,
): Promise<CheckResult> {
  const findings: Finding[] = [];
  let count = 0;
  const allowGlobs = [...(context?.allow ?? []), ...(config.allow ?? [])];
  const baseline = context?.baseline;
  let resumed = performance.now();

  // Compile custom patterns if any. Patterns come from the PR branch's
  // .lastgate.yml, so treat them as untrusted: cap their length and skip any
  // that fail to compile instead of crashing the whole check.
  const customPatterns: Array<SecretPattern & { custom: true }> = [];
  for (const p of config.custom_patterns ?? []) {
    if (typeof p.pattern !== "string" || p.pattern.length > MAX_CUSTOM_PATTERN_LENGTH) continue;
    try {
      customPatterns.push({
        name: p.name,
        pattern: new RegExp(p.pattern, "gi"),
        severity: (p.severity ?? "high") as "critical" | "high",
        custom: true,
      });
    } catch {
      // Invalid regex — skip it rather than failing the scan
    }
  }

  const allPatterns: Array<SecretPattern & { custom?: boolean }> = [
    ...SECRET_PATTERNS,
    ...customPatterns,
  ].map((sp) => ({
    ...sp,
    pattern: new RegExp(sp.pattern.source, `${sp.pattern.flags.replace("g", "")}g`),
  }));

  for (const file of files) {
    if (file.status === "removed" || isPathAllowed(file.path, allowGlobs)) continue;

    // U+FFFD stands for bytes that are not valid UTF-8, so another file of the
    // diff may carry the same path, and no finding here, nor the lack of one,
    // says which file it is about. Two names that decode alike always hold one.
    if (file.path.includes("\uFFFD")) {
      count++;
      findings.push({
        file: file.path,
        pattern: "Ambiguous File Name",
        match: "",
        severity: "high",
        message: "this name is not valid UTF-8, or holds U+FFFD, so it may stand for more than one file",
      });
    }

    // The pull request names its files, so a name on the binary list keeps
    // nothing from the scan: Node loads `require("./keys.lock")` as
    // JavaScript, and a lockfile can hold a registry token. It turns off the
    // entropy rule only, for the integrity hashes of a lockfile and the bytes
    // of an image.
    const binaryName = isBinaryFile(file.path);

    // A warning under every name: it never says "pass", and large binary
    // files (models, archives, game assets) are ordinary, whatever their type.
    if (file.unread) {
      count++;
      findings.push({
        file: file.path,
        pattern: "File Not Scanned",
        match: "",
        severity: "low",
        message: "this file is binary and too large to read, so nothing in it was scanned",
      });
      continue;
    }

    // What a Git LFS file holds is not in git, so nothing here saw it: a
    // finding under every name, so the check never passes, and the pointer's
    // object id is no entropy hit. The finding stands in for that hit, at the
    // severity a config sets for those when it is above low (secrets-strict
    // and agent-safety set one), so a strict config fails on it.
    const lfsPointer = isLfsPointer(file.content);
    if (lfsPointer) {
      count++;
      findings.push({
        file: file.path,
        pattern: "Git LFS Pointer",
        match: "",
        severity: config.entropy_severity ?? "low",
        message: "stored in Git LFS, content not scanned",
      });
    }

    // Scan only added lines, with REAL file line numbers. Never scan the patch as content —
    // that would flag context, removed lines, and diff metadata (index/@@/+++).
    const scanLines: AddedLine[] = file.addedLines
      ?? (file.patch ? parseAddedLines(file.patch) : addedLinesFromFullContent(file.content));

    const hasNuls = scanLines.some(({ text }) => text.includes("\0"));
    const found: Finding[] = [];
    let total = 0;
    /** The most severe finding past MAX_FINDINGS_PER_FILE. */
    let worst: Finding | undefined;
    let contentLines: string[] | undefined;

    for (const { lineNo, text } of scanLines) {
      if (performance.now() - resumed > MAX_BLOCK_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        resumed = performance.now();
      }
      const line = hasNuls ? withoutNuls(text) : text;
      const lineNum = lineNo;
      const totalBefore = total;
      let ignored: boolean | undefined;
      const report = (rule: string, redactedMatch: string, severity: FindingSeverity) => {
        if (context?.inlineIgnore !== false) {
          if (!contentLines) {
            const lines = file.content ? splitLines(file.content) : [];
            contentLines = hasNuls ? lines.map(withoutNuls) : lines;
          }
          ignored ??= isLineIgnored(lineNum, contentLines, line);
        }
        if (ignored) return;
        if (baseline && baseline.size > 0) {
          const fp = fingerprint({ check: "secrets", file: file.path, rule, redactedMatch });
          if (baseline.has(fp)) return;
        }
        const finding = { file: file.path, line: lineNum, pattern: rule, match: redactedMatch, severity };
        total++;
        if (total <= MAX_FINDINGS_PER_FILE) {
          found.push(finding);
        } else if (!worst || SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(worst.severity)) {
          worst = finding;
        }
      };

      // Check against all regex patterns
      for (const sp of allPatterns) {
        // Untrusted custom patterns are not run against very long lines to
        // bound worst-case (ReDoS-prone) regex execution time.
        if (sp.custom && line.length > MAX_CUSTOM_PATTERN_LINE_LENGTH) continue;
        // Run until it finds nothing, which also starts it over for the next line.
        let match: RegExpExecArray | null = sp.pattern.exec(line);
        while (match !== null) {
          report(sp.name, redact(match[0]), sp.severity);
          match = sp.pattern.exec(line);
        }
      }

      // Entropy-based detection — skip lines that are clearly code, not secrets
      const trimmedLine = line.trim();
      const isCodeLine =
        trimmedLine.startsWith("import ") ||
        trimmedLine.startsWith("import{") ||
        trimmedLine.startsWith("export ") ||
        trimmedLine.startsWith("from ") ||
        trimmedLine.startsWith("require(") ||
        trimmedLine.startsWith("//") ||
        trimmedLine.startsWith("/*") ||
        trimmedLine.startsWith("* ") ||
        trimmedLine.startsWith("className=") ||
        trimmedLine.startsWith("class=") ||
        /^\s*\*/.test(trimmedLine) ||
        /^[\s})\];,]*$/.test(trimmedLine);
      // Where there are NULs the file may be binary, which is full of random-looking strings.
      const isBinaryLine = hasNuls && BINARY_LINE.test(line);

      if (!binaryName && !lfsPointer && !isCodeLine && !isBinaryLine) {
        const entropyThreshold = config.entropy_threshold ?? DEFAULT_ENTROPY_THRESHOLD;
        const entropySeverity = config.entropy_severity ?? DEFAULT_ENTROPY_SEVERITY;
        const tokens = extractTokens(line);
        for (const token of tokens) {
          if (total > totalBefore) break; // One finding is enough for a line.
          if (calculateEntropy(token) > effectiveEntropyFloor(token, entropyThreshold)) {
            report("High Entropy String", redact(token), entropySeverity);
          }
        }
      }
    }
    count += total;
    findings.push(...found);
    if (worst) {
      const rest = total - MAX_FINDINGS_PER_FILE;
      findings.push({ ...worst, message: `the most severe of ${rest} more in this file` });
    }
  }

  return buildResult(findings, count, config);
}

function buildResult(findings: Finding[], count: number, config: SecretCheckConfig): CheckResult {
  const hasCritical = findings.some((f) => f.severity === "critical");
  const hasHigh = findings.some((f) => f.severity === "high");

  const summary = findings.length === 0
    ? "No secrets detected"
    : `Found ${count} potential secret(s)${hasCritical ? " including CRITICAL" : hasHigh ? " including HIGH severity" : ""}`;

  return {
    type: "secrets",
    status: statusFromFindings(findings, { severity: config.severity }),
    title: "Secret Scanner",
    summary,
    details: {
      findings,
      count,
    },
  };
}

function addedLinesFromFullContent(content: string): AddedLine[] {
  if (!content) return [];
  return splitLines(content).map((text, i) => ({ lineNo: i + 1, text }));
}
