import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { asksAgain, DeviceStore, STOPS_ASKING, writeAppConfig } from "@aaroncx/engine";
import {
  AppPermissionsSchema,
  type DaemonInfo,
  type EventRecord,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  type QuestionCard,
  type SessionSummary,
  SessionSummarySchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, connectClient, endDaemon, initialize, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Sessions in which nothing asks (decision record 0018), against a real monadd: what a program of the person can do that has
 * the daemon token, with the fake ACP agent, and that one which writes into monad's own database can do more; and what a
 * phone begins that the computer allowed it, in monad's own loop, whose commands and changes are real ones.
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

/** A state directory, a registered folder, and monadd over it, as often as it starts. */
async function setup(env: Record<string, string> = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(join(folder, ".git"), { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  let daemon: TestDaemon | undefined;
  const boot = async () => {
    daemon = await bootDaemon(home, { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}`, ...env }, ["--app-port", "0"]);
    return daemon;
  };
  cleanups.push(() => daemon && endDaemon(daemon));
  const master = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const response = await fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${daemon?.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() };
  };
  /** A phone, or a program that plays one: with the daemon's token whoever types the digits need not have seen any. */
  const pair = async (name: string) => {
    const opened = (await master("POST", "/v1/app/pairing")).json as OpenPairingResponse;
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, login: "phone-owner@example.com" });
    await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
    await phone.collect();
    expect((await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() })).status).toBe(200);
    expect((await phone.collect()).json?.status).toBe("paired");
    return phone;
  };
  /** What `monad permissions allow skip` does once ALLOW was typed: it writes into the database itself. */
  const allow = (...phones: TestPhone[]) => {
    const devices = new DeviceStore({ dbPath: join(home, "monad.db") });
    try {
      devices.allow("skip", phones.map(({ deviceId }) => deviceId as string));
    } finally {
      devices.close();
    }
  };
  return { home, folder, boot, master, pair, allow };
}

/** A signed POST of a phone. */
const signed = async (phone: TestPhone, target: string, body: unknown) => await phone.send("POST", target, { body, nonce: await phone.challenge() });
const refusal = ({ status, json }: PhoneResponse) => [status, json?.error?.code, json?.error?.reason];
const NOT_ALLOWED = [403, "permissions_refused", "allow_on_computer"];

test("the computer hears which file of the person's names another address than Anthropic's own", async () => {
  const { home, boot, master } = await setup({ MONAD_BACKEND_CMD: "" }); // The pinned Claude Code, which nothing here starts.
  mkdirSync(join(home, ".claude"));
  const settings = join(home, ".claude", "settings.json");
  writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  await boot();
  const { autoRefused, autoDetail } = AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);
  expect([autoRefused, autoDetail]).toEqual(
    process.platform === "win32" ? ["not_available", undefined] : ["changed_address", `${settings} sets ANTHROPIC_BASE_URL.`],
  );
});

test("a program with the daemon token pairs itself and gets nothing by it; one that writes into the database does, until monadd starts anew", async () => {
  const { home, folder, boot, master, pair } = await setup();
  const first = await boot();
  const list = async () => AppPermissionsSchema.parse((await master("GET", "/v1/app/permissions")).json);

  // The program: a phone with a key of its own, whose digits it types itself.
  const program = await pair("Program");
  const added = await master("POST", "/v1/projects", { path: folder });
  expect(added.status).toBe(201);
  const client = connectClient(first, "computer");
  await initialize(client);
  const { sessionId } = await client.connection.agent.request(methods.agent.session.new, { cwd: folder, mcpServers: [] });
  const permissions = `/v1/sessions/${sessionId}/permissions`;
  expect([(await master("POST", permissions, { permissions: "skip" })).json.code, (await master("POST", permissions, { permissions: "auto" })).json.code]).toEqual(["phone_only", "phone_only"]);
  expect((await master("POST", "/v1/app/permissions/skip")).status).toBe(404);
  expect((await master("POST", "/v1/app/permissions/auto")).status).toBe(404);
  // Nor does its own signature help it, which nobody at the computer allowed anything.
  const start = { projectId: added.json.project.id, backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: "one", text: "hello" } };
  expect(refusal(await signed(program, "/app/v1/sessions?permissions=skip", start))).toEqual(NOT_ALLOWED);
  expect(refusal(await signed(program, `/app/v1/sessions/${sessionId}/asking?permissions=skip`, {}))).toEqual(NOT_ALLOWED);
  // The agent of this monadd is not Claude Code of a version that monad knows, and on Windows none can decide by itself.
  const autoRefused = process.platform === "win32" ? "not_available" : "version_too_old";
  expect(await list()).toEqual({ phones: [], autoPhones: [], autoRefused, sessions: [], database: join(home, "monad.db") });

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
  first.proc.kill("SIGKILL");
  await first.proc.exited;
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

test("a phone that the computer allowed begins one; what it does there runs with nobody asked, until any phone has it ask again", async () => {
  // The model writes a file and then wants to look at it. Its second step waits here.
  const second = Promise.withResolvers<void>();
  let steps = 0;
  const model = startFakeOpenAI({
    before: () => {
      steps += 1;
      return steps === 2 ? second.promise : undefined;
    },
  });
  cleanups.push(() => model.stop());
  const { home, folder, boot, master, pair, allow } = await setup();
  const providers = { providers: { pc: { baseURL: model.url } }, models: { "pc/m": {} } };
  writeFileSync(join(home, "providers.json"), JSON.stringify(providers), { mode: 0o600 });
  const monadd = await boot();
  const { id: projectId } = (await master("POST", "/v1/projects", { path: folder })).json.project;
  let phone = await pair("Pocket");
  allow(phone);
  const later = await pair("Later");
  const start = (text: string) => ({ projectId, backend: "native:pc/m", mode: "interactive", ownCopy: false, prompt: { id: crypto.randomUUID(), text } });
  const create = (file: string) => `Create a file named ${file} here containing exactly the word ${file.split(".")[0]}`;
  const [at, summary, by] = [
    (path: string) => `/app/v1/sessions/${id}/${path}`,
    async (from = phone): Promise<SessionSummary> => SessionSummarySchema.parse((await from.send("GET", `/app/v1/sessions/${id}`)).json),
    async () => {
      const { events } = (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json as { events: EventRecord[] };
      return {
        allowed: events.filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => (payload as { by: string }).by),
        changes: events.filter(({ kind }) => kind === "permissions_changed").map(({ payload }) => payload as { to: string; by: string; reason: string }),
      };
    },
  ];

  // The phone that was paired after that has no part in it.
  expect(refusal(await signed(later, "/app/v1/sessions?permissions=skip", start("hello")))).toEqual(NOT_ALLOWED);
  const begun = await signed(phone, "/app/v1/sessions?permissions=skip", start(create("one.txt")));
  expect([begun.status, begun.json]).toEqual([200, expect.objectContaining({ mode: "skip", permissions: "skip", signsMessages: true })]);
  const { id } = begun.json as SessionSummary;
  // A window at the computer that shows the session.
  const watching = async (name: string) => {
    const client = connectClient(monadd, name);
    cleanups.push(() => client.connection.close());
    await initialize(client);
    await client.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: folder, mcpServers: [] });
    return client.permissions;
  };
  const window = await watching("window");
  const chosen = { sessionId: id, from: "ask", to: "skip", by: "Pocket", deviceId: phone.deviceId, reason: "person", message: STOPS_ASKING.skip };
  await waitFor(() => window.length === 1, "what was chosen before the window opened");
  expect(window).toEqual([chosen]);
  await waitFor(() => existsSync(join(folder, "one.txt")), "the first file");
  expect((await by()).allowed).toEqual(["policy:skip"]);
  expect(refusal(await signed(later, at("asking?permissions=skip"), {}))).toEqual(NOT_ALLOWED);
  expect(refusal(await signed(later, at("prompt?permissions=skip"), { id: "theirs", text: "hello" }))).toEqual(NOT_ALLOWED);
  // An app of before finds the session in its list, and a word there that is not that of one that asks.
  expect((await later.send("GET", "/app/v1/sessions")).json.sessions).toEqual([expect.objectContaining({ id, mode: "skip", state: "running" })]);

  // Signed while nothing asked, and stuck on their way.
  const stuck = async (target: string, body: object) => phone.prepare("POST", at(target), { body, nonce: await phone.challenge() });
  const late = [await stuck("asking?permissions=skip", {}), await stuck("prompt?permissions=skip", { id: "late", text: create("late.txt") })];
  const answer = await later.send("POST", at("ask-again"), { body: {} });
  expect([answer.status, answer.json]).toEqual([200, expect.objectContaining({ id, mode: "interactive", permissions: "ask", state: "running" })]);
  await waitFor(() => window.length === 2, "the news of it in the window");
  expect(window[1]).toEqual({ sessionId: id, from: "skip", to: "ask", by: "Later", deviceId: later.deviceId, reason: "person", message: asksAgain("skip", "person") });
  const another = await watching("another window");
  await waitFor(() => another.length === 2, "both in the replay");
  expect(another).toEqual(window);
  second.resolve();
  const questions = async (): Promise<Question[]> => (await phone.send("GET", "/app/v1/permissions")).json.questions;
  await waitFor(async () => (await questions()).length === 1, "the question about the second step");
  for (const request of late) {
    expect(refusal(await phone.deliver(request))).toEqual([401, "nonce_refused", undefined]);
  }
  const reply = async (kind: "allow_once" | "reject_once") => {
    const [question] = (await questions()) as [Question];
    const { choices } = JSON.parse(question.card) as QuestionCard;
    const body = { cardSha256: sha256Hex(question.card), choiceId: choices.find((choice) => choice.kind === kind)?.id };
    return (await phone.send("POST", at(`permissions/${question.key}`), { body, nonce: question.nonce })).json;
  };
  expect(await reply("allow_once")).toEqual({ accepted: true, by: "this" });
  const idle = () => waitFor(async () => (await summary()).state === "idle", "the end of the answer");
  await idle();
  expect((await by()).allowed).toEqual(["policy:skip", expect.not.stringContaining("policy")]);

  // Between two answers its own phone can choose it again, and then every message needs a signature for that.
  expect((await signed(phone, at("asking?permissions=skip"), {})).json).toMatchObject({ permissions: "skip", permissionsUntil: expect.any(String) });
  expect(refusal(await phone.send("POST", at("prompt"), { body: { id: "unsigned", text: "hello" } }))).toEqual([401, "signature_required", undefined]);
  expect(refusal(await signed(phone, at("prompt"), { id: "for-asking", text: "hello" }))).toEqual([409, "permissions_changed", undefined]);
  expect((await signed(phone, at("prompt?permissions=skip"), { id: "two", text: create("two.txt") })).json).toEqual({ id: "two", state: "started" });
  await idle();
  expect(readFileSync(join(folder, "two.txt"), "utf8")).toContain("two");
  expect((await by()).allowed.slice(2)).toEqual(["policy:skip", "policy:skip"]);

  // It does not outlive its monadd, however that ends.
  monadd.proc.kill("SIGKILL");
  await monadd.proc.exited;
  await boot();
  const appPort = () => (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  await waitFor(() => appPort() !== undefined, "the app listener");
  phone = phone.at(`http://127.0.0.1:${appPort()}`);
  expect(await summary()).toMatchObject({ mode: "interactive", permissions: "ask" });
  expect((await signed(phone, at("prompt?permissions=skip"), { id: "three", text: "perm to write held.txt" })).json).toEqual({ id: "three", state: "started" });
  await waitFor(async () => (await questions()).length === 1, "the question of the session that asks again");
  expect(await reply("reject_once")).toEqual({ accepted: true, by: "this" });
  await idle();
  expect([existsSync(join(folder, "held.txt")), existsSync(join(folder, "late.txt"))]).toEqual([false, false]);

  // And the computer has the last word.
  expect((await signed(phone, at("asking?permissions=skip"), {})).json).toMatchObject({ permissions: "skip" });
  expect((await master("DELETE", "/v1/app/permissions/skip")).json).toMatchObject({ phones: [{ name: "Pocket" }], sessions: 1 });
  expect(await summary()).toMatchObject({ mode: "interactive", permissions: "ask" });
  expect(refusal(await signed(phone, at("asking?permissions=skip"), {}))).toEqual(NOT_ALLOWED);
  expect((await by()).changes.map(({ to, by, reason }) => [to, by, reason])).toEqual([
    ["skip", "Pocket", "person"],
    ["ask", "Later", "person"],
    ["skip", "Pocket", "person"],
    ["ask", "monad", "restart"],
    ["skip", "Pocket", "person"],
    ["ask", "monad", "computer"],
  ]);
});

test("a turn that ends because Ollama does not answer leaves what is behind it for the next signed message", async () => {
  const ollama = startFakeOllama();
  cleanups.push(() => ollama.stop());
  const { folder, boot, master, pair, allow } = await setup({ MONAD_OLLAMA_PORT: ollama.port });
  await boot();
  const { id: projectId } = (await master("POST", "/v1/projects", { path: folder })).json.project;
  const phone = await pair("Pocket");
  allow(phone);
  const backend = "native:ollama/qwen3:8b";
  const begun = await signed(phone, "/app/v1/sessions?permissions=skip", { projectId, backend, mode: "interactive", ownCopy: false, prompt: { id: "one", text: "one" } });
  expect(begun.json).toMatchObject({ backend, permissions: "skip" });
  const at = `/app/v1/sessions/${(begun.json as SessionSummary).id}`;
  const summary = async (): Promise<SessionSummary> => SessionSummarySchema.parse((await phone.send("GET", at)).json);
  const idle = () => waitFor(async () => (await summary()).state === "idle", "the end of the answer");
  const queue = async () => {
    const { held, heldFor, prompts } = (await phone.send("GET", `${at}/queue`)).json;
    return { held, heldFor, prompts: prompts.map(({ id }: { id: string }) => id) };
  };
  const errors = async () =>
    ((await phone.send("GET", `${at}/events?before=end`)).json as { events: EventRecord[] }).events.filter(({ kind }) => kind === "error").map(({ payload }) => payload);
  const send = async (id: string) => (await signed(phone, `${at}/prompt?permissions=skip`, { id, text: id })).json;
  await idle();

  ollama.state.silent = ["/api/version"];
  expect([await send("two"), await send("three")]).toEqual([{ id: "two", state: "started" }, { id: "three", state: "queued" }]);
  expect(await queue()).toEqual({ held: false, heldFor: undefined, prompts: ["three"] });
  await waitFor(async () => (await errors()).length === 1, "the end of the look");
  // The message is in the chat and counts as sent, so nothing says that it waits.
  expect(await errors()).toEqual([{ message: "ollama takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.", turn: { backend: "native:ollama/qwen3:8b", model: "qwen3:8b" } }]);
  const waiting = { held: true, heldFor: "message", prompts: ["three"] };
  expect([await queue(), await summary()]).toEqual([waiting, expect.objectContaining({ state: "error", permissions: "skip" })]);
  ollama.state.silent = [];
  // Nothing else sends it: no choice, and not that the session asks again.
  expect((await phone.send("PUT", `${at}/options`, { body: { backend } })).status).toBe(200);
  expect((await phone.send("POST", `${at}/ask-again`, { body: {} })).json).toMatchObject({ permissions: "ask" });
  expect([await queue(), ollama.chats().length]).toEqual([waiting, 1]);
  expect((await signed(phone, `${at}/asking?permissions=skip`, {})).json).toMatchObject({ permissions: "skip" });
  expect(await send("four")).toEqual({ id: "four", state: "queued" });
  await waitFor(() => ollama.chats().length === 3, "both messages");
  await idle();
  const asked = ({ body }: { body: Record<string, any> }) => body.messages.filter(({ role }: { role: string }) => role === "user").map(({ content }: { content: string }) => content);
  expect(ollama.chats().slice(1).map(asked)).toEqual([["one", "two\n\nthree"], ["one", "two\n\nthree", "four"]]);
  expect([await queue(), await errors()]).toEqual([{ held: false, heldFor: undefined, prompts: [] }, [expect.anything()]]);
});
