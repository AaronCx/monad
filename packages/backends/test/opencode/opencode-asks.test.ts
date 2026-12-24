import { everyOpencodeActionAsks } from "../fixtures/opencode-actions.ts";

/**
 * Decision record 0021: every command, every change of a file and every read outside the session's folder of the pinned opencode
 * asks. The same tests run with a compiled monadd in apps/cli/test/compiled-binary.test.ts.
 */

everyOpencodeActionAsks("the gate from its source");
