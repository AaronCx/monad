import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import type { AwakeResponse, AwakeSetting } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { childrenNamed, isHeldBy } from "./fixtures/held-by.ts";
import { alive, bootDaemon, connectClient, control, endDaemon, initialize, type TestClient, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * A real monadd keeps the computer awake that runs the tests (decision record 0029): src/main.ts under bun, a MONAD_HOME of its own
 * and the fake ACP agent as its vendor. On macOS its caffeinate is looked up too. Where the system lets nobody do it, as in a
 * container, monadd has to say why.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const ENV = { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` };
const isMac = process.platform === "darwin";

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "monad-awake-"));
  cleanups.push(() => removeDir(home));
  return home;
}

async function monadd(home: string): Promise<TestDaemon> {
  const daemon = await bootDaemon(home, ENV);
  cleanups.push(() => endDaemon(daemon));
  return daemon;
}

const awake = (daemon: TestDaemon) => control<AwakeResponse>(daemon, "/v1/awake");

async function put(daemon: TestDaemon, body: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/awake`, {
    method: "PUT",
    headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

/** A session whose turn runs until it is cancelled, or waits for an answer. */
async function turn(daemon: TestDaemon, text: string): Promise<{ client: TestClient; sessionId: string; over: Promise<unknown> }> {
  const client = connectClient(daemon, "awake-test");
  client.holdPermissions = true;
  cleanups.push(() => client.connection.close());
  await initialize(client);
  const { sessionId } = await client.connection.agent.request(methods.agent.session.new, { cwd: daemon.home, mcpServers: [] });
  const over = client.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
  over.catch(() => {}); // Its monadd may be killed.
  return { client, sessionId, over };
}

/** That it is held, as monadd says it and as the system does. */
async function expectHeld(daemon: TestDaemon, needs: AwakeResponse["needs"]): Promise<void> {
  const now = await awake(daemon);
  expect(now.needs).toEqual(needs);
  if (isMac) {
    expect(now.held).toBe(true);
    await waitFor(() => isHeldBy(daemon.proc.pid), "macOS to say that it is held");
    expect(childrenNamed(daemon.proc.pid)).toHaveLength(1);
  } else {
    // On battery with less than a fifth nothing holds, and that needs no reason.
    expect(now.held || now.error !== undefined || now.power?.source === "battery").toBe(true);
  }
}

const COUNTED = [{ kind: "turns" as const, count: 1 }];

test("while a turn runs, and until `never`, which holds over the next start", async () => {
  const home = newHome();
  const first = await monadd(home);
  expect(await awake(first)).toEqual({ setting: "turns", held: false, needs: [] });
  expect(childrenNamed(first.proc.pid)).toEqual([]);
  const { client, sessionId, over } = await turn(first, "fake-agent:until-cancel");
  await waitFor(async () => (await awake(first)).needs[0]?.kind === "turns", "the turn to count");
  await expectHeld(first, COUNTED);
  expect(await put(first, { setting: "sometimes" })).toMatchObject({ status: 400 });
  expect(await put(first, { setting: "never" })).toEqual({ status: 200, json: { setting: "never", held: false, needs: [] } });
  expect(childrenNamed(first.proc.pid)).toEqual([]);
  expect(JSON.parse(readFileSync(join(home, "awake.json"), "utf8"))).toEqual({ awake: "never" satisfies AwakeSetting });
  await put(first, { setting: "turns" });
  await expectHeld(first, COUNTED);
  await client.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  await over;
  await waitFor(async () => (await awake(first)).needs[0]?.kind === "moment", "the turn to be over");
  await put(first, { setting: "never" });
  await endDaemon(first);
  const second = await monadd(home);
  expect(await awake(second)).toEqual({ setting: "never", held: false, needs: [] });
});

test("not for a turn that somebody stopped, also where its vendor never answers that", async () => {
  const daemon = await monadd(newHome());
  const { client, sessionId } = await turn(daemon, "fake-agent:sleep=600000");
  await waitFor(async () => (await awake(daemon)).needs[0]?.kind === "turns", "the turn to count");
  await client.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  await waitFor(async () => (await awake(daemon)).needs[0]?.kind === "moment", "the stopped turn to count no more");
  expect((await awake(daemon)).needs).toHaveLength(1);
});

test("while a question waits, and until monadd ends", async () => {
  const daemon = await monadd(newHome());
  const { client } = await turn(daemon, "perm please");
  await waitFor(() => client.permissionRequests.length === 1, "the question");
  await expectHeld(daemon, [{ kind: "questions", count: 1, until: expect.any(String) as unknown as string }]);
  const children = isMac ? childrenNamed(daemon.proc.pid) : [];
  await endDaemon(daemon);
  expect(children.filter(alive)).toEqual([]);
});

test("and no longer than monadd lives, also when it is killed hard", async () => {
  const daemon = await monadd(newHome());
  await turn(daemon, "fake-agent:until-cancel");
  await waitFor(async () => (await awake(daemon)).needs[0]?.kind === "turns", "the turn to count");
  await expectHeld(daemon, COUNTED);
  const children = isMac ? childrenNamed(daemon.proc.pid) : [];
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  await waitFor(() => !children.some(alive), "the holder to end");
});
