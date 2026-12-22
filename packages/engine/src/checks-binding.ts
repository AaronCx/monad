import type { ChecksMcpBinding } from "@aaroncx/checks";
import type { SessionRecord } from "@aaroncx/protocol";

/**
 * What a session's checks run on, from its record alone: the one binding of the run (the /mcp mount) and of the
 * question before it. Decision record 0009: an untrusted session's rules come from the PR base (record.base), never
 * from the worktree the PR controls, and the executing fields are stripped from them either way.
 */
export function checksBinding(record: SessionRecord): ChecksMcpBinding {
  return {
    cwd: record.cwd,
    base: record.base,
    head: record.head,
    sessionId: record.id,
    trust: record.trust,
    configRef: record.trust === "untrusted" ? record.base : undefined,
  };
}
