import type { BackendFactory } from "@aaroncx/engine";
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
    return kind === "native" ? backends.native(record, hooks, signal) : backends.claude(record, hooks, signal);
  };
}
