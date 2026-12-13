import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainmentHost } from "../src/containment.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";

/**
 * Verify pass F4: default trust distrusts a cwd inside the directory of any
 * stored session that carries a pull request. At 7953ac2 a stored row whose
 * directory could not be placed on disk (a dangling link on the way, a drive
 * that is gone) counted as holding every cwd, so one such row made every
 * later interactive session untrusted, for good, since rows are kept after
 * they close. Such a row is now compared by its spelling: a directory that
 * does not resolve holds nothing that exists, and a cwd spelled through it
 * cannot be placed either, which is untrusted on its own.
 */

const dirs: string[] = [];
const stores: SessionStore[] = [];
afterAll(() => {
  for (const store of stores) {
    store.close();
  }
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function manager(home: string, containment?: ContainmentHost): SessionManager {
  const dir = mkdtempSync(join(tmpdir(), "monad-trust-rows-"));
  dirs.push(dir);
  const store = new SessionStore({ dbPath: join(dir, "monad.db") });
  stores.push(store);
  return new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no backend in these tests");
    },
    env: { MONAD_HOME: home },
    containment,
  });
}

function storePullRequestRow(sessions: SessionManager, cwd: string): void {
  sessions.createRecord({
    cwd,
    mode: "review",
    trust: "untrusted",
    pr: {
      repo: "example/repo",
      number: 9,
      url: "https://github.com/example/repo/pull/9",
      headSha: "1".repeat(40),
      baseRef: "main",
      baseSha: "2".repeat(40),
      title: "a pull request",
    },
  });
}

function trustOf(sessions: SessionManager, cwd: string): string {
  return sessions.createRecord({ cwd }).trust;
}

describe("a stored pull request row that cannot be placed", () => {
  test("reproduction F4: under a dangling link, it no longer distrusts every directory (fake POSIX)", () => {
    const fs = new FakeFs("posix")
      .dir("/home/u/.monad/worktrees")
      .dir("/home/u/repo")
      .dir("/tmp")
      .link("/home/u/dangling", "/nowhere");
    const sessions = manager("/home/u/.monad", fs.host());
    storePullRequestRow(sessions, "/home/u/dangling/pr");
    // At 7953ac2 all three were untrusted.
    for (const cwd of ["/home/u/repo", "/tmp", "/"]) {
      expect([cwd, trustOf(sessions, cwd)]).toEqual([cwd, "trusted"]);
    }
    for (const cwd of ["/home/u/dangling/pr", "/home/u/dangling/pr/src", "/home/u/.monad/worktrees/x"]) {
      expect([cwd, trustOf(sessions, cwd)]).toEqual([cwd, "untrusted"]);
    }
  });

  test("reproduction F4: on a drive that is gone, it no longer distrusts every directory (fake win32)", () => {
    const fs = new FakeFs("win32").dir("C:\\Users\\u\\.monad\\worktrees").dir("C:\\Users\\u\\repo");
    const sessions = manager("C:\\Users\\u\\.monad", fs.host());
    storePullRequestRow(sessions, "E:\\reviews\\pr-9");
    expect(trustOf(sessions, "C:\\Users\\u\\repo")).toBe("trusted");
    for (const cwd of ["E:\\reviews\\pr-9", "e:\\REVIEWS\\pr-9\\src", "C:\\Users\\u\\.monad\\worktrees\\x"]) {
      expect([cwd, trustOf(sessions, cwd)]).toEqual([cwd, "untrusted"]);
    }
  });

  test("its spelling still holds a cwd spelled inside it, in any case on win32", () => {
    // An unreadable directory on the way: the row cannot be placed, and
    // neither can a cwd below it.
    const fs = new FakeFs("win32")
      .dir("C:\\Users\\u\\.monad\\worktrees")
      .dir("C:\\Users\\u\\repo")
      .unreadable("C:\\reviews");
    const sessions = manager("C:\\Users\\u\\.monad", fs.host());
    storePullRequestRow(sessions, "C:\\reviews\\pr-9");
    expect(trustOf(sessions, "C:\\Users\\u\\repo")).toBe("trusted");
    for (const cwd of ["C:\\reviews\\pr-9", "c:\\Reviews\\PR-9\\src", "C:\\reviews"]) {
      expect([cwd, trustOf(sessions, cwd)]).toEqual([cwd, "untrusted"]);
    }
  });

  test("a row in a form containment never judges still distrusts every directory", () => {
    // A relative or dotted MONAD_HOME stored one before monadStateDir
    // resolved it; there is no directory to compare it by, so the strict
    // answer stays.
    for (const rowCwd of ["rel/pr", "/home/u/link/../pr"]) {
      const fs = new FakeFs("posix").dir("/home/u/.monad/worktrees").dir("/home/u/repo");
      const sessions = manager("/home/u/.monad", fs.host());
      storePullRequestRow(sessions, rowCwd);
      expect([rowCwd, trustOf(sessions, "/home/u/repo")]).toEqual([rowCwd, "untrusted"]);
    }
  });

  test.if(process.platform !== "win32")("reproduction F4 on this machine's filesystem", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "monad-trust-dangling-")));
    dirs.push(root);
    mkdirSync(join(root, "repo"));
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    const sessions = manager(join(root, ".monad"));
    storePullRequestRow(sessions, join(root, "dangling", "pr"));
    expect(trustOf(sessions, join(root, "repo"))).toBe("trusted");
    expect(trustOf(sessions, join(root, "dangling", "pr"))).toBe("untrusted");
  });
});
