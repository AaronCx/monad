import { everyActionAsks, FIRST_MODEL, SCRIPT_MODEL } from "../fixtures/codex-actions.ts";

/**
 * Decision record 0019: every command and every change of a file of the pinned Codex asks, whatever mode its adapter
 * is in. The same tests run with a compiled monadd in apps/cli/test/compiled-binary.test.ts.
 */

for (const [mode, model] of [
  ["read-only", FIRST_MODEL],
  ["workspace-write", FIRST_MODEL],
  ["agent", FIRST_MODEL],
  ["agent-full-access", FIRST_MODEL],
  ["external-sandbox", FIRST_MODEL],
  ["agent-full-access", SCRIPT_MODEL],
] as const) {
  everyActionAsks(mode, model);
}
