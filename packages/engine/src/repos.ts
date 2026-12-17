import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import type { EventRecord } from "@aaroncx/protocol";
import { lexicalPath } from "./containment.ts";

/**
 * Repos touched (monad Link, decision record 0012). A session is filed under
 * every git repository its tool calls actually reached, not under the
 * directory it was launched from: the sessions that motivated Link ran with
 * cwd `~` and did all their work in ~/Developer/github/<repo>, so a cwd-only
 * project guess filed them under nothing (or under the wrong thing). The cwd's
 * own repo is recorded too, but only because it IS a repo; a cwd that is not
 * inside one records nothing.
 *
 * This runs inside SessionStore.append, so it must stay cheap: no subprocess
 * (never `git rev-parse` per event), only stat calls, and every directory it
 * walks is cached.
 */

/** Expands a leading `~`, `~/` or, on Windows, `~\` against the given home directory. */
export function expandHome(path: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  if (path === "~") {
    return home;
  }
  if (path.startsWith("~/") || (platform === "win32" && path.startsWith("~\\"))) {
    return (platform === "win32" ? win32 : posix).join(home, path.slice(2));
  }
  return path;
}

/** Longer than any path a system opens. Every segment of one costs a look at the disk. */
const MAX_PATH_LENGTH = 4096;

/**
 * The absolute path an agent's spelling names, or undefined for one that is
 * never looked up. Agents mention paths in calls nobody has approved yet, so
 * the mere lookup must be harmless: on Windows a path on another machine
 * (`\\server\share`) would contact that machine and offer it the user's
 * login, and a device name would open the device. containment.ts refuses those
 * by their spelling alone.
 *
 * On Windows, Git Bash's `/c/dir` is `C:\dir`; vendors run commands in it.
 */
export function lookupPath(
  path: string,
  cwd?: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const flavor = platform === "win32" ? win32 : posix;
  const native = (text: string) => {
    const drive = platform === "win32" && /^\/([A-Za-z])\//.exec(text);
    return drive ? `${drive[1]}:/${text.slice(3)}` : expandHome(text, home, platform);
  };
  const named = native(path.trim());
  if (named.length === 0 || named.length > MAX_PATH_LENGTH) {
    return undefined;
  }
  if (flavor.isAbsolute(named)) {
    return lexicalPath(flavor.resolve(named), { platform });
  }
  const base = cwd === undefined ? "" : native(cwd);
  return flavor.isAbsolute(base) ? lexicalPath(flavor.resolve(base, named), { platform }) : undefined;
}

export interface RepoResolverOptions {
  /** Home directory for `~` expansion. Injectable for tests. */
  home?: string;
  /** Directory cache bound (least recently used entries are evicted). */
  maxEntries?: number;
}

/** "other" is a pipe, a socket or a device: never opened, and no repository. */
function statKind(path: string): "dir" | "file" | "other" | undefined {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
  } catch {
    return undefined;
  }
}

function canonical(path: string): string {
  try {
    // native: on Windows and macOS it gives the spelling on disk (case, long
    // names), so that one repository has one root however agents write it.
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** What git writes into a `.git` file or a commondir is one path. */
const MAX_POINTER_BYTES = 16 * 1024;

/**
 * A small regular file's text. Anything else throws: reading a named pipe
 * would wait for ever, and the daemon with it.
 */
function readPointer(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) {
    throw new Error(`not a git pointer file: ${path}`);
  }
  return readFileSync(path, "utf8");
}

/**
 * The repository a `.git` FILE belongs to. A linked worktree's `.git` is a
 * file pointing at `<main>/.git/worktrees/<name>`, whose `commondir` names the
 * main `.git`; folding the worktree into the main repository's root means
 * monad's own review and fix worktrees (and a human's `git worktree add`) are
 * tagged with the repo they are a checkout of, not with a throwaway path.
 * Submodules (`.git` file, no commondir) and worktrees of a bare repository
 * (commondir not named `.git`) keep their own toplevel.
 *
 * A worktree whose main repository is gone (deleted, or a purged temp
 * checkout, which is exactly what monad's leftover review worktrees look like
 * after their source clone disappears) has no readable commondir. Its gitdir
 * line still says `<main>/.git/worktrees/<name>`, which is git's own layout,
 * so that names the main root; the sessions that ran in sibling worktrees
 * still group under one repository. Any other unreadable metadata keeps the
 * toplevel: a wrong fold would be worse than none.
 */
function rootForGitFile(toplevel: string, gitFile: string): string {
  try {
    const match = readPointer(gitFile).match(/^gitdir:(.+)$/m);
    const gitdir = match?.[1] && lookupPath(match[1], toplevel);
    if (!gitdir) {
      return toplevel;
    }
    let commondir: string | undefined;
    try {
      commondir = lookupPath(readPointer(join(gitdir, "commondir")), gitdir);
    } catch {
      const worktrees = dirname(gitdir);
      const dotGit = dirname(worktrees);
      return basename(worktrees) === "worktrees" && basename(dotGit) === ".git" ? dirname(dotGit) : toplevel;
    }
    if (commondir !== undefined && basename(commondir) === ".git" && statKind(commondir) === "dir") {
      return dirname(commondir);
    }
    return toplevel;
  } catch {
    return toplevel;
  }
}

/**
 * Maps a path to the root of the git repository containing it. Walks up from
 * the path (or its nearest existing ancestor, since an agent may name a file
 * it is about to create) to the first directory holding `.git`. `/` and the
 * home directory get no special case either way: they are a repo exactly when
 * they contain `.git`, like any other directory.
 *
 * Every directory a walk visits on its way to a repository root is cached
 * against that root, so a session working in a repo pays for a few stat calls
 * the first time it touches a directory and a map lookup after that. "Not in
 * any repo" is never cached: an agent scaffolding a project writes into a
 * directory and THEN runs `git init` there, and a cached negative would leave
 * every later edit untagged, for every session, until the daemon restarted.
 * A path outside every repo costs one stat per ancestor each time instead.
 * (A positive answer can go stale the same way only when a NEW repo is
 * initialized inside a directory already cached as part of an outer one,
 * which is rare enough to leave to eviction.)
 */
export class RepoResolver {
  private readonly home: string;
  private readonly maxEntries: number;
  private readonly cache = new Map<string, string>();

  constructor(options: RepoResolverOptions = {}) {
    this.home = options.home ?? homedir();
    this.maxEntries = options.maxEntries ?? 4096;
  }

  /**
   * The canonical (realpath) repository root for `path`, or undefined when
   * the path is in no repository or is never looked up (lookupPath). A
   * relative path resolves against `cwd`; with no cwd it resolves to nothing.
   */
  resolve(path: string, cwd?: string): string | undefined {
    const absolute = lookupPath(path, cwd, this.home);
    if (absolute === undefined) {
      return undefined;
    }

    let start = absolute;
    let kind = statKind(start);
    while (kind === undefined) {
      const parent = dirname(start);
      if (parent === start) {
        return undefined;
      }
      start = parent;
      kind = statKind(start);
    }
    if (kind !== "dir") {
      start = dirname(start);
    }
    return this.rootOfDir(start);
  }

  private rootOfDir(start: string): string | undefined {
    const visited: string[] = [];
    let dir = start;
    let found: string | undefined;
    for (;;) {
      const cached = this.lookup(dir);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      visited.push(dir);
      const gitPath = join(dir, ".git");
      const gitKind = statKind(gitPath);
      if (gitKind === "dir") {
        found = canonical(dir);
        break;
      }
      if (gitKind === "file") {
        found = canonical(rootForGitFile(dir, gitPath));
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    if (found !== undefined) {
      for (const seen of visited) {
        this.store(seen, found);
      }
    }
    return found;
  }

  private lookup(dir: string): string | undefined {
    const value = this.cache.get(dir);
    if (value !== undefined) {
      // Refresh recency: Map iteration order is insertion order.
      this.cache.delete(dir);
      this.cache.set(dir, value);
    }
    return value;
  }

  private store(dir: string, root: string): void {
    this.cache.set(dir, root);
    if (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
  }
}

/** Longest command prefix scanned for path tokens. */
const MAX_COMMAND_SCAN = 8192;

/** Flags whose next token is a directory the command operates in. */
const DIRECTORY_FLAGS = new Set(["cd", "pushd", "-C", "--git-dir", "--work-tree"]);

function stripQuotes(token: string): string {
  return token.replace(/^["']+|["']+$/g, "");
}

/**
 * Path-like tokens in a shell command: absolute and `~/` paths anywhere
 * (including `--flag=/path`), plus the directory argument of `cd`, `pushd`
 * and `git -C`, which may be relative to the session cwd. Everything else in
 * the command (relative file arguments, words, urls) is ignored: a relative
 * argument means the session cwd, which is recorded on its own merit.
 *
 * On Windows an absolute path is `C:\x`, `C:/x` or Git Bash's `/c/x`. There
 * `/d` alone is an option of cmd, and nothing else that starts with a slash
 * says which drive it is on.
 */
export function commandPaths(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const absolute = platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])/ : /^(?:\/|~\/)/;
  // cmd needs /d to change the drive as well.
  const isOption = (token: string) => token.startsWith("-") || (platform === "win32" && /^\/d$/i.test(token));
  const tokens = command
    .slice(0, MAX_COMMAND_SCAN)
    .split(/[\s;&|()<>`]+/)
    .map(stripQuotes)
    .filter((token) => token.length > 0);
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    const next = tokens[i + 1];
    if (DIRECTORY_FLAGS.has(token) && next !== undefined && !isOption(next)) {
      paths.push(next);
      i += 1;
      continue;
    }
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : token;
    if (absolute.test(value) || value === "~") {
      paths.push(value);
    }
  }
  return paths;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pushString(out: string[], value: unknown): void {
  if (typeof value === "string" && value.length > 0) {
    out.push(value);
  }
}

/** rawInput keys that name a file or directory directly. */
const RAW_INPUT_PATH_KEYS = ["file_path", "path", "notebook_path", "cwd"] as const;

/**
 * The paths an ACP tool_call or tool_call_update update carries, as written
 * (unexpanded, possibly relative). Sources, all vendor-set structured fields:
 * `locations[].path`, `content[]` diff items' `path`, and `rawInput`'s
 * file_path / path / notebook_path / cwd / paths[] plus the path tokens of
 * rawInput.command. Tool OUTPUT is never read for paths.
 */
export function toolCallPaths(update: Record<string, unknown>): string[] {
  const out: string[] = [];
  const locations = update.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      pushString(out, asRecord(location)?.path);
    }
  }
  const content = update.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const record = asRecord(item);
      if (record?.type === "diff") {
        pushString(out, record.path);
      }
    }
  }
  const rawInput = asRecord(update.rawInput);
  if (rawInput) {
    for (const key of RAW_INPUT_PATH_KEYS) {
      pushString(out, rawInput[key]);
    }
    if (Array.isArray(rawInput.paths)) {
      for (const path of rawInput.paths) {
        pushString(out, path);
      }
    }
    if (typeof rawInput.command === "string") {
      out.push(...commandPaths(rawInput.command));
    }
  }
  return out;
}

/** The ACP update object inside an `update` event payload, if it is a tool call. */
export function toolCallUpdate(event: EventRecord): Record<string, unknown> | undefined {
  if (event.kind !== "update") {
    return undefined;
  }
  const update = asRecord(asRecord(event.payload)?.update);
  const kind = update?.sessionUpdate;
  return kind === "tool_call" || kind === "tool_call_update" ? update : undefined;
}

/** A call can name any number of files, and the append waits for each lookup. */
const MAX_EVENT_PATHS = 200;

/**
 * Every path an event contributes to repo tagging, as written. A
 * session_created event contributes the session cwd; tool calls contribute
 * their first MAX_EVENT_PATHS structured paths; nothing else contributes
 * anything (prompts and agent prose mention paths without touching them).
 */
export function eventPaths(event: EventRecord, cwd: string): string[] {
  if (event.kind === "session_created") {
    return [cwd];
  }
  const update = toolCallUpdate(event);
  return update ? [...new Set(toolCallPaths(update))].slice(0, MAX_EVENT_PATHS) : [];
}
