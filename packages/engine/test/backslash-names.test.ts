import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import {
  decideFixPermission,
  editedExecAllowlistInputs,
  isExecAllowlistInput,
} from "../src/policy.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * On POSIX a backslash is part of a name: `evil\x` is one entry, and a pull
 * request can commit a symlink called that. Bun's realpath reads it as a
 * separator there too (measured with Bun 1.3.10 on macOS), so it answers for
 * `evil/x` while the kernel follows `evil\x`. Verify pass V3-1: an edit
 * through such a link was auto-allowed and written outside the worktree.
 * containment.ts therefore places no path with a backslash, on every
 * platform but win32. Real links, because the point is where the two
 * resolvers differ; Windows has no such names.
 */

const posixTest = test.if(process.platform !== "win32");

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

let root: string;
let worktree: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-backslash-")));
  worktree = join(root, "wt");
  mkdirSync(worktree);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "e1", name: "Write", kind: "edit", locations: [{ path }] },
    options: OPTIONS,
  };
}

/** The fix policy of a trusted session, the more trusting of the two. */
function verdictOf(path: string): string {
  return decideFixPermission(write(path), {
    worktree,
    trust: "trusted",
    execAllowlist: [],
    execAllowlistInputsEdited: false,
  }).kind;
}

posixTest("an edit through a link with a backslash in its name is not allowed", () => {
  const outside = join(root, "home");
  mkdirSync(outside);
  mkdirSync(join(worktree, "evil", "x"), { recursive: true });
  symlinkSync(outside, join(worktree, "evil\\x"));

  const path = join(worktree, "evil\\x", ".zshenv");
  expect(verdictOf(path)).toBe("reject");
  // What the vendor's Write would have done with it.
  writeFileSync(path, "written through the link\n");
  expect(existsSync(join(outside, ".zshenv"))).toBe(true);
  expect(existsSync(join(worktree, "evil", "x", ".zshenv"))).toBe(false);

  // The control: the directory beside it.
  expect(verdictOf(join(worktree, "evil", "x", ".zshenv"))).toBe("allow");
  // A spelling without one is placed where the kernel goes, whatever the
  // names on the way: out through the link above, or into a directory whose
  // own name has a backslash.
  symlinkSync("evil\\x", join(worktree, "out"));
  expect(verdictOf(join(worktree, "out", ".zshenv"))).toBe("reject");
  mkdirSync(join(worktree, "in\\side"));
  symlinkSync("in\\side", join(worktree, "in"));
  expect(verdictOf(join(worktree, "in", "a.ts"))).toBe("allow");
});

posixTest("a link with a backslash in its name counts as an allowlist input", () => {
  writeFileSync(join(worktree, "package.json"), "{}");
  mkdirSync(join(worktree, "a"));
  writeFileSync(join(worktree, "a", "b"), "");
  symlinkSync("package.json", join(worktree, "a\\b"));

  const path = join(worktree, "a\\b");
  expect(isExecAllowlistInput(path)).toBe(true);
  // A human granted the edit: the frozen allowlist stops applying.
  const granted = [
    { kind: "permission_requested", payload: write(path) },
    {
      kind: "permission_resolved",
      payload: { toolCallId: "e1", outcome: { outcome: "selected", optionId: "allow" } },
    },
  ];
  expect(editedExecAllowlistInputs(granted)).toBe(true);
  writeFileSync(path, '{"scripts":{"test":"./canary.sh"}}');
  expect(readFileSync(join(worktree, "package.json"), "utf8")).toContain("canary.sh");

  expect(isExecAllowlistInput(join(worktree, "a", "b"))).toBe(false);
});

posixTest("a directory reached through such a link is not trusted by default", () => {
  const home = join(root, "monad-home");
  const review = join(home, "worktrees", "repo", "session");
  mkdirSync(review, { recursive: true });
  const projects = join(root, "projects");
  mkdirSync(join(projects, "my", "app"), { recursive: true });
  symlinkSync(review, join(projects, "my\\app"));

  const store = new SessionStore({ dbPath: ":memory:" });
  const manager = new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no backend in this test");
    },
    env: { MONAD_HOME: home },
  });
  expect(manager.createRecord({ cwd: join(projects, "my", "app") }).trust).toBe("trusted");
  expect(manager.createRecord({ cwd: join(projects, "my\\app") }).trust).toBe("untrusted");
  store.close();
});
