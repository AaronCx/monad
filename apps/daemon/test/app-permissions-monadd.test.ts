import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { writeAppConfig } from "@aaroncx/engine";
import { AppPermissionsSchema, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, connectClient, initialize, type TestDaemon } from "./helpers.ts";

/**
 * Sessions in which nothing asks (decision record 0018), against a real monadd with the fake ACP agent: what a program of
 * the person can do that has the daemon token, and that one which writes into monad's own database can do more.
 */

setDefaultTimeout(90_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const ONLY_FROM_THE_PHONE = (id: string) =>
  `Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${id}`;

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

test("a program with the daemon token pairs itself and gets nothing by it; one that writes into the database does, until monadd starts anew", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(join(folder, ".git"), { recursive: true });
  mkdirSync(home);
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  const env = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` };
  let daemon: TestDaemon | undefined;
  const boot = async () => {
    daemon = await bootDaemon(home, env, ["--app-port", "0"]);
    return daemon;
  };
  const kill = async () => {
    daemon?.proc.kill("SIGKILL");
    await daemon?.proc.exited;
    daemon = undefined;
  };
  cleanups.push(kill);
  const first = await boot();
  const master = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const response = await fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${daemon?.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() };
  };
  const list = async () => AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);

  // The program: a phone with a key of its own, whose digits it types itself.
  const opened = (await master("POST", "/v1/app/pairing")).json as OpenPairingResponse;
  const program = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Program", login: "phone-owner@example.com" });
  await program.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  await program.collect();
  expect((await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: program.digits() })).status).toBe(200);
  expect((await program.collect()).json?.status).toBe("paired");
  expect((await master("POST", "/v1/projects", { path: folder })).status).toBe(201);
  const client = connectClient(first, "computer");
  await initialize(client);
  const { sessionId } = await client.connection.agent.request(methods.agent.session.new, { cwd: folder, mcpServers: [] });
  const permissions = `/v1/sessions/${sessionId}/permissions`;
  expect([(await master("POST", permissions, { permissions: "skip" })).json.code, (await master("POST", permissions, { permissions: "auto" })).json.code]).toEqual(["phone_only", "not_available"]);
  expect((await master("POST", "/v1/app/permissions/skip")).status).toBe(404);
  expect(await list()).toEqual({ phones: [], sessions: [] });

  // What no request does, monad's own database does: whoever writes there is monad.
  const write = (pid: number) => {
    const db = new Database(join(home, "monad.db"));
    db.query("INSERT OR IGNORE INTO app_may_skip SELECT id, public_key, '2026-12-23T00:00:00.000Z' FROM app_devices").run();
    db.query("UPDATE sessions SET permissions = 'skip', permissions_by = ?, permissions_pid = ? WHERE id = ?").run(program.deviceId as string, pid, sessionId);
    db.close();
  };
  write(first.proc.pid);
  expect(await list()).toMatchObject({ phones: [{ name: "Program" }], sessions: [{ id: sessionId, permissions: "skip", by: "Program" }] });

  // Even so it takes no message that a phone did not sign for that, from any client of the computer.
  const prompt = () => client.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "hello" }] });
  const refused = await prompt().then(
    () => undefined,
    (error: { message: string }) => error.message,
  );
  expect(refused).toBe(ONLY_FROM_THE_PHONE(sessionId));
  expect((await master("POST", permissions, { permissions: "ask" })).json).toEqual({ changed: true });
  expect((await prompt()).stopReason).toBe("end_turn");

  // It ends with its monadd, and the log and the audit say so.
  write(first.proc.pid);
  client.connection.close();
  await kill();
  await boot();
  expect((await list()).sessions).toEqual([]);
  const db = new Database(join(home, "monad.db"), { readonly: true });
  const changes = db.query<{ payload: string }, []>("SELECT payload FROM events WHERE kind = 'permissions_changed' ORDER BY seq").all();
  const audited = db.query<{ detail: string }, []>("SELECT detail FROM app_audit WHERE kind = 'permissions_changed' ORDER BY seq").all();
  db.close();
  const says = ({ by, reason }: { by: string; reason: string }) => [by, reason];
  expect(changes.map(({ payload }) => says(JSON.parse(payload)))).toEqual([
    ["human", "person"],
    ["monad", "restart"],
  ]);
  expect(audited.map(({ detail }) => says(JSON.parse(detail)))).toEqual([
    ["human", "person"],
    ["monad", "restart"],
  ]);
});
