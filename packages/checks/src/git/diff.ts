import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseAddedLines } from "../diff/parse";
import type { ChangedFile, CommitInfo } from "../types";

// node child_process (works under both node and bun): a published CLI may run
// under node, where Bun.spawn does not exist.
function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // Named by its subcommand, which follows a leading "-c name=value".
      if (error) reject(new Error(`git ${args[args[0] === "-c" ? 2 : 0]} failed: ${String(stderr).trim()}`));
      else resolve(stdout);
    });
  });
}

async function tryRunGit(args: string[], cwd: string): Promise<string | undefined> {
  try {
    return await runGit(args, cwd);
  } catch {
    return undefined;
  }
}

/**
 * Entries of `git diff --name-status -z`. Its fields end in NUL, so paths
 * arrive as stored, never quoted, whatever bytes they hold. A rename or a
 * copy ("R093", "C075") carries its source and then its destination; the
 * entry's path is the destination, the file the head commit holds.
 */
function parseNameStatus(output: string): { status: string; path: string }[] {
  const fields = output.split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; fields[i]; ) {
    const status = fields[i] as string;
    const moved = status.startsWith("R") || status.startsWith("C");
    const path = fields[i + (moved ? 2 : 1)];
    if (path === undefined) {
      break;
    }
    entries.push({ status, path });
    i += moved ? 3 : 2;
  }
  return entries;
}

/**
 * `git diff` with the file names in its patch printed raw, as the -z entries
 * have them. git still quotes a name holding a double quote, a backslash or
 * a control character, and splitPatchByFile leaves those unkeyed.
 */
const RAW_NAMES_DIFF = ["-c", "core.quotePath=false", "diff"];

function statusFromCode(code: string): ChangedFile["status"] {
  switch (code[0]) {
    case "A":
      return "added";
    case "D":
      return "removed";
    case "M":
      return "modified";
    case "R":
      return "renamed";
    default:
      return "modified";
  }
}

/**
 * The path in a "diff --git" line whose two halves name the same path,
 * "a/P b/P". The line alone is ambiguous when a name holds " b/": "a/x b/q
 * b/x b/q" also reads as a rename from "x" to "q b/x b/q". With both halves
 * equal its length fixes P, so a crafted name cannot make it name another
 * file. Undefined for any other line.
 */
function samePathHeader(line: string): string | undefined {
  const half = (line.length - "a/ b/".length) / 2;
  const path = line.slice("a/".length, "a/".length + half);
  return half > 0 && line === `a/${path} b/${path}` ? path : undefined;
}

/**
 * The path a chunk's patch belongs to. A rename or a copy has a "rename to"
 * or "copy to" line among the extended header lines (those before the
 * first "---", "@@" or "Binary files" line), and that names its
 * destination; any other chunk is read by samePathHeader. A path git
 * printed quoted gives none: its quoted form could be another file's real
 * name.
 */
function chunkPath(chunk: string): string | undefined {
  const [first = "", ...rest] = chunk.split("\n").map((line) => line.replace(/\r$/, ""));
  for (const line of rest) {
    if (line.startsWith("--- ") || line.startsWith("@@") || line.startsWith("Binary files ")) {
      break;
    }
    const moved = /^(?:rename|copy) to (.+)$/.exec(line)?.[1];
    if (moved !== undefined) {
      return moved.startsWith('"') ? undefined : moved;
    }
  }
  return samePathHeader(first.slice("diff --git ".length));
}

/**
 * Splits `git diff` output into one patch per file, keyed by its path.
 * A file boundary is "diff --git " at the start of the output or right after
 * an LF, and the path is read from the chunk's own header lines (chunkPath).
 * A regex with the m flag would also take a bare CR as a line start, and
 * file content can hold one: "+x\rdiff --git a/real b/real" inside another
 * file would forge a later chunk for `real` and replace its patch, so its
 * added lines would never be scanned.
 *
 * A path two chunks claim (a type change prints a deletion and an addition)
 * keeps neither. A file left without a patch has its whole content scanned.
 */
export function splitPatchByFile(diffOutput: string): Map<string, string> {
  const map = new Map<string, string>();
  const claimedTwice = new Set<string>();
  const header = "diff --git ";
  // Split right after an LF, keeping it on the chunk it ends.
  for (const chunk of diffOutput.split(/(?<=\n)(?=diff --git )/)) {
    if (!chunk.startsWith(header)) {
      continue;
    }
    const filePath = chunkPath(chunk);
    if (filePath === undefined || claimedTwice.has(filePath)) {
      continue;
    }
    if (map.has(filePath)) {
      map.delete(filePath);
      claimedTwice.add(filePath);
      continue;
    }
    map.set(filePath, chunk);
  }
  return map;
}

/**
 * Build the ChangedFile list for a given diff. `readContent` resolves the real
 * post-change file content for a path.
 */
async function buildChangedFiles(
  nameStatusEntries: { status: string; path: string }[],
  patches: Map<string, string>,
  readContent: (path: string) => Promise<string>,
): Promise<ChangedFile[]> {
  const out: ChangedFile[] = [];
  for (const entry of nameStatusEntries) {
    const status = statusFromCode(entry.status);
    const patch = patches.get(entry.path) ?? "";
    const content = status === "removed" ? "" : await readContent(entry.path);
    const addedLines = patch ? parseAddedLines(patch) : undefined;
    out.push({
      path: entry.path,
      status,
      content,
      patch,
      addedLines,
    });
  }
  return out;
}

export async function getStagedDiff(cwd: string): Promise<ChangedFile[]> {
  const [nameStatusOutput, diffOutput] = await Promise.all([
    runGit(["diff", "--cached", "--name-status", "-z"], cwd),
    runGit([...RAW_NAMES_DIFF, "--cached"], cwd),
  ]);

  const entries = parseNameStatus(nameStatusOutput);
  if (entries.length === 0) return [];

  const patches = splitPatchByFile(diffOutput);
  return buildChangedFiles(entries, patches, async (path) => {
    // For staged content, prefer the staged blob (`git show :path`). Falls back to the
    // working-tree file if the blob isn't readable (rare; e.g., partial stage on a new file).
    const staged = await tryRunGit(["show", `:${path}`], cwd);
    if (staged !== undefined) return staged;
    try {
      return await readFile(join(cwd, path), "utf8");
    } catch {
      return "";
    }
  });
}

/**
 * Changed files between two commits. The caller computes the merge base when
 * base-branch semantics are wanted; this function diffs exactly baseSha..headSha.
 * Post-change content comes from the head commit's blobs, so the result is
 * independent of the working tree.
 */
export async function diffBetween(
  baseSha: string,
  headSha: string,
  cwd: string,
): Promise<ChangedFile[]> {
  const [nameStatusOutput, diffOutput] = await Promise.all([
    runGit(["diff", "--name-status", "-z", baseSha, headSha], cwd),
    runGit([...RAW_NAMES_DIFF, baseSha, headSha], cwd),
  ]);

  const entries = parseNameStatus(nameStatusOutput);
  if (entries.length === 0) return [];

  const patches = splitPatchByFile(diffOutput);
  return buildChangedFiles(entries, patches, async (path) => {
    const head = await tryRunGit(["show", `${headSha}:${path}`], cwd);
    return head ?? "";
  });
}

/** Diff of HEAD against the merge base with `branch`. Thin wrapper over diffBetween. */
export async function getBranchDiff(branch: string, cwd: string): Promise<ChangedFile[]> {
  const mergeBase = (await runGit(["merge-base", branch, "HEAD"], cwd)).trim();
  return diffBetween(mergeBase, "HEAD", cwd);
}

/**
 * Commits in baseSha..headSha, oldest first. Feeds the agent_patterns check;
 * uses NUL-separated fields so commit subjects with any printable characters
 * survive parsing.
 */
export async function commitsBetween(
  baseSha: string,
  headSha: string,
  cwd: string,
): Promise<CommitInfo[]> {
  const output = await runGit(
    ["log", "--reverse", "--format=%H%x00%s%x00%an%x00%cI", `${baseSha}..${headSha}`],
    cwd,
  );
  return output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, message, author, timestamp] = line.split("\u0000");
      return { sha: sha ?? "", message: message ?? "", author: author ?? "", timestamp: timestamp ?? "" };
    });
}

/**
 * Best-effort default branch for "diff against the repo's default branch"
 * flows (interactive run_checks with no explicit base/head). Prefers the
 * origin HEAD symref, then local main, then master. Returns undefined when
 * none resolves (fresh repo with no commits, detached oddities); callers
 * treat that as an empty diff.
 */
export async function detectDefaultBranch(cwd: string): Promise<string | undefined> {
  const originHead = await tryRunGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  if (originHead !== undefined && originHead.trim().length > 0) {
    return originHead.trim();
  }
  for (const candidate of ["main", "master"]) {
    const sha = await tryRunGit(["rev-parse", "--verify", "--quiet", candidate], cwd);
    if (sha !== undefined && sha.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}
