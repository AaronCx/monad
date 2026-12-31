import { type BackendFactory, SessionOptionError } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";

/**
 * The one place a session's backend is chosen: by the id on its record, whose kind and provider nothing changes after
 * the session is created (SessionManager.setOptions). The policy's native rules rely on that. Every kind has a case
 * of its own and any other id starts nothing, so no harness ever runs under the name of another.
 */
export function createBackendFactory(backends: Record<"claude" | "claudeLocal" | "codex" | "opencode" | "native", BackendFactory>): BackendFactory {
  return (record, hooks, signal) => {
    const spec = parseBackendId(record.backend);
    switch (spec?.kind) {
      case "claude-acp":
        return backends.claude(record, hooks, signal);
      case "codex-acp":
        return backends.codex(record, hooks, signal);
      case "opencode-acp":
        return backends.opencode(record, hooks, signal);
      case "claude-local":
      case "native": {
        const isNative = spec.kind === "native";
        const session = isNative ? "a native session" : "a session on a local model";
        // Its model is its id's, and there is no effort to set (decision records 0014 and 0025).
        if (record.model !== undefined && record.model !== spec.model) {
          throw new SessionOptionError("model", `${session} runs ${spec.model}, the model its backend id names`);
        }
        if (record.effort !== undefined) {
          throw new SessionOptionError("effort", `${session} has no effort to choose`);
        }
        return (isNative ? backends.native : backends.claudeLocal)(record, hooks, signal);
      }
      default:
        spec satisfies undefined;
        throw new Error(`session ${record.id} names backend "${record.backend}", which this monad cannot run`);
    }
  };
}
