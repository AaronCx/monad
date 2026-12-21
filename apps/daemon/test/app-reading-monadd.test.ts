import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { readAppConfig, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type AppEvent, type DaemonInfo, type OpenPairingResponse, parsePairingLink, SessionPageSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { appEvent } from "../src/app/log-stream.ts";
import { type PhoneEventStream, TestPhone } from "./fixtures/test-phone.ts";
import { bootDaemon, connectClient, control, initialize, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Reading against a real monadd (decision record 0014, milestone 3a): src/main.ts under bun with a MONAD_HOME of
 * its own, the fake ACP agent as its vendor, test mode and a phone with a software key. A long reply is read
 * by a phone that is cut off again and again, across a restart of monadd, and what it has in the end is the log.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const ADDRESS = "https://monad-test.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";
const ENV = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` };

let home: string;
let daemon: TestDaemon;
let phone: TestPhone;

function appPort(): number | undefined {
  try {
    return (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  } catch {
    return undefined; // Being replaced.
  }
}

/** The same phone at the port of the monadd that runs now, once its app listener is up. */
async function phoneNow(): Promise<TestPhone> {
  await waitFor(() => appPort() !== undefined, "the app listener of the new monadd");
  const next = new TestPhone({ baseUrl: `http://127.0.0.1:${appPort()}`, name: phone.name, login: LOGIN });
  Object.assign(next, { token: phone.token, deviceId: phone.deviceId, link: phone.link });
  return next;
}

async function stopDaemon(): Promise<void> {
  await control(daemon, "/v1/shutdown", "POST");
  await daemon.proc.exited;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-app-reading-"));
  daemon = await bootDaemon(home, ENV, ["--app-port", "0"]);
  const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
  const pairing = () => fetch(`http://127.0.0.1:${daemon.port}/v1/app/pairing`, { method: "POST", headers });
  // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
  expect((await pairing()).status).toBe(409);
  const config = readAppConfig(join(home, "app.json"));
  writeAppConfig({ machineId: config?.machineId as string, address: ADDRESS }, join(home, "app.json"));
  const opened = (await (await pairing()).json()) as OpenPairingResponse;
  phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Phone", login: LOGIN });
  const link = parsePairingLink(opened.link);
  expect((await phone.pair(link as NonNullable<typeof link>)).status).toBe(200);
  const confirmed = await fetch(`http://127.0.0.1:${daemon.port}/v1/app/pairing/${opened.id}/confirm`, {
    method: "POST",
    headers,
    body: JSON.stringify({ digits: phone.digits() }),
  });
  expect(confirmed.status).toBe(200);
  expect((await phone.collectToken()).json?.status).toBe("paired");
}, 60_000);

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  await removeDir(home);
});

/** The whole events of a stream after `last`, each once and in order. */
function take(stream: PhoneEventStream, got: AppEvent[], last: number): number {
  for (const event of stream.events) {
    if (event.name === "event") {
      const data = JSON.parse(event.data) as AppEvent;
      expect(data.seq).toBeGreaterThan(last);
      got.push(data);
      last = data.seq;
    }
  }
  return last;
}

/** Reads after `last`, cut at `cutAt` bytes when it is given, else until `done`. */
async function readOnce(from: TestPhone, id: string, got: AppEvent[], last: number, cutAt?: number, done?: () => boolean) {
  let stream = await from.openEvents(`/app/v1/sessions/${id}/events?after=${last}`, { cutAt });
  // monadd hears a moment later that a stream was cut. Until then it counts as one of the phone's four, and the phone
  // asks again.
  for (let tries = 0; stream.status === 429 && tries < 100; tries += 1) {
    stream.close();
    await Bun.sleep(50);
    stream = await from.openEvents(`/app/v1/sessions/${id}/events?after=${last}`, { cutAt });
  }
  expect(stream.status).toBe(200);
  if (cutAt !== undefined) {
    await Promise.race([stream.ended, Bun.sleep(400)]);
  } else {
    await waitFor(() => {
      const seen: AppEvent[] = [];
      take(stream, seen, last);
      return done?.call(null) === true || (seen.length > 0 && seen.at(-1)?.kind === "turn_ended");
    }, "the end of the turn", 30_000);
  }
  stream.close();
  return take(stream, got, last);
}

describe("reading a real monadd", () => {
  test("a long reply, cut again and again and across a restart, ends with exactly the log", async () => {
    const client = connectClient(daemon, "cli");
    await initialize(client);
    const created = await client.connection.agent.request(methods.agent.session.new, { cwd: home, mcpServers: [] });
    const id = created.sessionId;
    const turn = client.connection.agent.request(methods.agent.session.prompt, {
      sessionId: id,
      prompt: [{ type: "text", text: "write at length fake-agent:chunks=4000" }],
    });
    const got: AppEvent[] = [];
    let last = 0;
    let seed = 7;
    const cut = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return 1 + (seed % 3000);
    };
    for (let round = 0; round < 10; round += 1) {
      last = await readOnce(phone, id, got, last, cut());
    }
    await turn;
    // monadd stops between two connections, and another one starts on the same state.
    await stopDaemon();
    daemon = await bootDaemon(home, ENV, ["--app-port", "0"]);
    const back = await phoneNow();
    for (let round = 0; round < 10; round += 1) {
      last = await readOnce(back, id, got, last, cut());
    }
    last = await readOnce(back, id, got, last);
    // The list after the restart knows the session from its summary.
    const listed = SessionPageSchema.parse((await back.send("GET", "/app/v1/sessions")).json);
    expect(listed.sessions[0]).toMatchObject({ id, state: "idle", lastLine: expect.stringContaining("w3999"), lastSeq: last });
    // And the next turn, on a vendor started anew, arrives live on a stream opened before it.
    const live = await back.openEvents(`/app/v1/sessions/${id}/events?after=${last}`);
    await waitFor(() => live.events.some((event) => event.name === "live"), "the mark");
    const again = connectClient(daemon, "cli again");
    await initialize(again);
    await again.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: home, mcpServers: [] });
    await again.connection.agent.request(methods.agent.session.prompt, {
      sessionId: id,
      prompt: [{ type: "text", text: "and once more fake-agent:chunks=50" }],
    });
    await waitFor(() => live.events.some((event) => event.data.includes('"turn_ended"')), "the second turn");
    live.close();
    last = take(live, got, last);
    await stopDaemon();
    const store = new SessionStore({ dbPath: join(home, "monad.db") });
    try {
      const log = store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).map(appEvent);
      expect(got).toEqual(log);
      expect(got.filter((event) => event.kind === "prompt")).toHaveLength(2);
      expect(got.length).toBeGreaterThan(4000);
    } finally {
      store.close();
    }
  }, 120_000);
});
