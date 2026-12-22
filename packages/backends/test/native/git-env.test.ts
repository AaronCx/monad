import { afterEach, beforeEach, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { createWorktree, setGitVersion } from "@aaroncx/engine";
import type { TrustLevel } from "@aaroncx/protocol";
import { git, type HostileRepo, makeHostileRepo } from "../../../engine/test/fixtures/hostile-repo.ts";
import { ALLOW, BACKEND, call, cleanUpDaemons, client, daemon, finish, say } from "./scripted.ts";

/**
 * The git a native session's shell runs (decision record 0009). A human approves `git status`, not the hooks
 * and the fsmonitor a pull request brings with it, so an untrusted session's shell gets the settings the
 * vendor gets. The worktree, the canaries and the git are real; only the model is scripted.
 */

let repo: HostileRepo;
beforeEach(() => {
  repo = makeHostileRepo();
});
afterEach(async () => {
  setGitVersion(undefined);
  await cleanUpDaemons();
  repo.dispose();
});

/** A session in a worktree of the pull request whose model runs `git status`, which a human allows. */
async function gitStatus(trust: TrustLevel) {
  git(repo.main, "config", "core.fsmonitor", ".husky/_/post-checkout");
  const { path: cwd } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "native-git",
    env: { MONAD_HOME: join(repo.root, "monad-home") },
  });
  // A stale entry: `git status` then rewrites the index, and that fires post-index-change.
  utimesSync(join(cwd, "package.json"), new Date(), new Date("2001-01-01"));
  expect(repo.ran()).toEqual([]);
  const { manager } = daemon([
    [...call("shell", { command: 'git status --short; echo "no lazy fetch: $GIT_NO_LAZY_FETCH."' }), finish("tool-calls")],
    [...say("done"), finish()],
  ]);
  const human = client(async () => ALLOW);
  const { id } = await manager.create({ cwd, trust, backend: BACKEND });
  manager.attach(id, human);
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }, human);
  return { asked: human.requests.length, log: JSON.stringify(human.events), ran: repo.ran() };
}

test("in an untrusted session, a command a human allowed runs no hook or monitor of the worktree", async () => {
  const { asked, log, ran } = await gitStatus("untrusted");
  expect(asked).toBe(1);
  expect(log).toContain('"status":"completed"');
  expect(log).toContain("no lazy fetch: 1.");
  expect(ran).toEqual([]);
});

test("in a trusted session, git runs what the user set up", async () => {
  const { asked, log, ran } = await gitStatus("trusted");
  expect(asked).toBe(1);
  expect(log).toContain("no lazy fetch: .");
  expect(ran).toContain("post-index-change");
});

test("an untrusted session does not start on a git that ignores the settings; a trusted one does", async () => {
  setGitVersion("2.34.1");
  const { manager } = daemon([]);
  const create = (trust: TrustLevel) => manager.create({ cwd: repo.main, trust, backend: BACKEND });
  await expect(create("untrusted").then(String, String)).resolves.toContain(
    "untrusted code needs git 2.38 or later, and this is git 2.34.1",
  );
  expect((await create("trusted")).trust).toBe("trusted");
});
