import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { nativeSetup } from "@aaroncx/backends/native";
import { type Receiver, type RunOptions, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  type MachineBackend,
  MachineResponseSchema,
  type ModelProvider,
  OPTION_CHANGES_PER_MINUTE,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  SessionOptionsSchema,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList, receiverOf, unlisted } from "../src/harnesses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * Another provider for a chat (decision record 0017), through the app listener in this process on a real socket: PUT
 * /app/v1/sessions/:id/options with a backend, and the signed POST /app/v1/sessions/:id/provider. The settings are a real
 * providers.json, read as monadd reads it, and the backend only says what each turn ran on. What a real monadd sends to
 * which server is in app-providers-monadd.test.ts.
 */

setDefaultTimeout(60_000);

const KEYS = { anthropic: "sk-ant-test-0123456789-one", openrouter: "sk-or-test-0123456789-two" };
const [PC, PC2, PAID, GATEWAY] = ["pc/qwen", "pc/llama", "anthropic/claude-x", "openrouter/z-ai/glm"].map((name) => `native:${name}`) as [string, string, string, string];
/** What stands for the daemon's token here. */
const SECRET = "the token of this monadd";
const REFUSED = "Nobody has agreed yet that this provider gets this chat as it is set up now.";

let cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function repo(at: string): string {
  execFileSync("git", ["init", "-q", at]);
  return at;
}

interface Turn {
  text: string | undefined;
  on: RunOptions | undefined;
  end: () => void;
}

/** `lookFor` and `catchUp` are the waits for the servers. `switching` is what the vendor does as its mode is switched. */
async function setup({ lookFor, catchUp }: { lookFor?: (backend: string) => Promise<void>; catchUp?: () => Promise<void> } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-providers-")));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  repo(folder);
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443", name: "Mac mini" }, join(home, "app.json"));
  /**
   * providers.json: a server "pc" at this address, two companies, and a third without a key. It names these models. The
   * first company's name can lead to a server of the owner's (`gateway`).
   */
  const configure = (pc: string | undefined, named = [PC, PC2, PAID, GATEWAY, "native:openai/gpt"], gateway?: string) => {
    const providers = {
      ...(pc === undefined ? {} : { pc: { baseURL: pc } }),
      anthropic: { apiKey: KEYS.anthropic, baseURL: gateway },
      openrouter: { apiKey: KEYS.openrouter },
    };
    const models = Object.fromEntries(named.map((id) => [id.slice("native:".length), {}]));
    writeFileSync(join(home, "providers.json"), JSON.stringify({ providers, models }), { mode: 0o600 });
  };
  configure("http://192.0.2.7:11434/v1");
  const env = { PATH: process.env.PATH, HOME: home, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const turns: Turn[] = [];
  const vendor = { switching: async (): Promise<undefined> => undefined };
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    receiverOf: (backend) => receiverOf(backend, env, { machine: "Mac mini", secret: SECRET }),
    createBackend: () => {
      let on: RunOptions | undefined;
      return {
        useOptions: (next) => {
          on = next;
        },
        setSessionMode: () => vendor.switching(),
        prompt: async (params, beforeSend) => {
          beforeSend();
          const { promise, resolve } = Promise.withResolvers<PromptResponse>();
          const [block] = params.prompt;
          turns.push({ text: block?.type === "text" ? block.text : undefined, on, end: () => resolve({ stopReason: "end_turn" }) });
          return await promise;
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  });
  const door = new AppDoor({
    manager,
    store,
    env,
    harnesses: (machine) => harnessList({ state: "ready" }, nativeSetup(env), { machine, secret: SECRET }),
    unlisted: (ids, machine) => unlisted(ids, env, { machine, secret: SECRET }),
    lookFor,
    catchUp,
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
  door.projects.add(folder);
  const session = async (options: { backend?: string; cwd?: string; mode?: "review" | "fix" } = {}) =>
    (await manager.create({ cwd: folder, backend: PC, ...options })).id;
  /** All that a refusal may not touch. */
  const state = (id: string) => ({
    record: store.get(id),
    events: store.replay(id).length,
    agreed: [...store.agreed(id)],
    audited: door.devices.auditLog().filter(({ kind }) => kind === "options_changed").length,
  });
  const audited = () => door.devices.auditLog().filter(({ kind }) => kind === "options_changed").map(({ detail }) => detail);
  const changes = (id: string) => store.replay(id).filter(({ kind }) => kind === "options_changed").map(({ payload }) => payload);
  return { root, configure, vendor, store, manager, door, turns, session, state, audited, changes };
}

async function pair(door: AppDoor, name = "Phone"): Promise<TestPhone> {
  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const baseUrl = `http://127.0.0.1:${opened.appPort}`;
  const phone = new TestPhone({ baseUrl, name, keyKind: "secure-enclave", login: "phone-owner@example.com", host: "machine.example.ts.net:7443" });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  await phone.collect();
  expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

type Answer = Awaited<ReturnType<TestPhone["send"]>>;
const refusal = ({ status, json }: Answer) => [status, json?.error?.code];
const options = (id: string) => `/app/v1/sessions/${id}/options`;
const provider = (id: string) => `/app/v1/sessions/${id}/provider`;
/** What can be run, without the backend itself, and without who can say yes in the session: that is app-permissions.test.ts's. */
const runs = (json: unknown) => {
  const { permissions: _permissions, backend: _backend, ...rest } = SessionOptionsSchema.parse(json);
  return rest;
};
const put = async (phone: TestPhone, id: string, body: unknown) => {
  const answer = await phone.send("PUT", options(id), { body });
  return answer.status === 200 ? { ...answer, json: runs(answer.json) } : answer;
};
/** The signed request of the sheet that asks. */
const agree = async (phone: TestPhone, id: string, backend: unknown, agreement: { ask: unknown; mark: unknown }) =>
  await phone.send("POST", provider(id), { body: { backend, ...agreement }, nonce: await phone.challenge() });
/** What the machine's list says of who gets a chat there: what a person reads, and what goes back with it. */
async function whoGets(phone: TestPhone, backend: string): Promise<Receiver> {
  const { backends } = MachineResponseSchema.parse((await phone.machine()).json);
  const { ask, mark } = backends?.find(({ id }) => id === backend)?.provider as ModelProvider;
  return { ask, mark };
}
const models = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

test("the first time a chat goes to a provider it takes a person's signature, and from then on none", async () => {
  const s = await setup();
  const [phone, tablet] = [await pair(s.door), await pair(s.door, "Tablet")];
  expect((await phone.machine()).json.capabilities).toContain("providers-v1");
  const id = await s.session();
  // Within the provider that it is on the new body does what the old one does.
  expect((await put(phone, id, { backend: PC2 })).json).toEqual({ models: models("qwen", "llama"), model: "llama" });
  const before = s.state(id);
  // Which backend it is by now is in the answer itself: the model's name alone does not say whose it is.
  expect((await phone.send("PUT", options(id), { body: { backend: PC2 } })).json.backend).toBe(PC2);
  const refused = await put(phone, id, { backend: PAID });
  expect([refused.status, refused.json]).toEqual([409, { error: { code: "agreement_needed", message: REFUSED } }]);
  expect(s.state(id)).toEqual(before);

  const anthropic = await whoGets(phone, PAID);
  expect(anthropic.ask).toStartWith("Anthropic gets this whole chat: ");
  const agreed = await agree(phone, id, PAID, anthropic);
  // The answer is the one of GET options, and that has the models of the new provider alone.
  expect([agreed.status, runs(agreed.json), agreed.json.backend]).toEqual([200, { models: models("claude-x"), model: "claude-x" }, PAID]);
  expect((await tablet.send("GET", options(id))).json).toEqual(agreed.json);
  expect((await tablet.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ backend: PAID, model: "claude-x", effort: null });
  const by = { by: "Phone", deviceId: phone.deviceId };
  expect(s.changes(id).slice(1)).toEqual([{ backend: PAID, model: "claude-x", agreed: anthropic.ask, ...by }]);
  expect(s.audited().slice(1)).toEqual([{ sessionId: id, model: "claude-x", provider: "anthropic", agreed: true }]);

  // The same request again, as after an answer that got lost: signed anew, and nothing happens.
  const now = s.state(id);
  expect([(await agree(phone, id, PAID, anthropic)).json, s.state(id)]).toEqual([agreed.json, now]);

  // Both ways without a question, from any device.
  expect((await put(tablet, id, { backend: PC })).json).toMatchObject({ model: "qwen" });
  expect((await put(phone, id, { backend: PAID })).json).toMatchObject({ model: "claude-x" });
  expect(s.changes(id).slice(2)).toEqual([
    { backend: PC, model: "qwen", by: "Tablet", deviceId: tablet.deviceId },
    { backend: PAID, model: "claude-x", ...by },
  ]);
  expect(s.audited().slice(2)).toEqual([
    { sessionId: id, model: "qwen", provider: "pc", agreed: false },
    { sessionId: id, model: "claude-x", provider: "anthropic", agreed: false },
  ]);
  // Neither the next provider nor another chat is agreed to by that.
  expect(refusal(await put(phone, id, { backend: GATEWAY }))).toEqual([409, "agreement_needed"]);
  expect(refusal(await put(phone, await s.session(), { backend: PAID }))).toEqual([409, "agreement_needed"]);
});

describe("nothing changes", () => {
  test("without a signature that holds over the sentence of this moment", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    // Of a server and not of another company: the mark of every company is the same word, and `ask` says which one it is.
    const [anthropic, other] = [await whoGets(phone, PAID), await whoGets(phone, PC)];
    const { ask, mark } = anthropic;
    for (const mode of [undefined, "fix"] as const) {
      const id = await s.session(mode && { mode });
      const before = s.state(id);
      const body = { backend: PAID, ask, mark };
      const used = await phone.challenge();
      expect(refusal(await phone.send("POST", provider(id), { body: { ...body, ask: "no" }, nonce: used }))).toEqual([409, "agreement_needed"]);
      const answers = [
        await phone.send("POST", provider(id), { body }),
        await phone.send("POST", provider(id), { body, nonce: used }),
        // A signature over another sentence, and one for another chat.
        await phone.send("POST", provider(id), { body, nonce: await phone.challenge(), signOverrides: { body: JSON.stringify({ backend: PAID, ...other }) } }),
        await phone.send("POST", provider(id), { body, nonce: await phone.challenge(), signOverrides: { target: provider(crypto.randomUUID()) } }),
      ];
      expect(answers.map(refusal)).toEqual([[401, "signature_invalid"], [401, "nonce_refused"], [401, "signature_invalid"], [401, "signature_invalid"]]);
      for (const sentence of [ask.replace("Anthropic", "anthropic"), `${ask} `, ask.slice(0, -1), other.ask, "yes"]) {
        expect(refusal(await agree(phone, id, PAID, { ask: sentence, mark }))).toEqual([409, "agreement_needed"]);
      }
      expect(refusal(await agree(phone, id, PAID, { ask, mark: other.mark }))).toEqual([409, "agreement_needed"]);
      expect(s.state(id)).toEqual(before);
    }
  });

  test("where the body is neither of the two, or has more in it", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session();
    const { ask, mark } = await whoGets(phone, PAID);
    const before = s.state(id);
    const bodies = [
      { backend: null },
      { backend: "" },
      { backend: [PAID] },
      { backend: PAID, model: "claude-x" },
      { backend: PAID, effort: "low" },
      { backend: PAID, ask },
      { backend: PAID, baseURL: "http://127.0.0.1:9/v1" },
      { provider: "anthropic" },
    ];
    for (const body of bodies) {
      expect({ body, refused: refusal(await put(phone, id, body)) }).toEqual({ body, refused: [400, "invalid_request"] });
    }
    const whole = { backend: PAID, ask, mark };
    for (const body of [{}, { backend: PAID }, { ask, mark }, { backend: PAID, ask }, { backend: PAID, mark }, { ...whole, ask: "" }, { ...whole, ask: true }, { ...whole, mark: 1 }, { ...whole, agreed: true }, { ...whole, ask: "x".repeat(4000) }]) {
      const nonce = await phone.challenge();
      expect({ body, refused: refusal(await phone.send("POST", provider(id), { body, nonce })) }).toEqual({ body, refused: [400, "invalid_request"] });
    }
    // All that an app that knows only options-v1 can name.
    for (const model of ["claude-x", "anthropic/claude-x", PAID, "anthropic"]) {
      expect(refusal(await put(phone, id, { model }))).toEqual([400, "model_unavailable"]);
    }
    expect(s.state(id)).toEqual(before);
  });

  test("where the list has no such model, or the chat cannot go anywhere", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const anthropic = await whoGets(phone, PAID);
    const [chat, vendor, own] = [await s.session(), await s.session({ backend: "claude-acp" }), await s.session({ backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1" })];
    const cases: Array<[id: string, backend: string]> = [
      // Not in the settings, in them without a key, what stands for that, and what is no model of monad's own loop.
      [chat, "native:anthropic/other"],
      [chat, "native:openai/gpt"],
      [chat, "native:openai"],
      [chat, "native"],
      [chat, "claude-acp"],
      [chat, `${PC}@http://127.0.0.1:9/v1`],
      [chat, "native:openai-compatible/qwen@http://127.0.0.1:9/v1"],
      [chat, "native:constructor/x"],
      [vendor, PAID],
      [vendor, PC],
      [own, PAID],
      [own, PC],
    ];
    for (const [id, backend] of cases) {
      const before = s.state(id);
      const answers = [await put(phone, id, { backend }), await agree(phone, id, backend, anthropic)];
      expect({ backend, answers: answers.map(refusal) }).toEqual({ backend, answers: [[400, "model_unavailable"], [400, "model_unavailable"]] });
      expect(s.state(id)).toEqual(before);
    }
    // A file that cannot be read has no models.
    writeFileSync(join(s.root, "home", "providers.json"), "{");
    expect(refusal(await put(phone, chat, { backend: PC2 }))).toEqual([400, "model_unavailable"]);
  });

  test("where the phone may not write: no such chat, a closed one, a folder that is not registered, a review", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const anthropic = await whoGets(phone, PAID);
    const [closed, foreign, review] = [await s.session(), await s.session({ cwd: repo(join(s.root, "outside")) }), await s.session({ mode: "review" })];
    await s.manager.close(closed);
    for (const [id, expected] of [
      [crypto.randomUUID(), [404, "not_found"]],
      [closed, [409, "session_closed"]],
      [foreign, [403, "not_writable"]],
      [review, [403, "not_writable"]],
    ] as const) {
      expect([refusal(await put(phone, id, { backend: PAID })), refusal(await agree(phone, id, PAID, anthropic))]).toEqual([[...expected], [...expected]]);
    }
    expect(s.audited()).toEqual([]);
    // Nor by a phone that was removed. Without another one the door would not even listen.
    await pair(s.door, "Tablet");
    const id = await s.session();
    const before = s.state(id);
    const nonce = await phone.challenge();
    s.door.revoke(phone.deviceId as string, "computer");
    const late = await phone.send("POST", provider(id), { body: { backend: PAID, ...anthropic }, nonce });
    expect([refusal(late), s.state(id)]).toEqual([[401, "device_revoked"], before]);
  });

  test("past so many a minute, and no refusal counts for that", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session();
    const anthropic = await whoGets(phone, PAID);
    for (let index = 0; index <= OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect(refusal(await put(phone, id, { backend: PAID }))).toEqual([409, "agreement_needed"]);
    }
    for (let index = 0; index < OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect((await put(phone, id, { backend: index % 2 === 0 ? PC2 : PC })).status).toBe(200);
    }
    const before = s.state(id);
    expect(refusal(await put(phone, id, { backend: PC2 }))).toEqual([429, "too_many_changes"]);
    expect(refusal(await agree(phone, id, PAID, anthropic))).toEqual([429, "too_many_changes"]);
    expect(s.state(id)).toEqual(before);
    expect((await put(await pair(s.door, "Tablet"), id, { backend: PC2 })).status).toBe(200);
  });
});

test("a name with another address asks again, and the same address does not", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const id = await s.session();
  expect((await agree(phone, id, PAID, await whoGets(phone, PAID))).status).toBe(200);
  const old = await whoGets(phone, PC);
  expect(old.ask).toStartWith("The server pc, on another computer, gets this whole chat: ");
  const back = async () => refusal(await put(phone, id, { backend: PC }));
  const away = async () => expect((await put(phone, id, { backend: PAID })).status).toBe(200);
  // Taken out and put back, with a slash at its end this time.
  s.configure(undefined);
  expect(await back()).toEqual([400, "model_unavailable"]);
  s.configure("http://192.0.2.7:11434/v1/");
  expect(await back()).toEqual([200, undefined]);
  await away();
  // Another port, another protocol, another path and another computer are each another server.
  for (const moved of ["http://192.0.2.7:11435/v1", "https://192.0.2.7:11434/v1", "http://192.0.2.7:11434/v2", "http://192.0.2.8:11434/v1"]) {
    s.configure(moved);
    expect(await back()).toEqual([409, "agreement_needed"]);
    // The sentence is the same as before. A person who read it before the address changed agreed to the other server.
    const now = await whoGets(phone, PC);
    expect([now.ask, now.mark === old.mark]).toEqual([old.ask, false]);
    expect(refusal(await agree(phone, id, PC, old))).toEqual([409, "agreement_needed"]);
  }
  // On this computer it is another sentence too, and the one from before is not enough.
  s.configure("http://127.0.0.1:11434/v1");
  expect(refusal(await agree(phone, id, PC, old))).toEqual([409, "agreement_needed"]);
  const here = await whoGets(phone, PC);
  expect(here.ask).toStartWith("The server pc, on Mac mini, gets this whole chat: ");
  expect((await agree(phone, id, PC, here)).status).toBe(200);
  await away();
  expect(await back()).toEqual([200, undefined]);
});

test("a company in the place of the server that its name led to is agreed to like another provider, also by an older app", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const [url, OTHER] = ["http://192.0.2.7:11434/v1", "native:anthropic/claude-y"];
  s.configure(url, [PC, PAID, OTHER], "https://gateway.example/v1");
  const id = await s.session({ backend: PAID });
  const old = await whoGets(phone, PAID);
  expect(old.ask).toStartWith("The server that is set up on Mac mini under the name anthropic gets this whole chat: ");
  s.configure(url, [PC, PAID, OTHER]);
  const before = s.state(id);
  const refused = [
    await put(phone, id, { backend: PAID }),
    await put(phone, id, { backend: OTHER }),
    await put(phone, id, { model: "claude-y" }), // All that an app with options-v1 alone can say.
    await agree(phone, id, PAID, old),
  ];
  expect(refused.map(({ status, json }) => [status, json.error])).toEqual(refused.map(() => [409, { code: "agreement_needed", message: REFUSED }]));
  expect(s.state(id)).toEqual(before);

  const now = await whoGets(phone, PAID);
  expect([now.ask.split(" gets")[0], now.mark]).toEqual(["Anthropic", "company"]);
  const agreed = await agree(phone, id, PAID, now);
  expect([agreed.status, runs(agreed.json)]).toEqual([200, { models: models("claude-x", "claude-y"), model: "claude-x" }]);
  const by = { by: "Phone", deviceId: phone.deviceId };
  expect(s.changes(id)).toEqual([{ backend: PAID, model: "claude-x", agreed: now.ask, ...by }]);
  expect(s.audited()).toEqual([{ sessionId: id, model: "claude-x", provider: "anthropic", agreed: true }]);
  expect((await put(phone, id, { model: "claude-y" })).json).toMatchObject({ model: "claude-y" });
  expect(s.changes(id)).toHaveLength(2);
});

test("a chat can go back to a model that it ran on, also where the settings never named that", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  // Begun at the computer, where any model of a server can be named.
  const UNNAMED = "native:pc/unnamed";
  const id = await s.session({ backend: UNNAMED });
  const seen = async () => runs((await phone.send("GET", options(id))).json);
  const pc = await whoGets(phone, PC);
  const own: MachineBackend = {
    id: UNNAMED,
    name: "unnamed",
    state: "ready",
    harness: { id: "monad", name: "monad" },
    provider: { id: "pc", name: "pc", here: false, paid: false, ...pc },
    models: models("unnamed"),
    modes: ["interactive", "fix"],
    readsUnasked: true,
  };
  expect(await seen()).toEqual({ models: models("unnamed", "qwen", "llama"), model: "unnamed", own: [own] });
  expect((await phone.machine()).json.backends.map(({ id }: { id: string }) => id)).not.toContain(UNNAMED);

  expect((await agree(phone, id, PAID, await whoGets(phone, PAID))).status).toBe(200);
  expect(await seen()).toEqual({ models: models("claude-x"), model: "claude-x", own: [own] });
  const back = await put(phone, id, { backend: UNNAMED });
  expect([back.status, back.json]).toEqual([200, { models: models("unnamed", "qwen", "llama"), model: "unnamed", own: [own] }]);
  // On the same provider in the older form as well.
  expect((await put(phone, id, { model: "qwen" })).json.own).toEqual([own]);
  expect((await put(phone, id, { model: "unnamed" })).json).toMatchObject({ model: "unnamed" });

  // It is agreed to like any other, at another address too, and there is none without one.
  await put(phone, id, { backend: PAID });
  s.configure("http://192.0.2.8:11434/v1");
  expect(refusal(await put(phone, id, { backend: UNNAMED }))).toEqual([409, "agreement_needed"]);
  const { ask, mark } = (await seen()).own?.[0]?.provider as ModelProvider;
  expect((await agree(phone, id, UNNAMED, { ask, mark })).status).toBe(200);
  await put(phone, id, { backend: PAID });
  s.configure(undefined);
  expect(await seen()).toEqual({ models: models("claude-x"), model: "claude-x" });
  expect(refusal(await put(phone, id, { backend: UNNAMED }))).toEqual([400, "model_unavailable"]);
  // Another chat has not run on it, and one that never did has none.
  s.configure("http://192.0.2.7:11434/v1");
  const other = await s.session();
  expect(refusal(await put(phone, other, { backend: UNNAMED }))).toEqual([400, "model_unavailable"]);
  expect((await phone.send("GET", options(other))).json).not.toHaveProperty("own");

  // One that the settings do not name any more is there for the chats that ran on it.
  await put(phone, other, { backend: PC2 });
  s.configure("http://192.0.2.7:11434/v1", [PC, PAID]);
  const { models: offered, own: gone } = SessionOptionsSchema.parse((await phone.send("GET", options(other))).json);
  expect([offered, gone?.map(({ id }) => id)]).toEqual([models("llama", "qwen"), [PC2]]);
});

test("where the loop goes on for another AI its model is one to go back to as well, and none is once that AI has the chat again", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const UNNAMED = "native:pc/unnamed";
  const [claude, loop] = [{ backend: "claude-acp" }, { backend: UNNAMED }];
  const id = await s.session(claude);
  const own = async () => SessionOptionsSchema.parse((await phone.send("GET", options(id))).json).own?.map(({ id }) => id);
  expect(await own()).toBeUndefined();
  const { mark } = await whoGets(phone, PC);
  const handover = { why: "limit", from: { ...claude, name: "Claude" }, to: { ...loop, name: "unnamed" } };
  s.store.append(id, "error", { message: "unnamed goes on here.", notice: true, handover }, () => s.store.next.passOn(id, { was: claude, to: loop, agreed: [["pc", mark]] }));
  expect(await own()).toEqual([UNNAMED]);
  expect((await put(phone, id, { backend: PC })).json).toMatchObject({ model: "qwen" });
  expect(await own()).toEqual([UNNAMED]);
  await s.manager.goBack(id);
  expect(await own()).toBeUndefined();
});

test("another agent cannot be chosen where one stands in for the first, and the answer says how that one comes back", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const { mark } = await whoGets(phone, PC);
  const LOCAL = "claude-local:ollama/qwen3:8b";
  for (const [to, name, others] of [
    ["codex-acp", "Codex", ["claude-acp", "opencode-acp", PC]],
    [LOCAL, "qwen3:8b", ["claude-acp", "codex-acp", PC]],
    [PC, "qwen", ["claude-acp", "codex-acp"]],
  ] as const) {
    const id = await s.session({ backend: "claude-acp" });
    s.store.append(id, "error", { message: "It goes on here." }, () => s.store.next.passOn(id, { was: { backend: "claude-acp" }, to: { backend: to }, agreed: [["pc", mark]] }));
    const before = s.state(id);
    for (const backend of others) {
      const answer = await phone.send("PUT", options(id), { body: { backend } });
      const message = `${name} stands in for Claude in this chat, and no other agent can be chosen for it. To go back to Claude, on the computer: monad back ${id}`;
      expect([to, backend, answer.status, answer.json]).toEqual([to, backend, 400, { error: { code: "model_unavailable", message } }]);
    }
    expect(s.state(id)).toEqual(before);
    await s.manager.goBack(id);
    const stays = await phone.send("PUT", options(id), { body: { backend: "codex-acp" } });
    expect(stays.json.error.message).toBe("A chat stays with the agent that it began with. For another agent start a new chat.");
  }
});

/** What the server pc has only since a moment ago. */
const NEW = "native:pc/new";
/** A door where each look takes until the test ends it with `then`, which says what is so by then. The list waits where `gate` says so. */
async function slow() {
  const asked: string[] = [];
  let end = Promise.withResolvers<void>();
  const gate = { list: false };
  const look = async (what: string) => {
    asked.push(what);
    await end.promise;
  };
  const s = await setup({ lookFor: look, catchUp: async () => await (gate.list ? look("the list") : undefined) });
  const phone = await pair(s.door);
  const tablet = await pair(s.door, "Tablet"); // Without a device the door would not even listen.
  const during = async (request: Promise<Answer>, then: () => unknown) => {
    const before = asked.length;
    await waitFor(() => asked.length === before + 1, "the look");
    await then();
    end.resolve();
    end = Promise.withResolvers();
    return await request;
  };
  const has = (...more: string[]) => s.configure("http://192.0.2.7:11434/v1", [PC, PC2, PAID, ...more]);
  return { ...s, phone, tablet, asked, gate, during, has, appears: () => s.configure("http://192.0.2.7:11434/v1", [PC, PAID, NEW]), goes: () => s.configure("http://192.0.2.7:11434/v1", [PC, PAID]) };
}

describe("a request that names a model which the list does not have waits for a look at its server, and is judged after that", () => {
  test("a change, in either form, an agreement and a start go on with what is there then", async () => {
    const s = await slow();
    const { phone } = s;
    const id = await s.session();
    expect((await s.during(put(phone, id, { backend: NEW }), s.appears)).json).toMatchObject({ model: "new" });
    s.goes();
    expect((await s.during(put(phone, await s.session(), { model: "new" }), s.appears)).json).toMatchObject({ model: "new" });
    const other = await s.session({ backend: PAID });
    const pc = await whoGets(phone, PC);
    s.goes();
    expect((await s.during(agree(phone, other, NEW, pc), s.appears)).json).toMatchObject({ model: "new" });
    s.goes();
    const body = { backend: NEW, mode: "interactive", ownCopy: false, prompt: { id: "p1", text: "hi" } };
    const start = phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
    expect((await s.during(start, s.appears)).json).toMatchObject({ backend: NEW });
    expect(s.asked).toEqual([NEW, NEW, NEW, NEW]);
    // Nobody waits for one that is in the list or that the chat ran on.
    s.goes();
    expect([(await put(phone, id, { backend: PC })).status, (await put(phone, id, { backend: NEW })).status, (await put(phone, id, { model: "qwen" })).status]).toEqual([200, 200, 200]);
    expect(s.asked).toHaveLength(4);
  });

  test("one that is not there then is refused, and nothing is changed", async () => {
    const s = await slow();
    const id = await s.session();
    const before = s.state(id);
    expect(refusal(await s.during(put(s.phone, id, { backend: NEW }), () => {}))).toEqual([400, "model_unavailable"]);
    expect(refusal(await s.during(put(s.phone, id, { model: "new" }), () => {}))).toEqual([400, "model_unavailable"]);
    const body = { backend: NEW, mode: "interactive", ownCopy: false, prompt: { id: "p1", text: "hi" } };
    const start = s.phone.send("POST", "/app/v1/sessions", { body, nonce: await s.phone.challenge() });
    expect(refusal(await s.during(start, () => {}))).toEqual([400, "backend_unavailable"]);
    expect([s.state(id), s.manager.list()]).toEqual([before, [expect.objectContaining({ id })]]);
  });

  test("of two choices the later one holds, also when the first one waits longer, and an agreement that came too late is none", async () => {
    const s = await slow();
    const { phone } = s;
    const [goes, appears] = [[], [NEW]].map((more) => () => s.configure("http://192.0.2.7:11434/v1", [PC, PC2, PAID, ...more])) as [() => void, () => void];
    const first: [string, (id: string) => Promise<Answer>][] = [
      [PC, (id) => put(phone, id, { backend: NEW })],
      [PC, (id) => put(phone, id, { model: "new" })],
      [PAID, async (id) => await agree(phone, id, NEW, await whoGets(phone, PC))],
    ];
    for (const [backend, choose] of first) {
      // Another model in either form, and the one that it has: whoever goes back to that wants no other one.
      const later = backend === PC ? [{ backend: PC2 }, { model: "llama" }, { backend: PC }, { model: "qwen" }] : [{ backend: PAID }];
      for (const change of later) {
        goes();
        const id = await s.session({ backend });
        let answered: Answer | undefined;
        const waited = await s.during(choose(id), async () => {
          answered = await put(phone, id, change);
          appears();
        });
        expect([answered?.status, waited.status, waited.json.model]).toEqual([200, 200, answered?.json.model]);
        expect(s.store.get(id)?.backend).toBe(backend === PAID ? PAID : answered?.json.model === "llama" ? PC2 : PC);
        expect([...s.store.agreed(id).keys()]).toEqual(backend === PAID ? ["anthropic"] : ["pc"]);
      }
    }
    // The answer says what holds, also where the first model never came.
    for (const change of [{ backend: NEW }, { model: "new" }]) {
      goes();
      const id = await s.session();
      const waited = await s.during(put(phone, id, change), async () => await put(phone, id, { backend: PC2 }));
      expect([waited.status, waited.json.model]).toEqual([200, "llama"]);
    }
    // Both wait for the same look.
    goes();
    const both = await s.session();
    let later: Promise<Answer> | undefined;
    const waits = s.asked.length;
    await s.during(put(phone, both, { model: "new" }), async () => {
      later = put(phone, both, { backend: "native:pc/newer" });
      await waitFor(() => s.asked.length === waits + 2, "the second look");
      s.configure("http://192.0.2.7:11434/v1", [PC, PAID, NEW, "native:pc/newer"]);
    });
    expect([(await later)?.json.model, s.store.get(both)?.backend]).toEqual(["newer", "native:pc/newer"]);
    // One that was refused is no choice.
    goes();
    const id = await s.session();
    const waited = await s.during(put(phone, id, { backend: NEW }), async () => {
      expect(refusal(await put(phone, id, { backend: PAID }))).toEqual([409, "agreement_needed"]);
      appears();
    });
    expect(waited.json.model).toBe("new");
  });

  test("a chat that was closed, a server that moved, a folder that was taken off the list and a phone that was removed meanwhile get what they would get now", async () => {
    const s = await slow();
    const { phone } = s;
    const [closed, moved, removed] = [await s.session(), await s.session({ backend: PAID }), await s.session()];
    expect(refusal(await s.during(put(phone, closed, { backend: NEW }), async () => {
      s.appears();
      await s.manager.close(closed);
    }))).toEqual([409, "session_closed"]);
    s.goes();
    const pc = await whoGets(phone, PC);
    expect(refusal(await s.during(agree(phone, moved, NEW, pc), () => s.configure("http://192.0.2.8:11434/v1", [PC, PAID, NEW])))).toEqual([409, "agreement_needed"]);
    s.goes();
    const [project] = s.door.projects.all();
    expect(refusal(await s.during(put(phone, removed, { backend: NEW }), () => {
      s.appears();
      s.door.projects.remove(project?.id as string);
    }))).toEqual([403, "not_writable"]);
    s.door.projects.add(project?.path as string);
    s.goes();
    const before = s.state(removed);
    expect(refusal(await s.during(put(phone, removed, { backend: NEW }), () => {
      s.appears();
      s.door.revoke(phone.deviceId as string, "computer");
    }))).toEqual([401, "device_revoked"]);
    await Bun.sleep(20);
    expect(s.state(removed)).toEqual(before);
  });

  test("a phone that is removed while its start waits starts nothing", async () => {
    const s = await slow();
    const body = { backend: NEW, mode: "interactive", ownCopy: false, prompt: { id: "p1", text: "hi" } };
    const start = s.phone.send("POST", "/app/v1/sessions", { body, nonce: await s.phone.challenge() });
    expect(refusal(await s.during(start, () => {
      s.appears();
      s.door.revoke(s.phone.deviceId as string, "computer");
    }))).toEqual([401, "device_revoked"]);
    await Bun.sleep(20);
    expect(s.manager.list()).toEqual([]);
  });
});

describe("who may do what in a session is judged after that wait too", () => {
  type Slow = Awaited<ReturnType<typeof slow>>;
  const SKIP = "?permissions=skip";
  const allow = ({ door }: Slow, phone: TestPhone) => door.devices.allow("skip", [phone.deviceId as string]);
  const signed = async (phone: TestPhone, target: string, body: unknown) => await phone.send("POST", target, { body, nonce: await phone.challenge() });

  test("the machine's answer says what this phone may choose by then, and there is none for a phone that was removed", async () => {
    const s = await slow();
    const { phone } = s;
    s.gate.list = true;
    const skip = ({ json }: Answer) =>
      MachineResponseSchema.parse(json).backends?.map(({ id, permissions }) => [id, permissions?.find((each) => each.id === "skip")?.reason ?? "offered"]);
    allow(s, phone);
    const taken = await s.during(phone.machine(), () => {
      s.has(NEW);
      s.door.forbid("skip");
    });
    const every = (is: string) => ["claude-acp", PC, PC2, PAID, NEW].map((id) => [id, is]);
    expect(skip(taken)).toEqual(every("allow_on_computer"));
    expect(skip(await s.during(phone.machine(), () => allow(s, phone)))).toEqual(every("offered"));
    expect(refusal(await s.during(s.tablet.machine(), () => s.door.revoke(s.tablet.deviceId as string, "computer")))).toEqual([401, "device_revoked"]);
    // By another monadd on the same database, of which nobody hears here.
    expect(refusal(await s.during(phone.machine(), () => s.door.devices.revoke(phone.deviceId as string, "computer")))).toEqual([401, "device_revoked"]);
  });

  test("a start that is refused then, whatever for, leaves nothing behind", async () => {
    const s = await slow();
    const { phone, door } = s;
    const chats = join(s.root, "home", "worktrees");
    const made = () => ({
      sessions: s.manager.list().length,
      folders: existsSync(chats) ? readdirSync(chats) : [],
      audited: door.devices.auditLog().filter(({ kind }) => kind === "session_started").length,
      row: s.store.writing.start(phone.deviceId as string, "p1"),
    });
    const [nothing, pc] = [made(), await whoGets(phone, PC)];
    const refusals = () => door.devices.auditLog().filter(({ kind }) => kind === "permissions_refused").map(({ detail }) => detail);
    const start = async (more: object, word = SKIP) =>
      await signed(phone, `/app/v1/sessions${word}`, { backend: NEW, mode: "interactive", prompt: { id: "p1", text: "hi" }, ...more });
    const work = join(s.root, "work");
    mkdirSync(work);
    const folder = repo(join(work, "app"));
    const project = () => door.projects.all().find(({ path }) => path === folder) ?? door.projects.add(folder);
    const area = process.platform === "win32" ? undefined : await door.projects.addArea(work, "Developer"); // monad has none on Windows yet.
    const registered = { registered: true, repository: true };
    type Case = [what: string, more: object, then: () => unknown, refused: unknown[]];
    const inThe = ({ id }: { id: string }): Case[] => {
      const folder = { projectId: undefined, folder: { areaId: id, path: ["app"] } };
      return [
        ["the folder is not registered any more", { ...folder, shown: { folder: registered } }, () => door.projects.remove(project().id), [409, "folder_changed"]],
        ["the same, and the app says nothing of it", folder, () => door.projects.remove(project().id), [403, "permissions_refused", "picked_folder"]],
        ["the area left the list", { ...folder, shown: { folder: registered } }, () => door.projects.remove(id), [404, "project_unavailable"]],
      ];
    };
    const cases: Case[] = [
      ["the phone may not any more", {}, () => door.forbid("skip"), [403, "permissions_refused", "allow_on_computer"]],
      ["the folder left the list", {}, () => door.projects.remove(project().id), [404, "project_unavailable"]],
      ["the server is another one", { shown: { provider: pc } }, () => s.configure("http://192.0.2.8:11434/v1", [PC, NEW]), [409, "agreement_needed"]],
      ...(area ? inThe(area) : []),
    ];
    for (const [what, more, then, refused] of cases) {
      s.goes();
      allow(s, phone);
      const answer = await s.during(start({ projectId: project().id, ...more }), async () => {
        s.appears();
        await then();
      });
      expect([what, ...refusal(answer), ...(answer.json.error.reason ? [answer.json.error.reason] : []), made()]).toEqual([what, ...refused, nothing]);
    }
    const why = (reason: string) => ({ permissions: "skip", why: reason });
    expect(refusals()).toEqual([why("allow_on_computer"), ...(area ? [why("picked_folder")] : [])]);

    // What was not so before and is then, counts as well.
    s.goes();
    door.forbid("skip");
    let where: object = { projectId: project().id };
    if (area) {
      door.projects.remove(project().id);
      where = { folder: { areaId: (await door.projects.addArea(work, "Developer")).id, path: ["app"] } };
    }
    const begun = await s.during(start({ ...where, shown: { provider: pc, folder: registered } }), () => {
      s.appears();
      allow(s, phone);
      project();
    });
    expect([begun.status, begun.json]).toEqual([200, expect.objectContaining({ backend: NEW, permissions: "skip", project: { id: project().id, name: "app" } })]);
    await waitFor(() => s.turns.length === 1, "the first message");
  });

  test("a phone that is removed while its start waits is told so and makes nothing, and that is no refusal of what it chose", async () => {
    // By this monadd, and by another one on the same database.
    for (const [remove, refused] of [
      [(s: Slow) => s.door.revoke(s.phone.deviceId as string, "computer"), [401, "device_revoked"]],
      [(s: Slow) => s.door.devices.revoke(s.phone.deviceId as string, "computer"), [401, "device_revoked"]],
    ] as const) {
      for (const [word, ownCopy] of [[SKIP, false], ["", true]] as const) {
        const s = await slow();
        const { phone, door } = s;
        allow(s, phone);
        const body = { projectId: door.projects.all()[0]?.id, backend: NEW, mode: "interactive", ownCopy, prompt: { id: "p1", text: "hi" } };
        const answer = await s.during(signed(phone, `/app/v1/sessions${word}`, body), () => {
          s.appears();
          remove(s);
        });
        expect(refusal(answer)).toEqual([...refused]);
        await Bun.sleep(20);
        expect([s.manager.list(), existsSync(join(s.root, "home", "worktrees"))]).toEqual([[], false]);
        expect(door.devices.auditLog().filter(({ kind }) => ["permissions_refused", "session_started"].includes(kind))).toEqual([]);
      }
    }
  });
});

describe("a choice that waits for a server, and the messages that wait for a choice", () => {
  const AGAIN = "Nobody has agreed yet that anthropic gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model";
  const NEWER = "native:pc/newer";

  /**
   * A chat that is on anthropic, which led to a server of the owner's and leads to the company itself now. So the next message
   * waits for another choice. It may go back to the server pc, where it began.
   */
  async function setupChat(permissions: "ask" | "skip") {
    const s = await slow();
    const { phone, manager, store } = s;
    const word = permissions === "skip" ? "?permissions=skip" : "";
    const id = await s.session();
    s.configure("http://192.0.2.7:11434/v1", [PC, PAID], "https://gateway.example/v1");
    expect((await agree(phone, id, PAID, await whoGets(phone, PAID))).status).toBe(200);
    if (permissions === "skip") {
      s.door.devices.allow("skip", [phone.deviceId as string]);
      expect((await phone.send("POST", `/app/v1/sessions/${id}/asking${word}`, { body: {}, nonce: await phone.challenge() })).json.permissions).toBe("skip");
    }
    /** What the news of the queue say that it waits for, one after the other, or that it goes on. */
    const news: string[] = [];
    manager.observe(({ kind, sessionId }) => {
      const { held, heldFor = "" } = kind === "queue" && sessionId === id ? manager.queue(id) : {};
      if (held !== undefined && (held ? heldFor : "goes on") !== news.at(-1)) {
        news.push(held ? heldFor : "goes on");
      }
    });
    const say = async (promptId: string) =>
      (await phone.send("POST", `/app/v1/sessions/${id}/prompt${word}`, { body: { id: promptId, text: promptId }, nonce: await phone.challenge() })).json.state;
    /** Every message that went out, and to whom. The running one ends with that, as often as the queue goes on. */
    const sent = async () => {
      for (let at = 0; at < s.turns.length || manager.inTurn(id); at += 1) {
        await waitFor(() => s.turns.length > at || !manager.inTurn(id), "the turn");
        s.turns[at]?.end();
        await Bun.sleep(5);
      }
      return s.turns.map(({ text, on }) => [text, on?.backend]);
    };
    const queue = () => {
      const { held, heldFor, prompts } = manager.queue(id);
      return { held, ...(heldFor && { heldFor }), prompts: prompts.map(({ promptId }) => promptId) };
    };
    const errors = () => store.replayKinds(id, ["error"]).map(({ payload }) => payload);
    const refusedNow = async (promptId: string) => {
      const before = errors().length;
      expect(await say(promptId)).toBe("started");
      await waitFor(() => errors().length === before + 1 && !manager.inTurn(id), "the message that waits");
    };
    expect(await say("one")).toBe("started");
    expect(await sent()).toEqual([["one", PAID]]);
    s.has();
    /** All of an answer, which has who can say yes in the session as well: what GET options says at that moment. */
    const now = async () => (await phone.send("GET", options(id))).json;
    const choose = (body: object) => phone.send("PUT", options(id), { body });
    return { ...s, id, news, say, sent, queue, errors, refusedNow, now, choose, runsOn: () => store.get(id)?.backend };
  }

  test("where a person is asked: the later choice sends the message, once and nowhere else, and the earlier one changes nothing", async () => {
    // In either form, and as an agreement; the later one another model, or the company that the message waits for.
    const s = await setupChat("ask");
    const pc = await whoGets(s.phone, PC);
    const company = await whoGets(s.phone, PAID);
    await s.refusedNow("two");
    expect(s.errors()).toEqual([{ message: `${AGAIN}, and it is sent.`, notSent: expect.any(Number), becomes: "waits", refused: "model", promptId: "two", waits: "choice" }]);
    expect(s.queue()).toEqual({ held: true, heldFor: "choice", prompts: ["two"] });

    let later: Answer | undefined;
    const first = await s.during(s.choose({ backend: NEW }), async () => {
      expect(s.queue()).toEqual({ held: true, heldFor: "choice", prompts: ["two"] });
      later = await s.choose({ backend: PC2 });
      await waitFor(() => s.turns.length === 2, "the message that waited");
      s.has(NEW);
    });
    expect([later?.status, first.status, s.runsOn(), later?.json.backend]).toEqual([200, 200, PC2, PC2]);
    expect(first.json).toEqual(await s.now());
    expect(first.json.permissions).toHaveLength(3);
    expect([await s.sent(), s.queue()]).toEqual([[["one", PAID], ["two", PC2]], { held: false, prompts: [] }]);
    expect(s.news).toEqual(["choice", "goes on"]);

    // Within the provider that it is on, in the older form, which is answered in the same way.
    s.has();
    const older = await s.during(s.choose({ model: "new" }), async () => {
      await s.choose({ model: "qwen" });
      s.has(NEW);
    });
    expect([older.status, older.json, s.runsOn()]).toEqual([200, await s.now(), PC]);
    expect(older.json.permissions).toHaveLength(3);

    // The later one is the person's yes to the company, and the earlier one an agreement to the server.
    s.has();
    expect(refusal(await s.choose({ backend: PAID }))).toEqual([409, "agreement_needed"]);
    const agreed = await s.during(agree(s.phone, s.id, NEW, pc), async () => {
      expect((await agree(s.phone, s.id, PAID, company)).status).toBe(200);
      s.has(NEW);
    });
    expect([agreed.status, agreed.json, s.runsOn()]).toEqual([200, await s.now(), PAID]);
    expect(await s.say("three")).toBe("started");
    expect((await s.sent()).slice(2)).toEqual([["three", PAID]]);
  });

  test("where a person is asked: a choice alone sends what waits as its model comes, and a model that never comes sends nothing", async () => {
    const s = await setupChat("ask");
    // The message is refused while the choice already waits.
    const chosen = await s.during(s.choose({ backend: NEW }), async () => {
      await s.refusedNow("two");
      expect(s.queue()).toEqual({ held: true, heldFor: "choice", prompts: ["two"] });
    });
    expect([refusal(chosen), s.queue(), s.runsOn()]).toEqual([[400, "model_unavailable"], { held: true, heldFor: "choice", prompts: ["two"] }, PAID]);
    expect([s.news, s.turns.length]).toEqual([["choice"], 1]);
    // Two of them, of which the later one never comes: that is none, and so the first one holds.
    let never: Promise<Answer> | undefined;
    const waits = s.asked.length;
    const first = await s.during(s.choose({ backend: NEW }), async () => {
      never = s.choose({ backend: NEWER });
      await waitFor(() => s.asked.length === waits + 2, "the second look");
      s.has(NEW);
    });
    expect([first.json.backend, refusal((await never) as Answer), s.runsOn()]).toEqual([NEW, [400, "model_unavailable"], NEW]);
    expect([await s.sent(), s.queue()]).toEqual([[["one", PAID], ["two", NEW]], { held: false, prompts: [] }]);
    expect(s.news).toEqual(["choice", "goes on"]);
  });

  test("where nothing asks: the later choice holds as well, and sends nothing before the next signed message", async () => {
    const s = await setupChat("skip");
    await s.refusedNow("two");
    expect(s.errors()).toEqual([{ message: `${AGAIN} and send a message, and both are sent.`, notSent: expect.any(Number), becomes: "waits", refused: "model", promptId: "two", waits: "message" }]);
    const waiting = { held: true, heldFor: "message" as const, prompts: ["two"] };
    expect(s.queue()).toEqual(waiting);
    expect(refusal(await s.during(s.choose({ backend: NEW }), () => {}))).toEqual([400, "model_unavailable"]);
    const first = await s.during(s.choose({ backend: NEW }), async () => {
      expect((await s.choose({ backend: PC2 })).json.backend).toBe(PC2);
      s.has(NEW);
    });
    expect([first.status, first.json, s.runsOn(), s.queue(), s.turns.length]).toEqual([200, await s.now(), PC2, waiting, 1]);
    expect(await s.say("three")).toBe("queued");
    expect([await s.sent(), s.queue()]).toEqual([[["one", PAID], ["two", PC2], ["three", PC2]], { held: false, prompts: [] }]);
    expect((await s.phone.send("GET", `/app/v1/sessions/${s.id}`)).json.permissions).toBe("skip");
  });

  test("where nothing asks: what waits for the session to ask again goes to the model that holds as it does", async () => {
    const s = await setupChat("skip");
    s.has();
    expect((await s.choose({ backend: PC })).status).toBe(200);
    // The words of a denial, whose signature says nothing of who says yes.
    const note = (promptId: string) => s.manager.submit(s.id, { promptId, text: promptId, deviceId: s.phone.deviceId, signed: true, withDenial: true });
    const askAgain = async () => expect((await s.phone.send("POST", `/app/v1/sessions/${s.id}/ask-again`, { body: {} })).json.permissions).toBe("ask");
    note("note");
    const waiting = { held: true, heldFor: "asking" as const, prompts: ["note"] };
    expect(s.queue()).toEqual(waiting);
    // A choice sends it neither before nor after its model has come.
    s.asked.length = 0;
    expect((await s.during(s.choose({ backend: NEW }), () => s.has(NEW))).json.backend).toBe(NEW);
    expect([s.queue(), s.turns.length]).toEqual([waiting, 1]);
    // The session asks again while the next one waits: the message goes where the chat is at that moment.
    const next = await s.during(s.choose({ backend: NEWER }), async () => {
      await askAgain();
      await waitFor(() => s.turns.length === 2, "the note");
      s.has(NEW, NEWER);
    });
    expect([next.status, next.json, next.json.backend]).toEqual([200, await s.now(), NEWER]);
    expect(await s.say("after")).toBe("queued");
    expect([await s.sent(), s.queue()]).toEqual([[["one", PAID], ["note", NEW], ["after", NEWER]], { held: false, prompts: [] }]);
  });

  test("while the computer switches the mode to a review: the choice is refused, and as that fails the message goes where the chat is", async () => {
    const s = await setupChat("skip");
    s.has();
    expect((await s.choose({ backend: PC })).status).toBe(200);
    s.manager.submit(s.id, { promptId: "note", text: "note", deviceId: s.phone.deviceId, signed: true, withDenial: true });
    const vendor = Promise.withResolvers<undefined>();
    s.vendor.switching = () => vendor.promise;
    let ended: Promise<string> | undefined;
    const choice = await s.during(s.choose({ backend: NEW }), async () => {
      ended = s.manager.setMode(s.id, "review").then(() => "switched", () => "failed");
      await waitFor(() => s.store.get(s.id)?.mode === "review", "the new mode");
      s.has(NEW);
    });
    expect([refusal(choice), s.runsOn(), s.queue()]).toEqual([[403, "not_writable"], PC, { held: true, heldFor: "switch", prompts: ["note"] }]);
    vendor.reject(new Error("no such mode"));
    expect([await ended, await s.sent(), s.queue()]).toEqual(["failed", [["one", PAID], ["note", PC]], { held: false, prompts: [] }]);
    expect(s.news.at(-1)).toBe("goes on");
  });

  test("while the computer switches the mode to fix mode: the later choice holds, and sends what waits if that fails", async () => {
    for (const fails of [true, false]) {
      const s = await setupChat("ask");
      await s.refusedNow("two");
      const vendor = Promise.withResolvers<undefined>();
      s.vendor.switching = () => vendor.promise;
      let ended: Promise<string> | undefined;
      const choice = await s.during(s.choose({ backend: NEW }), async () => {
        ended = s.manager.setMode(s.id, "fix").then(() => "switched", () => "failed");
        await waitFor(() => s.store.get(s.id)?.mode === "fix", "the new mode");
        expect(s.queue()).toEqual({ held: true, heldFor: "message", prompts: ["two"] }); // In fix mode messages are signed.
        expect((await s.choose({ backend: PC2 })).json.backend).toBe(PC2);
        s.has(NEW);
      });
      expect([choice.status, choice.json, s.runsOn()]).toEqual([200, await s.now(), PC2]);
      expect([s.queue(), s.turns.length]).toEqual([{ held: true, heldFor: "message", prompts: ["two"] }, 1]);
      fails ? vendor.reject(new Error("no such mode")) : vendor.resolve(undefined);
      expect(await ended).toBe(fails ? "failed" : "switched");
      if (fails) {
        expect([await s.sent(), s.queue()]).toEqual([[["one", PAID], ["two", PC2]], { held: false, prompts: [] }]);
      } else {
        // It has no signature, which fix mode asks for: so it goes nowhere until a person takes it back, whatever is chosen or sent.
        expect(await s.say("three")).toBe("queued");
        expect([await s.sent(), s.queue()]).toEqual([[["one", PAID]], { held: true, heldFor: "message", prompts: ["two", "three"] }]);
      }
    }
  });

  test("a phone that another monadd removed meanwhile changes nothing, in either form", async () => {
    const s = await slow();
    const pc = await whoGets(s.phone, PC);
    const [own, paid] = [await s.session(), await s.session({ backend: PAID })];
    for (const [id, choose] of [
      [own, (phone: TestPhone) => put(phone, own, { model: "new" })],
      [own, (phone: TestPhone) => put(phone, own, { backend: NEW })],
      [paid, (phone: TestPhone) => agree(phone, paid, NEW, pc)],
    ] as const) {
      const phone = await pair(s.door, "Later");
      const before = s.state(id);
      s.goes();
      const answer = await s.during(choose(phone), () => {
        s.appears();
        s.door.devices.revoke(phone.deviceId as string, "computer");
      });
      expect([refusal(answer), s.state(id)]).toEqual([[401, "device_revoked"], before]);
    }
  });
});

test("a start that carries who gets the chat begins only while that is so, and without it as ever", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  expect((await phone.machine()).json.capabilities).toContain("details-v1");
  const begin = async (id: string, more: object) => {
    const body = { backend: PC, mode: "interactive", prompt: { id, text: "Look at the build" }, ...more };
    return await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  };
  const chats = join(s.root, "home", "worktrees", "chat");
  const made = () => ({
    sessions: s.manager.list().length,
    folders: existsSync(chats) ? readdirSync(chats).length : 0,
    audited: s.door.devices.auditLog().filter(({ kind }) => kind === "session_started").length,
  });
  const [seen, other] = [await whoGets(phone, PC), await whoGets(phone, PAID)];
  const nothing = made();

  // Another address under the same name, with the same sentence; another sentence; another provider, both ways; one that has none.
  s.configure("http://192.0.2.8:11434/v1");
  expect((await whoGets(phone, PC)).ask).toBe(seen.ask);
  const refused = [
    await begin("one", { shown: { provider: seen } }),
    await begin("one", { shown: { provider: { ...(await whoGets(phone, PC)), ask: "yes" } } }),
    await begin("one", { shown: { provider: other } }),
    await begin("one", { backend: PAID, shown: { provider: await whoGets(phone, PC) } }),
    await begin("one", { backend: "claude-acp", shown: { provider: seen } }),
  ];
  expect(refused.map(({ status, json }) => [status, json.error])).toEqual(refused.map(() => [409, { code: "agreement_needed", message: REFUSED }]));
  // One that the settings do not name any more says that, as before.
  expect(refusal(await begin("one", { backend: "native:pc/gone", shown: { provider: seen } }))).toEqual([400, "backend_unavailable"]);
  expect([made(), s.store.writing.start(phone.deviceId as string, "one")]).toEqual([nothing, undefined]);

  // The message's id is still free, and what the start stands on is what was signed.
  const now = await whoGets(phone, PC);
  const body = { shown: { provider: now } };
  const begun = await begin("one", body);
  expect([begun.status, begun.json.backend]).toEqual([200, PC]);
  expect(s.store.agreed(begun.json.id).get("pc")).toBe(now.mark);
  await waitFor(() => s.turns.length === 1, "the first message");
  // Sent again after an answer that got lost, it is the same session: it is made, whatever the settings say by now.
  s.configure("http://192.0.2.9:11434/v1");
  expect((await begin("one", body)).json.id).toBe(begun.json.id);
  // An app that says nothing of it starts where the settings lead now.
  for (const [id, more] of [["two", {}], ["three", { shown: {} }]] as const) {
    expect((await begin(id, more)).status).toBe(200);
  }

  // The settings change while the chat's folder is made, after the first look: monadd asks then whether the phone is still paired.
  const [before, late] = [made(), await whoGets(phone, PC)];
  const isActive = s.door.devices.isActive.bind(s.door.devices);
  const paired = spyOn(s.door.devices, "isActive").mockImplementation((id) => {
    if (made().folders > before.folders) {
      s.configure("http://192.0.2.10:11434/v1");
    }
    return isActive(id);
  });
  const answer = await begin("four", { shown: { provider: late } });
  paired.mockRestore();
  expect([refusal(answer), made(), s.store.writing.start(phone.deviceId as string, "four")]).toEqual([[409, "agreement_needed"], before, undefined]);
});

test("a repeated start whose first message never went in sends it only to whom the person saw", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const begin = async (id: string, more: object) => {
    const body = { backend: PC, mode: "interactive", prompt: { id, text: `say ${id}` }, ...more };
    return await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  };
  const prompts = (id: string) => s.store.replayKinds(id, ["prompt"]).length;
  const shown = { provider: await whoGets(phone, PC) };
  // monadd is stopped once it had written down the session, and before the message.
  const submit = spyOn(s.manager, "submit").mockImplementation(() => {
    throw new Error("stopped");
  });
  const cut = [await begin("one", { shown }), await begin("two", {})];
  submit.mockRestore();
  expect(cut.map(({ status }) => status)).toEqual([500, 500]);
  const [one, two] = ["one", "two"].map((id) => s.store.writing.start(phone.deviceId as string, id)?.sessionId as string) as [string, string];

  s.configure("http://192.0.2.8:11434/v1");
  const refused = await begin("one", { shown });
  expect([refused.status, refused.json.error]).toEqual([409, { code: "agreement_needed", message: REFUSED }]);
  // A body with what the phone shows by now is another start, which this id cannot be.
  expect(refusal(await begin("one", { shown: { provider: await whoGets(phone, PC) } }))).toEqual([409, "prompt_id_reused"]);
  expect([s.manager.get(one)?.status, prompts(one), s.turns.length]).toEqual(["idle", 0, 0]);
  // One that says nothing of it goes where the file leads.
  expect([(await begin("two", {})).json.id, prompts(two)]).toEqual([two, 1]);
  // The refusal is not kept: as it was shown, the message goes in, and not while somebody has the session at another provider.
  s.configure("http://192.0.2.7:11434/v1");
  expect((await agree(phone, one, PAID, await whoGets(phone, PAID))).status).toBe(200);
  expect([refusal(await begin("one", { shown })), prompts(one)]).toEqual([[409, "agreement_needed"], 0]);
  expect((await put(phone, one, { backend: PC2 })).status).toBe(200);
  expect([(await begin("one", { shown })).json.id, prompts(one)]).toEqual([one, 1]);
});

test("the same for a model that the list does not have as the start is repeated: what counts is who gets it", async () => {
  // So right after monadd's start, when no server was asked yet.
  const s = await setup();
  const phone = await pair(s.door);
  s.configure("http://192.0.2.7:11434/v1", [PC, NEW]);
  const body = { backend: NEW, mode: "interactive", prompt: { id: "one", text: "say one" }, shown: { provider: await whoGets(phone, NEW) } };
  const begin = async () => await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  const submit = spyOn(s.manager, "submit").mockImplementation(() => {
    throw new Error("stopped");
  });
  expect((await begin()).status).toBe(500);
  submit.mockRestore();
  s.configure("http://192.0.2.8:11434/v1", [PC]);
  expect(refusal(await begin())).toEqual([409, "agreement_needed"]);
  s.configure("http://192.0.2.7:11434/v1", [PC]);
  const again = await begin();
  expect([again.status, again.json.backend]).toEqual([200, NEW]);
  await waitFor(() => s.turns.length === 1, "the first message");
});

test("a message that waits goes to the provider that holds as it is sent, and a running turn stays where it began", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  for (const mode of [undefined, "fix"] as const) {
    const id = await s.session(mode && { mode });
    const first = s.turns.length;
    const say = async (promptId: string) =>
      (await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: promptId, text: promptId }, nonce: await phone.challenge() })).json.state;
    expect([await say("one"), await say("two"), await say("three")]).toEqual(["started", "queued", "queued"]);
    await waitFor(() => s.turns.length === first + 1, "the turn");
    expect((await agree(phone, id, PAID, await whoGets(phone, PAID))).status).toBe(200);
    s.turns[first]?.end();
    await waitFor(() => s.turns.length === first + 2, "the message that waited");
    expect((await put(phone, id, { backend: PC })).status).toBe(200);
    s.turns[first + 1]?.end();
    await waitFor(() => s.turns.length === first + 3, "the last message");
    s.turns[first + 2]?.end();
    expect(s.turns.slice(first).map(({ text, on }) => [text, on?.backend])).toEqual([["one", PC], ["two", PAID], ["three", PC]]);
    await waitFor(() => s.store.get(id)?.status === "idle", "the end");
  }
});

test("nothing that a phone gets has a key, an address or a path in it", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const id = await s.session();
  const answers = [
    await phone.machine(),
    await put(phone, id, { backend: PAID }),
    await agree(phone, id, PAID, await whoGets(phone, PAID)),
    await put(phone, id, { backend: PC }),
    await put(phone, id, { backend: "native:nowhere/x" }),
    await phone.send("GET", options(id)),
    await phone.send("GET", `/app/v1/sessions/${id}`),
    await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`),
  ];
  expect(answers.map(({ status }) => status)).toEqual([200, 409, 200, 200, 400, 200, 200, 200]);
  // A mark is no secret, but the address must not be found by trying: the plain hash of it is in no answer. That of a
  // company is public, and its mark is a word.
  const hashes = ["http://192.0.2.7:11434/v1", "https://api.anthropic.com/v1"].map((url) => createHash("sha256").update(url).digest("hex").slice(0, 16));
  expect(Object.fromEntries(s.store.agreed(id))).toEqual({ pc: expect.stringMatching(/^[0-9a-f]{16}$/), anthropic: "company" });
  const secrets = [...Object.values(KEYS), ...hashes, SECRET, "192.0.2.7", "11434", "/v1/", "api.anthropic.com", "openrouter.ai", "providers.json", "home"];
  expect(answers.map(({ text }) => secrets.filter((secret) => text.includes(secret)))).toEqual(answers.map(() => []));
});
