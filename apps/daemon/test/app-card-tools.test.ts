import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { QuestionCard } from "@aaroncx/protocol";
import { cleanUp, makeSession, NEVER } from "../../../packages/backends/test/native/helpers.ts";
import { AcpOutlet } from "../../../packages/backends/src/native/acp.ts";
import { NATIVE_TOOLS } from "../../../packages/backends/src/native/tools/index.ts";
import { questionCard } from "../src/app/card.ts";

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
  ["Workflow", { name: "a" }],
  ["CronCreate", { cron: "* * * * *", prompt: "a" }],
  ["CronDelete", { id: "1" }],
  ["CronList", {}],
  ["ScheduleWakeup", { delaySeconds: 60, reason: "a", prompt: "b" }],
  ["RemoteTrigger", { action: "list" }],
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
let claudeRequest: (name: string, input: Record<string, unknown>) => Record<string, unknown>;

beforeAll(async () => {
  const manifest = Bun.resolveSync("@agentclientprotocol/claude-agent-acp/package.json", resolve(import.meta.dir, "../../../packages/backends"));
  const { buildClaudePermissionPresentation, permissionToolCallMeta } = await import(pathToFileURL(join(dirname(manifest), "dist/permissions/presentation.js")).href);
  claudeRequest = (toolName, input) => {
    const { toolCall } = buildClaudePermissionPresentation({ toolName, input, toolUseID: "c", cwd: FOLDER });
    const server = /^mcp__(.+?)__/.exec(toolName)?.[1];
    const mcpServer = server && { name: server, source: server === "monad-checks" ? "dynamic" : "user" };
    const _meta = permissionToolCallMeta({ toolName, mcpServer, airClient: false });
    return JSON.parse(JSON.stringify({ ...toolCall, _meta })); // As it goes over the wire.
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
    };
    expect(Object.keys(calls).sort()).toEqual([...NATIVE_TOOLS.keys()].sort());
    for (const [name, tool] of NATIVE_TOOLS) {
      for (const args of calls[name] ?? []) {
        await outlet.call(tool, args, ctx, NEVER);
      }
    }
    expect(asked).toHaveLength(9);
    expect(asked.flatMap((params) => questionCard(params, cwd).card.missing ?? [])).toEqual([]);
  });
});
