import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { monadStateDir } from "../src/paths.ts";
import { decideFixPermission } from "../src/policy.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { createWorktree, removeWorktree, worktreesRoot } from "../src/worktree.ts";
import { type HostileRepo, makeHostileRepo } from "./fixtures/hostile-repo.ts";

/**
 * Verify pass V3-4: a relative MONAD_HOME. Containment places no relative
 * root, so a state directory that stayed relative made every interactive
 * session untrusted, rejected every fix edit in a review worktree, and had
 * git create that worktree below the repository while monad looked for it
 * below its own working directory.
 */

const env = { MONAD_HOME: "state/monad" };
const before = process.cwd();
let cwd: string;
let repo: HostileRepo;

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-relative-home-")));
  repo = makeHostileRepo();
  process.chdir(cwd);
});

afterEach(() => {
  // Windows cannot remove a directory that is somebody's working directory.
  process.chdir(before);
  rmSync(cwd, { recursive: true, force: true });
  repo.dispose();
});

test("a relative MONAD_HOME is resolved against the working directory", () => {
  expect(monadStateDir(env)).toBe(join(cwd, "state", "monad"));
  expect(isAbsolute(worktreesRoot(env))).toBe(true);
});

test("default trust still tells the user's own directory from a review worktree", () => {
  const store = new SessionStore({ dbPath: ":memory:" });
  const manager = new SessionManager({
    store,
    createBackend: () => {
      throw new Error("no backend in this test");
    },
    env,
  });
  const own = join(cwd, "my-repo");
  const review = join(cwd, "state", "monad", "worktrees", "repo", "session");
  mkdirSync(own);
  mkdirSync(review, { recursive: true });
  expect(manager.createRecord({ cwd: own }).trust).toBe("trusted");
  expect(manager.createRecord({ cwd: review }).trust).toBe("untrusted");
  store.close();
});

test("a review worktree is made under it, and a fix edit inside is allowed", async () => {
  const { path } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "relative",
    env,
  });
  expect(path.startsWith(join(cwd, "state", "monad", "worktrees"))).toBe(true);
  const verdict = decideFixPermission(
    {
      sessionId: "s",
      toolCall: {
        toolCallId: "e1",
        name: "Write",
        kind: "edit",
        locations: [{ path: join(path, "package.json") }],
      },
      options: [],
    },
    { worktree: path, trust: "untrusted", execAllowlist: [] },
  );
  expect(verdict).toEqual({ kind: "allow" });
  await removeWorktree({ repoRoot: repo.main, path });
});
