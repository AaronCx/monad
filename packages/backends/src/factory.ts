import { type BackendFactory, SessionOptionError } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";

/**
 * The one place a session's backend is chosen: by the id on its record, whose kind and provider nothing changes after
 * the session is created (SessionManager.setOptions). The policy's native rules rely on that. Every kind has a case
 * of its own and any other id starts nothing, so no harness ever runs under the name of another.
 */
export function createBackendFactory(backends: Record<"claude" | "codex" | "opencode" | "native", BackendFactory>): BackendFactory {
  return (record, hooks, signal) => {
    const spec = parseBackendId(record.backend);
    switch (spec?.kind) {
      case "claude-acp":
        return backends.claude(record, hooks, signal);
      case "codex-acp":
        return backends.codex(record, hooks, signal);
      case "opencode-acp":
        return backends.opencode(record, hooks, signal);
      case "native":
        // A native session's model is its id's, and the loop has no effort to set (decision record 0014).
        if (record.model !== undefined && record.model !== spec.model) {
          throw new SessionOptionError("model", `a native session runs ${spec.model}, the model its backend id names`);
        }
        if (record.effort !== undefined) {
          throw new SessionOptionError("effort", "a native session has no effort to choose");
        }
        return backends.native(record, hooks, signal);
      default:
        spec satisfies undefined;
        throw new Error(`session ${record.id} names backend "${record.backend}", which this monad cannot run`);
    }
  };
}
