import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type DaemonInfo, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, QueueSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, connectClient, initialize, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Writing against a real monadd (decision record 0014, milestone 3b): src/main.ts under bun with a MONAD_HOME of
 * its own, the fake ACP agent as its vendor (logging what each of its processes is asked), test mode, and a phone
 * with a software key. A folder registered over the master listener; a session started with a model, which every
 * vendor process it runs on is set to; its vendor ended for idleness and woken; what of the project's instructions
 * and rules each kind of start gets; a crash in a turn with a queue, and what monadd makes of it at its next start;
 * starts and messages repeated across the restart.
 */

setDefaultTimeout(90_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const ADDRESS = "https://monad-test.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

let root: string;
let home: string;
let vendorLog: string;
let env: Record<string, string>;
let daemon: TestDaemon;
let phone: TestPhone;
let folder: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "f", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "f", GIT_COMMITTER_EMAIL: "f@example.invalid" },
  }).trim();
}

interface Logged {
  pid: number;
  method: string;
  sessionId?: string;
  configId?: string;
  value?: string;
  model?: string;
  text?: string;
  /** What monad told the vendor as it opened the session. */
  options?: {
    options: {
      settingSources?: string[];
      strictMcpConfig?: boolean;
      additionalDirectories?: string[];
      managedSettings?: { permissions: { deny: string[] } };
    };
  };
}

/** What each vendor session was opened with, from the call after the first `skip` on: the settings, no server of the user's, the instructions. */
function opened(skip = 0): unknown[][] {
  return vendorCalls().slice(skip).flatMap(({ method, options }) => {
    const { settingSources, strictMcpConfig, additionalDirectories } = options?.options ?? {};
    return options ? [[method, settingSources, strictMcpConfig, additionalDirectories]] : [];
  });
}

function vendorCalls(): Logged[] {
  return existsSync(vendorLog)
    ? readFileSync(vendorLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Logged)
    : [];
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function appPort(): number | undefined {
  try {
    return (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  } catch {
    return undefined;
  }
}

async function master(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

async function boot(): Promise<void> {
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
}

/** The same phone at the port of the monadd that runs now. */
async function phoneNow(): Promise<TestPhone> {
  await waitFor(() => appPort() !== undefined, "the app listener");
  return phone.at(`http://127.0.0.1:${appPort()}`);
}

async function signedStart(from: TestPhone, body: unknown) {
  return await from.send("POST", "/app/v1/sessions", { body, nonce: await from.challenge() });
}

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-writing-")));
  home = join(root, "home");
  vendorLog = join(root, "vendor.jsonl");
  env = {
    MONAD_APP_TEST: "1",
    MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --log=${vendorLog}`,
    MONAD_IDLE_END_MS: "1500",
  };
  folder = join(root, "work", "app");
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "a.txt"), "a\n");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "first");
  await boot();
  const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
  const pairing = () => fetch(`http://127.0.0.1:${daemon.port}/v1/app/pairing`, { method: "POST", headers });
  expect((await pairing()).status).toBe(409);
  const config = readAppConfig(join(home, "app.json"));
  writeAppConfig({ machineId: config?.machineId as string, address: ADDRESS }, join(home, "app.json"));
  const opened = (await (await pairing()).json()) as OpenPairingResponse;
  phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Phone", login: LOGIN });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  const confirmed = await fetch(`http://127.0.0.1:${daemon.port}/v1/app/pairing/${opened.id}/confirm`, {
    method: "POST",
    headers,
    body: JSON.stringify({ digits: phone.digits() }),
  });
  expect(confirmed.status).toBe(200);
  expect((await phone.collect()).json?.status).toBe("paired");
}, 90_000);

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  for (const pid of new Set(vendorCalls().map((call) => call.pid))) {
    if (alive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  await removeDir(root);
});

describe("writing to a real monadd", () => {
  test("a folder is registered on the computer only, by its real path; a '..' is refused", async () => {
    const dotted = await master("POST", "/v1/projects", { path: `${folder}${sep}..${sep}app` });
    expect([dotted.status, dotted.json.code]).toEqual([400, "folder_refused"]);
    const inState = await master("POST", "/v1/projects", { path: home });
    expect(inState.status).toBe(400);
    const added = await master("POST", "/v1/projects", { path: folder, name: "App" });
    expect(added.status).toBe(201);
    expect(added.json.project).toMatchObject({ name: "App", path: folder });
    expect((await master("GET", "/v1/projects")).json.projects).toHaveLength(1);
    // The phone has no such route.
    expect((await phone.send("POST", "/v1/projects", { body: { path: root } })).status).toBe(404);
    expect((await phone.send("POST", "/app/v1/projects", { body: { path: root } })).status).toBe(404);
    const machine = (await phone.machine()).json;
    expect(machine.capabilities).toEqual(expect.arrayContaining(["start-v1", "prompt-v1", "projects-v1"]));
    expect(machine.backends[0]).toMatchObject({ id: "claude-acp", state: "unknown" });
  });

  test("a start with a model, an idle end, a wake with the model set again, and a watcher that sees it all", async () => {
    const project = (await phone.send("GET", "/app/v1/projects")).json.projects[0];
    const body = {
      projectId: project.id,
      backend: "claude-acp",
      model: "opus",
      mode: "interactive",
      ownCopy: false,
      prompt: { id: "start-1", text: "hello" },
    };
    const sent: Array<Promise<{ status: number; json: any }>> = [];
    for (let index = 0; index < 10; index += 1) {
      sent.push(phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() }));
    }
    const answers = await Promise.all(sent);
    expect(new Set(answers.map((answer) => `${answer.status} ${answer.json.id}`)).size).toBe(1);
    const id = answers[0]?.json.id as string;
    expect(answers[0]?.json).toMatchObject({ model: "opus", writable: true, project: { id: project.id } });
    const watcher = await phone.openEvents(`/app/v1/sessions/${id}/events?after=0`);
    await waitFor(() => vendorCalls().some((call) => call.method === "session/prompt" && call.text === "hello"), "the first turn");
    const first = vendorCalls().filter((call) => call.method !== "start");
    expect(first.map((call) => [call.method, call.configId, call.value ?? call.model])).toEqual([
      ["session/new", undefined, undefined],
      ["session/set_config_option", "model", "opus"],
      ["session/prompt", undefined, "opus"],
    ]);
    const firstPid = first[0]?.pid as number;
    // No turn for 1.5 s: the vendor process ends, the session stays.
    await waitFor(() => !alive(firstPid), "the idle end", 20_000);
    expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ state: "idle", model: "opus" });
    const again = await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "wake", text: "are you there" } });
    expect(again.json).toEqual({ id: "wake", state: "started" });
    await waitFor(() => watcher.events.filter((event) => event.data.includes('"turn_ended"')).length === 2, "the second turn, watched");
    // Every event of the log once, in order, on the one connection the watcher held across the idle end.
    const seqs = watcher.events.filter((event) => event.name === "event").map((event) => Number(event.id));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => index + 1));
    const woken = vendorCalls().filter((call) => call.pid !== firstPid && call.method !== "start");
    expect(woken.map((call) => [call.method, call.configId, call.value ?? call.model])).toEqual([
      ["session/load", undefined, undefined],
      ["session/set_config_option", "model", "opus"],
      ["session/prompt", undefined, "opus"],
    ]);
    watcher.close();
  });

  test("a session the phone started is given the project's instructions, also once it wakes, but no server of the user's; one of the computer's in that folder has both", async () => {
    // The session of the test before this one, new and woken.
    expect(opened()).toEqual([
      ["session/new", ["user"], true, ["."]],
      ["session/load", ["user"], true, ["."]],
    ]);
    const before = vendorCalls().length;
    const computer = connectClient(daemon, "computer");
    await initialize(computer);
    await computer.connection.agent.request(methods.agent.session.new, { cwd: folder, mcpServers: [] });
    expect(opened(before)).toEqual([["session/new", ["user"], undefined, ["."]]]);
    computer.connection.close();
  });

  test("so is one in a copy, in both modes, with the rules that git does not carry into it; a chat has none", async () => {
    const project = (await phone.send("GET", "/app/v1/projects")).json.projects[0];
    mkdirSync(join(folder, ".claude"));
    writeFileSync(join(folder, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Read(./mine)"] } }));
    const start = async (id: string, more: Record<string, unknown>) => {
      const before = vendorCalls().length;
      const started = await signedStart(phone, { backend: "claude-acp", mode: "interactive", ...more, prompt: { id, text: id } });
      expect(started.status).toBe(200);
      const deny = vendorCalls().slice(before).find(({ options }) => options)?.options?.options.managedSettings?.permissions.deny;
      return [opened(before), deny?.includes("Read(./mine)")];
    };
    const instructed = [[["session/new", ["user"], true, ["."]]], true];
    expect(await start("a-copy", { projectId: project.id, ownCopy: true })).toEqual(instructed);
    expect(await start("a-fix", { projectId: project.id, ownCopy: true, mode: "fix" })).toEqual(instructed);
    expect(await start("a-chat", {})).toEqual([[["session/new", ["user"], true, undefined]], false]);
    rmSync(join(folder, ".claude"), { recursive: true });
  });

  /** Another registered folder, with these files committed. */
  async function registered(name: string, fill: (at: string) => void): Promise<{ at: string; id: string }> {
    const at = join(root, "work", name);
    mkdirSync(join(at, ".claude"), { recursive: true });
    git(at, "init", "-q", "-b", "main");
    fill(at);
    git(at, "add", "-A");
    git(at, "commit", "-q", "-m", "first");
    return { at, id: (await master("POST", "/v1/projects", { path: at })).json.project.id };
  }

  // Making a link needs a right of its own on Windows.
  test.skipIf(process.platform === "win32")("instructions that a link leads out of the folder are left out of a copy, and the log says so at the start and at each wake", async () => {
    writeFileSync(join(root, "outside.md"), "x");
    const { id: projectId } = await registered("linked", (at) => symlinkSync(join(root, "outside.md"), join(at, "CLAUDE.md")));
    const before = vendorCalls().length;
    const body = { projectId, backend: "claude-acp", mode: "interactive", ownCopy: true, prompt: { id: "linked", text: "linked" } };
    const { id } = (await signedStart(phone, body)).json;
    const idle = async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json.state === "idle";
    const log = async () => (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json.events as Array<{ kind: string; payload: { message?: string } }>;
    const ended = async (turns: number) => (await log()).filter(({ kind }) => kind === "turn_ended").length === turns;
    const errors = async () => (await log()).filter(({ kind }) => kind === "error").map(({ payload }) => payload.message);
    await waitFor(() => ended(1), "the first turn");
    const { cwd } = (await master("GET", "/v1/sessions")).json.sessions.find((record: { id: string }) => record.id === id);
    const notice = `the model does not get this project's instructions (CLAUDE.md, .claude/CLAUDE.md, .claude/rules): ${join(cwd, "CLAUDE.md")} is a link that leads out of the folder, or nowhere`;
    expect(await errors()).toEqual([notice]);
    await waitFor(idle, "the end of the first turn");
    const { pid } = vendorCalls().slice(before).find(({ method }) => method === "session/new") as Logged;
    await waitFor(() => !alive(pid), "the idle end", 20_000);
    expect((await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "linked-wake", text: "again" } })).json.state).toBe("started");
    await waitFor(() => ended(2), "the second turn");
    expect(await errors()).toEqual([notice, notice]);
    await waitFor(idle, "the end of the second turn");
    expect(opened(before)).toEqual([
      ["session/new", ["user"], true, undefined],
      ["session/load", ["user"], true, undefined],
    ]);
  });

  test("rules of the project's that cannot be read refuse the start with a code of its own, and once they are fixed a new message id starts", async () => {
    const { at, id: projectId } = await registered("strict", (into) => writeFileSync(join(into, ".claude", "settings.json"), "{ // a note\n }"));
    const sessions = async () => (await master("GET", "/v1/sessions")).json.sessions as Array<{ id: string; status: string }>;
    const known = new Set((await sessions()).map(({ id }) => id));
    const body = (id: string, ownCopy: boolean) => ({ projectId, backend: "claude-acp", mode: "interactive", ownCopy, prompt: { id, text: id } });
    const unreadable = {
      error: {
        code: "project_rules_unreadable",
        message: "monad cannot read the permission rules in this project's .claude folder. Fix the file on the computer, then start again.",
      },
    };
    const refusal = async (id: string, ownCopy: boolean) => {
      const { status, json } = await signedStart(phone, body(id, ownCopy));
      return [status, json];
    };
    expect(await refusal("strict-copy", true)).toEqual([409, unreadable]);
    expect(await refusal("strict-folder", false)).toEqual([409, unreadable]);
    expect(vendorCalls().filter(({ text }) => text?.startsWith("strict"))).toEqual([]);
    const made = (await sessions()).filter(({ id }) => !known.has(id));
    expect(made.map(({ status }) => status)).toEqual(["closed", "closed"]);
    writeFileSync(join(at, ".claude", "settings.json"), "{}");
    git(at, "commit", "-q", "-a", "-m", "fixed");
    // The refusal is the answer to that message id for good.
    expect(await refusal("strict-copy", true)).toEqual([409, unreadable]);
    expect(await sessions()).toHaveLength(known.size + 2);
    expect((await signedStart(phone, body("strict-again", true))).status).toBe(200);
  });

  test("a crash in a turn with a queue: idle at the next start, one event, the queue held; repeats run nothing", async () => {
    const project = (await phone.send("GET", "/app/v1/projects")).json.projects.find(({ name }: { name: string }) => name === "App");
    const body = {
      projectId: project.id,
      backend: "claude-acp",
      mode: "fix",
      ownCopy: true,
      prompt: { id: "crash-start", text: "work fake-agent:until-cancel" },
    };
    const started = await signedStart(phone, body);
    expect(started.status).toBe(200);
    const id = started.json.id as string;
    const target = `/app/v1/sessions/${id}/prompt`;
    const sign = async (message: { id: string; text: string }, from = phone) =>
      await from.send("POST", target, { body: message, nonce: await from.challenge() });
    expect((await sign({ id: "q1", text: "one" })).json).toEqual({ id: "q1", state: "queued" });
    expect((await sign({ id: "q2", text: "two" })).json).toEqual({ id: "q2", state: "queued" });
    await waitFor(() => vendorCalls().some((call) => call.text === "work fake-agent:until-cancel"), "the long turn");
    // monadd dies in the turn.
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
    await boot();
    const back = await phoneNow();
    const summary = (await back.send("GET", `/app/v1/sessions/${id}`)).json;
    expect(summary).toMatchObject({ state: "error", writable: true, mode: "fix" });
    const page = (await back.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json;
    const errors = page.events.filter((event: { kind: string }) => event.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toMatchObject({ interrupted: "running" });
    expect(QueueSchema.parse((await back.send("GET", `/app/v1/sessions/${id}/queue`)).json)).toMatchObject({
      held: true,
      prompts: [{ id: "q1" }, { id: "q2" }],
    });
    // The start, and both kinds of message, sent again ten times: nothing runs twice, nothing starts.
    for (let index = 0; index < 10; index += 1) {
      expect((await signedStart(back, body)).json.id).toBe(id);
      expect((await sign({ id: "crash-start", text: "work fake-agent:until-cancel" }, back)).json.state).toBe("started");
      expect((await sign({ id: "q1", text: "one" }, back)).json.state).toBe("queued");
    }
    expect(vendorCalls().filter((call) => call.method === "session/prompt" && call.text === "work fake-agent:until-cancel")).toHaveLength(1);
    // A person sends something: the held queue goes on, oldest first, then the new one.
    expect((await sign({ id: "q3", text: "three" }, back)).json).toEqual({ id: "q3", state: "queued" });
    await waitFor(
      () => ["one", "two", "three"].every((text) => vendorCalls().some((call) => call.method === "session/prompt" && call.text === text)),
      "the queue",
      30_000,
    );
    const order = vendorCalls()
      .filter((call) => call.method === "session/prompt" && ["one", "two", "three"].includes(call.text ?? ""))
      .map((call) => call.text);
    expect(order).toEqual(["one", "two", "three"]);
    // The copy is a worktree on a branch of its own, and gc leaves it while the session is open.
    const cwd = (await master("GET", "/v1/sessions")).json.sessions.find((record: { id: string }) => record.id === id)?.cwd;
    expect(git(folder, "worktree", "list")).toContain(id);
    expect(cwd).toContain(id);
  });

  test("the end of monadd while the vendor takes a model: the message never gets to it, and goes out once at the next start", async () => {
    const stop = async () => {
      expect((await master("POST", "/v1/shutdown")).status).toBe(202);
      expect(await daemon.proc.exited).toBe(0);
    };
    await stop();
    const idleEnd = env.MONAD_IDLE_END_MS as string;
    env.MONAD_IDLE_END_MS = "0"; // The vendor of the first turn is the one that is to take the model.
    await boot();
    env.MONAD_IDLE_END_MS = idleEnd;
    const back = await phoneNow();
    const project = (await back.send("GET", "/app/v1/projects")).json.projects[0];
    const body = { projectId: project.id, backend: "claude-acp", mode: "fix", ownCopy: true, prompt: { id: "to-hold", text: "fake-agent:hold-next-config" } };
    const id = (await signedStart(back, body)).json.id as string;
    const state = async (from: TestPhone) => (await from.send("GET", `/app/v1/sessions/${id}`)).json.state;
    const sends = (text: string) => vendorCalls().filter((call) => call.method === "session/prompt" && call.text === text).length;
    await waitFor(async () => sends(body.prompt.text) === 1 && (await state(back)) === "idle", "the first turn");
    const chosen = await back.send("PUT", `/app/v1/sessions/${id}/options`, { body: { model: "haiku" } });
    expect(chosen.status).toBe(200);
    const send = async (from: TestPhone, message: { id: string; text: string }) =>
      (await from.send("POST", `/app/v1/sessions/${id}/prompt`, { body: message, nonce: await from.challenge() })).json.state;
    const known = vendorCalls().length;
    expect(await send(back, { id: "held-1", text: "before the end" })).toBe("started");
    await waitFor(() => vendorCalls().slice(known).some((call) => call.method === "session/set_config_option"), "the model on its way");
    await stop();
    expect(sends("before the end")).toBe(0);

    await boot();
    const next = await phoneNow();
    expect(QueueSchema.parse((await next.send("GET", `/app/v1/sessions/${id}/queue`)).json)).toMatchObject({ held: true, prompts: [{ id: "held-1" }] });
    const { events } = (await next.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json;
    expect(events.at(-1)).toMatchObject({ kind: "error", payload: { message: "monad stopped before the message was sent. It waits: send a message, and both are sent." } });
    expect(await send(next, { id: "held-2", text: "after the end" })).toBe("queued");
    await waitFor(() => sends("after the end") === 1, "both messages", 30_000);
    expect(sends("before the end")).toBe(1);
  });

  test("a close while the vendor wakes: the message never gets to it, and it does not stay", async () => {
    await master("POST", "/v1/shutdown");
    await daemon.proc.exited;
    // From now on a vendor takes its time to load a session.
    env.MONAD_BACKEND_CMD += " --hold=session/load:3000";
    await boot();
    const back = await phoneNow();
    const project = (await back.send("GET", "/app/v1/projects")).json.projects[0];
    const body = { projectId: project.id, backend: "claude-acp", mode: "fix", ownCopy: true, prompt: { id: "to-close", text: "first" } };
    const id = (await signedStart(back, body)).json.id as string;
    await waitFor(() => vendorCalls().some((call) => call.method === "session/prompt" && call.text === "first"), "the first turn");
    const { pid } = vendorCalls().at(-1) as Logged;
    await waitFor(() => !alive(pid), "the idle end", 30_000);

    // In fix mode such an edit is allowed without a question.
    const { cwd } = (await master("GET", "/v1/sessions")).json.sessions.find((record: { id: string }) => record.id === id);
    const path = join(cwd, "a.txt");
    const edit = JSON.stringify([{ toolCall: { name: "Write", title: "Write a.txt", kind: "edit", rawInput: { file_path: path }, locations: [{ path }] } }]);
    const known = vendorCalls().length;
    const sent = { id: "too-late", text: `fake-agent:ask ${edit}` };
    expect((await back.send("POST", `/app/v1/sessions/${id}/prompt`, { body: sent, nonce: await back.challenge() })).json.state).toBe("started");
    const waking = () => vendorCalls().slice(known);
    await waitFor(() => waking().length > 0, "the wake");
    const closed = await back.send("POST", `/app/v1/sessions/${id}/close`, { body: {} });
    expect([closed.status, closed.json.state]).toEqual([200, "closed"]);

    expect(alive(waking()[0]?.pid as number)).toBe(false);
    expect(waking().map((call) => call.method)).toEqual(["start"]);
    const { events } = (await back.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json;
    expect(events.slice(-3).map((event: { kind: string }) => event.kind)).toEqual(["prompt", "error", "closed"]);
  });
});
