import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { EventRecord } from "@aaroncx/protocol";
import {
  decideFixPermission,
  editedExecAllowlistInputs,
  isExecAllowlistInput,
} from "../src/policy.ts";
import { type BackendHooks, type SessionBackend, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { nativePath } from "./fixtures/native-path.ts";

/**
 * status.md finding 7: the fix policy and a worktree's `.git` entry. In a
 * `git worktree add` worktree `.git` is a file pointing at the real git
 * directory; in a clone it is the git directory. Writing either decides what
 * the next git command runs, so the fix policy never grants it, and a grant
 * by any other route stops the frozen allowlist like a package.json edit.
 */

let dirs: string[] = [];
let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "monad test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "monad test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

/** A clone with a .git directory (`main`) and a `git worktree add` worktree (`wt`). */
function makeRepoWithWorktree(): { main: string; wt: string; gitDir: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "monad-dotgit-")));
  dirs.push(root);
  const main = join(root, "main");
  mkdirSync(main);
  git(main, ["init", "-q", "-b", "main"]);
  git(main, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const wt = join(root, "wt");
  git(main, ["worktree", "add", "-q", "--detach", wt]);
  return { main, wt, gitDir: git(wt, ["rev-parse", "--absolute-git-dir"]) };
}

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

function request(toolCall: Partial<ToolCallUpdate>): RequestPermissionRequest {
  return { sessionId: "s", toolCall: { toolCallId: "t", ...toolCall }, options: OPTIONS };
}

function edit(path: string, kind: "edit" | "delete" | "move" = "edit"): RequestPermissionRequest {
  return request({ name: kind === "edit" ? "Write" : undefined, kind, locations: [{ path }] });
}

function context(worktree: string) {
  return { worktree, trust: "trusted" as const, execAllowlist: ["git status", "git commit"], execAllowlistInputsEdited: false };
}

describe("the fix policy never grants an edit of a worktree's .git", () => {
  test("reproduction 1(b): in a git worktree, .git is a file, and editing it is rejected", () => {
    const { wt } = makeRepoWithWorktree();
    expect(readFileSync(join(wt, ".git"), "utf8")).toStartWith("gitdir: ");
    // At 085e590 all three were allowed: .git is inside the worktree.
    for (const kind of ["edit", "delete", "move"] as const) {
      const verdict = decideFixPermission(edit(join(wt, ".git"), kind), context(wt));
      expect([kind, verdict.kind]).toEqual([kind, "reject"]);
    }
    const verdict = decideFixPermission(edit(join(wt, ".git")), context(wt));
    if (verdict.kind === "reject") {
      expect(verdict.message).toContain("git metadata");
    }
  });

  test("reproduction 1(b): in a clone, .git/config and .git/hooks are rejected", () => {
    const { main } = makeRepoWithWorktree();
    for (const path of [
      join(main, ".git", "config"),
      join(main, ".git", "hooks", "pre-commit"),
      join(main, ".git"),
      ".git/config",
    ]) {
      expect([path, decideFixPermission(edit(path), context(main)).kind]).toEqual([path, "reject"]);
    }
  });

  test("reproduction 1(b): the real git directory outside the worktree stays rejected", () => {
    const { main, wt, gitDir } = makeRepoWithWorktree();
    for (const path of [join(gitDir, "config"), join(main, ".git", "config"), join(main, ".git")]) {
      expect([path, decideFixPermission(edit(path), context(wt)).kind]).toEqual([path, "reject"]);
    }
  });

  test("any spelling of .git, and a nested .git, are rejected; names that only start with .git are not", () => {
    const { wt } = makeRepoWithWorktree();
    for (const path of [
      join(wt, ".GIT"),
      join(wt, ".Git", "config"),
      join(wt, ".git."),
      join(wt, ".git ", "config"),
      join(wt, "vendor", "lib", ".git"),
      join(wt, "sub", ".git", "config"),
    ]) {
      expect([path, decideFixPermission(edit(path), context(wt)).kind]).toEqual([path, "reject"]);
    }
    for (const path of [
      join(wt, ".gitignore"),
      join(wt, ".github", "workflows", "ci.yml"),
      join(wt, ".gitattributes"),
      join(wt, "src", "git.ts"),
    ]) {
      expect([path, decideFixPermission(edit(path), context(wt)).kind]).toEqual([path, "allow"]);
    }
  });

  test("a link inside the worktree that resolves to .git is .git (fake filesystem, both platforms)", () => {
    const posixFs = new FakeFs("posix")
      .file("/wt/.git")
      .link("/wt/innocent", "/wt/.git")
      .dir("/wt/dotgit-dir/.git/hooks")
      .link("/wt/hooks", "/wt/dotgit-dir/.git/hooks");
    const gitVerdict = (path: string, verdict: ReturnType<typeof decideFixPermission>) => [
      path,
      verdict.kind === "reject" && verdict.message.includes("git metadata"),
    ];
    for (const path of ["/wt/innocent", "/wt/hooks/pre-commit"]) {
      const verdict = decideFixPermission(edit(path), { ...context("/wt"), containment: posixFs.host() });
      expect(gitVerdict(path, verdict)).toEqual([path, true]);
    }
    const winFs = new FakeFs("win32")
      .file("C:\\wt\\.git", { short: "GIT~1" })
      .link("C:\\wt\\innocent", "C:\\wt\\.git");
    for (const path of ["C:\\wt\\innocent", "C:\\wt\\GIT~1", "C:\\wt\\git~1", "c:\\WT\\.GIT"]) {
      const verdict = decideFixPermission(edit(path), { ...context("C:\\wt"), containment: winFs.host() });
      expect(gitVerdict(path, verdict)).toEqual([path, true]);
    }
  });

  // A real symlink committed by a pull request; needs POSIX symlinks.
  test.if(process.platform !== "win32")("a real symlink to .git is rejected", () => {
    const { wt } = makeRepoWithWorktree();
    symlinkSync(".git", join(wt, "innocent"));
    expect(decideFixPermission(edit(join(wt, "innocent")), context(wt)).kind).toBe("reject");
  });
});

describe("a .git edit granted by any route stops the allowlist", () => {
  function granted(path: string, toolCall: Partial<ToolCallUpdate> = {}) {
    return [
      {
        kind: "permission_requested",
        payload: request({ toolCallId: "e1", kind: "edit", locations: [{ path }], ...toolCall }),
      },
      {
        kind: "permission_resolved",
        payload: { outcome: { outcome: "selected", optionId: "allow" }, by: "human", toolCallId: "e1" },
      },
    ];
  }

  test("isExecAllowlistInput counts .git in any spelling, anywhere in the path", () => {
    for (const path of [
      ".git",
      nativePath("/wt/.git"),
      nativePath("/wt/.git/config"),
      "C:\\wt\\.GIT\\hooks\\pre-commit",
      nativePath("/wt/.git./config"),
      nativePath("/wt/.git::$DATA"),
      nativePath("/wt/sub/.git"),
    ]) {
      expect([path, isExecAllowlistInput(path)]).toEqual([path, true]);
      expect([path, editedExecAllowlistInputs(granted(path))]).toEqual([path, true]);
    }
    const others = ["/wt/.gitignore", "/wt/.github/workflows/ci.yml", "/wt/src/git.ts"];
    for (const path of others.map(nativePath)) {
      expect([path, isExecAllowlistInput(path)]).toEqual([path, false]);
    }
  });

  test("an 8.3 alias of .git counts, and so does one that does not resolve", () => {
    const fs = new FakeFs("win32").dir("C:\\wt\\.git", { short: "GIT~1" }).dir("C:\\wt\\Long Name", {
      short: "LONGNA~1",
    });
    const host = fs.host();
    expect(editedExecAllowlistInputs(granted("C:\\wt\\GIT~1\\config"), host)).toBe(true);
    expect(editedExecAllowlistInputs(granted("C:\\wt\\NOPE~1\\config"), host)).toBe(true);
    expect(editedExecAllowlistInputs(granted("C:\\wt\\LONGNA~1\\a.ts"), host)).toBe(false);
  });

  test("a request of unknown kind naming .git counts once granted", () => {
    // A Write labeled read is of unknown kind: forwarded in fix, and counted
    // when its locations include an allowlist input.
    expect(editedExecAllowlistInputs(granted(nativePath("/wt/.git"), { name: "Write", kind: "read" }))).toBe(true);
  });

  test("granted by a human in interactive mode, then fix: allowlisted git commands forward", async () => {
    const { main } = makeRepoWithWorktree();
    const dir = mkdtempSync(join(tmpdir(), "monad-dotgit-db-"));
    dirs.push(dir);
    const store = new SessionStore({ dbPath: join(dir, "monad.db") });
    stores.push(store);
    let hooks: BackendHooks | undefined;
    const backend = (h: BackendHooks): SessionBackend => {
      hooks = h;
      return {
        prompt: (_params: PromptRequest): Promise<PromptResponse> =>
          Promise.resolve({ stopReason: "end_turn" }),
        cancel: async () => {},
        close: async () => {},
        setSessionMode: async () => undefined,
      };
    };
    const manager = new SessionManager({ store, createBackend: (_record, h) => backend(h) });
    const record = manager.createRecord({ cwd: main, mode: "interactive", trust: "trusted" });
    await manager.activate(record.id);
    const asked: RequestPermissionRequest[] = [];
    let answer = "allow";
    manager.attach(record.id, {
      onEvent: (_event: EventRecord) => {},
      requestPermission: (params: RequestPermissionRequest) => {
        asked.push(params);
        return Promise.resolve({ outcome: { outcome: "selected" as const, optionId: answer } });
      },
    });
    const ask = (toolCall: Partial<ToolCallUpdate> & { toolCallId: string }) =>
      (hooks as BackendHooks).requestPermission({ sessionId: record.id, toolCall, options: OPTIONS });

    // The human approves an edit of the clone's git config.
    await ask({ toolCallId: "e1", name: "Write", kind: "edit", locations: [{ path: join(main, ".git", "config") }] });
    expect(asked).toHaveLength(1);

    await manager.setMode(record.id, "fix");
    answer = "reject";
    const status = await ask({
      toolCallId: "x1",
      name: "Bash",
      kind: "execute",
      rawInput: { command: "git status" },
    });
    // At 085e590 git status was allowed by policy:fix without asking.
    expect(asked).toHaveLength(2);
    expect(status.outcome).toEqual({ outcome: "selected", optionId: "reject" });
  });
});
