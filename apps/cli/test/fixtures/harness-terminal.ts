import { THIS_KIND } from "../../../../packages/backends/test/fixtures/codex.ts";
import { cmdHarness, lookAgain } from "../../src/harness.ts";
import { processTerminal } from "../../src/terminal.ts";

/** `monad harness` at a real terminal, with an opencode that reaches nobody: whatever a sign-in asks for goes to the test's proxy. */
const wayOut = process.env.MONAD_TEST_PROXY;
if (wayOut === undefined) {
  throw new Error("this needs the proxy of a test");
}
process.exitCode = await cmdHarness(process.argv.slice(2), processTerminal(), undefined, { wayOut, passedOn: [THIS_KIND], machine: [], changed: lookAgain });
