import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import {
  type ContainmentHost,
  containmentOf,
  isPathInside,
  resolvePhysicalPath,
} from "../src/containment.ts";
import { decideFixPermission } from "../src/policy.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { temporaryFolders } from "../../backends/test/fixtures/temporary-folders.ts";

const temporary = temporaryFolders();

/**
 * Path containment (containment.ts): every rule for both platforms, through
 * the injected path flavor, platform and a fake filesystem, so each runs on
 * every OS. The same layout is built for each platform; `p` spells a path
 * under the platform's own root.
 */
const PLATFORMS = [
  { name: "posix", root: "/home/u", p: (rest: string) => `/home/u/${rest}` },
  { name: "win32", root: "C:\\Users\\u", p: (rest: string) => `C:\\Users\\u\\${rest.replaceAll("/", "\\")}` },
] as const;

function layout(platform: "posix" | "win32", p: (rest: string) => string): FakeFs {
  return new FakeFs(platform)
    .dir(p("wt/src"))
    .file(p("wt/src/a.ts"))
    .dir(p("wt-other"))
    .dir(p("outside/deep"))
    .file(p("outside/secret.txt"))
    .link(p("wt/out-link"), p("outside"))
    .link(p("wt/in-link"), p("wt/src"))
    .link(p("wt/dangling"), p("outside/nowhere"))
    .link(p("wt/up-link"), p("outside/deep"))
    .link(p("alias-of-wt"), p("wt"))
    .unreadable(p("wt/locked"));
}

const EDIT_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

function editRequest(path: string): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "t", name: "Write", kind: "edit", locations: [{ path }] },
    options: EDIT_OPTIONS,
  };
}

for (const { name, p } of PLATFORMS) {
  describe(`containment on ${name} (fake filesystem)`, () => {
    const fs = layout(name, p);
    const host = fs.host();
    const inside = (path: string) => isPathInside(p("wt"), path, { ...host, base: p("wt") });

    test("the root, an existing file, and a new file in a new directory are inside", () => {
      expect(inside(p("wt"))).toBe(true);
      expect(inside(p("wt/src/a.ts"))).toBe(true);
      expect(inside(p("wt/new-dir/new.ts"))).toBe(true);
    });

    test("a sibling whose name starts with the root's is outside", () => {
      expect(inside(p("wt-other/x.ts"))).toBe(false);
      expect(containmentOf(p("wt"), p("wt-other/x.ts"), host)).toBe("outside");
    });

    test("a .. segment is never judged, even when it would land inside; a . segment is dropped", () => {
      expect(resolvePhysicalPath(p("wt/src/../src/a.ts"), host)).toBeUndefined();
      // Verify pass F6: "." names the directory it is in, so it is dropped.
      expect(resolvePhysicalPath(p("wt/./src/a.ts"), host)).toBe(p("wt/src/a.ts"));
      // A link before it is still followed.
      expect(inside(p("wt/out-link/./secret.txt"))).toBe(false);
      expect(inside(p("wt/src/../a.ts"))).toBe(false);
      // The kernel resolves link/.. physically: up-link points at
      // outside/deep, so up-link/.. is outside, not the worktree.
      expect(inside(p("wt/up-link/../secret.txt"))).toBe(false);
      expect(inside("src/../src/a.ts")).toBe(false);
    });

    test("a plain relative path is resolved against the base; without one it is not judged", () => {
      expect(inside("src/a.ts")).toBe(true);
      expect(inside("src/new.ts")).toBe(true);
      expect(isPathInside(p("wt"), "src/a.ts", host)).toBe(false);
      expect(resolvePhysicalPath("src/a.ts", host)).toBeUndefined();
      // The base must be absolute and judged too.
      expect(resolvePhysicalPath("a.ts", { ...host, base: "wt" })).toBeUndefined();
    });

    test("links are followed: out of the worktree is outside, into it is inside", () => {
      expect(inside(p("wt/out-link/secret.txt"))).toBe(false);
      expect(inside(p("wt/out-link/new.txt"))).toBe(false);
      expect(inside(p("wt/in-link/a.ts"))).toBe(true);
      expect(inside(p("alias-of-wt/src/a.ts"))).toBe(true);
      expect(isPathInside(p("alias-of-wt"), p("wt/src/a.ts"), host)).toBe(true);
    });

    test("something realpath cannot resolve but lstat finds is never appended as written", () => {
      // A dangling link, with or without a missing leaf below it.
      expect(resolvePhysicalPath(p("wt/dangling"), host)).toBeUndefined();
      expect(inside(p("wt/dangling/new.txt"))).toBe(false);
      // An unreadable directory: whether the leaf exists is unknown.
      expect(inside(p("wt/locked/new.txt"))).toBe(false);
      // A file used as a directory.
      expect(inside(p("wt/src/a.ts/x"))).toBe(false);
    });

    test("only components that truly do not exist are appended", () => {
      expect(resolvePhysicalPath(p("wt/one/two/three.ts"), host)).toBe(p("wt/one/two/three.ts"));
    });

    test("a root that cannot be resolved contains nothing", () => {
      expect(isPathInside(p("wt/dangling"), p("wt/dangling/x"), host)).toBe(false);
      expect(isPathInside("wt", "wt/x", { ...host, base: p("") })).toBe(false);
    });
  });
}

describe("containment on win32: forms Windows resolves somewhere else are never judged", () => {
  const fs = layout("win32", PLATFORMS[1].p).dir("D:\\elsewhere");
  const host = fs.host();
  const wt = "C:\\Users\\u\\wt";
  const inside = (path: string) => isPathInside(wt, path, { ...host, base: wt });

  test("drive-relative paths name the current directory of a drive (scout F6)", () => {
    for (const path of ["D:foo", "C:foo", "c:src\\a.ts", "C:", "D:"]) {
      expect([path, resolvePhysicalPath(path, { ...host, base: wt })]).toEqual([path, undefined]);
      expect([path, inside(path)]).toEqual([path, false]);
    }
  });

  test("root-relative, UNC, device and long-path forms", () => {
    for (const path of [
      "\\Users\\u\\wt\\src\\a.ts",
      "/Users/u/wt/src/a.ts",
      "\\\\server\\share\\wt\\a.ts",
      "\\\\localhost\\C$\\Users\\u\\wt\\src\\a.ts",
      "\\\\?\\C:\\Users\\u\\wt\\src\\a.ts",
      "\\\\.\\C:\\Users\\u\\wt\\src\\a.ts",
      "//?/C:/Users/u/wt/src/a.ts",
    ]) {
      expect([path, inside(path)]).toEqual([path, false]);
    }
  });

  test("a component Windows would not take as written", () => {
    for (const component of [
      "a.ts:evil",
      "package.json::$DATA",
      "a*.ts",
      "a?.ts",
      'a".ts',
      "a<b",
      "a>b",
      "a|b",
      "a\u0001b",
      "a.ts.",
      "a.ts ",
      "src.",
      "NUL",
      "nul.txt",
      "NUL .txt",
      "Con",
      "PRN",
      "AUX.log",
      "COM0",
      "COM1",
      "com9.json",
      "LPT0",
      "LPT9",
      "COM\u00b9",
      "LPT\u00b3.x",
      "CONIN$",
      "conout$.txt",
    ]) {
      const path = `${wt}\\src\\${component}`;
      expect([component, inside(path)]).toEqual([component, false]);
      expect([component, inside(`${wt}\\${component}\\x.ts`)]).toEqual([component, false]);
    }
  });

  test("names that only look like devices are files", () => {
    for (const component of ["CONSOLE", "NULL.ts", "COM10", "LPTX", "xNUL", "aux_file.ts"]) {
      expect([component, inside(`${wt}\\src\\${component}`)]).toEqual([component, true]);
    }
  });
});

describe("containment on win32: comparing", () => {
  const fs = new FakeFs("win32")
    .dir("C:\\Users\\Sample Account\\.monad\\worktrees\\repo\\sess", {})
    .dir("C:\\Users\\Sample Account", { short: "SAMPLE~1" })
    .dir("C:\\Program Files", { short: "PROGRA~1" })
    .dir("C:\\Program Files (x86)", { short: "PROGRA~2" })
    .file("C:\\Users\\Sample Account\\.monad\\worktrees\\repo\\sess\\a.ts")
    .dir("C:\\proj", { caseSensitive: true })
    .dir("C:\\proj\\wt")
    .dir("C:\\proj\\WT")
    .dir("C:\\k")
    .dir("D:\\");
  const host = fs.host();
  const wt = "C:\\Users\\Sample Account\\.monad\\worktrees\\repo\\sess";

  test("a location spelled with another drive letter case is inside, and so is the root spelled so", () => {
    expect(isPathInside(wt, `c${wt.slice(1)}\\a.ts`, host)).toBe(true);
    expect(isPathInside(`c${wt.slice(1)}`, `${wt}\\a.ts`, host)).toBe(true);
    expect(isPathInside(wt, "c:\\users\\SAMPLE ACCOUNT\\.MONAD\\worktrees\\repo\\SESS\\new.ts", host)).toBe(
      true,
    );
  });

  test("mixed separators are one path; mixed separators with .. are not judged", () => {
    expect(isPathInside(wt, "C:/Users/Sample Account/.monad/worktrees/repo/sess/a.ts", host)).toBe(true);
    expect(isPathInside(wt, "C:\\Users/Sample Account\\.monad/worktrees\\repo/sess/new.ts", host)).toBe(true);
    expect(isPathInside(wt, "C:/Users/Sample Account/.monad/worktrees/repo/sess/../../evil", host)).toBe(false);
    expect(isPathInside(wt, "C:\\Users\\Sample Account\\.monad\\worktrees\\repo\\sess/..\\x", host)).toBe(false);
  });

  test("an 8.3 short name resolves to the long name, both ways round", () => {
    const short = "C:\\Users\\SAMPLE~1\\.monad\\worktrees\\repo\\sess";
    expect(resolvePhysicalPath(`${short}\\new.ts`, host)).toBe(`${wt}\\new.ts`);
    expect(isPathInside(wt, `${short}\\a.ts`, host)).toBe(true);
    expect(isPathInside(short, `${wt}\\a.ts`, host)).toBe(true);
    // A short name only ever names an entry in its own directory, so the
    // short name of a sibling is the sibling.
    expect(isPathInside("C:\\Program Files", "C:\\PROGRA~1\\x.txt", host)).toBe(true);
    expect(isPathInside("C:\\Program Files", "C:\\PROGRA~2\\x.txt", host)).toBe(false);
  });

  test("a worktree that is a drive root contains its drive and nothing else", () => {
    expect(isPathInside("C:\\", "C:\\proj\\x.txt", host)).toBe(true);
    expect(isPathInside("c:\\", "C:\\proj\\x.txt", host)).toBe(true);
    expect(isPathInside("C:\\", "C:\\", host)).toBe(true);
    expect(isPathInside("C:\\", "D:\\x.txt", host)).toBe(false);
    expect(isPathInside("D:\\", "D:\\x.txt", host)).toBe(true);
  });

  test("a case-only difference is never inside: a case-sensitive directory holds two", () => {
    // C:\proj has per-directory case sensitivity, so C:\proj\WT is a
    // sibling of C:\proj\wt, not the same directory.
    expect(resolvePhysicalPath("C:\\proj\\WT\\x", host)).toBe("C:\\proj\\WT\\x");
    expect(isPathInside("C:\\proj\\wt", "C:\\proj\\WT\\x", host)).toBe(false);
    expect(containmentOf("C:\\proj\\wt", "C:\\proj\\WT\\x", host)).toBe("unsure");
    expect(containmentOf("C:\\proj\\wt", "C:\\proj\\wt\\x", host)).toBe("inside");
    expect(containmentOf("C:\\proj\\wt", "C:\\proj\\other", host)).toBe("outside");
  });

  test("folding never makes a path inside: the Kelvin sign is not k", () => {
    // NTFS keeps U+212A and k apart, while toLowerCase folds one to the other.
    // Verify pass V2-4: the unsure band folds loosely, so this is unsure (was
    // outside), which default trust treats as inside; it is never inside.
    expect(containmentOf("C:\\k", "C:\\\u212a\\x", host)).toBe("unsure");
    expect(isPathInside("C:\\k", "C:\\\u212a\\x", host)).toBe(false);
  });

  test("a reparse point realpath cannot follow is never appended as written", () => {
    const withMount = new FakeFs("win32").dir(wt).opaque(`${wt}\\mount`);
    expect(isPathInside(wt, `${wt}\\mount\\x.txt`, withMount.host())).toBe(false);
    expect(isPathInside(wt, `${wt}\\mount`, withMount.host())).toBe(false);
  });
});

describe("containmentOf on POSIX: inside is the exact comparison it was", () => {
  const host: ContainmentHost = { platform: "linux" };
  test("exact, on the component boundary, and nothing is below /", () => {
    expect(containmentOf("/a/b", "/a/b", host)).toBe("inside");
    expect(containmentOf("/a/b", "/a/b/c", host)).toBe("inside");
    expect(containmentOf("/a/b", "/a/bc", host)).toBe("outside");
    // Verify pass V2-4: a case-only difference is unsure (was outside), not
    // inside: on APFS and in a Linux casefold directory it may be one.
    expect(containmentOf("/a/b", "/a/B/c", host)).toBe("unsure");
    expect(containmentOf("/", "/x", host)).toBe("outside");
    expect(containmentOf("/", "/", host)).toBe("inside");
  });
});

describe("the fix policy's edit rule uses containment", () => {
  const winFs = layout("win32", PLATFORMS[1].p);
  const winContext = {
    worktree: "C:\\Users\\u\\wt",
    trust: "trusted" as const,
    execAllowlist: [],
    execAllowlistInputsEdited: false,
    containment: winFs.host(),
  };

  test("reproduction 1(a): a drive-relative location is rejected on win32", () => {
    // At 085e590 decideFixPermission joined D:foo to the worktree
    // (C:\Users\u\wt\D:foo) and judged it inside, while Windows writes it on
    // drive D.
    for (const path of ["D:foo", "C:foo", "D:..\\..\\Windows\\x"]) {
      expect([path, decideFixPermission(editRequest(path), winContext).kind]).toEqual([path, "reject"]);
    }
  });

  test("on win32 an inside location spelled with another drive case or mixed separators is allowed, a relative one asks", () => {
    for (const path of ["c:\\Users\\u\\wt\\src\\a.ts", "C:/Users/u/wt/src/a.ts", "C:\\Users/u\\wt/new.ts"]) {
      expect([path, decideFixPermission(editRequest(path), winContext).kind]).toEqual([path, "allow"]);
    }
    // Verify pass V2-1: the vendor resolves a relative file_path against its
    // own cwd, not the worktree, so a human decides (was allowed).
    for (const path of ["src\\a.ts", "src/new.ts"]) {
      expect([path, decideFixPermission(editRequest(path), winContext).kind]).toEqual([path, "forward"]);
    }
  });

  test("on win32 the other refused forms are rejected", () => {
    for (const path of [
      "\\\\?\\C:\\Users\\u\\wt\\src\\a.ts",
      "\\Users\\u\\wt\\src\\a.ts",
      "C:\\Users\\u\\wt\\src\\a.ts:evil",
      "C:\\Users\\u\\wt\\NUL",
      "C:\\Users\\u\\wt\\a.ts.",
    ]) {
      expect([path, decideFixPermission(editRequest(path), winContext).kind]).toEqual([path, "reject"]);
    }
  });

  test("reproduction 1(e), fake POSIX filesystem: <worktree>/link/../x is rejected", () => {
    const posixFs = layout("posix", PLATFORMS[0].p);
    const verdict = decideFixPermission(editRequest("/home/u/wt/up-link/../x"), {
      worktree: "/home/u/wt",
      trust: "trusted",
      execAllowlist: [],
      containment: posixFs.host(),
    });
    expect(verdict.kind).toBe("reject");
  });

  // Needs real POSIX symlinks and the real kernel to show where the write
  // lands; the fake filesystem test above covers the rule on every OS.
  test.if(process.platform !== "win32")(
    "reproduction 1(e), real filesystem: the kernel writes <worktree>/link/../x outside, and the policy rejects it",
    () => {
      const root = realpathSync(temporary("monad-dotdot-"));
      const wt = join(root, "wt");
      const outside = join(root, "elsewhere", "deep");
      mkdirSync(wt, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(wt, "link"));
      const path = `${wt}/link/../x`;
      // At 085e590 this was allowed: realpathDeep normalized it to <wt>/x.
      expect(decideFixPermission(editRequest(path), { worktree: wt, trust: "trusted", execAllowlist: [] }).kind).toBe(
        "reject",
      );
      writeFileSync(path, "written through link/..\n");
      expect(existsSync(join(wt, "x"))).toBe(false);
      expect(existsSync(join(root, "elsewhere", "x"))).toBe(true);
    },
  );
});

describe("default trust compares through containment", () => {
  function managerOn(fs: FakeFs, home: string) {
    const dir = temporary("monad-containment-trust-");
    const store = new SessionStore({ dbPath: join(dir, "monad.db") });
    const manager = new SessionManager({
      store,
      createBackend: () => {
        throw new Error("no backend in these tests");
      },
      env: { MONAD_HOME: home },
      containment: fs.host(),
    });
    return { manager, store };
  }

  test("on win32 a cwd in a form containment refuses is never trusted by default", () => {
    const fs = new FakeFs("win32")
      .dir("C:\\Users\\sample\\.monad\\worktrees\\repo\\sess")
      .dir("C:\\Users\\sample\\repo");
    const { manager, store } = managerOn(fs, "C:\\Users\\sample\\.monad");
    expect(manager.createRecord({ cwd: "C:\\Users\\sample\\repo" }).trust).toBe("trusted");
    for (const cwd of [
      "\\\\?\\C:\\Users\\sample\\.monad\\worktrees\\repo\\sess",
      "\\\\localhost\\C$\\Users\\sample\\.monad\\worktrees\\repo\\sess",
      "\\Users\\sample\\.monad\\worktrees\\repo\\sess",
      "C:Users\\sample\\.monad\\worktrees\\repo\\sess",
      "C:\\Users\\sample\\.monad\\worktrees\\repo\\sess.",
      "C:\\Users\\sample\\.monad\\worktrees\\repo\\sess\\..\\..\\..\\..\\repo",
      "relative\\dir",
    ]) {
      expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "untrusted"]);
    }
    store.close();
  });

  test("a cwd under a dangling link is not trusted by default", () => {
    const fs = new FakeFs("posix")
      .dir("/home/u/.monad/worktrees")
      .dir("/home/u/repo")
      .link("/home/u/repo/later", "/home/u/.monad/worktrees/repo/not-yet");
    const { manager, store } = managerOn(fs, "/home/u/.monad");
    expect(manager.createRecord({ cwd: "/home/u/repo" }).trust).toBe("trusted");
    expect(manager.createRecord({ cwd: "/home/u/repo/later" }).trust).toBe("untrusted");
    expect(manager.createRecord({ cwd: "/home/u/repo/later/sub" }).trust).toBe("untrusted");
    store.close();
  });

  test("a root that cannot be placed may hold the cwd: untrusted", () => {
    const fs = new FakeFs("posix")
      .dir("/home/u/repo")
      .link("/home/u/.monad", "/mnt/gone/monad-state");
    const { manager, store } = managerOn(fs, "/home/u/.monad");
    expect(manager.createRecord({ cwd: "/home/u/repo" }).trust).toBe("untrusted");
    store.close();
  });
});
