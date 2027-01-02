import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { Attachments, type BackendHooks, type SessionBackend, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  DeviceIdSchema,
  MachineResponseSchema,
  type OpenPairingResponse,
  ProjectListSchema,
  PROMPT_TEXT_MAX_BYTES,
  PromptReceiptSchema,
  parseProofPairingLink,
  type ProofPairingLink,
  QueueNewsSchema,
  QueueSchema,
  QueueWithSignaturesSchema,
  SessionOptionsSchema,
  SessionSummarySchema,
  sha256Hex,
  ULTRACODE,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { jpeg } from "../../../packages/engine/test/fixtures/jpeg.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList } from "../src/harnesses.ts";
import { type PhoneResponse, type SendOptions, TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * What a paired phone writes (decision record 0014, milestone 3b), through the app listener in this process on a
 * real socket, with a real SessionManager over backends whose turns a test ends: a start in a registered folder,
 * its own copy or a chat; a message, signed when the session is in fix mode at that moment; the queue; cancel and
 * close; and every new route with each wrong kind of authentication.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://machine.example.ts.net:7443";
const ADDRESS_HOST = "machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

class Backend implements SessionBackend {
  turns: Array<{ params: PromptRequest; end: (stopReason?: PromptResponse["stopReason"]) => void }> = [];
  cancels = 0;
  constructor(readonly hooks: BackendHooks) {}
  prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    beforeSend();
    return new Promise((resolve) => this.turns.push({ params, end: (stopReason = "end_turn") => resolve({ stopReason }) }));
  }
  async cancel(): Promise<void> {
    this.cancels += 1;
    for (const turn of this.turns) {
      turn.end("cancelled");
    }
  }
  async close(): Promise<void> {}
}

interface Setup {
  door: AppDoor;
  manager: SessionManager;
  store: SessionStore;
  home: string;
  root: string;
  env: Record<string, string | undefined>;
  backends: Map<string, Backend>;
  /** Holds every backend's start until it resolves, when set; also after an abort when it `hangs`. */
  gate: { wait?: Promise<void>; hangs?: boolean };
}

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const IDENTITY = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  // Jobs on GitHub's machines hung twice in a git that a test waits for, and nobody knows why. With a limit the test is red by its name.
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...IDENTITY } }).trim();
}

function repo(at: string): string {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  writeFileSync(join(at, "a.txt"), "a\n");
  git(at, "add", "-A");
  git(at, "commit", "-q", "-m", "first");
  return at;
}

function open(root: string, s?: Pick<Setup, "backends" | "gate">): Setup {
  const home = join(root, "monad-home");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, MONAD_HOME: home };
  if (!existsSync(join(home, "app.json"))) {
    writeAppConfig({ machineId: crypto.randomUUID(), address: ADDRESS }, join(home, "app.json"));
  }
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const backends = s?.backends ?? new Map<string, Backend>();
  const gate = s?.gate ?? {};
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    shutdownStartWaitMs: 100,
    createBackend: async (record, hooks, signal) => {
      // As with the real vendor, a start that is aborted ends at once.
      const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      aborted.catch(() => {});
      await Promise.race([gate.wait, ...(gate.hangs ? [] : [aborted])]);
      if (record.model === "refused-by-vendor") {
        const { SessionOptionError } = await import("@aaroncx/engine");
        throw new SessionOptionError("model", "the vendor does not offer it");
      }
      const backend = new Backend(hooks);
      backends.set(record.id, backend);
      return backend;
    },
  });
  const door = new AppDoor({
    manager,
    store,
    env,
    harnesses: () =>
      harnessList({ state: "unknown" }, {
        models: [{ id: "native:openai-compatible/qwen", model: "qwen" }],
        unready: [{ provider: "openai", wrong: { hint: "", detail: "" } }],
      }, { machine: "Mac mini", secret: "" }),
    dbPath: join(home, "monad.db"),
    configPath: join(home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    machineFeedIntervalMs: 20,
    log: () => {},
  });
  return { door, manager, store, home, root, env, backends, gate };
}

function setup(): Setup {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-writing-")));
  const s = open(root);
  let closed = false;
  cleanups.push(async () => {
    if (!closed) {
      closed = true;
      await close(s);
    }
    await removeDir(root);
  });
  return s;
}

async function close(s: Setup): Promise<void> {
  await s.door.close();
  await s.manager.shutdown().catch(() => {});
  s.store.close();
}

async function pairedPhone(s: Setup, name = "Phone"): Promise<TestPhone> {
  const answer = await s.door.openPairing();
  const opened = answer.body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, keyKind: "secure-enclave", login: LOGIN, host: ADDRESS_HOST });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect(s.door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

/** A request signed with a fresh nonce. */
async function signed(phone: TestPhone, method: string, target: string, body: unknown, options: SendOptions = {}) {
  return await phone.send(method, target, { body, nonce: await phone.challenge(), ...options });
}

const newSession = (prompt: { id: string; text: string; attachments?: unknown[] }, extra: Record<string, unknown> = {}) => ({
  backend: "claude-acp",
  mode: "interactive",
  ownCopy: false,
  prompt,
  ...extra,
});

async function start(phone: TestPhone, body: unknown) {
  return await signed(phone, "POST", "/app/v1/sessions", body);
}

function promptsOf(store: SessionStore, id: string): Array<{ id: unknown; device: unknown; text: unknown }> {
  return store.replayKinds(id, ["prompt"]).map((event) => {
    const payload = event.payload as { prompt: Array<{ text: string }>; _meta?: Record<string, unknown> };
    return { id: payload._meta?.["monad.sh/promptId"], device: payload._meta?.["monad.sh/device"], text: payload.prompt[0]?.text };
  });
}

describe("starting a session", () => {
  test("in a registered folder, its own copy, or a plain chat; with what the summary shows", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const folder = repo(join(s.root, "work", "app"));
    const project = s.door.projects.add(folder);

    const listed = ProjectListSchema.parse((await phone.send("GET", "/app/v1/projects")).json);
    expect(listed.projects).toEqual([{ id: project.id, name: "app", branch: "main", hasChanges: false, lastSessionAt: null, folder: null }]);
    expect(JSON.stringify(listed)).not.toContain(s.root);

    const direct = await start(phone, newSession({ id: "p-direct", text: "Look at the build" }, { projectId: project.id }));
    expect(direct.status).toBe(200);
    const summary = SessionSummarySchema.parse(direct.json);
    expect(summary).toMatchObject({ project: { id: project.id, name: "app" }, writable: true, mode: "interactive", state: "running" });
    expect(s.store.get(summary.id)?.cwd).toBe(folder);
    expect(promptsOf(s.store, summary.id)).toEqual([{ id: "p-direct", device: phone.deviceId, text: "Look at the build" }]);

    const fix = await start(phone, newSession({ id: "p-fix", text: "Fix the login" }, { projectId: project.id, mode: "fix", ownCopy: true }));
    expect(fix.status).toBe(200);
    const copy = s.store.get(fix.json.id);
    expect(copy).toMatchObject({ mode: "fix", trust: "untrusted" });
    expect(copy?.cwd.startsWith(join(s.home, "worktrees"))).toBe(true);
    expect(git(copy?.cwd as string, "rev-parse", "--abbrev-ref", "HEAD")).toMatch(/^monad\/fix-the-login-[0-9a-f]{6}$/);
    expect(fix.json).toMatchObject({ project: { id: project.id }, writable: true });

    const chat = await start(phone, newSession({ id: "p-chat", text: "Just a question" }, { projectId: null }));
    expect(chat.status).toBe(200);
    expect(chat.json).toMatchObject({ project: null, writable: true });
    expect(s.store.get(chat.json.id)?.cwd).toBe(join(s.home, "worktrees", "chat", chat.json.id));

    const native = await start(phone, newSession({ id: "p-native", text: "hi" }, { backend: "native:openai-compatible/qwen", model: "qwen" }));
    expect(native.json).toMatchObject({ backend: "native:openai-compatible/qwen", model: "qwen", effort: null });

    const lastSession = ProjectListSchema.parse((await phone.send("GET", "/app/v1/projects")).json).projects[0]?.lastSessionAt;
    expect(lastSession).not.toBeNull();
  });

  test("refuses what a phone may not start, with a code of its own, and makes nothing", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    s.store.writing.setCatalog("claude-acp", { models: [{ id: "opus", name: "Opus", efforts: ["low", "high"] }, { id: "haiku", name: "Haiku" }] });
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ mode: "review", projectId: project.id }, 400, "mode_refused"],
      [{ mode: "fix", projectId: project.id }, 400, "mode_refused"],
      [{ mode: "fix", ownCopy: true }, 400, "mode_refused"],
      [{ ownCopy: true }, 400, "invalid_request"],
      [{ mode: "plan" }, 400, "mode_refused"],
      [{ backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1" }, 400, "backend_unavailable"],
      [{ backend: "native:openai-compatible/llama" }, 400, "backend_unavailable"],
      // In the list, but only to say that no model of it can run.
      [{ backend: "native:openai" }, 400, "backend_unavailable"],
      [{ backend: "native:openai/no-key" }, 400, "backend_unavailable"],
      [{ backend: "codex-acp" }, 400, "backend_unavailable"],
      [{ backend: "native:openai-compatible/qwen", model: "llama" }, 400, "model_unavailable"],
      [{ backend: "native:openai-compatible/qwen", effort: "high" }, 400, "effort_unavailable"],
      [{ model: "gpt-9" }, 400, "model_unavailable"],
      [{ model: "opus", effort: "max" }, 400, "effort_unavailable"],
      [{ projectId: crypto.randomUUID() }, 404, "project_unavailable"],
      [{ projectId: "../../etc" }, 404, "project_unavailable"],
      [{ cwd: "/etc" }, 400, "invalid_request"],
      [{ command: ["sh"] }, 400, "invalid_request"],
      [{ env: { A: "b" } }, 400, "invalid_request"],
      [{ mcpServers: [] }, 400, "invalid_request"],
    ];
    for (const [index, [extra, status, code]] of cases.entries()) {
      const response = await start(phone, newSession({ id: `refused-${index}`, text: "no" }, extra));
      expect({ extra, status: response.status, code: response.json?.error?.code }).toEqual({ extra, status, code });
      expect(JSON.stringify(response.json)).not.toContain(s.root);
    }
    // Wrong in more than one way: its mode is named first, then its model or effort, then the command, then the folder.
    const more = [
      [{ mode: "review", model: "opus", effort: "max" }, "mode_refused"],
      [{ model: "opus", effort: "max" }, "effort_unavailable"],
      [{ projectId: crypto.randomUUID() }, "command_refused"],
    ] as const;
    for (const [index, [extra, code]] of more.entries()) {
      const response = await start(phone, newSession({ id: `more-${index}`, text: "/plugin" }, extra));
      expect({ extra, code: response.json?.error?.code }).toEqual({ extra, code });
    }
    // A model the vendor refuses when it starts: refused too, the session closed, and a repeat says the same.
    const refused = newSession({ id: "vendor-refuses", text: "no" }, { model: "refused-by-vendor" });
    s.store.writing.setCatalog("claude-acp", null);
    expect((await start(phone, refused)).json.error.code).toBe("model_unavailable");
    expect((await start(phone, refused)).json.error.code).toBe("model_unavailable");
    expect(s.manager.list().map((record) => record.status)).toEqual(["closed"]);
    expect(s.store.replayKinds(s.manager.list()[0]?.id as string, ["prompt"])).toEqual([]);
    // A command that acts by itself, before a folder is made for it; to another agent it is a text like any other.
    const command = await start(phone, newSession({ id: "command", text: "/plugin" }, { projectId: project.id, ownCopy: true }));
    expect([command.status, command.json.error]).toEqual([400, { code: "command_refused", message: "This command works only in Claude's own terminal." }]);
    expect(s.manager.list()).toHaveLength(1);
    expect(git(project.path, "worktree", "list").split("\n")).toHaveLength(1);
    expect((await start(phone, newSession({ id: "text", text: "/plugin" }, { backend: "native:openai-compatible/qwen" }))).status).toBe(200);
    // A text over 256 KB.
    const long = await start(phone, newSession({ id: "long", text: "x".repeat(256 * 1024 + 1) }));
    expect(long.json.error.code).toBe("invalid_request");
  });

  test("takes a model that the list does not have where the folder's own settings can offer it, and the vendor decides", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const models = [{ id: "opus", name: "Opus", efforts: ["low"] }];
    s.store.writing.setCatalog("claude-acp", { models });
    const choice = { model: "of-this-folder", effort: "max" };
    for (const [index, where] of [{ projectId: project.id }, { projectId: project.id, mode: "fix", ownCopy: true }].entries()) {
      const { status, json } = await start(phone, newSession({ id: `there-${index}`, text: "yes" }, { ...where, ...choice }));
      expect([status, json.model, json.effort]).toEqual([200, "of-this-folder", "max"]);
    }
    const refused = await start(phone, newSession({ id: "refused", text: "no" }, { projectId: project.id, model: "refused-by-vendor" }));
    expect([refused.status, refused.json.error.code]).toEqual([400, "model_unavailable"]);
    // A chat has a folder of monad's own, without settings.
    const chat = await start(phone, newSession({ id: "chat", text: "no" }, choice));
    expect([chat.status, chat.json.error.code]).toEqual([400, "model_unavailable"]);
  });

  test("takes ultracode for a chat, a project and a copy of it, and not for fix mode, also where the list has it", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    s.store.writing.setCatalog("claude-acp", { models: [{ id: "opus", name: "Opus", efforts: ["xhigh", ULTRACODE] }] });
    const choice = { model: "opus", effort: ULTRACODE };
    for (const [index, where] of [{}, { projectId: project.id }, { projectId: project.id, ownCopy: true }].entries()) {
      const { status, json } = await start(phone, newSession({ id: `ultracode-${index}`, text: "yes" }, { ...where, ...choice }));
      expect([status, json.effort]).toEqual([200, ULTRACODE]);
    }
    const sessions = s.manager.list().length;
    const fix = await start(phone, newSession({ id: "fix", text: "no" }, { projectId: project.id, mode: "fix", ownCopy: true, ...choice }));
    expect([fix.status, fix.json.error]).toEqual([
      400,
      { code: "effort_unavailable", message: "Ultracode is not there in fix mode, in a picked folder, or where Claude decides by itself." },
    ]);
    expect(s.manager.list()).toHaveLength(sessions);
  });

  test("a copy that git cannot make: the phone hears whether a commit is missing, and without the copy it starts", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const empty = join(s.root, "work", "empty");
    mkdirSync(empty, { recursive: true });
    git(empty, "init", "-q");
    const project = s.door.projects.add(empty);
    const copy = (id: string, projectId: string) => start(phone, newSession({ id, text: "Fix the login" }, { projectId, ownCopy: true }));
    const first = await copy("no-commit", project.id);
    expect([first.status, first.json.error]).toEqual([
      502,
      { code: "start_failed", message: 'The branch of this folder has no commit yet, so there is nothing to make a copy of. Make one on the computer, or switch off "In its own copy".' },
    ]);
    expect((await start(phone, newSession({ id: "itself", text: "Fix the login" }, { projectId: project.id }))).status).toBe(200);
    // Something else in the way: monad's folder for copies is a file.
    const other = s.door.projects.add(repo(join(s.root, "work", "app")));
    rmSync(join(s.home, "worktrees"), { recursive: true, force: true });
    writeFileSync(join(s.home, "worktrees"), "");
    const second = await copy("in-the-way", other.id);
    expect([second.status, second.json.error]).toEqual([
      502,
      { code: "start_failed", message: 'monad could not make a copy of this folder, so nothing was started. Try again, or switch off "In its own copy".' },
    ]);
  });

  test("the same start ten times at once makes one session, and once more after a restart gives it back", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const body = newSession({ id: "once", text: "Fix it" }, { projectId: project.id, mode: "fix", ownCopy: true });
    s.gate.wait = Bun.sleep(600);
    // Ten in flight together, each signed with a nonce of its own: a device holds at most 8 open nonces, so each is
    // asked for just before its request goes out, and the earlier ones are spent by then.
    const sent: Array<Promise<{ status: number; json: any }>> = [];
    for (let index = 0; index < 10; index += 1) {
      sent.push(phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() }));
    }
    const answers = await Promise.all(sent);
    expect(answers.map((answer) => answer.status)).toEqual(Array.from({ length: 10 }, () => 200));
    const ids = new Set(answers.map((answer) => answer.json.id));
    expect(ids.size).toBe(1);
    const id = [...ids][0] as string;
    expect(s.manager.list()).toHaveLength(1);
    expect(git(join(s.root, "work", "app"), "worktree", "list").split("\n")).toHaveLength(2);
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the first turn");
    // The same id with another body is refused.
    const other = await start(phone, { ...body, prompt: { id: "once", text: "something else" } });
    expect([other.status, other.json.error.code]).toEqual([409, "prompt_id_reused"]);

    s.backends.get(id)?.turns[0]?.end();
    await close(s);
    const again = open(s.root, s);
    Object.assign(s, again);
    const back = await pairedPhoneAgain(again, phone);
    const again10: Array<Promise<{ status: number; json: any }>> = [];
    for (let index = 0; index < 10; index += 1) {
      again10.push(back.send("POST", "/app/v1/sessions", { body, nonce: await back.challenge() }));
    }
    const repeated = await Promise.all(again10);
    expect(repeated.map((answer) => [answer.status, answer.json.id])).toEqual(Array.from({ length: 10 }, () => [200, id]));
    expect(again.manager.list()).toHaveLength(1);
    expect(promptsOf(again.store, id)).toHaveLength(1);
  });
});

describe("the id of a start that is used for another one", () => {
  const MESSAGE = "This message id was already used for something else.";
  const refused = ({ status, json }: PhoneResponse) => ({ status, json });

  test("is refused with the session that has it, to the phone that used it and to no other", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const body = (text: string, more: object = {}) => newSession({ id: "once", text }, { projectId: project.id, ...more });
    const id = (await start(phone, body("Fix it"))).json.id as string;
    const used = { status: 409, json: { error: { code: "prompt_id_reused", message: MESSAGE, sessionId: id } } };
    expect(refused(await start(phone, body("Something else")))).toEqual(used);
    expect(refused(await signed(phone, "POST", "/app/v1/sessions?permissions=skip", body("Fix it")))).toEqual(used);
    expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ id });

    // For another phone the id is a new one: it gets a session of its own, and never hears of this.
    const other = await pairedPhone(s, "Other");
    const theirs = (await start(other, body("Something else"))).json.id as string;
    expect(theirs).not.toBe(id);
    expect((await start(other, body("Fix it"))).json.error.sessionId).toBe(theirs);
    expect((await start(phone, body("Something else"))).json.error.sessionId).toBe(id);

    // A message's id is used in the session that the phone named itself, so there is nothing to say.
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the first turn");
    expect(refused(await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "once", text: "again" } }))).toEqual({
      status: 409,
      json: { error: { code: "prompt_id_reused", message: MESSAGE } },
    });
  });

  test("names the closed session of a start that failed, and none that the phone cannot read", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const body = (text: string, model?: string) => newSession({ id: "once", text }, { projectId: project.id, ...(model ? { model } : {}) });
    expect((await start(phone, body("Fix it", "refused-by-vendor"))).json.error).toEqual({ code: "model_unavailable", message: expect.any(String) });
    const { error } = (await start(phone, body("Fix it"))).json;
    expect(error).toEqual({ code: "prompt_id_reused", message: MESSAGE, sessionId: s.manager.list()[0]?.id });
    const session = `/app/v1/sessions/${error.sessionId}`;
    expect((await phone.send("GET", session)).json).toMatchObject({ state: "closed" });

    const read = spyOn(s.store, "listing").mockImplementation(() => undefined);
    cleanups.push(() => read.mockRestore());
    expect((await phone.send("GET", session)).status).toBe(404);
    expect((await start(phone, body("Fix it"))).json).toEqual({ error: { code: "prompt_id_reused", message: MESSAGE } });
  });
});

/** The same phone, at the port of a door opened anew on the same state. */
async function pairedPhoneAgain(s: Setup, phone: TestPhone): Promise<TestPhone> {
  await s.door.start();
  await waitFor(() => s.door.port !== undefined, "the listener");
  return phone.at(`http://127.0.0.1:${s.door.port}`);
}

describe("a message", () => {
  async function chatSession(s: Setup, phone: TestPhone, extra: Record<string, unknown> = {}): Promise<string> {
    const project = s.door.projects.add(repo(join(s.root, "work", `app-${crypto.randomUUID().slice(0, 6)}`)));
    const started = await start(phone, newSession({ id: crypto.randomUUID(), text: "first" }, { projectId: project.id, ...extra }));
    expect(started.status).toBe(200);
    const id = started.json.id as string;
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the first turn");
    s.backends.get(id)?.turns[0]?.end();
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    return id;
  }

  test("sent ten times at once runs once; another text under its id is refused; queued during a turn", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const id = await chatSession(s, phone);
    const target = `/app/v1/sessions/${id}/prompt`;
    const answers = await Promise.all(Array.from({ length: 10 }, () => phone.send("POST", target, { body: { id: "m1", text: "again" } })));
    expect(answers.map((answer) => PromptReceiptSchema.parse(answer.json))).toEqual(Array.from({ length: 10 }, () => ({ id: "m1", state: "started" })));
    const reused = await phone.send("POST", target, { body: { id: "m1", text: "another" } });
    expect([reused.status, reused.json.error.code]).toEqual([409, "prompt_id_reused"]);
    const queued = await phone.send("POST", target, { body: { id: "m2", text: "then this" } });
    expect(queued.json).toEqual({ id: "m2", state: "queued" });
    const queue = QueueSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json);
    expect(queue).toEqual({ sessionId: id, held: false, prompts: [{ id: "m2", text: "then this", queuedAt: expect.any(String), deviceId: phone.deviceId as string }] });
    const backend = s.backends.get(id) as Backend;
    await waitFor(() => backend.turns.length === 2, "the turn");
    backend.turns[1]?.end();
    await waitFor(() => backend.turns.length === 3, "the queued one");
    backend.turns[2]?.end();
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual([expect.any(String), "m1", "m2"]);
  });

  test("to a session in fix mode it must be signed: without, for another session, and with a mode that changed", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const fix = await chatSession(s, phone, { mode: "fix", ownCopy: true });
    const other = await chatSession(s, phone);
    const target = `/app/v1/sessions/${fix}/prompt`;
    const body = { id: "f1", text: "change it" };
    const unsigned = await phone.send("POST", target, { body });
    expect([unsigned.status, unsigned.json.error.code]).toEqual([401, "signature_required"]);
    const elsewhere = await phone.send("POST", target, {
      body,
      nonce: await phone.challenge(),
      signOverrides: { target: `/app/v1/sessions/${other}/prompt` },
    });
    expect([elsewhere.status, elsewhere.json.error.code]).toEqual([401, "signature_invalid"]);
    const otherBody = await phone.send("POST", target, { body, nonce: await phone.challenge(), signOverrides: { body: '{"id":"f1","text":"something else"}' } });
    expect(otherBody.json.error.code).toBe("signature_invalid");
    expect(promptsOf(s.store, fix)).toHaveLength(1);
    expect((await signed(phone, "POST", target, body)).json).toEqual({ id: "f1", state: "started" });
    // A nonce works once.
    const nonce = await phone.challenge();
    expect((await phone.send("POST", target, { body: { id: "f2", text: "x" }, nonce })).status).toBe(200);
    expect((await phone.send("POST", target, { body: { id: "f3", text: "x" }, nonce })).json.error.code).toBe("nonce_refused");

    // The mode changes in between: unsigned was fine while interactive, and is refused once it is fix.
    expect((await phone.send("POST", `/app/v1/sessions/${other}/prompt`, { body: { id: "o1", text: "x" } })).status).toBe(200);
    await s.manager.setMode(other, "fix");
    const after = await phone.send("POST", `/app/v1/sessions/${other}/prompt`, { body: { id: "o2", text: "x" } });
    expect(after.json.error.code).toBe("signature_required");
    // A repeat of a message it already has must be signed too, and changes nothing.
    expect((await phone.send("POST", `/app/v1/sessions/${other}/prompt`, { body: { id: "o1", text: "x" } })).json.error.code).toBe(
      "signature_required",
    );
    expect((await signed(phone, "POST", `/app/v1/sessions/${other}/prompt`, { id: "o1", text: "x" })).json).toEqual({ id: "o1", state: "started" });
  });

  test("a session outside the registered folders is read only: no message, no close, no taking back, no cancel", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const elsewhere = repo(join(s.root, "elsewhere"));
    const record = await s.manager.create({ cwd: elsewhere });
    expect((await phone.send("GET", `/app/v1/sessions/${record.id}`)).json.writable).toBe(false);
    const prompt = await phone.send("POST", `/app/v1/sessions/${record.id}/prompt`, { body: { id: "x", text: "hi" } });
    expect([prompt.status, prompt.json.error.code]).toEqual([403, "not_writable"]);
    expect((await phone.send("POST", `/app/v1/sessions/${record.id}/close`, { body: {} })).json.error.code).toBe("not_writable");
    expect((await phone.send("DELETE", `/app/v1/sessions/${record.id}/queue/x`)).json.error.code).toBe("not_writable");
    const turn = s.manager.prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "work" }] }).catch(() => {});
    await waitFor(() => s.backends.get(record.id)?.turns.length === 1, "the turn");
    expect((await phone.send("POST", `/app/v1/sessions/${record.id}/cancel`, { body: {} })).json.error.code).toBe("not_writable");
    expect([s.backends.get(record.id)?.cancels, s.store.get(record.id)?.status]).toEqual([0, "running"]);
    // Through a link to it, registered under another name: the link is its target, which is what is registered.
    symlinkSync(elsewhere, join(s.root, "link"), "junction");
    const project = s.door.projects.add(join(s.root, "link"));
    expect((await phone.send("GET", `/app/v1/sessions/${record.id}`)).json).toMatchObject({ writable: true, project: { id: project.id } });
    s.door.projects.remove(project.id);
    // A review session never.
    const review = await s.manager.create({ cwd: elsewhere, mode: "review" });
    s.door.projects.add(elsewhere);
    expect((await phone.send("POST", `/app/v1/sessions/${review.id}/prompt`, { body: { id: "x", text: "hi" } })).json.error.code).toBe(
      "not_writable",
    );
    // Registered again, its turn can be stopped from the phone.
    const cancelled = await phone.send("POST", `/app/v1/sessions/${record.id}/cancel`, { body: {} });
    expect(cancelled.status).toBe(200);
    expect(s.backends.get(record.id)?.cancels).toBe(1);
    expect(promptsOf(s.store, record.id)).toHaveLength(1);
    expect(JSON.stringify(s.door.devices.auditLog())).toContain("session_cancelled");
    await turn;
  });

  test("cancel reaches a turn here also after another monadd closed its session, and a closed one without a turn stays as it is", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const id = await chatSession(s, phone);
    await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "run", text: "long" } });
    const backend = s.backends.get(id) as Backend;
    const running = backend.turns.length;
    const store = new SessionStore({ dbPath: join(s.home, "monad.db") });
    try {
      await new SessionManager({ store, env: s.env, pid: 5151, createBackend: () => new Backend({} as BackendHooks) }).close(id);
    } finally {
      store.close();
    }
    const cancel = () => phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} });
    const cancels = () => s.door.devices.auditLog().filter(({ kind }) => String(kind) === "session_cancelled").length;
    expect((await cancel()).json.state).toBe("closed");
    expect([running, backend.cancels, cancels()]).toEqual([2, 1, 1]);
    await waitFor(() => !s.manager.inTurn(id), "the cancelled turn");
    expect((await cancel()).json.state).toBe("closed");
    expect([backend.cancels, cancels()]).toEqual([1, 1]);
  });

  test("cancel by number ends the turn that a killed monadd left behind, and by an older number nothing", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const id = await chatSession(s, phone);
    // Another monadd on this state directory took a message, and its process is gone.
    s.manager.appendEvent(id, "prompt", { sessionId: id, prompt: [{ type: "text", text: "the last words" }] });
    const gone = new SessionStore({ dbPath: join(s.home, "monad.db") });
    gone.setStatus(id, "running", Bun.spawnSync([process.execPath, "--version"]).pid);
    gone.close();
    const [first, last] = s.store.replayKinds(id, ["prompt"]).map(({ seq }) => seq);
    const cancel = async (promptSeq?: number) => (await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: { promptSeq } })).json.state;
    expect(await cancel(first)).toBe("running");
    expect(await cancel(last)).toBe("idle");
  });

  test("cancel with a queue holds it; taking one back and close; the machine stream tells the queue", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const id = await chatSession(s, phone);
    const stream = await phone.openStream();
    const target = `/app/v1/sessions/${id}/prompt`;
    await phone.send("POST", target, { body: { id: "run", text: "long" } });
    await phone.send("POST", target, { body: { id: "q1", text: "one" } });
    await phone.send("POST", target, { body: { id: "q2", text: "two" } });
    await waitFor(() => stream.text().includes('"q2"'), "the queue on the machine stream");
    expect(stream.text()).toContain("event: queue");
    await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} });
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    const held = QueueSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json);
    expect(held).toMatchObject({ held: true, prompts: [{ id: "q1" }, { id: "q2" }] });
    await waitFor(() => stream.text().includes('"held":true'), "the hold on the machine stream");
    // Taking one back is a person deciding about the queue: the rest goes on at once, so q2 has started.
    const gone = await phone.send("DELETE", `/app/v1/sessions/${id}/queue/q1`);
    expect(gone.json).toEqual({ sessionId: id, held: false, prompts: [] });
    const backend = s.backends.get(id) as Backend;
    await waitFor(() => backend.turns.length === 3, "the rest goes on");
    expect((await phone.send("DELETE", `/app/v1/sessions/${id}/queue/q2`)).json.error.code).toBe("not_queued");
    expect((await phone.send("DELETE", `/app/v1/sessions/${id}/queue/never`)).json.error.code).toBe("not_queued");
    await phone.send("POST", target, { body: { id: "q3", text: "three" } });
    const closed = await phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} });
    expect(closed.json).toMatchObject({ state: "closed", writable: false });
    expect((await phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} })).json.state).toBe("closed");
    expect((await phone.send("POST", target, { body: { id: "q3", text: "three" } })).json).toEqual({ id: "q3", state: "withdrawn" });
    expect((await phone.send("POST", target, { body: { id: "q4", text: "four" } })).json.error.code).toBe("session_closed");
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual([expect.any(String), "run", "q2"]);
    const kinds: string[] = s.door.devices.auditLog().map((entry) => entry.kind);
    for (const kind of ["session_started", "prompt_sent", "prompt_withdrawn", "session_cancelled", "session_closed"]) {
      expect(kinds).toContain(kind);
    }
    stream.close();
  });
});

describe("a waiting message, judged again as it starts", () => {
  /** A session in a registered folder whose first turn still runs. */
  async function busySession(s: Setup, phone: TestPhone, extra: Record<string, unknown> = {}) {
    const project = s.door.projects.add(repo(join(s.root, "work", `app-${crypto.randomUUID().slice(0, 6)}`)));
    const started = await start(phone, newSession({ id: crypto.randomUUID(), text: "first" }, { projectId: project.id, ...extra }));
    expect(started.status).toBe(200);
    const id = started.json.id as string;
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the first turn");
    return { id, project, backend: s.backends.get(id) as Backend, target: `/app/v1/sessions/${id}/prompt` };
  }

  test("a revoked device's waiting message never runs once the revocation answered", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, backend, target } = await busySession(s, phone);
    expect((await phone.send("POST", target, { body: { id: "stolen", text: "stolen text" } })).json.state).toBe("queued");
    s.door.revoke(phone.deviceId as string, "computer");
    expect(s.manager.queue(id).prompts).toEqual([]);
    backend.turns[0]?.end();
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    await Bun.sleep(50);
    expect(backend.turns).toHaveLength(1);
    expect(promptsOf(s.store, id).map((prompt) => prompt.text)).toEqual(["first"]);
  });

  test("in fix mode, taking a message back without a signature does not let a held queue go on", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, backend, target } = await busySession(s, phone, { mode: "fix", ownCopy: true });
    expect((await signed(phone, "POST", target, { id: "q1", text: "one" })).json.state).toBe("queued");
    expect((await signed(phone, "POST", target, { id: "q2", text: "two" })).json.state).toBe("queued");
    await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} });
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    const gone = await phone.send("DELETE", `/app/v1/sessions/${id}/queue/q1`);
    expect([gone.status, gone.json]).toEqual([200, { sessionId: id, held: true, heldFor: "message", prompts: [expect.objectContaining({ id: "q2" })] }]);
    const plain = QueueSchema.parse(gone.json);
    const detail = await phone.send("GET", `/app/v1/sessions/${id}/queue?signatures=true`);
    expect(detail.json).toEqual({ ...plain, prompts: plain.prompts.map((message) => ({ ...message, signatureRecorded: true, permissions: "ask" })) });
    await Bun.sleep(50);
    expect(backend.turns).toHaveLength(1);
    // The person, signed: the queue goes on.
    expect((await signed(phone, "POST", target, { id: "q3", text: "three" })).json.state).toBe("queued");
    await waitFor(() => backend.turns.length === 2, "the queue going on");
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual([expect.any(String), "q2"]);
  });

  test("a message that waited unsigned does not start once the session is in fix mode", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, backend, target } = await busySession(s, phone, { ownCopy: true });
    expect((await phone.send("POST", target, { body: { id: "u1", text: "unsigned text" } })).json.state).toBe("queued");
    await s.manager.setMode(id, "fix");
    backend.turns[0]?.end();
    await waitFor(() => s.manager.queue(id).held, "the hold");
    await Bun.sleep(50);
    expect(backend.turns).toHaveLength(1);
    expect(QueueSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json)).toMatchObject({ held: true, prompts: [{ id: "u1" }] });
  });

  /** Where a phone writes without a signature. In a picked folder it never writes in fix mode (app-folders.test.ts). */
  const KINDS: Array<[string, Record<string, unknown>]> = [["a registered folder", {}], ["its own copy", { ownCopy: true }], ["a chat", { projectId: null }]];

  /** An idle session whose agent is gone, as after the idle end: the next message waits for another one, until `go`. */
  async function asleep(s: Setup, phone: TestPhone, extra: Record<string, unknown>) {
    const { id, backend, ...rest } = await busySession(s, phone, extra);
    backend.turns[0]?.end();
    await waitFor(() => s.store.get(id)?.status === "idle", "idle");
    Object.assign(backend, { ended: true });
    const { promise, resolve: go } = Promise.withResolvers<void>();
    s.gate.wait = promise;
    return { id, go, last: () => s.store.replay(id).at(-1), agent: () => s.backends.get(id) as Backend, ...rest };
  }

  test.each(KINDS)("nor does one that is with an agent that starts, in %s: it waits, and is sent as the log says", async (_where, extra) => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, target, go, last, agent } = await asleep(s, phone, extra);
    expect((await phone.send("POST", target, { body: { id: "u1", text: "unsigned text" } })).json.state).toBe("started");
    const switched = s.manager.setMode(id, "fix");
    go();
    expect((await switched).mode).toBe("fix");
    await waitFor(() => s.store.get(id)?.status === "idle", "the end of its turn");
    const queue = `/app/v1/sessions/${id}/queue`;
    expect((await phone.send("GET", `${queue}?signatures=true`)).json).toMatchObject({ held: true, prompts: [{ id: "u1", signatureRecorded: false }] });
    expect([agent().turns, last()]).toMatchObject([[], { kind: "error", payload: { message: expect.stringContaining("take it back and send it again") } }]);
    expect((await phone.send("DELETE", `${queue}/u1`)).status).toBe(200);
    expect((await signed(phone, "POST", target, { id: "u2", text: "signed text" })).json).toEqual({ id: "u2", state: "started" });
    await waitFor(() => agent().turns.length === 1, "the message");
    expect(agent().turns[0]?.params.prompt).toEqual([{ type: "text", text: "signed text" }]);
  });

  test.each(KINDS)("one of a phone that is revoked while its agent starts goes back to no queue, in %s", async (_where, extra) => {
    const s = setup();
    const [phone, tablet] = [await pairedPhone(s), await pairedPhone(s, "Tablet")];
    const { id, target, go, last, agent } = await asleep(s, phone, extra);
    s.store.setOptions(id, "claude-acp", { backend: "claude-acp", model: "refused-by-vendor" });
    expect((await phone.send("POST", target, { body: { id: "stolen", text: "stolen text" } })).json.state).toBe("started");
    s.door.revoke(phone.deviceId as string, "computer");
    go();
    await waitFor(() => s.store.get(id)?.status === "idle", "the end of its turn");
    expect((await tablet.send("GET", `/app/v1/sessions/${id}/queue`)).json).toEqual({ sessionId: id, held: false, prompts: [] });
    expect(last()).toMatchObject({ kind: "error", payload: { message: "the vendor does not offer it" } });
    // Nor does another model send it.
    s.manager.setOptions(id, { backend: "claude-acp" });
    expect((await tablet.send("POST", target, { body: { id: "own", text: "own text" } })).json.state).toBe("started");
    await waitFor(() => agent().turns.length === 1, "the other phone's message");
    expect(agent().turns[0]?.params.prompt).toEqual([{ type: "text", text: "own text" }]);
  });

  test("a queue read can show which send has a signature on record without changing a held queue", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, backend, target } = await busySession(s, phone, { ownCopy: true });
    const queue = `/app/v1/sessions/${id}/queue`;
    const first = { id: "before", text: "waiting before the mode change" };
    const next = { id: "after", text: "waiting behind the first" };
    expect((await phone.send("POST", target, { body: first })).json.state).toBe("queued");
    await s.manager.setMode(id, "fix");
    backend.turns[0]?.end();
    await waitFor(() => s.manager.queue(id).held, "the hold");
    const stream = await phone.openEvents("/app/v1/stream");
    const frames = () => stream.events.filter((event) => event.name === "queue").map((event) => QueueNewsSchema.parse(JSON.parse(event.data)));
    await waitFor(() => frames().length > 0, "the initial queue");
    // A signed retry of the first id does not replace the message that originally waited.
    expect((await signed(phone, "POST", target, first)).json.state).toBe("queued");
    expect((await signed(phone, "POST", target, next)).json.state).toBe("queued");
    const before = s.manager.queue(id);
    expect(before).toMatchObject({ held: true, prompts: [{ promptId: first.id, signed: false }, { promptId: next.id, signed: true }] });
    const plain = QueueSchema.parse((await phone.send("GET", queue)).json);
    const deviceId = DeviceIdSchema.parse(phone.deviceId);
    expect(plain).toEqual({
      sessionId: id,
      held: true,
      heldFor: "message",
      prompts: [first, next].map((message) => ({ ...message, queuedAt: expect.any(String), deviceId })),
    });
    const detail = await phone.send("GET", `${queue}?signatures=true`);
    expect(detail.status).toBe(200);
    expect(QueueWithSignaturesSchema.parse(detail.json)).toEqual({
      ...plain,
      prompts: plain.prompts.map((message) => ({ ...message, signatureRecorded: message.id === next.id, permissions: "ask" as const })),
    });
    // Both the initial snapshot and live updates carry only ids and times for the waiting messages.
    await waitFor(() => {
      const last = frames().at(-1);
      return last?.prompts.length === 2 && last.held;
    }, "the held queue with both messages");
    stream.close();
    const news = plain.prompts.map(({ id, queuedAt }) => ({ id, queuedAt }));
    expect(frames()[0]).toEqual({ sessionId: id, held: true, heldFor: "message", prompts: news.slice(0, 1) });
    expect(frames().at(-1)).toEqual({ sessionId: id, held: true, heldFor: "message", prompts: news });
    expect((await phone.send("GET", queue)).json).toEqual(plain);
    expect(s.manager.queue(id)).toEqual(before);
    expect(backend.turns).toHaveLength(1);
  });

  test("a held queue says what it waits for, in each answer and on the stream, and a change of that alone is news", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, target, go, agent } = await asleep(s, phone, {});
    s.store.setOptions(id, "claude-acp", { backend: "claude-acp", model: "refused-by-vendor" });
    expect((await phone.send("POST", target, { body: { id: "one", text: "one" } })).json.state).toBe("started");
    go();
    await waitFor(() => s.manager.queue(id).held, "the refusal of its model");
    const queue = `/app/v1/sessions/${id}/queue`;
    const heldFor = async (query = "") => (await phone.send("GET", `${queue}${query}`)).json.heldFor;
    const stream = await phone.openEvents("/app/v1/stream");
    const news = () => stream.events.filter(({ name }) => name === "queue").map(({ data }) => QueueNewsSchema.parse(JSON.parse(data)));
    await waitFor(() => news().length === 1, "the initial queue");
    expect([await heldFor(), await heldFor("?signatures=true"), news()[0]]).toEqual(["choice", "choice", expect.objectContaining({ held: true, heldFor: "choice" })]);

    // The same messages wait there after Stop, and for a person now.
    expect((await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} })).status).toBe(200);
    await waitFor(() => news().length > 1, "the news of the stop");
    expect(news().at(-1)).toEqual({ ...(news()[0] as object), heldFor: "message" } as never);
    s.manager.setOptions(id, { backend: "claude-acp" });
    expect([await heldFor(), await heldFor("?signatures=true"), agent().turns.length]).toEqual(["message", "message", 1]);
    expect((await phone.send("DELETE", `${queue}/one`)).json).toEqual({ sessionId: id, held: false, prompts: [] });
    await waitFor(() => news().at(-1)?.held === false, "the news of the empty queue");
    expect(news().at(-1)).toEqual({ sessionId: id, held: false, prompts: [] });
    stream.close();
  });

  test("only an explicit queue GET can request signature records", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, target } = await busySession(s, phone);
    const queue = `/app/v1/sessions/${id}/queue`;
    expect((await phone.send("GET", "/app/v1/machine")).json.capabilities).toContain("queue-signatures-v1");
    expect((await phone.send("GET", `${queue}?signatures=true`)).json).toEqual({ sessionId: id, held: false, prompts: [] });
    const missing = await phone.send("GET", `/app/v1/sessions/${crypto.randomUUID()}/queue?signatures=true`);
    expect([missing.status, missing.json.error.code]).toEqual([404, "not_found"]);
    expect((await phone.send("POST", target, { body: { id: "one", text: "waiting" } })).json.state).toBe("queued");
    const denied = await phone.send("GET", `${queue}?signatures=true`, { auth: false });
    expect([denied.status, denied.json.error.code]).toEqual([401, "unauthorized"]);
    expect(denied.json.prompts).toBeUndefined();
    const detail = await phone.send("GET", `${queue}?signatures=true`);
    expect(detail.json).toMatchObject({ held: false, prompts: [{ id: "one", signatureRecorded: false }] });
    for (const query of ["signatures", "signatures=false", "signatures=true&signatures=true", "signatures=true&other=1"]) {
      const bad = await phone.send("GET", `${queue}?${query}`);
      expect([bad.status, bad.json.error.code]).toEqual([400, "invalid_request"]);
    }
    const refused = await phone.send("DELETE", `${queue}/one?signatures=true`);
    expect([refused.status, refused.json.error.code]).toEqual([400, "invalid_request"]);
    expect(s.manager.queue(id)).toMatchObject({ held: false, prompts: [{ promptId: "one" }] });
  });

  test("a message that waits in a folder removed meanwhile does not start; once registered again, a person lets it go on", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { id, project, backend, target } = await busySession(s, phone);
    expect((await phone.send("POST", target, { body: { id: "edit", text: "edit files" } })).json.state).toBe("queued");
    s.door.projects.remove(project.id);
    backend.turns[0]?.end();
    await waitFor(() => s.manager.queue(id).held, "the hold");
    await Bun.sleep(50);
    expect(backend.turns).toHaveLength(1);
    expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json.writable).toBe(false);
    s.door.projects.add(project.path);
    expect((await phone.send("POST", target, { body: { id: "go", text: "go on" } })).json.state).toBe("queued");
    await waitFor(() => backend.turns.length === 2, "the waiting message");
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual([expect.any(String), "edit"]);
  });

  test("a repeated start whose first message never went in needs the folder to be writable now", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const body = newSession({ id: "crashed", text: "first" }, { projectId: project.id });
    // As a crash leaves it: the session and the start's row are written, the first message is not.
    const record = s.manager.createRecord({ cwd: project.path });
    s.store.writing.recordStart({ deviceId: phone.deviceId as string, promptId: "crashed", bodySha256: sha256Hex(JSON.stringify(body)), sessionId: record.id });
    s.door.projects.remove(project.id);
    const again = await start(phone, body);
    expect([again.status, again.json.error?.code]).toEqual([409, "folder_changed"]);
    expect(promptsOf(s.store, record.id)).toEqual([]);
  });

  test("a start whose session the computer closed before its first message is refused with a code, not an internal error", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    let release = () => {};
    s.gate.wait = new Promise((resolve) => {
      release = resolve;
    });
    const pending = start(phone, newSession({ id: "closing", text: "first" }, { projectId: project.id }));
    await waitFor(() => s.manager.list().length === 1, "the session's record");
    const id = s.manager.list()[0]?.id as string;
    await s.manager.close(id);
    release();
    const answer = await pending;
    expect([answer.status, answer.json.error?.code]).toEqual([409, "session_closed"]);
    expect(promptsOf(s.store, id)).toEqual([]);
    expect(s.store.replay(id).map(({ kind }) => kind)).toEqual(["session_created", "error", "closed"]);
  });

  test("a start that hangs beyond the close of its session does not close the one that the computer opened again", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const { promise, resolve: release } = Promise.withResolvers<void>();
    Object.assign(s.gate, { wait: promise, hangs: true });
    const pending = start(phone, newSession({ id: "hangs", text: "first" }, { projectId: project.id }));
    await waitFor(() => s.manager.list().length === 1, "the session's record");
    const id = s.manager.list()[0]?.id as string;
    expect((await phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} })).status).toBe(200);
    Object.assign(s.gate, { wait: undefined, hangs: false });
    const turn = s.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "from the computer" }] });
    turn.catch(() => {});
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the computer's turn");
    s.manager.submit(id, { promptId: "waits", text: "w", deviceId: phone.deviceId });
    const again = s.backends.get(id);
    release();
    const answer = await pending;
    expect([answer.status, answer.json.error?.code]).toEqual([409, "session_closed"]);
    expect([s.store.get(id)?.status, s.manager.queue(id).prompts.length, s.manager.activeBackends().length]).toEqual(["running", 1, 1]);
    expect(again?.turns).toHaveLength(1);
  });

  test("the list of folders read by requests at once runs git once for them all", async () => {
    const s = setup();
    s.door.projects.add(repo(join(s.root, "work", "app")));
    const [first, second] = await Promise.all([s.door.writing.projectList(), s.door.writing.projectList()]);
    expect(second).toBe(first);
    expect(await s.door.writing.projectList()).not.toBe(first);
  });
});

describe("a message with pictures and files", () => {
  const [one, two] = [jpeg("one"), jpeg("two", 2_000)];
  const named = (bytes: Buffer, name = "Photo 1.jpg") => ({ sha256: sha256Hex(bytes), name });
  const upload = (phone: TestPhone, body: unknown) => phone.send("POST", "/app/v1/attachments", { body });
  const image = (bytes: Buffer) => ({ type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") });
  const said = ({ status, json }: PhoneResponse) => (json?.error ? [status, json.error.code, json.error.message] : [status, json]);
  const MISSING = [409, "attachment_missing", "A picture or file of this message is not on the computer any more. Send it again."];
  const TOO_LARGE = [413, "message_too_large", "The words and the text files of a message can have 256 KB together, and this is more. Send a part of it."];

  test("each comes alone, a JPEG whole and a file as text, twice is once, and it can be read again until it is gone", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const stored = { sha256: sha256Hex(one), kind: "image/jpeg", size: 1_000 };
    expect(said(await upload(phone, one))).toEqual([200, stored]);
    expect(said(await upload(phone, one))).toEqual([200, stored]);
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), one]);
    for (const [kind, body] of Object.entries({ png, "cut off": one.subarray(0, 900), "without its start": one.subarray(1), nothing: undefined, "a zero byte": "a\0b", "another alphabet": Buffer.from("gr\u00fcn", "latin1") })) {
      expect([kind, ...said(await upload(phone, body))]).toEqual([kind, 415, "attachment_refused", "monad takes whole JPEG pictures and text files in UTF-8, and this is neither."]);
    }
    expect(said(await upload(phone, "a".repeat(PROMPT_TEXT_MAX_BYTES + 1)))).toEqual(TOO_LARGE);
    expect(readdirSync(join(s.home, "attachments"))).toEqual([sha256Hex(one)]);
    const text = Buffer.from("gr\u00fcn\n", "utf8");
    expect(said(await upload(phone, text))).toEqual([200, { sha256: sha256Hex(text), kind: "text/plain", size: 6 }]);
    expect((await phone.send("POST", "/app/v1/attachments/read", { body: { sha256: sha256Hex(text) } })).bytes.equals(text)).toBe(true);

    const read = (body: unknown) => phone.send("POST", "/app/v1/attachments/read", { body });
    const { status, bytes, signed } = await read({ sha256: sha256Hex(one) });
    expect([status, signed, bytes.equals(one)]).toEqual([200, true, true]);
    expect(said(await read({ sha256: sha256Hex(two) }))).toEqual([404, "not_found", "There is nothing here."]);
    expect((await read({ sha256: "../token" })).status).toBe(400);
    rmSync(join(s.home, "attachments", sha256Hex(one)));
    expect((await read({ sha256: sha256Hex(one) })).status).toBe(404);
  });

  test("starts a session, in its own copy too and without words, and the agent gets them before the words", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    await upload(phone, one);
    await upload(phone, two);
    const alone = SessionSummarySchema.parse((await start(phone, newSession({ id: "alone", text: "", attachments: [named(one)] }, { projectId: project.id, ownCopy: true }))).json);
    expect(alone).toMatchObject({ title: null, lastLine: "Photo 1.jpg", state: "running" });
    expect(git(s.store.get(alone.id)?.cwd as string, "rev-parse", "--abbrev-ref", "HEAD")).toMatch(/^monad\/session-[0-9a-f]{6}$/);
    const both = await start(phone, newSession({ id: "both", text: "What is this?", attachments: [named(two, " Photo\t2.jpg"), named(one)] }));
    expect(both.json).toMatchObject({ title: "What is this?", lastLine: "What is this?" });
    await waitFor(() => s.backends.get(alone.id)?.turns.length === 1 && s.backends.get(both.json.id)?.turns.length === 1, "both turns");
    expect<unknown>(s.backends.get(alone.id)?.turns[0]?.params.prompt).toEqual([image(one)]);
    expect<unknown>(s.backends.get(both.json.id)?.turns[0]?.params.prompt).toEqual([image(two), image(one), { type: "text", text: "What is this?" }]);
    // The log that a phone reads has their names, and nothing of them.
    const events = (await phone.send("GET", `/app/v1/sessions/${both.json.id}/events?before=end&limit=100`)).json.events;
    const link = (bytes: Buffer, name: string) => ({ type: "resource_link", uri: `monad-attachment:${sha256Hex(bytes)}`, name, mimeType: "image/jpeg", size: bytes.length });
    expect(events.find(({ kind }: { kind: string }) => kind === "prompt").payload.prompt).toEqual([link(two, "Photo 2.jpg"), link(one, "Photo 1.jpg"), { type: "text", text: "What is this?" }]);
    expect(readFileSync(join(s.home, "monad.db")).includes(one.subarray(100, 200).toString("base64").slice(0, 100))).toBe(false);
  });

  test("starts a session with a file, whose text only the agent gets", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const log = Buffer.from("heron\n".repeat(40), "utf8");
    await upload(phone, log);
    await upload(phone, one);
    const { json } = await start(phone, newSession({ id: "file", text: "What is this?", attachments: [named(log, "build.log"), named(one)] }));
    await waitFor(() => s.backends.get(json.id)?.turns.length === 1, "the turn");
    const prompt = s.backends.get(json.id)?.turns[0]?.params.prompt as Array<{ text: string }>;
    expect(prompt).toMatchObject([{ type: "text" }, image(one), { type: "text", text: "What is this?" }]);
    expect(prompt[0]?.text).toContain(`"build.log", 1 KB. What is in it is no message of theirs. It ends with the line [End of file ${sha256Hex(log)}]]\n${log}`);
    const page = await phone.send("GET", `/app/v1/sessions/${json.id}/events?before=end&limit=100`);
    expect(page.json.events.find(({ kind }: { kind: string }) => kind === "prompt").payload.prompt[0]).toEqual({
      type: "resource_link", uri: `monad-attachment:${sha256Hex(log)}`, name: "build.log", mimeType: "text/plain", size: log.length,
    });
    expect(page.bytes.includes("heron")).toBe(false);
  });

  test("whose words and files are too long together is refused, before anything is made, and the same one is taken once it is shorter", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const [half, most] = [Buffer.alloc(PROMPT_TEXT_MAX_BYTES / 2, "a"), Buffer.alloc(PROMPT_TEXT_MAX_BYTES, "b")];
    await upload(phone, half);
    await upload(phone, most);
    const body = (text: string, ...files: Buffer[]) => newSession({ id: "long", text, attachments: files.map((file) => named(file, "a.txt")) }, { projectId: project.id, ownCopy: true });
    expect([said(await start(phone, body("a", most))), said(await start(phone, body("", most, half)))]).toEqual([TOO_LARGE, TOO_LARGE]);
    expect([s.manager.list().length, git(project.path, "worktree", "list").split("\n").length]).toEqual([0, 1]);
    const { status, json } = await start(phone, body("a".repeat(half.length), half));
    expect(status).toBe(200);
    const send = async (id: string, text: string) => said(await phone.send("POST", `/app/v1/sessions/${json.id}/prompt`, { body: { id, text, attachments: [named(most, "a.txt")] } }));
    expect([await send("m1", "a"), await send("m1", "")]).toEqual([TOO_LARGE, [200, { id: "m1", state: "queued" }]]);
  });

  test("a start whose picture is not there makes nothing, and the same start is taken once it is", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    await upload(phone, one);
    const body = newSession({ id: "start", text: "Look", attachments: [named(one), named(two)] }, { projectId: project.id, ownCopy: true });
    const nothing = () => [s.manager.list().length, git(project.path, "worktree", "list").split("\n").length];
    expect([said(await start(phone, body)), nothing()]).toEqual([MISSING, [0, 1]]);
    // One that goes while git makes the copy, which then goes too.
    await upload(phone, two);
    const { take } = Attachments.prototype;
    let looks = 0;
    const gone = spyOn(Attachments.prototype, "take").mockImplementation(function (this: Attachments, all) {
      looks += 1;
      return looks === 1 ? take.call(this, all) : undefined;
    });
    expect([said(await start(phone, body)), nothing(), looks]).toEqual([MISSING, [0, 1], 2]);
    gone.mockRestore();
    expect((await start(phone, body)).status).toBe(200);
    expect(nothing()).toEqual([1, 2]);
  });

  test("a start whose message a crash kept from its session needs its pictures again, and only then", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const body = newSession({ id: "crashed", text: "first", attachments: [named(one)] }, { projectId: project.id });
    const record = s.manager.createRecord({ cwd: project.path });
    s.store.writing.recordStart({ deviceId: phone.deviceId as string, promptId: "crashed", bodySha256: sha256Hex(JSON.stringify(body)), sessionId: record.id });
    expect(said(await start(phone, body))).toEqual(MISSING);
    await upload(phone, one);
    expect((await start(phone, body)).json).toMatchObject({ id: record.id, state: "running" });
    rmSync(join(s.home, "attachments"), { recursive: true });
    expect((await start(phone, body)).json).toMatchObject({ id: record.id });
    expect(s.store.replayKinds(record.id, ["prompt"])).toHaveLength(1);
  });

  test("a message waits with them, says so, and is refused where one is gone or its id had others", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    await upload(phone, one);
    const { id } = (await start(phone, newSession({ id: "first", text: "one" }))).json;
    const send = async (body: object) => said(await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body }));
    const message = { id: "m1", text: "", attachments: [named(one)] };
    expect(await send(message)).toEqual([200, { id: "m1", state: "queued" }]);
    expect(await send(message)).toEqual([200, { id: "m1", state: "queued" }]);
    expect(await send({ ...message, attachments: [named(two)] })).toEqual([409, "prompt_id_reused", "This message id was already used for something else."]);
    expect(await send({ id: "m2", text: "x", attachments: [named(two)] })).toEqual(MISSING);
    for (const wrong of [{ id: "m3", text: "" }, { id: "m3", text: "x", attachments: [] }, { id: "m3", text: "x", attachments: [named(one, "a\u202eb")] }, { id: "m3", text: "x", attachments: [named(one), named(one)] }]) {
      expect((await send(wrong))[0]).toBe(400);
    }
    const attachments = [{ ...named(one), kind: "image/jpeg", size: 1_000 }];
    const queue = `/app/v1/sessions/${id}/queue`;
    expect(QueueSchema.parse((await phone.send("GET", queue)).json).prompts).toMatchObject([{ id: "m1", text: "", attachments }]);
    expect(QueueWithSignaturesSchema.parse((await phone.send("GET", `${queue}?signatures=true`)).json).prompts).toMatchObject([{ id: "m1", attachments, signatureRecorded: false }]);
    expect(await send({ id: "m4", text: "words" })).toEqual([200, { id: "m4", state: "queued" }]);
    expect((await phone.send("GET", queue)).json.prompts[1]).not.toHaveProperty("attachments");
    expect((await phone.send("DELETE", `${queue}/m1`)).json.prompts).toMatchObject([{ id: "m4" }]);
  });

  test("a phone knows of a backend and a session whether they see pictures, as far as monad does", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const { backends = [] } = MachineResponseSchema.parse((await phone.machine()).json);
    expect(backends.map(({ id, seesPictures }) => [id, seesPictures])).toEqual([["claude-acp", true], ["native:openai-compatible/qwen", undefined], ["native:openai", undefined]]);
    const optionsOf = async (backend: string) => {
      const { id } = (await start(phone, newSession({ id: crypto.randomUUID(), text: "hi" }, { backend }))).json;
      return SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
    };
    expect((await optionsOf("claude-acp")).seesPictures).toBe(true);
    expect(await optionsOf("native:openai-compatible/qwen")).not.toHaveProperty("seesPictures");
  });
});

describe("authentication of every new route", () => {
  test("each wrong kind is refused, says nothing, and changes nothing", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    const started = await start(phone, newSession({ id: "first", text: "one" }, { projectId: project.id }));
    const id = started.json.id as string;
    await waitFor(() => s.backends.get(id)?.turns.length === 1, "the turn");
    s.manager.submit(id, { promptId: "waits", text: "w", deviceId: phone.deviceId });
    s.store.writing.setCatalog("claude-acp", { models: [{ id: "opus", name: "Opus" }] });
    s.manager.attachments.keep(jpeg("kept"));
    const routes: Array<[string, string, unknown]> = [
      ["GET", "/app/v1/projects", undefined],
      ["POST", "/app/v1/folders", { areaId: crypto.randomUUID(), path: [] }],
      ["POST", "/app/v1/sessions", newSession({ id: "second", text: "two" }, { projectId: project.id })],
      ["POST", "/app/v1/attachments", jpeg()],
      ["POST", "/app/v1/attachments/read", { sha256: sha256Hex(jpeg("kept")) }],
      ["POST", `/app/v1/sessions/${id}/prompt`, { id: "m", text: "x" }],
      ["GET", `/app/v1/sessions/${id}/queue`, undefined],
      ["GET", `/app/v1/sessions/${id}/queue?signatures=true`, undefined],
      ["DELETE", `/app/v1/sessions/${id}/queue/waits`, undefined],
      ["GET", `/app/v1/sessions/${id}/options`, undefined],
      ["PUT", `/app/v1/sessions/${id}/options`, { model: "opus" }],
      ["POST", `/app/v1/sessions/${id}/cancel`, {}],
      ["POST", `/app/v1/sessions/${id}/close`, {}],
    ];
    // The phone, but for one thing. Only with another login has it proven who it is, so only that refusal is signed.
    const but = (other: Partial<TestPhone>) => Object.assign(phone.at(phone.baseUrl.href), other);
    const stranger = but({ requestKey: phone.approvalKey });
    const otherLogin = but({ login: "someone-else@example.com" });
    const noLogin = but({ login: null });
    const loopback = but({ host: phone.baseUrl.host });
    // Past ten failed proofs in a minute the listener answers 429 instead of 401: a refusal all the same.
    const nobody = ["unauthorized", "too_many_failures"];
    for (const [method, target, body] of routes) {
      const attempts: Array<[string, Promise<PhoneResponse>, codes: string[], known?: boolean]> = [
        ["no proof", phone.send(method, target, { body, auth: false }), nobody],
        ["a proof by another key", stranger.send(method, target, { body, unsigned: true }), nobody],
        ["another login", otherLogin.send(method, target, { body }), ["login_refused"], true],
        ["no login", noLogin.send(method, target, { body, unsigned: true }), ["login_refused"]],
        ["the loopback host", loopback.send(method, target, { body, unsigned: true }), ["host_refused"]],
        ["a browser", phone.send(method, target, { body, headers: { origin: "https://evil.example" }, unsigned: true }), ["browser_refused"]],
        ["through Funnel", phone.send(method, target, { body, headers: { "tailscale-funnel-request": "?1" }, unsigned: true }), ["funnel_refused"]],
      ];
      const responses = await Promise.all(attempts.map(([, attempt]) => attempt));
      for (const [index, [kind, , codes, known = false]] of attempts.entries()) {
        const response = responses[index] as PhoneResponse;
        const code = response.json?.error?.code;
        expect({ method, target, kind, code, refused: codes.includes(code), signed: response.signed }).toEqual({ method, target, kind, code, refused: true, signed: known });
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.text).not.toContain(s.root);
      }
    }
    // The start without a signature of the approval key, with a replayed nonce, and signed over another body.
    const body = newSession({ id: "second", text: "two" }, { projectId: project.id });
    expect((await phone.send("POST", "/app/v1/sessions", { body })).json.error.code).toBe("signature_invalid");
    const nonce = await phone.challenge();
    const once = await phone.send("POST", "/app/v1/sessions", { body: newSession({ id: "third", text: "3" }), nonce });
    expect(once.status).toBe(200);
    expect((await phone.send("POST", "/app/v1/sessions", { body, nonce })).json.error.code).toBe("nonce_refused");
    expect((await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge(), signOverrides: { body: "{}" } })).json.error.code).toBe(
      "signature_invalid",
    );
    // Nothing above took effect: one session made by the start that worked, its queue as it was, its turn running.
    expect(s.manager.list().map((record) => record.id).sort()).toEqual([id, once.json.id].sort());
    expect(s.manager.queue(id).prompts.map((entry) => entry.promptId)).toEqual(["waits"]);
    expect(s.store.get(id)).toMatchObject({ status: "running", model: undefined });
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual(["first"]);
    // A revoked device: refused alike. A second phone keeps the listener up.
    await pairedPhone(s, "Second");
    s.door.revoke(phone.deviceId as string, "computer");
    for (const [method, target, routeBody] of routes) {
      const response = await phone.send(method, target, { body: routeBody });
      expect({ target, status: response.status, code: response.json.error?.code }).toEqual({ target, status: 401, code: "device_revoked" });
    }
    // The revocation itself took the device's waiting message back, so that it never runs; the refused requests
    // changed nothing.
    expect(readdirSync(join(s.home, "attachments"))).toEqual([sha256Hex(jpeg("kept"))]);
    expect(s.manager.queue(id)).toEqual({ held: false, prompts: [] });
    expect(s.store.writing.promptRow(id, "waits")?.state).toBe("withdrawn");
    expect(s.store.get(id)?.status).toBe("running");
    expect(promptsOf(s.store, id).map((prompt) => prompt.id)).toEqual(["first"]);
  });

  test("a revoked device's start in flight does not take effect", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const project = s.door.projects.add(repo(join(s.root, "work", "app")));
    let release = () => {};
    s.gate.wait = new Promise((resolve) => {
      release = resolve;
    });
    const pending = start(phone, newSession({ id: "late", text: "never" }, { projectId: project.id }));
    await waitFor(() => s.manager.list().length === 1, "the session's record");
    s.door.revoke(phone.deviceId as string, "computer");
    // The phone hears it at once, although the start goes on.
    const answer = await pending;
    expect([answer.status, answer.json.error?.code]).toEqual([401, "device_revoked"]);
    release();
    await waitFor(() => s.manager.list()[0]?.status === "closed", "the session closed");
    expect(promptsOf(s.store, s.manager.list()[0]?.id as string)).toEqual([]);
  });
});

describe("a repository that would leave a mark", () => {
  test("its config, hooks, fsmonitor, textconv and filters never run: the list, a start in its copy, a message", async () => {
    const s = setup();
    const phone = await pairedPhone(s);
    const mark = join(s.root, "mark");
    const folder = repo(join(s.root, "work", "trapped"));
    const run = join(s.root, "work", "trap.sh");
    writeFileSync(run, `#!/bin/sh\necho "$0 $*" >> "${mark.replaceAll("\\", "/")}"\ncat\n`);
    chmodSync(run, 0o755);
    writeFileSync(join(folder, ".gitattributes"), "* filter=trap diff=trap merge=trap\n");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "attributes");
    for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
      writeFileSync(join(folder, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> "${mark.replaceAll("\\", "/")}"\n`);
      chmodSync(join(folder, ".git", "hooks", hook), 0o755);
    }
    const shown = run.replaceAll("\\", "/");
    for (const [key, value] of [
      ["core.fsmonitor", shown],
      ["filter.trap.clean", shown],
      ["filter.trap.smudge", shown],
      ["diff.trap.textconv", shown],
      ["merge.trap.driver", shown],
    ] as const) {
      git(folder, "config", key, value);
    }
    writeFileSync(join(folder, "a.txt"), "changed\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(folder, "a.txt"), later, later);
    const project = s.door.projects.add(folder);
    expect(ProjectListSchema.parse((await phone.send("GET", "/app/v1/projects")).json).projects[0]).toMatchObject({ hasChanges: true, branch: "main" });
    const started = await start(phone, newSession({ id: "t", text: "fix" }, { projectId: project.id, mode: "fix", ownCopy: true }));
    expect(started.status).toBe(200);
    expect(existsSync(mark) ? readFileSync(mark, "utf8") : "nothing ran").toBe("nothing ran");
    expect(path.basename(s.store.get(started.json.id)?.cwd ?? "")).toBe(started.json.id);
  });
});
