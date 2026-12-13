import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type ContainmentHost, isPathInside } from "../src/containment.ts";
import { decideFixPermission } from "../src/policy.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";

/**
 * Verify pass F6: containment refused every path with a "." segment, so a
 * trusted `review.prompt: ./prompts/review.md` that 085e590 honored was
 * silently replaced by monad's own template, and a fix-mode edit of
 * `<worktree>/./src/a.ts` was rejected. A "." segment names the directory it
 * is in, after any link before it is followed, in the kernel and in Win32
 * path normalization alike, so dropping it changes nothing about where a
 * path goes. ".." stays refused: the kernel resolves `link/..` physically,
 * a lexical normalize does not. A session cwd with either segment is still
 * never trusted by default, as at 085e590.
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

function edit(path: string): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "t", name: "Write", kind: "edit", locations: [{ path }] },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  };
}

function fixVerdict(worktree: string, path: string, containment?: ContainmentHost): string {
  return decideFixPermission(edit(path), {
    worktree,
    trust: "trusted",
    execAllowlist: [],
    execAllowlistInputsEdited: false,
    containment,
  }).kind;
}

describe('a "." segment is dropped, a ".." segment is still refused', () => {
  test("reproduction F6: a trusted review.prompt written ./prompts/review.md is inside the worktree", () => {
    // review.ts reads the override only when this answers true. At 953090a
    // it answered false and the override was silently dropped.
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "monad-dot-prompt-")));
    dirs.push(wt);
    mkdirSync(join(wt, "prompts"));
    writeFileSync(join(wt, "prompts", "review.md"), "review {{PR_NUMBER}}");
    for (const prompt of ["./prompts/review.md", "prompts/./review.md", join(wt, ".", "prompts", "review.md")]) {
      expect([prompt, isPathInside(wt, prompt, { base: wt })]).toEqual([prompt, true]);
    }
    for (const prompt of ["prompts/../prompts/review.md", "../review.md", "./../review.md"]) {
      expect([prompt, isPathInside(wt, prompt, { base: wt })]).toEqual([prompt, false]);
    }
  });

  test("both platforms, through a fake filesystem", () => {
    const posix = new FakeFs("posix").dir("/home/u/wt/prompts").link("/home/u/wt/out", "/home/u/elsewhere");
    const posixHost = posix.host();
    expect(isPathInside("/home/u/wt", "./prompts/x.md", { ...posixHost, base: "/home/u/wt" })).toBe(true);
    expect(isPathInside("/home/u/wt/.", "/home/u/wt/prompts/./x.md", posixHost)).toBe(true);
    // A link before the "." is still followed: out/. is elsewhere.
    expect(isPathInside("/home/u/wt", "/home/u/wt/out/./x.md", posixHost)).toBe(false);
    expect(isPathInside("/home/u/wt", "/home/u/wt/prompts/../x.md", posixHost)).toBe(false);
    const win32 = new FakeFs("win32").dir("C:\\Users\\u\\wt\\prompts");
    const winHost = win32.host();
    expect(isPathInside("C:\\Users\\u\\wt", ".\\prompts\\x.md", { ...winHost, base: "C:\\Users\\u\\wt" })).toBe(
      true,
    );
    expect(isPathInside("C:\\Users\\u\\wt", "C:\\Users\\u\\wt\\.\\prompts/./x.md", winHost)).toBe(true);
    expect(isPathInside("C:\\Users\\u\\wt", "C:\\Users\\u\\wt\\prompts\\..\\x.md", winHost)).toBe(false);
  });

  test("the fix policy allows an inside edit with a . segment, as 085e590 did, and still rejects .git", () => {
    const fs = new FakeFs("posix").dir("/home/u/wt/src").file("/home/u/wt/.git");
    const host = fs.host();
    expect(fixVerdict("/home/u/wt", "/home/u/wt/./src/a.ts", host)).toBe("allow");
    // Verify pass V2-1: a relative location goes to a human (was allowed, at
    // 085e590 too): the vendor resolves it against its own cwd.
    expect(fixVerdict("/home/u/wt", "./src/a.ts", host)).toBe("forward");
    for (const path of ["/home/u/wt/./.git", "/home/u/wt/src/../.git", "/home/u/wt/src/./../x"]) {
      expect([path, fixVerdict("/home/u/wt", path, host)]).toEqual([path, "reject"]);
    }
    const winFs = new FakeFs("win32").dir("C:\\wt\\src").file("C:\\wt\\.git");
    expect(fixVerdict("C:\\wt", "C:\\wt\\.\\src\\a.ts", winFs.host())).toBe("allow");
    expect(fixVerdict("C:\\wt", "C:\\wt\\.\\.git", winFs.host())).toBe("reject");
  });

  test("a session cwd with a . segment is still never trusted by default", () => {
    for (const [fs, home, cwds, control] of [
      [
        new FakeFs("posix").dir("/home/u/repo").dir("/home/u/.monad"),
        "/home/u/.monad",
        ["/home/u/./repo", "/home/u/repo/.", "./repo"],
        "/home/u/repo",
      ],
      [
        new FakeFs("win32").dir("C:\\Users\\u\\repo").dir("C:\\Users\\u\\.monad"),
        "C:\\Users\\u\\.monad",
        ["C:\\Users\\u\\.\\repo", "C:/Users/u/./repo", "C:\\Users\\u\\repo\\."],
        "C:\\Users\\u\\repo",
      ],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "monad-dot-trust-"));
      dirs.push(dir);
      const store = new SessionStore({ dbPath: join(dir, "monad.db") });
      stores.push(store);
      const manager = new SessionManager({
        store,
        createBackend: () => {
          throw new Error("no backend in these tests");
        },
        env: { MONAD_HOME: home },
        containment: fs.host(),
      });
      expect(manager.createRecord({ cwd: control }).trust).toBe("trusted");
      for (const cwd of cwds) {
        expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "untrusted"]);
      }
    }
  });
});
