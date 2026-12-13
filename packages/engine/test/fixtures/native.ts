import type { RequestPermissionRequest, ToolCallUpdate } from "@agentclientprotocol/sdk";

/**
 * session/request_permission params as monad's native backend builds them
 * (packages/backends/src/native/acp.ts). Built by hand, because the engine
 * cannot import the backends; the backends tests feed the engine's policy the
 * requests the real tools build. No `_meta` anywhere, and only the two
 * once-options.
 */
export const NATIVE_SESSION_ID = "0193f0c0-0000-7000-8000-00000000a71e";

function nativeRequest(toolCall: Omit<ToolCallUpdate, "toolCallId">): RequestPermissionRequest {
  return {
    sessionId: NATIVE_SESSION_ID,
    toolCall: { toolCallId: "call_0123456789abcdef0123456789abcdef", status: "pending", ...toolCall },
    options: [
      { optionId: "allow-once", name: "Yes", kind: "allow_once" },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ],
  };
}

export function nativeRead(path: string): RequestPermissionRequest {
  return nativeRequest({
    name: "read_file",
    title: `Read ${path}`,
    kind: "read",
    rawInput: { path },
    locations: [{ path }],
  });
}

export function nativeWrite(path: string): RequestPermissionRequest {
  return nativeRequest({
    name: "write_file",
    title: `Write ${path}`,
    kind: "edit",
    rawInput: { path, content: "x" },
    locations: [{ path }],
  });
}

export function nativeShell(command: string): RequestPermissionRequest {
  return nativeRequest({ name: "shell", title: command, kind: "execute", rawInput: { command } });
}

export function nativeChecks(tool = "run_checks"): RequestPermissionRequest {
  return nativeRequest({
    name: `mcp__monad-checks__${tool}`,
    title: `monad-checks: ${tool}`,
    kind: "other",
    rawInput: {},
  });
}
