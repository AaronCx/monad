import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { nativeSetup } from "@aaroncx/backends/native";
import { type RunOptions, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  MachineResponseSchema,
  OPTION_CHANGES_PER_MINUTE,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  SessionOptionsSchema,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { harnessList, receiverOf } from "../src/harnesses.ts";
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

async function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-providers-")));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(home);
  repo(folder);
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443", name: "Mac mini" }, join(home, "app.json"));
  /** providers.json: a server "pc" at this address, two companies, and a third without a key. */
  const configure = (pc: string | undefined) => {
    const providers = {
      ...(pc === undefined ? {} : { pc: { baseURL: pc } }),
      anthropic: { apiKey: KEYS.anthropic },
      openrouter: { apiKey: KEYS.openrouter },
    };
    const models = Object.fromEntries([PC, PC2, PAID, GATEWAY, "native:openai/gpt"].map((id) => [id.slice("native:".length), {}]));
    writeFileSync(join(home, "providers.json"), JSON.stringify({ providers, models }), { mode: 0o600 });
  };
  configure("http://192.0.2.7:11434/v1");
  const env = { PATH: process.env.PATH, HOME: home, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const turns: Turn[] = [];
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    receiverOf: (backend) => receiverOf(backend, env, "Mac mini"),
    createBackend: () => {
      let on: RunOptions | undefined;
      return {
        useOptions: (next) => {
          on = next;
        },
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
    harnesses: (machine) => harnessList({ state: "ready" }, nativeSetup(env), machine),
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
  return { root, configure, store, manager, door, turns, session, state, audited, changes };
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
const put = (phone: TestPhone, id: string, body: unknown) => phone.send("PUT", options(id), { body });
/** The signed request of the sheet that asks. */
const agree = async (phone: TestPhone, id: string, backend: unknown, ask: unknown) =>
  await phone.send("POST", provider(id), { body: { backend, ask }, nonce: await phone.challenge() });
/** What the machine's list says of who gets a chat there. */
async function askOf(phone: TestPhone, backend: string): Promise<string> {
  const { backends } = MachineResponseSchema.parse((await phone.machine()).json);
  return backends?.find(({ id }) => id === backend)?.provider?.ask ?? "";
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
  const refused = await put(phone, id, { backend: PAID });
  expect([refused.status, refused.json]).toEqual([409, { error: { code: "agreement_needed", message: REFUSED } }]);
  expect(s.state(id)).toEqual(before);

  const ask = await askOf(phone, PAID);
  expect(ask).toStartWith("Anthropic gets this whole chat: ");
  const agreed = await agree(phone, id, PAID, ask);
  // The answer is the one of GET options, and that has the models of the new provider alone.
  expect([agreed.status, SessionOptionsSchema.parse(agreed.json)]).toEqual([200, { models: models("claude-x"), model: "claude-x" }]);
  expect((await tablet.send("GET", options(id))).json).toEqual(agreed.json);
  expect((await tablet.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ backend: PAID, model: "claude-x", effort: null });
  const by = { by: "Phone", deviceId: phone.deviceId };
  expect(s.changes(id).slice(1)).toEqual([{ backend: PAID, model: "claude-x", agreed: ask, ...by }]);
  expect(s.audited().slice(1)).toEqual([{ sessionId: id, model: "claude-x", provider: "anthropic", agreed: true }]);

  // The same request again, as after an answer that got lost: signed anew, and nothing happens.
  const now = s.state(id);
  expect([(await agree(phone, id, PAID, ask)).json, s.state(id)]).toEqual([agreed.json, now]);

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
    const [ask, other] = [await askOf(phone, PAID), await askOf(phone, GATEWAY)];
    for (const mode of [undefined, "fix"] as const) {
      const id = await s.session(mode && { mode });
      const before = s.state(id);
      const body = { backend: PAID, ask };
      const used = await phone.challenge();
      expect(refusal(await phone.send("POST", provider(id), { body: { backend: PAID, ask: "no" }, nonce: used }))).toEqual([409, "agreement_needed"]);
      const answers = [
        await phone.send("POST", provider(id), { body }),
        await phone.send("POST", provider(id), { body, nonce: used }),
        // A signature over another sentence, and one for another chat.
        await phone.send("POST", provider(id), { body, nonce: await phone.challenge(), signOverrides: { body: JSON.stringify({ backend: PAID, ask: other }) } }),
        await phone.send("POST", provider(id), { body, nonce: await phone.challenge(), signOverrides: { target: provider(crypto.randomUUID()) } }),
      ];
      expect(answers.map(refusal)).toEqual([[401, "signature_invalid"], [401, "nonce_refused"], [401, "signature_invalid"], [401, "signature_invalid"]]);
      for (const sentence of [ask.replace("Anthropic", "anthropic"), `${ask} `, ask.slice(0, -1), other, "yes"]) {
        expect(refusal(await agree(phone, id, PAID, sentence))).toEqual([409, "agreement_needed"]);
      }
      expect(s.state(id)).toEqual(before);
    }
  });

  test("where the body is neither of the two, or has more in it", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session();
    const ask = await askOf(phone, PAID);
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
    for (const body of [{}, { backend: PAID }, { ask }, { backend: PAID, ask: "" }, { backend: PAID, ask: true }, { backend: PAID, ask, agreed: true }, { backend: PAID, ask: "x".repeat(4000) }]) {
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
    const ask = await askOf(phone, PAID);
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
      const answers = [await put(phone, id, { backend }), await agree(phone, id, backend, ask)];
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
    const ask = await askOf(phone, PAID);
    const [closed, foreign, review] = [await s.session(), await s.session({ cwd: repo(join(s.root, "outside")) }), await s.session({ mode: "review" })];
    await s.manager.close(closed);
    for (const [id, expected] of [
      [crypto.randomUUID(), [404, "not_found"]],
      [closed, [409, "session_closed"]],
      [foreign, [403, "not_writable"]],
      [review, [403, "not_writable"]],
    ] as const) {
      expect([refusal(await put(phone, id, { backend: PAID })), refusal(await agree(phone, id, PAID, ask))]).toEqual([[...expected], [...expected]]);
    }
    expect(s.audited()).toEqual([]);
    // Nor by a phone that was removed. Without another one the door would not even listen.
    await pair(s.door, "Tablet");
    const id = await s.session();
    const before = s.state(id);
    const nonce = await phone.challenge();
    s.door.revoke(phone.deviceId as string, "computer");
    const late = await phone.send("POST", provider(id), { body: { backend: PAID, ask }, nonce });
    expect([refusal(late), s.state(id)]).toEqual([[401, "device_revoked"], before]);
  });

  test("past so many a minute, and no refusal counts for that", async () => {
    const s = await setup();
    const phone = await pair(s.door);
    const id = await s.session();
    const ask = await askOf(phone, PAID);
    for (let index = 0; index <= OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect(refusal(await put(phone, id, { backend: PAID }))).toEqual([409, "agreement_needed"]);
    }
    for (let index = 0; index < OPTION_CHANGES_PER_MINUTE; index += 1) {
      expect((await put(phone, id, { backend: index % 2 === 0 ? PC2 : PC })).status).toBe(200);
    }
    const before = s.state(id);
    expect(refusal(await put(phone, id, { backend: PC2 }))).toEqual([429, "too_many_changes"]);
    expect(refusal(await agree(phone, id, PAID, ask))).toEqual([429, "too_many_changes"]);
    expect(s.state(id)).toEqual(before);
    expect((await put(await pair(s.door, "Tablet"), id, { backend: PC2 })).status).toBe(200);
  });
});

test("a name with another address asks again, and the same address does not", async () => {
  const s = await setup();
  const phone = await pair(s.door);
  const id = await s.session();
  expect((await agree(phone, id, PAID, await askOf(phone, PAID))).status).toBe(200);
  const old = await askOf(phone, PC);
  expect(old).toStartWith("The server pc, on another computer, gets this whole chat: ");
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
  }
  // On this computer it is another sentence too, and the one from before is not enough.
  s.configure("http://127.0.0.1:11434/v1");
  expect(refusal(await agree(phone, id, PC, old))).toEqual([409, "agreement_needed"]);
  const ask = await askOf(phone, PC);
  expect(ask).toStartWith("The server pc, on Mac mini, gets this whole chat: ");
  expect((await agree(phone, id, PC, ask)).status).toBe(200);
  await away();
  expect(await back()).toEqual([200, undefined]);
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
    expect((await agree(phone, id, PAID, await askOf(phone, PAID))).status).toBe(200);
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
    await agree(phone, id, PAID, await askOf(phone, PAID)),
    await put(phone, id, { backend: PC }),
    await put(phone, id, { backend: "native:nowhere/x" }),
    await phone.send("GET", options(id)),
    await phone.send("GET", `/app/v1/sessions/${id}`),
    await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`),
  ];
  expect(answers.map(({ status }) => status)).toEqual([200, 409, 200, 200, 400, 200, 200, 200]);
  const marks = [...s.store.agreed(id).values()];
  expect(marks).toHaveLength(2);
  const secrets = [...Object.values(KEYS), ...marks, "192.0.2.7", "11434", "/v1/", "api.anthropic.com", "openrouter.ai", "providers.json", "home"];
  expect(answers.map(({ text }) => secrets.filter((secret) => text.includes(secret)))).toEqual(answers.map(() => []));
});
