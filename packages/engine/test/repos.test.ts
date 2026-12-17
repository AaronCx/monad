import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPaths, eventPaths, expandHome, lookupPath, RepoResolver, toolCallPaths } from "../src/repos.ts";

/**
 * Repo tagging's path-to-repository resolution on real temp directories and
 * real git metadata (git init and git worktree add), so the linked-worktree
 * fold is tested against what git actually writes, not a hand-made `.git`.
 */

let dirs: string[] = [];

function tempDir(prefix: string): string {
  // realpath: macOS tmpdir() is behind the /var -> /private/var symlink, a
  // Windows runner's has a short name in it, and the resolver returns
  // canonical roots.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
}

function makeRepo(parent: string, name: string): string {
  const root = join(parent, name);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export {};\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

describe("RepoResolver", () => {
  test("a file, a directory, and a not-yet-created file all map to the repo root", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(repo, "src", "a.ts"))).toBe(repo);
    expect(resolver.resolve(join(repo, "src"))).toBe(repo);
    expect(resolver.resolve(join(repo, "src", "new", "deep", "file.ts"))).toBe(repo);
    expect(resolver.resolve(repo)).toBe(repo);
  });

  test("a directory that is not in any repo resolves to nothing", () => {
    const home = tempDir("monad-home-");
    const resolver = new RepoResolver({ home });
    expect(resolver.resolve(home)).toBeUndefined();
    expect(resolver.resolve("~")).toBeUndefined();
    expect(resolver.resolve(join(home, "notes.txt"))).toBeUndefined();
  });

  test("relative paths resolve against the cwd, and need one", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const resolver = new RepoResolver();
    expect(resolver.resolve("src/a.ts", repo)).toBe(repo);
    expect(resolver.resolve("alpha/src", parent)).toBe(repo);
    expect(resolver.resolve("src/a.ts")).toBeUndefined();
  });

  test("~ expands against the configured home", () => {
    const home = tempDir("monad-home-");
    const repo = makeRepo(home, "proj");
    const resolver = new RepoResolver({ home });
    expect(resolver.resolve("~/proj/src/a.ts")).toBe(repo);
    expect(resolver.resolve("src", "~/proj")).toBe(repo);
    expect(expandHome("~/x", "/h", "linux")).toBe("/h/x");
    expect(expandHome("~", "/h", "linux")).toBe("/h");
    expect(expandHome("/abs/~/x", "/h", "linux")).toBe("/abs/~/x");
    expect(expandHome("~\\x", "/h", "linux")).toBe("~\\x");
    expect(expandHome("~\\x", "C:\\h", "win32")).toBe("C:\\h\\x");
  });

  test("a nested repo wins over the repo around it", () => {
    const parent = tempDir("monad-repos-");
    const outer = makeRepo(parent, "outer");
    const inner = makeRepo(outer, "vendor-inner");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(inner, "src", "a.ts"))).toBe(inner);
    expect(resolver.resolve(join(outer, "src", "a.ts"))).toBe(outer);
  });

  test("a linked worktree folds into its main repository", () => {
    const parent = tempDir("monad-repos-");
    const main = makeRepo(parent, "main-repo");
    const worktrees = tempDir("monad-worktrees-");
    const worktree = join(worktrees, "review-1");
    git(main, "worktree", "add", "-q", "--detach", worktree, "HEAD");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(worktree, "src", "a.ts"))).toBe(main);
  });

  test("a worktree whose main repository is gone still folds into the main root git named", () => {
    const parent = tempDir("monad-repos-");
    const main = makeRepo(parent, "purged-clone");
    const worktrees = tempDir("monad-worktrees-");
    const worktree = join(worktrees, "review-2");
    git(main, "worktree", "add", "-q", "--detach", worktree, "HEAD");
    rmSync(main, { recursive: true, force: true });
    expect(new RepoResolver().resolve(join(worktree, "src", "a.ts"))).toBe(main);
  });

  test("a .git file with no commondir (a submodule checkout) keeps its own toplevel", () => {
    const parent = tempDir("monad-repos-");
    const modules = join(parent, "super", ".git", "modules", "sub");
    mkdirSync(modules, { recursive: true });
    const sub = join(parent, "super", "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(sub, "file.c"))).toBe(sub);
  });

  test("answers are cached per directory: no stat walk the second time", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(repo, "src", "a.ts"))).toBe(repo);
    // Hide the .git directory: a resolver that walked again would now answer
    // nothing; the cached answer stands.
    renameSync(join(repo, ".git"), join(repo, "git-hidden"));
    expect(resolver.resolve(join(repo, "src", "a.ts"))).toBe(repo);
    expect(new RepoResolver().resolve(join(repo, "src", "a.ts"))).toBeUndefined();
  });

  test("a directory that becomes a repo after it was first touched resolves to it", () => {
    const parent = tempDir("monad-repos-");
    const proj = join(parent, "proj");
    mkdirSync(join(proj, "src"), { recursive: true });
    const resolver = new RepoResolver();
    // Scaffold first, git init second: the usual order for a new project.
    expect(resolver.resolve(join(proj, "package.json"))).toBeUndefined();
    expect(resolver.resolve(join(proj, "src", "index.ts"))).toBeUndefined();
    git(proj, "init", "-q", "-b", "main");
    expect(resolver.resolve(join(proj, "src", "index.ts"))).toBe(proj);
    expect(resolver.resolve(join(proj, "package.json"))).toBe(proj);
  });

  test("a repo reached through a symlink resolves to its canonical root", () => {
    // Fixtures are realpath'd everywhere else, so this is the one test of
    // the canonicalization: on macOS /tmp and /var are symlinks, and agents
    // spell the same file both ways.
    const real = tempDir("monad-repos-");
    const repo = makeRepo(real, "alpha");
    const links = tempDir("monad-links-");
    const link = join(links, "via-link");
    symlinkSync(real, link, "junction");
    const resolver = new RepoResolver();
    expect(resolver.resolve(join(link, "alpha", "src", "a.ts"))).toBe(repo);
    expect(resolver.resolve(join(link, "alpha"))).toBe(repo);
    // A symlink that IS the repo directory resolves the same way.
    const direct = join(links, "alpha-link");
    symlinkSync(repo, direct, "junction");
    expect(new RepoResolver().resolve(join(direct, "src", "a.ts"))).toBe(repo);
  });

  test("a linked worktree reached through a symlink folds into the canonical main root", () => {
    const real = tempDir("monad-repos-");
    const main = makeRepo(real, "main-repo");
    const worktrees = tempDir("monad-worktrees-");
    const worktree = join(worktrees, "review-3");
    git(main, "worktree", "add", "-q", "--detach", worktree, "HEAD");
    const links = tempDir("monad-links-");
    const link = join(links, "wt");
    symlinkSync(worktrees, link, "junction");
    expect(new RepoResolver().resolve(join(link, "review-3", "src", "a.ts"))).toBe(main);
  });

  test("a worktree whose main repository is gone folds also when git wrote the path with backslashes", () => {
    const parent = tempDir("monad-repos-");
    const checkout = join(parent, "checkout");
    mkdirSync(checkout);
    const gitdir = join(parent, "gone", ".git", "worktrees", "one");
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitdir}\r\n`);
    expect(new RepoResolver().resolve(join(checkout, "a.ts"))).toBe(join(parent, "gone"));
  });

  test.skipIf(process.platform === "win32")("a pipe named .git or commondir is never opened", () => {
    // Opening one waits for a writer, and the daemon would wait with it.
    const parent = tempDir("monad-repos-");
    const odd = join(parent, "odd");
    mkdirSync(odd);
    execFileSync("mkfifo", [join(odd, ".git")]);
    expect(new RepoResolver().resolve(join(odd, "a.ts"))).toBeUndefined();
    const checkout = join(parent, "checkout");
    const gitdir = join(parent, "meta");
    mkdirSync(checkout);
    mkdirSync(gitdir);
    execFileSync("mkfifo", [join(gitdir, "commondir")]);
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitdir}\n`);
    expect(new RepoResolver().resolve(join(checkout, "a.ts"))).toBe(checkout);
  });

  test("a .git file that is no pointer keeps the toplevel", () => {
    const parent = tempDir("monad-repos-");
    for (const [name, content] of [["huge", `gitdir: /x\n${"y".repeat(20_000)}`], ["empty", ""], ["words", "hello"]] as const) {
      mkdirSync(join(parent, name));
      writeFileSync(join(parent, name, ".git"), content);
      expect(new RepoResolver().resolve(join(parent, name, "a.ts"))).toBe(join(parent, name));
    }
  });

  test.skipIf(process.platform === "linux")("one root however the case is spelled, where the disk ignores it", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "Alpha");
    expect(new RepoResolver().resolve(join(parent, "aLPHA", "SRC", "a.ts"))).toBe(repo);
  });

  test("a .git that is a link to a git directory is one", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const other = join(parent, "other");
    mkdirSync(other);
    symlinkSync(join(repo, ".git"), join(other, ".git"), "junction");
    expect(new RepoResolver().resolve(join(other, "a.ts"))).toBe(other);
  });

  test("a link is judged before it is followed, and a circle of links ends", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    // Where the system would mount something, or ask another machine, at the first look.
    const away = { win32: "\\\\server.invalid\\share", darwin: "/home/nobody", linux: "/net/server.invalid" }[process.platform as "linux"];
    symlinkSync(away, join(repo, "away"), "dir");
    symlinkSync(join(parent, "two"), join(parent, "one"), "junction");
    symlinkSync(join(parent, "one"), join(parent, "two"), "junction");
    const resolver = new RepoResolver();
    const started = performance.now();
    for (let index = 0; index < 100; index += 1) {
      expect(resolver.resolve(join(repo, "away", `f${index}`, "a.ts"))).toBeUndefined();
    }
    expect(performance.now() - started).toBeLessThan(1000);
    expect(resolver.resolve(join(parent, "one", "a.ts"))).toBeUndefined();
    expect(resolver.resolve(join(repo, "src", "a.ts"))).toBe(repo);
  });

  test.skipIf(process.platform === "win32")("nor is one reached in two steps, or through the .git file of a checkout", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const mount = process.platform === "darwin" ? "home" : "net";
    symlinkSync("/", join(repo, "root"));
    symlinkSync(`/${mount}`, join(parent, "away"));
    const checkout = join(parent, "checkout");
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), `gitdir: ${parent}/away/nobody/.git/worktrees/w\n`);
    const resolver = new RepoResolver();
    const started = performance.now();
    for (let index = 0; index < 100; index += 1) {
      expect(resolver.resolve(join(repo, "root", mount, `nobody${index}`, "a.ts"))).toBeUndefined();
      expect(new RepoResolver().resolve(join(checkout, "a.ts"))).toBe(checkout);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a .git file that names another file has that left alone", () => {
    const parent = tempDir("monad-repos-");
    writeFileSync(join(parent, "private.txt"), "/nowhere/.git");
    writeFileSync(join(parent, ".git"), `gitdir: ${join(parent, "private.txt")}\n`);
    expect(new RepoResolver().resolve(join(parent, "a.ts"))).toBe(parent);
  });

  test("a deep folder takes no time worth noticing", () => {
    const parent = tempDir("monad-repos-");
    const deep = join(parent, ..."d".repeat(process.platform === "win32" ? 60 : 200));
    mkdirSync(deep, { recursive: true });
    const started = performance.now();
    for (let index = 0; index < 10; index += 1) {
      expect(new RepoResolver().resolve(join(deep, "a.ts"))).toBeUndefined();
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("the cache is bounded", () => {
    const parent = tempDir("monad-repos-");
    const repo = makeRepo(parent, "alpha");
    const resolver = new RepoResolver({ maxEntries: 2 });
    for (let i = 0; i < 10; i += 1) {
      mkdirSync(join(repo, `d${i}`));
      expect(resolver.resolve(join(repo, `d${i}`))).toBe(repo);
    }
    const cache = (resolver as unknown as { cache: Map<string, unknown> }).cache;
    expect(cache.size).toBeLessThanOrEqual(2);
  });
});

describe("lookupPath: what is looked up on disk, and what never is", () => {
  const win = (path: string, cwd?: string) => lookupPath(path, cwd, "C:\\Users\\me", "win32");
  const unix = (path: string, cwd?: string) => lookupPath(path, cwd, "/home/me", "linux");

  test("Windows: drive paths, home, Git Bash's drives, and relative ones with a cwd", () => {
    expect(win("C:\\repo\\src\\a.ts")).toBe("C:\\repo\\src\\a.ts");
    expect(win("C:/repo/src/../a.ts")).toBe("C:\\repo\\a.ts");
    expect(win("/c/repo/a.ts")).toBe("c:\\repo\\a.ts");
    expect(win("~/repo")).toBe("C:\\Users\\me\\repo");
    expect(win("~\\repo")).toBe("C:\\Users\\me\\repo");
    expect(win("src/a.ts", "D:\\work")).toBe("D:\\work\\src\\a.ts");
    expect(win("..\\other", "/d/work")).toBe("d:\\other");
    expect(win("src/a.ts")).toBeUndefined();
  });

  test("Windows: never another machine or a device, however it is spelled", () => {
    const refused = [
      "\\\\server\\share\\x",
      "//server/share/x",
      "\\/server/share/x",
      "/\\server\\share",
      "\\\\server@SSL\\DavWWWRoot\\x",
      "\\\\?\\UNC\\server\\share\\x",
      "\\\\?\\C:\\repo",
      "\\\\.\\pipe\\x",
      "\\??\\UNC\\server\\share",
      "C:\\repo\\NUL",
      "C:\\repo\\com1.txt",
      "C:\\repo\\a.ts:stream",
    ];
    for (const path of refused) {
      expect([path, win(path)]).toEqual([path, undefined]);
      expect([path, win(path, "C:\\repo")]).toEqual([path, undefined]);
    }
    for (const cwd of ["\\\\server\\share", "//server/share", "\\\\?\\C:\\x"]) {
      expect([cwd, win("a.ts", cwd)]).toEqual([cwd, undefined]);
      expect([cwd, win(".", cwd)]).toEqual([cwd, undefined]);
    }
  });

  test("elsewhere: absolute, home and relative paths, and no backslash, which Bun reads as a separator", () => {
    expect(unix("/repo/src/../a.ts")).toBe("/repo/a.ts");
    expect(unix(" ~/repo ")).toBe("/home/me/repo");
    expect(unix("a.ts", "~/repo")).toBe("/home/me/repo/a.ts");
    expect(unix("/c/repo")).toBe("/c/repo");
    expect(unix("/repo/evil\\x")).toBeUndefined();
    expect(unix("")).toBeUndefined();
    expect(unix("a.ts", "relative")).toBeUndefined();
  });

  test("not where the system mounts whatever is looked up", () => {
    const mac = (path: string) => lookupPath(path, undefined, "/Users/me", "darwin");
    for (const path of ["/home/user/repo", "/home", "/net/server/x", "/Network/Servers/x", "/System/Volumes/Data/home/user"]) {
      expect([path, mac(path)]).toEqual([path, undefined]);
    }
    expect([mac("/homes/x"), mac("/Users/me/home/x")]).toEqual(["/homes/x", "/Users/me/home/x"]);
    expect([unix("/net/server/x"), unix("/home/me/x"), unix("/network/x")]).toEqual([undefined, "/home/me/x", "/network/x"]);
  });

  test("a .git file that points at another machine is not followed", () => {
    const parent = tempDir("monad-repos-");
    writeFileSync(join(parent, ".git"), "gitdir: \\\\server.invalid\\share\\.git\\worktrees\\x\n");
    expect(new RepoResolver().resolve(join(parent, "a.ts"))).toBe(parent);
  });
});

describe("path extraction", () => {
  test("commandPaths: absolute and ~ tokens, cd / pushd / git -C targets, --flag=/path", () => {
    expect(
      commandPaths(
        'cd ~/Developer/github/kestrel && git -C ../monad status; cat "/etc/hosts" | grep x --file=/tmp/f',
        "linux",
      ),
    ).toEqual(["~/Developer/github/kestrel", "../monad", "/etc/hosts", "/tmp/f"]);
    expect(commandPaths("pushd sub && ls -la")).toEqual(["sub"]);
    expect(commandPaths("echo hello world")).toEqual([]);
    expect(commandPaths("cd -")).toEqual([]);
  });

  test("commandPaths on Windows: drives with either slash, Git Bash's drives, and no options of cmd", () => {
    const paths = (command: string) => commandPaths(command, "win32");
    expect(paths('cd /d "C:\\repo" && type src\\a.ts')).toEqual(["C:\\repo"]);
    expect(paths("cd /c/repo && git -C ../other log --format=x --output=D:/out.txt")).toEqual([
      "/c/repo",
      "../other",
      "D:/out.txt",
    ]);
    expect(paths("dir /s /b ~\\notes")).toEqual(["~\\notes"]);
    expect(paths("curl https://example.com/x s3://bucket/y")).toEqual([]);
    expect(paths("type \\\\server\\share\\x //server/share/y")).toEqual([]);
    // Elsewhere these are names, not drives.
    expect(commandPaths("cat C:/x ~\\y", "linux")).toEqual([]);
  });

  test("eventPaths: each path once, and no more than 200 of a call", () => {
    const locations = Array.from({ length: 5000 }, (_, index) => ({ path: `/a/${Math.floor(index / 2)}` }));
    const payload = { update: { sessionUpdate: "tool_call", toolCallId: "c", locations } };
    const event = { seq: 1, sessionId: "s", ts: new Date(0).toISOString(), kind: "update" as const, payload };
    const paths = eventPaths(event, "/cwd");
    expect([paths.length, paths[0], paths[199]]).toEqual([200, "/a/0", "/a/199"]);
    expect(lookupPath(`/${"x/".repeat(3000)}`)).toBeUndefined();
  });

  test("toolCallPaths reads only vendor-set structured fields", () => {
    expect(
      toolCallPaths({
        sessionUpdate: "tool_call",
        title: "/title/is/not/a/path",
        locations: [{ path: "/a/one.ts", line: 3 }, { line: 4 }],
        content: [
          { type: "diff", path: "/a/two.ts", oldText: null, newText: "x" },
          { type: "content", content: { type: "text", text: "/output/is/ignored" } },
        ],
        rawInput: {
          file_path: "/a/three.ts",
          path: "rel/dir",
          notebook_path: "/a/nb.ipynb",
          cwd: "/a",
          paths: ["/b/x", 7],
          command: "cd sub && ls",
        },
      }),
    ).toEqual(["/a/one.ts", "/a/two.ts", "/a/three.ts", "rel/dir", "/a/nb.ipynb", "/a", "/b/x", "sub"]);
  });
});
