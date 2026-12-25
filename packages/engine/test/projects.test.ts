import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { join } from "node:path";
import type { FolderRef, SessionRecord } from "@aaroncx/protocol";
import {
  branchOf,
  branchSlug,
  chatFolder,
  copyBranchName,
  createOwnCopy,
  lacksCommit,
  NoCommitError,
  type FolderHost,
  gcWorktrees,
  hasChanges,
  NO_REMOTE,
  ProjectFolderError,
  Projects,
  realPathOf,
  SessionStore,
  worktreesRoot,
} from "../src/index.ts";

/**
 * The registered folders a phone may write to (decision record 0014, milestone 3b): taken by their real path, the
 * top of a git repository, never home, a root or monad's own state; which sessions a phone may write to; the own
 * copy of a folder and what gc does with one. Nothing of a repository's config, hooks, fsmonitor, textconv or
 * filters ever runs. And the areas, below which a phone picks a folder: what it sees of one, what it can start in, and
 * which sessions that opens.
 */

let dirs: string[] = [];
let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    store.close();
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

const IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  return gitWith({}, cwd, ...args);
}

function gitWith(more: Record<string, string>, cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...IDENTITY, ...more } }).trim();
}

/** A scratch place, by its real path (macOS's temporary directory is behind a link). */
function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-projects-")));
  dirs.push(dir);
  return dir;
}

function repo(at: string): string {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  writeFileSync(join(at, "a.txt"), "a\n");
  git(at, "add", "-A");
  git(at, "commit", "-q", "-m", "first");
  return at;
}

/**
 * An unpacked archive can bring this: a clone made with --filter that has a program of its own to fetch with. `armed`
 * says whether it ran since the last time.
 */
function fetchTrap(root: string, folder: string) {
  const mark = join(root, "mark");
  const program = join(root, "program.sh");
  writeFileSync(program, `echo ran >> "${mark.replaceAll("\\", "/")}"\nexit 1\n`);
  const run = `sh '${program.replaceAll("\\", "/")}'`;
  for (const [key, value] of [
    ["core.repositoryformatversion", "1"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.url", "file:///nowhere"],
    ["remote.origin.uploadpack", run],
  ] as const) {
    git(folder, "config", key, value);
  }
  const armed = () => {
    const ran = existsSync(mark);
    rmSync(mark, { force: true });
    return ran;
  };
  return { run, armed };
}

/** Takes an object out of a repository, as in a clone that did not get it. */
function lose(folder: string, name: string): void {
  const id = git(folder, "rev-parse", name);
  rmSync(join(folder, ".git", "objects", id.slice(0, 2), id.slice(2)));
}

function setup() {
  const root = scratch();
  const env = { ...process.env, MONAD_HOME: join(root, "home", ".monad") };
  mkdirSync(env.MONAD_HOME, { recursive: true });
  const store = new SessionStore({ dbPath: join(env.MONAD_HOME, "monad.db"), index: false });
  stores.push(store);
  const projects = new Projects(store, { env, home: join(root, "home") });
  return { root, env, store, projects };
}

function record(store: SessionStore, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  const now = new Date().toISOString();
  return store.create({
    id: Bun.randomUUIDv7(),
    cwd,
    backend: "claude-acp",
    mode: "interactive",
    status: "idle",
    trust: "trusted",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
}

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectFolderError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("registering a folder", () => {
  test("takes its real path and a name, and the same folder again keeps its id", () => {
    const { root, projects } = setup();
    const folder = repo(join(root, "work", "app"));
    const added = projects.add(folder);
    expect(added).toMatchObject({ name: "app", path: folder });
    expect(projects.add(`${folder}${path.sep}`, "App")).toMatchObject({ id: added.id, name: "App" });
    projects.remove(added.id);
    expect(projects.usable()).toEqual([]);
    expect(projects.add(folder).id).toBe(added.id);
  });

  test("refuses what is not the top of a repository, home, a root, monad's state, and what holds them", () => {
    const { root, env, projects } = setup();
    const folder = repo(join(root, "work", "app"));
    mkdirSync(join(folder, "sub"));
    expect(refusal(() => projects.add(join(folder, "sub")))).toContain("not the top of a git repository");
    expect(refusal(() => projects.add("relative/app"))).toContain("absolute path");
    expect(refusal(() => projects.add(join(root, "missing")))).toContain("does not exist");
    writeFileSync(join(root, "file"), "");
    expect(refusal(() => projects.add(join(root, "file")))).toContain("not a folder");
    git(join(root, "home"), "init", "-q");
    expect(refusal(() => projects.add(join(root, "home")))).toContain("home folder");
    git(root, "init", "-q");
    expect(refusal(() => projects.add(root))).toContain("home folder, or holds it");
    const inState = repo(join(env.MONAD_HOME as string, "worktrees", "x"));
    expect(refusal(() => projects.add(inState))).toContain("state directory");
    expect(refusal(() => projects.add(path.parse(root).root))).toContain("root of a file system");
    // The real home and the real root, whatever this machine's are.
    expect(() => new Projects(stores[0] as SessionStore).add(homedir())).toThrow(ProjectFolderError);
  });

  test("a link is its target; a '..' is refused, at registration and afterwards", () => {
    const { root, projects, store } = setup();
    const folder = repo(join(root, "work", "app"));
    const other = repo(join(root, "elsewhere", "deep", "other"));
    symlinkSync(folder, join(root, "link"), "junction");
    expect(projects.add(join(root, "link")).path).toBe(folder);
    // "<link to a deep folder>/.." is the target's parent for the kernel; monad refuses to guess. Spelled out, not
    // joined: path.join would take the ".." away before anyone sees it.
    mkdirSync(join(other, "inner"));
    symlinkSync(join(other, "inner"), join(root, "deep-link"), "junction");
    const dotted = `${join(root, "deep-link")}${path.sep}..`;
    expect(refusal(() => projects.add(dotted))).toContain('without "." or ".."');
    expect(refusal(() => projects.add(`${folder}${path.sep}.`))).toContain('without "." or ".."');
    projects.add(other);
    // Afterwards: a session in a link to a registered folder writes there; one beside it, or spelled with "..", not.
    expect(projects.writable(record(store, join(root, "link"))).writable).toBe(true);
    expect(projects.writable(record(store, join(root, "work"))).writable).toBe(false);
    expect(projects.writable(record(store, dotted)).writable).toBe(false);
    expect(projects.writable(record(store, `${folder}${path.sep}..${path.sep}app`)).writable).toBe(false);
    // The registered folder is swapped for a link to one that is not registered: it is no longer what it was.
    const session = record(store, folder);
    const stranger = repo(join(root, "stranger"));
    rmSync(folder, { recursive: true, force: true });
    symlinkSync(stranger, folder, "junction");
    expect(projects.usable().map((project) => project.path)).toEqual([other]);
    expect(projects.writable(session).writable).toBe(false);
    expect(projects.writable(record(store, join(root, "link"))).writable).toBe(false);
  });

  test("a Windows short name is its long name: the system's own resolution decides", () => {
    // A fake of realpathSync.native on win32, which gives the long name of a short one (GetFinalPathNameByHandleW).
    const disk = new Map([
      ["C:\\Users\\someone\\PROGRA~1\\app", "C:\\Users\\someone\\Programs Here\\app"],
      ["C:\\Users\\someone\\Programs Here\\app", "C:\\Users\\someone\\Programs Here\\app"],
      ["C:\\Users\\someone", "C:\\Users\\someone"],
    ]);
    const host = {
      path: path.win32,
      home: "C:\\Users\\someone",
      env: { MONAD_HOME: "C:\\Users\\someone\\.monad" },
      realpath: (given: string) => {
        const real = disk.get(given);
        if (real === undefined) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return real;
      },
      lstat: (given: string) => ({
        isDirectory: () => disk.has(given) || given.endsWith("\\.git"),
        isFile: () => false,
        uid: 0,
        dev: 0,
      }),
    };
    const { store } = setup();
    const projects = new Projects(store, host);
    const added = projects.add("C:\\Users\\someone\\PROGRA~1\\app");
    expect(added.path).toBe("C:\\Users\\someone\\Programs Here\\app");
    expect(projects.writable(record(store, "C:\\Users\\someone\\PROGRA~1\\app"))).toMatchObject({ writable: true });
    expect(projects.writable(record(store, "C:\\Users\\someone\\Programs Here\\app")).project?.id).toBe(added.id);
    expect(() => projects.add("C:\\Users\\someone")).toThrow(ProjectFolderError);
  });
});

describe("who may write", () => {
  test("a registered folder, a copy monadd made of one still registered, a chat; never a review or a closed one", () => {
    const { root, projects, store } = setup();
    const folder = repo(join(root, "work", "app"));
    const project = projects.add(folder);
    expect(projects.writable(record(store, folder))).toEqual({ writable: true, project });
    expect(projects.writable(record(store, folder, { mode: "review" })).writable).toBe(false);
    const pr = { repo: "o/r", number: 1, url: "u", headSha: "h", baseRef: "main", baseSha: "b", title: "t" };
    expect(projects.writable(record(store, folder, { pr })).writable).toBe(false);
    expect(projects.writable(record(store, folder, { status: "closed" })).writable).toBe(false);
    expect(projects.writable(record(store, join(root, "work"))).writable).toBe(false);

    const copyPath = join(root, "copy");
    mkdirSync(copyPath);
    const copy = record(store, copyPath, { mode: "fix" });
    store.writing.setOrigin({ sessionId: copy.id, kind: "copy", path: copyPath, projectId: project.id, branch: "monad/x-1" });
    expect(projects.writable(copy)).toEqual({ writable: true, project });
    const chatPath = join(root, "chat");
    mkdirSync(chatPath);
    const chat = record(store, chatPath);
    store.writing.setOrigin({ sessionId: chat.id, kind: "chat", path: chatPath });
    expect(projects.writable(chat)).toEqual({ writable: true });
    // A copy whose folder is taken off the list is read only, like the folder's own sessions.
    projects.remove(project.id);
    expect(projects.writable(copy).writable).toBe(false);
    expect(projects.writable(record(store, folder)).writable).toBe(false);
    // An origin that is not the session's real folder counts for nothing.
    const moved = record(store, folder);
    store.writing.setOrigin({ sessionId: moved.id, kind: "chat", path: chatPath });
    expect(projects.writable(moved).writable).toBe(false);
  });
});

test("Windows has no areas yet", async () => {
  const { store } = setup();
  const home = "C:\\Users\\someone";
  const folder = { isDirectory: () => true, isFile: () => false, uid: 0, dev: 0 };
  const projects = new Projects(store, { path: path.win32, home, env: { MONAD_HOME: `${home}\\.monad` }, realpath: (given) => given, lstat: () => folder });
  await expect(projects.addArea(`${home}\\work`)).rejects.toThrow(`${home}\\work cannot be registered: monad has no areas on Windows yet`);
  // Nor one that was named before, by a database that came from another computer.
  store.writing.addProject(`${home}\\work`, "work", "areas");
  expect(projects.look().areas).toEqual([]);
});

describe.skipIf(process.platform === "win32")("an area, and the folders that a phone picks in it", () => {
  /** An area with a repository, a folder of repositories and a plain one; `host` stands in for what the disk says. */
  async function area(host: FolderHost = {}) {
    const s = setup();
    const work = join(s.root, "work");
    for (const at of ["github/app", "github/monad"]) {
      mkdirSync(join(work, at, ".git"), { recursive: true });
    }
    mkdirSync(join(work, "notes", "deep"), { recursive: true });
    const projects = new Projects(s.store, { env: s.env, home: join(s.root, "home"), ...host });
    const { id } = await projects.addArea(work);
    const ref = (...names: string[]): FolderRef => ({ areaId: id, path: names });
    /** A session as a phone starts one in a folder that it picked, last used on that day of the month. */
    const startOn = (day: number, ...names: string[]) => {
      const picked = projects.pick(ref(...names));
      if (picked === undefined || !("kind" in picked)) {
        throw new Error(`${names.join("/")} is not there to pick`);
      }
      const session = record(s.store, picked.path, { trust: "untrusted", updatedAt: `2026-12-0${day}T00:00:00.000Z` });
      const projectId = s.store.writing.folderId(picked.path);
      s.store.writing.setOrigin({ sessionId: session.id, kind: picked.kind, path: picked.path, projectId });
      return { session, projectId };
    };
    const start = (...names: string[]) => startOn(1, ...names);
    return { ...s, work, projects, id, ref, start, startOn };
  }
  const names = async (projects: Projects, ref: FolderRef) => (await projects.level(ref, 100))?.folders.map(({ name }) => name);

  test("is named by its real path, and the same folder again keeps its id; it is no registered folder", async () => {
    const { root, work, projects, id, store } = await area();
    symlinkSync(work, join(root, "link"));
    expect(await projects.addArea(join(root, "link"), "Mine")).toMatchObject({ id, name: "Mine", path: work });
    // What an older monadd reads of this database has nothing of it.
    expect([projects.all(), store.writing.projects(), projects.usableById(id)]).toEqual([[], [], undefined]);
    expect(projects.remove(id)).toMatchObject({ id, name: "Mine" });
    expect([projects.areas(), projects.remove(id)]).toEqual([[], undefined]);
    expect((await projects.addArea(work)).id).toBe(id);
    // A repository can be both, with an id for each.
    git(work, "init", "-q");
    const registered = projects.add(work);
    expect(registered.id).not.toBe(id);
    projects.remove(registered.id);
    expect(projects.areas()).toMatchObject([{ id }]);
  });

  test("is refused, in these words", async () => {
    const { root, work, env, projects } = await area();
    const why = async (at: string, of = projects) => {
      const said = await of.addArea(at).then(
        () => "nothing against it",
        (error: Error) => error.message,
      );
      return said.replace(`${at} cannot be registered: `, "");
    };
    writeFileSync(join(root, "file"), "");
    const homes = join(root, "homes");
    for (const at of ["homes/me/.monad/worktrees", "work/.config/deep", "work/node_modules/deep"]) {
      mkdirSync(join(root, at), { recursive: true });
    }
    expect(await why(join(root, "missing"))).toBe("it does not exist");
    expect(await why(join(root, "file"))).toBe("it is not a folder");
    expect(await why("/")).toBe("it is the root of a file system");
    expect(await why(join(root, "home"))).toBe("it is the home folder, or holds it");
    expect(await why(root)).toBe("it is the home folder, or holds it");
    expect(await why(env.MONAD_HOME)).toBe("it is inside monad's state directory, or holds it");
    const elsewhere = new Projects(stores[0] as SessionStore, { home: work, env: { MONAD_HOME: join(homes, "me", ".monad") } });
    expect(await why(homes, elsewhere)).toBe("it is inside monad's state directory, or holds it");
    expect(await why(join(homes, "me", ".monad", "worktrees"), elsewhere)).toBe("it is inside monad's state directory, or holds it");
    for (const at of [".config", ".config/deep", "node_modules", "node_modules/deep"]) {
      expect(await why(join(work, at))).toBe("it is a hidden folder or one of packages, or in one");
    }
    const saying = (change: { uid?: number; dev?: number }) =>
      new Projects(stores[0] as SessionStore, { env, home: join(root, "home"), lstat: (at) => Object.assign(lstatSync(at), at === work ? change : {}) });
    expect(await why(work, saying({ uid: 987654 }))).toBe("it belongs to another user");
    expect(await why(work, saying({ dev: 987654 }))).toBe("it is on another disk than the home folder");
    // Nor does one stay an area that has become such a folder since.
    expect([saying({}), saying({ uid: 987654 }), saying({ dev: 987654 })].map((of) => of.look().areas.length)).toEqual([1, 0, 0]);
    if (process.getuid?.() !== 0) {
      mkdirSync(join(root, "shut"), { mode: 0o000 });
      const said = await why(join(root, "shut"));
      chmodSync(join(root, "shut"), 0o700);
      expect(said).toBe("monad cannot read it. On a Mac, allow it under System Settings, Privacy & Security, Files and Folders");
    }
    await expect(projects.addArea("work")).rejects.toThrow("absolute path");
    await expect(projects.addArea(`${work}/github/..`)).rejects.toThrow('without "." or ".."');
  });

  test("shows one level by name, repositories first, and nothing that a phone cannot pick", async () => {
    const { root, work, projects, ref } = await area();
    const app = projects.add(join(work, "github", "app"));
    mkdirSync(join(root, "outside", ".git"), { recursive: true });
    for (const at of [".hidden", "node_modules", "back\\slash", "two\nlines", " blank ", "Zoo", "half\ufffd", "tree"]) {
      mkdirSync(join(work, at));
    }
    writeFileSync(join(work, "tree", ".git"), "gitdir: /nowhere\n"); // A worktree's.
    writeFileSync(join(work, "file"), "");
    symlinkSync(join(root, "outside"), join(work, "out"));
    symlinkSync(join(work, "notes"), join(work, "in"));
    symlinkSync("/nowhere", join(work, "dangling"));
    expect(await projects.level(ref(), 100)).toEqual({
      folders: [
        { name: "tree", repository: true, projectId: null },
        { name: " blank ", repository: false, projectId: null },
        { name: "github", repository: false, projectId: null },
        { name: "half\ufffd", repository: false, projectId: null }, // A name like any other: it comes back as it is.
        { name: "notes", repository: false, projectId: null },
        { name: "Zoo", repository: false, projectId: null },
      ],
      more: false,
    });
    expect(await projects.level(ref("github"), 100)).toEqual({
      folders: [
        { name: "app", repository: true, projectId: app.id },
        { name: "monad", repository: true, projectId: null },
      ],
      more: false,
    });
    expect(await projects.level(ref("github"), 1)).toEqual({ folders: [{ name: "app", repository: true, projectId: app.id }], more: true });
    expect(await projects.level(ref("notes", "deep"), 100)).toEqual({ folders: [], more: false });
  });

  test("gives nothing for what is not shown, neither to look into nor to start in", async () => {
    const { root, work, projects, ref, id } = await area();
    for (const at of [".hidden/app", "node_modules/app", "notes/.git/app"]) {
      mkdirSync(join(work, at), { recursive: true });
    }
    writeFileSync(join(work, "file"), "");
    mkdirSync(join(root, "outside"));
    symlinkSync(join(root, "outside"), join(work, "out"));
    symlinkSync(join(work, "github"), join(work, "in"));
    const bad = [
      ["missing"], [".hidden"], [".hidden", "app"], ["node_modules"], ["node_modules", "app"], ["notes", ".git"], ["notes", ".git", "app"],
      ["file"], ["out"], ["in"], ["in", "app"], [".."], ["github", "..", "notes"], ["."], ["", "github"], ["github/app"], ["github\\app"],
      ["/etc"], ["notes\0"], ["n\ud800tes"], ["GitHub"],
    ];
    for (const names of bad) {
      expect({ names, level: await projects.level(ref(...names), 10), pick: projects.pick(ref(...names)) }).toEqual({ names, level: undefined, pick: undefined });
    }
    // The area itself is looked into, and never started in.
    expect([await projects.level(ref(), 10), projects.pick(ref())]).toEqual([expect.any(Object), undefined]);
    for (const areaId of [crypto.randomUUID(), projects.add(join(work, "github", "app")).id]) {
      expect([await projects.level({ areaId, path: ["github"] }, 10), projects.pick({ areaId, path: ["github"] })]).toEqual([undefined, undefined]);
    }
    projects.remove(id);
    expect([await projects.level(ref("github"), 10), projects.pick(ref("github"))]).toEqual([undefined, undefined]);
  });

  test("keeps out the folders of another user and of another disk, and what is below them", async () => {
    let change: { uid?: number; dev?: number } = {};
    const changed = (at: string) => at.endsWith("/github") || at.endsWith("/deep");
    const { projects, ref } = await area({ lstat: (at) => Object.assign(lstatSync(at), changed(at) ? change : {}) });
    expect([await names(projects, ref()), await names(projects, ref("notes"))]).toEqual([["github", "notes"], ["deep"]]);
    expect(projects.pick(ref("github", "app"))).toMatchObject({ kind: "repository" });
    for (change of [{ uid: 987654 }, { dev: 987654 }]) {
      expect([await names(projects, ref()), await names(projects, ref("notes"))]).toEqual([["notes"], []]);
      expect(projects.pick(ref("github", "app"))).toBeUndefined();
      expect([await projects.level(ref("github"), 10), projects.pick(ref("notes", "deep"))]).toEqual([undefined, undefined]);
    }
  });

  test("a pick opens its own session and no other: not the computer's, not one of before", async () => {
    const { work, projects, ref, start, store, id } = await area();
    const app = join(work, "github", "app");
    const old = record(store, app); // A phone started it directly in the folder while that was registered, and it is trusted.
    const registered = projects.add(app);
    expect(projects.pick(ref("github", "app"))).toEqual(registered);
    expect(projects.writable(old).writable).toBe(true);
    projects.remove(registered.id);
    expect(projects.writable(old).writable).toBe(false);
    const { session, projectId } = start("github", "app");
    expect(projectId).toBe(registered.id);
    expect(projects.writable(session)).toEqual({ writable: true, project: { id: projectId, name: "app", path: session.cwd } });
    expect(projects.writable(old).writable).toBe(false);
    // Whatever the computer made of it since: it is no longer what the phone picked.
    for (const more of [{ mode: "fix" }, { mode: "review" }, { trust: "trusted" }, { status: "closed" }] as const) {
      expect({ more, ...projects.writable({ ...session, ...more }) }).toEqual({ more, writable: false });
    }
    // The area taken away shuts it, a registration opens it, and in fix mode that does not either.
    projects.remove(id);
    expect(projects.writable(session)).toEqual({ writable: false });
    projects.add(app, "App");
    expect(projects.writable(session)).toMatchObject({ writable: true, project: { id: projectId, name: "App" } });
    expect(projects.writable({ ...session, mode: "fix" }).writable).toBe(false);
  });

  test("a folder keeps the id of its first pick when it is registered, and the area that comes back opens its sessions", async () => {
    const { work, projects, start, id } = await area();
    const first = start("notes");
    const again = start("notes");
    expect(again.projectId).toBe(first.projectId);
    projects.remove(id);
    expect(projects.writable(first.session).writable).toBe(false);
    expect((await projects.addArea(work)).id).toBe(id);
    expect(projects.writable(first.session)).toEqual({ writable: true, project: { id: first.projectId, name: "notes", path: first.session.cwd } });
    git(join(work, "notes"), "init", "-q");
    expect(projects.add(join(work, "notes")).id).toBe(first.projectId);
    // The folder became a link to another one of the area: it is not what was picked.
    renameSync(join(work, "notes"), join(work, "moved"));
    symlinkSync(join(work, "moved"), join(work, "notes"));
    expect(projects.writable(first.session).writable).toBe(false);
  });

  test("the last picks, newest first, without the registered ones and without what cannot be picked now", async () => {
    const { work, projects, startOn, id } = await area();
    for (const [index, names] of [["notes"], ["github", "app"], ["github", "monad"], ["github"], ["notes"]].entries()) {
      startOn(index + 1, ...names);
    }
    const recent = (limit = 10) => projects.recent(limit, projects.look()).map(({ path: names, repository }) => [names.join("/"), repository]);
    expect(recent()).toEqual([["notes", false], ["github", false], ["github/monad", true], ["github/app", true]]);
    expect(projects.recent(1, projects.look())).toEqual([{ areaId: id, path: ["notes"], repository: false, lastSessionAt: "2026-12-05T00:00:00.000Z" }]);
    projects.add(join(work, "github", "app"));
    rmSync(join(work, "notes"), { recursive: true });
    expect(recent()).toEqual([["github", false], ["github/monad", true]]);
    projects.remove(id);
    expect(recent()).toEqual([]);
  });

  test("a list of sessions looks at the folder that they share once", async () => {
    const looks: string[] = [];
    const { work, projects, start } = await area({
      lstat: (at) => {
        looks.push(at);
        return lstatSync(at);
      },
    });
    const sessions = Array.from({ length: 30 }, () => start("github", "app").session);
    const looksFor = (some: SessionRecord[]) => {
      looks.length = 0;
      const look = projects.look();
      expect(some.every((session) => projects.writable(session, look).writable)).toBe(true);
      return looks.filter((at) => at === join(work, "github", "app")).length;
    };
    const one = looksFor(sessions.slice(0, 1));
    expect(one).toBeGreaterThan(0);
    expect(looksFor(sessions)).toBe(one);
  });
});

describe("a folder's state, its own copy and gc", () => {
  /** A repository whose config, hooks, fsmonitor, textconv, diff and merge drivers and filters write `mark` when they run. */
  function trapped(at: string, mark: string): string {
    repo(at);
    const shown = mark.replaceAll("\\", "/");
    const script = join(at, "..", "trap.sh");
    writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> "${shown}"\ncat\n`);
    chmodSync(script, 0o755);
    const run = script.replaceAll("\\", "/");
    writeFileSync(join(at, ".gitattributes"), "* filter=trap diff=trap merge=trap\n");
    git(at, "add", "-A");
    git(at, "commit", "-q", "-m", "attributes");
    mkdirSync(join(at, ".git", "hooks"), { recursive: true });
    for (const hook of ["post-checkout", "pre-commit", "post-index-change", "reference-transaction", "pre-auto-gc"]) {
      writeFileSync(join(at, ".git", "hooks", hook), `#!/bin/sh\necho "${hook}" >> "${shown}"\n`);
      chmodSync(join(at, ".git", "hooks", hook), 0o755);
    }
    for (const [key, value] of [
      ["core.fsmonitor", run],
      ["filter.trap.clean", run],
      ["filter.trap.smudge", run],
      ["filter.trap.process", run],
      ["filter.trap.required", "true"],
      ["diff.trap.textconv", run],
      ["diff.trap.command", run],
      ["merge.trap.driver", run],
      ["hook.trap.command", run],
      ["hook.trap.event", "post-checkout"],
    ] as const) {
      git(at, "config", key, value);
    }
    // A tracked file changed after the index was written: git has to look at its content.
    writeFileSync(join(at, "a.txt"), "changed\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(at, "a.txt"), later, later);
    return at;
  }

  test("nothing of the repository runs: its state, a copy of it, and gc of that copy", async () => {
    const { root, env, projects, store } = setup();
    const mark = join(root, "mark");
    const folder = trapped(join(root, "work", "app"), mark);
    const project = projects.add(folder);
    expect(branchOf(folder)).toBe("main");
    expect(await hasChanges(folder)).toBe(true);
    const sessionId = Bun.randomUUIDv7();
    const copy = await createOwnCopy({ repoRoot: project.path, sessionId, title: "Fix the login (again)!", env });
    expect(copy.branch).toBe(`monad/fix-the-login-again-${sessionId.replaceAll("-", "").slice(-6)}`);
    expect(copy.path.startsWith(worktreesRoot(env))).toBe(true);
    expect(existsSync(join(copy.path, "a.txt"))).toBe(true);
    expect(git(copy.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(copy.branch);
    expect(branchOf(copy.path)).toBe(copy.branch);
    const closed = record(store, copy.path, { status: "closed" });
    expect(closed).toBeDefined();
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    utimesSync(copy.path, old, old);
    const { removed } = await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
    expect(removed).toEqual([copy.path]);
    expect(git(folder, "branch", "--list", copy.branch)).toContain(copy.branch);
    expect(existsSync(mark) ? readFileSync(mark, "utf8") : "nothing ran").toBe("nothing ran");
    if (process.platform !== "win32") {
      // The trap works: git as a person runs it, it writes the mark.
      try {
        git(folder, "status");
      } catch {
        // A required filter that only echoes may fail; the mark is what counts.
      }
      expect(existsSync(mark)).toBe(true);
    }
  });

  test("a repository with a submodule is copied, without it, also where git is told to go into each", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    writeFileSync(join(folder, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n');
    git(folder, "add", ".gitmodules");
    git(folder, "update-index", "--add", "--cacheinfo", `160000,${git(folder, "rev-parse", "HEAD").trim()},sub`);
    git(folder, "commit", "-q", "-m", "a submodule");
    git(folder, "config", "submodule.sub.url", "../sub");
    git(folder, "config", "submodule.recurse", "true");
    const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "copy", env });
    expect([existsSync(join(copy.path, "a.txt")), readdirSync(join(copy.path, "sub"))]).toEqual([true, []]);
  });

  test("a branch without a commit is told apart from everything else that stops a copy, and no program of the repository runs for it", async () => {
    const { root, env } = setup();
    const refusal = (repoRoot: string) => createOwnCopy({ repoRoot, sessionId: Bun.randomUUIDv7(), title: "copy", env }).then(() => undefined, (error: Error) => error);
    const empty = join(root, "work", "empty");
    mkdirSync(empty, { recursive: true });
    expect(await lacksCommit(empty)).toBe(false); // No repository.
    git(empty, "init", "-q");
    expect([await lacksCommit(empty), await refusal(empty)]).toEqual([true, expect.any(NoCommitError)]);
    const folder = repo(join(root, "work", "app"));
    expect(await lacksCommit(folder)).toBe(false);
    git(folder, "checkout", "-q", "--orphan", "new");
    expect([await lacksCommit(folder), await refusal(folder)]).toEqual([true, expect.any(NoCommitError)]);
    git(folder, "checkout", "-q", "-f", "main");

    // The commit is lost, and the repository names a program that would get it.
    const { armed } = fetchTrap(root, folder);
    lose(folder, "HEAD");
    expect(() => git(folder, "log")).toThrow();
    expect(armed()).toBe(true);
    const error = await refusal(folder);
    expect([await lacksCommit(folder), error instanceof NoCommitError, error?.message]).toEqual([false, false, expect.stringContaining("git ")]);
    expect(armed()).toBe(false);
  });

  // Windows has no pipe in a folder.
  test.skipIf(process.platform === "win32")("where git waits for a file of the repository, the question for a commit ends, and a copy asks it once", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    execFileSync("mkfifo", [join(folder, ".git", "packed-refs")]);
    const ending = new AbortController();
    setTimeout(() => ending.abort(), 500);
    let from = performance.now();
    expect(await lacksCommit(folder, ending.signal)).toBe(false);
    expect(performance.now() - from).toBeLessThan(8_000);
    from = performance.now();
    await expect(createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "copy", env })).rejects.toThrow("git worktree add");
    expect(performance.now() - from).toBeLessThan(18_000); // One wait of ten seconds, not two.
  }, 60_000);

  test("no program that the repository names runs to fetch what it misses: its state, a copy, and gc of one", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "before", env });
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    utimesSync(copy.path, old, old);
    const { run, armed } = fetchTrap(root, folder);
    lose(folder, "HEAD^{tree}");
    // The trap works: git as a person runs it starts the program.
    expect(() => git(folder, "status")).toThrow();
    expect(armed()).toBe(true);

    expect(await hasChanges(folder)).toBeUndefined();
    await expect(createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "after", env })).rejects.toThrow("git reset --hard");
    const { removed } = await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
    expect(removed).toEqual([]);
    expect(armed()).toBe(false);

    // A git before 2.45 does not know the first variable. The second alone keeps the program out as well.
    const older = { GIT_ALLOW_PROTOCOL: NO_REMOTE.GIT_ALLOW_PROTOCOL };
    expect(() => gitWith(older, folder, "status")).toThrow();
    expect(() => gitWith(older, folder, "worktree", "add", "-b", "older", join(root, "older"), "HEAD")).toThrow();
    expect(armed()).toBe(false);
    // An allowed protocol that git does not have is a helper of that name, which can be an alias of the repository's.
    git(folder, "config", "remote.origin.url", "none::nowhere");
    git(folder, "config", "alias.remote-none", `!${run}`);
    expect(() => gitWith({ GIT_ALLOW_PROTOCOL: "none" }, folder, "status")).toThrow();
    expect(armed()).toBe(true);
    expect(() => gitWith(older, folder, "status")).toThrow();
    expect(armed()).toBe(false);
    expect(() => git(folder, "config", `alias.remote-${NO_REMOTE.GIT_ALLOW_PROTOCOL}`, `!${run}`)).toThrow("invalid key");
  });

  // The first look of gc is the status. It says "clean" here, and what comes after it misses something.
  for (const [what, loses, looks] of [
    ["the commit of another branch", "elsewhere", ["rev-list", "HEAD", "--not", "--branches"]],
    ["a folder that is not checked out", "HEAD:Docs/deep", ["ls-files", "-v"]],
  ] as const) {
    test(`nor does gc run it where only ${what} is missing`, async () => {
      const { root, env } = setup();
      const folder = repo(join(root, "work", "app"));
      // Its name sorts before the other files: git then lists those as if there were nothing else, and the removal looks again.
      mkdirSync(join(folder, "Docs", "deep"), { recursive: true });
      writeFileSync(join(folder, "Docs", "deep", "file"), "");
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "-m", "second");
      git(folder, "branch", "elsewhere", git(folder, "commit-tree", "-m", "third", "HEAD^{tree}"));
      const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "copy", env });
      git(copy.path, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
      const { armed } = fetchTrap(root, folder);
      lose(folder, loses);
      expect(git(copy.path, "status", "--porcelain", "--untracked-files=all", "--ignored=matching")).toBe("");
      expect(armed()).toBe(false);
      spawnSync("git", looks, { cwd: copy.path });
      expect(armed()).toBe(true);
      const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
      utimesSync(copy.path, old, old);
      await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
      expect(armed()).toBe(false);
    });
  }

  test("gc keeps a copy with work in it, and its branch; a review's worktree goes as before; a chat's folder stays", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    const dirty = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "dirty", env });
    writeFileSync(join(dirty.path, "new.txt"), "untracked work\n");
    const edited = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "edited", env });
    writeFileSync(join(edited.path, "a.txt"), "uncommitted\n");
    const review = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "review", env });
    writeFileSync(join(review.path, "a.txt"), "the review's own\n");
    const chatId = Bun.randomUUIDv7();
    mkdirSync(chatFolder(chatId, env), { recursive: true });
    writeFileSync(join(chatFolder(chatId, env), "notes.md"), "a chat's file\n");
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    for (const dir of [dirty.path, edited.path, review.path, chatFolder(chatId, env)]) {
      utimesSync(dir, old, old);
    }
    const reviewId = path.basename(review.path);
    const { removed } = await gcWorktrees({
      olderThanDays: 1,
      isSessionClosed: () => true,
      isReviewSession: (id) => id === reviewId,
      env,
    });
    expect(removed).toEqual([review.path]);
    expect(existsSync(dirty.path) && existsSync(edited.path)).toBe(true);
    expect(existsSync(join(chatFolder(chatId, env), "notes.md"))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("gc keeps a copy that git cannot look at to its end, and goes on", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "waits", env });
    // A pipe that nobody writes to: git waits for good where it looks for a file.
    rmSync(join(folder, ".git", "info", "exclude"), { force: true });
    execFileSync("mkfifo", [join(folder, ".git", "info", "exclude")]);
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    utimesSync(copy.path, old, old);
    const limit = "MONAD_CHECKOUT_LIMIT_MS";
    process.env[limit] = "300";
    try {
      const { removed } = await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
      expect([removed, existsSync(join(copy.path, "a.txt"))]).toEqual([[], true]);
    } finally {
      delete process.env[limit];
    }
  });

  test("gc keeps a copy whose only work is in files the repository ignores", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    writeFileSync(join(folder, ".gitignore"), "notes.md\n");
    git(folder, "add", ".gitignore");
    git(folder, "commit", "-q", "-m", "ignore notes");
    const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "notes", env });
    writeFileSync(join(copy.path, "notes.md"), "hours of work\n");
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    utimesSync(copy.path, old, old);
    const { removed } = await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
    expect(removed).toEqual([]);
    expect(readFileSync(join(copy.path, "notes.md"), "utf8")).toBe("hours of work\n");
  });

  test("gc keeps a copy whose commits are on no branch, and one with changes that git was told not to see", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    const detached = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "detached", env });
    git(detached.path, "checkout", "-q", "--detach");
    writeFileSync(join(detached.path, "new.txt"), "committed work\n");
    git(detached.path, "add", "new.txt");
    git(detached.path, "commit", "-q", "-m", "on no branch");
    const hidden = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "hidden", env });
    git(hidden.path, "update-index", "--skip-worktree", "a.txt");
    const assumed = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "assumed", env });
    git(assumed.path, "update-index", "--assume-unchanged", "a.txt");
    const clean = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "clean", env });
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    for (const dir of [hidden.path, assumed.path]) {
      writeFileSync(join(dir, "a.txt"), "work that the status does not show\n");
      expect(git(dir, "status", "--porcelain").trim()).toBe("");
    }
    for (const dir of [detached.path, hidden.path, assumed.path, clean.path]) {
      utimesSync(dir, old, old);
    }
    const { removed } = await gcWorktrees({ olderThanDays: 1, isSessionClosed: () => true, env });
    expect(removed).toEqual([clean.path]);
    expect(readFileSync(join(hidden.path, "a.txt"), "utf8")).toBe("work that the status does not show\n");
  });

  test("branch names", () => {
    expect(branchSlug("Fix the login (again)!")).toBe("fix-the-login-again");
    expect(branchSlug("Ça déborde: résumé")).toBe("ca-deborde-resume");
    expect(branchSlug("日本語")).toBe("");
    expect(branchSlug(`${"word ".repeat(30)}`).length).toBeLessThanOrEqual(40);
    expect(copyBranchName("", "01a2828f-ee81-7000-82f0-a9a7b63225da")).toBe("monad/session-3225da");
  });
});
