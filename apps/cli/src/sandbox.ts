import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { type PermissionPolicy, type PermissionPolicyHooks, selectPolicyOption } from "@aaroncx/engine";

export const SANDBOX_REFUSAL =
  "--policy sandbox allows every tool call without asking and runs only with MONAD_SANDBOX=1, inside a disposable container";

/**
 * The sandbox policy: every tool call is allowed, once, without asking anyone. It exists for `monad exec` in a
 * disposable benchmark container and nowhere else: monadd never imports this file, and it refuses to start with
 * MONAD_SANDBOX set. A caller that skips exec's own check still cannot build it without the variable.
 */
export function createSandboxPolicy(
  hooks: PermissionPolicyHooks,
  env: Record<string, string | undefined>,
): PermissionPolicy {
  if (env.MONAD_SANDBOX !== "1") {
    throw new Error(SANDBOX_REFUSAL);
  }
  return {
    async request(sessionId, params) {
      hooks.persistRequested(sessionId, params);
      // Never an allow_always: nothing outlives the run.
      const option = selectPolicyOption(params.options, "allow_once");
      const response: RequestPermissionResponse = option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } };
      const toolCallId = params.toolCall?.toolCallId;
      hooks.persistResolved(sessionId, response, { by: "policy:sandbox", optionId: option?.optionId, toolCallId });
      return response;
    },
    // It never holds a request, so there is nothing to deliver or cancel.
    deliverPending: () => [],
    pendingRequest: () => undefined,
    pendingRequests: () => [],
    cancel: () => {},
  };
}
