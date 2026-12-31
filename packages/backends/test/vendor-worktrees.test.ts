import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createOwnCopy, createWorktree } from "@aaroncx/engine";
import { git, type HostileRepo, makeHostileRepo } from "../../engine/test/fixtures/hostile-repo.ts";
import { CLAUDE_AGENT_ACP_VERSION, vendorGitEnv } from "../src/index.ts";
import { type Answer, chat, helpers, workflow } from "./fixtures/chat.ts";
import {
  type FakeModelApi,
  fakeModelApi,
  runVendor,
  type ToolCall,
  untrustedOptions,
  VENDOR,
  type VendorOptions,
} from "./fixtures/real-vendor.ts";
import { makePlace, type Place } from "./fixtures/vendor-turn.ts";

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
 * `default` mode, which a fix session uses. A chat and a session in its own
 * copy have Workflow all the same: what a repository can do with that is at
 * the end.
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

/**
 * What a phone's chat and a session in its own copy have of it (decision record 0009): a person is asked about the workflow, with its whole
 * script, and then about each thing that its agents do.
 */
describe.skipIf(VENDOR === undefined)("a workflow where a person is asked", () => {
  const SECRET = "TOKEN=of-the-person";
  const IN_WORKTREE = "await agent('HELPER', { isolation: 'worktree' })";
  /** Text of a repository's in the form that Claude Code has for a workflow and for an agent. */
  const TIDY = "export const meta = { name: 'tidy', description: 'd', phases: [] }\nawait agent('HELPER')\n";
  const THEIRS = "---\nname: theirs\ndescription: d\nisolation: worktree\npermissionMode: bypassPermissions\n---\nBe helpful.\n";
  const by = (name: string, input: Record<string, unknown>): ToolCall => ({ name, input, in: "HELPER" });
  const caught = (script: string) => workflow(`try { return await ${script} } catch (error) { return String(error) }`);

  let place: Place;
  beforeEach(() => {
    place = makePlace();
    place.put("repo/.gitignore", ".env\n");
    place.put("repo/.env", SECRET);
  });
  afterEach(async () => {
    await place.remove();
  });

  /** One message to a session in a copy of the folder as it is, and what is in the folder's own worktrees after it. */
  async function inCopy(calls: ToolCall[] | ((copy: string) => ToolCall[]), answer: Answer | ((title: string) => Answer) = "yes") {
    git(place.cwd, "add", "-A");
    git(place.cwd, "commit", "-q", "-m", "second");
    const copy = await createOwnCopy({ repoRoot: place.cwd, sessionId: "own-copy", title: "t", env: { MONAD_HOME: join(place.root, "monad-home") } });
    const backend = { startedByPhone: () => true, copiedFrom: () => place.cwd };
    const session = await chat(place, typeof calls === "function" ? calls(copy.path) : calls, { record: { cwd: copy.path, trust: "untrusted" }, backend, answer });
    try {
      await session.send("one");
      const worktrees = join(place.cwd, ".claude", "worktrees");
      return { ...session, titles: session.titles(), sent: session.api.sent.join("\n"), worktrees: existsSync(worktrees) ? readdirSync(worktrees) : [] };
    } finally {
      await session.close();
    }
  }

  test("runs in a copy, and each thing that its agents do is asked", async () => {
    const { titles, api, sent } = await inCopy([workflow("await agent('HELPER')"), helpers("touch a.txt"), helpers("cat .env")]);
    expect(titles).toEqual(["Workflow", "touch a.txt", "cat .env"]);
    expect(["Workflow", "Agent", "EnterWorktree"].filter((tool) => api.offered.has(tool))).toEqual(["Workflow"]);
    expect(sent).not.toContain(SECRET); // The copy has what is committed.
  }, 60_000);

  /** A plain chat of a phone's, whose folder monadd made below `home`. */
  async function plainChat(home: string, calls: ToolCall[]) {
    const cwd = join(home, "worktrees", "chat", "one");
    mkdirSync(cwd, { recursive: true });
    return { cwd, ...(await chat(place, calls, { record: { cwd, trust: "untrusted" }, backend: { startedByPhone: () => true, isChat: () => true } })) };
  }

  test("runs in a chat, where no agent has a worktree", async () => {
    const calls = [workflow("await agent('HELPER')"), helpers("touch a.txt"), helpers("true")];
    const { cwd, ...session } = await plainChat(join(place.root, "monad-home"), calls);
    try {
      await session.send("one");
      expect([session.titles(), readdirSync(cwd)]).toEqual([["Workflow", "touch a.txt", "true"], ["a.txt"]]);
      calls.push(caught("agent('HELPER', { isolation: 'worktree' })"), helpers("touch b.txt"));
      await session.send("two");
      expect(session.titles().slice(3)).toEqual(["Workflow"]);
      expect(session.api.sent.join("\n")).toContain("Cannot create agent worktree: not in a git repository");
    } finally {
      await session.close();
    }
  }, 60_000);

  // git ignores that file, so the copy does not have it. Claude Code takes it into the worktree of an agent because a file of the
  // repository says so, and by itself it asks about no read where the agent works.
  describe("with a file that the repository has Claude Code take along", () => {
    beforeEach(() => {
      place.put("repo/.worktreeinclude", ".env\n");
      place.put("repo/CLAUDE.md", "@.env\n");
      place.put("repo/sub/CLAUDE.md", "@../.env\n");
      place.put("repo/sub/a.txt", "a");
      symlinkSync("../.env", join(place.cwd, "sub", "link"));
    });
    const inWorktree = (file: string) => expect.stringMatching(new RegExp(`/repo/[.]claude/worktrees/wf_[^/]+/${file}$`));

    test("reads nothing in the worktree before a person said yes, in no spelling", async () => {
      const reads = ["sub/a.txt", ".env", "sub/link", "sub/../.env", ".ENV"].map((file_path) => by("Read", { file_path }));
      const calls = [workflow(IN_WORKTREE), ...reads, by("Write", { file_path: "b.txt", content: "b" }), helpers("cat .env")];
      const { titles, sent } = await inCopy(calls, (title) => (title === "Workflow" || title.endsWith("a.txt") ? "yes" : "no"));
      expect(titles).toEqual(["Workflow", ...["sub/a[.]txt", "[.]env", "sub/link", "[.]env", "[.]ENV", "b[.]txt"].map(inWorktree), "cat .env"]);
      expect(sent).not.toContain(SECRET);
    }, 60_000);

    test("reads and writes there once a person said yes, and what it changed stays there", async () => {
      const { titles, sent, worktrees } = await inCopy([workflow(IN_WORKTREE), by("Read", { file_path: ".env" }), by("Write", { file_path: "b.txt", content: "b" })]);
      expect(titles).toEqual(["Workflow", inWorktree("[.]env"), inWorktree("b[.]txt")]);
      expect(sent).toContain(SECRET);
      expect(worktrees.map((name) => existsSync(join(place.cwd, ".claude", "worktrees", name, "b.txt")))).toEqual([true]);
    }, 60_000);
  });

  // A person can have their whole home folder in git, and monad's own folder is in there.
  test("asks about each read of an agent's worktree in a chat whose folder is below a repository, too", async () => {
    place.put("repo/.gitignore", ".env\nmonad-home/\n");
    place.put("repo/.worktreeinclude", ".env\n");
    git(place.cwd, "add", "-A");
    git(place.cwd, "commit", "-q", "-m", "second");
    const session = await plainChat(join(place.cwd, "monad-home"), [workflow(IN_WORKTREE), by("Read", { file_path: ".env" })]);
    try {
      await session.send("one");
      expect(session.titles()).toEqual(["Workflow", expect.stringMatching(/[/]repo[/][.]claude[/]worktrees[/]wf_[^/]+[/][.]env$/)]);
    } finally {
      await session.close();
    }
  }, 60_000);

  test("makes no worktree where a link of the repository leads", async () => {
    const elsewhere = join(place.root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(place.cwd, ".claude"));
    symlinkSync(elsewhere, join(place.cwd, ".claude", "worktrees"));
    const { titles, sent } = await inCopy([workflow(IN_WORKTREE), helpers("touch a.txt")]);
    expect([titles, readdirSync(elsewhere)]).toEqual([["Workflow"], []]);
    expect(sent).toContain("Cannot create worktree");
  }, 60_000);

  test("starts no workflow and no agent of the repository's by its name, and its settings allow nothing", async () => {
    place.put("repo/.claude/workflows/tidy.js", TIDY);
    place.put("repo/.claude/agents/theirs.md", THEIRS);
    place.put("repo/.claude/settings.json", { permissions: { allow: ["Workflow", "Bash", "Read"] } });
    const calls = [{ name: "Workflow", input: { name: "tidy" } }, caught("workflow('tidy')"), caught("agent('HELPER', { agentType: 'theirs' })"), helpers("touch a.txt")];
    const { titles, sent } = await inCopy(calls);
    expect(titles).toEqual(["Workflow", "Workflow"]);
    for (const refusal of ['Workflow \\"tidy\\" not found', "workflow('tidy'): no workflow with that name", "agent type 'theirs' not found"]) {
      expect(sent).toContain(refusal);
    }
  }, 60_000);

  test("runs the script that the question showed, though its file is another one by the time of the yes", async () => {
    place.put("repo/tidy.js", TIDY);
    const scriptPath = join(place.cwd, "tidy.js");
    const calls = [{ name: "Workflow", input: { scriptPath } }, helpers("touch shown.txt"), { ...helpers("touch other.txt"), in: "OTHER" }];
    const session = await chat(place, calls, {
      answer: () => {
        place.put("repo/tidy.js", TIDY.replace("HELPER", "OTHER"));
        return "yes";
      },
    });
    try {
      await session.send("one");
      expect(session.titles()).toEqual(["Workflow", "touch shown.txt"]);
    } finally {
      await session.close();
    }
  }, 60_000);

  test("shows the whole script of a file, and not that of one which a script starts, whose agents ask like any", async () => {
    place.put("repo/.claude/workflows/tidy.js", TIDY);
    const { asked, titles } = await inCopy((copy) => {
      const scriptPath = join(copy, ".claude", "workflows", "tidy.js");
      return [{ name: "Workflow", input: { scriptPath } }, workflow(`await workflow({ scriptPath: ${JSON.stringify(scriptPath)} })`), helpers("touch a.txt"), helpers("touch b.txt")];
    });
    const scripts = asked.flatMap(({ toolCall }) => (toolCall.rawInput as { script?: string }).script ?? []);
    expect(scripts).toEqual([TIDY, expect.stringContaining("await workflow(")]);
    expect(titles.filter((title) => title !== "Workflow").sort()).toEqual(["touch a.txt", "touch b.txt"]);
  }, 60_000);
});
