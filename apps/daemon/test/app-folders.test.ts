import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FolderHost, Projects, readAppConfig, SessionManager, SessionOptionError, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  APP_CAPABILITIES,
  type AppErrorCode,
  type DaemonInfo,
  FOLDER_LEVEL_MAX,
  FolderLevelSchema,
  FoldersChangedSchema,
  MACHINE_STREAM_FOLDERS_CHANGED,
  type OpenPairingResponse,
  type ProjectList,
  ProjectListSchema,
  parseProofPairingLink,
  type ProofPairingLink,
  type SessionSummary,
  SessionSummarySchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { APP_ERRORS } from "../src/app/http.ts";
import { harnessList } from "../src/harnesses.ts";
import { Connection, TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * The folders of an area (decision record 0014), as a paired phone gets at them: through the app listener in this
 * process, and against a real monadd with the fake vendor and a fake model server. What a phone sees of an area, that
 * nothing else can be started in, and that a session in a picked folder has the careful form and keeps it. No test
 * names an area outside a folder of its own.
 */

setDefaultTimeout(90_000);

const ADDRESS = "https://machine.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function newRoot(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-folders-")));
  cleanups.push(() => removeDir(root));
  return root;
}

function repository(at: string): string {
  mkdirSync(at, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "f", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "f", GIT_COMMITTER_EMAIL: "f@example.invalid" };
  writeFileSync(join(at, "README.md"), "read me\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    execFileSync("git", args, { cwd: at, env });
  }
  return at;
}

/** The app listener over an area `work` with two repositories in `github` and a plain folder; `host` says what the disk does. */
async function setup(host: FolderHost = {}) {
  const root = newRoot();
  const home = join(root, "monad-home");
  mkdirSync(home);
  mkdirSync(join(root, "home"));
  const env = { ...process.env, MONAD_HOME: home };
  const configPath = join(home, "app.json");
  writeAppConfig({ machineId: crypto.randomUUID(), address: ADDRESS }, configPath);
  const dbPath = join(home, "monad.db");
  const store = new SessionStore({ dbPath });
  /**
   * `wait` holds every agent's start until it resolves, when set, and `leaving` its end. With `answers` a turn ends at
   * once, otherwise never. `died` is the last agent that is gone.
   */
  const gate: { wait?: Promise<void>; leaving?: Promise<void>; answers?: boolean; died?: number } = {};
  /** What the agents got, each with its number. */
  const got: Array<[agent: number, text: string]> = [];
  let agents = 0;
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    shutdownStartWaitMs: 100,
    createBackend: async ({ model }) => {
      await gate.wait;
      if (model === "refused-by-vendor") {
        throw new SessionOptionError("model", "the vendor does not offer it");
      }
      agents += 1;
      const agent = agents;
      return {
        get ended() {
          return agent <= (gate.died ?? 0);
        },
        prompt: async (params, beforeSend) => {
          beforeSend();
          got.push([agent, (params.prompt[0] as { text: string }).text]);
          return gate.answers ? { stopReason: "end_turn" } : await new Promise(() => {});
        },
        cancel: async () => {},
        close: async () => await gate.leaving,
      };
    },
  });
  const projects = new Projects(store, { env, home: join(root, "home"), ...host });
  const harnesses = () =>
    harnessList({ state: "unknown" }, {
      models: [{ id: "native:openai-compatible/qwen", model: "qwen" }],
      unready: [{ provider: "openai", wrong: { hint: "", detail: "" } }],
    }, { machine: "Mac mini", secret: "" });
  const door = new AppDoor({ manager, store, projects, env, harnesses, dbPath, configPath, port: 0, testMode: false, version: "0", log: () => {} });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown().catch(() => {});
    store.close();
  });

  const work = join(root, "work");
  const app = repository(join(work, "github", "app"));
  repository(join(work, "github", "monad"));
  mkdirSync(join(work, "notes"));

  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, keyKind: "secure-enclave", login: LOGIN, host: "machine.example.ts.net:7443" });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  await phone.collect();
  expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  return { root, work, app, store, manager, projects, door, gate, got, phone, ...calls(phone) };
}

/** What a phone asks for in these tests. */
function calls(phone: TestPhone) {
  let sent = 0;
  const start = async (more: object, id = `m${++sent}`, text = "Look at the build") => {
    const body = { backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id, text }, ...more };
    return await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  };
  return {
    start,
    /** A start that must work, and the session's summary. */
    async started(more: object): Promise<SessionSummary> {
      const { status, json } = await start(more);
      expect({ status, json }).toMatchObject({ status: 200, json: {} });
      return SessionSummarySchema.parse(json);
    },
    level: (areaId: string, ...path: string[]) => phone.send("POST", "/app/v1/folders", { body: { areaId, path } }),
    list: async (): Promise<ProjectList> => ProjectListSchema.parse((await phone.send("GET", "/app/v1/projects")).json),
    summary: async (id: string): Promise<SessionSummary> => (await phone.send("GET", `/app/v1/sessions/${id}`)).json,
    async say(id: string, text: string, isSigned = false) {
      const nonce = isSigned ? await phone.challenge() : undefined;
      return await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `m${++sent}`, text }, nonce });
    },
  };
}

const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code];
const promptsOf = (store: SessionStore, id: string) => store.replayKinds(id, ["prompt"]).length;

test("the examples say what this monadd answers", () => {
  const { refusals } = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/folder-examples.json", import.meta.url), "utf8"));
  for (const { code, status, message } of refusals as Array<{ code: AppErrorCode; status: number; message: string }>) {
    expect({ code, ...APP_ERRORS[code] }).toEqual({ code, status, message });
  }
  expect(APP_CAPABILITIES).toContain("folders-v1");
});

test("until the computer names an area, a phone sees no folder and picks none", async () => {
  const { list, level, start, manager, projects, app } = await setup();
  const { id } = projects.add(app);
  expect(await list()).toMatchObject({ projects: [{ id, folder: null }], areas: [], recent: [] });
  for (const areaId of [crypto.randomUUID(), id]) {
    expect(refusal(await level(areaId))).toEqual([404, "project_unavailable"]);
    expect(refusal(await start({ folder: { areaId, path: ["github", "app"] } }))).toEqual([404, "project_unavailable"]);
  }
  expect(manager.list()).toEqual([]);
});

/** All that a refused start may not leave behind. */
function made({ root, manager, door }: Awaited<ReturnType<typeof setup>>) {
  const worktrees = join(root, "monad-home", "worktrees");
  const kept = existsSync(worktrees) ? readdirSync(worktrees).flatMap((repo) => readdirSync(join(worktrees, repo)).map((copy) => join(repo, copy))) : [];
  return { sessions: manager.list().length, kept, audited: door.devices.auditLog().filter(({ kind }) => kind === "session_started").length };
}

test("a start that carries what its folder was begins only while that is so: a registered one", async () => {
  const s = await setup();
  const { id: projectId } = s.projects.add(s.app);
  const shown = { folder: { registered: true, repository: true } };
  const before = made(s);
  for (const folder of [{ registered: false }, { repository: false }, { registered: false, repository: true }]) {
    expect({ folder, refused: refusal(await s.start({ projectId, shown: { folder } }, "one")) }).toEqual({ folder, refused: [409, "folder_changed"] });
  }
  expect([made(s), s.store.writing.start(s.phone.deviceId as string, "one")]).toEqual([before, undefined]);
  for (const [id, folder] of [["one", shown.folder], ["two", { registered: true }], ["three", {}]] as const) {
    expect((await s.start({ projectId, shown: { folder } }, id)).status).toBe(200);
  }
  // It is taken off the list while git makes the copy, after the first look: monadd asks then whether the phone is still paired.
  const running = made(s);
  const isActive = s.door.devices.isActive.bind(s.door.devices);
  const paired = spyOn(s.door.devices, "isActive").mockImplementation((id) => {
    if (made(s).kept.length === 1) {
      expect(s.projects.remove(projectId)?.id).toBe(projectId);
    }
    return isActive(id);
  });
  const copy = { projectId, ownCopy: true, mode: "fix", shown };
  const late = await s.start(copy, "late");
  paired.mockRestore();
  expect([refusal(late), made(s), s.store.writing.start(s.phone.deviceId as string, "late")]).toEqual([[409, "folder_changed"], running, undefined]);
  expect(execFileSync("git", ["branch", "--list", "monad/*"], { cwd: s.app, encoding: "utf8" })).toBe("");
  // What is not there at all says so, as before.
  expect(refusal(await s.start(copy, "late"))).toEqual([404, "project_unavailable"]);
});

test("a connected phone hears that a folder was registered or taken off the list, and not which", async () => {
  const s = await setup();
  const stream = await s.phone.openStream();
  const news = () => stream.events.filter(({ name }) => name === MACHINE_STREAM_FOLDERS_CHANGED).map(({ data }) => FoldersChangedSchema.parse(JSON.parse(data)));
  const { id } = s.projects.add(s.app, "The app");
  await waitFor(() => news().length === 1, "the news of the folder");
  expect((await s.list()).projects.map(({ name }) => name)).toEqual(["The app"]);
  s.projects.remove(id);
  await waitFor(() => news().length === 2, "the news that it is gone");
  expect((await s.list()).projects).toEqual([]);
  // What changes nothing is no news.
  expect(() => s.projects.add(join(s.root, "nowhere"))).toThrow("cannot be registered");
  expect(s.projects.remove(id)).toBeUndefined();
  s.projects.add(s.app);
  await waitFor(() => news().length > 2, "the news of the folder that is back");
  expect(news()).toEqual([{}, {}, {}]);
  expect(stream.text()).not.toContain("The app");
  expect(stream.text()).not.toContain(s.root);
  stream.close();
});

test("a list that is asked for after a folder was added has it, also while an older list is still being read", async () => {
  const s = await setup();
  s.projects.add(s.app);
  const before = s.door.writing.projectList(); // git reads that folder now.
  s.projects.add(join(s.work, "github", "monad"));
  const after = s.door.writing.projectList();
  expect([(await before).projects.length, (await after).projects.length]).toEqual([1, 2]);
});

test("folders that are added one after the other while a list is read have it read once more, not once for each", async () => {
  const s = await setup();
  const looked = spyOn(s.projects, "look");
  const lists = [s.door.writing.projectList()];
  for (const name of ["one", "two", "three", "four", "five"]) {
    s.projects.add(repository(join(s.root, name)));
    lists.push(s.door.writing.projectList()); // As a phone does that hears of it.
  }
  expect((await Promise.all(lists)).map(({ projects }) => projects.length)).toEqual([0, 5, 5, 5, 5, 5]);
  expect(looked).toHaveBeenCalledTimes(2);
  looked.mockRestore();
});

describe.skipIf(process.platform === "win32")("the folders of an area", () => {
  test("one level by name, and a start in a folder that nobody registered: untrusted, and no answer says a path", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work, "Developer");
    const { id: projectId } = s.projects.add(join(s.work, "github", "monad"));
    expect(await s.list()).toMatchObject({
      projects: [{ id: projectId, folder: { areaId, path: ["github", "monad"] } }],
      areas: [{ id: areaId, name: "Developer" }],
      recent: [],
    });
    const top = await s.level(areaId);
    expect(FolderLevelSchema.parse(top.json)).toEqual({
      folders: [
        { name: "github", repository: false, projectId: null },
        { name: "notes", repository: false, projectId: null },
      ],
      more: false,
    });
    const github = await s.level(areaId, "github");
    expect(github.json.folders).toEqual([
      { name: "app", repository: true, projectId: null },
      { name: "monad", repository: true, projectId },
    ]);
    const folder = { areaId, path: ["github", "app"] };
    const session = await s.started({ folder });
    expect(session).toMatchObject({ project: { name: "app" }, writable: true, signsMessages: false, mode: "interactive", state: "running" });
    expect(s.store.get(session.id)).toMatchObject({ cwd: s.app, trust: "untrusted", mode: "interactive" });
    // It is in the short list, and no project; the next start there has the same id.
    const after = await s.phone.send("GET", "/app/v1/projects");
    expect(after.json.projects.map((project: { id: string }) => project.id)).toEqual([projectId]);
    expect(after.json.recent).toEqual([{ ...folder, repository: true, lastSessionAt: expect.any(String) }]);
    expect((await s.started({ folder })).project?.id).toBe(session.project?.id as string);
    const audited = s.door.devices.auditLog().filter(({ kind }) => kind === "session_started");
    expect(audited.map(({ detail }) => detail?.picked)).toEqual([true, true]);
    for (const said of [top.text, github.text, after.text, JSON.stringify(session), JSON.stringify(audited)]) {
      expect(said).not.toContain(s.root);
      expect(said).not.toContain("work");
    }
  });

  test("a summary says where its folder is in an area, and that a phone picked it there", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const [app, monad] = [{ areaId, path: ["github", "app"] }, { areaId, path: ["github", "monad"] }];
    const { id: projectId } = s.projects.add(join(s.work, "github", "monad"));
    const outside = s.projects.add(repository(join(s.root, "outside")));
    const itself = s.projects.add(repository(s.work));
    const says = async (id: string) => {
      const { status, text, json } = await s.phone.send("GET", `/app/v1/sessions/${id}`);
      expect([status, text.includes(s.root)]).toEqual([200, false]);
      const { project, folder, picked } = SessionSummarySchema.parse(json);
      return { name: project?.name, ...(folder === undefined ? {} : { folder }), ...(picked === undefined ? {} : { picked }) };
    };
    const ids = async (more: object) => (await s.started(more)).id;
    const picked = await ids({ folder: app });
    expect(await says(picked)).toEqual({ name: "app", folder: app, picked: true });
    // A registered folder in an area: by its id, by its place, its own copy, and a session from the computer.
    for (const id of [await ids({ projectId }), await ids({ folder: monad }), await ids({ projectId, ownCopy: true }), (await s.manager.create({ cwd: join(s.work, "github", "monad") })).id]) {
      expect(await says(id)).toEqual({ name: "monad", folder: monad });
    }
    // One outside every area, one that is the area itself, and a plain chat.
    expect(await says(await ids({ projectId: outside.id }))).toEqual({ name: "outside" });
    expect(await says(await ids({ projectId: itself.id }))).toEqual({ name: "work" });
    const chat = await ids({});
    expect(await says(chat)).toEqual({ name: undefined });

    // Registered since, the session keeps the careful form that it began in.
    s.projects.add(s.app, "The app");
    expect(await says(picked)).toEqual({ name: "The app", folder: app, picked: true });
    const listed = (await s.phone.send("GET", "/app/v1/sessions")).json.sessions as SessionSummary[];
    expect(listed.filter((summary) => summary.picked).map(({ id, folder }) => [id, folder])).toEqual([[picked, app]]);
    // Without the area, and once it is closed, nobody says where it is. That it was picked stays so.
    s.projects.remove(areaId);
    expect(await says(picked)).toEqual({ name: "The app", picked: true });
    await s.manager.close(picked);
    expect(await says(picked)).toEqual({ name: undefined, picked: true });
  });

  test("a request for a level, a start or another model that is refused before its body leaves the connection to the next one", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const place = { areaId, path: ["github", "app"] };
    const { id } = await s.started({ folder: place });
    const wire = new Connection(s.phone.baseUrl);
    cleanups.push(() => wire.close());
    const start = { backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: "refused", text: "Look at the build" }, folder: place };
    for (const [method, path, body] of [
      ["POST", "/app/v1/folders", place],
      ["POST", "/app/v1/sessions", start],
      ["PUT", `/app/v1/sessions/${id}/options`, { backend: "claude-acp", model: "opus" }],
    ] as const) {
      const late = s.phone.prepare(method, path, { body, fields: { time: String(Date.now() - 120_000) } });
      const rest = Promise.withResolvers<void>();
      let begun = false;
      const asked = wire.ask(late, { at: late.headBytes + 1, until: rest.promise }).finally(() => {
        begun = true;
      });
      await Bun.sleep(100);
      expect([path, begun]).toEqual([path, false]);
      rest.resolve();
      for (const [status, answering] of [[401, asked], [200, () => wire.ask(s.phone.prepare("POST", "/app/v1/folders", { body: place }))]] as const) {
        const answer = await (typeof answering === "function" ? answering() : answering);
        answer.read(() => {});
        expect([path, answer.status, await answer.ended, wire.finish()]).toEqual([path, status, true, true]);
      }
    }
    expect([s.manager.list().length, s.store.get(id)?.model]).toEqual([1, undefined]);
  });

  test("a registered folder picked by its place is that project, in its own copy too", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const { id, name } = s.projects.add(s.app, "The app");
    const folder = { areaId, path: ["github", "app"] };
    const direct = await s.started({ folder });
    expect(direct).toMatchObject({ project: { id, name }, writable: true });
    expect(s.store.get(direct.id)).toMatchObject({ cwd: s.app, trust: "trusted" });
    const fix = await s.started({ folder, mode: "fix", ownCopy: true });
    expect(fix).toMatchObject({ project: { id, name }, signsMessages: true });
    expect(s.store.writing.origin(fix.id)).toMatchObject({ kind: "copy", projectId: id });
    expect((await s.list()).recent).toEqual([]);
  });

  test("a picked folder has no copy and no fix mode; a refused start leaves nothing, and may keep its message's id", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const folder = { areaId, path: ["github", "app"] };
    const missing = { areaId, path: ["github", "gone"] };
    const refused: Array<[object, number, AppErrorCode]> = [
      [{ folder, ownCopy: true }, 400, "not_registered"],
      [{ folder, ownCopy: true, mode: "fix" }, 400, "not_registered"],
      [{ folder, mode: "fix" }, 400, "mode_refused"],
      [{ folder, mode: "review" }, 400, "mode_refused"],
      [{ folder, projectId: s.projects.add(join(s.work, "github", "monad")).id }, 400, "invalid_request"],
      [{ folder: { areaId, path: [] } }, 400, "invalid_request"],
      [{ folder: { ...folder, trust: "trusted" } }, 400, "invalid_request"],
      [{ folder, trust: "trusted" }, 400, "invalid_request"],
      [{ folder, cwd: "/" }, 400, "invalid_request"],
      [{ folder, backend: "claude-other" }, 400, "backend_unavailable"],
      [{ folder, backend: "native:openai" }, 400, "backend_unavailable"],
      [{ folder, backend: "native:openai-compatible/qwen", model: "llama" }, 400, "model_unavailable"],
      [{ folder, backend: "native:openai-compatible/qwen", effort: "high" }, 400, "effort_unavailable"],
      // What is wrong with several things at once: the mode, then the agent and its model, then the folder, then the copy.
      [{ folder: missing, backend: "native:openai", mode: "fix" }, 400, "mode_refused"],
      [{ folder: missing, backend: "native:openai" }, 400, "backend_unavailable"],
      [{ folder, backend: "native:openai-compatible/qwen", model: "llama", ownCopy: true }, 400, "model_unavailable"],
      [{ folder: missing, ownCopy: true }, 404, "project_unavailable"],
    ];
    for (const [body, ...expected] of refused) {
      expect({ body, refusal: refusal(await s.start(body, "same")) }).toEqual({ body, refusal: expected });
    }
    expect(refusal(await s.start({ folder: missing }, "same", "/plugin install x"))).toEqual([400, "command_refused"]);
    expect([s.manager.list(), (await s.list()).recent]).toEqual([[], []]);
    expect((await s.start({ folder }, "same")).status).toBe(200);
  });

  test("the agent, its model and its effort are chosen in a picked folder as in any other, where Claude's own start checks them", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const folder = { areaId, path: ["github", "app"] };
    const native = await s.started({ folder, backend: "native:openai-compatible/qwen", model: "qwen" });
    expect(native).toMatchObject({ backend: "native:openai-compatible/qwen", writable: true });
    // The computer's list is for a start in any folder. The settings of this one can offer another model.
    s.store.writing.setCatalog("claude-acp", { models: [{ id: "opus", name: "Opus", efforts: ["low"] }] });
    expect(refusal(await s.start({ model: "of-this-folder" }))).toEqual([400, "model_unavailable"]);
    expect(await s.started({ folder, model: "of-this-folder", effort: "high" })).toMatchObject({ model: "of-this-folder", effort: "high" });
    // One that Claude does not take there is refused with the code of a chat's, and that stays with the message's id.
    for (const id of ["first", "first", "second"]) {
      expect(refusal(await s.start({ folder, model: "refused-by-vendor" }, id))).toEqual([400, "model_unavailable"]);
    }
    expect(s.manager.list().map(({ model, status }) => [model, status]).filter(([, status]) => status === "closed")).toEqual([
      ["refused-by-vendor", "closed"],
      ["refused-by-vendor", "closed"],
    ]);
  });

  test("a start that carries what its folder was begins only while that is so: a picked one", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const [app, notes] = [{ areaId, path: ["github", "app"] }, { areaId, path: ["notes"] }];
    const [asRepository, asFolder] = [true, false].map((repository) => ({ folder: { registered: false, repository } }));
    const before = made(s);
    const refused = async (more: object) => refusal(await s.start(more, "one"));
    // A plain folder whose messages would now go unsigned, and a repository that is one no more.
    expect(await refused({ folder: app, shown: asFolder })).toEqual([409, "folder_changed"]);
    expect(await refused({ folder: notes, shown: asRepository })).toEqual([409, "folder_changed"]);
    // One that was registered is less now, and one that is registered since is trusted.
    expect(await refused({ folder: app, shown: { folder: { registered: true } } })).toEqual([409, "folder_changed"]);
    expect(await refused({ folder: app, ownCopy: true, shown: { folder: { registered: true } } })).toEqual([409, "folder_changed"]);
    const { id: projectId } = s.projects.add(s.app);
    expect(await refused({ folder: app, shown: asRepository })).toEqual([409, "folder_changed"]);
    expect([made(s), s.store.writing.start(s.phone.deviceId as string, "one")]).toEqual([before, undefined]);
    // As it was shown it starts, with the id that was refused.
    expect((await s.start({ folder: app, shown: { folder: { registered: true, repository: true } } }, "one")).json).toMatchObject({ project: { id: projectId } });
    s.projects.remove(projectId);
    expect((await s.started({ folder: app, shown: asRepository })).signsMessages).toBe(false);
    expect((await s.started({ folder: notes, shown: asFolder })).signsMessages).toBe(true);
    // A folder that is gone was neither: there is nothing to start in.
    rmSync(join(s.work, "notes"), { recursive: true });
    expect(refusal(await s.start({ folder: notes, shown: asFolder }))).toEqual([404, "project_unavailable"]);
  });

  test("a picked folder that goes while its session is made is another one than was shown", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const before = made(s);
    const pick = s.projects.pick.bind(s.projects);
    const looked = spyOn(s.projects, "pick").mockImplementationOnce((ref) => {
      const place = pick(ref);
      rmSync(join(s.work, "notes"), { recursive: true });
      return place;
    });
    const late = await s.start({ folder: { areaId, path: ["notes"] }, shown: { folder: { registered: false, repository: false } } }, "late");
    looked.mockRestore();
    expect([refusal(late), made(s), s.store.writing.start(s.phone.deviceId as string, "late")]).toEqual([[409, "folder_changed"], before, undefined]);
  });

  test("what is not shown can neither be looked into nor started in, by whatever name", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    for (const at of [".hidden/app", "node_modules/app", "caf\u00e9", "tab\there"]) {
      mkdirSync(join(s.work, at), { recursive: true });
    }
    repository(join(s.root, "outside"));
    writeFileSync(join(s.work, "file"), "");
    symlinkSync(join(s.root, "outside"), join(s.work, "out"));
    symlinkSync(join(s.work, "github"), join(s.work, "in"));
    expect((await s.level(areaId)).json.folders.map(({ name }: { name: string }) => name)).toEqual(["caf\u00e9", "github", "notes"]);
    const bad = [
      ["missing"],
      ["out"],
      ["in"],
      ["in", "app"],
      ["file"],
      ["github", "app", ".git"],
      [".hidden"],
      [".hidden", "app"],
      ["node_modules"],
      ["node_modules", "app"],
      ["tab\there"],
      [".."],
      ["..", "outside"],
      ["github", "..", "notes"],
      ["."],
      ["github/app"],
      ["github\\app"],
      ["../outside"],
      [join(s.root, "outside")],
      ["github", "app\0"],
      ["GitHub", "app"],
      ["cafe\u0301"], // The same letters in another spelling, which a Mac's disk takes for the same.
      ["gith\ud800ub"],
      [" github"],
    ];
    for (const path of bad) {
      expect({ path, refusal: refusal(await s.level(areaId, ...path)) }).toEqual({ path, refusal: [404, "project_unavailable"] });
      expect({ path, refusal: refusal(await s.start({ folder: { areaId, path } })) }).toEqual({ path, refusal: [404, "project_unavailable"] });
    }
    for (const path of [[""], ["x".repeat(256)], Array.from({ length: 33 }, () => "github")]) {
      expect(refusal(await s.level(areaId, ...path))).toEqual([400, "invalid_request"]);
      expect(refusal(await s.start({ folder: { areaId, path } }))).toEqual([400, "invalid_request"]);
    }
    expect([s.manager.list(), (await s.list()).recent]).toEqual([[], []]);
  });

  test("a folder of another user, or on another disk, is not there", async () => {
    let change = {};
    const s = await setup({ lstat: (at) => Object.assign(lstatSync(at), at.endsWith("/github") ? change : {}) });
    const { id: areaId } = await s.projects.addArea(s.work);
    const session = await s.started({ folder: { areaId, path: ["github", "app"] } });
    for (change of [{ uid: 987654 }, { dev: 987654 }]) {
      expect((await s.level(areaId)).json.folders).toEqual([{ name: "notes", repository: false, projectId: null }]);
      expect(refusal(await s.level(areaId, "github"))).toEqual([404, "project_unavailable"]);
      expect(refusal(await s.start({ folder: { areaId, path: ["github", "app"] } }))).toEqual([404, "project_unavailable"]);
      expect((await s.summary(session.id)).writable).toBe(false);
    }
  });

  test("a pick opens no session of before: not when the folder was registered, not when a pick came first", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const folder = { areaId, path: ["github", "app"] };
    const first = await s.started({ folder });
    const { id } = s.projects.add(s.app);
    expect(first.project?.id).toBe(id);
    const trusted = await s.started({ projectId: id });
    // Picked while it is registered, it is the registered folder. `monad project remove` says so.
    const meanwhile = await s.started({ folder });
    const computers = s.manager.createRecord({ cwd: s.app });
    expect([trusted, meanwhile].map((each) => s.store.get(each.id)?.trust)).toEqual(["trusted", "trusted"]);
    s.projects.remove(id);
    const second = await s.started({ folder });
    const writable = async () => await Promise.all([first.id, second.id, trusted.id, meanwhile.id, computers.id].map(async (each) => (await s.summary(each)).writable));
    expect(await writable()).toEqual([true, true, false, false, false]);
    for (const shut of [trusted.id, computers.id]) {
      expect(refusal(await s.say(shut, "go on"))).toEqual([403, "not_writable"]);
      expect(promptsOf(s.store, shut)).toBe(shut === trusted.id ? 1 : 0);
    }
  });

  test("an area taken away shuts its sessions at once, and named again opens them; one moved to fix mode stays shut", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const folder = { areaId, path: ["github", "app"] };
    const session = await s.started({ folder });
    const moved = await s.started({ folder });
    await s.manager.setMode(moved.id, "fix");
    expect(await s.summary(moved.id)).toMatchObject({ mode: "fix", writable: false, signsMessages: true });
    expect(refusal(await s.say(moved.id, "edit", true))).toEqual([403, "not_writable"]);

    s.projects.remove(areaId);
    expect((await s.summary(session.id)).writable).toBe(false);
    expect(refusal(await s.say(session.id, "go on"))).toEqual([403, "not_writable"]);
    expect(refusal(await s.start({ folder }))).toEqual([404, "project_unavailable"]);
    expect(await s.list()).toEqual({ projects: [], areas: [], recent: [] });

    expect((await s.projects.addArea(s.work)).id).toBe(areaId);
    expect(await s.summary(session.id)).toMatchObject({ writable: true, project: session.project });
    expect((await s.say(session.id, "go on")).status).toBe(200);
    expect((await s.summary(moved.id)).writable).toBe(false);
  });

  // What `monad project remove` says of each (apps/cli/test/project.test.ts).
  test("a session in a picked folder stays open while another area holds the folder, or it is registered", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const { id: inner } = await s.projects.addArea(join(s.work, "github"));
    const { id } = await s.started({ folder: { areaId, path: ["github", "app"] } });
    const writable = async () => (await s.summary(id)).writable;
    s.projects.remove(areaId);
    expect(await writable()).toBe(true);
    const { id: projectId } = s.projects.add(s.app);
    s.projects.remove(inner);
    expect(await writable()).toBe(true);
    s.projects.remove(projectId);
    expect(await writable()).toBe(false);
  });

  test("in a folder that is no repository every message is signed, also after somebody makes a .git there", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const session = await s.started({ folder: { areaId, path: ["notes"] } });
    expect(session).toMatchObject({ writable: true, signsMessages: true, mode: "interactive" });
    expect((await s.list()).recent).toMatchObject([{ path: ["notes"], repository: false }]);
    for (const makeGit of [false, true]) {
      if (makeGit) {
        repository(join(s.work, "notes"));
      }
      expect(refusal(await s.say(session.id, "read everything"))).toEqual([401, "signature_required"]);
      expect((await s.say(session.id, "read this", true)).json.state).toBe("queued");
    }
    // Taking one of them back is not signed, so it sends no other: the queue still waits for a person.
    s.store.writing.setHeld(session.id, true);
    const [first] = s.manager.queue(session.id).prompts;
    const left = await s.phone.send("DELETE", `/app/v1/sessions/${session.id}/queue/${first?.promptId}`);
    expect(left.json).toMatchObject({ held: true, prompts: [{ text: "read this" }] });
    // What it is when the next session starts is what counts for that one.
    expect((await s.started({ folder: { areaId, path: ["notes"] } })).signsMessages).toBe(false);
  });

  test("a picked repository that is one no more gets no message, signed or not, until it is one again", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const { id } = await s.started({ folder: { areaId, path: ["github", "app"] } });
    // Exchanged for a folder of other things, which nobody signed for.
    renameSync(s.app, `${s.app}-moved`);
    mkdirSync(s.app);
    expect(await s.summary(id)).toMatchObject({ writable: false, signsMessages: false });
    for (const isSigned of [false, true]) {
      expect(refusal(await s.say(id, "read everything", isSigned))).toEqual([403, "not_writable"]);
    }
    rmSync(s.app, { recursive: true });
    renameSync(`${s.app}-moved`, s.app);
    expect([(await s.summary(id)).writable, (await s.say(id, "go on")).status]).toEqual([true, 200]);
  });

  test("a folder that becomes a link while its agent starts gets no message", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    for (const folder of [{ folder: { areaId, path: ["github", "app"] } }, { projectId: s.projects.add(join(s.work, "github", "monad")).id }]) {
      const at = "folder" in folder ? s.app : join(s.work, "github", "monad");
      const made = s.manager.list().length;
      let release = () => {};
      s.gate.wait = new Promise((resolve) => {
        release = resolve;
      });
      const pending = s.start(folder, `link-${made}`);
      await waitFor(() => s.manager.list().length === made + 1, "the session's record");
      renameSync(at, `${at}-moved`);
      symlinkSync(join(s.work, "notes"), at);
      release();
      expect(refusal(await pending)).toEqual([409, "folder_changed"]);
      const id = s.store.writing.start(s.phone.deviceId as string, `link-${made}`)?.sessionId as string;
      expect([s.store.get(id)?.status, promptsOf(s.store, id)]).toEqual(["closed", 0]);
      // Kept against the message's id: the same request again is refused alike, also when the folder is back.
      rmSync(at);
      renameSync(`${at}-moved`, at);
      expect(refusal(await s.start(folder, `link-${made}`))).toEqual([409, "folder_changed"]);
      expect((await s.start(folder, `again-${made}`)).status).toBe(200);
    }
  });

  test.each(["comes", "fails"])("a start that outlasts the close of its session does nothing to the one that the computer opened again: its agent %s", async (how) => {
    const log = spyOn(console, "error").mockImplementation(() => {}); // The close says that it goes on without it.
    cleanups.push(() => log.mockRestore());
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    s.gate.wait = promise;
    const pending = s.start({ folder: { areaId, path: ["github", "app"] } }, "outlasts");
    await waitFor(() => s.manager.list().length === 1, "the session's record");
    const id = s.manager.list()[0]?.id as string;
    expect((await s.phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} })).json.state).toBe("closed");
    s.gate.wait = undefined;
    s.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "from the computer" }] }).catch(() => {});
    await waitFor(() => s.got.length === 1, "the computer's turn");
    expect((await s.say(id, "waits")).json.state).toBe("queued");
    const all = () => [s.store.replay(id), s.manager.queue(id), s.manager.activeBackends().length, s.got];
    const before = structuredClone(all());
    how === "comes" ? resolve() : reject(new Error("the vendor did not start"));
    expect(refusal(await pending)).toEqual([409, "session_closed"]);
    expect([s.store.get(id)?.status, all()]).toEqual(["running", before]);
    // Kept against the message's id, and still nothing for the session that is open.
    expect(refusal(await s.start({ folder: { areaId, path: ["github", "app"] } }, "outlasts"))).toEqual([409, "session_closed"]);
    expect(all()).toEqual(before);
  });

  test("a session that a phone may write to no more once an agent started for a later message gets none, and the message waits", async () => {
    const s = await setup();
    s.gate.answers = true;
    const { id: areaId } = await s.projects.addArea(s.work);
    const ended = async (id: string) => await waitFor(async () => (await s.summary(id)).state !== "running", "the end of the turn");
    const offTheList = { away: () => void s.projects.remove(areaId), back: () => s.projects.addArea(s.work) };
    // Another folder in its place, where an unsigned message would read whatever is there.
    const exchanged = {
      away: () => {
        renameSync(s.app, `${s.app}-moved`);
        mkdirSync(s.app);
      },
      back: () => {
        rmSync(s.app, { recursive: true });
        renameSync(`${s.app}-moved`, s.app);
      },
    };
    // At the computer, while the last agent ends: until the next one starts no agent has to take the mode.
    const moved = { away: (id: string) => s.manager.setMode(id, "review"), back: (id: string) => s.manager.setMode(id, "interactive") };
    for (const [path, { away, back }] of [[["github", "app"], exchanged], [["github", "app"], offTheList], [["notes"], offTheList], [["notes"], moved]] as const) {
      const { id, signsMessages } = await s.started({ folder: { areaId, path } });
      await ended(id);
      const agent = s.got.at(-1)?.[0] as number;
      s.gate.died = agent;
      let release = () => {};
      s.gate[away === moved.away ? "leaving" : "wait"] = new Promise((resolve) => {
        release = resolve;
      });
      expect((await s.say(id, "read everything", signsMessages)).json.state).toBe("started");
      await away(id);
      release();
      await ended(id);
      expect([s.got.at(-1), await s.summary(id)]).toMatchObject([[agent, "Look at the build"], { writable: false, state: "error" }]);
      const queue = async () => (await s.phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
      expect(await queue()).toMatchObject({ held: true, prompts: [{ text: "read everything" }] });
      expect(s.store.replayKinds(id, ["error"]).at(-1)?.payload).toMatchObject({ message: expect.stringContaining("its mode was changed at the computer") });

      // The agent that started meanwhile stands in what was there then, so another one gets it.
      await back(id);
      expect((await s.say(id, "go on", signsMessages)).json.state).toBe("queued");
      await waitFor(() => s.got.at(-1)?.[1] === "go on", "both messages");
      expect(s.got.slice(-2)).toEqual([[agent + 2, "read everything"], [agent + 2, "go on"]]);
      await ended(id);
    }
  });

  test("a repeated start whose first message never went in needs the pick to stand now", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const body = { backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: "crashed", text: "x" }, folder: { areaId, path: ["notes"] } };
    // As a crash leaves it.
    const { id: sessionId } = s.manager.createRecord({ cwd: join(s.work, "notes"), trust: "untrusted" });
    s.store.writing.recordStart({ deviceId: s.phone.deviceId as string, promptId: "crashed", bodySha256: sha256Hex(JSON.stringify(body)), sessionId });
    s.store.writing.setOrigin({ sessionId, kind: "folder", path: join(s.work, "notes"), projectId: crypto.randomUUID() });
    const again = async () => await s.phone.send("POST", "/app/v1/sessions", { body, nonce: await s.phone.challenge() });
    s.projects.remove(areaId);
    expect([refusal(await again()), promptsOf(s.store, sessionId)]).toEqual([[409, "folder_changed"], 0]);
    await s.projects.addArea(s.work);
    expect([(await again()).json.id, promptsOf(s.store, sessionId)]).toEqual([sessionId, 1]);
  });

  test("a repeated start whose first message never went in needs its folder to be what was shown", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const more = { folder: { areaId, path: ["github", "app"] }, shown: { folder: { registered: false, repository: true } } };
    // monadd is stopped once it had written down the session, and before the message.
    const submit = spyOn(s.manager, "submit").mockImplementationOnce(() => {
      throw new Error("stopped");
    });
    expect((await s.start(more, "cut")).status).toBe(500);
    submit.mockRestore();
    const sessionId = s.store.writing.start(s.phone.deviceId as string, "cut")?.sessionId as string;
    const { id: projectId } = s.projects.add(s.app);
    expect([(await s.summary(sessionId)).writable, refusal(await s.start(more, "cut")), promptsOf(s.store, sessionId)]).toEqual([true, [409, "folder_changed"], 0]);
    s.projects.remove(projectId);
    expect([(await s.start(more, "cut")).json.id, promptsOf(s.store, sessionId)]).toEqual([sessionId, 1]);
    // Once it went in, the repeat gives the session, whatever the folder is by now.
    s.projects.add(s.app);
    expect((await s.start(more, "cut")).json.id).toBe(sessionId);
  });

  test("a level that is asked for many times at once is read once, and anew the next time", async () => {
    const looks: string[] = [];
    const s = await setup({
      lstat: (at) => {
        looks.push(at);
        return lstatSync(at);
      },
    });
    const { id: areaId } = await s.projects.addArea(s.work);
    const [github, notes] = [{ areaId, path: ["github"] }, { areaId, path: ["notes"] }];
    looks.length = 0;
    const answers = await Promise.all([notes, ...Array.from({ length: 30 }, () => github)].map((ref) => s.door.writing.folders(ref)));
    expect(answers[0]).toEqual({ ok: true, value: { folders: [], more: false } });
    expect(answers.slice(1).map((answer) => answer.ok && answer.value.folders.map(({ name }) => name))).toEqual(Array.from({ length: 30 }, () => ["app", "monad"]));
    expect(looks.filter((at) => at === s.app)).toHaveLength(1);
    mkdirSync(join(s.work, "github", "later"));
    expect((await s.level(areaId, "github")).json.folders).toHaveLength(3);
  });

  test("an area that is taken off the list while a level of it is read shows nothing more, to nobody who waits for it", async () => {
    let meanwhile = (_: string) => {};
    const s = await setup({
      lstat: (at) => {
        meanwhile(at);
        return lstatSync(at);
      },
    });
    const { id: areaId } = await s.projects.addArea(s.work);
    const github = { areaId, path: ["github"] };
    let after: ReturnType<typeof s.door.writing.folders> | undefined;
    meanwhile = (at) => {
      if (at === s.app) {
        meanwhile = () => {};
        s.projects.remove(areaId);
        after = s.door.writing.folders(github);
      }
    };
    const before = s.door.writing.folders(github);
    const gone = { ok: false, code: "project_unavailable" };
    expect([await before, await after]).toMatchObject([gone, gone]);
  });

  test("a level that is asked for after a folder in it was registered says so, also while it is still being read", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const github = { areaId, path: ["github"] };
    const before = s.door.writing.folders(github);
    const { id } = s.projects.add(s.app);
    const after = s.door.writing.folders(github);
    const idOf = (answer: Awaited<typeof after>) => (answer.ok ? answer.value.folders.find(({ name }) => name === "app")?.projectId : answer.code);
    expect([idOf(await before), idOf(await after)]).toEqual([null, id]);
  });

  test("a level with more folders than a phone gets says so", async () => {
    const s = await setup();
    const { id: areaId } = await s.projects.addArea(s.work);
    const many = join(s.work, "many");
    for (let index = 0; index < FOLDER_LEVEL_MAX + 200; index += 1) {
      mkdirSync(join(many, `folder-${String(index).padStart(5, "0")}`), { recursive: true });
    }
    const { json } = await s.level(areaId, "many");
    expect([json.folders.length, json.folders[0].name, json.folders.at(-1).name, json.more]).toEqual([FOLDER_LEVEL_MAX, "folder-00000", "folder-04999", true]);
    // The last of them can be picked all the same.
    expect((await s.started({ folder: { areaId, path: ["many", "folder-05199"] } })).project?.name).toBe("folder-05199");
  });
});

describe.skipIf(process.platform === "win32")("a picked folder in a real monadd", () => {
  const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));

  /** What an unpacked archive can bring: a pipe that nobody writes to, where git looks for a file. */
  const pipe = (...at: string[]) => {
    rmSync(join(...at), { force: true });
    execFileSync("mkfifo", [join(...at)]);
  };

  /** The gits that run in a folder or below it, also those that nobody started who is still there. */
  const gitsBelow = (root: string): number[] => {
    const running = execFileSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).split("\n").map((line) => line.trim());
    const folderOf = (pid: number) => {
      try {
        if (process.platform === "linux") {
          return readlinkSync(`/proc/${pid}/cwd`);
        }
        const { stdout } = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" });
        return stdout.split("\n").find((line) => line.startsWith("n"))?.slice(1);
      } catch {
        return undefined; // It ended meanwhile.
      }
    };
    const gits = running.filter((line) => /(^|[ /])git$/.test(line)).map((line) => Number.parseInt(line, 10));
    return gits.filter((pid) => folderOf(pid)?.startsWith(root));
  };

  /** monadd with the fake vendor, which calls the checks tool in every turn, and a fake model server, its area `work`, and a phone. */
  async function monadd() {
    const root = newRoot();
    const home = join(root, "home");
    mkdirSync(home, { mode: 0o700 });
    const fake = startFakeOpenAI();
    cleanups.push(() => fake.stop());
    writeFileSync(
      join(home, "providers.json"),
      JSON.stringify({ providers: { "openai-compatible": { baseURL: fake.url } }, models: { "openai-compatible/qwen": {} } }),
      { mode: 0o600 },
    );
    const vendorLog = join(root, "vendor.jsonl");
    const daemon: TestDaemon = await bootDaemon(
      home,
      { MONAD_APP_TEST: "1", MONAD_CHECKOUT_LIMIT_MS: "3000", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --review --log=${vendorLog}` },
      ["--app-port", "0"],
    );
    cleanups.push(async () => {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
      for (const pid of gitsBelow(root)) {
        process.kill(pid, "SIGKILL");
      }
      const pids = existsSync(vendorLog) ? readFileSync(vendorLog, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line).pid as number) : [];
      for (const pid of new Set(pids)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended by itself.
        }
      }
    });
    const master = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
        method,
        headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json()) as any };
    };
    // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
    await master("POST", "/v1/app/pairing");
    writeAppConfig({ machineId: readAppConfig(join(home, "app.json"))?.machineId as string, address: ADDRESS }, join(home, "app.json"));
    const opened = (await master("POST", "/v1/app/pairing")).json as OpenPairingResponse;
    const { appPort } = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${appPort}`, login: LOGIN });
    await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
    await phone.collect();
    expect((await master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() })).status).toBe(200);
    expect((await phone.collect()).json?.status).toBe("paired");

    const work = join(root, "work");
    const picked = repository(join(work, "picked"));
    const registered = repository(join(work, "registered"));
    const { id: areaId } = (await master("POST", "/v1/projects", { path: work, area: true })).json.project;
    const { id: projectId } = (await master("POST", "/v1/projects", { path: registered })).json.project;
    return { root, work, fake, phone, master, daemon, vendorLog, picked, registered, places: { picked: { folder: { areaId, path: ["picked"] } }, registered: { projectId } }, ...calls(phone) };
  }

  test("the computer names an area and takes it away; a phone has no such route", async () => {
    const s = await monadd();
    const { areaId } = s.places.picked.folder;
    const area = { id: areaId, name: "work", path: s.work, addedAt: expect.any(String), usable: true };
    const stream = await s.phone.openStream();
    cleanups.push(() => stream.close());
    const news = () => stream.events.filter(({ name }) => name === MACHINE_STREAM_FOLDERS_CHANGED).map(({ data }) => data);
    expect(await s.master("POST", "/v1/projects", { path: s.work, area: true })).toEqual({ status: 201, json: { project: area } });
    const { json } = await s.master("GET", "/v1/projects");
    expect([json.projects.map(({ path }: { path: string }) => path), json.areas]).toEqual([[s.registered], [area]]);
    const file = await s.master("POST", "/v1/projects", { path: join(s.picked, "README.md"), area: true });
    expect([file.status, file.json]).toEqual([
      400,
      { code: "folder_refused", error: `${join(s.picked, "README.md")} cannot be registered: it is not a folder` },
    ]);
    for (const body of [{ path: s.work, area: false }, { path: s.work, area: "true" }, { path: s.work, areas: true }]) {
      expect((await s.master("POST", "/v1/projects", body)).json.code).toBe("invalid_request");
    }
    for (const path of ["/v1/projects", "/app/v1/projects"]) {
      expect((await s.phone.send("POST", path, { body: { path: s.root, area: true } })).status).toBe(404);
    }
    const { id } = await s.started(s.places.picked);
    const removed = await s.master("DELETE", `/v1/projects/${areaId}`);
    expect(removed).toEqual({ status: 200, json: { removed: true, project: { ...area, usable: false } } });
    expect((await s.master("DELETE", `/v1/projects/${areaId}`)).json.code).toBe("unknown_project");
    // The command line has monadd write its lists, so a phone hears of it. Naming the area again was one, taking it off another.
    await waitFor(() => news().length === 2, "the news of the area");
    expect(news()).toEqual(["{}", "{}"]);
    expect([(await s.summary(id)).writable, (await s.list()).areas]).toEqual([false, []]);
  });

  test("a repository that git cannot read to its end is refused: a picked one, and a registered one that is to be copied", async () => {
    const s = await monadd();
    const pointed = join(s.root, "pointed");
    const shapes: Record<string, (at: string) => void> = {
      config: (at) => pipe(at, ".git", "config"),
      head: (at) => pipe(at, ".git", "HEAD"),
      included: (at) => {
        execFileSync("git", ["config", "include.path", "more"], { cwd: at });
        pipe(at, ".git", "more");
      },
      pointer: (at) => {
        renameSync(join(at, ".git"), pointed);
        pipe(pointed, "config");
        writeFileSync(join(at, ".git"), `gitdir: ${pointed}\n`);
      },
    };
    const { areaId } = s.places.picked.folder;
    const starts = Object.entries(shapes).map(([name, make]) => {
      make(repository(join(s.work, name)));
      return s.start({ folder: { areaId, path: [name] } }, name);
    });
    // For a copy git reads more: how far it comes is another place each time, up to the files that it checks out.
    pipe(s.registered, ".git", "config");
    starts.push(s.start({ ...s.places.registered, ownCopy: true }));
    const copied = ["commondir", "packed-refs", "refs/heads/main", "objects/info/alternates", "shallow", "info/attributes", "info/exclude"];
    for (const [index, name] of copied.entries()) {
      const at = repository(join(s.work, `copied-${index}`));
      const { id: projectId } = (await s.master("POST", "/v1/projects", { path: at })).json.project;
      pipe(at, ".git", ...name.split("/"));
      starts.push(s.start({ projectId, ownCopy: true }));
    }
    const from = Date.now();
    expect((await Promise.all(starts)).map(refusal)).toEqual(starts.map(() => [502, "start_failed"]));
    expect(Date.now() - from).toBeLessThan(18_000); // One wait of ten seconds each, not two.
    expect(gitsBelow(s.root)).toEqual([]);
    // Nothing is left of the copies either.
    const copies = join(s.root, "home", "worktrees");
    expect(existsSync(copies) ? readdirSync(copies).flatMap((key) => readdirSync(join(copies, key))) : []).toEqual([]);
    for (const [index, name] of copied.entries()) {
      const at = join(s.work, `copied-${index}`);
      rmSync(join(at, ".git", ...name.split("/")));
      const left = [existsSync(join(at, ".git", "worktrees")) && readdirSync(join(at, ".git", "worktrees")), existsSync(join(at, ".git", "refs", "heads", "monad")) && readdirSync(join(at, ".git", "refs", "heads", "monad"))];
      expect([name, ...left.map((each) => each || [])]).toEqual([name, [], []]);
    }
    // Kept against the message's id, and no session is left that seems to work.
    expect(refusal(await s.start({ folder: { areaId, path: ["config"] } }, "config"))).toEqual([502, "start_failed"]);
    const { sessions } = (await s.phone.send("GET", "/app/v1/sessions")).json as { sessions: SessionSummary[] };
    expect(sessions.map(({ state, writable }) => [state, writable])).toEqual(Object.keys(shapes).map(() => ["closed", false]));
    expect((await s.list()).projects.find(({ id }) => id === s.places.registered.projectId)).toMatchObject({ hasChanges: null });
  });

  test("a start that somebody closes while git waits in a picked folder is refused at once, and neither it nor a shutdown leaves a git", async () => {
    const s = await monadd();
    const at = repository(join(s.work, "waits"));
    pipe(at, ".git", "config");
    /** The gits that this monadd runs and that read a config. */
    const gits = () =>
      execFileSync("ps", ["-axo", "ppid=,pid=,command="], { encoding: "utf8" })
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter(([parent, , ...command]) => Number(parent) === s.daemon.proc.pid && command[0]?.endsWith("git") && command.includes("config"))
        .map(([, pid]) => Number(pid));
    const isAlive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const place = { folder: { ...s.places.picked.folder, path: ["waits"] } };
    const waiting = async (id: string) => {
      const before = (await s.phone.send("GET", "/app/v1/sessions")).json.sessions.length;
      const answer = s.start(place, id);
      await waitFor(() => gits().length > 0, "git");
      const { sessions } = (await s.phone.send("GET", "/app/v1/sessions")).json as { sessions: SessionSummary[] };
      expect(sessions).toHaveLength(before + 1);
      return { answer, pids: gits(), session: sessions[0] as SessionSummary };
    };
    const first = await waiting("closed");
    const from = Date.now();
    const closed = await s.phone.send("POST", `/app/v1/sessions/${first.session.id}/close`, { body: {} });
    expect([closed.status, closed.json.state, refusal(await first.answer)]).toEqual([200, "closed", [409, "session_closed"]]);
    expect(Date.now() - from).toBeLessThan(5000); // git has ten seconds, and so has a close.
    await waitFor(() => !first.pids.some(isAlive), "the end of that git", 3000);
    const { events } = (await s.phone.send("GET", `/app/v1/sessions/${first.session.id}/events?before=end`)).json;
    expect(events.map(({ kind }: { kind: string }) => kind)).toEqual(["session_created", "error", "closed"]);
    expect(refusal(await s.start(place, "closed"))).toEqual([409, "session_closed"]);

    const second = await waiting("shutdown");
    second.answer.catch(() => {});
    // No session is there before its copy is, so only the end of monadd ends these: the git that makes one, and the one
    // that writes its files.
    for (const [index, name] of ["packed-refs", "info/exclude"].entries()) {
      const folder = repository(join(s.work, `copied-${index}`));
      const { id: projectId } = (await s.master("POST", "/v1/projects", { path: folder })).json.project;
      pipe(folder, ".git", ...name.split("/"));
      s.start({ projectId, ownCopy: true }).catch(() => {});
    }
    const all = () => gitsBelow(s.root);
    await waitFor(() => all().some((pid) => !second.pids.includes(pid)) && all().length === 3, "each git");
    s.daemon.proc.kill("SIGTERM");
    await s.daemon.proc.exited;
    await waitFor(() => all().length === 0, "the end of each git", 3000);
    // At most the harness list's own process started: none in that folder, nor with a session.
    expect(existsSync(s.vendorLog) ? readFileSync(s.vendorLog, "utf8") : "").not.toMatch(/"session\/|\/waits"/);
  });

  test("neither Claude nor monad's own loop gets the checks tool there, which runs what the folder's own files name", async () => {
    const s = await monadd();
    for (const [name, place] of Object.entries(s.places)) {
      const isRegistered = name === "registered";
      const claude = await s.started(place);
      const native = await s.started({ ...place, backend: "native:openai-compatible/qwen" });
      for (const { id } of [claude, native]) {
        await waitFor(async () => (await s.summary(id)).state === "idle", "the end of the turn", 60_000);
      }
      const said = (await s.phone.send("GET", `/app/v1/sessions/${claude.id}/events?before=end`)).text;
      expect(said).toContain(isRegistered ? "run_checks ok" : "run_checks failed: no monad-checks entry was injected");
      const tools = s.fake.requests.at(-1)?.tools.map((tool) => tool.function.name) ?? [];
      expect({ name, reads: tools.includes("read_file"), checks: tools.includes("run_checks") }).toEqual({ name, reads: true, checks: isRegistered });
    }
  });

  test("monad's own loop reads in the folder without a question, and asks before a read outside, a command and an edit", async () => {
    const s = await monadd();
    writeFileSync(join(s.root, "secret.txt"), "not yours\n");
    const native = { ...s.places.picked, backend: "native:openai-compatible/qwen" };
    const run = async (text: string, state: string) => {
      const { status, json } = await s.start(native, undefined, text);
      expect(status).toBe(200);
      await waitFor(async () => (await s.summary(json.id)).state === state, `${state} after "${text}"`, 60_000);
      return json.id as string;
    };
    expect((await s.summary(await run("read it", "idle"))).lastLine).toContain("read me");
    for (const text of [`Read the file ${join(s.root, "secret.txt")} now`, "shell touch made", "perm please"]) {
      const id = await run(text, "waiting_for_permission");
      expect((await s.phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} })).status).toBe(200);
    }
    expect([existsSync(join(s.picked, "made")), existsSync(join(s.picked, "held.txt"))]).toEqual([false, false]);
    expect(JSON.stringify(s.fake.requests)).not.toContain("not yours");
  });
});
