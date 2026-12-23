import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Subprocess } from "bun";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { HTTP_CLIENT_MODULE } from "@aaroncx/engine/transport";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/**
 * Decision record 0004's cross-runtime check, kept as a test: an ACP client
 * running under Node drives monadd, whose HTTP transport
 * (packages/engine/src/transport) is served by Bun, through initialize,
 * session/new and one prompt against the fake ACP agent, receives the
 * streamed updates, and closes. 0004 ran this once against the SDK's example
 * server, which SDK 2.x no longer publishes; monad's own transport is what
 * has to interoperate anyway. Skipped only when no node is installed.
 */

const DAEMON_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url),
);
const NODE_CLIENT = fileURLToPath(new URL("./fixtures/node-client.mjs", import.meta.url));

/** Short liveness window, so a client that vanished without DELETE shows up fast. */
const SSE_GRACE_MS = 250;
const REAPED_LOG = "vanished without DELETE";

const NODE = Bun.which("node") ?? Bun.which("node", { PATH: "/opt/homebrew/bin" });
if (!NODE) {
  console.warn(
    "node-client.test.ts: skipping the cross-runtime check, no node on PATH or in /opt/homebrew/bin",
  );
}

let home = "";
let cwd = "";
let port = 0;
let token = "";
let daemonOut = "";
let daemon: Subprocess<"ignore", "pipe", "pipe"> | undefined;
let nodeClient: Subprocess<"ignore", "pipe", "pipe"> | undefined;

async function waitFor(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

beforeAll(async () => {
  if (!NODE) {
    return;
  }
  home = mkdtempSync(join(tmpdir(), "monad-node-client-"));
  cwd = mkdtempSync(join(tmpdir(), "monad-node-client-cwd-"));
  daemon = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--foreground"], {
    env: {
      ...process.env,
      MONAD_HOME: home,
      MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}`,
      MONAD_SSE_GRACE_MS: String(SSE_GRACE_MS),
      MONAD_OLLAMA_PORT: "1", // As in bootDaemon.
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = daemon.stdout;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stdout) {
      daemonOut += decoder.decode(chunk);
    }
  })();
  await waitFor(() => existsSync(join(home, "monadd.json")), "monadd.json to appear");
  port = (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as { port: number }).port;
  token = readFileSync(join(home, "token"), "utf8").trim();
});

afterAll(async () => {
  for (const child of [nodeClient, daemon]) {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
  for (const dir of [home, cwd]) {
    if (dir) {
      await removeDir(dir);
    }
  }
});

interface NodeClientResult {
  runtime: { node: string; bun: string | null };
  protocolVersion: number;
  agentName?: string;
  sessionId: string;
  stopReason: string;
  updates: Array<{ sessionId: string; kind: string; text?: string }>;
}

describe.skipIf(!NODE)("a Node client against monadd served by Bun", () => {
  test(
    "initialize, session/new and one prompt stream the turn, then the client closes with DELETE",
    async () => {
      const child = Bun.spawn([NODE as string, NODE_CLIENT], {
        env: {
          ...process.env,
          MONAD_URL: `http://127.0.0.1:${port}`,
          MONAD_TOKEN: token,
          MONAD_CWD: cwd,
          MONAD_HTTP_CLIENT_MODULE: pathToFileURL(Bun.resolveSync(HTTP_CLIENT_MODULE, import.meta.dir))
            .href,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      nodeClient = child;
      // Node exits on its own once the connection's DELETE has been sent; a
      // client that hangs instead fails here on the test timeout.
      const [exitCode, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exitCode !== 0) {
        throw new Error(`the node client exited with ${exitCode}: ${err}`);
      }
      const result = JSON.parse(out.trim().split("\n").at(-1) ?? "") as NodeClientResult;

      // It really ran under Node.
      expect(result.runtime.bun).toBeNull();
      expect(result.runtime.node).toMatch(/^\d+\.\d+\.\d+/);

      expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(result.agentName).toBe("monadd");
      expect(result.stopReason).toBe("end_turn");
      expect(result.updates.map((u) => u.kind)).toEqual([
        "available_commands_update",
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
      ]);
      expect(result.updates.every((u) => u.sessionId === result.sessionId)).toBe(true);
      expect(result.updates[1]?.text).toBe("echo: hello from node");

      // The session the Node client made lives on in the daemon, idle.
      const listed = (await (
        await fetch(`http://127.0.0.1:${port}/v1/sessions`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { sessions: Array<{ id: string; status: string }> };
      expect(listed.sessions.find((s) => s.id === result.sessionId)?.status).toBe("idle");

      // The close was a graceful DELETE: a connection that only lost its SSE
      // sockets would be reaped, and logged, once the grace window ran out.
      await new Promise((resolve) => setTimeout(resolve, SSE_GRACE_MS * 4));
      expect(daemonOut).toContain("listening on");
      expect(daemonOut).not.toContain(REAPED_LOG);
    },
    30_000,
  );
});
