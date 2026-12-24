import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootDaemon, endDaemon, type TestDaemon } from "../../daemon/test/helpers.ts";
import { type CodexBench, codexBench, withoutPowerShell } from "../../../packages/backends/test/fixtures/codex.ts";
import { command, patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";

/** The command line as a person uses it, on a session with Codex: a real monadd, the pinned Codex and a model server on loopback. */

setDefaultTimeout(120_000);

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const WINDOWS = process.platform === "win32";
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path}` : `touch ${path}`);

let bench: CodexBench;
let daemon: TestDaemon;

beforeAll(async () => {
  bench = codexBench();
  daemon = await bootDaemon(bench.state, { MONAD_APP_TEST: "1", MONAD_CODEX_TEST_SERVER: bench.model.url, HOME: bench.env.HOME as string, USERPROFILE: bench.env.HOME as string });
});
afterAll(async () => {
  if (daemon) {
    await endDaemon(daemon);
  }
  await bench?.close();
});

/** Each of `typed` is one line, given once the output has its key. */
async function monad(args: string[], typed: Array<[seen: string, line: string]> = []) {
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd: bench.repo,
    env: { ...process.env, MONAD_HOME: bench.state, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const waiting = [...typed];
  const decoder = new TextDecoder();
  let stdout = "";
  let from = 0;
  for await (const chunk of proc.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    for (let next = waiting[0]; next !== undefined && stdout.indexOf(next[0], from) !== -1; next = waiting[0]) {
      from = stdout.indexOf(next[0], from) + next[0].length;
      waiting.shift();
      proc.stdin.write(`${next[1]}\n`);
      proc.stdin.flush();
    }
    if (waiting.length === 0) {
      proc.stdin.end();
    }
  }
  return { code: await proc.exited, stdout, stderr: await new Response(proc.stderr).text() };
}

test("a person picks Codex, says yes at the terminal, and a replay names Codex", async () => {
  bench.model.next.push(command(touch("made.txt")), patch("*** Add File: written.txt", "+hello"));
  const run = await monad(["run", "--backend", "codex-acp"], [["type a prompt", "make both"], ["[2]", "1"], ["[2]", "1"], ["\n> ", ""]]);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  const asked = withoutPowerShell(run.stdout.replaceAll(bench.repo, "<repo>"));
  expect(asked).toContain(
    [
      `permission requested: ${touch("made.txt")}`,
      "  tool: exec_command",
      "  folder: <repo>",
      "  reason: With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.",
      "  [1] Yes, proceed (allow_once)",
      "  [2] No, continue without running it (reject_once)",
    ].join("\n"),
  );
  expect(asked).toContain(
    [
      "permission requested: Add written.txt",
      `  ${join("<repo>", "written.txt")}`,
      "    + hello",
      "    + ",
      "  tool: apply_patch",
      "  folder: <repo>",
      "  [1] Yes, proceed (allow_once)",
      "  [2] No, and tell Codex what to do differently (reject_once)",
    ].join("\n"),
  );
  expect([existsSync(join(bench.repo, "made.txt")), readFileSync(join(bench.repo, "written.txt"), "utf8")]).toEqual([true, "hello\n"]);
  const id = /session: (\S+)/.exec(run.stdout)?.[1] as string;
  const attach = await monad(["attach", id, "-p", "and now"]);
  expect(attach.stdout).toMatch(/^\[replay\] you: make both\n/);
  expect(attach.stdout).toContain("[replay] codex: ");
  expect(attach.stdout).not.toMatch(/claude/i);
  expect([attach.code, attach.stderr]).toEqual([0, ""]);
  const mode = await monad(["attach", id, "--mode", "review"]);
  expect(mode.stderr).toContain("Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.");
  expect(mode.code).not.toBe(0);
});

test("nobody at the terminal: the no is Codex's, and the exit code says so", async () => {
  bench.model.next.push(command(touch("never.txt")));
  const run = await monad(["run", "--backend", "codex-acp", "-p", "make it"]);
  expect(run.code).toBe(4);
  const id = /session: (\S+)/.exec(run.stdout)?.[1];
  expect(withoutPowerShell(run.stderr)).toBe(`monad: nobody could answer, so this did not run: ${touch("never.txt")}. Answer in a terminal, or start it from the phone (monad attach ${id}).\n`);
  expect(existsSync(join(bench.repo, "never.txt"))).toBe(false);
});

test("an answer that fails says what Codex says, and never that something internal went wrong", async () => {
  bench.model.refuse = { status: 400, body: { error: { message: "This model is having a day off", type: "invalid_request_error" } } };
  try {
    const run = await monad(["run", "--backend", "codex-acp", "-p", "hello"]);
    expect(run.stdout).toContain("This model is having a day off");
    expect(run.stdout).toContain("\nerror: Codex could not finish this answer. What it says about it is above.\n");
    expect(run.stdout + run.stderr).not.toMatch(/internal error|claude/i);
    expect(run.code).toBe(1);
  } finally {
    bench.model.refuse = undefined;
  }
});

test("without a sign-in the start fails with the command that signs in, and not with Claude's", async () => {
  const signIn = join(bench.codexHome, "auth.json");
  const before = (await monad(["ls"])).stdout.split("\n").length;
  renameSync(signIn, join(bench.root, "kept"));
  try {
    expect(await monad(["run", "--backend", "codex-acp", "-p", "hello"])).toEqual({
      code: 1,
      stdout: "",
      stderr: "could not start the session: Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)\n",
    });
    // It was looked at before a session was made.
    expect((await monad(["ls"])).stdout.split("\n")).toHaveLength(before);
    const { stdout } = await monad(["harness"]);
    expect(stdout).toContain("\nCodex is not signed in. Run this in your terminal:\n  monad harness login codex\n");
  } finally {
    renameSync(join(bench.root, "kept"), signIn);
  }
});
