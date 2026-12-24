import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { methods, type RequestError } from "@agentclientprotocol/sdk";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import {
  BACKEND_META_KEY,
  type DaemonInfo,
  ListHarnessesResponseSchema,
  MachineResponseSchema,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  QuestionListSchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { type CodexBench, codexBench, plainCard } from "../../../packages/backends/test/fixtures/codex.ts";
import { command, patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, connectClient, control, endDaemon, initialize, type TestClient, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Codex in a real monadd (decision record 0020): src/main.ts under bun with a MONAD_HOME of its own, the pinned Codex behind the
 * gate, a model server on loopback and a made-up sign-in. A person starts the session at the computer and answers on a phone.
 */

setDefaultTimeout(120_000);

const WINDOWS = process.platform === "win32";
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path}` : `touch ${path}`);
const TALKS = "Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";

let bench: CodexBench;
let daemon: TestDaemon;
let phone: TestPhone;
let projectId: string;
const clients: TestClient[] = [];

/** One of these is killed, and leaves the folder of each start then: in the bench's, which goes at the end. */
function boot(): Promise<TestDaemon> {
  const temporary = join(bench.root, "temporary");
  mkdirSync(temporary, { recursive: true });
  const folders = { HOME: bench.env.HOME as string, USERPROFILE: bench.env.HOME as string, TMPDIR: temporary, TEMP: temporary, TMP: temporary };
  return bootDaemon(bench.state, { ...folders, MONAD_APP_TEST: "1", MONAD_CODEX_TEST_SERVER: bench.model.url }, ["--app-port", "0"]);
}

async function master(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

/** A client as the command line is one. */
async function client(): Promise<TestClient> {
  const made = connectClient(daemon, "terminal");
  made.holdPermissions = true;
  clients.push(made);
  await initialize(made);
  return made;
}

/** A session with Codex, as `monad run --backend codex-acp` opens one. */
async function open(by: TestClient): Promise<string> {
  const opened = await by.connection.agent.request(methods.agent.session.new, { cwd: bench.repo, mcpServers: [], _meta: { [BACKEND_META_KEY]: "codex-acp" } });
  expect(opened._meta?.[BACKEND_META_KEY]).toBe("codex-acp");
  return opened.sessionId;
}

const say = (by: TestClient, sessionId: string, text: string) =>
  by.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

async function question(sessionId: string): Promise<Question> {
  let found: Question | undefined;
  await waitFor(async () => {
    found = QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions.find((each) => each.sessionId === sessionId);
    return found !== undefined;
  }, "a question on the phone");
  return found as Question;
}

const answer = (asked: Question, choiceId: string, note?: string) =>
  phone.send("POST", `/app/v1/sessions/${asked.sessionId}/permissions/${asked.key}`, {
    body: { cardSha256: sha256Hex(asked.card), choiceId, ...(note === undefined ? {} : { note }) },
    nonce: asked.nonce,
  });

const log = async (id: string): Promise<Array<{ kind: string; payload: any }>> => (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end&limit=1000`)).json.events;

beforeAll(async () => {
  bench = codexBench();
  daemon = await boot();
  await master("POST", "/v1/app/pairing"); // Refused, and makes the machine id.
  const config = join(bench.state, "app.json");
  writeAppConfig({ machineId: readAppConfig(config)?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, config);
  const opened = (await master("POST", "/v1/app/pairing")).json as OpenPairingResponse;
  phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Pocket", login: "phone-owner@example.com" });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  await phone.collect();
  await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
  expect((await phone.collect()).json?.status).toBe("paired");
  projectId = (await master("POST", "/v1/projects", { path: bench.repo, name: "App" })).json.project.id;
});

afterAll(async () => {
  clients.forEach(({ connection }) => connection.close());
  if (daemon) {
    await endDaemon(daemon);
  }
  await bench?.close();
});

test("the list at the computer has Codex right after Claude Code; a phone's has not, and a start from it is refused", async () => {
  const here = ListHarnessesResponseSchema.parse(await control(daemon, "/v1/harness")).backends;
  expect(here.map(({ id }) => id).slice(0, 2)).toEqual(["claude-acp", "codex-acp"]);
  expect(here[1]).toEqual({ id: "codex-acp", name: "Codex", state: "ready", harness: { id: "codex", name: "Codex" }, version: "0.179.0" });
  const { json } = await phone.machine();
  expect(MachineResponseSchema.parse(json).backends?.map(({ id }) => id)).not.toContain("codex-acp");
  expect(JSON.stringify(json)).not.toMatch(/codex/i);
  const start = async (backend: string) => {
    const body = { projectId, backend, mode: "interactive", ownCopy: false, prompt: { id: `first-${backend}`, text: "go" } };
    const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
    return { status, error: json.error };
  };
  expect(await start("codex-acp")).toEqual(await start("nobody-acp"));
  expect((await start("codex-acp")).error).toMatchObject({ code: "backend_unavailable" });
  expect(bench.model.requests).toEqual([]);
});

test("a session from the computer is on the phone with its log and its questions, and a yes from there counts, once", async () => {
  const terminal = await client();
  const id = await open(terminal);
  const file = join(bench.repo, "made.txt");
  bench.model.next.push(command(touch("made.txt")), patch("*** Add File: written.txt", "+hello"));
  const turn = say(terminal, id, "make both");
  const first = await question(id);
  expect(plainCard(JSON.parse(first.card))).toMatchObject({
    title: touch("made.txt"),
    kind: "execute",
    command: touch("made.txt"),
    folder: bench.repo,
    reason: "With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.",
  });
  expect(JSON.parse(first.card).missing).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  expect((await answer(first, "allow_once")).json).toEqual({ accepted: true, by: "this" });
  await waitFor(() => existsSync(file), "the file that the command makes");
  let second = first;
  await waitFor(async () => {
    second = await question(id);
    return second.key !== first.key;
  }, "the second question");
  expect(JSON.parse(second.card)).toMatchObject({ kind: "edit", changes: [{ path: join(bench.repo, "written.txt"), new: "hello\n" }] });
  expect(existsSync(join(bench.repo, "written.txt"))).toBe(false);
  expect((await answer(second, "allow_once")).json).toEqual({ accepted: true, by: "this" });
  expect((await turn).stopReason).toBe("end_turn");
  expect(readFileSync(join(bench.repo, "written.txt"), "utf8")).toBe("hello\n");
  const events = await log(id);
  expect(events.filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload.by)).toEqual(["Pocket", "Pocket"]);
  const { sessions } = (await phone.send("GET", "/app/v1/sessions")).json;
  expect(sessions.find((session: { id: string }) => session.id === id)).toMatchObject({ backend: "codex-acp", mode: "interactive" });
});

test("a message from the phone goes to Codex, a command of Codex's own does not, and nobody can have it stop asking", async () => {
  const terminal = await client();
  const id = await open(terminal);
  let count = 0;
  const send = async (text: string) => {
    count += 1;
    const { status, json } = await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `from-phone-${count}`, text }, nonce: await phone.challenge() });
    return { status, error: json.error };
  };
  const before = bench.model.requests.length;
  expect(await send("/mcp list")).toEqual({ status: 400, error: { code: "command_refused", message: "This command works only in Codex's own terminal." } });
  expect(bench.model.requests).toHaveLength(before);
  expect((await send("hello from the phone")).status).toBe(200);
  await waitFor(async () => (await log(id)).some(({ kind }) => kind === "turn_ended"), "the end of the turn");
  expect(JSON.stringify(bench.model.requests.at(-1)?.input)).toContain("hello from the phone");
  // What it runs with is Codex's own list, and a phone changes it as it does with Claude.
  const options = (await phone.send("GET", `/app/v1/sessions/${id}/options`)).json;
  expect(options.models.filter((model: { id: string }) => !/^gpt-\d/.test(model.id))).toEqual([]);
  // On Windows no agent decides by itself yet, and that comes first.
  const auto =
    process.platform === "win32"
      ? { reason: "not_available", message: "The mode in which the agent decides by itself is not available yet." }
      : { reason: "harness_cannot", message: "This agent has no judge that could decide by itself. Only Claude Code has one." };
  expect(options.permissions).toEqual([
    { id: "ask", offered: true },
    { id: "auto", offered: false, ...auto },
    { id: "skip", offered: false, reason: "harness_cannot", message: "With Codex every session asks before each command and each change. That cannot be turned off yet." },
  ]);
  const choose = async (body: object) => (await phone.send("PUT", `/app/v1/sessions/${id}/options`, { body, nonce: await phone.challenge() })).status;
  expect([await choose({ effort: "high" }), await choose({ model: "gpt-6.2-sol" }), await choose({ model: "opus" })]).toEqual([200, 200, 400]);
  expect(await choose({ backend: "claude-acp" })).not.toBe(200);
  // The same words as a no with a note: the no is not taken either, so that the person can say it again.
  bench.model.next.push(command(touch("never.txt")));
  expect((await send("and now this")).status).toBe(200);
  const asked = await question(id);
  expect((await answer(asked, "decline", "/mcp list")).json.error).toEqual({ code: "command_refused", message: "This command works only in Codex's own terminal." });
  expect((await answer(await question(id), "decline")).json.accepted).toBe(true); // A number of a question is good once.
  await waitFor(async () => (await log(id)).filter(({ kind }) => kind === "turn_ended").length === 2, "the end of the second turn");
  expect(existsSync(join(bench.repo, "never.txt"))).toBe(false);
  expect([bench.model.requests.at(-1)?.model, bench.model.efforts.at(-1)]).toEqual(["gpt-6.2-sol", "low"]);
});

test("a review, a fix and a mixed session take another one, and the refusal says which", async () => {
  const pr = { repo: "a/b", number: 1, title: "t", headSha: "0".repeat(40), baseRef: "main", url: "https://example.com/1" };
  const review = await master("POST", "/v1/review", { repoRoot: bench.repo, pr, backend: "codex-acp" });
  expect(review).toEqual({ status: 400, json: { error: TALKS } });
  const terminal = await client();
  const id = await open(terminal);
  for (const mode of ["review", "fix"]) {
    expect((await master("POST", `/v1/sessions/${id}/mode`, { mode })).json).toEqual({ error: TALKS });
  }
});

test("a monadd that is killed at a question: the next one goes on with the conversation, and nothing ran", async () => {
  const terminal = await client();
  const id = await open(terminal);
  await say(terminal, id, "remember the word heron");
  bench.model.next.push(command(touch("killed.txt")));
  void say(terminal, id, "go").catch(() => {});
  const asked = await question(id);
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  daemon = await boot();
  const { appPort } = JSON.parse(readFileSync(join(bench.state, "monadd.json"), "utf8")) as DaemonInfo;
  let port = appPort;
  await waitFor(() => {
    port = (JSON.parse(readFileSync(join(bench.state, "monadd.json"), "utf8")) as DaemonInfo).appPort;
    return port !== undefined;
  }, "the app listener");
  phone = phone.at(`http://127.0.0.1:${port}`);
  expect((await answer(asked, "allow_once")).status).not.toBe(200);
  const again = await client();
  await again.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] });
  expect((await say(again, id, "what was the word")).stopReason).toBe("end_turn");
  const input = JSON.stringify(bench.model.requests.at(-1)?.input);
  expect(input.split("remember the word heron")).toHaveLength(2);
  expect(input.split("what was the word")).toHaveLength(2);
  expect(existsSync(join(bench.repo, "killed.txt"))).toBe(false);
});

test("without a sign-in the start says how to sign in, and the list says it too", async () => {
  const signIn = join(bench.codexHome, "auth.json");
  const kept = readFileSync(signIn);
  await Bun.file(signIn).delete();
  try {
    const terminal = await client();
    const refused = await open(terminal).then(
      () => undefined,
      (error: RequestError) => JSON.stringify([error.message, error.data]),
    );
    expect(refused).toContain("Codex is not signed in. On the computer run: monad harness login codex");
    // One that Codex cannot read is none either, and the same command puts another in its place.
    for (const broken of [undefined, "", "{x"]) {
      if (broken !== undefined) {
        writeFileSync(signIn, broken, { mode: 0o600 });
      }
      const entry = ListHarnessesResponseSchema.parse(await control(daemon, "/v1/harness")).backends[1];
      expect(entry).toMatchObject({ id: "codex-acp", state: "not_signed_in" });
    }
  } finally {
    writeFileSync(signIn, kept, { mode: 0o600 });
  }
});
