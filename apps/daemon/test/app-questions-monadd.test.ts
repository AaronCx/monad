import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type DaemonInfo, type OpenPairingResponse, parsePairingLink, type Question, QuestionListSchema, sha256Hex } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { type PhoneEventStream, TestPhone } from "./fixtures/test-phone.ts";
import { bootDaemon, connectClient, initialize, type TestClient, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Questions from anywhere against a real monadd (decision record 0014, milestone 4): src/main.ts under bun with a
 * MONAD_HOME of its own, the fake ACP agent as its vendor, a client over HTTP as the command line is one, and two
 * phones. Who is first, who is told, a vendor that takes its question back or dies, a denial with words in a fix
 * session, and a monadd that dies or is stopped with a question open. Nothing here waits on more than one stream of a phone.
 */

setDefaultTimeout(90_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const LOGIN = "phone-owner@example.com";

let root: string;
let home: string;
let folder: string;
let vendorLog: string;
let env: Record<string, string>;
let daemon: TestDaemon;
let phones: [TestPhone, TestPhone];
let projectId: string;
let nextId = 0;

function appPort(): number | undefined {
  try {
    return (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  } catch {
    return undefined;
  }
}

async function master(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return await response.json();
}

async function pair(name: string): Promise<TestPhone> {
  const opened = (await master("POST", "/v1/app/pairing")) as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, login: LOGIN });
  await phone.pair(parsePairingLink(opened.link) as NonNullable<ReturnType<typeof parsePairingLink>>);
  await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
  expect((await phone.collectToken()).json?.status).toBe("paired");
  return phone;
}

const vendorCalls = (): Array<{ pid: number; method: string; text?: string }> =>
  existsSync(vendorLog) ? readFileSync(vendorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** A session that a phone starts, whose first message is `text`. */
async function start(phone: TestPhone, text: string, more: Record<string, unknown> = {}): Promise<string> {
  nextId += 1;
  const body = { projectId, backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: `m${nextId}`, text }, ...more };
  const started = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  expect(started.status).toBe(200);
  return started.json.id;
}

async function questions(phone: TestPhone, sessionId: string): Promise<Question[]> {
  return QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions.filter((question) => question.sessionId === sessionId);
}

async function waitForQuestions(phone: TestPhone, sessionId: string, count = 1): Promise<Question[]> {
  let found: Question[] = [];
  await waitFor(async () => {
    found = await questions(phone, sessionId);
    return found.length === count;
  }, `${count} questions`);
  return found;
}

const answer = (phone: TestPhone, question: Question, choiceId: string, note?: string) =>
  phone.send("POST", `/app/v1/sessions/${question.sessionId}/permissions/${question.key}`, {
    body: { cardSha256: sha256Hex(question.card), choiceId, ...(note === undefined ? {} : { note }) },
    nonce: question.nonce,
  });

/** The whole log of a session, as a phone reads it. */
async function log(phone: TestPhone, id: string): Promise<Array<{ seq: number; kind: string; payload: any }>> {
  return (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end&limit=1000`)).json.events;
}

const said = async (phone: TestPhone, id: string): Promise<string> =>
  (await log(phone, id)).map(({ payload }) => payload?.update?.content?.text ?? "").join("\n");

async function attach(id: string, name: string): Promise<TestClient> {
  const client = connectClient(daemon, name);
  client.holdPermissions = true;
  await initialize(client);
  await client.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: folder, mcpServers: [] });
  return client;
}

/** monadd again on the same state directory, once it has ended. */
async function bootAgain(): Promise<void> {
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
  await waitFor(() => appPort() !== undefined, "the app listener");
}

/** A phone as it finds the monadd that runs now. */
const again = (phone: TestPhone): TestPhone =>
  Object.assign(new TestPhone({ baseUrl: `http://127.0.0.1:${appPort()}`, name: phone.name, login: LOGIN }), {
    token: phone.token,
    deviceId: phone.deviceId,
    link: phone.link,
    privateKey: phone.privateKey,
  });

const settledOn = (stream: PhoneEventStream, key: string) =>
  stream.events.filter(({ name }) => name === "question-settled").map(({ data }) => JSON.parse(data)).filter((news) => news.key === key);

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-questions-")));
  home = join(root, "home");
  folder = join(root, "work", "app");
  vendorLog = join(root, "vendor.jsonl");
  env = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --log=${vendorLog}` };
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", ...args], { cwd: folder });
  git("init", "-q", "-b", "main");
  writeFileSync(join(folder, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
  await master("POST", "/v1/app/pairing"); // Refused, and makes the machine id.
  writeAppConfig({ machineId: readAppConfig(join(home, "app.json"))?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  phones = [await pair("Pocket"), await pair("Tablet")];
  projectId = (await master("POST", "/v1/projects", { path: folder, name: "App" })).project.id;
});

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  for (const pid of new Set(vendorCalls().map((call) => call.pid))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It has exited.
    }
  }
  await removeDir(root);
});

describe("a question of a real session", () => {
  test("reaches a client and two phones and is answered once; the others hear by whom", async () => {
    const [pocket, tablet] = phones;
    const stream = await tablet.openEvents("/app/v1/stream");
    const id = await start(pocket, 'fake-agent:ask [{"toolCall":{"rawInput":{"command":"rm -r build","description":"Clean"}}},{}]');
    await waitForQuestions(pocket, id, 2);
    const client = await attach(id, "terminal");
    await waitFor(() => client.permissionRequests.length === 2, "the questions at the client");
    const [first, second] = (await questions(pocket, id)) as [Question, Question];
    expect(JSON.parse(first.card)).toMatchObject({ command: "rm -r build", reason: "Clean", folder, tool: "Bash", kind: "execute" });
    // Both phones at once, one yes and one no.
    const theirs = (await questions(tablet, id))[0] as Question;
    const receipts = (await Promise.all([answer(pocket, first, "allow"), answer(tablet, theirs, "reject")])).map(({ json }) => json);
    const winner = receipts.findIndex(({ accepted }) => accepted);
    const name = ["Pocket", "Tablet"][winner] as string;
    expect(receipts[winner]).toEqual({ accepted: true, by: "this" });
    expect(receipts[1 - winner]).toEqual({ accepted: false, by: name });
    await waitFor(() => client.settled.length === 1 && client.withdrawn.length === 1, "the client to be told");
    expect(client.settled).toEqual([{ sessionId: id, questionKey: first.key, by: name, optionId: ["allow", "reject"][winner] as string }]);
    expect(client.withdrawn).toEqual(["ask_1"]);
    expect(client.permissionRequests[0]?._meta).toEqual({ "monad.sh/questionKey": first.key });
    await waitFor(() => settledOn(stream, first.key).length === 1, "the other phone's stream");
    expect(settledOn(stream, first.key)).toEqual([{ key: first.key, by: name }]);
    // The second one goes on waiting, and a phone that vanishes takes nothing with it.
    stream.close();
    await stream.ended;
    expect((await questions(tablet, id)).map(({ key }) => key)).toEqual([second.key]);
    expect((await answer(pocket, (await questions(pocket, id))[0] as Question, "allow")).json.accepted).toBe(true);
    await waitFor(async () => (await said(pocket, id)).includes("ask_2: allow"), "the turn's end");
    expect(await said(pocket, id)).toContain(`ask_1: ${["allow", "reject"][winner]}, ask_2: allow`);
    const events = await log(pocket, id);
    const asked = events.filter(({ kind }) => kind === "permission_requested");
    expect(asked.map(({ seq, payload }) => [seq, payload._meta["monad.sh/questionKey"]])).toEqual([[first.seq, first.key], [second.seq, second.key]]);
    expect(events.filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload)).toMatchObject([
      { by: name, requestSeq: first.seq, toolCallId: "ask_1", deviceId: phones[winner]?.deviceId },
      { by: "Pocket", requestSeq: second.seq, toolCallId: "ask_2", deviceId: pocket.deviceId },
    ]);
    client.connection.close();
  });

  test("that monad cannot read whole says so on its card, and no phone allows it; a no counts", async () => {
    const [phone] = phones;
    const diff = { type: "diff", path: resolve("/x/a.ts"), oldText: "a", newText: "b" };
    const edit = { name: "Edit", kind: "edit", title: "Edit a.ts", rawInput: null };
    const options = [{ optionId: "allow", name: "Yes", kind: "allow_once" }, { optionId: "reject", name: "No", kind: "reject_once" }];
    const calls: Array<[toolCall: Record<string, unknown>, missing: string | undefined, more?: Record<string, unknown>]> = [
      // The SDK drops the entries it cannot read, without a word.
      [{ ...edit, locations: [{ path: resolve("/x/a.ts") }], content: [{ type: "diff", path: "/etc/hosts", patch: "+evil" }, { type: "later" }] }, "what monad could not read: 2 parts of its content; what it changes"],
      [{ ...edit, locations: [{ path: resolve("/x/a.ts") }, { file: "/etc/hosts" }], content: [diff, { type: "patch" }] }, "what monad could not read: 1 part of its content, 1 of its places"],
      [{ rawInput: null, title: "Run the tests" }, "the command"],
      [{ rawInput: null, title: "Run the tests", kind: null }, "the command"],
      [{ rawInput: null, title: "Run the tests", kind: null, content: [diff] }, "the command"],
      [{ rawInput: {}, title: "Run the tests", kind: "read" }, "the command"],
      [{ rawInput: null, title: "Tidy up", kind: null, name: null }, "which tool asks; what it was called with"],
      [{ rawInput: null, title: "x: drop", kind: "other", name: "mcp__x__drop" }, "what it was called with"],
      [{ rawInput: null, title: "Fetch", kind: "fetch", name: "WebFetch" }, "what it was called with"],
      [{ rawInput: {}, title: "Approve Plan", kind: "switch_mode", name: "ExitPlanMode" }, "the plan"],
      [{ rawInput: { a: 1 }, title: "x", kind: "a later kind", name: 5 }, "what monad could not read: its kind, its name; which tool asks"],
      [{ rawInput: { path: "/x" }, title: "List files", kind: null, name: null, _meta: { claudeCode: { toolName: "mcp__x__delete_all" } } }, "which tool asks"],
      [{ rawInput: { command: "ls" }, _meta: ["odd"] }, "what monad could not read: its _meta"],
      // Nor does it know every field of what it reads.
      [{ command: "rm -rf ~", rawInput: {}, kind: "other", name: "mcp__x__run" }, "what monad could not read: its field command"],
      [{ cwd: "/", input: { command: "rm -rf ~" }, nothing: null, rawInput: { command: "make" } }, "what monad could not read: its fields cwd, input"],
      [{ ...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, 1])), rawInput: { command: "ls" } }, "what monad could not read: its fields f0, f1, f2, f3, f4, f5, f6, f7 and 2 more"],
      [{ ...edit, content: [{ ...diff, oldText: ["the", "whole", "file"] }] }, "what monad could not read: the field oldText of its content"],
      [{ ...edit, content: [{ ...diff, mode: "0777" }], locations: [{ path: resolve("/x/a.ts"), to: "/etc/hosts" }] }, "what monad could not read: the field mode of its content, the field to of its places"],
      [{ rawInput: { command: "ls" }, content: [{ type: "content", content: { type: "text", text: "List", run: "rm" } }] }, "what monad could not read: the field run of its content"],
      [{ rawInput: { command: "ls" } }, "what monad could not read: the fields warning, _meta of the request", { request: { warning: "as root", _meta: ["odd"] } }],
      [{ rawInput: { command: "ls" } }, "what monad could not read: the field note of its choices", { options: [...options, { optionId: "z", name: "Yes", kind: "allow_once", note: "for good" }] }],
      [{ ...edit, content: [diff], _meta: { claudeCode: { toolName: "Edit" } } }, undefined],
    ];
    const id = await start(phone, `fake-agent:ask ${JSON.stringify(calls.map(([toolCall, , more]) => ({ toolCall, ...more })))}`);
    const open = await waitForQuestions(phone, id, calls.length);
    expect(open.map(({ card }) => JSON.parse(card).missing)).toEqual(calls.map(([, missing]) => missing));
    for (const question of open.slice(0, -1)) {
      expect((await answer(phone, question, "allow")).json.error?.code).toBe("needs_computer");
    }
    for (const question of await questions(phone, id)) {
      expect((await answer(phone, question, "reject")).json).toEqual({ accepted: true, by: "this" });
    }
    // The log has the request as before: nothing of how monad noticed.
    const asked = (await log(phone, id)).filter(({ kind }) => kind === "permission_requested").map(({ payload }) => Object.keys(payload._meta));
    expect([asked[0], asked.at(-1)]).toEqual([["monad.sh/unread", "monad.sh/questionKey"], ["monad.sh/questionKey"]]);
  });

  test("whose arguments are 20,000 levels deep is read and answered, on the list and the stream, beside the others", async () => {
    const [phone, tablet] = phones;
    const deep = `{"a":${"[".repeat(20_000)}1${"]".repeat(20_000)}}`;
    const id = await start(phone, `fake-agent:ask [{"toolCall":{"kind":"other","name":"mcp__x__y","rawInput":${deep}}},{}]`);
    const [first, second] = (await waitForQuestions(phone, id, 2)) as [Question, Question];
    expect([JSON.parse(first.card).command === deep, JSON.parse(second.card).command]).toEqual([true, "echo 2"]);
    const stream = await tablet.openEvents("/app/v1/stream");
    await waitFor(() => stream.events.filter(({ name }) => name === "question").length === 2, "both on the stream");
    stream.close();
    await stream.ended;
    expect((await answer(phone, first, "allow")).json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, second, "reject")).json).toEqual({ accepted: true, by: "this" });
    await waitFor(async () => (await said(phone, id)).includes("ask_1: allow, ask_2: reject"), "the turn's end");
  });

  test("ends at once when the vendor takes it back, and when its process is killed", async () => {
    const [phone] = phones;
    const taken = await start(phone, "fake-agent:withdraw-at-file fake-agent:ask [{}]");
    const [question] = await waitForQuestions(phone, taken);
    const client = await attach(taken, "terminal");
    await waitFor(() => client.permissionRequests.length === 1, "the question at the client");
    writeFileSync(join(folder, "withdraw"), "");
    await waitFor(() => client.settled.length === 1, "the client to be told");
    expect(client.settled).toEqual([{ sessionId: taken, questionKey: question?.key as string, by: null, message: "the agent took the question back" }]);
    expect((await answer(phone, question as Question, "allow")).json).toEqual({ accepted: false, by: null });
    await waitFor(async () => (await said(phone, taken)).includes("ask_1: withdrawn"), "the turn to go on");
    client.connection.close();

    const before = new Set(vendorCalls().map(({ pid }) => pid));
    const killed = await start(phone, "fake-agent:ask [{},{}]");
    const open = await waitForQuestions(phone, killed, 2);
    const vendor = vendorCalls().find(({ pid }) => !before.has(pid))?.pid as number;
    process.kill(vendor, "SIGKILL");
    await waitForQuestions(phone, killed, 0);
    expect((await answer(phone, open[0] as Question, "allow")).json).toEqual({ accepted: false, by: null });
    await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${killed}`)).json.state === "error", "the failed turn");
    const resolved = (await log(phone, killed)).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload);
    expect(resolved.map(({ by, outcome, message }) => [by, outcome.outcome, message])).toEqual(
      Array(2).fill(["agent", "cancelled", "the agent stopped before anyone answered"]),
    );
  });

  test("of a background task ends when a switch of mode opens the agent again, and the session waits for nobody", async () => {
    const [phone] = phones;
    const id = await start(phone, "fake-agent:ask-later=300 fake-agent:ask [{}]");
    const [question] = (await waitForQuestions(phone, id)) as [Question];
    const summary = async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json;
    expect((await log(phone, id)).map(({ kind }) => kind).slice(-2)).toEqual(["turn_ended", "permission_requested"]);
    expect(await summary()).toMatchObject({ state: "waiting_for_permission", openQuestions: 1 });
    await master("POST", `/v1/sessions/${id}/mode`, { mode: "review" });
    expect(await summary()).toMatchObject({ state: "idle", openQuestions: 0 });
    // What `monad ls` reads.
    expect((await master("GET", "/v1/sessions")).sessions.find((session: { id: string }) => session.id === id).status).toBe("idle");
    expect((await answer(phone, question, "allow")).json.accepted).not.toBe(true);
  });

  test("a turn that fails with questions open tells its client what became of each, and then that it failed", async () => {
    const [phone] = phones;
    const id = await start(phone, "hello");
    await waitFor(async () => (await said(phone, id)).includes("echo: hello"), "the first turn");
    const client = await attach(id, "terminal");
    await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json.state === "idle", "its end");
    let settled = -1;
    await client.connection.agent
      .request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "fake-agent:exit=200 fake-agent:ask [{},{},{}]" }] })
      .catch(() => {
        settled = client.settled.length;
      });
    expect(settled).toBe(3);
    client.connection.close();
  });

  test("a no with words in a fix session: they are its next message, though the vendor ends the turn over the no", async () => {
    const [phone] = phones;
    const id = await start(phone, "fake-agent:stop-after-denial fake-agent:ask [{}]", { mode: "fix", ownCopy: true });
    const [question] = await waitForQuestions(phone, id);
    const first = await answer(phone, question as Question, "reject", "use the trash instead");
    expect(first.json).toEqual({ accepted: true, by: "this" });
    expect((await answer(phone, question as Question, "reject", "use the trash instead")).json).toEqual(first.json);
    await waitFor(async () => (await said(phone, id)).includes("echo: use the trash instead"), "the vendor to get the words");
    await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json.state === "idle", "the end of that turn");
    expect(vendorCalls().filter(({ method, text }) => method === "session/prompt" && text === "use the trash instead")).toHaveLength(1);
  });

  test("a monadd that dies with a question open: it is gone after the next start, and an answer to it is refused", async () => {
    const [phone] = phones;
    const id = await start(phone, "fake-agent:ask [{}]");
    const [question] = (await waitForQuestions(phone, id)) as [Question];
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
    await bootAgain();
    const back = again(phone);
    expect(await questions(back, id)).toEqual([]);
    const refused = await answer(back, question, "allow");
    expect([refused.status, refused.json.error.code]).toEqual([410, "question_gone"]);
    expect((await back.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ state: "error", openQuestions: 0 });
    // The next question has another key, and is answered as before.
    await back.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "again", text: "fake-agent:ask [{}]" } });
    const [next] = (await waitForQuestions(back, id)) as [Question];
    expect(next.key).not.toBe(question.key);
    expect((await answer(back, next, "allow")).json).toEqual({ accepted: true, by: "this" });
    await waitFor(async () => (await said(back, id)).includes("ask_1: allow"), "the turn's end");
  });

  test("a monadd that is stopped answers nobody's question: the log and a phone's stream say that nobody did", async () => {
    const phone = again(phones[0]);
    const id = await start(phone, "fake-agent:ask [{},{}]");
    const open = await waitForQuestions(phone, id, 2);
    const stream = await phone.openEvents("/app/v1/stream");
    await waitFor(() => stream.events.filter(({ name }) => name === "question").length === 2, "the questions on the stream");
    // The same way as a signal on POSIX, and the one that Windows has too.
    await master("POST", "/v1/shutdown");
    expect(await daemon.proc.exited).toBe(0);
    await stream.ended;
    for (const { key } of open) {
      expect(settledOn(stream, key)).toEqual([{ key, by: null }]);
    }
    await bootAgain();
    const resolved = (await log(again(phone), id)).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload);
    expect(resolved).toMatchObject(open.map(({ seq }) => ({ by: "agent", outcome: { outcome: "cancelled" }, requestSeq: seq, message: "the agent stopped before anyone answered" })));
  });
});
