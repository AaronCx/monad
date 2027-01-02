import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest, ToolKind } from "@agentclientprotocol/sdk";
import { isMonadsOwn, ownCopyOf } from "../src/own-folder.ts";
import { decideFixPermission, decideReviewPermission } from "../src/policy.ts";

/**
 * monad's own folder is no folder of a session's, also where the session's is around it or in it (decision record 0018). What becomes of
 * it in each AI is in packages/backends/test/own-folder.test.ts.
 */

let home: string;
let stateDir: string;
let worktrees: string;
let copy: string;
let other: string;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-own-folder-")));
  stateDir = join(home, ".monad");
  worktrees = join(stateDir, "worktrees");
  [copy, other] = ["session-1", "session-2"].map((name) => join(worktrees, "repo", name)) as [string, string];
  for (const folder of [join(copy, "src"), other, join(worktrees, "chat", "session-1"), join(home, "project")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.txt"), "a");
  }
  writeFileSync(join(stateDir, "token"), "t");
  symlinkSync(stateDir, join(home, "link"), "junction");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("the session's own part is the copy or the folder that its own lies in, and nothing around those", () => {
  const partOf = (cwd: string) => ownCopyOf({ stateDir, cwd });
  expect([copy, join(copy, "src"), join(home, "link", "worktrees", "repo", "session-1")].map(partOf)).toEqual(Array(3).fill(["repo", "session-1"]));
  expect(partOf(join(worktrees, "chat", "session-1"))).toEqual(["chat", "session-1"]);
  expect([home, join(home, "project"), stateDir, worktrees, join(worktrees, "repo"), join(stateDir, "scratch", "a", "b")].map(partOf)).toEqual(Array(6).fill(undefined));
});

test("everything there is monad's own but that part, by whatever name it is called", () => {
  const own = (cwd: string, ...paths: string[]) => paths.map((path) => isMonadsOwn(path, { stateDir, cwd }));
  const token = [join(stateDir, "token"), ".monad/token", join("project", "..", ".monad", "token"), join(home, "link", "token"), join("link", "not-there"), stateDir];
  expect(own(home, ...token)).toEqual(token.map(() => true));
  // Another case is the same file on a Mac, and monad is not sure of a place that is not there.
  if (process.platform === "darwin") {
    expect(own(home, join(home, ".MONAD", "Token"))).toEqual([true]);
  }
  expect(own(home, "project/a.txt", join(home, ".monad-2", "token"), home)).toEqual([false, false, false]);
  expect(own(home, join(copy, "a.txt"))).toEqual([true]);
  expect(own(copy, "a.txt", join(copy, "src", "a.txt"), copy, join(home, "link", "worktrees", "repo", "session-1", "a.txt"))).toEqual([false, false, false, false]);
  expect(own(join(copy, "src"), join(copy, "a.txt"))).toEqual([false]);
  expect(own(copy, join(other, "a.txt"), join("..", "session-2"), join(stateDir, "token"), worktrees, `${copy}-2`)).toEqual([true, true, true, true, true]);
  expect(own(worktrees, join(copy, "a.txt"), "repo")).toEqual([true, true]);
  // Where nobody can say where monad's folder is, everything can be in it.
  expect(isMonadsOwn("a.txt", { stateDir: "a/relative/one", cwd: home })).toBe(true);
});

describe("the policies of a review and of fix mode", () => {
  const verdicts = (worktree: string, kind: ToolKind, more: object, native = false) => {
    const params = { sessionId: "s", toolCall: { toolCallId: "1", kind, ...more }, options: [] } as RequestPermissionRequest;
    const context = { worktree, stateDir, native };
    return [decideReviewPermission(params, context).kind, decideFixPermission(params, { ...context, trust: "trusted", execAllowlist: [] }).kind];
  };
  const reads = (worktree: string, path: string, native?: boolean) => verdicts(worktree, "read", { locations: [{ path }] }, native);

  test("take a read there for one outside the session's folder, which can hold it", () => {
    expect(reads(home, join(home, "project", "a.txt"))).toEqual(["allow", "allow"]);
    for (const path of [join(stateDir, "token"), join(home, "link", "token"), join(other, "a.txt"), stateDir]) {
      expect([path, ...reads(home, path)]).toEqual([path, "reject", "forward"]);
    }
    expect(reads(copy, join(copy, "a.txt"))).toEqual(["allow", "allow"]);
    expect(reads(worktrees, join(copy, "a.txt"))).toEqual(["reject", "forward"]);
    // monad's own loop refuses those by itself, and keeps what a command printed there for the session.
    expect(reads(home, join(stateDir, "scratch", "s", "bg.log"), true)).toEqual(["allow", "allow"]);
  });

  test("and in fix mode a change there is a question, also of a file that is not there yet", () => {
    for (const kind of ["edit", "delete", "move"] as const) {
      const changes = (worktree: string, ...paths: string[]) => verdicts(worktree, kind, { locations: paths.map((path) => ({ path })) })[1];
      for (const path of [join(stateDir, "token"), join(stateDir, "new.json"), join(home, "link", "new.json"), join(other, "a.txt")]) {
        expect([kind, path, changes(home, path), changes(home, join(home, "project", "a.txt"), path)]).toEqual([kind, path, "forward", "forward"]);
      }
      expect([changes(home, join(home, "project", "a.txt")), changes(copy, join(copy, "src", "new.txt")), changes(worktrees, join(copy, "a.txt"))]).toEqual(["allow", "allow", "forward"]);
    }
  });

  test("so with a search, and in fix mode one that begins above it is a question", () => {
    const searches = (input: object, worktree = home) => verdicts(worktree, "search", { name: "Grep", rawInput: { pattern: "a", ...input } });
    expect([searches({ path: ".monad" }), searches({ path: join(home, "link") })]).toEqual([["reject", "forward"], ["reject", "forward"]]);
    expect([searches({}), searches({ path: home })]).toEqual([["allow", "forward"], ["allow", "forward"]]);
    expect([searches({ path: "project" }), searches({}, copy)]).toEqual([["allow", "allow"], ["allow", "allow"]]);
  });
});
