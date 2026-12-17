import { type BackendFactory, SessionOptionError } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";

/**
 * The one place a session's backend is chosen: by the id on its record, which nothing changes after the
 * session is created. The policy's native rules rely on that.
 */
export function createBackendFactory(backends: { claude: BackendFactory; native: BackendFactory }): BackendFactory {
  return (record, hooks, signal) => {
    const kind = parseBackendId(record.backend)?.kind;
    if (kind === undefined) {
      throw new Error(`session ${record.id} names backend "${record.backend}", which this monad cannot run`);
    }
    if (kind === "native") {
      // A native session's model is its id's, and the loop has no effort to set (decision record 0014).
      const spec = parseBackendId(record.backend);
      if (record.model !== undefined && spec?.kind === "native" && record.model !== spec.model) {
        throw new SessionOptionError("model", `a native session runs ${spec.model}, the model its backend id names`);
      }
      if (record.effort !== undefined) {
        throw new SessionOptionError("effort", "a native session has no effort to choose");
      }
      return backends.native(record, hooks, signal);
    }
    return backends.claude(record, hooks, signal);
  };
}
