import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import {
  type ClientConnection,
  client,
  methods,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { deriveMountToken, SessionStore } from "@aaroncx/engine";
import { createHttpStream } from "@aaroncx/engine/transport";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/**
 * POST /v1/shutdown against the real monadd (src/main.ts under bun, the fake
 * ACP agent as the vendor). This is the graceful path on every OS: on
 * Windows a signal sent with process.kill is TerminateProcess, so the HTTP
 * route is the only way to reach it there, and `monad daemon stop` uses it
 * everywhere.
 */

const DAEMON_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url),
);

let home: string;
let port = 0;
let token = "";
let daemon: Subprocess<"ignore", "pipe", "pipe"> | undefined;
let sessionId = "";
const permissionRequests: RequestPermissionRequest[] = [];

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function postShutdown(authorization?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/shutdown`, {
    method: "POST",
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

async function sessionStatus(): Promise<string | undefined> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as { sessions: Array<{ id: string; status: string }> };
  return body.sessions.find((s) => s.id === sessionId)?.status;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-shutdown-"));
  daemon = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--foreground"], {
    env: {
      ...process.env,
      MONAD_HOME: home,
      MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}`,
      MONAD_OLLAMA_PORT: "1", // As in bootDaemon.
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitFor(() => existsSync(join(home, "monadd.json")), "monadd.json to appear");
  port = (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as { port: number }).port;
  token = readFileSync(join(home, "token"), "utf8").trim();

  // A client that takes the permission request and goes away without
  // answering, so the policy holds the request and the session sits in
  // waiting_for_permission when the shutdown arrives (the same path as the
  // dying client in integration.test.ts).
  const holder: ClientConnection = client({ name: "holder" })
    .onNotification(methods.client.session.update, () => {})
    .onRequest(methods.client.session.requestPermission, (ctx) => {
      permissionRequests.push(ctx.params);
      return new Promise<RequestPermissionResponse>(() => {});
    })
    .connect(
      createHttpStream(`http://127.0.0.1:${port}/acp`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
  await holder.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });
  sessionId = (await holder.agent.request(methods.agent.session.new, { cwd: home, mcpServers: [] }))
    .sessionId;
  const prompt = holder.agent
    .request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "perm please" }],
    })
    .catch(() => undefined);
  await waitFor(() => permissionRequests.length === 1, "the permission request to reach the holder");
  holder.close();
  await prompt;
  await waitFor(
    async () => (await sessionStatus()) === "waiting_for_permission",
    "the session to report waiting_for_permission",
  );
}, 30_000);

afterAll(async () => {
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGKILL");
    await daemon.exited;
  }
  await removeDir(home);
});

describe("POST /v1/shutdown", () => {
  test("refuses a request with no token", async () => {
    const response = await postShutdown();
    expect(response.status).toBe(401);
    expect(await sessionStatus()).toBe("waiting_for_permission");
  });

  test("refuses the session's mount token, which opens only that session's /mcp mount", async () => {
    const mountToken = deriveMountToken(token, sessionId);
    const refused = await postShutdown(`Bearer ${mountToken}`);
    expect(refused.status).toBe(401);
    // The token itself is good where it belongs, so the refusal above is
    // the route's daemon-token guard and not a malformed credential.
    const own = await fetch(`http://127.0.0.1:${port}/mcp/${sessionId}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mountToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(own.status).toBe(200);
    await own.text();
    expect(daemon?.exitCode).toBeNull();
    expect(await sessionStatus()).toBe("waiting_for_permission");
  });

  test(
    "with the daemon token answers 202, then shuts down gracefully and exits 0",
    async () => {
      const proc = daemon;
      if (!proc) {
        throw new Error("daemon not running");
      }
      const response = await postShutdown(`Bearer ${token}`);
      // The answer arrives before the shutdown closes the connection.
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ shuttingDown: true });

      await proc.exited;
      // The daemon's own words next to its exit code, for when it is not 0.
      expect({ exitCode: proc.exitCode, stderr: await new Response(proc.stderr).text() }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(existsSync(join(home, "monadd.json"))).toBe(false);
      expect(existsSync(join(home, "monadd.pid"))).toBe(false);
      expect(await new Response(proc.stdout).text()).toContain(
        "monadd: POST /v1/shutdown received, shutting down",
      );

      // The graceful path ran: the held request was resolved cancelled and
      // the session left idle, all in the closed store.
      const store = new SessionStore({ dbPath: join(home, "monad.db") });
      try {
        expect(store.get(sessionId)?.status).toBe("idle");
        const resolved = store.replayKinds(sessionId, ["permission_resolved"]);
        expect(resolved).toHaveLength(1);
        expect((resolved[0]?.payload as { outcome: unknown }).outcome).toEqual({
          outcome: "cancelled",
        });
      } finally {
        store.close();
      }
    },
    30_000,
  );
});
