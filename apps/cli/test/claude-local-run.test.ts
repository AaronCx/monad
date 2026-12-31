import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL } from "../../../packages/backends/test/fixtures/claude-local.ts";
import { VENDOR } from "../../../packages/backends/test/fixtures/real-vendor.ts";
import { ClaudeLocalMonadd, LOCAL } from "../../daemon/test/fixtures/claude-local-monadd.ts";

/** The command line on Claude Code with a local model: a real monadd, the pinned Claude Code and a fake Ollama. */

setDefaultTimeout(120_000);

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe.skipIf(VENDOR === undefined)("monad run with a local model in Claude Code", () => {
  let on: ClaudeLocalMonadd;
  beforeAll(async () => {
    on = await ClaudeLocalMonadd.with([{ name: "Bash", input: { command: "echo made > made.txt" } }, "I was not allowed to.", "And now."]).start();
  });
  afterAll(() => on?.close());

  async function monad(...args: string[]) {
    const env = { ...process.env, ...on.bench.env, MONAD_HOME: on.bench.state, MONAD_DAEMON_BIN: `${process.execPath} --version` };
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], { cwd: on.bench.repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr };
  }

  test("the list has it, a script hears what nobody allowed, and a replay does not say claude", async () => {
    // Nobody is signed in to Claude here, and nobody has to be.
    const { stdout } = await monad("harness");
    expect(stdout).toMatch(new RegExp(`^Local model +${LOCAL} +ollama, on this computer +ready$`, "m"));
    expect(stdout).toContain(`\n${LOCAL}: Runs in Claude Code, in the place of Claude.\n`);

    const run = await monad("run", "--backend", LOCAL, "-p", "make it");
    expect(run).toEqual({
      code: 4,
      stdout: expect.stringContaining("I was not allowed to."),
      // No word of the fix mode, which it does not have.
      stderr: expect.stringMatching(/^monad: nobody could answer, so this did not run: .*echo made.*\. Answer in a terminal, or start it from the phone \(monad attach \S+\)\.\n$/),
    });
    expect(existsSync(join(on.bench.repo, "made.txt"))).toBe(false);
    const attach = await monad("attach", /session: (\S+)/.exec(run.stdout)?.[1] as string, "-p", "on");
    expect(attach.stdout).toContain("[replay] agent: I was not allowed to.\n");
    expect(attach.stdout).toContain("And now.\n");
  });

  test("its id names its model, and monad exec does not run it", async () => {
    expect(await monad("run", "--backend", LOCAL, "--model", MODEL)).toEqual({ code: 1, stdout: "", stderr: "monad: --model: the id of this backend has its model already\n" });
    expect((await monad("exec", "--backend", LOCAL, "go")).stderr).toContain("monad exec runs the native loop only; every other session runs through the daemon (monad run)");
  });
});
