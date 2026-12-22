import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import type { SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import {
  createClaudeBackend,
  defaultChildEnv,
  vendorMayLoadProjectConfig,
  vendorSessionMeta,
} from "../src/index.ts";

/**
 * What monad tells the vendor when it opens or restores a session (decision
 * record 0009). Every session/new and session/load carries
 * `_meta.claudeCode.options`: Remote Control and auto mode off and
 * bypassPermissions out of the session always, the user settings tier only
 * plus strict MCP config for every session but a plain interactive one that
 * the computer started in the user's own directory, no plugin, and in every
 * mode but review the settings that make the vendor ask before it acts, in a
 * review those that take the user's allow rules away (decision record 0007;
 * vendor-asks.test.ts shows what each is for).
 *
 * The fake agent records each session/new and session/load as one JSON line
 * in <cwd>/fake-agent-mcp.jsonl, `_meta` included.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

const SETTINGS = { remoteControlAtStartup: false, disableAutoMode: "disable" };

/** What an interactive and a fix session get on top: nothing acts before monad was asked. */
const ASKING = {
  permissions: {
    ask: [
      "Bash",
      "PowerShell",
      "Monitor",
      "Write",
      "Edit",
      "NotebookEdit",
      "EnterWorktree",
      "ExitWorktree",
      "Agent",
      "Workflow",
      "CronCreate",
      "CronDelete",
      "SendMessage",
      "ReadMcpResourceTool",
      "ReadMcpResourceDirTool",
      "mcp__*",
      "RemoteTrigger",
      "DesignSync",
      "LSP",
      "Artifact",
      "ClaudeDesign",
      "Projects",
      "SendFeedback",
      "SendUserFile",
      "ShareOnboardingGuide",
    ],
  },
  sandbox: { autoAllowBashIfSandboxed: false },
  disableAllHooks: true,
  env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1", CLAUDE_CODE_PLUGIN_DIRS: "" },
};
/** And, as in a review, no plugin, which could bring a program that nothing asks about. */
const NO_PLUGINS = { managedSettings: { strictKnownMarketplaces: [] } };

/** The options a session that may load its directory's config gets. */
const USER_CONFIG_META = {
  claudeCode: {
    options: {
      settings: { ...SETTINGS, ...ASKING },
      ...NO_PLUGINS,
      allowDangerouslySkipPermissions: false,
    },
  },
};

const USER_TIER = { settingSources: ["user"], strictMcpConfig: true };

/** The options a trusted session gets otherwise: a fix, one with a PR, or one that a phone started. */
const USER_TIER_ONLY_META = {
  claudeCode: {
    options: {
      settings: { ...SETTINGS, ...ASKING },
      ...NO_PLUGINS,
      allowDangerouslySkipPermissions: false,
      ...USER_TIER,
    },
  },
};

/** The options of a trusted review, whose policy refuses whatever asks: none of the user's allow rules counts there. */
const REVIEW_META = {
  claudeCode: {
    options: {
      settings: { ...SETTINGS, env: { CLAUDE_CODE_PLUGIN_DIRS: "" } },
      managedSettings: { strictKnownMarketplaces: [], allowManagedPermissionRulesOnly: true, permissions: {} },
      allowDangerouslySkipPermissions: false,
      ...USER_TIER,
    },
  },
};

/**
 * What an untrusted session gets besides: none of the vendor's own git, which
 * runs with git settings of the vendor's own in place of monad's: not before a
 * turn (vendor-startup-git.test.ts), and not for a worktree of its own
 * (vendor-worktrees.test.ts).
 */
function untrusted(meta: typeof USER_TIER_ONLY_META | typeof REVIEW_META) {
  const { options } = meta.claudeCode;
  return {
    claudeCode: {
      options: {
        ...options,
        settings: { ...options.settings, includeGitInstructions: false },
        disallowedTools: ["Agent", "EnterWorktree", "Workflow"],
      },
    },
  };
}
const UNTRUSTED_META = untrusted(USER_TIER_ONLY_META);
const UNTRUSTED_REVIEW_META = untrusted(REVIEW_META);

interface RecordedOpen {
  method: string;
  _meta: unknown;
}

/** The modeId of every session/set_mode the vendor received, in order. */
function recordedModes(cwd: string): string[] {
  const file = join(cwd, "fake-agent-modes.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; modeId?: string })
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.modeId as string);
}

function recordedOpens(cwd: string): RecordedOpen[] {
  const file = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedOpen);
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Removed once, with no retry: by now every vendor here has been stopped
  // and its exit awaited. One that outlived manager.shutdown() would still
  // run in its directory, and on Windows this then fails.
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The user's home folder of a test, with no settings of the vendor in it unless the test puts them there. */
let home: string;

beforeEach(() => {
  home = tempDir("monad-vendor-options-home-");
});

function managerOver(store: SessionStore, ...flags: string[]): SessionManager {
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({
      command: [process.execPath, FIXTURE, ...flags],
      env: { ...defaultChildEnv({}), HOME: home, USERPROFILE: home },
      startedByPhone: (id) => store.writing.startedByPhone(id),
    }),
  });
  cleanups.push(() => manager.shutdown());
  return manager;
}

function memoryStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  return store;
}

/** Restarts the backend through the restore path: a fresh manager, one prompt. */
async function restore(store: SessionStore, id: string, ...flags: string[]): Promise<void> {
  const manager = managerOver(store, ...flags);
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "after restart" }] });
}

describe("vendorMayLoadProjectConfig (decision record 0009)", () => {
  // Every combination, spelled out rather than recomputed, so the table is
  // the rule. Only the first row may load the directory's own config, and not
  // when a phone started the session.
  const table: Array<[SessionMode, TrustLevel, SessionPr | undefined, boolean]> = [
    ["interactive", "trusted", undefined, true],
    ["interactive", "trusted", PR, false],
    ["interactive", "untrusted", undefined, false],
    ["interactive", "untrusted", PR, false],
    ["review", "trusted", undefined, false],
    ["review", "trusted", PR, false],
    ["review", "untrusted", undefined, false],
    ["review", "untrusted", PR, false],
    ["fix", "trusted", undefined, false],
    ["fix", "trusted", PR, false],
    ["fix", "untrusted", undefined, false],
    ["fix", "untrusted", PR, false],
  ];
  for (const [mode, trust, pr, expected] of table) {
    for (const fromPhone of [false, true]) {
      const may = expected && !fromPhone;
      const what = `${mode}, ${trust}, ${pr ? "with a PR" : "no PR"}, from the ${fromPhone ? "phone" : "computer"}`;
      test(`${what}: ${may ? "may" : "may not"}`, () => {
        const session = { mode, trust, pr, fromPhone };
        const userTier = mode === "review" ? REVIEW_META : USER_TIER_ONLY_META;
        expect(vendorMayLoadProjectConfig(session)).toBe(may);
        expect(vendorSessionMeta(session)).toEqual(
          may ? USER_CONFIG_META : trust === "trusted" ? userTier : untrusted(userTier),
        );
      });
    }
  }
});

describe("session options on create and on restore", () => {
  const cases: Array<{
    label: string;
    mode: SessionMode;
    trust: TrustLevel;
    pr?: SessionPr;
    fromPhone?: boolean;
    meta: unknown;
  }> = [
    { label: "interactive", mode: "interactive", trust: "trusted", meta: USER_CONFIG_META },
    {
      label: "interactive, from a phone",
      mode: "interactive",
      trust: "trusted",
      fromPhone: true,
      meta: USER_TIER_ONLY_META,
    },
    { label: "review, trusted", mode: "review", trust: "trusted", pr: PR, meta: REVIEW_META },
    {
      label: "review, untrusted",
      mode: "review",
      trust: "untrusted",
      pr: PR,
      meta: UNTRUSTED_REVIEW_META,
    },
    { label: "fix", mode: "fix", trust: "untrusted", pr: PR, meta: UNTRUSTED_META },
  ];

  for (const { label, mode, trust, pr, fromPhone, meta } of cases) {
    test(`${label}: session/new and session/load carry the same options`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const first = managerOver(store);
      const record = first.createRecord({ cwd, mode, trust, pr });
      if (fromPhone) {
        store.writing.recordStart({ deviceId: "phone", promptId: "first", bodySha256: "", sessionId: record.id });
      }
      await first.activate(record.id);
      await first.shutdown();
      await restore(store, record.id);

      const opens = recordedOpens(cwd);
      expect(opens.map((open) => open.method)).toEqual(["session/new", "session/load"]);
      expect(opens[0]?._meta).toEqual(meta);
      expect(opens[1]?._meta).toEqual(meta);
    });
  }
});

describe("the user's own rules in a review", () => {
  const settings = (content: string) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), content);
  };
  const open = async (mode: SessionMode) => {
    const cwd = tempDir("monad-vendor-options-");
    await managerOver(memoryStore()).create({ cwd, mode, trust: "trusted" });
    const { claudeCode } = recordedOpens(cwd)[0]?._meta as typeof REVIEW_META;
    return claudeCode.options.managedSettings;
  };

  test("those that deny or ask go with it, and those that allow do not", async () => {
    const deny = ["Bash(rm:*)", "Bash(/usr/bin/env:*)", "Read(~/a)", "Read(//b)", "Read(/c)", "Edit(!/d)", 5];
    settings(`\uFEFF${JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"], deny, ask: ["Bash(git push:*)"] } })}`);
    expect(await open("review")).toEqual({
      strictKnownMarketplaces: [],
      allowManagedPermissionRulesOnly: true,
      permissions: {
        // A path with one slash is meant from the folder of the user's settings.
        deny: ["Bash(rm:*)", "Bash(/usr/bin/env:*)", "Read(~/a)", "Read(//b)", "Read(~/.claude/c)", "Edit(!~/.claude/d)"],
        ask: ["Bash(git push:*)"],
      },
    });
  });

  test("no review starts when they cannot be read, and the reason says nothing of the file but its name", async () => {
    for (const content of ['{ "env": { "KEY": "secret" }, // a note\n }', '{ "permissions": { "deny": "Bash" } }']) {
      settings(content);
      const refused = `monad cannot read the permission rules in ${join(home, ".claude", "settings.json")}, and starts no review without the ones that deny. Fix the file and try again.`;
      await expect(open("review")).rejects.toThrow(refused);
      expect(await open("fix")).toEqual({ strictKnownMarketplaces: [] } as never);
    }
  });
});

describe("a restored session never comes back with the vendor's default sources", () => {
  test("an untrusted review restored through session/load keeps the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id);

    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(UNTRUSTED_REVIEW_META);
  });

  test("the fresh session started when session/load fails carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--fail-load");

    // The failed load is recorded by nothing (the fake throws first); what
    // reaches the vendor afterwards is a second session/new.
    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(UNTRUSTED_REVIEW_META);
  });

  test("the fresh session started when the vendor cannot load carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "fix", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--no-load");

    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(UNTRUSTED_META);
  });

  test("a record written before the trust field is restored with the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const dbPath = join(tempDir("monad-vendor-options-db-"), "monad.db");
    const store = new SessionStore({ dbPath });
    cleanups.push(() => store.close());
    const first = managerOver(store);
    // A plain interactive session, which opened with the user's own config.
    const record = await first.create({ cwd });
    await first.shutdown();
    expect(recordedOpens(cwd)[0]?._meta).toEqual(USER_CONFIG_META);

    // An M2 row: the trust column exists after the migration but is NULL,
    // which reads back as untrusted (decision record 0009, default deny).
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL WHERE id = $id").run({ id: record.id });
    db.close();
    expect(store.get(record.id)?.trust).toBe("untrusted");

    await restore(store, record.id);
    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(UNTRUSTED_META);
  });
});

describe("a session opened inside a review worktree (decision record 0009)", () => {
  /** A manager whose worktrees root is under a scratch MONAD_HOME. */
  function managerWithHome(store: SessionStore): { manager: SessionManager; home: string } {
    const home = tempDir("monad-vendor-options-home-");
    const manager = new SessionManager({
      store,
      createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE] }),
      env: { MONAD_HOME: home },
    });
    cleanups.push(() => manager.shutdown());
    return { manager, home };
  }

  test("in the cwd of a stored PR review, session/new carries the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const { manager } = managerWithHome(memoryStore());
    // The record runReviewPlaybook makes for an untrusted PR, then the call
    // apps/daemon/src/acp-agent.ts session/new makes for any ACP client.
    manager.createRecord({ cwd, mode: "review", trust: "untrusted", pr: PR });
    const run = await manager.create({ cwd });

    expect(run.trust).toBe("untrusted");
    expect(run.pr).toBeUndefined();
    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new"]);
    expect(opens[0]?._meta).toEqual(UNTRUSTED_META);
  });

  test("under the worktrees root, session/new carries the user tier only", async () => {
    const { manager, home } = managerWithHome(memoryStore());
    const worktree = join(home, "worktrees", "0123456789ab", "a-session-id");
    mkdirSync(worktree, { recursive: true });
    const run = await manager.create({ cwd: worktree });

    expect(run.trust).toBe("untrusted");
    expect(recordedOpens(worktree)[0]?._meta).toEqual(UNTRUSTED_META);
  });
});

describe("a mode switch that changes the options reopens the vendor session", () => {
  const reopening: Array<{
    from: SessionMode;
    to: SessionMode;
    /** A pull request that is not trusted, and not the user's own folder. */
    pr?: SessionPr;
    before: unknown;
    after: unknown;
    modes: string[];
  }> = [
    {
      from: "interactive",
      to: "fix",
      before: USER_CONFIG_META,
      after: USER_TIER_ONLY_META,
      modes: ["default", "default"],
    },
    {
      from: "interactive",
      to: "review",
      before: USER_CONFIG_META,
      after: REVIEW_META,
      modes: ["default", "plan"],
    },
    {
      from: "review",
      to: "interactive",
      before: REVIEW_META,
      after: USER_CONFIG_META,
      modes: ["plan", "default"],
    },
    {
      from: "fix",
      to: "interactive",
      before: USER_TIER_ONLY_META,
      after: USER_CONFIG_META,
      modes: ["default", "default"],
    },
    // A review does not ask about what the vendor takes for harmless, a fix does.
    {
      from: "review",
      to: "fix",
      pr: PR,
      before: UNTRUSTED_REVIEW_META,
      after: UNTRUSTED_META,
      modes: ["plan", "default"],
    },
    {
      from: "fix",
      to: "review",
      pr: PR,
      before: UNTRUSTED_META,
      after: UNTRUSTED_REVIEW_META,
      modes: ["default", "plan"],
    },
  ];

  for (const { from, to, pr, before, after, modes } of reopening) {
    const what = pr ? "an untrusted session with a PR" : "a trusted session with no PR";
    test(`${what}, ${from} to ${to}: session/load with the new options`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const manager = managerOver(store);
      const record = await manager.create({ cwd, mode: from, trust: pr ? "untrusted" : "trusted", pr });
      const vendorId = manager.get(record.id)?.agentSessionId;

      await manager.setMode(record.id, to);
      const opens = recordedOpens(cwd);
      expect(opens.map((open) => open.method)).toEqual(["session/new", "session/load"]);
      expect(opens[0]?._meta).toEqual(before);
      expect(opens[1]?._meta).toEqual(after);
      expect(recordedModes(cwd)).toEqual(modes);
      // The same vendor session, reopened, and live for the next prompt.
      expect(manager.get(record.id)?.agentSessionId).toBe(vendorId as string);
      expect(manager.activeBackends()).toHaveLength(1);
      const response = await manager.prompt(record.id, {
        sessionId: record.id,
        prompt: [{ type: "text", text: "after the switch" }],
      });
      expect(response.stopReason).toBe("end_turn");
      expect(recordedOpens(cwd)).toHaveLength(2);
    });
  }

  test("a switch that keeps the options is applied in place", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const manager = managerOver(store);
    const record = await manager.create({ cwd, mode: "fix", trust: "untrusted", pr: PR });
    await manager.setMode(record.id, "interactive");
    expect(recordedOpens(cwd).map((open) => open.method)).toEqual(["session/new"]);
    expect(recordedModes(cwd)).toEqual(["default", "default"]);
  });

  test("a reopening switch is refused while a turn is running", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const manager = managerOver(store);
    const record = await manager.create({ cwd });
    // A client that vanishes when asked, so the policy holds the request and
    // the turn stays open on it.
    const silent: SessionClient = {
      onEvent() {},
      requestPermission: () => Promise.reject(new Error("client gone")),
    };
    manager.attach(record.id, silent);
    const turn = manager.prompt(
      record.id,
      { sessionId: record.id, prompt: [{ type: "text", text: "perm please" }] },
      silent,
    );
    for (let i = 0; i < 200 && manager.get(record.id)?.status !== "waiting_for_permission"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(manager.get(record.id)?.status).toBe("waiting_for_permission");

    await expect(manager.setMode(record.id, "fix")).rejects.toThrow("while a turn is running");
    expect(manager.get(record.id)?.mode).toBe("interactive");
    expect(recordedOpens(cwd)).toHaveLength(1);

    await manager.cancel(record.id);
    expect((await turn).stopReason).toBe("end_turn");
  });
});
