import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { BACKEND_META_KEY, POLICY_META_KEY } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bootDaemon, connectClient, control, DAEMON_MAIN, initialize, type TestDaemon } from "./helpers.ts";

/** The policy that allows everything exists only inside `monad exec`. No session monadd serves can have it. */

const roots: string[] = [];
let daemon: TestDaemon | undefined;

afterEach(async () => {
  daemon?.proc.kill("SIGKILL");
  await daemon?.proc.exited;
  daemon = undefined;
  for (const root of roots.splice(0)) {
    await removeDir(root);
  }
});

function stateDir(): string {
  const root = mkdtempSync(join(tmpdir(), "monad-sandbox-"));
  roots.push(root);
  return join(root, "home");
}

test.each(["1", "0"])("monadd does not start with MONAD_SANDBOX=%s in its environment", async (value) => {
  const home = stateDir();
  // Not spawnSync with a timeout: on Windows the first such call came back after 6 ms, before the program ran.
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, DAEMON_MAIN, ...args], {
      env: { ...process.env, MONAD_HOME: home, MONAD_SANDBOX: value },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stop = setTimeout(() => proc.kill("SIGKILL"), 15_000); // One that does start would never end.
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(stop);
    return { exitCode, stderr };
  };
  expect(await run("--port", "0", "--foreground")).toEqual({
    exitCode: 2,
    stderr:
      "monadd: refusing to start: MONAD_SANDBOX is set. The sandbox policy runs only inside monad exec, never through the daemon.\n",
  });
  expect(existsSync(home)).toBe(false);
  expect((await run("--version")).exitCode).toBe(0);
}, 30_000);

test("session/new refuses any permission policy a client names, and stores nothing", async () => {
  daemon = await bootDaemon(stateDir());
  const client = connectClient(daemon, "client");
  await initialize(client);
  for (const policy of ["sandbox", "interactive", null]) {
    for (const backend of ["claude-acp", "native:openai-compatible/m@http://127.0.0.1:9/v1"]) {
      const error = await client.connection.agent
        .request(methods.agent.session.new, {
          cwd: process.cwd(),
          mcpServers: [],
          _meta: { [POLICY_META_KEY]: policy, [BACKEND_META_KEY]: backend },
        })
        .catch((reason) => reason);
      expect([policy, backend, error.code, error.message]).toEqual([
        policy,
        backend,
        -32602,
        expect.stringContaining("monadd does not take a permission policy from a client"),
      ]);
    }
  }
  expect(await control<{ sessions: unknown[] }>(daemon, "/v1/sessions")).toEqual({ sessions: [] });
}, 30_000);
