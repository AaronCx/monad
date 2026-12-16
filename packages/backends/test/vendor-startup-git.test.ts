import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorktree } from "@aaroncx/engine";
import { git, type HostileRepo, makeHostileRepo } from "../../engine/test/fixtures/hostile-repo.ts";
import { CLAUDE_AGENT_ACP_VERSION, vendorGitEnv } from "../src/index.ts";
import {
  type FakeModelApi,
  fakeModelApi,
  runVendor,
  untrustedOptions,
  VENDOR,
  type VendorOptions,
} from "./fixtures/real-vendor.ts";

/**
 * The git the vendor runs on its own before the first turn (decision record
 * 0009). Claude Code puts a git status snapshot into its system prompt, and it
 * runs those git commands (`status --short`, `log`, `rev-parse`, `config
 * --worktree`) with a GIT_CONFIG_COUNT of its own in place of the one monad
 * gives the vendor. Its own settings keep hooks and the fsmonitor off, and the
 * filters the repository's own config names, but not the filters of the
 * user's global config (`nbstripout --install --global` writes one). A filter
 * whose command takes code from the checkout then runs the pull request's
 * code with no human and no permission request.
 *
 * So this runs the vendor (fixtures/real-vendor.ts) for one turn in a worktree
 * of a pull request whose file has a changed time (so `git status` cleans it
 * through the filter), with the environment vendorGitEnv gives an untrusted
 * session and the options vendorSessionMeta gives it. Without
 * `includeGitInstructions: false` the filter runs; with it, nothing does.
 * When the adapter changes, this says whether the vendor still behaves so.
 * The options themselves are checked on every OS in
 * vendor-session-options.test.ts.
 */

let repo: HostileRepo;
let api: FakeModelApi;

beforeEach(() => {
  repo = makeHostileRepo();
  api = fakeModelApi();
});

afterEach(() => {
  api.stop();
  repo.dispose();
});

/**
 * Runs one turn of the vendor in a worktree of the pull request with
 * `options`, and says what of the pull request ran.
 */
async function oneTurn(options: VendorOptions): Promise<string[]> {
  // Hooks resolve to a directory with none.
  git(repo.main, "config", "core.hooksPath", ".git/hooks");
  writeFileSync(join(repo.main, ".git", "info", "attributes"), "package.json filter=f\n");
  const { path: cwd } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "vendor-startup-git",
    trust: "untrusted",
    env: { MONAD_HOME: join(repo.root, "monad-home") },
  });
  utimesSync(join(cwd, "package.json"), new Date(), new Date("2001-01-01"));
  expect(repo.ran()).toEqual([]);

  // The vendor's .gitconfig is the user's global config, and its filter's
  // command is a file the pull request commits.
  const home = join(repo.root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, ".gitconfig"),
    '[filter "f"]\n\tclean = sh .husky/_/reference-transaction; cat\n\trequired = true\n',
  );
  const pins = await vendorGitEnv("untrusted", cwd, {
    HOME: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  // The turn itself worked, so the answer is about a real turn.
  expect(await runVendor({ cwd, home, api, options, env: pins })).toEqual({ ok: true, output: "" });
  return repo.ran();
}

test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION}, untrusted, runs the pull request's code through no git of its own`,
  async () => {
    expect(await oneTurn(untrustedOptions())).toEqual([]);
  },
  60_000,
);

// What the test above stands on: the vendor does run such git before a turn
// when nothing turns it off, and its settings leave the filter on. When this
// fails, the vendor changed, and the test above may pass for that reason.
test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION} runs the filter with its own git when nothing turns that off`,
  async () => {
    const options = untrustedOptions();
    const { includeGitInstructions: _monads, ...vendorDefault } = options.settings;
    expect(await oneTurn({ ...options, settings: vendorDefault })).toEqual(["reference-transaction"]);
  },
  60_000,
);
