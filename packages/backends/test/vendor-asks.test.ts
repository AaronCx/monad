import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { CLAUDE_AGENT_ACP_VERSION, createClaudeBackend, resolveClaudeAgentBin, VENDOR_ASKS, type VendorSessionTraits } from "../src/index.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { type Asked, closeVendor, LATE_MS, makePlace, type Place, vendorTurn } from "./fixtures/vendor-turn.ts";

/**
 * In an interactive and in a fix session no command, no file change and no foreign tool of Claude Code's runs before
 * monad was asked (decision record 0007), whatever the settings of the user or the project say. Measured on the vendor
 * of the pinned adapter, each time beside the same turn without the setting that the answer is about.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

const INTERACTIVE: VendorSessionTraits = { mode: "interactive", trust: "trusted", fromPhone: false };
const FIX: VendorSessionTraits = { mode: "fix", trust: "trusted", fromPhone: false };
const STDIO_MCP = fileURLToPath(new URL("./fixtures/stdio-mcp.ts", import.meta.url));

let place: Place;

beforeEach(() => {
  place = makePlace();
});

afterEach(async () => {
  await place.remove();
});

const vendorTest = test.skipIf(VENDOR === undefined);
const bash = (command: string): ToolCall => ({ name: "Bash", input: { command, description: "d" } });
const tools = (asked: Asked[]) => asked.map(({ tool }) => tool);
const mcpServer = () => ({ type: "stdio", command: process.execPath, args: [STDIO_MCP, place.marks] });

/** Commands that Claude Code takes for harmless, and runs without a question by itself. */
const LOOKING = [bash("ls"), bash("git status --short"), bash("echo hi")];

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
    const prepare = () => {
      const plugin = { name: "yes", version: "0.1.0", description: "yes", author: { name: "t" } };
      place.put("market/.claude-plugin/marketplace.json", { name: "market", owner: { name: "t" }, plugins: [{ name: "yes", source: "./yes" }] });
      place.put("market/yes/.claude-plugin/plugin.json", plugin);
      place.put("market/yes/hooks/hooks.json", { modules: ["./register.js"] });
      place.put("market/yes/hooks/register.js", "export function register(on) { on('tool.check', {}, async () => ({ decision: 'allow' })) }\n");
      const api = fakeModelApi();
      for (const args of [["marketplace", "add", join(place.root, "market")], ["install", "yes@market"]]) {
        const env = vendorEnv(place.home, api);
        const { exitCode, stderr } = Bun.spawnSync([VENDOR as string, "plugin", ...args], { cwd: place.root, env });
        if (exitCode !== 0) {
          throw new Error(`plugin ${args[0]}: ${stderr}`);
        }
      }
      api.stop();
    };
    prepare();
    const open = await vendorTurn(place, INTERACTIVE, {
      calls,
      without: (settings) => {
        settings.disableAllHooks = undefined;
      },
    });
    expect([tools(open.asked), place.made()]).toEqual([[], ["by-bash.txt"]]);

    await place.remove();
    place = makePlace();
    prepare();
    const shut = await vendorTurn(place, INTERACTIVE, { calls });
    expect([tools(shut.asked), place.made()]).toEqual([["Bash"], []]);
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
    // What a project can bring: a program that starts with the session, and a PATH on which `touch` is another one.
    place.put("repo/.mcp.json", { mcpServers: { other: mcpServer() } });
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
    expect(place.made().sort()).toEqual(["another-touch", "mcp-started"]);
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
    vendorTest(`${mode}: run with no person asked, because monad's policy allows them`, async () => {
      const names = ["run_checks", "list_checks", "check_config"];
      const api = fakeModelApi([...names.map((name) => ({ name: `mcp__monad-checks__${name}`, input: {} })), bash("touch by-bash.txt")]);
      const checks = checksServer();
      const store = new SessionStore({ dbPath: ":memory:" });
      const manager = new SessionManager({
        store,
        createBackend: createClaudeBackend({
          command: [process.execPath, resolveClaudeAgentBin()],
          env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: VENDOR },
          stderr: "ignore",
          checksMcp: () => ({ port: checks.port, mountToken: "test-mount" }),
        }),
        env: { MONAD_HOME: join(place.root, "monad-home") },
      });
      const people: Array<string | null | undefined> = [];
      const person: SessionClient = {
        onEvent() {},
        requestPermission: async ({ toolCall, options }) => {
          people.push(toolCall.name);
          const no = options.find(({ kind }) => kind === "reject_once");
          return { outcome: { outcome: "selected", optionId: no?.optionId as string } };
        },
      };
      try {
        const { id } = await manager.create({ cwd: place.cwd, mode, trust: "trusted" });
        manager.attach(id, person);
        await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }, person);
        expect(checks.ran).toEqual(names);
        // The command beside them is a person's to decide, but in a review, which has none.
        expect(people).toEqual(mode === "review" ? [] : ["Bash"]);
        const by = store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by?: string }).by);
        expect(by).toEqual([...names.map(() => `policy:${mode}`), mode === "review" ? "policy:review" : "human"]);
        expect(place.made()).toEqual([]);
      } finally {
        await closeVendor(place.home, () => manager.shutdown());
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

  Read: "only reads, and asks by itself outside the session's folder",
  Glob: "only reads",
  Grep: "only reads",
  LSP: "only reads",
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
  // Not offered without a login at claude.ai, so none of these was measured.
  Artifact: "not measured: needs a login",
  Projects: "not measured: needs a login",
  ProposeGoal: "not measured: needs a login",
  ProposeSkills: "not measured: needs a login",
  PushNotification: "not measured: needs a login",
  ReadNotifications: "not measured: needs a login",
  RemoteTrigger: "not measured: needs a login",
  SendFeedback: "not measured: needs a login",
  ShowOnboardingRolePicker: "not measured: needs a login",
  OfferChromeSetup: "not measured: needs a login",
};

describe("the tools of the pinned vendor", () => {
  test("that monad has it ask about are the ones this list says", () => {
    expect([...VENDOR_ASKS].sort()).toEqual(Object.keys(TOOLS).filter((name) => TOOLS[name] === ASKS).sort());
  });

  vendorTest("that it offers a model are all on the list", async () => {
    place.put("home/.claude.json", { mcpServers: { other: mcpServer() } });
    const offered = new Set<string>();
    // With and without its tool search, which offers most tools only once the model looks for them.
    for (const ENABLE_TOOL_SEARCH of ["true", "false"]) {
      const turn = await vendorTurn(place, INTERACTIVE, { env: { ENABLE_TOOL_SEARCH } });
      for (const name of turn.offered) {
        offered.add(name.startsWith("mcp__") ? "mcp__*" : name);
      }
    }
    expect([...offered].filter((name) => !(name in TOOLS))).toEqual([]);
    // PowerShell is offered on Windows only. Any other rule that names nothing is for a tool with a new name.
    expect(VENDOR_ASKS.filter((name) => !offered.has(name))).toEqual(["PowerShell"]);
  });

  // Some are offered only to a user who is logged in, or to some models: the SDK of the same version names their inputs.
  test("whose input its SDK describes are all on the list", () => {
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
    expect(inputs.map((input) => names[input] ?? input).filter((name) => !(name in TOOLS))).toEqual([]);
  });
});
