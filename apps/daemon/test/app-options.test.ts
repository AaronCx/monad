import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { type RunOptions, SessionManager, SessionOptionError, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  OPTION_CHANGES_PER_MINUTE,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  SessionOptionsSchema,
  type SessionSummary,
  ULTRACODE,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList } from "../src/harnesses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * GET and PUT /app/v1/sessions/:id/options (decision record 0014, "Model and effort"), through the app listener in
 * this process on a real socket, with a real SessionManager over backends that say what each turn ran on: what may be
 * chosen, when it holds, who hears of it, and what no request can change.
 */

setDefaultTimeout(60_000);

const LOGIN = "phone-owner@example.com";
const LOCAL = "native:openai-compatible";
const CLAUDE = [
  { id: "default", name: "Default" },
  { id: "opus", name: "Opus", description: "For hard work", efforts: ["default", "low", "high"] },
  { id: "sonnet", name: "Sonnet", efforts: ["default", "low"] },
  { id: "haiku", name: "Haiku" },
];

type OriginKind = NonNullable<ReturnType<SessionStore["writing"]["origin"]>>["kind"];
const NO_ULTRACODE = "Ultracode is not there in fix mode, in a picked folder, or where Claude decides by itself.";

interface Turn {
  text: string | undefined;
  on: RunOptions | undefined;
  end: (stopReason?: PromptResponse["stopReason"]) => void;
}

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** Only the top of a git repository can be registered. */
function repo(at: string): string {
  execFileSync("git", ["init", "-q", at]);
  return at;
}

async function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-options-")));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  repo(folder);
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" }, join(home, "app.json"));
  const env = { ...process.env, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  store.writing.setCatalog("claude-acp", { models: CLAUDE });
  const turns: Turn[] = [];
  const vendor = { refuses: undefined as string | undefined };
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: () => {
      let on: RunOptions | undefined;
      return {
        useOptions: (next) => {
          on = next;
        },
        prompt: async (params: PromptRequest, beforeSend) => {
          if (on?.model !== undefined && on.model === vendor.refuses) {
            throw new SessionOptionError("model", `the vendor does not offer model "${on.model}"`);
          }
          beforeSend();
          const { promise, resolve } = Promise.withResolvers<PromptResponse>();
          const [block] = params.prompt;
          const text = block?.type === "text" ? block.text : undefined;
          turns.push({ text, on, end: (stopReason = "end_turn") => resolve({ stopReason }) });
          return await promise;
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  });
  const native = ["openai-compatible/qwen", "openai-compatible/llama", "openai/gpt"].map((name) => ({
    id: `native:${name}`,
    model: name.slice(name.indexOf("/") + 1),
  }));
  const door = new AppDoor({
    manager,
    store,
    env,
    // Models that cannot run are offered to no session, nor is the provider that stands for them.
    harnesses: () => harnessList({ state: "ready" }, { models: native, unready: [{ provider: "openai-compatible", wrong: { hint: "", detail: "" } }] }, { machine: "Mac mini", secret: "" }),
    dbPath: join(home, "monad.db"),
    configPath: join(home, "app.json"),
    port: 0,
    testMode: false,
    version: "0.0.0-test",
    keepaliveMs: 60_000,
    machineFeedIntervalMs: 20,
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown().catch(() => {});
    store.close();
    await removeDir(root);
  });
  const project = door.projects.add(folder);
  const session = async (options: { backend?: string; model?: string; effort?: string; cwd?: string; mode?: "review" | "fix" } = {}) =>
    (await manager.create({ cwd: folder, ...options })).id;
  const audited = () => door.devices.auditLog().filter(({ kind }) => kind === "options_changed");
  const logged = (id: string) => store.replay(id).filter(({ kind }) => kind === "options_changed").map(({ payload }) => payload);
  return { root, folder, store, manager, door, project, turns, vendor, session, audited, logged };
}

async function pair(door: AppDoor, name = "Phone"): Promise<TestPhone> {
  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const baseUrl = `http://127.0.0.1:${opened.appPort}`;
  const phone = new TestPhone({ baseUrl, name, keyKind: "secure-enclave", login: LOGIN, host: "machine.example.ts.net:7443" });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  await phone.collect();
  expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

const target = (id: string) => `/app/v1/sessions/${id}/options`;
/**
 * What can be run, without who can say yes in the session: that is app-permissions.test.ts's. The backend that every answer
 * names is the one of the summary, and Claude Code alone sees pictures here.
 */
const runs = async (phone: TestPhone, id: string, json: unknown) => {
  const { permissions: _permissions, backend, seesPictures, ...rest } = SessionOptionsSchema.parse(json);
  expect(seesPictures).toBe(backend === "claude-acp" ? true : undefined);
  expect(backend).toBe((await phone.send("GET", `/app/v1/sessions/${id}`)).json.backend);
  return rest;
};
const read = async (phone: TestPhone, id: string) => {
  const { status, json } = await phone.send("GET", target(id));
  expect(status).toBe(200);
  return await runs(phone, id, json);
};
const put = async (phone: TestPhone, id: string, body: unknown) => {
  const answer = await phone.send("PUT", target(id), { body });
  return answer.status === 200 ? { ...answer, json: await runs(phone, id, answer.json) } : answer;
};
const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code];
const say = (phone: TestPhone, id: string, promptId: string) =>
  phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: promptId, text: `say ${promptId}` } });

describe("what a session can run on", () => {
  test("is the vendor's list for Claude, and the models of the same provider for monad's own loop", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    expect((await phone.machine()).json.capabilities).toContain("options-v1");

    expect(await read(phone, await s.session())).toEqual({ models: CLAUDE });
    expect(await read(phone, await s.session({ model: "opus", effort: "low" }))).toEqual({ models: CLAUDE, model: "opus", effort: "low" });
    const own = (id: string) => ({ id, name: id });
    expect(await read(phone, await s.session({ backend: `${LOCAL}/qwen` }))).toEqual({ models: [own("qwen"), own("llama")], model: "qwen" });
    expect(await read(phone, await s.session({ backend: "native:openai/gpt" }))).toEqual({ models: [own("gpt")], model: "gpt" });
    // One that a client at the computer started, whose model or address providers.json does not name.
    expect(await read(phone, await s.session({ backend: `${LOCAL}/other` }))).toEqual({
      models: [own("other"), own("qwen"), own("llama")],
      model: "other",
    });
    const elsewhere = await s.session({ backend: `${LOCAL}/qwen@http://127.0.0.1:9/v1` });
    expect(await read(phone, elsewhere)).toEqual({ models: [own("qwen")], model: "qwen" });
    expect(refusal(await put(phone, elsewhere, { model: "llama" }))).toEqual([400, "model_unavailable"]);

    expect(refusal(await phone.send("GET", target(crypto.randomUUID())))).toEqual([404, "not_found"]);
  });

  test("has ultracode only where the session has workflows, and another session says why not", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const efforts = ["low", "xhigh", ULTRACODE];
    s.store.writing.setCatalog("claude-acp", { models: [{ id: "opus", name: "Opus", efforts }] });
    const other = (origin?: OriginKind, mode: "interactive" | "fix" = "interactive") => {
      const { id } = s.manager.createRecord({ cwd: s.folder, mode, trust: "untrusted" });
      if (origin) {
        s.store.writing.setOrigin({ sessionId: id, kind: origin, path: s.folder, ...(origin === "copy" ? { projectId: s.project.id } : {}) });
      }
      return id;
    };
    const deciding = await s.session();
    s.manager.judgePermissions(() => ({ registered: true, allowed: true, canDecide: true }));
    s.manager.setPermissions(deciding, "auto", { deviceId: phone.deviceId as string, name: "Phone" });
    // What the vendor itself says in a session counts as little: it offers the option everywhere.
    s.store.writing.setCatalog(deciding, { models: [{ id: "opus", name: "Opus", efforts }] });
    const [folder, fix] = [await s.session(), await s.session({ mode: "fix" })];
    const has: Array<[what: string, id: string, has: boolean]> = [
      ["a session in the folder", folder, true],
      ["a chat", other("chat"), true],
      ["a copy", other("copy"), true],
      ["fix mode", fix, false],
      ["a copy in fix mode", other("copy", "fix"), false],
      ["a review", await s.session({ mode: "review" }), false],
      ["a picked folder", other("folder"), false],
      ["a picked repository", other("repository"), false],
      ["one that nobody knows", other(), false],
      ["one where Claude decides", deciding, false],
    ];
    for (const [what, id, may] of has) {
      const offered = may ? efforts : ["low", "xhigh"];
      expect({ what, ...(await read(phone, id)) }).toEqual({ what, models: [{ id: "opus", name: "Opus", efforts: offered }] });
    }
    expect((await put(phone, folder, { model: "opus", effort: ULTRACODE })).json).toMatchObject({ model: "opus", effort: ULTRACODE });
    expect((await phone.send("GET", `/app/v1/sessions/${folder}`)).json.effort).toBe(ULTRACODE);
    const refused = await put(phone, fix, { model: "opus", effort: ULTRACODE });
    expect([refused.status, refused.json]).toEqual([400, { error: { code: "effort_unavailable", message: NO_ULTRACODE } }]);
  });

  test("shows a model that the vendor offers no more, and takes only one that it offers now", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session({ model: "opus", effort: "high" });
    const models = CLAUDE.filter((model) => model.id !== "opus");
    s.store.writing.setCatalog("claude-acp", { models });
    expect(await read(phone, id)).toEqual({ models, model: "opus", effort: "high" });
    expect(refusal(await put(phone, id, { effort: "low" }))).toEqual([400, "model_unavailable"]);
    expect(refusal(await put(phone, id, { model: "opus" }))).toEqual([400, "model_unavailable"]);
    expect((await put(phone, id, { model: "sonnet" })).json).toEqual({ models, model: "sonnet" });
  });
});

describe("a change", () => {
  test("holds from the next message, and is in the log, the audit, the summary and every device's news", async () => {
    const s = await setup();
    const [phone, tablet] = [await pair(s.door), await pair(s.door, "Tablet")];
    const id = await s.session({ model: "opus", effort: "high" });
    const stream = await tablet.openStream();
    const news = () => stream.events.filter(({ name }) => name === "session").map(({ data }) => JSON.parse(data) as SessionSummary);
    await say(phone, id, "one");
    await say(phone, id, "two");
    await waitFor(() => s.turns.length === 1, "the turn");

    const changed = await put(phone, id, { model: "sonnet", effort: "low" });
    expect([changed.status, SessionOptionsSchema.parse(changed.json)]).toEqual([200, { models: CLAUDE, model: "sonnet", effort: "low" }]);
    expect(await read(tablet, id)).toEqual(changed.json);
    await waitFor(() => news().some(({ model, effort }) => model === "sonnet" && effort === "low"), "the news");
    expect(s.logged(id)).toEqual([{ backend: "claude-acp", model: "sonnet", effort: "low", by: "Phone", deviceId: phone.deviceId }]);
    expect(s.audited()).toMatchObject([{ deviceId: phone.deviceId, detail: { sessionId: id, model: "sonnet", effort: "low" } }]);

    // The turn that runs has what it began with; the message that waits gets the new one.
    expect(s.turns[0]?.on).toMatchObject({ model: "opus", effort: "high" });
    s.turns[0]?.end();
    await waitFor(() => s.turns.length === 2, "the message that waited");
    expect(s.turns[1]).toMatchObject({ text: "say two", on: { model: "sonnet", effort: "low" } });
    s.turns[1]?.end();
    await waitFor(() => s.store.get(id)?.status === "idle", "the end");
    stream.close();
  });

  test("of the model keeps an effort that the new one has; any other goes back to the vendor's own", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session({ model: "opus", effort: "low" });
    const options = async (body: unknown) => {
      const { models: _models, ...rest } = (await put(phone, id, body)).json;
      return rest;
    };
    expect(await options({ model: "sonnet" })).toEqual({ model: "sonnet", effort: "low" });
    expect(await options({ model: "opus" })).toEqual({ model: "opus", effort: "low" });
    expect(await options({ effort: "high" })).toEqual({ model: "opus", effort: "high" });
    // Sonnet has no "high", and what Haiku has is not known.
    expect(await options({ model: "sonnet" })).toEqual({ model: "sonnet" });
    expect(await options({ model: "sonnet", effort: "low" })).toEqual({ model: "sonnet", effort: "low" });
    expect(await options({ model: "haiku" })).toEqual({ model: "haiku" });
    const summary = (await phone.send("GET", `/app/v1/sessions/${id}`)).json;
    expect(summary).toMatchObject({ model: "haiku", effort: null });
    // The session's own model, named again, loses an effort that it is known not to have, and only then.
    const lost = await s.session({ model: "sonnet", effort: "high" });
    expect((await put(phone, lost, { model: "sonnet" })).json).toEqual({ models: CLAUDE, model: "sonnet" });
    const unknown = await s.session({ model: "haiku", effort: "high" });
    expect((await put(phone, unknown, { model: "haiku" })).json).toEqual({ models: CLAUDE, model: "haiku", effort: "high" });
    // Where no model was chosen, the vendor runs its own, so any effort it named may do.
    const plain = await s.session();
    expect((await put(phone, plain, { effort: "high" })).json).toEqual({ models: CLAUDE, effort: "high" });
  });

  test("of a native session moves its id to the other model of the same provider", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    // As a phone starts one: with the model that the id names.
    const id = await s.session({ backend: `${LOCAL}/qwen`, model: "qwen" });
    expect((await put(phone, id, { model: "llama" })).json).toMatchObject({ model: "llama" });
    expect(s.store.get(id)).toMatchObject({ backend: `${LOCAL}/llama`, model: undefined });
    expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ backend: `${LOCAL}/llama`, model: "llama", effort: null });
    expect(s.logged(id)).toEqual([{ backend: `${LOCAL}/llama`, model: "llama", by: "Phone", deviceId: phone.deviceId }]);
    await say(phone, id, "one");
    await waitFor(() => s.turns.length === 1, "the turn");
    expect(s.turns[0]?.on?.backend).toBe(`${LOCAL}/llama`);
    s.turns[0]?.end();
  });

  test("by two devices at once: the last one wins, and both see it", async () => {
    const s = await setup();
    const [phone, tablet] = [await pair(s.door), await pair(s.door, "Tablet")];
    const id = await s.session();
    const answers = await Promise.all([put(phone, id, { model: "opus" }), put(tablet, id, { model: "sonnet" })]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    const events = s.logged(id) as Array<{ model: string }>;
    expect(events).toHaveLength(2);
    const { model } = await read(phone, id);
    expect([model, (await read(tablet, id)).model]).toEqual([events[1]?.model, events[1]?.model]);
  });

  test("that the vendor refuses keeps the message, says so, and lets it go on once another is chosen", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session();
    await put(phone, id, { model: "opus" });
    s.vendor.refuses = "opus";
    expect((await say(phone, id, "one")).json).toEqual({ id: "one", state: "started" });
    const queue = async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
    await waitFor(() => s.manager.queue(id).held, "the refusal");
    expect(await queue()).toMatchObject({ held: true, prompts: [{ id: "one", text: "say one", deviceId: phone.deviceId }] });
    const { events } = (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json;
    expect(events.at(-1)).toMatchObject({
      kind: "error",
      payload: {
        message: 'the vendor does not offer model "opus". The message waits: choose another model, and it is sent.',
        refused: "model",
        promptId: "one",
        waits: "choice",
      },
    });
    await put(phone, id, { model: "sonnet" });
    await waitFor(() => s.turns.length === 1, "the message");
    expect(s.turns[0]).toMatchObject({ text: "say one", on: { model: "sonnet" } });
    expect(await queue()).toMatchObject({ held: false, prompts: [] });
    s.turns[0]?.end();
  });

  test("needs no signature in fix mode, and does not let a held queue go on there", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session({ mode: "fix", model: "opus" });
    s.vendor.refuses = "opus";
    const sign = async (promptId: string) =>
      await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: promptId, text: `say ${promptId}` }, nonce: await phone.challenge() });
    expect((await sign("one")).status).toBe(200);
    await waitFor(() => s.manager.queue(id).held, "the refusal");
    expect((await put(phone, id, { model: "sonnet" })).json).toMatchObject({ model: "sonnet" });
    expect(s.manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "one", signed: true }] });
    expect(s.store.get(id)).toMatchObject({ mode: "fix", status: "idle" });
    expect((await sign("two")).json).toEqual({ id: "two", state: "queued" });
    for (const [index, text] of ["say one", "say two"].entries()) {
      await waitFor(() => s.turns.length === index + 1, text);
      expect(s.turns[index]).toMatchObject({ text, on: { model: "sonnet" } });
      s.turns[index]?.end();
    }
  });
});

describe("no change", () => {
  test("where the body is not a model, an effort or both, or names what is not offered", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const claude = await s.session({ model: "opus", effort: "low" });
    const native = await s.session({ backend: `${LOCAL}/qwen` });
    const cases: Array<[id: string, body: unknown, code: string]> = [
      ...[
        {},
        [],
        null,
        "opus",
        { model: null },
        { effort: null },
        { model: "sonnet", effort: null },
        { model: "" },
        { model: ["sonnet"] },
        { model: "x".repeat(201) },
        // The harness, the provider, the mode and the folder are nobody's to change here.
        { model: "sonnet", backend: `${LOCAL}/qwen` },
        { model: "sonnet", harness: "monad" },
        { model: "sonnet", provider: "openai" },
        { model: "sonnet", mode: "fix" },
        { model: "sonnet", cwd: "/etc" },
        { model: "sonnet", baseURL: "http://127.0.0.1:9/v1" },
      ].map((body): [string, unknown, string] => [claude, body, "invalid_request"]),
      [claude, { model: "gpt" }, "model_unavailable"],
      [claude, { model: "qwen" }, "model_unavailable"],
      [claude, { model: `${LOCAL}/qwen` }, "model_unavailable"],
      [claude, { effort: "max" }, "effort_unavailable"],
      [claude, { model: "sonnet", effort: "high" }, "effort_unavailable"],
      [claude, { model: "haiku", effort: "low" }, "effort_unavailable"],
      // Of another provider, whose server would get the conversation.
      [native, { model: "gpt" }, "model_unavailable"],
      [native, { model: "openai-compatible" }, "model_unavailable"],
      [native, { model: "openai/gpt" }, "model_unavailable"],
      [native, { model: "qwen@http://127.0.0.1:9/v1" }, "model_unavailable"],
      [native, { model: "opus" }, "model_unavailable"],
      [native, { effort: "low" }, "effort_unavailable"],
      [native, { model: "llama", effort: "low" }, "effort_unavailable"],
    ];
    for (const [id, body, code] of cases) {
      expect({ body, refused: refusal(await put(phone, id, body)) }).toEqual({ body, refused: [400, code] });
    }
    expect(refusal(await put(phone, crypto.randomUUID(), { model: "sonnet" }))).toEqual([404, "not_found"]);
    expect(s.store.get(claude)).toMatchObject({ backend: "claude-acp", model: "opus", effort: "low", mode: "interactive" });
    expect(s.store.get(native)).toMatchObject({ backend: `${LOCAL}/qwen`, model: undefined });
    expect([s.logged(claude), s.logged(native), s.audited()]).toEqual([[], [], []]);
  });

  test("where the phone may not write: a folder that is not registered, a review, a closed session", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const outside = repo(join(s.root, "outside"));
    const [foreign, review, closed] = [await s.session({ cwd: outside }), await s.session({ mode: "review" }), await s.session()];
    await s.manager.close(closed);
    expect(refusal(await put(phone, foreign, { model: "opus" }))).toEqual([403, "not_writable"]);
    expect(refusal(await put(phone, review, { model: "opus" }))).toEqual([403, "not_writable"]);
    expect(refusal(await put(phone, closed, { model: "opus" }))).toEqual([409, "session_closed"]);
    expect([foreign, review, closed].map((id) => s.store.get(id)?.model)).toEqual([undefined, undefined, undefined]);
    // Reading is what a paired phone may do everywhere.
    expect(await read(phone, foreign)).toEqual({ models: CLAUDE });
    expect(await read(phone, closed)).toEqual({ models: CLAUDE });
    // The same folder, once the computer registers it.
    s.door.projects.add(outside);
    expect((await put(phone, foreign, { model: "opus" })).status).toBe(200);
  });

  test("where it is what the session has already, and that counts for nothing", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session({ model: "opus", effort: "low" });
    for (let index = 0; index <= OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect((await put(phone, id, { model: "opus" })).json).toMatchObject({ model: "opus", effort: "low" });
    }
    expect([s.logged(id), s.audited()]).toEqual([[], []]);
  });

  test("past so many a minute by one device, while another one still can", async () => {
    const s = await setup();
    const [phone, tablet] = [await pair(s.door), await pair(s.door, "Tablet")];
    const id = await s.session({ model: "opus" });
    for (let index = 0; index < OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect((await put(phone, id, { model: index % 2 === 0 ? "sonnet" : "opus" })).status).toBe(200);
    }
    const refused = await put(phone, id, { model: "haiku" });
    expect(refusal(refused)).toEqual([429, "too_many_changes"]);
    expect(s.audited()).toHaveLength(OPTION_CHANGES_PER_MINUTE);
    expect((await put(tablet, id, { model: "haiku" })).json).toMatchObject({ model: "haiku" });
  });
});
