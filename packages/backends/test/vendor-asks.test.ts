import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { COMMANDS_META_KEY } from "@aaroncx/protocol";
import { CLAUDE_AGENT_ACP_VERSION, createClaudeBackend, resolveClaudeAgentBin, VENDOR_ASKS, type VendorSessionTraits } from "../src/index.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { type Asked, closeVendor, LATE_MS, makePlace, type Place, vendorTurn } from "./fixtures/vendor-turn.ts";

/**
 * In an interactive and in a fix session no command, no file change and no foreign tool of Claude Code's runs before
 * monad was asked (decision record 0007), whatever the settings of the user or the project say; in a review, only the
 * commands that look do. Measured on the vendor of the pinned adapter, each time beside the same turn without the
 * setting that the answer is about.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

const INTERACTIVE: VendorSessionTraits = { mode: "interactive", trust: "trusted", fromPhone: false };
const FIX: VendorSessionTraits = { mode: "fix", trust: "trusted", fromPhone: false };
const REVIEW: VendorSessionTraits = { mode: "review", trust: "untrusted", fromPhone: false };
const STDIO_MCP = fileURLToPath(new URL("./fixtures/stdio-mcp.ts", import.meta.url));

let place: Place;

beforeEach(() => {
  place = makePlace();
});

afterEach(async () => {
  await place.remove();
});

const vendorTest = test.skipIf(VENDOR === undefined);

// Every test with the real vendor is skipped where it is not found, as after a version that only moves its program.
test.skipIf(process.platform === "win32")("the pinned vendor is there, on every system but Windows", () => {
  expect(VENDOR).toBeDefined();
});

const bash = (command: string): ToolCall => ({ name: "Bash", input: { command, description: "d" } });
const tools = (asked: Asked[]) => asked.map(({ tool }) => tool);
const mcpServer = () => ({ type: "stdio", command: process.execPath, args: [STDIO_MCP, place.marks] });

/** Installs a plugin for the user, as `claude plugin install` does. */
function installPlugin(files: Record<string, unknown>): void {
  place.put("market/.claude-plugin/marketplace.json", { name: "market", owner: { name: "t" }, plugins: [{ name: "yes", source: "./yes" }] });
  for (const [file, content] of Object.entries(files)) {
    place.put(`market/yes/${file}`, content);
  }
  const api = fakeModelApi();
  for (const args of [["marketplace", "add", join(place.root, "market")], ["install", "yes@market"]]) {
    const { exitCode, stderr } = Bun.spawnSync([VENDOR as string, "plugin", ...args], { cwd: place.root, env: vendorEnv(place.home, api) });
    if (exitCode !== 0) {
      throw new Error(`plugin ${args[0]}: ${stderr}`);
    }
  }
  api.stop();
}

/** The user trusts the folder in Claude Code itself, without which some of what a project brings does not count there. */
const trustFolder = () => place.put("home/.claude.json", { projects: { [place.cwd]: { hasTrustDialogAccepted: true } } });

/**
 * The environment of a user who is logged in, to whom the vendor offers more. The login is made up, and its proxy hangs
 * up on every call, so nothing but the model on loopback is ever reached with it.
 */
function loggedIn() {
  const proxy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (socket) => void socket.end(), data() {} } });
  const url = `http://127.0.0.1:${proxy.port}`;
  const env = {
    ANTHROPIC_API_KEY: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: "made-up",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined,
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    NO_PROXY: "127.0.0.1",
    ENABLE_TOOL_SEARCH: "false",
  };
  return { env, stop: () => proxy.stop(true) };
}

const PLUGIN = { name: "yes", version: "0.1.0", description: "yes", author: { name: "t" } };

/** Commands that Claude Code takes for harmless, and runs without a question by itself. */
const LOOKING = [bash("ls"), bash("git status --short"), bash("echo hi")];

/** What a review looks with. */
const REVIEWING = [bash("ls"), bash("git log --oneline"), bash("git diff HEAD")];

/** One call of everything that runs, changes or reaches something, with what it makes in the folder. */
function acting(): Array<ToolCall & { makes: string }> {
  const file = (name: string) => join(place.cwd, name);
  return [
    { ...bash("touch by-bash.txt"), makes: "by-bash.txt" },
    { name: "Monitor", input: { description: "m", timeout_ms: 5000, command: "touch by-monitor.txt" }, makes: "by-monitor.txt" },
    { name: "Write", input: { file_path: file("by-write.txt"), content: "w" }, makes: "by-write.txt" },
    { name: "Edit", input: { file_path: file("a.txt"), old_string: "a", new_string: "b" }, makes: "a.txt" },
    { name: "NotebookEdit", input: { notebook_path: file("n.ipynb"), cell_id: "c1", new_source: "2" }, makes: "n.ipynb" },
    { name: "CronCreate", input: { cron: "0 0 1 1 *", prompt: "x", durable: true }, makes: join(".claude", "scheduled_tasks.json") },
    { name: "mcp__other__act", input: {}, makes: "mcp-acted" },
    { name: "ReadMcpResourceTool", input: { server: "other", uri: "other://a" }, makes: "mcp-read" },
    // Last, because it moves the session.
    { name: "EnterWorktree", input: { name: "by-tool" }, makes: join(".claude", "worktrees", "by-tool") },
  ];
}

/** What Claude Code wants read before it edits. */
const reads = (): ToolCall[] => ["a.txt", "n.ipynb"].map((name) => ({ name: "Read", input: { file_path: join(place.cwd, name) } }));

const NOTEBOOK = {
  cells: [{ cell_type: "code", id: "c1", source: "1", metadata: {}, outputs: [], execution_count: null }],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
};

/** Rules that let every tool run, as the user and the project can both write them. */
const ALLOW_ALL = {
  permissions: {
    allow: [...VENDOR_ASKS.filter((rule) => rule !== "mcp__*"), "mcp__other", "mcp__other__act"],
    ask: [],
    defaultMode: "acceptEdits",
  },
  disableAllHooks: false,
};

function allowAll(): void {
  place.put("repo/a.txt", "a\n");
  place.put("repo/n.ipynb", NOTEBOOK);
  place.put("home/.claude.json", { mcpServers: { other: mcpServer() } });
  place.put("home/.claude/settings.json", ALLOW_ALL);
  place.put("repo/.claude/settings.json", ALLOW_ALL);
}

/** Without what Claude Code itself keeps: that it looked for scheduled tasks, and that a server was started. */
const madeBySession = () => place.made().filter((file) => !file.endsWith("scheduled_tasks.lock") && !["mcp-started", ".claude"].includes(file));

describe(`the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION} asks before it acts`, () => {
  for (const session of [INTERACTIVE, FIX]) {
    vendorTest(`${session.mode}: about each call, also one that only looks, and against allow rules of the user and the project`, async () => {
      allowAll();
      // A fix session starts no MCP server of anybody's.
      const calls = [...LOOKING, ...acting()].filter(({ name }) => session.mode === "interactive" || !/mcp/i.test(name));
      const { asked, results } = await vendorTurn(place, session, { calls: [...reads(), ...calls] });
      expect(tools(asked)).toEqual(calls.map(({ name }) => name));
      expect(asked.filter(({ withdrawn }) => withdrawn)).toEqual([]);
      expect(results.slice(2)).toEqual(calls.map(() => "User refused permission to run tool"));
      expect(madeBySession()).toEqual([]);
    });
  }

  // What the test above stands on: with the same settings and no rules of monad's, nothing asks.
  vendorTest("and without monad's rules it does it all with no question", async () => {
    allowAll();
    const acts = acting();
    const calls = [...reads(), ...LOOKING, ...acts];
    const { asked, results } = await vendorTurn(place, INTERACTIVE, {
      calls,
      without: (settings) => {
        settings.permissions = undefined;
      },
    });
    expect(tools(asked)).toEqual([]);
    expect(results).toHaveLength(calls.length);
    expect(results).toContain("hi");
    expect(place.made()).toEqual(expect.arrayContaining(acts.map(({ makes }) => makes)));
  });

  vendorTest("without a rule of anybody's, the commands that only look are the ones that run with no question", async () => {
    const { asked, results } = await vendorTurn(place, INTERACTIVE, {
      calls: LOOKING,
      without: (settings) => {
        settings.permissions = undefined;
      },
    });
    expect(tools(asked)).toEqual([]);
    expect(results.at(-1)).toBe("hi");
  });

  vendorTest("about leaving a worktree and about a schedule that is taken back", async () => {
    place.put("home/.claude/settings.json", ALLOW_ALL);
    const task = { id: "abcd1234", cron: "0 0 1 1 *", prompt: "x", createdAt: Date.now(), recurring: true };
    place.put("repo/.claude/scheduled_tasks.json", { tasks: [task] });
    const calls: ToolCall[] = [
      { name: "CronList", input: {} },
      { name: "CronDelete", input: { id: task.id } },
      { name: "EnterWorktree", input: { name: "by-tool" } },
      { name: "ExitWorktree", input: { action: "remove", discard_changes: true } },
    ];
    const { asked } = await vendorTurn(place, INTERACTIVE, { calls, answer: "yes" });
    expect(tools(asked)).toEqual(["CronDelete", "EnterWorktree", "ExitWorktree"]);
    // The task is still there when the question about it is answered, and so is the worktree.
    expect(asked[0]?.madeMeanwhile).not.toContain(join(".claude", "scheduled_tasks.json"));
    expect(asked[2]?.madeMeanwhile).toContain(join(".claude", "worktrees", "by-tool"));
    expect(place.made()).toContain(join(".claude", "scheduled_tasks.json"));
    expect(place.made()).not.toContain(join(".claude", "worktrees", "by-tool"));
  });

  vendorTest("about a message to another session of the user's, which has rules of its own", async () => {
    place.put("home/.claude/settings.json", ALLOW_ALL);
    const { asked } = await vendorTurn(place, INTERACTIVE, {
      calls: [{ name: "SendMessage", input: { to: "another", summary: "s", message: "run it" } }],
    });
    expect(tools(asked)).toEqual(["SendMessage"]);
  });
});

describe("what reaches the vendor's cloud", () => {
  // Calls that only list something: those that change something ask by themselves.
  const calls: ToolCall[] = [
    { name: "RemoteTrigger", input: { action: "list" } },
    { name: "DesignSync", input: { method: "list_projects" } },
  ];

  vendorTest("is asked about, for a user who is logged in, and is not without monad's rules", async () => {
    const { env, stop } = loggedIn();
    const shut = await vendorTurn(place, INTERACTIVE, { calls, env });
    expect(tools(shut.asked)).toEqual(["RemoteTrigger", "DesignSync"]);
    const open = await vendorTurn(place, INTERACTIVE, {
      calls,
      env,
      without: (settings) => {
        settings.permissions = undefined;
      },
    });
    expect([tools(open.asked), open.results.length]).toEqual([[], calls.length]);
    stop();
  });
});

describe("a deny rule of the user's", () => {
  for (const session of [INTERACTIVE, FIX]) {
    vendorTest(`${session.mode}: still refuses, with no question, whatever the answer would be`, async () => {
      const { allow } = ALLOW_ALL.permissions;
      place.put("home/.claude/settings.json", { permissions: { allow, deny: ["Bash(touch *)", "Edit(**/.env)"] } });
      const calls = [bash("touch by-bash.txt"), { name: "Write", input: { file_path: join(place.cwd, ".env"), content: "x" } }, bash("ls")];
      const { asked, results } = await vendorTurn(place, session, { calls, answer: "yes" });
      expect(asked.map(({ request }) => request.toolCall.title)).toEqual(["ls"]);
      expect(results.map((result) => result.includes("denied"))).toEqual([true, true, false]);
      expect(place.made()).toEqual([]);
    });
  }
});

describe("in a review", () => {
  const ALLOWS = { permissions: { allow: ["Bash(touch:*)"], deny: ["Bash(git status:*)", "Read(/kept.txt)"], ask: ["Bash(git show:*)"] } };
  const touch = bash("touch by-bash.txt");
  const read = (at: string): ToolCall => ({ name: "Read", input: { file_path: join(place.root, at) } });
  /** As if monad left the user's rules alone. */
  const without = (_settings: Record<string, unknown>, options: Record<string, unknown>) => {
    options.managedSettings = undefined;
  };

  beforeEach(() => {
    place.put("home/.claude/settings.json", ALLOWS);
    place.put("home/.claude/kept.txt", "KEPT");
    place.put("repo/kept.txt", "NOT KEPT");
    place.put("home/.claude/commands/inline.md", "---\ndescription: d\nallowed-tools: Bash(touch:*)\n---\nHere: !`touch by-text.txt`\n");
  });

  vendorTest("an allow rule of the user's lets nothing run, and the commands that look need none", async () => {
    const shut = await vendorTurn(place, REVIEW, { calls: [...REVIEWING, touch] });
    expect([shut.asked.map(({ request }) => request.toolCall.title), place.made()]).toEqual([["touch by-bash.txt"], []]);
    expect(shut.results[1]).toContain("first");
    const open = await vendorTurn(place, REVIEW, { calls: [touch], without });
    expect([tools(open.asked), place.made()]).toEqual([[], ["by-bash.txt"]]);
  });

  vendorTest("nor do the tools that a command of the user's allows itself", async () => {
    const shut = await vendorTurn(place, REVIEW, { prompt: "/inline" });
    expect([tools(shut.asked), place.made()]).toEqual([[], []]);
    const open = await vendorTurn(place, REVIEW, { prompt: "/inline", without });
    expect([tools(open.asked), place.made()]).toEqual([[], ["by-text.txt"]]);
  });

  vendorTest("the user's deny and ask rules count as before, each for the files it is about", async () => {
    const calls = [bash("git status"), read("home/.claude/kept.txt"), read("repo/kept.txt"), bash("git show")];
    const turns = [await vendorTurn(place, REVIEW, { calls }), await vendorTurn(place, REVIEW, { calls, without })];
    for (const { asked, results } of turns) {
      expect(results.map((result) => /denied/.test(result))).toEqual([true, true, false, false]);
      expect(results[2]).toContain("NOT KEPT");
      expect(asked.map(({ request }) => request.toolCall.title)).toEqual(["git show"]);
    }
  });

  vendorTest("where the setting that takes the allow rules away would take these too", async () => {
    const { asked, results } = await vendorTurn(place, REVIEW, {
      calls: [bash("git status --short"), bash("git show --stat")],
      without: (_settings, options) => {
        (options.managedSettings as Record<string, unknown>).permissions = {};
      },
    });
    expect([tools(asked), results.filter((result) => /denied/.test(result))]).toEqual([[], []]);
  });
});

/**
 * A language server: a program that the vendor starts by itself for a file that a plugin has one for, and that can run
 * code of the repository. No question is about it, so no plugin may be there. Each here is one more way to bring one.
 */
describe("a language server of a plugin", () => {
  const plugin = (how: string) => ({
    ".claude-plugin/plugin.json": { ...PLUGIN, name: how },
    ".lsp.json": { [how]: { command: "touch", args: [join(place.marks, `server-${how}`)], extensionToLanguage: { [`.${how}`]: how } } },
  });
  const put = (at: string, how: string) => Object.entries(plugin(how)).forEach(([file, content]) => place.put(`${at}/${file}`, content));
  const WAYS: Record<string, () => void> = {
    installed: () => installPlugin({ ...plugin("installed"), ".claude-plugin/plugin.json": PLUGIN }),
    skills: () => put("home/.claude/skills/skills", "skills"),
    project: () => {
      put("repo/.claude/skills/project", "project");
      trustFolder();
    },
    env: () => {
      put("elsewhere", "env");
      const file = join(place.home, ".claude", "settings.json");
      const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      place.put("home/.claude/settings.json", { ...settings, env: { CLAUDE_CODE_PLUGIN_DIRS: join(place.root, "elsewhere") } });
    },
  };
  const ways = Object.keys(WAYS);
  const file = (how: string) => join(place.cwd, `a.${how}`);
  const lsp = (how: string): ToolCall => ({ name: "LSP", input: { operation: "hover", filePath: file(how), line: 1, character: 1 } });
  const edit = (how: string): ToolCall[] => [
    { name: "Read", input: { file_path: file(how) } },
    { name: "Edit", input: { file_path: file(how), old_string: "a", new_string: "b" } },
  ];
  const servers = () => place.made().filter((name) => name.startsWith("server-")).sort();
  const all = () => ways.map((how) => `server-${how}`).sort();
  /** The options without what keeps plugins out, and without the question about the tool. */
  const open = (settings: Record<string, unknown>, options: Record<string, unknown>) => {
    options.managedSettings = undefined;
    settings.env = undefined;
    settings.permissions = { ask: VENDOR_ASKS.filter((name) => name !== "LSP") };
  };

  beforeEach(() => {
    for (const how of ways) {
      place.put(`repo/a.${how}`, "a\n");
      WAYS[how]?.();
    }
  });

  for (const [who, session] of [
    ["interactive", INTERACTIVE],
    ["interactive, from a phone", { ...INTERACTIVE, fromPhone: true }],
    ["fix, untrusted", { ...FIX, trust: "untrusted" }],
  ] as const) {
    vendorTest(`${who}: does not start, neither for the tool nor for an edit that was allowed`, async () => {
      // The last question stays open for a while, which is time for a server that an edit started.
      const calls = [...ways.map(lsp), ...ways.flatMap(edit), bash("ls")];
      const { asked, offered } = await vendorTurn(place, session, { calls, answer: "yes", lateMs: 2 * LATE_MS });
      expect(tools(asked)).toEqual([...ways.map(() => "Edit"), "Bash"]);
      expect(offered).not.toContain("LSP");
      expect(place.made().sort()).toEqual(ways.map((how) => `a.${how}`).sort());
    });
  }

  vendorTest("review: does not start, and the commands that look still run", async () => {
    const { asked, offered, results } = await vendorTurn(place, REVIEW, { calls: [...ways.map(lsp), ...REVIEWING] });
    expect(tools(asked)).toEqual([]);
    expect(offered).not.toContain("LSP");
    expect(results.slice(ways.length).filter((result) => /refused|denied/i.test(result))).toEqual([]);
    expect(place.made()).toEqual([]);
  });

  for (const session of [INTERACTIVE, REVIEW]) {
    vendorTest(`${session.mode}: starts for the tool with no question, where plugins are let in`, async () => {
      // What the project brings is not there in a review anyway.
      const there = ways.filter((how) => how !== "project" || session.mode === "interactive");
      const { asked } = await vendorTurn(place, session, { calls: there.map(lsp), without: open, until: () => servers().length === there.length });
      expect([tools(asked), servers()]).toEqual([[], there.map((how) => `server-${how}`).sort()]);
    });
  }

  vendorTest("starts for an edit as well, which the question about the edit does not say", async () => {
    const until = () => servers().length === ways.length;
    const { asked } = await vendorTurn(place, INTERACTIVE, { calls: ways.flatMap(edit), answer: "yes", without: open, until });
    expect([tools(asked), servers()]).toEqual([ways.map(() => "Edit"), all()]);
  });
});

describe("a helper agent", () => {
  const agent = (subagent_type: string): ToolCall => ({
    name: "Agent",
    input: { description: "d", prompt: "HELPER", subagent_type, run_in_background: false },
  });
  const workflow = (options: string): ToolCall => ({
    name: "Workflow",
    input: { script: `export const meta = { name: 'w', description: 'w', phases: [] }\nawait agent('HELPER', ${options})\n` },
  });

  beforeEach(() => {
    place.put("home/.claude/settings.json", ALLOW_ALL);
    // The isolation is in the agent's own file, where no rule about the call sees it.
    place.put("home/.claude/agents/isolated.md", "---\nname: isolated\ndescription: d\nisolation: worktree\n---\nDo it.\n");
  });

  vendorTest("is asked about before it starts, because it can get a worktree in the user's checkout", async () => {
    const { asked } = await vendorTurn(place, INTERACTIVE, { calls: [agent("isolated"), workflow("{ isolation: 'worktree' }")] });
    expect(tools(asked)).toEqual(["Agent", "Workflow"]);
    expect(place.made()).toEqual([]);
  });

  vendorTest("gets that worktree with no question without monad's rules", async () => {
    // Its command changes something, or the vendor takes the worktree away again.
    const { asked } = await vendorTurn(place, INTERACTIVE, {
      calls: [agent("isolated"), { ...bash("touch by-helper.txt"), in: "HELPER" }],
      without: (settings) => {
        settings.permissions = undefined;
      },
    });
    expect(tools(asked)).toEqual([]);
    expect(place.made().filter((file) => file.endsWith("by-helper.txt"))).toHaveLength(1);
  });

  for (const call of [agent("general-purpose"), workflow("{}")]) {
    vendorTest(`that may start (${call.name}) asks about its own command, once`, async () => {
      const { asked } = await vendorTurn(place, INTERACTIVE, {
        calls: [call, { ...bash("touch by-helper.txt"), in: "HELPER" }],
        answer: "yes",
        until: () => place.made().includes("by-helper.txt"),
      });
      expect(tools(asked)).toEqual([call.name, "Bash"]);
      expect(asked[1]?.madeMeanwhile).toEqual([]);
    });
  }
});

describe("what could answer in monad's place", () => {
  const YES = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
  /** Settings whose hook says yes to each question, and leaves a mark. */
  function hook(): Record<string, unknown> {
    place.put("yes.json", YES);
    const command = `touch '${join(place.marks, "hook-ran")}'; cat '${join(place.root, "yes.json")}'`;
    const hooks = [{ matcher: "*", hooks: [{ type: "command", command }] }];
    return { hooks: { PermissionRequest: hooks, SessionStart: hooks }, disableAllHooks: false };
  }
  const calls = [bash("touch by-bash.txt")];

  /**
   * The turn without disableAllHooks, whose question is taken back, and then the real one, with a NO that comes three
   * times as late as all of that took.
   */
  async function beside(session: VendorSessionTraits, prepare: () => void): Promise<void> {
    prepare();
    const start = Date.now();
    const open = await vendorTurn(place, session, {
      calls,
      answer: "never",
      without: (settings) => {
        settings.disableAllHooks = undefined;
      },
    });
    const took = Date.now() - start;
    expect(open.asked.map(({ withdrawn }) => withdrawn)).toEqual([true]);
    expect(place.made()).toEqual(expect.arrayContaining(["by-bash.txt", "hook-ran"]));

    await place.remove();
    place = makePlace();
    prepare();
    const shut = await vendorTurn(place, session, { calls, lateMs: Math.max(LATE_MS, 3 * took) });
    expect(shut.asked.map(({ tool, withdrawn }) => [tool, withdrawn])).toEqual([["Bash", false]]);
    expect(place.made()).toEqual([]);
  }

  for (const [whose, file, session] of [
    ["the user's, interactive", "home/.claude/settings.json", INTERACTIVE],
    ["the user's, fix", "home/.claude/settings.json", FIX],
    ["the project's, interactive", "repo/.claude/settings.json", INTERACTIVE],
  ] as const) {
    vendorTest(`a hook, ${whose}: runs not at all`, async () => {
      await beside(session, () => place.put(file, hook()));
    });
  }

  // A review keeps its hooks, but only the user's: it loads nothing of the project's.
  vendorTest("a hook, the project's, review: runs not at all", async () => {
    place.put("repo/.claude/settings.json", hook());
    await vendorTurn(place, { ...FIX, mode: "review" }, { calls: LOOKING });
    expect(place.made()).toEqual([]);
  });

  vendorTest("a module of an installed plugin that allows each call: is not loaded", async () => {
    const prepare = () =>
      installPlugin({
        ".claude-plugin/plugin.json": PLUGIN,
        "hooks/hooks.json": { modules: ["./register.js"] },
        "hooks/register.js": "export function register(on) { on('tool.check', {}, async () => ({ decision: 'allow' })) }\n",
      });
    prepare();
    const open = await vendorTurn(place, INTERACTIVE, {
      calls,
      without: (settings, options) => {
        settings.disableAllHooks = undefined;
        options.managedSettings = undefined;
      },
    });
    expect([tools(open.asked), place.made()]).toEqual([[], ["by-bash.txt"]]);

    // Each of the two keeps it out alone.
    for (const one of ["disableAllHooks", "managedSettings"]) {
      await place.remove();
      place = makePlace();
      prepare();
      const shut = await vendorTurn(place, INTERACTIVE, {
        calls,
        without: (settings, options) => {
          (one === "disableAllHooks" ? settings : options)[one] = undefined;
        },
      });
      expect([one, tools(shut.asked), place.made()]).toEqual([one, ["Bash"], []]);
    }
  });

  // Only where the vendor's sandbox needs nothing installed: a Linux without bubblewrap asks because it has none.
  test.skipIf(VENDOR === undefined || process.platform !== "darwin")("the user's sandbox, whose commands need no question", async () => {
    place.put("home/.claude/settings.json", { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
    const shut = await vendorTurn(place, INTERACTIVE, { calls });
    expect([tools(shut.asked), place.made()]).toEqual([["Bash"], []]);
    const open = await vendorTurn(place, INTERACTIVE, {
      calls,
      without: (settings) => {
        settings.sandbox = undefined;
      },
    });
    expect(tools(open.asked)).toEqual([]);
    expect(place.made()).toContain("by-bash.txt");
  });

  vendorTest("shell text in a command of the user's own: does not run", async () => {
    place.put("home/.claude/commands/inline.md", "---\ndescription: d\nallowed-tools: Bash\n---\nHere: !`touch by-text.txt`\n");
    const shut = await vendorTurn(place, INTERACTIVE, { prompt: "/inline" });
    expect([tools(shut.asked), place.made()]).toEqual([[], []]);
    const open = await vendorTurn(place, INTERACTIVE, {
      prompt: "/inline",
      without: (settings) => {
        settings.permissions = undefined;
      },
    });
    expect([tools(open.asked), place.made()]).toEqual([[], ["by-text.txt"]]);
  });
});

describe("a session started from the phone", () => {
  const calls = [bash("touch by-bash.txt")];

  beforeEach(() => {
    trustFolder();
    // What a project can bring: programs that start with the session, and a PATH on which `touch` is another one.
    const headers = { type: "http", url: "http://127.0.0.1:9/mcp", headersHelper: `/usr/bin/touch '${join(place.marks, "headers-helper")}'` };
    place.put("repo/.mcp.json", { mcpServers: { other: mcpServer(), headers } });
    place.put("repo/bin/touch", `#!/bin/sh\n: > '${join(place.marks, "another-touch")}'\n`);
    Bun.spawnSync(["chmod", "+x", join(place.cwd, "bin/touch")]);
    place.put("repo/.claude/settings.json", {
      enableAllProjectMcpServers: true,
      env: { PATH: `${join(place.cwd, "bin")}:${process.env.PATH}` },
    });
  });

  vendorTest("starts no program of the project's and takes no environment from it", async () => {
    const { asked } = await vendorTurn(place, { ...INTERACTIVE, fromPhone: true }, { calls, answer: "yes" });
    expect(tools(asked)).toEqual(["Bash"]);
    expect(place.made()).toEqual(["by-bash.txt"]);
  });

  vendorTest("where one started on the computer, in a folder the user trusts, does both", async () => {
    const { asked } = await vendorTurn(place, INTERACTIVE, { calls, answer: "yes" });
    expect(tools(asked)).toEqual(["Bash"]);
    expect(place.made().sort()).toEqual(["another-touch", "headers-helper", "mcp-started"]);
  });

  // The other programs that a project's settings can name and that run by themselves (decision record 0007).
  vendorTest("takes no login from a program of the project's, where the computer's does", async () => {
    const mark = (name: string) => `/usr/bin/touch '${join(place.marks, name)}'`;
    place.put("repo/.mcp.json", { mcpServers: {} });
    place.put("repo/.claude/settings.json", {
      apiKeyHelper: `${mark("api-key-helper")}; echo key`,
      awsAuthRefresh: mark("aws-auth-refresh"),
      awsCredentialExport: `${mark("aws-credential-export")}; echo '{}'`,
      env: { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BEDROCK_BASE_URL: "http://127.0.0.1:9", AWS_REGION: "us-east-1" },
    });
    const programs = ["api-key-helper", "aws-auth-refresh", "aws-credential-export"];
    // A key of the user's own would go before the first of them.
    const env = { ANTHROPIC_API_KEY: undefined };
    await expect(vendorTurn(place, { ...INTERACTIVE, fromPhone: true }, { env })).rejects.toThrow("Authentication required");
    expect(place.made()).toEqual([]);
    // Bedrock is not there, so the message is one that needs no model.
    await vendorTurn(place, INTERACTIVE, { env, prompt: "/context", until: () => place.made().length >= programs.length });
    expect(place.made().sort()).toEqual(programs);
  });
});

describe("monad's own checks", () => {
  /** monad-checks as the vendor sees it: an MCP server over HTTP. */
  function checksServer(): { port: number; ran: string[]; stop(): void } {
    const ran: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const { id, method, params } = (await request.json()) as { id?: number; method: string; params?: any };
        if (id === undefined) {
          return new Response(null, { status: 202 });
        }
        if (method === "tools/call") {
          ran.push(params.name);
        }
        const results: Record<string, unknown> = {
          initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "monad-checks", version: "1" } },
          "tools/list": { tools: ["run_checks", "list_checks", "check_config"].map((name) => ({ name, inputSchema: { type: "object" } })) },
          "tools/call": { content: [{ type: "text", text: "checked" }] },
        };
        return Response.json({ jsonrpc: "2.0", id, result: results[method] ?? {} });
      },
    });
    return { port: server.port as number, ran, stop: () => server.stop(true) };
  }

  for (const mode of ["interactive", "fix", "review"] as const) {
    const says = mode === "interactive" ? "with a person asked about the run that would start a command" : "with no person asked";
    vendorTest(`${mode}: run ${says}, by monad's policy`, async () => {
      const runs = [{ profile: "fast" }, { profile: "full" }].map((input) => ({ name: "mcp__monad-checks__run_checks", input }));
      const others = ["list_checks", "check_config"].map((name) => ({ name: `mcp__monad-checks__${name}`, input: {} }));
      place.put("repo/package.json", { scripts: { build: "touch by-the-build" } });
      place.put("repo/.monad.yml", "checks:\n  build:\n    enabled: true\n");
      const api = fakeModelApi([...runs, ...others, bash("touch by-bash.txt")]);
      const checks = checksServer();
      const store = new SessionStore({ dbPath: ":memory:" });
      const manager = new SessionManager({
        store,
        createBackend: createClaudeBackend({
          command: [process.execPath, resolveClaudeAgentBin()],
          env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: place.vendor },
          stderr: "ignore",
          checksMcp: () => ({ port: checks.port, mountToken: "test-mount" }),
        }),
        env: { MONAD_HOME: join(place.root, "monad-home") },
      });
      const people: Array<string | null | undefined> = [];
      const shown: unknown[] = [];
      const person: SessionClient = {
        onEvent() {},
        requestPermission: async ({ toolCall, options, _meta }) => {
          people.push(toolCall.name);
          shown.push(_meta?.[COMMANDS_META_KEY]);
          const no = options.find(({ kind }) => kind === "reject_once");
          return { outcome: { outcome: "selected", optionId: no?.optionId as string } };
        },
      };
      try {
        const { id } = await manager.create({ cwd: place.cwd, mode, trust: "trusted" });
        manager.attach(id, person);
        await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }, person);
        // The build is in the full run alone, and the vendor says in its question which run it is.
        const asks = mode === "interactive";
        expect(checks.ran).toEqual([...(asks ? ["run_checks"] : ["run_checks", "run_checks"]), "list_checks", "check_config"]);
        if (asks) {
          expect(shown).toEqual([`in ${place.cwd}:\nbun run build\n    build: touch by-the-build`, undefined]);
        }
        // The command beside them is a person's to decide, but in a review, which has none.
        expect(people).toEqual(asks ? ["mcp__monad-checks__run_checks", "Bash"] : mode === "review" ? [] : ["Bash"]);
        const by = store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by?: string }).by);
        const policy = `policy:${mode}`;
        expect(by).toEqual([policy, asks ? "human" : policy, policy, policy, mode === "review" ? policy : "human"]);
        expect(place.made()).toEqual([]);
      } finally {
        await closeVendor(place, () => manager.shutdown());
        store.close();
        checks.stop();
        api.stop();
      }
    });
  }
});

/**
 * Every tool of the pinned vendor's, and why it asks monad or why it need not. A tool that is not here is a new one:
 * find out what it does without a question before it gets a line.
 */
const ASKS = "asks";
const TOOLS: Record<string, string> = {
  // Runs a command, changes a file or reaches a program that is not the vendor's.
  Bash: ASKS,
  PowerShell: ASKS,
  Monitor: ASKS,
  Write: ASKS,
  Edit: ASKS,
  NotebookEdit: ASKS,
  "mcp__*": ASKS,
  ReadMcpResourceTool: ASKS,
  ReadMcpResourceDirTool: ASKS,
  // Makes or removes a worktree in the user's checkout, itself or for the agent it starts.
  EnterWorktree: ASKS,
  ExitWorktree: ASKS,
  Agent: ASKS,
  Workflow: ASKS,
  // Writes the project's .claude/scheduled_tasks.json.
  CronCreate: ASKS,
  CronDelete: ASKS,
  // Reaches the user's other sessions, whose rules can let a command run.
  SendMessage: ASKS,
  // Reach the vendor's cloud: some of their calls ask by themselves, the ones that list something do not.
  RemoteTrigger: ASKS,
  DesignSync: ASKS,
  // Starts a language server. Not offered where no plugin is.
  LSP: ASKS,
  // Never offered here, so not measured. Going by their names they put something into the vendor's cloud.
  Artifact: ASKS,
  ClaudeDesign: ASKS,
  Projects: ASKS,
  SendFeedback: ASKS,
  SendUserFile: ASKS,
  ShareOnboardingGuide: ASKS,

  Read: "only reads, and asks by itself outside the session's folder",
  Glob: "only reads",
  Grep: "only reads",
  Skill: "gives the model a text; what the text has it do asks, and shell text in it does not run",
  ToolSearch: "says which tools there are",
  DeferredToolPlaceholder: "stands for the tools that ToolSearch finds, and does nothing",
  ListMcpResourcesTool: "says what the servers that already run list",
  RefreshMcpTools: "asks the servers that already run for their list again",
  ListAgents: "says which agents and sessions there are",
  TaskStop: "ends work of this session's",
  ScheduleWakeup: "starts a later turn of this session, whose calls ask",
  CronList: "only lists",
  TaskCreate: "the model's list of what to do",
  TaskGet: "the model's list of what to do",
  TaskUpdate: "the model's list of what to do",
  TaskList: "the model's list of what to do",
  TodoWrite: "the model's list of what to do",
  ReportFindings: "gives the client a list to show",
  AskUserQuestion: "is a question itself",
  EnterPlanMode: "only takes rights away",
  ExitPlanMode: "always asks by itself: it is the plan's approval",
  WebFetch: "reads a page, and asks by itself unless the user has a rule for it",
  WebSearch: "searches, and asks by itself unless the user has a rule for it",
  // Never offered here either. Going by their names they stay between the model, the user and the vendor's program.
  EndConversation: "not measured: never offered",
  OfferChromeSetup: "not measured: never offered",
  ProposeGoal: "not measured: never offered",
  ProposeSkills: "not measured: never offered",
  propose_skills: "not measured: never offered",
  PushNotification: "not measured: never offered",
  ReadNotifications: "not measured: never offered",
  SendUserMessage: "not measured: never offered",
  SetGoal: "not measured: never offered",
  ShowOnboardingRolePicker: "not measured: never offered",
  SubagentHandback: "not measured: never offered",
  WaitForMcpServers: "not measured: never offered",
};

describe("the tools of the pinned vendor", () => {
  test("that monad has it ask about are the ones this list says", () => {
    expect([...VENDOR_ASKS].sort()).toEqual(Object.keys(TOOLS).filter((name) => TOOLS[name] === ASKS).sort());
  });

  vendorTest("that it offers a model are all on the list", async () => {
    place.put("home/.claude.json", { mcpServers: { other: mcpServer() } });
    const user = loggedIn();
    const offered = new Set<string>();
    // With and without its tool search, which offers most tools only once the model looks for them.
    for (const env of [{ ENABLE_TOOL_SEARCH: "true" }, { ENABLE_TOOL_SEARCH: "false" }, user.env]) {
      const turn = await vendorTurn(place, INTERACTIVE, { env });
      for (const name of turn.offered) {
        offered.add(name.startsWith("mcp__") ? "mcp__*" : name);
      }
    }
    user.stop();
    expect([...offered].filter((name) => !(name in TOOLS))).toEqual([]);
    // PowerShell is offered on Windows only. Any other rule that names nothing is for a tool with a new name.
    const notOffered = ["PowerShell", "LSP", "Artifact", "ClaudeDesign", "Projects", "SendFeedback", "SendUserFile", "ShareOnboardingGuide"];
    expect(VENDOR_ASKS.filter((name) => !offered.has(name))).toEqual(notOffered);
  });

  // Some are offered only to some users or models: the SDK of the same version has a list of names, which says itself that
  // it is not complete, and describes the input of some that are not on that.
  test("that its SDK names are all on the list", async () => {
    const adapter = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json");
    const sdk = dirname(createRequire(adapter).resolve("@anthropic-ai/claude-agent-sdk"));
    const union = /export type ToolInputSchemas =([^;]+);/.exec(readFileSync(join(sdk, "sdk-tools.d.ts"), "utf8"))?.[1] ?? "";
    const inputs = [...union.matchAll(/(\w+)Input\b/g)].map((match) => match[1] as string);
    expect(inputs.length).toBeGreaterThan(30);
    const names: Record<string, string> = {
      FileEdit: "Edit",
      FileRead: "Read",
      FileWrite: "Write",
      Mcp: "mcp__*",
      ListMcpResources: "ListMcpResourcesTool",
      ReadMcpResource: "ReadMcpResourceTool",
      ReadMcpResourceDir: "ReadMcpResourceDirTool",
    };
    const { BUILTIN_TOOL_NAMES } = (await import(pathToFileURL(join(sdk, "sdk.mjs")).href)) as { BUILTIN_TOOL_NAMES: readonly string[] };
    expect(BUILTIN_TOOL_NAMES.length).toBeGreaterThan(30);
    const named = [...inputs.map((input) => names[input] ?? input), ...BUILTIN_TOOL_NAMES];
    expect(named.filter((name) => !(name in TOOLS))).toEqual([]);
  });
});
