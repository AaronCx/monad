import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { methods, PROTOCOL_VERSION, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { MODEL_META_KEY, REPLAY_COUNT_META_KEY, SESSION_STATUS_META_KEY } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { connectClient, initialize, type TestClient, updateKinds, waitFor } from "./helpers.ts";

/**
 * Boots the real monadd (src/main.ts under bun) on a random port with the
 * fake ACP agent as the backend (MONAD_BACKEND_CMD), then drives it over the
 * HTTP transport exactly like the CLI does: one createHttpStream connection
 * per client. No Claude auth anywhere.
 */

const DAEMON_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url),
);

let home: string;
let port = 0;
let token = "";
let daemon: Subprocess<"ignore", "pipe", "pipe"> | undefined;

const makeClient = (name: string, permissionAnswer?: RequestPermissionResponse): TestClient =>
  connectClient({ port, token }, name, permissionAnswer);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-it-"));
  daemon = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--foreground"], {
    env: {
      ...process.env,
      MONAD_HOME: home,
      MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}`,
      // Short SSE liveness grace window so the SIGKILL test below detects
      // abrupt client death fast; irrelevant to gracefully closing clients.
      MONAD_SSE_GRACE_MS: "250",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitFor(() => existsSync(join(home, "monadd.json")), "monadd.json to appear");
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as { port: number };
  port = info.port;
  token = readFileSync(join(home, "token"), "utf8").trim();
  expect(port).toBeGreaterThan(0);
  expect(token).toHaveLength(64);
});

afterAll(async () => {
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGKILL");
    await daemon.exited;
  }
  await removeDir(home);
});

describe("monadd over the HTTP transport", () => {
  let sessionId = "";
  let clientA: TestClient;
  let clientB: TestClient;

  test(
    "initialize advertises the M1 agent capability shape",
    async () => {
      clientA = makeClient("client-a", {
        outcome: { outcome: "selected", optionId: "allow" },
      });
      const init = await initialize(clientA);
      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.sessionCapabilities?.list).toEqual({});
      expect(init.agentInfo?.name).toBe("monadd");
    },
    30_000,
  );

  test(
    "session/new plus prompt streams the turn to the creating client",
    async () => {
      const created = await clientA.connection.agent.request(methods.agent.session.new, {
        cwd: home,
        mcpServers: [],
      });
      sessionId = created.sessionId;
      // monad's own id, not the vendor's.
      expect(sessionId.startsWith("fake-vendor-")).toBe(false);

      const response = await clientA.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "hello" }],
      });
      expect(response.stopReason).toBe("end_turn");
      // Trailing updates can arrive after the prompt response resolves (the
      // response and the updates ride the same SSE mailbox but the fan-out
      // chain is asynchronous); wait instead of asserting immediately.
      await waitFor(() => clientA.updates.length >= 4, "client A turn updates");
      expect(updateKinds(clientA)).toEqual([
        "available_commands_update",
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
      ]);
      for (const update of clientA.updates) {
        expect(update.sessionId).toBe(sessionId);
      }
    },
    30_000,
  );

  test(
    "session/load from a second client replays identical history",
    async () => {
      clientB = makeClient("client-b");
      await initialize(clientB);
      const loaded = await clientB.connection.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: home,
        mcpServers: [],
      });
      const replayCount = (loaded._meta as Record<string, unknown>)[REPLAY_COUNT_META_KEY];
      // 4 stored updates plus the prompt replayed as one user_message_chunk.
      expect(replayCount).toBe(5);
      await waitFor(() => clientB.updates.length >= 5, "client B replay");
      expect(updateKinds(clientB)).toEqual([
        "available_commands_update",
        "user_message_chunk",
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
      ]);
      // The prompt replay carries the original text.
      expect(clientB.updates[1]?.update).toMatchObject({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "hello" },
      });
      // Update events are verbatim: strip the injected user chunk and the
      // remaining notifications must equal what client A saw live.
      const replayedUpdates = clientB.updates.filter(
        (u) => u.update.sessionUpdate !== "user_message_chunk",
      );
      expect(replayedUpdates).toEqual(clientA.updates);
    },
    30_000,
  );

  test(
    "both clients receive the next live turn",
    async () => {
      const aBefore = clientA.updates.length;
      const bBefore = clientB.updates.length;
      const response = await clientA.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "again" }],
      });
      expect(response.stopReason).toBe("end_turn");
      await waitFor(() => clientA.updates.length >= aBefore + 3, "client A live updates");
      await waitFor(() => clientB.updates.length >= bBefore + 4, "client B live updates");
      // The prompting client gets the turn's updates but not its own echo.
      expect(updateKinds(clientA).slice(aBefore)).toEqual([
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
      ]);
      // The attached client additionally sees the peer's prompt.
      expect(updateKinds(clientB).slice(bBefore)).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
      ]);
      expect(clientB.updates[bBefore]?.update).toMatchObject({
        content: { type: "text", text: "again" },
      });
    },
    30_000,
  );

  test(
    "permission requests route to the most recently active client",
    async () => {
      const bBefore = clientB.updates.length;
      const response = await clientA.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "perm please" }],
      });
      expect(response.stopReason).toBe("end_turn");
      expect(clientA.permissionRequests).toHaveLength(1);
      expect(clientB.permissionRequests).toHaveLength(0);
      await waitFor(
        () =>
          clientB.updates.some(
            (u) =>
              u.update.sessionUpdate === "agent_message_chunk" &&
              u.update.content.type === "text" &&
              u.update.content.text === "permission outcome: allow",
          ),
        "permission outcome fan-out to client B",
      );
      expect(clientB.updates.length).toBeGreaterThan(bBefore);
    },
    30_000,
  );

  test(
    "a command that acts without a question is refused with the reason, and the agent does not get it",
    async () => {
      const before = clientA.updates.length;
      const prompt = [{ type: "text" as const, text: "/plugin install x" }];
      await expect(clientA.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt })).rejects.toThrow(
        "This command works only in Claude's own terminal.",
      );
      expect(clientA.updates).toHaveLength(before);
    },
    30_000,
  );

  test(
    "control API serves sessions and status behind the bearer token",
    async () => {
      const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/sessions`);
      expect(unauthorized.status).toBe(401);

      const headers = { Authorization: `Bearer ${token}` };
      const sessions = (await (
        await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers })
      ).json()) as { sessions: Array<{ id: string; status: string; cwd: string }> };
      expect(sessions.sessions).toHaveLength(1);
      expect(sessions.sessions[0]?.id).toBe(sessionId);
      expect(sessions.sessions[0]?.status).toBe("idle");
      expect(sessions.sessions[0]?.cwd).toBe(home);

      const status = (await (
        await fetch(`http://127.0.0.1:${port}/v1/status`, { headers })
      ).json()) as { version: string; activeBackends: Array<{ sessionId: string; backend: string }> };
      expect(status.activeBackends).toEqual([{ sessionId, backend: "claude-acp" }]);
    },
    30_000,
  );

  test(
    "session/list over ACP carries the status extension meta",
    async () => {
      const list = await clientB.connection.agent.request(methods.agent.session.list, {});
      expect(list.sessions).toHaveLength(1);
      expect(list.sessions[0]?.sessionId).toBe(sessionId);
      expect(list.sessions[0]?.cwd).toBe(home);
      expect(list.sessions[0]?._meta?.[SESSION_STATUS_META_KEY]).toBe("idle");
      // monad Link: the title is derived from the first prompt ("hello").
      expect(list.sessions[0]?.title).toBe("hello");
    },
    30_000,
  );

  test(
    "a model that Claude does not offer leaves no session that waits, which every phone would show",
    async () => {
      const mistyped = { cwd: home, mcpServers: [], _meta: { [MODEL_META_KEY]: "opuss" } };
      const refused = await clientA.connection.agent.request(methods.agent.session.new, mistyped).catch((error) => error.data?.details);
      expect(refused).toStartWith('the vendor does not offer model "opuss" (offered: ');
      const { sessions } = await clientB.connection.agent.request(methods.agent.session.list, {});
      expect(sessions.map(({ sessionId: id, _meta }) => [id === sessionId, _meta?.[SESSION_STATUS_META_KEY]]).toSorted()).toEqual([
        [false, "closed"],
        [true, "idle"],
      ]);
    },
    30_000,
  );

  /** A session with nobody attached, so that a question whose client dies has nobody else to go to. */
  const unattended = async () => {
    const creator = makeClient("creator");
    await initialize(creator);
    const created = await creator.connection.agent.request(methods.agent.session.new, { cwd: home, mcpServers: [] });
    creator.connection.close();
    return created.sessionId;
  };

  test(
    "a client dying mid-permission holds the request for the next attacher",
    async () => {
      // The acceptance-run regression: close every answering client while
      // the agent is asking, then confirm ls shows waiting_for_permission
      // and a fresh attach is immediately asked and can finish the turn.
      // A session of its own: in the shared one, client-a is still attached
      // and would be asked next.
      const sessionId = await unattended();
      const dying = makeClient("dying");
      dying.holdPermissions = true;
      await initialize(dying);
      await dying.connection.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: home,
        mcpServers: [],
      });
      const inFlight = dying.connection.agent
        .request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "perm again" }],
        })
        .catch(() => undefined);
      await waitFor(() => dying.permissionRequests.length === 1, "permission reaches the dying client");
      dying.connection.close();
      await inFlight;

      const headers = { Authorization: `Bearer ${token}` };
      await waitFor(async () => {
        const body = (await (
          await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers })
        ).json()) as { sessions: Array<{ id: string; status: string }> };
        return body.sessions.find(({ id }) => id === sessionId)?.status === "waiting_for_permission";
      }, "session to report waiting_for_permission");

      const rescuer = makeClient("rescuer", {
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
      await initialize(rescuer);
      await rescuer.connection.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: home,
        mcpServers: [],
      });
      await waitFor(() => rescuer.permissionRequests.length === 1, "pending request re-delivered on attach");
      await waitFor(async () => {
        const body = (await (
          await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers })
        ).json()) as { sessions: Array<{ id: string; status: string }> };
        return body.sessions.find(({ id }) => id === sessionId)?.status === "idle";
      }, "turn to finish after the rescuer answers");
      await waitFor(
        () =>
          rescuer.updates.some(
            (u) =>
              u.update.sessionUpdate === "agent_message_chunk" &&
              u.update.content.type === "text" &&
              u.update.content.text === "permission outcome: allow_once",
          ),
        "post-permission outcome reaches the rescuer",
      );
      rescuer.connection.close();
    },
    30_000,
  );

  test(
    "a SIGKILLed client (socket death, no DELETE) frees the held permission",
    async () => {
      // The graceful-death test above rides the client's HTTP DELETE. A
      // SIGKILL sends no DELETE: only the SSE/TCP sockets die, which the
      // SDK's AcpServer never treats as connection death. The transport's
      // liveness reaper must notice and run the DELETE teardown itself.
      const sessionId = await unattended();
      const fixture = fileURLToPath(new URL("./fixtures/doomed-client.ts", import.meta.url));
      const doomed = Bun.spawn([process.execPath, fixture], {
        env: {
          ...process.env,
          MONAD_PORT: String(port),
          MONAD_TOKEN: token,
          MONAD_SESSION: sessionId,
          MONAD_CWD: home,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let out = "";
      const pump = (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of doomed.stdout) {
          out += decoder.decode(chunk, { stream: true });
        }
      })().catch(() => {});
      await waitFor(() => out.includes("PERMISSION_DELIVERED"), "permission to reach the doomed client");

      // Real abrupt death: no connection.close(), no DELETE, just SIGKILL.
      doomed.kill("SIGKILL");
      await doomed.exited;
      await pump;

      const headers = { Authorization: `Bearer ${token}` };
      await waitFor(
        async () => {
          const body = (await (
            await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers })
          ).json()) as { sessions: Array<{ id: string; status: string }> };
          return body.sessions.find(({ id }) => id === sessionId)?.status === "waiting_for_permission";
        },
        "session to report waiting_for_permission after SIGKILL",
        10_000,
      );

      const rescuer = makeClient("rescuer-after-sigkill", {
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
      await initialize(rescuer);
      const loaded = await rescuer.connection.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: home,
        mcpServers: [],
      });
      const replayCount = (loaded._meta as Record<string, unknown>)[
        REPLAY_COUNT_META_KEY
      ] as number;
      await waitFor(
        () => rescuer.permissionRequests.length === 1,
        "held request re-delivered to the rescuer after SIGKILL",
      );
      await waitFor(async () => {
        const body = (await (
          await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers })
        ).json()) as { sessions: Array<{ id: string; status: string }> };
        return body.sessions.find(({ id }) => id === sessionId)?.status === "idle";
      }, "turn to finish after the rescuer answers");
      // The live outcome must land after the replayed history (an earlier
      // test also logged an allow_once outcome, so slice past the replay).
      await waitFor(
        () =>
          rescuer.updates
            .slice(replayCount)
            .some(
              (u) =>
                u.update.sessionUpdate === "agent_message_chunk" &&
                u.update.content.type === "text" &&
                u.update.content.text === "permission outcome: allow_once",
            ),
        "post-permission outcome fan-out reaches the rescuer",
      );
      rescuer.connection.close();
    },
    30_000,
  );

  // POSIX only: on Windows process.kill(pid, "SIGTERM") is TerminateProcess,
  // which ends monadd at once with exit code 1 and never reaches a handler,
  // so there is no graceful path for a signal to take there. The same
  // shutdown, reached over HTTP, runs on every OS in shutdown.test.ts, and
  // that is the path `monad daemon stop` takes.
  test.skipIf(process.platform === "win32")(
    "SIGTERM shuts down cleanly and removes the discovery files",
    async () => {
      const proc = daemon;
      if (!proc) {
        throw new Error("daemon not running");
      }
      proc.kill("SIGTERM");
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      expect(existsSync(join(home, "monadd.json"))).toBe(false);
      expect(existsSync(join(home, "monadd.pid"))).toBe(false);
    },
    30_000,
  );
});
