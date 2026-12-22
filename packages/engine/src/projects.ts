import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { containmentOf, type PathFlavor } from "./containment.ts";
import { monadStateDir } from "./paths.ts";
import type { SessionStore } from "./store.ts";
import { NO_REMOTE, SAFE_GIT_ARGS, safeGitEnv } from "./worktree.ts";
import type { ProjectRow } from "./writing-tables.ts";

/**
 * The folders a phone may write to (decision record 0014, milestone 3b). The computer registers them (`monad
 * project add`, over the master listener only); a phone never does. A folder is taken by its real path, as the
 * operating system resolves it (links and ".." in the order it meets them, a Windows short name as its long
 * name), and must be the top of a git repository; never a file system root, the home folder itself, a folder
 * that holds monad's state directory, or one inside it.
 *
 * Whether a phone may write to a session is decided by one function, `writable`, at the time of each write and
 * for every summary: the session's real folder is a registered one that still is what it was, or a copy monadd
 * made of one that is still registered, or the folder monadd made for a plain chat. A review session, a session
 * with a pull request and a closed one never are.
 */

/** What the checks read of the file system and the person's computer; the real ones by default, fakes in tests. */
export interface FolderHost {
  /** realpathSync.native: the operating system's own resolution. Throws for a path that does not exist. */
  realpath?: (path: string) => string;
  /** lstatSync. */
  lstat?: (path: string) => { isDirectory(): boolean; isFile(): boolean };
  path?: PathFlavor;
  home?: string;
  env?: Record<string, string | undefined>;
}

interface Host {
  realpath: (path: string) => string;
  lstat: (path: string) => { isDirectory(): boolean; isFile(): boolean };
  path: PathFlavor;
  home: string;
  stateDir: string;
  platform: NodeJS.Platform;
}

function hostOf(host: FolderHost = {}): Host {
  const path = host.path ?? nodePath;
  return {
    realpath: host.realpath ?? ((given) => realpathSync.native(given)),
    lstat: host.lstat ?? lstatSync,
    path,
    home: host.home ?? homedir(),
    stateDir: monadStateDir(host.env ?? process.env, path),
    platform: path === nodePath.win32 ? "win32" : path === nodePath.posix ? "linux" : process.platform,
  };
}

/** Why a folder cannot be registered, in words for the person at the computer. */
export class ProjectFolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectFolderError";
  }
}

/**
 * The real path of `given`, or undefined for a path that is not absolute, has a "." or ".." segment, or does not
 * exist. A ".." is refused rather than resolved: the kernel takes a link and the ".." after it in that order
 * (`<link>/..` is the parent of the link's target), but Bun's realpathSync.native takes the ".." away first, as
 * path.resolve does, and would name the folder beside the link (measured on 1.3.10 and 1.3.14). A Windows short
 * name comes back as its long name (GetFinalPathNameByHandleW).
 */
export function realPathOf(given: string, host: FolderHost = {}): string | undefined {
  const h = hostOf(host);
  if (given.includes("\0") || !h.path.isAbsolute(given) || hasDotSegment(given)) {
    return undefined;
  }
  try {
    return h.realpath(given);
  } catch {
    return undefined;
  }
}

/** Whether a path has a "." or ".." segment, between either kind of separator. */
export function hasDotSegment(given: string): boolean {
  return given.split(/[\\/]/).some((segment) => segment === "." || segment === "..");
}

/** Why a real path may not be a registered folder, or undefined when it may. */
function folderRefusal(real: string, h: Host): string | undefined {
  let stat: { isDirectory(): boolean };
  try {
    stat = h.lstat(real);
  } catch {
    return "it does not exist";
  }
  if (!stat.isDirectory()) {
    return "it is not a folder";
  }
  if (h.path.dirname(real) === real) {
    return "it is the root of a file system";
  }
  const home = realPathOf(h.home, { realpath: h.realpath, path: h.path }) ?? h.home;
  if (real === home || containmentOf(real, home, { platform: h.platform, path: h.path }) === "inside") {
    return "it is the home folder, or holds it";
  }
  const state = realPathOf(h.stateDir, { realpath: h.realpath, path: h.path }) ?? h.stateDir;
  if (
    containmentOf(state, real, { platform: h.platform, path: h.path }) !== "outside" ||
    containmentOf(real, state, { platform: h.platform, path: h.path }) !== "outside"
  ) {
    return "it is inside monad's state directory, or holds it";
  }
  let git: { isDirectory(): boolean; isFile(): boolean };
  try {
    git = h.lstat(h.path.join(real, ".git"));
  } catch {
    return "it is not the top of a git repository";
  }
  if (!git.isDirectory() && !git.isFile()) {
    return "it is not the top of a git repository";
  }
  return undefined;
}

/** Whether a registered folder is still what it was: its real path is itself, and it may still be one. */
export function projectUsable(project: ProjectRow, host: FolderHost = {}): boolean {
  const h = hostOf(host);
  return realPathOf(project.path, host) === project.path && folderRefusal(project.path, h) === undefined;
}

/** What the phone's list and its writing need of the folders. */
export class Projects {
  constructor(
    private readonly store: SessionStore,
    private readonly host: FolderHost = {},
  ) {}

  /** Registers a folder by its real path; a name of the person's, or the folder's own. Throws ProjectFolderError. */
  add(given: string, name?: string): ProjectRow {
    const h = hostOf(this.host);
    if (given.includes("\0") || !h.path.isAbsolute(given)) {
      throw new ProjectFolderError("a folder is registered by its absolute path");
    }
    if (hasDotSegment(given)) {
      throw new ProjectFolderError(`${given} cannot be registered: name it without "." or ".." segments`);
    }
    const real = realPathOf(given, this.host);
    if (real === undefined) {
      throw new ProjectFolderError(`${given} cannot be registered: it does not exist`);
    }
    const refusal = folderRefusal(real, h);
    if (refusal !== undefined) {
      throw new ProjectFolderError(`${real} cannot be registered: ${refusal}`);
    }
    return this.store.writing.addProject(real, name ?? h.path.basename(real));
  }

  /** The registered folders, usable or not (the computer's list). */
  all(): ProjectRow[] {
    return this.store.writing.projects();
  }

  /** The registered folders that are still what they were: the phone's list. */
  usable(): ProjectRow[] {
    return this.all().filter((project) => projectUsable(project, this.host));
  }

  /** A registered folder by id, when it is still usable. */
  usableById(id: string): ProjectRow | undefined {
    const project = this.store.writing.project(id);
    return project && projectUsable(project, this.host) ? project : undefined;
  }

  /** Takes a folder off the list. Its sessions go on; a phone can no longer write to them. */
  remove(id: string): ProjectRow | undefined {
    return this.store.writing.removeProject(id);
  }

  /**
   * Whether a phone may write to a session now, and which registered folder it belongs to (decision record 0014):
   * the one function every write and every summary asks. `usable` is the list of usable folders, which a list of
   * summaries reads once for all of them, in the same step; a write reads it anew.
   */
  writable(record: SessionRecord, usable: ProjectRow[] = this.usable()): { writable: boolean; project?: ProjectRow } {
    if (record.pr !== undefined || record.mode === "review" || record.status === "closed") {
      return { writable: false };
    }
    const real = realPathOf(record.cwd, this.host);
    if (real === undefined) {
      return { writable: false };
    }
    const origin = this.store.writing.origin(record.id);
    if (origin !== undefined) {
      if (origin.path !== real || realPathOf(origin.path, this.host) !== origin.path) {
        return { writable: false };
      }
      if (origin.kind === "chat") {
        return { writable: true };
      }
      const project = origin.projectId === undefined ? undefined : usable.find((candidate) => candidate.id === origin.projectId);
      return project ? { writable: true, project } : { writable: false };
    }
    const project = usable.find((candidate) => candidate.path === real);
    return project ? { writable: true, project } : { writable: false };
  }
}

/** How long git may take to say whether a folder has changes. */
const STATUS_TIMEOUT_MS = 2000;

/**
 * The branch checked out in a registered folder, read from its HEAD file without running git: undefined when
 * HEAD is detached or cannot be read.
 */
export function branchOf(root: string, path: PathFlavor = nodePath): string | undefined {
  try {
    let gitDir = path.join(root, ".git");
    if (lstatSync(gitDir).isFile()) {
      const pointer = lineAfter(readSmall(gitDir), "gitdir:");
      if (pointer === undefined || pointer === "") {
        return undefined;
      }
      gitDir = path.resolve(root, pointer);
    }
    const ref = lineAfter(readSmall(path.join(gitDir, "HEAD")), "ref: refs/heads/");
    return ref === "" ? undefined : ref;
  } catch {
    return undefined;
  }
}

/** What follows `prefix` on the first line that starts with it, trimmed. */
function lineAfter(text: string, prefix: string): string | undefined {
  return text
    .split("\n")
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
}

/** A small regular file's text; anything else throws, without waiting on a pipe. */
function readSmall(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("not a file");
    }
    const bytes = Buffer.alloc(4096);
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether git sees changes or untracked files in a registered folder: monad's own git (no hook, no fsmonitor, no
 * filter or driver that the repository or the user configures runs, no untracked cache, no optional lock, nothing
 * fetched), and at most STATUS_TIMEOUT_MS. Undefined when git did not answer in time or at all.
 */
export async function hasChanges(root: string, timeoutMs = STATUS_TIMEOUT_MS): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs * 2);
  });
  // The whole of it is bounded, the reading of the config that safeGitEnv does first included.
  const answer = await Promise.race([gitStatusChanges(root, timeoutMs), late]);
  clearTimeout(timer);
  return answer;
}

async function gitStatusChanges(root: string, timeoutMs: number): Promise<boolean | undefined> {
  let env: Record<string, string>;
  try {
    env = await safeGitEnv(root);
  } catch {
    return undefined;
  }
  const argv = [
    "--no-optional-locks",
    ...SAFE_GIT_ARGS,
    "-c",
    "core.untrackedCache=false",
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=all",
  ];
  return await new Promise((resolve) => {
    execFile(
      "git",
      argv,
      { cwd: root, env: { ...process.env, ...env, ...NO_REMOTE }, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error ? undefined : String(stdout).length > 0);
      },
    );
  });
}
