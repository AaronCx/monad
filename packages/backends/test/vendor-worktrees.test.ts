import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createWorktree } from "@aaroncx/engine";
import { git, type HostileRepo, makeHostileRepo } from "../../engine/test/fixtures/hostile-repo.ts";
import { CLAUDE_AGENT_ACP_VERSION, vendorGitEnv } from "../src/index.ts";
import {
  type FakeModelApi,
  fakeModelApi,
  runVendor,
  type ToolCall,
  untrustedOptions,
  VENDOR,
  type VendorOptions,
} from "./fixtures/real-vendor.ts";

/**
 * The worktrees the vendor makes by itself (decision record 0009). Claude
 * Code's EnterWorktree tool, an Agent call with `isolation: "worktree"` and a
 * Workflow agent with the same option each run `git worktree add` of their
 * own, with no permission request: from the checkout the session's worktree
 * belongs to, into `<that checkout>/.claude/worktrees/`, on a new branch of
 * the user's repository, with git settings of the vendor's own in place of
 * monad's. In an untrusted session that writes the pull request's tree
 * outside its worktree with no human, so the session is started without
 * those tools. Measured on the vendor of adapter 0.119.2 in the vendor's
 * `default` mode, which a fix session uses.
 */

let repo: HostileRepo;
let api: FakeModelApi | undefined;

beforeEach(() => {
  repo = makeHostileRepo();
  // Hooks resolve to a directory with none: this is about writes.
  git(repo.main, "config", "core.hooksPath", ".git/hooks");
});

afterEach(() => {
  api?.stop();
  repo.dispose();
});

const ENTER_WORKTREE: ToolCall = { name: "EnterWorktree", input: { name: "probe" } };
const ISOLATED_AGENT: ToolCall = {
  name: "Agent",
  input: {
    description: "look around",
    prompt: "Say hi.",
    subagent_type: "general-purpose",
    isolation: "worktree",
    run_in_background: false,
  },
};
const ISOLATED_WORKFLOW: ToolCall = {
  name: "Workflow",
  input: {
    script:
      "export const meta = { name: 'probe', description: 'probe', phases: [] }\nawait agent('Say hi.', { isolation: 'worktree' })\n",
  },
};

/**
 * One turn of the vendor in a worktree of the pull request with `options`,
 * whose model makes `calls`. Returns what the vendor made in the user's
 * checkout: its worktrees directory and its branches.
 */
async function oneTurn(options: VendorOptions, calls: ToolCall[]) {
  const { path: cwd } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "vendor-worktrees",
    trust: "untrusted",
    env: { MONAD_HOME: join(repo.root, "monad-home") },
  });
  const home = join(repo.root, "home");
  mkdirSync(home, { recursive: true });
  const pins = await vendorGitEnv("untrusted", cwd, {
    HOME: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  api = fakeModelApi(calls);
  // The turn itself worked, so the answer is about a real turn.
  expect(await runVendor({ cwd, home, api, options, env: pins })).toEqual({ ok: true, output: "" });
  const made = join(repo.main, ".claude", "worktrees");
  return {
    results: api.results,
    worktrees: existsSync(made) ? readdirSync(made) : [],
    branches: git(repo.main, "branch", "--list", "--format=%(refname:short)", "worktree-*")
      .split("\n")
      .filter(Boolean),
  };
}

test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION}, untrusted, makes no worktree of its own`,
  async () => {
    const options = untrustedOptions();
    const made = await oneTurn(options, [ENTER_WORKTREE, ISOLATED_AGENT, ISOLATED_WORKFLOW]);
    expect(made.results).toHaveLength(3);
    for (const result of made.results) {
      expect(result).toContain("No such tool available");
    }
    expect([made.worktrees, made.branches]).toEqual([[], []]);
  },
  60_000,
);

// What the test above stands on: without the option the vendor does write the
// pull request's tree into the user's checkout, with no permission request.
test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION} makes a worktree in the user's checkout when nothing stops it`,
  async () => {
    const { disallowedTools: _monads, ...vendorDefault } = untrustedOptions();
    const made = await oneTurn(vendorDefault, [ENTER_WORKTREE]);
    expect([made.worktrees, made.branches]).toEqual([["probe"], ["worktree-probe"]]);
    expect(existsSync(join(repo.main, ".claude", "worktrees", "probe", ".husky", "_"))).toBe(true);
  },
  60_000,
);
