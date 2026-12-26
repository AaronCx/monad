import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseAddedLines } from "../diff/parse";
import type { ChangedFile, CommitInfo } from "../types";
import { readBlob, runGit, safeGitEnv, tryRunGit } from "./run";

interface DiffEntry {
  status: string;
  path: string;
  kind?: ChangedFile["kind"];
  /**
   * The object id of the file's new content. Undefined where there is none to
   * read: a removal, a submodule, an unmerged path.
   */
  blob?: string;
  /** The object id of its old content, for a rename the source's. */
  oldBlob?: string;
}

/** The listing parseRaw reads: the blob ids whole, the paths as stored. */
const RAW = ["--raw", "-z", "--no-abbrev"];

/** The patches splitPatchByFile reads. Not in DIFF: it makes --raw print them too. */
const PATCH = ["--unified=3"];

/** The modes git has for what is no regular file (100644, 100755). */
const KINDS: Record<string, ChangedFile["kind"]> = { "120000": "symlink", "160000": "submodule" };

/** A regular file or a symlink. */
function isBlobMode(mode: string): boolean {
  return mode.startsWith("100") || KINDS[mode] === "symlink";
}

/**
 * Entries of `git diff --raw -z`, each ":<old mode> <new mode> <old id>
 * <new id> <status>" and then its path. Fields end in NUL, so paths arrive as
 * stored, never quoted, whatever bytes they hold. A rename or a copy ("R093",
 * "C075") carries its source and then its destination; the entry's path is
 * the destination, the file the head commit holds.
 *
 * The blob id is what names the content. A path is bytes to git and text
 * here, so one that is not valid UTF-8 cannot be handed back to git, and may
 * read the same as another file's.
 */
function parseRaw(output: string): DiffEntry[] {
  const fields = output.split("\0");
  const entries: DiffEntry[] = [];
  for (let i = 0; fields[i]; ) {
    const [oldMode = "", mode = "", oldId, id, status = ""] = (fields[i] as string)
      .slice(":".length)
      .split(" ");
    const moved = status.startsWith("R") || status.startsWith("C");
    const path = fields[i + (moved ? 2 : 1)];
    if (path === undefined) {
      break;
    }
    entries.push({
      status,
      path,
      kind: KINDS[mode],
      blob: isBlobMode(mode) ? id : undefined,
      oldBlob: isBlobMode(oldMode) ? oldId : undefined,
    });
    i += moved ? 3 : 2;
  }
  return entries;
}

/**
 * `git diff` by git itself, printed the way the parsers here read it, which is
 * git's own default, whatever the user's config says.
 *
 * No external diff and no textconv driver: the worktree's .gitattributes
 * picks one of the user's drivers for any file, git runs it, and what it
 * prints takes the place of the added lines.
 *
 * Each option after those overrides a setting (diff.noprefix,
 * diff.mnemonicPrefix, color.ui and so on) that changes what is printed. Under
 * some no patch is recognized, and every changed file is scanned whole. Others
 * move the hunks away from those GitHub shows, where a review comment has to
 * sit. A submodule's `ignore`, which the pull request sets in .gitmodules too,
 * leaves its entry out.
 *
 * Names come as the -z entries have them. git still quotes a name holding a
 * double quote, a backslash or a control character, and splitPatchByFile
 * leaves those unkeyed.
 *
 * What is compared is followed by "--": without it git fails when a file of
 * the working directory is named like one of the two.
 */
const DIFF = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--find-renames",
  "--inter-hunk-context=0",
  "--diff-algorithm=default",
  "--indent-heuristic",
  "--submodule=short",
  "--ignore-submodules=none",
];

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
  for (const chunk of chunksOf(diffOutput)) {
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

/** The files' chunks of `git diff` output, split right after an LF, which stays on the chunk it ends. */
function chunksOf(diffOutput: string): string[] {
  return diffOutput.split(/(?<=\n)(?=diff --git )/).filter((chunk) => chunk.startsWith("diff --git "));
}

/** All that `git diff` output says of one path, to be read: of a type change the deletion and the addition. */
export function patchOf(diffOutput: string, path: string): string | undefined {
  return chunksOf(diffOutput).filter((chunk) => chunkPath(chunk) === path).join("") || undefined;
}

/** git's own test for binary content: a NUL in the first 8000 bytes. */
function isBinaryContent(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

/**
 * Whether git printed "Binary files ... differ" where a patch's hunks go. A
 * line of file content starts with "+", "-" or a space, so it never matches.
 */
function saysBinary(patch: string): boolean {
  return patch.includes("\nBinary files ");
}

/**
 * The lines `blob` adds to `oldBlob`, whatever the attributes of either's path
 * say: git sees only the two ids here, and --text. Undefined when git cannot
 * say, or when one of the two is missing.
 */
async function linesAddedTo(
  oldBlob: string | undefined,
  blob: string,
  cwd: string,
): Promise<ChangedFile["addedLines"]> {
  if (oldBlob === undefined) {
    return undefined;
  }
  const patch = await tryRunGit([...DIFF, ...PATCH, "--text", oldBlob, blob, "--"], cwd);
  return patch === undefined ? undefined : parseAddedLines(patch);
}

/**
 * Build the ChangedFile list for a given diff, each file with its real
 * post-change content. `readUnmerged` gives the content of a path that has
 * no blob.
 *
 * git calls a file binary because the worktree's .gitattributes says so
 * ("-diff", "binary"), or for one NUL in the old or the new content. The pull
 * request decides all of those, so that patch is dropped, because it hides the
 * added lines: they come from linesAddedTo instead. A file with neither is
 * scanned whole from its content.
 *
 * So when such a file's content cannot be read in full there is nothing to
 * scan, and the whole diff fails, as it does when git prints a patch too large
 * to read. Binary content is marked `unread` instead, since large binary files
 * are ordinary ones.
 */
async function buildChangedFiles(
  entries: DiffEntry[],
  patches: Map<string, string>,
  cwd: string,
  readUnmerged: (path: string) => Promise<string> = async () => "",
): Promise<ChangedFile[]> {
  const out: ChangedFile[] = [];
  const safeEnv = await safeGitEnv(cwd);
  for (const { path, status: code, kind, blob, oldBlob } of entries) {
    const status = statusFromCode(code);
    let patch = patches.get(path) ?? "";
    let addedLines = patch ? parseAddedLines(patch) : undefined;
    let content = "";
    let unread = false;
    if (blob !== undefined) {
      const { stdout, error } = await readBlob(blob, cwd, safeEnv);
      if (saysBinary(patch)) {
        patch = "";
        addedLines = await linesAddedTo(oldBlob, blob, cwd);
      }
      if (error && addedLines === undefined) {
        if (!isBinaryContent(stdout)) {
          throw new Error(`cannot read ${path}, which has no patch to check instead: ${error.message}`);
        }
        unread = true;
      }
      content = error ? "" : stdout.toString("utf8");
    } else if (status !== "removed") {
      content = await readUnmerged(path);
    }
    out.push({
      path,
      status,
      content,
      patch,
      addedLines,
      ...(unread ? { unread } : {}),
      ...(kind ? { kind } : {}),
    });
  }
  return out;
}

export async function getStagedDiff(cwd: string): Promise<ChangedFile[]> {
  const [rawOutput, diffOutput] = await Promise.all([
    runGit([...DIFF, "--cached", ...RAW], cwd),
    runGit([...DIFF, ...PATCH, "--cached"], cwd),
  ]);

  const entries = parseRaw(rawOutput);
  if (entries.length === 0) return [];

  const patches = splitPatchByFile(diffOutput);
  // An unmerged path has no staged content; its working-tree file is what
  // will be staged.
  return buildChangedFiles(entries, patches, cwd, async (path) => {
    try {
      return await readFile(join(cwd, path), "utf8");
    } catch {
      return "";
    }
  });
}

/** What `git diff` prints for two commits. It reads git's objects only: no file of the working directory, and no link's target. */
export function patchBetween(baseSha: string, headSha: string, cwd: string): Promise<string> {
  return runGit([...DIFF, ...PATCH, baseSha, headSha, "--"], cwd);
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
  const [rawOutput, diffOutput] = await Promise.all([
    runGit([...DIFF, ...RAW, baseSha, headSha, "--"], cwd),
    patchBetween(baseSha, headSha, cwd),
  ]);

  const entries = parseRaw(rawOutput);
  if (entries.length === 0) return [];

  return buildChangedFiles(entries, splitPatchByFile(diffOutput), cwd);
}

/** Diff of HEAD against the merge base with `branch`. Thin wrapper over diffBetween. */
export async function getBranchDiff(branch: string, cwd: string): Promise<ChangedFile[]> {
  const mergeBase = (await runGit(["merge-base", branch, "HEAD"], cwd)).trim();
  return diffBetween(mergeBase, "HEAD", cwd);
}

/**
 * Commits in baseSha..headSha, oldest first. Feeds the agent_patterns check;
 * uses NUL-separated fields so commit subjects with any printable characters
 * survive parsing. log.showSignature would print lines of its own between
 * them.
 */
export async function commitsBetween(
  baseSha: string,
  headSha: string,
  cwd: string,
): Promise<CommitInfo[]> {
  const format = "--format=%H%x00%s%x00%an%x00%cI";
  const output = await runGit(
    ["log", "--no-show-signature", "--reverse", format, `${baseSha}..${headSha}`, "--"],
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
