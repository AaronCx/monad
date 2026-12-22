import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { join } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import {
  branchOf,
  branchSlug,
  chatFolder,
  copyBranchName,
  createOwnCopy,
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
 * filters ever runs.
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

  test("no program that the repository names runs to fetch what it misses: its state, a copy, and gc of one", async () => {
    const { root, env } = setup();
    const folder = repo(join(root, "work", "app"));
    const copy = await createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "before", env });
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    utimesSync(copy.path, old, old);
    // An unpacked archive can bring this: a clone made with --filter, a program of its own to fetch with, and
    // the tree of its HEAD not there.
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
    const tree = git(folder, "rev-parse", "HEAD^{tree}");
    rmSync(join(folder, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const armed = () => {
      const ran = existsSync(mark);
      rmSync(mark, { force: true });
      return ran;
    };
    // The trap works: git as a person runs it starts the program.
    expect(() => git(folder, "status")).toThrow();
    expect(armed()).toBe(true);

    expect(await hasChanges(folder)).toBeUndefined();
    await expect(createOwnCopy({ repoRoot: folder, sessionId: Bun.randomUUIDv7(), title: "after", env })).rejects.toThrow("git worktree add");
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
