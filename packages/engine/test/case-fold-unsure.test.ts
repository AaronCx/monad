import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainmentHost, containmentOf, isPathInside } from "../src/containment.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";

/**
 * Verify pass V2-4: containmentOf answers "unsure" for two paths that may
 * be one directory on some filesystem, and default trust treats unsure as
 * inside. Until this change the unsure band folded only ASCII letters, and
 * only on win32. So with a worktrees root that does not exist yet, a cwd
 * spelled with another case of a non-ASCII letter (win32), or of any letter
 * (darwin, where APFS folds case and realpath gives the on-disk case only
 * for what exists), was outside, and default trust said trusted. Once the
 * directory exists it is the same one. "inside" is still the exact
 * comparison: folding never makes a path inside.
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

function trustOf(home: string, containment: ContainmentHost, cwd: string): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-case-fold-"));
  dirs.push(dir);
  const store = new SessionStore({ dbPath: join(dir, "monad.db") });
  stores.push(store);
  const sessions = new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no backend in these tests");
    },
    env: { MONAD_HOME: home },
    containment,
  });
  return sessions.createRecord({ cwd }).trust;
}

describe("win32: a non-ASCII case variant of a missing worktrees root", () => {
  // C:\Users\u\Ärger exists, the monad home under it does not yet.
  const fs = new FakeFs("win32").dir("C:\\Users\\u\\Ärger\\repo");
  const host = fs.host();
  const home = "C:\\Users\\u\\Ärger\\Ümonad";

  test("reproduction V2-4: is unsure, so default trust says untrusted", () => {
    for (const cwd of [
      "C:\\Users\\u\\ärger\\ümonad\\worktrees\\r\\s",
      "C:\\Users\\u\\Ärger\\ümonad\\worktrees\\r\\s",
    ]) {
      // At 929b858 both were "outside" and trusted.
      expect([cwd, containmentOf(`${home}\\worktrees`, cwd, host)]).toEqual([cwd, "unsure"]);
      expect([cwd, trustOf(home, host, cwd)]).toEqual([cwd, "untrusted"]);
    }
  });

  test("the controls: the exact spelling is untrusted, a directory beside it trusted", () => {
    expect(trustOf(home, host, `${home}\\worktrees\\r\\s`)).toBe("untrusted");
    expect(trustOf(home, host, "C:\\Users\\u\\Ärger\\repo")).toBe("trusted");
    expect(trustOf(home, host, "C:\\Users\\u\\ärger\\repo")).toBe("trusted");
  });
});

describe("darwin: a case variant of a missing worktrees root", () => {
  // The fake is case sensitive, which is what realpath looks like on APFS
  // for components that do not exist yet: they are appended as written.
  const fs = new FakeFs("posix").dir("/Users/u/repo");
  const host: ContainmentHost = { ...fs.host(), platform: "darwin" };
  const home = "/Users/u/.monad";

  test("is unsure, so default trust says untrusted", () => {
    for (const cwd of ["/Users/u/.MONAD/worktrees/r/s", "/Users/u/.monad/WORKTREES/r/s"]) {
      expect([cwd, containmentOf(`${home}/worktrees`, cwd, host)]).toEqual([cwd, "unsure"]);
      expect([cwd, trustOf(home, host, cwd)]).toEqual([cwd, "untrusted"]);
    }
    expect(trustOf(home, host, "/Users/u/repo")).toBe("trusted");
  });
});

describe("the unsure band folds as loosely as any filesystem might", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    const host: ContainmentHost = { platform };
    const sep = platform === "win32" ? "\\" : "/";
    const p = (rest: string) =>
      platform === "win32" ? `C:\\x\\${rest.replaceAll("/", "\\")}` : `/x/${rest}`;

    test(`${platform}: case, full case mappings, normalization and ignorable code points`, () => {
      for (const [root, path] of [
        ["stra\u00dfe", "STRASSE/a"],
        ["stra\u1e9ee", "strasse/a"],
        ["\u03c3\u03bf\u03c2", "\u03a3\u039f\u03a3/a"],
        ["s\u017f", "SS/a"],
        ["k", "\u212a/a"],
        ["caf\u00e9", "cafe\u0301/a"],
        ["mon\u200cad", "monad/a"],
        ["\ufb01\ufe0fx", "fix/a"],
      ] as const) {
        expect([root, containmentOf(p(root), p(path), host)]).toEqual([root, "unsure"]);
      }
    });

    test(`${platform}: inside is still exact, and folding never reaches a sibling`, () => {
      expect(containmentOf(p("wt"), p("wt/a"), host)).toBe("inside");
      expect(containmentOf(p("wt"), p("WT/a"), host)).toBe("unsure");
      expect(containmentOf(p("wt"), p("WT-other/a"), host)).toBe("outside");
      expect(containmentOf(p("wt"), p("other"), host)).toBe("outside");
      expect(containmentOf(p("wt"), `${p("wt")}x${sep}a`, host)).toBe("outside");
    });
  }

  test("an unsure path is never inside for an edit", () => {
    const fs = new FakeFs("win32").dir("C:\\k").dir("C:\\\u212a");
    expect(isPathInside("C:\\k", "C:\\\u212a\\x", fs.host())).toBe(false);
    const posix = new FakeFs("posix").dir("/a/b").dir("/a/B");
    expect(isPathInside("/a/b", "/a/B/c", { ...posix.host(), platform: "darwin" })).toBe(false);
  });
});
