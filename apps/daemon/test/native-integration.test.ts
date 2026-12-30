import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { SessionStore } from "@aaroncx/engine";
import {
  BACKEND_META_KEY,
  type EventRecord,
  REPLAY_COUNT_META_KEY,
  SESSION_STATUS_META_KEY,
  type SessionRecord,
} from "@aaroncx/protocol";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import {
  bootDaemon,
  connectClient,
  control,
  DAEMON_MAIN,
  initialize,
  type TestClient,
  type TestDaemon,
  updateKinds,
  waitFor,
} from "./helpers.ts";

/**
 * The real monadd serving native sessions, with a fake OpenAI-compatible server as the model. The first part
 * is integration.test.ts with a native session in place of a vendor one: what a client sees of attach, detach,
 * restart and a held permission request must not depend on which of the two serves the session.
 */

const FAKE_AGENT = fileURLToPath(
  new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url),
);

const answer = (optionId: string): RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } });
const ALLOW = answer("allow-once");

const roots: string[] = [];
const daemons: TestDaemon[] = [];
const fake = startFakeOpenAI();

/** A state directory, and a session directory beside it: native tools do not touch the former. */
function makeDirs() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-native-it-")));
  roots.push(root);
  const [home, cwd] = [join(root, "home"), join(root, "repo")];
  mkdirSync(cwd);
  writeFileSync(join(cwd, "README.md"), "a fake project\n");
  return { home, cwd };
}

async function boot(home: string, env: Record<string, string> = {}): Promise<TestDaemon> {
  const daemon = await bootDaemon(home, { ANTHROPIC_API_KEY: "", MONAD_IT_CANARY: "seen", ...env });
  daemons.push(daemon);
  return daemon;
}

/** The shutdown of `monad daemon stop`, which works on every OS. `printed` is all that monadd's own log may have. */
async function shutDown(daemon: TestDaemon, printed = ""): Promise<void> {
  await control(daemon, "/v1/shutdown", "POST");
  await daemon.proc.exited;
  expect([daemon.proc.exitCode, await new Response(daemon.proc.stderr).text()]).toEqual([0, printed]);
}

/** A session's record and log, read once the daemon is gone. */
function stored(home: string, id: string): { record: SessionRecord | undefined; events: EventRecord[] } {
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  try {
    return { record: store.get(id), events: store.replay(id) };
  } finally {
    store.close();
  }
}

async function connect(daemon: TestDaemon, name: string, permissionAnswer?: TestClient["permissionAnswer"]) {
  const client = connectClient(daemon, name, permissionAnswer);
  await initialize(client);
  return client;
}

const newSession = ({ connection }: TestClient, cwd: string, backend: unknown, more = {}) =>
  connection.agent.request(methods.agent.session.new, {
    cwd,
    mcpServers: [],
    _meta: { [BACKEND_META_KEY]: backend, ...more },
  });

async function load({ connection }: TestClient, sessionId: string, cwd: string): Promise<number> {
  const loaded = await connection.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: [] });
  return loaded._meta?.[REPLAY_COUNT_META_KEY] as number;
}

const prompt = ({ connection }: TestClient, sessionId: string, text: string) =>
  connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

/**
 * All agent text a client got from its `from`-th update on. After a turn someone else started, it may still be
 * getting that turn's updates, so compare only the end.
 */
const said = ({ updates }: TestClient, from = 0): string =>
  updates
    .slice(from)
    .map(({ update }) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : "",
    )
    .join("");

const sessionsOf = async (daemon: TestDaemon) =>
  (await control<{ sessions: SessionRecord[] }>(daemon, "/v1/sessions")).sessions;
const statusOf = async (daemon: TestDaemon, id: string) =>
  (await sessionsOf(daemon)).find((session) => session.id === id)?.status;

afterAll(async () => {
  for (const { proc } of daemons) {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
  fake.stop();
  for (const root of roots) {
    await removeDir(root);
  }
}, 30_000);

test("monadd says at its start what is wrong with providers.json, which a phone's list of models does not", async () => {
  const words = async (config: object) => {
    const { home } = makeDirs();
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
    const daemon = await boot(home);
    await control(daemon, "/v1/shutdown", "POST");
    return (await new Response(daemon.proc.stderr).text()).replaceAll(join(home, "providers.json"), "FILE");
  };
  const providers = { "openai-compatible": { baseURL: "http://127.0.0.1:9/v1" } };
  expect(await words({ providers, models: { "openai-compatible/m": { providerOptions: { max_tokens: 5 } }, "openai-compatible/n": {} } })).toBe(
    "monadd: FILE has settings monad does not understand: models.<name>.providerOptions.max_tokens (use the model's maxOutputTokens). " +
      "Until it is corrected no native session starts, and a phone is offered no native model.\n",
  );
  expect(await words({ providers, models: { "anthropic/m": { providerOptions: { inference_geo: "us" } }, "openai-compatible/n": {} } })).toMatch(
    /^monadd: FILE: the anthropic provider leaves out 1 of its model's providerOptions: it takes only [\w, ]*inferenceGeo[\w, ]*\n$/,
  );
}, 30_000);

describe("a native session over the HTTP transport", () => {
  let daemon: TestDaemon;
  let home: string;
  let cwd: string;
  let sessionId = "";
  let clientA: TestClient;
  let clientB: TestClient;

  beforeAll(async () => {
    ({ home, cwd } = makeDirs());
    daemon = await boot(home);
    clientA = await connect(daemon, "client-a", ALLOW);
    clientB = await connect(daemon, "client-b");
  }, 30_000);

  test("session/new plus a prompt streams the turn to the creating client", async () => {
    ({ sessionId } = await newSession(clientA, cwd, fake.backend));
    const response = await prompt(clientA, sessionId, "hello");
    expect(response.stopReason).toBe("end_turn");
    expect((response as { usage?: object }).usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    await waitFor(() => clientA.updates.length >= 3, "client A turn updates");
    expect(updateKinds(clientA)).toEqual(["agent_message_chunk", "agent_message_chunk", "usage_update"]);
    expect(said(clientA)).toBe("echo: hello");
    expect(new Set(clientA.updates.map((update) => update.sessionId))).toEqual(new Set([sessionId]));
    expect(fake.requests).toMatchObject([{ path: "/v1/chat/completions", model: "fake", authorization: null }]);
  }, 30_000);

  test("session/load from a second client replays identical history", async () => {
    // Three stored updates, and the prompt as one user_message_chunk.
    expect(await load(clientB, sessionId, cwd)).toBe(4);
    await waitFor(() => clientB.updates.length >= 4, "client B replay");
    expect(clientB.updates[0]?.update).toMatchObject({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    });
    expect(clientB.updates.slice(1)).toEqual(clientA.updates);
  }, 30_000);

  test("both clients receive the next live turn, and the peer its prompt", async () => {
    const [a, b] = [clientA.updates.length, clientB.updates.length];
    await prompt(clientA, sessionId, "again");
    await waitFor(() => clientB.updates.length >= b + 4, "client B live updates");
    expect(updateKinds(clientA).slice(a)).toEqual(["agent_message_chunk", "agent_message_chunk", "usage_update"]);
    expect(clientB.updates[b]?.update).toMatchObject({ content: { type: "text", text: "again" } });
    expect(clientB.updates.slice(b + 1)).toEqual(clientA.updates.slice(a));
  }, 30_000);

  test("permission requests route to the most recently active client", async () => {
    const b = clientB.updates.length;
    expect((await prompt(clientA, sessionId, "perm please")).stopReason).toBe("end_turn");
    expect(clientA.permissionRequests).toMatchObject([
      { sessionId, toolCall: { name: "write_file", kind: "edit", title: "Write held.txt" } },
    ]);
    expect(clientB.permissionRequests).toEqual([]);
    expect(readFileSync(join(cwd, "held.txt"), "utf8")).toBe("held");
    await waitFor(() => said(clientB, b).endsWith("permission outcome: allowed"), "the outcome to reach client B");
  }, 30_000);

  test("the control API and session/list name the session as any other, with the native id as its label", async () => {
    expect(await sessionsOf(daemon)).toMatchObject([{ id: sessionId, status: "idle", cwd, backend: fake.backend }]);
    const status = await control<{ activeBackends: object[] }>(daemon, "/v1/status");
    expect(status.activeBackends).toEqual([{ sessionId, backend: fake.backend }]);
    const { sessions } = await clientB.connection.agent.request(methods.agent.session.list, {});
    expect(sessions).toMatchObject([{ sessionId, cwd, _meta: { [SESSION_STATUS_META_KEY]: "idle" } }]);
  }, 30_000);

  /** A session with nobody attached, so that a question whose client dies has nobody else to go to. */
  const unattended = async () => {
    const creator = await connect(daemon, "creator");
    const { sessionId: id } = await newSession(creator, cwd, fake.backend);
    creator.connection.close();
    return id;
  };

  test("a client dying mid-permission hands the request to one that is attached already", async () => {
    const before = clientA.permissionRequests.length;
    const dying = await connect(daemon, "dying-beside-others");
    dying.holdPermissions = true;
    await load(dying, sessionId, cwd);
    const inFlight = prompt(dying, sessionId, "perm handed on").catch(() => undefined);
    await waitFor(() => dying.permissionRequests.length === 1, "permission reaches the dying client");
    dying.connection.close();
    await inFlight;
    // client-b cannot answer and passes it on; client-a answers.
    await waitFor(() => clientA.permissionRequests.length === before + 1, "the request to reach client-a");
    expect(clientA.permissionRequests.at(-1)).toEqual(dying.permissionRequests[0] as never);
    await waitFor(async () => (await statusOf(daemon, sessionId)) === "idle", "the turn to finish");
  }, 30_000);

  test("a client dying mid-permission holds the request for the next attacher", async () => {
    rmSync(join(cwd, "held.txt"));
    const sessionId = await unattended();
    const dying = await connect(daemon, "dying");
    dying.holdPermissions = true;
    await load(dying, sessionId, cwd);
    const inFlight = prompt(dying, sessionId, "perm again").catch(() => undefined);
    await waitFor(() => dying.permissionRequests.length === 1, "permission reaches the dying client");
    dying.connection.close();
    await inFlight;
    await waitFor(async () => (await statusOf(daemon, sessionId)) === "waiting_for_permission", "the hold");
    expect(existsSync(join(cwd, "held.txt"))).toBe(false);

    const rescuer = await connect(daemon, "rescuer", ALLOW);
    const replayed = await load(rescuer, sessionId, cwd);
    await waitFor(() => rescuer.permissionRequests.length === 1, "the held request to be delivered again");
    expect(rescuer.permissionRequests).toEqual(dying.permissionRequests);
    await waitFor(async () => (await statusOf(daemon, sessionId)) === "idle", "the turn to finish");
    await waitFor(() => said(rescuer, replayed) === "permission outcome: allowed", "the outcome");
    expect(existsSync(join(cwd, "held.txt"))).toBe(true);
    rescuer.connection.close();
  }, 30_000);

  test("a SIGKILLed client (socket death, no DELETE) frees the held permission", async () => {
    const sessionId = await unattended();
    const doomed = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "doomed-client.ts")], {
      env: {
        ...process.env,
        MONAD_PORT: String(daemon.port),
        MONAD_TOKEN: daemon.token,
        MONAD_SESSION: sessionId,
        MONAD_CWD: cwd,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    let out = "";
    const decoder = new TextDecoder();
    for await (const chunk of doomed.stdout) {
      out += decoder.decode(chunk, { stream: true });
      if (out.includes("PERMISSION_DELIVERED")) {
        break;
      }
    }
    doomed.kill("SIGKILL");
    await doomed.exited;
    await waitFor(async () => (await statusOf(daemon, sessionId)) === "waiting_for_permission", "the hold");

    const rescuer = await connect(daemon, "rescuer-after-sigkill", answer("reject"));
    const replayed = await load(rescuer, sessionId, cwd);
    await waitFor(() => said(rescuer, replayed) === "permission outcome: denied", "the outcome");
    expect(rescuer.permissionRequests).toHaveLength(1);
    expect(await statusOf(daemon, sessionId)).toBe("idle");
    rescuer.connection.close();
  }, 30_000);

  test("a turn goes on without the client that started it, and any other client can cancel it", async () => {
    const leaving = await connect(daemon, "leaving");
    const before = await load(leaving, sessionId, cwd);
    const inFlight = prompt(leaving, sessionId, "stall").catch(() => undefined);
    await waitFor(() => said(leaving, before) === "one moment", "the turn to start");
    leaving.connection.close();
    await inFlight;

    const other = await connect(daemon, "other");
    await load(other, sessionId, cwd);
    expect(await statusOf(daemon, sessionId)).toBe("running");
    expect(await prompt(other, sessionId, "hello").catch((error) => error.code)).toBe(-32001);
    expect(fake.requests.at(-1)?.aborted).toBe(false);
    await other.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    await waitFor(() => fake.requests.at(-1)?.aborted === true, "the model server to see the request end");
    await waitFor(async () => (await statusOf(daemon, sessionId)) === "idle", "the turn to end");
    expect((await prompt(other, sessionId, "hello")).stopReason).toBe("end_turn");
    other.connection.close();
  }, 30_000);

  test("a cancel while a client is being asked ends the turn, and its late answer runs nothing", async () => {
    rmSync(join(cwd, "held.txt"));
    const late = Promise.withResolvers<RequestPermissionResponse>();
    const asked = await connect(daemon, "asked", late.promise);
    await load(asked, sessionId, cwd);
    const turn = prompt(asked, sessionId, "perm once more");
    await waitFor(() => asked.permissionRequests.length === 1, "the question");
    await clientB.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect((await turn).stopReason).toBe("cancelled");
    late.resolve(ALLOW);
    expect((await prompt(asked, sessionId, "hello")).stopReason).toBe("end_turn");
    expect(existsSync(join(cwd, "held.txt"))).toBe(false);
    asked.connection.close();
  }, 30_000);

  test("reads in the session directory and the monad-checks tools ask nobody", async () => {
    const asked = clientA.permissionRequests.length;
    let from = clientA.updates.length;
    await prompt(clientA, sessionId, "read it");
    await waitFor(() => said(clientA, from).endsWith("result: 1\ta fake project"), "the file's text");
    from = clientA.updates.length;
    await prompt(clientA, sessionId, "checks please");
    // Served by the daemon's own mount for this session.
    await waitFor(() => said(clientA, from).endsWith("result: | check | status | findings |"), "the checks' result");
    expect(clientA.permissionRequests).toHaveLength(asked);
  }, 30_000);

  test("a command does not see the environment monadd was started with", async () => {
    const from = clientA.updates.length;
    await prompt(clientA, sessionId, 'shell echo "[$MONAD_IT_CANARY]"');
    await waitFor(() => said(clientA, from).includes("result: "), "the command's output");
    expect(said(clientA, from)).toEndWith("result: []");
  }, 30_000);

  test("a mode switch decides the next call, with the backend left running", async () => {
    const setMode = (mode: string) =>
      fetch(`http://127.0.0.1:${daemon.port}/v1/sessions/${sessionId}/mode`, {
        method: "POST",
        headers: { Authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
    const asked = clientA.permissionRequests.length;
    expect((await setMode("review")).status).toBe(200);
    let from = clientA.updates.length;
    await prompt(clientA, sessionId, "perm in review");
    await waitFor(() => said(clientA, from).endsWith("permission outcome: denied"), "the review policy's answer");
    expect((await setMode("fix")).status).toBe(200);
    from = clientA.updates.length;
    await prompt(clientA, sessionId, "perm in fix");
    await waitFor(() => said(clientA, from).endsWith("permission outcome: allowed"), "the fix policy's answer");
    expect(clientA.permissionRequests).toHaveLength(asked);
    expect((await setMode("interactive")).status).toBe(200);
  }, 30_000);

  test("session/new refuses an id or a base URL monadd does not serve, and stores nothing", async () => {
    const before = [(await sessionsOf(daemon)).length, fake.requests.length];
    const providers = join(home, "providers.json");
    const refusal = (backend: unknown) =>
      newSession(clientA, cwd, backend).then(
        () => "created",
        ({ code, message, data }) => [code, data?.details ?? message],
      );
    const elsewhere = "native:openai-compatible/m@http://192.0.2.1/v1";
    const grammar =
      'Invalid params: _meta["monad.sh/backend"]: expected "claude-acp", "codex-acp", "opencode-acp", "claude-local:<provider>/<model>" or "native:<provider>/<model>[@<base url>]" (a base URL only for openai-compatible)';
    const onlyLocal = `Invalid params: monadd sends native requests only to a loopback base URL or to providers["openai-compatible"].baseURL in ${providers}`;

    expect(await refusal("native:Gemini/x")).toEqual([-32602, grammar]);
    expect(await refusal(`${fake.backend}?key=x`)).toEqual([-32602, grammar]);
    expect(await refusal("native:openai/x@http://127.0.0.1:9/v1")).toEqual([-32602, grammar]);
    expect(await refusal("native:openai-compatible/m@http://127.0.0.1:9")).toEqual([
      -32602,
      `${grammar}; write the base URL as http://127.0.0.1:9/`,
    ]);
    expect(await refusal(null)).toEqual([-32602, expect.stringContaining('_meta["monad.sh/backend"]')]);
    expect(await refusal(elsewhere)).toEqual([-32602, onlyLocal]);
    writeFileSync(providers, "{ not json", { mode: 0o600 });
    expect(await refusal(fake.backend)).toEqual([-32603, `${providers} is not valid JSON`]);
    expect([(await sessionsOf(daemon)).length, fake.requests.length]).toEqual(before);

    // The same host is fine once the user has configured it. Nothing is sent there before a prompt.
    const config = { providers: { "openai-compatible": { baseURL: "http://192.0.2.1/v1" } } };
    writeFileSync(providers, JSON.stringify(config), { mode: 0o600 });
    expect(await refusal(elsewhere)).toBe("created");
    // Until it no longer is: a backend that starts later is held to what the file says then.
    rmSync(providers);
  }, 30_000);

  test("a session whose backend cannot start says why, as a vendor session does", async () => {
    const error = await newSession(clientA, cwd, "native:anthropic/some-model").catch((reason) => reason);
    expect([error.code, error.data.details]).toEqual([
      -32603,
      expect.stringMatching(/^native:anthropic needs an API key: set ANTHROPIC_API_KEY .*never uses a Claude/),
    ]);
  }, 30_000);

  test("a graceful stop in the middle of a turn keeps its last updates, and the next daemon has the history", async () => {
    const before = clientA.updates.length;
    const turn = prompt(clientA, sessionId, "stall").catch(() => undefined);
    await waitFor(() => said(clientA, before).endsWith("one moment"), "the turn to start");
    // The reason of the start above that failed: the session's log has a sentence without the file's path.
    await shutDown(daemon, expect.stringMatching(/^monadd: session \S+ does not run: native:anthropic needs an API key.*\n$/));
    await turn;
    const { record, events } = stored(home, sessionId);
    expect(record?.status).toBe("idle");
    expect(events.at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "cancelled" } });
    // Nobody was asked about the read and the checks, and the log says who allowed them.
    const answers = events.filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload);
    const byPolicy = answers.filter((each) => (each as { by: string }).by === "policy:interactive");
    expect(byPolicy).toMatchObject([{ optionId: "allow-once" }, { optionId: "allow-once" }]);

    daemon = await boot(home);
    const next = await connect(daemon, "after-restart", ALLOW);
    await load(next, sessionId, cwd);
    await prompt(next, sessionId, "hello");
    const { messages } = fake.requests.at(-1) ?? { messages: [] };
    expect(messages.slice(1, 4)).toMatchObject([
      { role: "user", content: "hello" },
      { role: "assistant", content: "echo: hello" },
      { role: "user", content: "again" },
    ]);
    expect(messages.slice(-3)).toMatchObject([
      { role: "user", content: "stall" },
      { role: "assistant", content: "one moment" },
      { role: "user", content: "hello" },
    ]);
    const { id } = (await sessionsOf(daemon)).find(({ backend }) => backend.includes("192.0.2.1")) ?? { id: "" };
    const refused = await prompt(next, id, "hello").catch((error) => error.data?.details);
    expect(refused).toStartWith("monadd sends native requests only to a loopback base URL");
  }, 30_000);
});

/**
 * The same thing done to a vendor session and a native one under one monadd, and what clients see compared.
 */
describe("a permission request held while monadd goes away", () => {
  async function restartWhileHeld(stop: (daemon: TestDaemon) => Promise<void>) {
    const { home, cwd } = makeDirs();
    const env = { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` };
    let daemon = await boot(home, env);
    const ids: string[] = [];
    for (const backend of ["claude-acp", fake.backend]) {
      const holder = await connect(daemon, "holder");
      holder.holdPermissions = true;
      const { sessionId } = await newSession(holder, cwd, backend);
      ids.push(sessionId);
      const turn = prompt(holder, sessionId, "perm please").catch(() => undefined);
      await waitFor(() => holder.permissionRequests.length === 1, "the question");
      holder.connection.close();
      await turn;
      await waitFor(async () => (await statusOf(daemon, sessionId)) === "waiting_for_permission", "the hold");
    }
    await stop(daemon);
    const logs = ids.map((id) => stored(home, id).events.filter(({ kind }) => kind.startsWith("permission_")));
    daemon = await boot(home, env);

    const seen = [];
    for (const [index, sessionId] of ids.entries()) {
      const next = await connect(daemon, "next");
      const status = await statusOf(daemon, sessionId);
      const from = await load(next, sessionId, cwd);
      await waitFor(() => next.updates.length >= from, "the replay");
      const redelivered = next.permissionRequests.length;
      const ran = existsSync(join(cwd, "held.txt"));
      next.permissionAnswer = answer(index === 0 ? "allow" : "allow-once");
      const { stopReason } = await prompt(next, sessionId, "perm again");
      await waitFor(() => said(next, from).includes("permission outcome: allow"), "the second call's outcome");
      const askedAgain = next.permissionRequests.length - redelivered;
      const answers = logs[index]?.map(({ kind, payload }) => [
        kind,
        ...(kind === "permission_resolved" ? [{ ...(payload as object), toolCallId: undefined }] : []),
      ]);
      seen.push({ status, redelivered, ran, answers, stopReason, askedAgain, after: await statusOf(daemon, sessionId) });
      next.connection.close();
    }
    const { messages } = fake.requests.findLast(({ messages }) => messages.at(-1)?.content === "perm again") ?? {};
    return { seen, told: messages?.findLast(({ role }) => role === "tool")?.content };
  }

  const askedAfresh = { redelivered: 0, ran: false, stopReason: "end_turn", askedAgain: 1, after: "idle" };

  test("a graceful stop cancels it, whichever backend asked", async () => {
    const { seen, told } = await restartWhileHeld(shutDown);
    // Nobody decided it: monadd stopped, and with it the agent (decision record 0014, "Who answered").
    const cancelled = { outcome: { outcome: "cancelled" }, by: "agent", message: "the agent stopped before anyone answered", requestSeq: expect.any(Number) };
    const answers = [["permission_requested"], ["permission_resolved", cancelled]];
    const expected = { ...askedAfresh, status: "idle", answers };
    expect(seen).toEqual([expected, expected] as typeof seen);
    expect(told).toBe("The turn ended before this call ran.");
  }, 60_000);

  test("a crash loses it, whichever backend asked, and the call never runs", async () => {
    const { seen, told } = await restartWhileHeld(async ({ proc }) => {
      proc.kill("SIGKILL");
      await proc.exited;
    });
    // The next monadd makes a session the last one left waiting idle at its start, with one error event that says
    // so (decision record 0014, milestone 3b; app-writing-monadd.test.ts reads the event). The question is lost.
    const expected = { ...askedAfresh, status: "idle", answers: [["permission_requested"]] };
    expect(seen).toEqual([expected, expected] as typeof seen);
    expect(told).toBe("The call did not complete.");
  }, 60_000);
});

test.skipIf(process.platform === "win32")("a second monadd on the same state directory leaves a running command alone", async () => {
  const { home, cwd } = makeDirs();
  const first = await boot(home);
  const client = await connect(first, "client", ALLOW);
  const { sessionId } = await newSession(client, cwd, fake.backend);
  const turn = prompt(client, sessionId, "shell sleep 2; echo finished");
  const table = join(home, "scratch", sessionId, "procs.json");
  await waitFor(() => existsSync(table), "the command to run");

  // Not bootDaemon, which removes monadd.json first: that file is how the second one knows about the first.
  const second = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0"], {
    env: { ...process.env, MONAD_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await waitFor(() => readFileSync(join(home, "monadd.pid"), "utf8").trim() === String(second.pid), "the second");
    await turn;
    expect(said(client)).toContain("finished");
  } finally {
    second.kill("SIGKILL");
    await second.exited;
  }
}, 60_000);

// Nothing is reaped on win32: it has no process groups, and a job object ends the children with monadd.
test.skipIf(process.platform === "win32")("what a crashed monadd left running is stopped at the next start", async () => {
  const alive = (pid: number) => {
    const { stdout } = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]);
    return /^[^Z]/.test(stdout.toString().trim());
  };
  const { home, cwd } = makeDirs();
  const first = await boot(home);
  const client = await connect(first, "client", ALLOW);
  const { sessionId } = await newSession(client, cwd, fake.backend);
  await prompt(client, sessionId, "background please");
  await waitFor(() => /pid \d+/.test(said(client)), "the process to start");
  const pid = Number(/pid (\d+)/.exec(said(client))?.[1]);
  first.proc.kill("SIGKILL");
  await first.proc.exited;
  expect(alive(pid)).toBe(true);

  // One that does not get the port must leave it alone: for all it knows, the first is still there.
  const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const second = Bun.spawnSync([process.execPath, DAEMON_MAIN, "--port", String(taken.port)], {
    env: { ...process.env, MONAD_HOME: home },
    timeout: 15_000,
  });
  taken.stop(true);
  expect(second.exitCode).not.toBe(0);
  expect(alive(pid)).toBe(true);

  const next = await connect(await boot(home), "next");
  await waitFor(() => !alive(pid), "the process to be stopped");
  await load(next, sessionId, cwd);
  await prompt(next, sessionId, "hello");
  const result = fake.requests.at(-1)?.messages.find(({ role }) => role === "tool")?.content;
  expect(result).toContain(`pid ${pid}`);
  expect(result).toContain("the session's backend restarted after this call: this process was stopped");

  // A graceful stop takes such a process along itself.
  const from = next.updates.length;
  next.permissionAnswer = ALLOW;
  await prompt(next, sessionId, "background again");
  await waitFor(() => /pid \d+/.test(said(next, from)), "the second process to start");
  const again = Number(/pid (\d+)/.exec(said(next, from))?.[1]);
  expect(alive(again)).toBe(true);
  await shutDown(daemons.at(-1) as TestDaemon);
  expect(alive(again)).toBe(false);
}, 60_000);
