import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootDaemon, type TestDaemon } from "../../daemon/test/helpers.ts";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/** The CLI as a user runs it, on a native session: the real monadd, and a fake OpenAI-compatible server. */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const fake = startFakeOpenAI();
let root: string;
let cwd: string;
let daemon: TestDaemon;
let sessionId = "";

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-native-cli-")));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  daemon = await bootDaemon(join(root, "home"));
}, 30_000);

afterAll(async () => {
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  fake.stop();
  await removeDir(root);
}, 30_000);

/** `typed` answers the first output that contains its key. Without any, stdin is empty. */
async function monad(args: string[], typed: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd,
    // A slow machine must not make the CLI start a monadd of its own, which would be on the user's port.
    env: { ...process.env, MONAD_HOME: daemon.home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const waiting = Object.entries(typed);
  let stdout = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    while (waiting[0] && stdout.includes(waiting[0][0])) {
      proc.stdin.write(`${waiting.shift()?.[1]}\n`);
      proc.stdin.flush();
    }
    if (waiting.length === 0 && Object.keys(typed).length > 0) {
      proc.stdin.end();
    }
  }
  return { code: await proc.exited, stdout, stderr: await new Response(proc.stderr).text() };
}

test("run --backend opens a native session, and attach replays it under its own label", async () => {
  const run = await monad(["run", "--backend", fake.backend, "-p", "hello"]);
  expect(run).toEqual({ code: 0, stdout: expect.stringMatching(/^session: \S+\necho: hello\n$/), stderr: "" });
  sessionId = /session: (\S+)/.exec(run.stdout)?.[1] as string;
  const attach = await monad(["attach", sessionId, "-p", "and now"]);
  expect(attach).toEqual({
    code: 0,
    stdout: "[replay] you: hello\n[replay] agent: echo: hello\n--- live ---\necho: and now\n",
    stderr: "",
  });
  const { stdout } = await monad(["daemon", "status"]);
  expect(stdout).toContain(`active backend: ${fake.backend} for session ${sessionId}\n`);
}, 30_000);

test("a permission question in the line loop is answered with a key, and the call runs", async () => {
  const { code, stdout } = await monad(["attach", sessionId], {
    "--- live ---": "perm please",
    "permission requested: Write held.txt\n  [1] Yes (allow_once)\n  [2] No (reject_once)\n": "1",
  });
  expect(stdout).toContain("chose: Yes\n");
  expect(stdout).toContain("permission outcome: allowed\n");
  expect(code).toBe(0);
  expect(existsSync(join(cwd, "held.txt"))).toBe(true);
}, 30_000);

test("a command cannot redraw the question about it, and a question nobody can answer is a no", async () => {
  const command = "echo one\n\u001b[1A\u001b[2Kecho two";
  const { code, stdout } = await monad(["run", "--backend", fake.backend, "-p", `shell ${command}`]);
  expect(stdout).toContain("permission requested: echo one\n    \\u{1b}[1A\\u{1b}[2Kecho two\n  [1] Yes (allow_once)\n");
  expect(stdout).not.toContain("\u001b");
  // The turn goes on: the model is told, and answers.
  expect(stdout).toContain("result: The permission request was cancelled; the call did not run.\n");
  expect(code).toBe(0);
}, 30_000);

test("a backend monad does not know is refused before anything starts, and one monadd refuses says why", async () => {
  const requests = fake.requests.length;
  const unknown = await monad(["run", "--backend", "native:gemini/x"]);
  expect(unknown).toEqual({
    code: 1,
    stdout: "",
    stderr:
      'monad: --backend: expected "claude-acp" or "native:<provider>/<model>[@<base url>]" (a base URL only for openai-compatible)\n',
  });
  expect((await monad(["run", "--backend"])).stderr).toStartWith("monad: --backend: expected");
  const attach = await monad(["attach", sessionId, "--backend", fake.backend]);
  expect([attach.code, attach.stderr]).toEqual([1, "monad: --backend applies to run only\n"]);
  const elsewhere = await monad(["run", "--backend", "native:openai-compatible/m@http://192.0.2.1/v1", "-p", "hello"]);
  expect(elsewhere.code).toBe(1);
  expect(elsewhere.stderr).toStartWith(
    "could not start the session: Invalid params: monadd sends native requests only to a loopback base URL or to ",
  );
  expect(fake.requests).toHaveLength(requests);
}, 30_000);
