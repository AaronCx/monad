import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { Projects, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  APP_CAPABILITIES,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  SessionSummarySchema,
  type Usage,
  UsageSchema,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList } from "../src/harnesses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * What the sessions used, as a paired phone reads it through the app listener (decision record 0014, milestone 5). How each harness
 * counts has its tests in packages/engine and packages/backends.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://machine.example.ts.net:7443";
const OWN = "native:openai-compatible/qwen";

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function repository(at: string): string {
  mkdirSync(at, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "f", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "f", GIT_COMMITTER_EMAIL: "f@example.invalid" };
  writeFileSync(join(at, "README.md"), "read me\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    execFileSync("git", args, { cwd: at, env });
  }
  return at;
}

/** The app listener over an area with two repositories, and agents that answer each message with `answer`. */
async function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-usage-")));
  cleanups.push(() => removeDir(root));
  const [home, work] = [join(root, "monad-home"), join(root, "work")];
  mkdirSync(home);
  mkdirSync(join(root, "home"));
  const [app, monad] = [repository(join(work, "app")), repository(join(work, "monad"))];
  const env = { ...process.env, MONAD_HOME: home };
  const configPath = join(home, "app.json");
  writeAppConfig({ machineId: crypto.randomUUID(), address: ADDRESS }, configPath);
  const dbPath = join(home, "monad.db");
  const store = new SessionStore({ dbPath });
  const model: { answer: object } = { answer: { usage: { inputTokens: 120, cachedReadTokens: 100, cachedWriteTokens: 0, outputTokens: 7 } } };
  const manager = new SessionManager({
    store,
    env,
    createBackend: () => ({
      prompt: async (_params, beforeSend) => {
        beforeSend();
        return { stopReason: "end_turn", ...model.answer } as PromptResponse;
      },
      cancel: async () => {},
      close: async () => {},
    }),
  });
  const projects = new Projects(store, { env, home: join(root, "home") });
  const harnesses = () => harnessList({ state: "unknown" }, { models: [{ id: OWN, model: "qwen" }], unready: [] }, { machine: "Mac mini", secret: "" });
  const door = new AppDoor({ manager, store, projects, env, harnesses, dbPath, configPath, port: 0, testMode: false, version: "0", log: () => {} });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown();
    store.close();
  });

  const pair = async (name: string) => {
    const opened = (await door.openPairing()).body as OpenPairingResponse;
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, keyKind: "secure-enclave", login: "phone-owner@example.com", host: "machine.example.ts.net:7443" });
    await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
    await phone.collect();
    expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
    expect((await phone.collect()).json?.status).toBe("paired");
    return phone;
  };
  const phone = await pair("Phone");
  const idle = (id: string) => waitFor(() => !manager.inTurn(id) && manager.queue(id).prompts.length === 0, "the end of the turn");
  return {
    root,
    app,
    monad,
    work,
    store,
    manager,
    projects,
    phone,
    pair,
    model,
    /** A session that the phone starts with a first message, once that is answered. */
    async started(more: object, text: string): Promise<string> {
      const body = { backend: OWN, mode: "interactive", ownCopy: false, prompt: { id: crypto.randomUUID(), text }, ...more };
      const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
      expect({ status, json }).toMatchObject({ status: 200, json: {} });
      const { id } = SessionSummarySchema.parse(json);
      await idle(id);
      return id;
    },
    async say(id: string) {
      manager.submit(id, { promptId: crypto.randomUUID(), text: "And now?", deviceId: phone.deviceId as string, signed: true });
      await idle(id);
    },
    /** What a phone reads of the last month, with no path of this computer in it. */
    async usage(by = phone): Promise<Usage> {
      const { status, text, json } = await by.send("GET", `/app/v1/usage?${lastDays(31)}`);
      expect([status, text.includes(root), text.includes("work")]).toEqual([200, false, false]);
      return UsageSchema.parse(json);
    },
  };
}

const two = (n: number) => String(n).padStart(2, "0");
const day = (at: Date) => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
/** The days before today, and today: a test that runs over midnight has both. */
function lastDays(count: number): string {
  const now = new Date();
  return `from=${day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + 1))}&to=${day(now)}`;
}

/** All that the answer counts. */
const total = ({ entries }: Usage) => entries.reduce((sum, { tokens }) => sum.map((n, at) => n + ([tokens.input, tokens.cached, tokens.output, tokens.turns, tokens.unknownTurns][at] as number)), [0, 0, 0, 0, 0]);

test("a phone reads what each session used, under the name of its folder and its own", async () => {
  const s = await setup();
  expect(APP_CAPABILITIES).toContain("usage-v1");
  expect(await s.usage()).toEqual({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, entries: [], projects: {}, sessions: {} });

  const { id: projectId } = s.projects.add(s.monad, "The project");
  const registered = await s.started({ projectId }, "In the folder");
  const copied = await s.started({ projectId, ownCopy: true }, "In a copy of it");
  const chat = await s.started({}, "In none");
  // From the computer, in a folder that no phone knows: it has no name here.
  const unknown = await s.manager.create({ cwd: repository(join(s.root, "a-secret-name")), backend: OWN });
  await s.manager.prompt(unknown.id, { sessionId: unknown.id, prompt: [{ type: "text", text: "In one of the computer's own" }] });

  const usage = await s.usage();
  expect(JSON.stringify(usage)).not.toContain("a-secret-name");
  const names = Object.fromEntries(usage.entries.map(({ sessionId, projectId: id }) => [usage.sessions[sessionId], id === undefined ? null : usage.projects[id]]));
  expect(names).toEqual({ "In the folder": "The project", "In a copy of it": "The project", "In none": null, "In one of the computer's own": null });
  expect(usage.entries.map(({ sessionId }) => sessionId).toSorted()).toEqual([registered, copied, chat, unknown.id].toSorted());
  for (const { sessionId, projectId: id, tokens, backend, model } of usage.entries) {
    expect({ tokens, backend, model }).toEqual({ tokens: { input: 120, cached: 100, output: 7, turns: 1, unknownTurns: 0 }, backend: OWN, model: "qwen" });
    // As the session's own summary has it.
    expect(SessionSummarySchema.parse((await s.phone.send("GET", `/app/v1/sessions/${sessionId}`)).json).project?.id).toBe(id);
  }
});

// There are no areas on Windows (decision record 0014).
test.skipIf(process.platform === "win32")("a folder that a phone picked has its name, as in the summary of the session", async () => {
  const s = await setup();
  const { id: areaId } = await s.projects.addArea(s.work);
  const id = await s.started({ folder: { areaId, path: ["app"] } }, "In one that was picked");
  const { entries, projects } = await s.usage();
  const { project } = SessionSummarySchema.parse((await s.phone.send("GET", `/app/v1/sessions/${id}`)).json);
  expect(project?.name).toBe(basename(s.app));
  expect([entries.map(({ projectId }) => projectId), projects]).toEqual([[project?.id], { [project?.id as string]: basename(s.app) }]);
});

test.skipIf(process.platform === "win32")("a session has its folder's name however its client spelled the folder", async () => {
  const s = await setup();
  const { id: projectId } = s.projects.add(s.monad);
  const link = join(s.root, "link");
  symlinkSync(s.monad, link);
  for (const cwd of [s.monad, `${s.monad}/`, link]) {
    const { id } = await s.manager.create({ cwd, backend: OWN });
    await s.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "hello" }] });
  }
  const used = async () => (await s.usage()).entries.map((entry) => entry.projectId);
  expect(await used()).toEqual([projectId, projectId, projectId]);
  s.projects.remove(projectId);
  expect(await used()).toEqual([projectId, projectId, projectId]);
});

test("a session that a newer monad wrote in a way of its own is counted like the others", async () => {
  const s = await setup();
  const [one, other] = [await s.started({}, "The first one"), await s.started({}, "The other one")];
  const db = new Database(join(s.root, "monad-home", "monad.db"));
  db.query("UPDATE sessions SET mode = 'plan' WHERE id = $id").run({ $id: one });
  // And from before this one kept what a turn used.
  db.query("UPDATE events SET payload = json_remove(payload, '$.turn') WHERE session_id = $id AND kind = 'turn_ended'").run({ $id: one });
  const { entries, sessions } = await s.usage();
  expect(Object.fromEntries(entries.map(({ sessionId, backend, tokens }) => [sessionId, [backend, tokens.unknownTurns]]))).toEqual({ [one]: [OWN, 1], [other]: [OWN, 0] });
  expect(sessions).toEqual({ [one]: "The first one", [other]: "The other one" });
  db.query("UPDATE sessions SET mode = 'interactive' WHERE id = $id").run({ $id: one }); // monadd could not end with it.
  db.close();
});

test("a day has the same count whether or not the one before it is asked for", async () => {
  const s = await setup();
  const id = await s.started({}, "The first one");
  const turn = { backend: "claude-acp", tokens: [{ model: "m", input: 5, cached: 0, cacheWrite: 0, output: 1 }] };
  const done = (kind: string, amount: number) => ({ sessionId: id, update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount, currency: "USD" }, _meta: { "_claude/origin": { kind }, "_claude/model": "m" } } });
  const db = new Database(join(s.root, "monad-home", "monad.db"));
  const now = new Date();
  const at = (days: number, minutes: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 0, minutes).toISOString();
  // One turn of the first day. The next one's own answer comes before midnight, and a helper holds the turn open: what it did after that ends after midnight, and the turn with it.
  for (const [ts, kind, payload] of [
    [at(9, -90), "prompt", { sessionId: id, prompt: [] }],
    [at(9, -80), "update", done("human", 0.5)],
    [at(9, -80), "turn_ended", { stopReason: "end_turn", turn }],
    [at(9, -10), "prompt", { sessionId: id, prompt: [] }],
    [at(9, -5), "update", done("human", 1)],
    [at(9, 5), "update", done("task-notification", 2)],
    [at(9, 5), "turn_ended", { stopReason: "end_turn", turn }],
  ] as const) {
    const { seq } = s.store.append(id, kind as "update", payload as never);
    db.query("UPDATE events SET ts = $ts WHERE seq = $seq").run({ $ts: ts, $seq: seq });
  }
  db.close();
  const [second, first] = [at(9, 5), at(9, -5)].map((ts) => day(new Date(ts))) as [string, string];
  const asked = async (from: string, to: string) => {
    const { entries } = UsageSchema.parse((await s.phone.send("GET", `/app/v1/usage?from=${from}&to=${to}`)).json);
    return entries.map((entry) => [entry.day, entry.tokens.turns, entry.tokens.unknownTurns]);
  };
  expect(await asked(second, second)).toEqual([[second, 2, 1]]);
  expect(await asked(first, second)).toEqual([[first, 1, 0], [second, 2, 1]]);
});

test("what was used stays, whatever becomes of the session and its folder, and is the same for every phone", async () => {
  const s = await setup();
  const { id: projectId } = s.projects.add(s.monad);
  const [one, other] = [await s.started({ projectId }, "The first one"), await s.started({ projectId, ownCopy: true }, "The other one")];
  s.model.answer = {}; // The server says nothing of it.
  await s.say(one);
  const before = await s.usage();
  expect(total(before)).toEqual([240, 200, 14, 3, 1]);

  const second = await s.pair("Another phone");
  expect(await s.usage(second)).toEqual(before);
  await s.manager.close(one);
  expect(await s.usage()).toEqual(before);
  expect((await s.phone.send("PATCH", `/app/v1/sessions/${other}`, { body: { archived: true, title: "Called anew" } })).status).toBe(200);
  s.projects.remove(projectId);
  expect(await s.usage()).toEqual({ ...before, sessions: { ...before.sessions, [other]: "Called anew" } });
  expect(before.projects).toEqual({ [projectId]: "monad" });
});

test("a question for no days, for too many, or for something else is refused", async () => {
  const { phone } = await setup();
  const answers = [];
  for (const query of ["", "?from=2026-12-01", "?from=2026-12-01&to=2027-01-01", "?from=2026-12-02&to=2026-12-01", "?from=2026-02-30&to=2026-03-01", "?from=today&to=today", `?${lastDays(1)}&session=1`]) {
    const { status, json } = await phone.send("GET", `/app/v1/usage${query}`);
    answers.push([status, json?.error?.code]);
  }
  expect(answers).toEqual(answers.map(() => [400, "invalid_request"]));
  expect((await phone.send("GET", `/app/v1/usage?${lastDays(1)}`)).status).toBe(200);
});
