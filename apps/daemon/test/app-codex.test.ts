import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexLook } from "@aaroncx/backends";
import { BackendSetupError, CODEX_TALKS, Projects, type RunOptions, SessionManager, SessionOptionError, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { MachineResponseSchema, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, SessionOptionsSchema, SessionSummarySchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList } from "../src/harnesses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * A phone and Codex (decision record 0020, "On a phone"), with a made-up Codex and a look that the test sets: a start is judged by
 * the rules of one with Claude, only a ready Codex starts, and no chat goes from Codex to another agent or back. The pinned
 * Codex behind a real monadd is in app-codex-monadd.test.ts.
 */

setDefaultTimeout(60_000);

const LOCAL = "native:pc/qwen";
const MODELS = [
  { id: "gpt-a", name: "A", efforts: ["low", "high"] },
  { id: "gpt-b", name: "B", efforts: ["low"] },
];
const READY: CodexLook = { state: "ready", version: "1", models: MODELS };
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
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

async function setup(before: CodexLook | undefined = READY) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-codex-")));
  cleanups.push(() => removeDir(root));
  const home = join(root, "home");
  mkdirSync(home);
  mkdirSync(join(root, "somebody"));
  const env = { ...process.env, MONAD_HOME: home };
  const configPath = join(home, "app.json");
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" }, configPath);
  const dbPath = join(home, "monad.db");
  const store = new SessionStore({ dbPath });
  /** Every message that an agent got, and what it ran on then. */
  const got: Array<{ backend: string; model?: string; effort?: string; text: string }> = [];
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    receiverOf: () => ({ mark: "one", ask: "The server pc gets this whole chat." }),
    createBackend: async ({ backend, model, effort, trust, cwd }) => {
      if (model === "gpt-refused") {
        throw new SessionOptionError("model", "Codex does not offer it");
      }
      if (model === "gpt-dies") {
        const shown = { none: "Codex did not start. The reason is there", high: "Codex is not signed in. Run: monad harness login codex" }[effort ?? "none"];
        throw shown === undefined ? new Error(`something in ${cwd}`) : new BackendSetupError(`it died in ${cwd}`, shown);
      }
      started.push({ trust, cwd });
      let on: RunOptions = { backend, model, effort };
      return {
        useOptions: (next) => {
          on = next;
        },
        prompt: async (params, beforeSend) => {
          beforeSend();
          got.push({ ...on, text: (params.prompt[0] as { text: string }).text });
          return { stopReason: "end_turn" };
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  });
  const started: Array<{ trust?: string; cwd: string }> = [];
  /** What a look sees now, what the list has, and how often somebody waited for a look. */
  const codex: { now?: CodexLook; listed?: CodexLook; looks: number } = { now: before, listed: before, looks: 0 };
  const native = { models: [{ id: LOCAL, model: "qwen" }], providers: [{ id: "pc", baseURL: "http://192.0.2.7:11434/v1", here: false, paid: false, keyed: false }] };
  const projects = new Projects(store, { env, home: join(root, "somebody") });
  const door = new AppDoor({
    manager,
    store,
    projects,
    env,
    harnesses: (machine) => harnessList({ state: "ready" }, native, { machine, secret: "" }, undefined, codex.listed),
    lookFor: async (backend) => {
      if (backend === "codex-acp") {
        codex.looks += 1;
        codex.listed = codex.now;
      }
    },
    canDecide: () => true,
    dbPath,
    configPath,
    port: 0,
    testMode: false,
    version: "0",
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown().catch(() => {});
    store.close();
  });
  const app = repository(join(root, "work", "app"));
  const picked = repository(join(root, "work", "picked"));
  const project = projects.add(app);
  // monad has no areas on Windows yet.
  const area = process.platform === "win32" ? undefined : await projects.addArea(join(root, "work"));
  /** A start in a folder that a person picked, where there are areas. */
  const inPicked = area === undefined ? [] : [{ folder: { areaId: area.id, path: ["picked"] } }];
  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, keyKind: "secure-enclave", login: "phone-owner@example.com", host: "machine.example.ts.net:7443" });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  await phone.collect();
  expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  let count = 0;
  const signed = async (method: string, target: string, body: unknown) => await phone.send(method, target, { body, nonce: await phone.challenge() });
  const start = (more: object = {}, id = `m${++count}`, text = "Look at the build", query = "") =>
    signed("POST", `/app/v1/sessions${query}`, { backend: "codex-acp", mode: "interactive", ownCopy: false, prompt: { id, text }, ...more });
  const started200 = async (more: object = {}) => {
    const { status, json } = await start(more);
    expect({ status, json }).toMatchObject({ status: 200 });
    return SessionSummarySchema.parse(json);
  };
  /** All that a refused start may not make. */
  const made = () => ({ sessions: store.list().length, folders: existsSync(join(home, "worktrees")) ? readdirSync(join(home, "worktrees"), { recursive: true }) : [], got });
  return { root, app, picked, project, inPicked, store, manager, door, phone, codex, got, started, signed, start, started200, made };
}

const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code, json?.error?.message];

test("the machine's list has it right after Claude, with its models, and only that everything asks", async () => {
  const { phone, codex } = await setup();
  const list = async () => MachineResponseSchema.parse((await phone.machine()).json).backends?.map(({ permissions: _permissions, ...entry }) => entry);
  const entry = { id: "codex-acp", name: "Codex", harness: { id: "codex", name: "Codex" } };
  expect((await list())?.map(({ id }) => id)).toEqual(["claude-acp", "codex-acp", LOCAL]);
  expect((await list())?.[1]).toEqual({ ...entry, state: "ready", version: "1", models: MODELS });
  const { permissions } = MachineResponseSchema.parse((await phone.machine()).json).backends?.[1] ?? {};
  expect(permissions?.map(({ id, offered, reason }) => [id, offered, reason])).toEqual([
    ["ask", true, undefined],
    ["auto", false, process.platform === "win32" ? "not_available" : "harness_cannot"],
    ["skip", false, "harness_cannot"],
  ]);
  // The reason that has a path in it stays at the computer.
  codex.listed = { state: "not_available", hint: "Ask there.", detail: "it is in /a/folder" };
  expect((await list())?.[1]).toEqual({ ...entry, state: "not_installed", hint: "Ask there." });
  expect(codex.looks).toBe(0);
});

test.each([
  ["not_signed_in", "Codex is not signed in."],
  ["not_installed", "Codex is not set up."],
  ["unreachable", "Codex does not start."],
  ["unknown", "monad does not know yet."],
  ["not_available", "monad does not start Codex here."],
] as const)("a start on a Codex that is %s is refused with its sentence, before anything is made, and works once it is ready", async (state, hint) => {
  const s = await setup({ state, hint, detail: "in /a/folder" });
  const before = s.made();
  for (const more of [{ projectId: s.project.id }, { projectId: s.project.id, ownCopy: true }, ...s.inPicked, {}]) {
    expect(refusal(await s.start(more, "the-same"))).toEqual([400, "backend_unavailable", hint]);
  }
  expect([s.made(), s.codex.looks]).toEqual([before, 3 + s.inPicked.length]);
  // What the list still says from before is no reason: the start had a look of its own.
  s.codex.now = READY;
  const { status, json } = await s.start({ projectId: s.project.id }, "the-same");
  expect([status, json.backend, s.store.list().length]).toEqual([200, "codex-acp", 1]);
});

test("a start on a Codex that the list still calls ready, and that is not any more, is refused too", async () => {
  const s = await setup();
  s.codex.now = { state: "not_signed_in", hint: "Codex is not signed in." };
  expect(refusal(await s.start())).toEqual([400, "backend_unavailable", "Codex is not signed in."]);
  expect(s.store.list()).toEqual([]);
});

test("where Codex is not available a start is one on an agent that does not exist", async () => {
  const s = await setup();
  s.codex.now = undefined;
  const nobody = refusal(await s.start({ backend: "nobody-acp" }));
  expect(refusal(await s.start())).toEqual(nobody);
  expect(nobody).toEqual([400, "backend_unavailable", "This computer does not offer that agent."]);
});

test("a start goes where one with Claude goes, and is trusted as far: a project, its own copy, a picked folder, a chat", async () => {
  const s = await setup();
  const places = [{ projectId: s.project.id }, { projectId: s.project.id, ownCopy: true }, ...s.inPicked, {}];
  /** What was made for each place, without what no two sessions share. */
  const made = async (backend: string) => {
    const of = [];
    for (const more of places) {
      const { id, project, folder, writable, permissions, mode } = await s.started200({ ...more, backend });
      const cwd = s.store.get(id)?.cwd as string;
      const place = [s.app, s.picked].includes(cwd) ? cwd : existsSync(join(cwd, "README.md")) ? "copy" : cwd.endsWith(join("chat", id)) && "chat";
      of.push({ project, folder, writable, permissions, mode, place, trust: s.started.at(-1)?.trust });
    }
    return of;
  };
  const codex = await made("codex-acp");
  expect(codex).toEqual(await made("claude-acp"));
  const untrusted = ["copy", ...s.inPicked.map(() => s.picked), "chat"].map((place) => [place, "untrusted"]);
  expect(codex.map(({ place, trust }) => [place, trust])).toEqual([[s.app, "trusted"], ...untrusted]);
  const { id, model, effort } = await s.started200({ projectId: s.project.id, model: "gpt-b", effort: "low" });
  expect([model, effort]).toEqual(["gpt-b", "low"]);
  await waitFor(() => s.got.some((turn) => turn.model === "gpt-b"), "the first message");
  expect(s.got.at(-1)).toEqual({ backend: "codex-acp", model: "gpt-b", effort: "low", text: "Look at the build" });
  expect(s.store.get(id)?.backend).toBe("codex-acp");
});

test("the same start sent twice makes one session, and another one under its id is refused", async () => {
  const s = await setup();
  const [one, two] = await Promise.all([s.start({}, "twice"), s.start({}, "twice")]);
  const three = await s.start({}, "twice");
  expect([one.status, two.json.id, three.json.id, s.store.list().length, s.got.length]).toEqual([200, one.json.id, one.json.id, 1, 1]);
  expect(await s.start({ model: "gpt-b" }, "twice")).toMatchObject({ status: 409, json: { error: { code: "prompt_id_reused" } } });
});

test("what Codex cannot have is refused with a sentence, in every folder, and nothing is made", async () => {
  const s = await setup();
  const before = s.made();
  const project = { projectId: s.project.id };
  for (const more of [{ ...project, mode: "fix", ownCopy: true }, { ...project, mode: "fix" }, { ...project, mode: "review" }, { mode: "review" }]) {
    expect(refusal(await s.start(more))).toEqual([400, "mode_refused", CODEX_TALKS]);
  }
  for (const place of [project, ...s.inPicked, { ...project, ownCopy: true }, {}]) {
    expect(refusal(await s.start({ ...place, model: "opus" }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
    for (const more of [{ model: "gpt-b", effort: "high" }, { effort: "none" }, { model: null, effort: "none" }]) {
      expect(refusal(await s.start({ ...place, ...more }))).toEqual([400, "effort_unavailable", "That effort is not offered for this model."]);
    }
    expect(refusal(await s.start(place, undefined, "/review"))).toEqual([400, "command_refused", "This command works only in Codex's own terminal."]);
  }
  for (const picked of s.inPicked) {
    expect(refusal(await s.start({ ...picked, ownCopy: true }))[1]).toBe("not_registered");
  }
  s.door.devices.allow("skip", [s.phone.deviceId as string]);
  s.door.devices.allow("auto", [s.phone.deviceId as string]);
  const asks = "With Codex every session asks before each command and each change. That cannot be turned off yet.";
  expect(refusal(await s.start(project, undefined, "go", "?permissions=skip"))).toEqual([403, "permissions_refused", asks]);
  expect(refusal(await s.start(project, undefined, "go", "?permissions=auto"))[1]).toBe("permissions_refused");
  expect(s.made()).toEqual(before);
  // Codex can take a model away after the look: that session never began, and says so each time.
  s.codex.now = { ...READY, models: [...MODELS, { id: "gpt-refused", name: "Refused" }] };
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ model: "gpt-refused" }, "gone"))).toEqual([400, "model_unavailable", "That model is not offered here."]);
  }
  expect(s.store.list().map(({ status }) => status)).toEqual(["closed"]);
});

test("a start whose Codex does not start says why, as the session's log does, each time that it is sent, and its session is closed", async () => {
  const s = await setup({ ...READY, models: [{ id: "gpt-dies", name: "Dies", efforts: ["low", "high"] }] });
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ model: "gpt-dies" }, "one"))).toEqual([502, "start_failed", "Codex did not start. The reason is there."]);
    expect(refusal(await s.start({ model: "gpt-dies", effort: "high" }, "three"))).toEqual([502, "start_failed", "Codex is not signed in. Run: monad harness login codex"]);
    // Where there is no sentence for a phone the reason stays at the computer.
    expect(refusal(await s.start({ model: "gpt-dies", effort: "low" }, "two"))).toEqual([502, "start_failed", "The session's agent could not start."]);
  }
  const sessions = s.store.list();
  expect(sessions.map(({ status }) => status)).toEqual(["closed", "closed", "closed"]);
  const logged = sessions.flatMap(({ id }) => s.store.replayKinds(id, ["error"]).map(({ payload }) => (payload as { message: string }).message));
  expect(logged).toContain("Codex did not start. The reason is there");
});

test("a start that names an effort and no model gets that effort", async () => {
  const s = await setup();
  expect(await s.started200({ effort: "high" })).toMatchObject({ model: null, effort: "high" });
});

test("no chat goes from Codex to another agent, or from another agent to Codex, and nobody gets anything of it", async () => {
  const s = await setup();
  const sessions = { "codex-acp": await s.started200(), "claude-acp": await s.started200({ backend: "claude-acp" }), [LOCAL]: await s.started200({ backend: LOCAL }) };
  const before = s.got.length;
  for (const [from, to] of [["codex-acp", "claude-acp"], ["codex-acp", LOCAL], ["claude-acp", "codex-acp"], [LOCAL, "codex-acp"]] as const) {
    const { id } = sessions[from];
    const log = s.store.replay(id).length;
    const answers = [
      await s.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend: to } }),
      await s.signed("POST", `/app/v1/sessions/${id}/provider`, { backend: to, ask: "The server pc gets this whole chat.", mark: "one" }),
    ];
    expect({ from, to, answers: answers.map(refusal) }).toEqual({ from, to, answers: Array(2).fill([400, "model_unavailable", STAYS]) });
    expect([s.store.get(id)?.backend, s.store.replay(id).length]).toEqual([from, log]);
  }
  expect([s.got.length, s.codex.looks]).toEqual([before, 1]);
});

test("a session's options have the models and the efforts of all of them, before Codex named any in it", async () => {
  const s = await setup();
  const { id } = await s.started200();
  const target = `/app/v1/sessions/${id}/options`;
  expect(SessionOptionsSchema.parse((await s.phone.send("GET", target)).json)).toMatchObject({ backend: "codex-acp", models: MODELS });
  // What this session's own Codex named counts there, with the efforts that the list knows.
  s.store.writing.setCatalog(id, { models: [{ id: "gpt-b", name: "B" }] });
  expect((await s.phone.send("GET", target)).json.models).toEqual([MODELS[1]]);
  expect((await s.phone.send("PUT", target, { body: { model: "gpt-b", effort: "low" } })).json).toMatchObject({ model: "gpt-b", effort: "low" });
  expect(refusal(await s.phone.send("PUT", target, { body: { effort: "high" } }))[1]).toBe("effort_unavailable");
});
