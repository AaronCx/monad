import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { QuestionCard } from "@aaroncx/protocol";
import { cleanUp, makeSession, NEVER } from "../../../packages/backends/test/native/helpers.ts";
import { AcpOutlet } from "../../../packages/backends/src/native/acp.ts";
import { NATIVE_TOOLS } from "../../../packages/backends/src/native/tools/index.ts";
import { AcpClientBackend } from "../../../packages/backends/src/acp-client.ts";
import { CLAUDE_HARNESS } from "../../../packages/backends/src/claude.ts";
import { questionCard } from "@aaroncx/engine";

/**
 * The card of every tool that monad's agents ask about, made from the request that the agent's own code makes (decision
 * record 0014, milestone 4): a question that says all it is about can be allowed from a phone, and no rule about what a
 * card lacks may take an ordinary one away. The Claude adapter is the pinned one, by the files that make its requests, so
 * a change of the pin comes past here.
 */

const FOLDER = resolve("/work/app");
const FILE = join(FOLDER, "src", "a.ts");
const OPTIONS = [
  { optionId: "allow", name: "Yes", kind: "allow_once" as const },
  { optionId: "reject", name: "No", kind: "reject_once" as const },
];

/** One call of every tool in the vendor's list (claude-agent-sdk 0.3.341, sdk-tools.d.ts) and those it has beside it. */
const CLAUDE_CALLS: Array<[name: string, input: Record<string, unknown>]> = [
  ["Agent", { description: "Look", prompt: "Find it", subagent_type: "Explore" }],
  ["Task", { description: "Look", prompt: "Find it" }],
  ["Bash", { command: "make", description: "Build" }],
  ["Bash", { command: "make", run_in_background: true, dangerouslyDisableSandbox: true }],
  ["PowerShell", { command: "Get-ChildItem" }],
  ["ExitPlanMode", { plan: "1. do\n2. it", planFilePath: "/p/plan.md" }],
  ["ExitPlanMode", { plan: "1. do", allowedPrompts: [{ tool: "Bash", prompt: "run tests" }] }],
  ["EnterPlanMode", {}],
  ["Edit", { file_path: FILE, old_string: "a", new_string: "b" }],
  ["Edit", { file_path: FILE, old_string: "a", new_string: "", replace_all: true }],
  ["Write", { file_path: FILE, content: "b" }],
  ["Write", { file_path: FILE, content: "" }],
  ["NotebookEdit", { notebook_path: join(FOLDER, "n.ipynb"), new_source: "1", cell_id: "c" }],
  ["NotebookEdit", { notebook_path: join(FOLDER, "n.ipynb"), new_source: "", edit_mode: "delete", cell_id: "c" }],
  ["Read", { file_path: FILE, limit: 10 }],
  ["Glob", { pattern: "**/*.ts" }],
  ["Grep", { pattern: "a", path: FOLDER }],
  ["WebFetch", { url: "https://example.com", prompt: "sum it up" }],
  ["WebSearch", { query: "a" }],
  ["TodoWrite", { todos: [{ content: "a", status: "pending", activeForm: "a" }] }],
  ["TaskCreate", { subject: "a", description: "b" }],
  ["TaskGet", { taskId: "1" }],
  ["TaskUpdate", { taskId: "1", status: "completed" }],
  ["TaskList", {}],
  ["TaskStop", { task_id: "1" }],
  ["ReportFindings", { findings: [{ file: "a.ts", line: 1, summary: "s", failure_scenario: "f" }] }],
  ["AskUserQuestion", { questions: [{ question: "Which?", header: "h", options: [{ label: "a", description: "b" }], multiSelect: false }] }],
  ["Skill", { skill: "deploy", args: "now" }],
  ["SendMessage", { to: "a", message: "b" }],
  ["ListAgents", {}],
  ["Monitor", { description: "a", command: "tail -f log" }],
  ["Monitor", { description: "a", timeout_ms: 1000, ws: { url: "wss://example.com/log" } }],
  ["Workflow", { name: "a" }],
  ["CronCreate", { cron: "* * * * *", prompt: "a" }],
  ["CronDelete", { id: "1" }],
  ["CronList", {}],
  ["ScheduleWakeup", { delaySeconds: 60, reason: "a", prompt: "b" }],
  ["RemoteTrigger", { action: "list" }],
  ["DesignSync", { method: "list_projects" }],
  ["LSP", { operation: "hover", filePath: FILE, line: 1, character: 1 }],
  ["Projects", { method: "list" }],
  ["Artifact", { file_path: FILE, description: "a" }],
  ["PushNotification", { message: "a", status: "proactive" }],
  ["EnterWorktree", {}],
  ["ExitWorktree", { action: "keep" }],
  ["SendFeedback", { text: "a" }],
  ["ProposeSkills", { skills: [] }],
  ["ProposeGoal", { goal: "a" }],
  ["ReadNotifications", {}],
  ["OfferChromeSetup", {}],
  ["ShowOnboardingRolePicker", {}],
  ["RefreshMcpTools", {}],
  ["ListMcpResources", {}],
  ["ReadMcpResource", { server: "a", uri: "b" }],
  ["ReadMcpResourceDir", { server: "a", uri: "b" }],
  ["SandboxNetworkAccess", { host: "example.com" }],
  ["a tool of a later version", {}],
  ["mcp__tracker__close", { id: 1 }],
  ["mcp__tracker__list", {}],
  ["mcp__monad-checks__run_checks", {}],
];

/** What the pinned adapter's own code makes of a call, for a client as monad is one. */
let claudeAsks: (name: string, input: Record<string, unknown>) => { toolCall: Record<string, unknown>; options: unknown[]; request: Record<string, unknown> };
const claudeRequest = (name: string, input: Record<string, unknown>) => claudeAsks(name, input).toolCall;

beforeAll(async () => {
  const manifest = Bun.resolveSync("@agentclientprotocol/claude-agent-acp/package.json", resolve(import.meta.dir, "../../../packages/backends"));
  const { buildClaudePermissionPresentation, permissionToolCallMeta } = await import(pathToFileURL(join(dirname(manifest), "dist/permissions/presentation.js")).href);
  const { buildClaudePermissionOptions } = await import(pathToFileURL(join(dirname(manifest), "dist/permissions/options.js")).href);
  claudeAsks = (toolName, input) => {
    const { toolCall, ...request } = buildClaudePermissionPresentation({ toolName, input, toolUseID: "c", cwd: FOLDER });
    const server = /^mcp__(.+?)__/.exec(toolName)?.[1];
    const mcpServer = server && { name: server, source: server === "monad-checks" ? "dynamic" : "user" };
    const _meta = permissionToolCallMeta({ toolName, mcpServer, airClient: false });
    // That one asks its questions in a form where the client has one, and has no choices for it.
    const options = toolName === "AskUserQuestion" ? OPTIONS : buildClaudePermissionOptions({ toolName, input, cwd: FOLDER, availableModes: ["default", "auto", "plan"] });
    return JSON.parse(JSON.stringify({ toolCall: { ...toolCall, _meta }, options, request })); // As it goes over the wire.
  };
});

afterEach(cleanUp);

const cardOf = (toolCall: unknown): QuestionCard => questionCard({ sessionId: "s", toolCall, options: OPTIONS } as RequestPermissionRequest, FOLDER).card;

describe("a call of Claude's, as the pinned adapter asks about it", () => {
  test("of every tool is whole, so a phone may allow it", () => {
    const lacking = CLAUDE_CALLS.flatMap(([name, input]) => {
      const { missing, cut } = cardOf(claudeRequest(name, input));
      return missing === undefined && cut === undefined ? [] : [[name, missing]];
    });
    expect(lacking).toEqual([]);
  });

  test("of every tool reaches monad over the wire without a loss, its choices too", async () => {
    const asked: RequestPermissionRequest[] = [];
    const backend = await AcpClientBackend.start({
      harness: CLAUDE_HARNESS,
      command: [process.execPath, fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url))],
      cwd: tmpdir(),
      monadSessionId: "s",
      hooks: {
        onUpdate() {},
        requestPermission: async (params) => {
          asked.push(params);
          return { outcome: { outcome: "cancelled" } };
        },
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
      env: process.env,
      sessionMeta: {},
    });
    try {
      await backend.newSession();
      const calls = CLAUDE_CALLS.map(([name, input]) => claudeAsks(name, input));
      await backend.prompt({ sessionId: "s", prompt: [{ type: "text", text: `fake-agent:ask ${JSON.stringify(calls)}` }] }, () => {});
    } finally {
      await backend.close();
    }
    expect(asked).toHaveLength(CLAUDE_CALLS.length);
    expect(asked.flatMap(({ toolCall, _meta }) => (_meta && Object.keys(_meta).length > 0 ? [[toolCall.name, _meta]] : []))).toEqual([]);
    expect(asked.flatMap((params) => questionCard(params, FOLDER).card.missing ?? [])).toEqual([]);
  });

  test("of every tool, without its arguments, says so, but where the change itself is there", () => {
    for (const kindToo of [false, true]) {
      const whole = CLAUDE_CALLS.flatMap(([name, input]) => {
        const { rawInput: _input, kind, ...call } = claudeRequest(name, input);
        const { missing, changes } = cardOf(kindToo ? call : { ...call, kind });
        return missing === undefined ? [[name, changes?.length]] : [];
      });
      expect(whole).toEqual([["Edit", 1], ["Edit", 1], ["Write", 1], ["Write", 1]]);
    }
  });

  test("of Monitor shows the command that it runs as a command, or the address that it opens", () => {
    const watch = { description: "errors", timeout_ms: 1000 };
    const card = cardOf(claudeRequest("Monitor", { ...watch, command: "tail -f 'a b.log'" }));
    expect(card).toMatchObject({ command: "tail -f 'a b.log'", reason: "errors" });
    expect(card.title).toContain('{"timeout_ms":1000}');
    const socket = cardOf(claudeRequest("Monitor", { ...watch, ws: { url: "wss://example.com/log" } }));
    expect(socket.command).toContain("wss://example.com/log");
    expect(socket.missing).toBeUndefined();
    expect(cardOf(claudeRequest("Monitor", watch)).missing).toBe("the command");
  });

  test("to approve a plan that has no text lacks the plan", () => {
    for (const input of [{}, { plan: " \n" }, { allowedPrompts: [{ tool: "Bash", prompt: "run tests" }] }]) {
      expect(cardOf(claudeRequest("ExitPlanMode", input))).toMatchObject({ title: "Approve Plan", missing: "the plan" });
    }
  });
});

describe("a call of monad's own loop", () => {
  test("of every tool is whole, so a phone may allow it", async () => {
    const { ctx, cwd } = makeSession();
    await Bun.write(join(cwd, "a.txt"), "a");
    const asked: RequestPermissionRequest[] = [];
    const outlet = new AcpOutlet(
      "s",
      {
        onUpdate() {},
        requestPermission: async (params) => {
          asked.push(params);
          return { outcome: { outcome: "cancelled" } };
        },
      },
      ctx.secrets,
    );
    const calls: Record<string, unknown[]> = {
      shell: [{ command: "ls" }, { command: "serve", background: true }],
      read_file: [{ path: "a.txt" }],
      edit_file: [{ path: "a.txt", old_string: "a", new_string: "" }],
      write_file: [{ path: "a.txt", content: "" }, { path: "b.txt", content: "b" }],
      run_checks: [{}],
      list_checks: [{}],
      check_config: [{}],
      show_diff: [{}, { file: "a.txt", from: 1 }],
    };
    expect(Object.keys(calls).sort()).toEqual([...NATIVE_TOOLS.keys()].sort());
    for (const [name, tool] of NATIVE_TOOLS) {
      for (const args of calls[name] ?? []) {
        await outlet.call(tool, args, ctx, NEVER);
      }
    }
    expect(asked).toHaveLength(11);
    expect(asked.flatMap((params) => questionCard(params, cwd).card.missing ?? [])).toEqual([]);
  });
});
