import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";
import { execFile } from "@aaroncx/checks";
import type { FolderLevel, FolderRef, RecentFolder, SessionId, SessionRecord } from "@aaroncx/protocol";
import { containmentOf, type PathFlavor } from "./containment.ts";
import { monadStateDir } from "./paths.ts";
import type { SessionStore } from "./store.ts";
import { NO_REMOTE, SAFE_GIT_ARGS, safeGitEnv } from "./worktree.ts";
import { isPicked, type PickedKind, type ProjectRow } from "./writing-tables.ts";

/**
 * The folders a phone may write to (decision record 0014, milestone 3b). The computer registers them (`monad
 * project add`, over the master listener only); a phone never does. A folder is taken by its real path, as the
 * operating system resolves it (links and ".." in the order it meets them, a Windows short name as its long
 * name), and must be the top of a git repository; never a file system root, the home folder itself, a folder
 * that holds monad's state directory, or one inside it.
 *
 * The computer can also name an area (`monad project add <folder> --area`): a phone gets the names of the folders below
 * it, one level at a time, and can pick any of them for a session. That is less than registering one: nobody said whose
 * code is there. What is not shown cannot be picked, by the same rule.
 *
 * Whether a phone may write to a session is decided by one function, `writable`, at the time of each write and
 * for every summary: the session's real folder is a registered one that still is what it was, or a copy monadd
 * made of one that is still registered, or the folder monadd made for a plain chat, or one that a phone picked for
 * this very session and could pick now. A review session, a session with a pull request and a closed one never are.
 */

/** What the checks look at of a file or a folder. */
type FolderStat = Pick<Stats, "isDirectory" | "isFile" | "uid" | "dev">;

/** What the checks read of the file system and the person's computer; the real ones by default, fakes in tests. */
export interface FolderHost {
  /** realpathSync.native: the operating system's own resolution. Throws for a path that does not exist. */
  realpath?: (path: string) => string;
  /** lstatSync. */
  lstat?: (path: string) => FolderStat;
  path?: PathFlavor;
  home?: string;
  env?: Record<string, string | undefined>;
}

interface Host {
  realpath: (path: string) => string;
  lstat: (path: string) => FolderStat;
  /** The same for a whole level of an area, without holding monadd up. */
  lstatLater: (path: string) => Promise<FolderStat>;
  path: PathFlavor;
  home: string;
  stateDir: string;
  platform: NodeJS.Platform;
}

function hostOf(host: FolderHost = {}): Host {
  const path = host.path ?? nodePath;
  const fake = host.lstat;
  return {
    realpath: host.realpath ?? ((given) => realpathSync.native(given)),
    lstat: fake ?? lstatSync,
    lstatLater: fake ? async (given) => fake(given) : lstat,
    path,
    home: host.home ?? homedir(),
    stateDir: monadStateDir(host.env ?? process.env, path),
    platform: path === nodePath.win32 ? "win32" : path === nodePath.posix ? "linux" : process.platform,
  };
}

/** Why a folder cannot be registered or be an area, in words for the person at the computer. */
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

function statOf(path: string, h: Host): FolderStat | undefined {
  try {
    return h.lstat(path);
  } catch {
    return undefined;
  }
}

function realHome(h: Host): string {
  return realPathOf(h.home, { realpath: h.realpath, path: h.path }) ?? h.home;
}

/** Why a real path may be neither a registered folder nor an area nor in one, or undefined when it may. */
function placeRefusal(real: string, h: Host): string | undefined {
  const stat = statOf(real, h);
  if (stat === undefined) {
    return "it does not exist";
  }
  if (!stat.isDirectory()) {
    return "it is not a folder";
  }
  if (h.path.dirname(real) === real) {
    return "it is the root of a file system";
  }
  const home = realHome(h);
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
  return undefined;
}

/** Whether a `.git` makes its folder the top of a repository: a folder, or the file of a worktree. */
function isGit(git: FolderStat | undefined): boolean {
  return git !== undefined && (git.isDirectory() || git.isFile());
}

/** Why a real path may not be a registered folder, or undefined when it may. */
function folderRefusal(real: string, h: Host): string | undefined {
  return placeRefusal(real, h) ?? (isGit(statOf(h.path.join(real, ".git"), h)) ? undefined : "it is not the top of a git repository");
}

/**
 * Whether no phone sees a folder of this name nor starts in one: hidden, packages, or a name that could be read as more
 * than one, in a path or in a line of text.
 */
export function isClosedName(name: string): boolean {
  return name === "" || name.startsWith(".") || name === "node_modules" || /[/\\\p{Cc}]/u.test(name);
}

function homeDisk(h: Host): number | undefined {
  return statOf(realHome(h), h)?.dev;
}

/**
 * Why a folder may not be in an area for whose it is or for its disk. Another disk can be exchanged for one with other
 * folders at the same path, and be a server that does not answer.
 */
function strangerRefusal(stat: FolderStat | undefined, disk: number | undefined): string | undefined {
  if (stat === undefined) {
    return "it does not exist";
  }
  if (stat.uid !== process.getuid?.()) {
    return "it belongs to another user";
  }
  return stat.dev === disk ? undefined : "it is on another disk than the home folder";
}

/** Why a real path may be neither an area nor a folder that a phone picks in one, or undefined when it may. */
function areaRefusal(real: string, h: Host): string | undefined {
  if (h.platform === "win32") {
    return "monad has no areas on Windows yet"; // It has no user numbers, and a hidden folder no dot.
  }
  return (
    placeRefusal(real, h) ??
    strangerRefusal(statOf(real, h), homeDisk(h)) ??
    (real.split(h.path.sep).slice(1).some(isClosedName) ? "it is a hidden folder or one of packages, or in one" : undefined)
  );
}

/** Whether a registered folder is still what it was: its real path is itself, and it may still be one. */
export function projectUsable(project: ProjectRow, host: FolderHost = {}): boolean {
  const h = hostOf(host);
  return realPathOf(project.path, host) === project.path && folderRefusal(project.path, h) === undefined;
}

/** The same for an area. */
export function areaUsable(area: ProjectRow, host: FolderHost = {}): boolean {
  return realPathOf(area.path, host) === area.path && areaRefusal(area.path, hostOf(host)) === undefined;
}

/** What is usable now. A list of sessions takes it once for all of them, in one step; a write takes it anew. */
export interface FolderLook {
  projects: ProjectRow[];
  areas: ProjectRow[];
  /** What was found of each path so far (Projects.place): null for a folder that no phone may pick. */
  places: Map<string, FolderRef | null>;
}

/** A folder that a phone picks and that is not registered. */
export interface PickedFolder {
  path: string;
  kind: PickedKind;
}

const UNREADABLE = "monad cannot read it. On a Mac, allow it under System Settings, Privacy & Security, Files and Folders";

/** So many folders of a level are looked at together. */
const LOOKS_AT_ONCE = 64;
/** In one language, so that a server whose own is "C" does not put every capital first. */
const byName = new Intl.Collator("en").compare;

/** What the phone's list and its writing need of the folders. */
export class Projects {
  private readonly observers = new Set<() => void>();

  constructor(
    private readonly store: SessionStore,
    private readonly host: FolderHost = {},
  ) {}

  /**
   * Hears each time that a folder or an area is added, named anew or taken off its list here. `monad project` has monadd do
   * that. What another process writes into the database itself is not heard. Gives how to stop.
   */
  observe(observer: () => void): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  private changed(): void {
    for (const observer of this.observers) {
      observer();
    }
  }

  /** Registers a folder by its real path; a name of the person's, or the folder's own. Throws ProjectFolderError. */
  add(given: string, name?: string): ProjectRow {
    const real = this.realFolder(given, folderRefusal);
    const project = this.store.writing.addProject(real, name ?? hostOf(this.host).path.basename(real));
    this.changed();
    return project;
  }

  /**
   * Names an area in the same way. It is read once, so that a question of macOS, about the documents say, comes while the
   * person who named it sits there. That comes first: realpath opens the folder too, and would hold monadd up until then.
   */
  async addArea(given: string, name?: string): Promise<ProjectRow> {
    const isRead = await readdir(given).then(
      () => true,
      () => false,
    );
    const real = this.realFolder(given, areaRefusal);
    if (!isRead) {
      throw new ProjectFolderError(`${real} cannot be registered: ${UNREADABLE}`);
    }
    const area = this.store.writing.addProject(real, name ?? hostOf(this.host).path.basename(real), "areas");
    this.changed();
    return area;
  }

  /** The real path of a folder that the person named. Throws ProjectFolderError when it may not be what was asked for. */
  private realFolder(given: string, refusalOf: (real: string, h: Host) => string | undefined): string {
    const h = hostOf(this.host);
    if (given.includes("\0") || !h.path.isAbsolute(given)) {
      throw new ProjectFolderError("a folder is registered by its absolute path");
    }
    if (hasDotSegment(given)) {
      throw new ProjectFolderError(`${given} cannot be registered: name it without "." or ".." segments`);
    }
    const real = realPathOf(given, this.host);
    if (real === undefined) {
      const why = statOf(given, h)?.isDirectory() ? UNREADABLE : "it does not exist";
      throw new ProjectFolderError(`${given} cannot be registered: ${why}`);
    }
    const refusal = refusalOf(real, h);
    if (refusal !== undefined) {
      throw new ProjectFolderError(`${real} cannot be registered: ${refusal}`);
    }
    return real;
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

  /** The areas, usable or not (the computer's list). */
  areas(): ProjectRow[] {
    return this.store.writing.projects("areas");
  }

  /**
   * Takes a folder or an area off its list. The sessions there go on; a phone can no longer write to them, but for one
   * that it started in a picked folder which is still registered or in an area.
   */
  remove(id: string): ProjectRow | undefined {
    const removed = this.store.writing.removeProject(id) ?? this.store.writing.removeProject(id, "areas");
    if (removed) {
      this.changed();
    }
    return removed;
  }

  /** What is usable at this moment. */
  look(): FolderLook {
    return { projects: this.usable(), areas: this.areas().filter((area) => areaUsable(area, this.host)), places: new Map() };
  }

  /**
   * Where a folder is in an area, when a phone may pick it: below the area by its real path, so that no link is on the
   * way, with no closed name, and this user's own on the home folder's disk, as every folder on the way.
   */
  place(path: string, look: FolderLook): FolderRef | undefined {
    const known = look.places.get(path);
    if (known !== undefined) {
      return known ?? undefined;
    }
    const h = hostOf(this.host);
    let found: FolderRef | undefined;
    for (const area of look.areas) {
      if (path.startsWith(area.path + h.path.sep) && realPathOf(path, this.host) === path && areaRefusal(path, h) === undefined) {
        const names = path.slice(area.path.length + 1).split(h.path.sep);
        const onTheWay = names.slice(1).map((_, index) => h.path.join(area.path, ...names.slice(0, index + 1)));
        const disk = homeDisk(h);
        if (onTheWay.every((folder) => strangerRefusal(statOf(folder, h), disk) === undefined)) {
          found = { areaId: area.id, path: names };
          break;
        }
      }
    }
    look.places.set(path, found ?? null);
    return found;
  }

  /** The folder that a phone names, an area itself among them; undefined for what no phone may see. */
  private named({ areaId, path: names }: FolderRef, look: FolderLook): string | undefined {
    const area = look.areas.find(({ id }) => id === areaId);
    if (area === undefined || names.some(isClosedName)) {
      return undefined;
    }
    const path = hostOf(this.host).path.join(area.path, ...names);
    return names.length === 0 || this.place(path, look) !== undefined ? path : undefined;
  }

  /** The folder that a phone picks for a session: the registered one where one is there. Never an area itself. */
  pick(ref: FolderRef): ProjectRow | PickedFolder | undefined {
    const look = this.look();
    const path = ref.path.length === 0 ? undefined : this.named(ref, look);
    if (path === undefined) {
      return undefined;
    }
    return look.projects.find((project) => project.path === path) ?? { path, kind: this.kindOf(path) };
  }

  private kindOf(path: string): PickedKind {
    const h = hostOf(this.host);
    return isGit(statOf(h.path.join(path, ".git"), h)) ? "repository" : "folder";
  }

  /** The folders in an area or in a folder of it that a phone can pick, at most `limit`; undefined where it may not look. */
  async level(ref: FolderRef, limit: number): Promise<FolderLevel | undefined> {
    const h = hostOf(this.host);
    const look = this.look();
    const above = this.named(ref, look);
    if (above === undefined) {
      return undefined;
    }
    let names: string[];
    try {
      const entries = await readdir(above, { withFileTypes: true });
      names = entries.filter((entry) => !entry.isFile() && !isClosedName(entry.name)).map(({ name }) => name);
    } catch {
      return undefined;
    }
    const registered = new Map(look.projects.map(({ path, id }) => [path, id]));
    const disk = homeDisk(h);
    const folders: FolderLevel["folders"] = [];
    const lookAt = async (name: string): Promise<void> => {
      const path = h.path.join(above, name);
      const stat = await h.lstatLater(path).catch(() => undefined);
      if (stat?.isDirectory() && strangerRefusal(stat, disk) === undefined) {
        const git = await h.lstatLater(h.path.join(path, ".git")).catch(() => undefined);
        folders.push({ name, repository: isGit(git), projectId: registered.get(path) ?? null });
      }
    };
    for (let from = 0; from < names.length; from += LOOKS_AT_ONCE) {
      await Promise.all(names.slice(from, from + LOOKS_AT_ONCE).map(lookAt));
    }
    folders.sort((a, b) => Number(b.repository) - Number(a.repository) || byName(a.name, b.name));
    return { folders: folders.slice(0, limit), more: folders.length > limit };
  }

  /** The folders that phones picked last, can pick now, and that are not registered. */
  recent(limit: number, look: FolderLook): RecentFolder[] {
    const recent: RecentFolder[] = [];
    for (const { path, lastSessionAt } of this.store.writing.pickedFolders()) {
      if (recent.length === limit) {
        break;
      }
      const place = look.projects.some((project) => project.path === path) ? undefined : this.place(path, look);
      if (place !== undefined) {
        recent.push({ ...place, repository: this.kindOf(path) === "repository", lastSessionAt });
      }
    }
    return recent;
  }

  /** The folder that a session belongs to, whatever became of both since (WritingTables.folderOf). */
  folderOf(id: SessionId): { id: string; name: string } | undefined {
    return this.store.writing.folderOf(id, (path) => realPathOf(path, this.host));
  }

  /**
   * Whether a phone may write to a session now, and which folder it belongs to (decision record 0014): the one function
   * every write and every summary asks.
   */
  writable(record: SessionRecord, look: FolderLook = this.look()): { writable: boolean; project?: Pick<ProjectRow, "id" | "name" | "path"> } {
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
      const project = look.projects.find((candidate) => candidate.id === origin.projectId);
      if (!isPicked(origin.kind)) {
        return project ? { writable: true, project } : { writable: false };
      }
      // A picked folder has the careful form of a session and no other: one that somebody at the computer moved to fix
      // mode is the computer's. The pick stands with the session, so it opens no other one in the same folder.
      if (record.mode !== "interactive" || record.trust === "trusted" || origin.projectId === undefined) {
        return { writable: false };
      }
      // Its messages are not signed because it was a repository (SessionManager.signsMessages). Another folder in its
      // place can hold anything.
      if (origin.kind === "repository" && this.kindOf(real) !== "repository") {
        return { writable: false };
      }
      if (project) {
        return { writable: true, project };
      }
      const picked = { id: origin.projectId, name: hostOf(this.host).path.basename(real), path: real };
      return this.place(real, look) ? { writable: true, project: picked } : { writable: false };
    }
    const project = look.projects.find((candidate) => candidate.path === real);
    return project ? { writable: true, project } : { writable: false };
  }
}

/** How long git may take to read a folder's config, and again to say whether it has changes. */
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
 * fetched), and for each of its two runs at most STATUS_TIMEOUT_MS. Undefined when git did not answer in time or at all.
 */
export async function hasChanges(root: string): Promise<boolean | undefined> {
  let env: Record<string, string>;
  try {
    env = await safeGitEnv(root, process.env, { timeoutMs: STATUS_TIMEOUT_MS });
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
      { cwd: root, env: { ...process.env, ...env, ...NO_REMOTE }, timeout: STATUS_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error ? undefined : String(stdout).length > 0);
      },
    );
  });
}
