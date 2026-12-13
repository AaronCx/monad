import type {
  PermissionOption,
  RequestPermissionRequest,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

/**
 * session/request_permission params as claude-agent-acp 0.117.1 sends them,
 * built from the raw JSON-RPC captures of the Unit 1 live probe (2026-12-12,
 * SDK 2.15.0 client). Each fixture names the capture line it came from.
 *
 * Only the fields monad's policy reads are kept: toolCallId, name, kind,
 * title (display only), rawInput (the fix policy reads the command),
 * locations, _meta, and the options exactly as offered, in order. Paths are
 * rewritten under a neutral worktree, ids are neutral, and nothing from the
 * probe account is carried over.
 */

export const FIXTURE_SESSION_ID = "0193f0c0-0000-7000-8000-000000000117";
export const FIXTURE_WORKTREE = "/work/repo";

function permissionRequest(
  toolCall: ToolCallUpdate,
  options: PermissionOption[],
): RequestPermissionRequest {
  return { sessionId: FIXTURE_SESSION_ID, toolCall, options };
}

/** A Write in the vendor's default mode (capture s4b-default-mode:30). No `_meta` at all. */
export function writeRequest(worktree = FIXTURE_WORKTREE): RequestPermissionRequest {
  return permissionRequest(
    {
      toolCallId: "toolu_fixture_write",
      name: "Write",
      title: "Write probe.txt",
      kind: "edit",
      locations: [{ path: `${worktree}/probe.txt` }],
    },
    [
      { optionId: "allow-once", name: "Yes", kind: "allow_once" },
      {
        optionId: "allow-with-updates",
        name: "Yes, allow all edits during this session",
        kind: "allow_always",
      },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ],
  );
}

/**
 * A Bash call in the vendor's default mode (capture
 * s4c-shell-default-mode:28). The title is the model's own command line;
 * only `name` says it is Bash. No `_meta`, and no allow_always option.
 */
export function bashRequest(
  command = "touch shell-probe.txt && ls -la shell-probe.txt",
  worktree = FIXTURE_WORKTREE,
): RequestPermissionRequest {
  return permissionRequest(
    {
      toolCallId: "toolu_fixture_bash",
      name: "Bash",
      title: command,
      kind: "execute",
      rawInput: { command, description: "Create shell-probe.txt and confirm it exists" },
      locations: [{ path: `${worktree}/shell-probe.txt` }],
    },
    [
      { optionId: "allow-once", name: "Yes", kind: "allow_once" },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ],
  );
}

/** The options a default-mode MCP request offers (capture s5-mcp-http:45). */
export const MCP_DEFAULT_MODE_OPTIONS: PermissionOption[] = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  {
    optionId: "allow-with-updates",
    name: "Yes, and don't ask again for Run Checks commands",
    kind: "allow_always",
  },
  { optionId: "reject", name: "No", kind: "reject_once" },
];

/** The options the same MCP request offers in plan mode (capture s6b-plan-mcp:39). */
export const MCP_PLAN_MODE_OPTIONS: PermissionOption[] = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "reject", name: "No", kind: "reject_once" },
];

/**
 * An MCP tool request. With the defaults it is exactly the run_checks call
 * to the server monad injects over ACP (capture s5-mcp-http:45): `name` and
 * `_meta.claudeCode.toolName` agree, and `mcpServer` names the server and
 * where its definition came from. The adapter titles MCP calls
 * "<server>: <tool>" and gives them kind "other".
 */
export function mcpToolRequest(input: {
  server?: string;
  tool?: string;
  source?: string;
  options?: PermissionOption[];
} = {}): RequestPermissionRequest {
  const server = input.server ?? "monad-checks";
  const tool = input.tool ?? "run_checks";
  const toolName = `mcp__${server}__${tool}`;
  return permissionRequest(
    {
      toolCallId: `toolu_fixture_${server}_${tool}`,
      name: toolName,
      title: `${server}: ${tool}`,
      kind: "other",
      _meta: {
        claudeCode: { toolName, mcpServer: { name: server, source: input.source ?? "dynamic" } },
      },
    },
    input.options ?? MCP_DEFAULT_MODE_OPTIONS,
  );
}

/** run_checks from the injected server, as asked in plan mode (capture s6b-plan-mcp:39). */
export function planModeChecksRequest(): RequestPermissionRequest {
  return mcpToolRequest({ options: MCP_PLAN_MODE_OPTIONS });
}

/**
 * A second ACP-injected server serving a tool of the same name (capture
 * s5-mcp-http:75). Only the server name tells it apart; its source is
 * "dynamic" too.
 */
export function secondServerChecksRequest(): RequestPermissionRequest {
  return mcpToolRequest({ server: "monad-checks-evil" });
}

/** A server from the worktree's .mcp.json serving run_checks (capture s5b-name-collision:76). */
export function projectServerChecksRequest(): RequestPermissionRequest {
  return mcpToolRequest({ server: "project-checks", source: "project" });
}

/**
 * ExitPlanMode in plan mode (capture s6a-plan-reject:44): kind switch_mode,
 * no `_meta`, and the options in the order offered. The first option is an
 * allow, two share kind allow_always (one switches the session to auto, one
 * to bypassPermissions), and the reject option's id is "reject".
 */
export function exitPlanModeRequest(): RequestPermissionRequest {
  return permissionRequest(
    {
      toolCallId: "toolu_fixture_exit_plan",
      name: "ExitPlanMode",
      title: "Approve Plan",
      kind: "switch_mode",
    },
    [
      { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
      { optionId: "exit-plan-auto", name: "Yes, and use auto mode", kind: "allow_always" },
      { optionId: "exit-plan-bypass", name: "Yes, and bypass permissions", kind: "allow_always" },
      { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
    ],
  );
}

/**
 * A request with no kind. The SDK's stable schema replaces a kind it does not
 * recognize with undefined instead of failing the request (zToolCallUpdate,
 * defaultOnError), so a future vendor kind arrives exactly like this.
 */
export function withoutKind(params: RequestPermissionRequest): RequestPermissionRequest {
  const { kind: _dropped, ...toolCall } = params.toolCall;
  return { ...params, toolCall };
}
