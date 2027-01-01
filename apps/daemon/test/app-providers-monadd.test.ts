import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAppConfig, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import {
  type DaemonInfo,
  type EventRecord,
  MachineResponseSchema,
  type ModelProvider,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  SessionOptionsSchema,
} from "@aaroncx/protocol";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { startClaude, startGateway, startNemo, startOpenAI, type StrictServer } from "../../../packages/backends/test/fixtures/strict-servers.ts";
import { jpeg } from "../../../packages/engine/test/fixtures/jpeg.ts";
import { receiverOf } from "../src/harnesses.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, control, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * The providers of monad's own loop from a phone against a real monadd (decision record 0017): src/main.ts under bun
 * with a MONAD_HOME of its own. The companies' own addresses lead to fake servers that refuse what the real ones refuse
 * by their documentation, and to nothing else (fixtures/companies.ts).
 */

setDefaultTimeout(120_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const COMPANIES = fileURLToPath(new URL("fixtures/companies.ts", import.meta.url));
const KEYS = { anthropic: "sk-ant-test-0123456789-one", openai: "sk-test-0123456789-two", openrouter: "sk-or-test-0123456789-three" };

let root: string;
let home: string;
let daemon: TestDaemon | undefined;
let servers: { nemo: StrictServer; claude: StrictServer; openai: StrictServer; openrouter: StrictServer };

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-providers-")));
  home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  servers = { nemo: startNemo(), claude: startClaude(), openai: startOpenAI(), openrouter: startGateway("openrouter") };
});
afterEach(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  daemon = undefined;
  for (const server of Object.values(servers)) {
    server.stop();
  }
  await removeDir(root);
});

const MODELS = { nemo: "native:pc/nemo", claude: "native:anthropic/claude-x", openai: "native:openai/gpt-x", openrouter: "native:openrouter/anthropic/claude-x" };
/** providers.json with a server of the owner's, "pc", at this address, the three companies, and these models. */
function configure(pc: string | undefined, more: Record<string, object> = {}, named = Object.values(MODELS)): void {
  const companies = Object.fromEntries(Object.entries(KEYS).map(([name, apiKey]) => [name, { apiKey }]));
  const providers = { ...(pc === undefined ? {} : { pc: { baseURL: `${pc}/v1` } }), ...companies, ...more };
  const models = Object.fromEntries(named.map((id) => [id.slice("native:".length), {}]));
  writeFileSync(join(home, "providers.json"), JSON.stringify({ providers, models }), { mode: 0o600 });
}

async function boot(more: Record<string, string> = {}): Promise<TestDaemon> {
  const env = {
    ...more,
    MONAD_APP_TEST: "1",
    MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}`,
    BUN_OPTIONS: `--preload=${COMPANIES}`,
    MONAD_TEST_COMPANIES: JSON.stringify({
      "https://api.anthropic.com": servers.claude.url,
      "https://api.openai.com": servers.openai.url,
      "https://openrouter.ai": servers.openrouter.url,
    }),
  };
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
  return daemon;
}

async function pairedPhone({ port, token }: TestDaemon): Promise<TestPhone> {
  const post = (path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/v1/app/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  if (!existsSync(join(home, "app.json"))) {
    // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
    await post("pairing");
    const config = readAppConfig(join(home, "app.json"));
    writeAppConfig({ machineId: config?.machineId as string, address: "https://monad-test.example.ts.net:7443", name: "Mac mini" }, join(home, "app.json"));
  }
  const opened = (await (await post("pairing")).json()) as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Phone", login: "phone-owner@example.com" });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  await phone.collect();
  expect((await post(`pairing/${opened.id}/confirm`, { digits: phone.digits() })).status).toBe(200);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

/** What the machine's list says of a model's provider. */
async function providerOf(phone: TestPhone, backend: string): Promise<ModelProvider> {
  const { backends } = MachineResponseSchema.parse((await phone.machine()).json);
  return backends?.find(({ id }) => id === backend)?.provider as ModelProvider;
}
const idle = (phone: TestPhone, id: string) =>
  waitFor(async () => ["idle", "error"].includes((await phone.send("GET", `/app/v1/sessions/${id}`)).json?.state), "the end of the turn", 20_000);
let starts = 0;
/** A plain chat, which has no project, after its first answer. */
async function chat(phone: TestPhone, backend: string, text: string): Promise<string> {
  starts += 1;
  const start = { backend, mode: "interactive", ownCopy: false, prompt: { id: `first-${starts}`, text } };
  const { status, json } = await phone.send("POST", "/app/v1/sessions", { body: start, nonce: await phone.challenge() });
  expect([status, json]).toEqual([200, expect.objectContaining({ project: null, writable: true })]);
  await idle(phone, json.id);
  return json.id;
}
/** What of a provider's a phone may never see and is in this text all the same: a key, an address, its port. */
const shown = (text: string, more: string[] = []) => {
  const ports = [...Object.values(servers).map(({ url }) => url), ...more].map((url) => `:${new URL(url).port}`);
  return [...Object.values(KEYS), ...ports, "127.0.0.1", "api.anthropic.com", "api.openai.com", "openrouter.ai"].filter((secret) => text.includes(secret));
};

test("four providers with three keys: each server sees its own alone, and the list has no key, address or path", async () => {
  configure(servers.nemo.url);
  const phone = await pairedPhone(await boot());
  const answers: string[] = [];
  for (const backend of Object.values(MODELS)) {
    const id = await chat(phone, backend, "read it");
    answers.push((await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).text);
  }
  const all = Object.values(servers);
  expect(all.map(({ refusals, requests }) => [refusals, requests.length])).toEqual(all.map(() => [[], 2]));
  const keysIn = ({ requests }: StrictServer) => Object.values(KEYS).filter((key) => requests.some(({ headers, raw }) => JSON.stringify([...headers, raw]).includes(key)));
  expect(all.map(keysIn)).toEqual([[], [KEYS.anthropic], [KEYS.openai], [KEYS.openrouter]]);
  // The owner's own server is asked what it is, and no company.
  expect(all.map(({ looks }) => [...new Set(looks)])).toEqual([["/api/version", "/lmstudio-greeting", "/props", "/v1/models"], [], [], []]);

  const { text } = await phone.machine();
  expect([shown(text), ...answers.map((answer) => shown(answer))]).toEqual([[], [], [], [], []]);
  expect([text.includes(root), text.includes("providers.json")]).toEqual([false, false]);
  expect(await Promise.all(Object.values(MODELS).map((backend) => providerOf(phone, backend)))).toMatchObject([
    { id: "pc", name: "pc", here: true, paid: false },
    { id: "anthropic", name: "Anthropic", here: false, paid: true },
    { id: "openai", name: "OpenAI", here: false, paid: true },
    { id: "openrouter", name: "OpenRouter", here: false, paid: true },
  ]);
  expect((await providerOf(phone, MODELS.claude)).ask).toStartWith("Anthropic gets this whole chat: ");
  expect((await providerOf(phone, MODELS.claude)).ask).toContain("with the API key on Mac mini.");
  // Behind another address none of them is the company. The file is read anew each time.
  const elsewhere = Object.fromEntries(Object.entries(KEYS).map(([name, apiKey]) => [name, { apiKey, baseURL: `${servers.nemo.url}/v1` }]));
  configure(servers.nemo.url, elsewhere);
  for (const [backend, name] of [[MODELS.claude, "anthropic"], [MODELS.openai, "openai"], [MODELS.openrouter, "openrouter"]] as const) {
    const { ask, mark: _mark, ...provider } = await providerOf(phone, backend);
    expect(provider).toEqual({ id: name, name, here: true, paid: true });
    expect(ask).toStartWith(`The server that is set up on Mac mini under the name ${name} gets this whole chat: `);
  }
  expect(readFileSync(join(home, "providers.json"), "utf8")).toContain(KEYS.anthropic);
});

const providerPath = (id: string) => `/app/v1/sessions/${id}/provider`;
const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code];
const move = (phone: TestPhone, id: string, backend: string) => phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend } });
/** What the sheet of the phone does: the sentence of the machine's list, and a person's signature over it. */
async function agree(phone: TestPhone, id: string, backend: string, provider?: ModelProvider) {
  const { ask, mark } = provider ?? (await providerOf(phone, backend));
  return await phone.send("POST", providerPath(id), { body: { backend, ask, mark }, nonce: await phone.challenge() });
}
const say = async (phone: TestPhone, id: string, promptId: string, text: string) =>
  await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: promptId, text }, nonce: await phone.challenge() });
async function turn(phone: TestPhone, id: string, promptId: string, text: string): Promise<void> {
  expect((await say(phone, id, promptId, text)).json).toEqual({ id: promptId, state: "started" });
  await idle(phone, id);
}
const eventsOf = async (phone: TestPhone, id: string): Promise<EventRecord[]> => (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json.events;
const changesIn = (events: EventRecord[]) => events.filter(({ kind }) => kind === "options_changed").map(({ payload }) => payload as { backend: string; agreed?: string });

async function stop(): Promise<void> {
  await control(daemon as TestDaemon, "/v1/shutdown", "POST");
  await daemon?.proc.exited;
}
/** monadd starts again; the same phone at its new port. */
async function again(phone: TestPhone): Promise<TestPhone> {
  await boot();
  const appPort = () => (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  await waitFor(() => appPort() !== undefined, "the app listener");
  return phone.at(`http://127.0.0.1:${appPort()}`);
}

/** A repository with a README, registered at the computer: its id for a start. */
async function project({ port, token }: TestDaemon): Promise<string> {
  const folder = join(root, "app");
  mkdirSync(folder);
  writeFileSync(join(folder, "README.md"), "the readme\n");
  // In fix mode git writes the session's copy, and on Windows it would write other ends of lines there.
  for (const args of [["init", "-q", "-b", "main"], ["config", "core.autocrlf", "false"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first"]]) {
    execFileSync("git", ["-C", folder, ...args]);
  }
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const added = await fetch(`http://127.0.0.1:${port}/v1/projects`, { method: "POST", headers, body: JSON.stringify({ path: folder }) });
  return ((await added.json()) as { project: { id: string } }).project.id;
}
async function start(phone: TestPhone, projectId: string, backend: string, mode: "interactive" | "fix", text: string): Promise<string> {
  const body = { projectId, backend, mode, ownCopy: mode === "fix", prompt: { id: "start", text } };
  const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  expect([status, json]).toEqual([200, expect.objectContaining({ mode, writable: true })]);
  await idle(phone, json.id);
  return json.id;
}

/** A server that holds back every request to the one behind it while it is shut, but for a look at its pages. */
function gate(url: string) {
  let opened = Promise.withResolvers<void>();
  opened.resolve();
  let waits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method === "GET") {
        return await fetch(new URL(new URL(request.url).pathname, url));
      }
      const body = await request.text();
      waits += 1;
      await opened.promise;
      waits -= 1;
      return await fetch(new URL(new URL(request.url).pathname, url), { method: "POST", headers: request.headers, body });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    shut: () => {
      opened = Promise.withResolvers<void>();
    },
    open: () => opened.resolve(),
    waiting: () => waits,
    stop: () => server.stop(true),
  };
}

test("without an agreement no paid server gets a request, whatever is sent and however long it waits", async () => {
  const pc = gate(servers.nemo.url);
  try {
    configure(pc.url);
    const first = await boot();
    const [phone, lost] = [await pairedPhone(first), await pairedPhone(first)];
    const id = await chat(phone, MODELS.nemo, "read it");
    const { ask, mark } = await providerOf(phone, MODELS.claude);
    const before = await eventsOf(phone, id);
    const attempts = async (from: TestPhone) => {
      const body = { backend: MODELS.claude, ask, mark };
      const used = await from.challenge();
      const answers = [
        await from.send("POST", providerPath(id), { body: { ...body, ask: ask.replace("whole", "Whole") }, nonce: used }),
        await from.send("POST", providerPath(id), { body, nonce: used }),
        await from.send("POST", providerPath(id), { body }),
        await move(from, id, MODELS.claude),
        await from.send("PUT", `/app/v1/sessions/${id}/options`, { body: { model: "claude-x" } }),
      ];
      return answers.map(refusal);
    };
    const refused = [[409, "agreement_needed"], [401, "nonce_refused"], [401, "signature_invalid"], [409, "agreement_needed"], [400, "model_unavailable"]];
    expect(await attempts(phone)).toEqual(refused);
    expect(await eventsOf(phone, id)).toEqual(before);

    // While a turn runs and a message waits behind it.
    pc.shut();
    await say(phone, id, "runs", "read it");
    await waitFor(() => pc.waiting() === 1, "the turn");
    expect((await say(phone, id, "waits", "read it")).json.state).toBe("queued");
    expect(await attempts(phone)).toEqual(refused);
    pc.open();
    await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json.prompts.length === 0, "the queue");
    await idle(phone, id);
    expect(servers.nemo.requests).toHaveLength(6);

    // A phone that was removed, with a number that it had before.
    const nonce = await lost.challenge();
    const revoke = `http://127.0.0.1:${first.port}/v1/app/devices/${lost.deviceId}`;
    expect((await fetch(revoke, { method: "DELETE", headers: { authorization: `Bearer ${first.token}` } })).status).toBe(200);
    expect(refusal(await lost.send("POST", providerPath(id), { body: { backend: MODELS.claude, ask, mark }, nonce }))).toEqual([401, "device_revoked"]);

    // At the computer, by the engine itself, on the same database and the same settings.
    await stop();
    const store = new SessionStore({ dbPath: join(home, "monad.db") });
    const env = { MONAD_HOME: home };
    const manager = new SessionManager({ store, env, receiverOf: (backend) => receiverOf(backend, env, { machine: "Mac mini", secret: first.token }), createBackend: () => Promise.reject(new Error("no turn here")) });
    expect(() => manager.setOptions(id, { backend: MODELS.claude })).toThrow(expect.objectContaining({ code: "agreement_needed" }));
    expect([store.get(id)?.backend, [...store.agreed(id).keys()]]).toEqual([MODELS.nemo, ["pc"]]);
    await manager.shutdown();
    store.close();

    // After a restart, on a database from before there was a place for an agreement.
    const db = new Database(join(home, "monad.db"));
    db.run("ALTER TABLE sessions DROP COLUMN agreed");
    db.close();
    const next = await again(phone);
    expect(await attempts(next)).toEqual(refused);
    await turn(next, id, "after", "read it");
    expect(servers.nemo.requests).toHaveLength(8);
    expect(changesIn(await eventsOf(next, id))).toEqual([]);
    expect([servers.claude, servers.openai, servers.openrouter].map(({ requests }) => requests.length)).toEqual([0, 0, 0]);
  } finally {
    pc.stop();
  }
});

for (const mode of ["interactive", "fix"] as const) {
  test(`one chat through four providers and back, with a tool call in every turn, and one signature for each: ${mode}`, async () => {
    const pc = gate(servers.nemo.url);
    try {
      configure(pc.url);
      const first = await boot();
      let phone = await pairedPhone(first);
      const id = await start(phone, await project(first), MODELS.nemo, mode, "read it, one");
      let signatures = 0;
      /** As the app does it: a tap, and the sheet only when monadd says that nobody agreed yet. */
      const choose = async (backend: string) => {
        const { status, json } = await move(phone, id, backend);
        if (status === 409) {
          expect(json.error.code).toBe("agreement_needed");
          signatures += 1;
          expect((await agree(phone, id, backend)).status).toBe(200);
        } else {
          expect(status).toBe(200);
        }
        const options = SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
        expect(options.model).toBe(backend.split("/").slice(1).join("/"));
      };
      await choose(MODELS.claude);
      await turn(phone, id, "two", "read it, two");
      await choose(MODELS.nemo);
      // Two messages wait while this turn runs. Each goes where the chat is as it is sent.
      pc.shut();
      await say(phone, id, "three", "read it, three");
      await waitFor(() => pc.waiting() === 1, "the turn");
      expect((await say(phone, id, "four", "read it, four")).json.state).toBe("queued");
      await choose(MODELS.claude);
      pc.open();
      await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json.prompts.length === 0, "the queue");
      await idle(phone, id);
      expect([servers.nemo.requests.length, servers.claude.requests.length]).toEqual([4, 4]);
      await choose(MODELS.openai);
      await turn(phone, id, "five", "read it, five");

      await stop();
      phone = await again(phone);
      await choose(MODELS.claude);
      await turn(phone, id, "six", "read it, six");
      await choose(MODELS.openrouter);
      await turn(phone, id, "seven", "read it, seven");
      await choose(MODELS.openai);
      await choose(MODELS.nemo);
      await turn(phone, id, "eight", "read it, eight");

      // No server refused a request, and each turn made one for its call and one for its answer.
      const all = Object.values(servers);
      expect(all.map(({ refusals, requests }) => [refusals, requests.length])).toEqual([[[], 6], [[], 6], [[], 2], [[], 2]]);
      expect(signatures).toBe(3);
      const events = await eventsOf(phone, id);
      expect(changesIn(events).filter(({ agreed }) => agreed !== undefined).map(({ backend }) => backend)).toEqual([MODELS.claude, MODELS.openai, MODELS.openrouter]);
      expect(events.filter(({ kind }) => kind === "error")).toEqual([]);
      // The last one has every message and every result.
      const { messages } = servers.nemo.requests.at(-1)?.body as { messages: Array<{ role: string; content: string }> };
      const words = ["one", "two", "three", "four", "five", "six", "seven", "eight"].map((word) => `read it, ${word}`);
      expect(messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual(words);
      expect(messages.filter(({ role }) => role === "tool").map(({ content }) => content)).toEqual(words.map(() => "1\tthe readme\n"));
      expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ mode, state: "idle", backend: MODELS.nemo });
      expect(shown(JSON.stringify(events), [pc.url])).toEqual([]);
    } finally {
      pc.stop();
    }
  });
}

test("a monadd that was killed in a turn: the chat goes to a new provider, and what waited still waits for a person", async () => {
  const pc = gate(servers.nemo.url);
  try {
    configure(pc.url);
    let phone = await pairedPhone(await boot());
    const id = await chat(phone, MODELS.nemo, "read it");
    pc.shut();
    await say(phone, id, "runs", "read it, one");
    await waitFor(() => pc.waiting() === 1, "the turn");
    expect((await say(phone, id, "waits", "read it, two")).json.state).toBe("queued");
    daemon?.proc.kill("SIGKILL");
    await daemon?.proc.exited;
    phone = await again(phone);
    const queue = async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
    expect(refusal(await move(phone, id, MODELS.claude))).toEqual([409, "agreement_needed"]);
    expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
    expect(await queue()).toMatchObject({ held: true, prompts: [{ id: "waits" }] });
    expect(servers.claude.requests).toHaveLength(0);
    expect((await say(phone, id, "three", "read it, three")).json.state).toBe("queued");
    await waitFor(async () => (await queue()).prompts.length === 0, "the queue");
    await idle(phone, id);
    expect([servers.claude.refusals, servers.claude.requests.length]).toEqual([[], 4]);
    const { messages } = servers.claude.requests.at(-1)?.body as { messages: Array<{ role: string; content: Array<{ type: string; text: string }> }> };
    const said = messages.filter(({ role }) => role === "user").flatMap(({ content }) => content.flatMap(({ type, text }) => (type === "text" ? [text] : []))).join("\n");
    expect(["read it, one", "read it, two", "read it, three"].map((words) => said.split(words).length - 1)).toEqual([1, 1, 1]);
  } finally {
    pc.open();
    pc.stop();
  }
});

test("a message that a busy server did not take goes to the provider that a person chose meanwhile, and once", async () => {
  let refused = 0;
  const busy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ method }) => {
      if (method === "GET") {
        return new Response("no such page", { status: 404 }); // The look before a turn: it is no Ollama.
      }
      refused += 1;
      return new Response("overloaded", { status: 503, headers: { "retry-after": "2" } });
    },
  });
  try {
    configure(`http://127.0.0.1:${busy.port}`);
    const first = await boot();
    const phone = await pairedPhone(first);
    const projectId = await project(first);
    const body = { projectId, backend: MODELS.nemo, mode: "fix", ownCopy: true, prompt: { id: "start", text: "read it" } };
    const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
    expect(status).toBe(200);
    await waitFor(() => refused === 1, "the request that the server refuses");
    expect((await say(phone, json.id, "behind", "read it too")).json.state).toBe("queued");
    expect((await agree(phone, json.id, MODELS.claude)).status).toBe(200);
    await waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${json.id}/queue`)).json.prompts.length === 0, "the queue");
    await idle(phone, json.id);
    expect([refused, servers.claude.refusals, servers.claude.requests.length]).toEqual([1, [], 4]);
    const events = await eventsOf(phone, json.id);
    const told = events.map(({ kind }) => kind).filter((kind) => ["prompt", "options_changed", "turn_ended", "error"].includes(kind));
    expect(told).toEqual(["prompt", "options_changed", "turn_ended", "prompt", "turn_ended"]);
    expect(shown(JSON.stringify(events), [`http://127.0.0.1:${busy.port}`])).toEqual([]);
  } finally {
    busy.stop(true);
  }
});

test("a name that leads to another server now: it gets nothing unasked, and after the agreement the old one gets nothing more", async () => {
  const [old, moved] = [startFakeOpenAI(), startFakeOpenAI()];
  try {
    const at = (baseURL: string) => configure(undefined, { pc: { baseURL } });
    at(old.url);
    const phone = await pairedPhone(await boot());
    const id = await chat(phone, MODELS.nemo, "one");
    expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
    // No message goes to Claude in between, so the loop still has the model from before.
    at(moved.url);
    expect(refusal(await move(phone, id, MODELS.nemo))).toEqual([409, "agreement_needed"]);
    expect((await agree(phone, id, MODELS.nemo)).status).toBe(200);
    await turn(phone, id, "two", "two");
    expect([old.requests.length, moved.requests.length, servers.claude.requests.length]).toEqual([1, 1, 0]);
    expect(moved.requests[0]?.messages.flatMap(({ role, content }) => (role === "user" ? [content] : []))).toEqual(["one", "two"]);
    expect(changesIn(await eventsOf(phone, id)).map(({ backend, agreed }) => [backend, agreed !== undefined])).toEqual([[MODELS.claude, true], [MODELS.nemo, true]]);
  } finally {
    old.stop();
    moved.stop();
  }
});

test("a file that is lost sends no chat from the owner's server to the company of that name, until a person agrees", async () => {
  const own = startFakeOpenAI();
  const file = join(home, "providers.json");
  try {
    const set = (openai: object = {}) => configure(undefined, { openai });
    const atHome = { apiKey: KEYS.openai, baseURL: own.url };
    set(atHome);
    // monadd has the environment of whoever started it, and so the key with which the company would take the chat.
    const phone = await pairedPhone(await boot({ OPENAI_API_KEY: KEYS.openai }));
    const id = await chat(phone, MODELS.openai, "one");
    expect((await providerOf(phone, MODELS.openai)).ask).toStartWith("The server that is set up on Mac mini under the name openai gets this whole chat: ");
    const intoNowhere = () => {
      rmSync(file);
      symlinkSync(join(root, "gone", "providers.json"), file);
    };
    const lose = [() => set(), () => rmSync(file), ...(process.platform === "win32" ? [] : [intoNowhere])];
    for (const [index, lost] of lose.entries()) {
      lost();
      await turn(phone, id, `lost-${index}`, "is somebody there?");
      expect((await eventsOf(phone, id)).at(-1)?.payload).toMatchObject({
        message:
          "Nobody has agreed yet that openai gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model, and it is sent.",
        promptId: `lost-${index}`,
        refused: "model",
        waits: "choice",
      });
      expect(refusal(await move(phone, id, MODELS.openai))).toEqual([409, "agreement_needed"]);
      expect([own.requests.length, servers.openai.requests.length]).toEqual([1 + index, 0]);
      // Found again: the message goes where it always went, and nobody is asked.
      rmSync(file, { force: true });
      set(atHome);
      expect((await move(phone, id, MODELS.openai)).status).toBe(200);
      await waitFor(() => own.requests.length === 2 + index, "the message that waited");
      await idle(phone, id);
    }
    expect(changesIn(await eventsOf(phone, id))).toEqual([]);

    // Without the file the model is in no list, but this chat ran on it, so that a person can say yes to the company.
    rmSync(file);
    await turn(phone, id, "to-the-company", "and there?");
    const { own: ran } = SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
    expect(ran?.map(({ id, provider }) => [id, provider?.name, provider?.mark])).toEqual([[MODELS.openai, "OpenAI", "company"]]);
    expect((await agree(phone, id, MODELS.openai, ran?.[0]?.provider)).status).toBe(200);
    await waitFor(() => servers.openai.requests.length === 1, "the message that waited");
    await idle(phone, id);
    await turn(phone, id, "after", "and now?");
    expect([own.requests.length, servers.openai.requests.length, servers.openai.refusals]).toEqual([1 + lose.length, 2, []]);
    expect(servers.openai.requests[0]?.raw).toContain("is somebody there?");
    expect(changesIn(await eventsOf(phone, id))).toEqual([expect.objectContaining({ backend: MODELS.openai, agreed: ran?.[0]?.provider?.ask })]);
    expect(shown(JSON.stringify(await eventsOf(phone, id)), [own.url])).toEqual([]);
  } finally {
    own.stop();
  }
});

const OLLAMA = "native:ollama/qwen3:8b";

test("Ollama with one line in the file: it reads a file, the chat goes to a paid provider and back, and nothing has its port", async () => {
  const ollama = startFakeOllama();
  try {
    configure(undefined, {}, [OLLAMA, MODELS.claude]);
    const monadd = await boot({ MONAD_OLLAMA_PORT: ollama.port });
    const phone = await pairedPhone(monadd);
    const provider = await providerOf(phone, OLLAMA);
    expect(provider).toEqual({
      id: "ollama",
      name: "ollama",
      here: true,
      paid: false,
      ask: "The server ollama, on Mac mini, gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.",
      mark: "6f6c6c616d610000",
    });
    // It is asked for its lists only, before a person has chosen one of its models.
    expect([...new Set(ollama.paths())]).toEqual(["GET /api/version", "GET /api/tags", "POST /api/show"]);
    expect(ollama.requests.map(({ body }) => body).filter((body) => Object.keys(body).length > 0)).toEqual([{ model: "qwen3:8b" }]);

    const projectId = await project(monadd);
    ollama.requests.length = 0;
    const id = await start(phone, projectId, OLLAMA, "interactive", "read it");
    // The list can be due for a look at any time.
    expect(ollama.paths().filter((path) => path !== "GET /api/tags").slice(-6)).toEqual(["GET /api/version", "POST /api/show", "POST /api/chat", "GET /api/version", "POST /api/show", "POST /api/chat"]);
    expect(ollama.chats()[1]?.body.messages.at(-1)).toMatchObject({ role: "tool", tool_name: "read_file", content: expect.stringContaining("the readme") });
    expect(ollama.chats()[1]?.body).toMatchObject({ truncate: false, shift: false, options: { num_ctx: 32_768, num_predict: 8192 } });

    expect(refusal(await move(phone, id, MODELS.claude))).toEqual([409, "agreement_needed"]);
    expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
    await turn(phone, id, "claude", "read it");
    expect(servers.claude.refusals).toEqual([]);
    expect(servers.claude.requests[0]?.raw).toContain("the readme");
    // Back without a question, with a call that another model made: its arguments are an object here.
    expect((await move(phone, id, OLLAMA)).status).toBe(200);
    await turn(phone, id, "back", "think about it");
    expect(ollama.chats()).toHaveLength(3);
    const calls = ollama.chats()[2]?.body.messages.flatMap(({ tool_calls = [] }: { tool_calls?: unknown[] }) => tool_calls);
    expect(calls).toEqual(Array(2).fill({ id: expect.any(String), function: { name: "read_file", arguments: { path: "README.md" } } }));
    expect((await eventsOf(phone, id)).filter(({ kind }) => kind === "error")).toEqual([]);

    // A chat that began at a company needs an agreement for the one here, like for any other.
    const other = await chat(phone, MODELS.claude, "hello");
    expect(refusal(await move(phone, other, OLLAMA))).toEqual([409, "agreement_needed"]);
    expect(ollama.chats()).toHaveLength(3);
    const { text } = await phone.machine();
    const events = JSON.stringify(await eventsOf(phone, id));
    expect([shown(text, [ollama.url]), shown(events, [ollama.url]), text.includes(ollama.port)]).toEqual([[], [], false]);
  } finally {
    ollama.stop();
  }
});

test("an Ollama that is too old, and one that is gone: the phone is told, and the message goes to the next provider", async () => {
  configure(undefined, {}, [OLLAMA, MODELS.claude]);
  const phone = await pairedPhone(await boot());
  // Started behind monadd: on Windows that would hold its port open.
  const ollama = startFakeOllama();
  try {
    configure(undefined, { ollama: { baseURL: ollama.url } }, [OLLAMA, MODELS.claude]);
    const id = await chat(phone, OLLAMA, "one");
    const says = async (promptId: string) => {
      await turn(phone, id, promptId, `message ${promptId}`);
      return (await eventsOf(phone, id)).findLast(({ kind }) => kind === "error")?.payload;
    };
    ollama.state.version = "0.11.4";
    expect(await says("two")).toEqual({
      message: "ollama is too old for monad: it is version 0.11.4. Update Ollama there to 0.12.6 or later, or choose another model.",
      turn: { backend: "native:ollama/qwen3:8b", model: "qwen3:8b" },
    });
    ollama.stop();
    expect(await says("three")).toEqual({
      message: "ollama does not answer. It may be off or asleep. Try again later or choose another model.",
      turn: { backend: "native:ollama/qwen3:8b", model: "qwen3:8b" },
    });
    expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
    await turn(phone, id, "four", "message four");
    for (const text of ["message two", "message three", "message four"]) {
      expect(servers.claude.requests[0]?.raw).toContain(text);
    }
    expect([ollama.chats().length, servers.claude.refusals]).toEqual([1, []]);
    expect(shown(JSON.stringify(await eventsOf(phone, id)), [ollama.url])).toEqual([]);
  } finally {
    ollama.stop();
  }
});

test("a picture goes to the model of an Ollama that sees, and after a change the chat goes on with one that does not", async () => {
  const [sees, blind] = ["native:ollama/gemma3:4b", OLLAMA];
  const ollama = startFakeOllama({ models: { "gemma3:4b": { context: 40_960, capabilities: ["completion", "tools", "vision"] }, "qwen3:8b": { context: 40_960 } } });
  try {
    const phone = await pairedPhone(await boot({ MONAD_OLLAMA_PORT: ollama.port }));
    await providerOf(phone, sees); // The first look at it has ended by then.
    const { backends = [] } = MachineResponseSchema.parse((await phone.machine()).json);
    expect(backends.filter(({ id }) => id === sees || id === blind).map(({ id, seesPictures }) => [id, seesPictures])).toEqual([[sees, true], [blind, false]]);
    const { json: picture } = await phone.send("POST", "/app/v1/attachments", { body: jpeg() });
    const body = { backend: sees, mode: "interactive", ownCopy: false, prompt: { id: "pictures", text: "What is this?", attachments: [{ sha256: picture.sha256, name: "Photo 1.jpg" }] } };
    const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
    expect(status).toBe(200);
    await idle(phone, json.id);
    const options = async () => SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${json.id}/options`)).json).seesPictures;
    expect(await options()).toBe(true);
    expect((await move(phone, json.id, blind)).status).toBe(200);
    expect(await options()).toBe(false);
    await turn(phone, json.id, "words", "And now?");
    const heard = ollama.chats().map(({ body: { messages } }) => messages.filter(({ role }: { role: string }) => role === "user"));
    expect(heard).toEqual([
      [{ role: "user", content: "What is this?", images: [jpeg().toString("base64")] }],
      [{ role: "user", content: "[A picture was here. This model cannot see pictures.]\nWhat is this?" }, { role: "user", content: "And now?" }],
    ]);
  } finally {
    ollama.stop();
  }
});

test("a file that is lost sends no chat from an Ollama elsewhere to the one on this computer, until a person agrees", async () => {
  const [here, elsewhere] = [startFakeOllama(), startFakeOllama()];
  try {
    const set = () => configure(undefined, { ollama: { baseURL: elsewhere.url } }, [OLLAMA]);
    set();
    const phone = await pairedPhone(await boot({ MONAD_OLLAMA_PORT: here.port }));
    const id = await chat(phone, OLLAMA, "one");
    rmSync(join(home, "providers.json"));
    await turn(phone, id, "lost", "is somebody there?");
    expect((await eventsOf(phone, id)).at(-1)?.payload).toMatchObject({
      message:
        "Nobody has agreed yet that ollama gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model, and it is sent.",
      refused: "model",
      waits: "choice",
    });
    expect(refusal(await move(phone, id, OLLAMA))).toEqual([409, "agreement_needed"]);
    // The one here was asked what it has, since it is in the list now.
    expect([elsewhere.chats().length, here.chats()]).toEqual([1, []]);
    expect((await agree(phone, id, OLLAMA)).status).toBe(200);
    await waitFor(() => here.chats().length === 1, "the message that waited");
    await idle(phone, id);
    expect(here.chats()[0]?.body.messages.at(-1)).toEqual({ role: "user", content: "is somebody there?" });
    expect(elsewhere.chats()).toHaveLength(1);
  } finally {
    here.stop();
    elsewhere.stop();
  }
});

/** The entries of monad's own loop, as "id state: hint". */
const listed = async (phone: TestPhone) =>
  (MachineResponseSchema.parse((await phone.machine()).json).backends ?? [])
    .filter(({ harness }) => harness?.id === "monad")
    .map(({ id, state, hint }) => `${id} ${state}${hint === undefined ? "" : `: ${hint}`}`);
/**
 * A port where nobody listens now, nor will: not one that the system gave, since it gives that to the next one who asks for any. These
 * are below the ports that Linux, macOS and Windows give away.
 */
function freePort(): number {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    try {
      startFakeOllama({ port }).stop();
      return port;
    } catch {
      // Somebody has it.
    }
  }
}

test("an Ollama that comes, gets a model, loses one and goes: the phone sees it without a restart and without a file", async () => {
  const port = freePort();
  const monadd = await boot({ MONAD_OLLAMA_PORT: String(port) });
  const phone = await pairedPhone(monadd);
  const nobody = ["native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"];
  await waitFor(async () => JSON.stringify(await listed(phone)) === JSON.stringify(nobody), "the first look");
  const ollama = startFakeOllama({ port });
  try {
    await waitFor(async () => (await listed(phone))[0] === `${OLLAMA} ready`, "the next look");
    expect(await listed(phone)).toHaveLength(1);
    expect(ollama.chats()).toEqual([]);
    const id = await chat(phone, OLLAMA, "one");
    expect(ollama.chats()).toHaveLength(1);

    // Fetched a moment ago: whoever names it at once gets it, though no look was due.
    ollama.state.models = { ...ollama.state.models, "new:latest": { context: 32_768 } };
    expect((await move(phone, id, "native:ollama/new:latest")).json).toMatchObject({ model: "new:latest" });
    await turn(phone, id, "two", "two");
    expect(ollama.chats()[1]?.body).toMatchObject({ model: "new:latest", options: { num_ctx: 32_768 } });
    expect(await listed(phone)).toEqual([`${OLLAMA} ready`, "native:ollama/new:latest ready"]);

    // `monad harness` at the computer is a new look, which phones see too.
    ollama.state.models = { "qwen3:8b": { context: 40_960 } };
    await control(monadd, "/v1/harness");
    expect(await listed(phone)).toEqual([`${OLLAMA} ready`]);
    const { own } = SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
    expect(own?.map(({ id, state, hint }) => [id, state, hint])).toEqual([["native:ollama/new:latest", "unknown", undefined]]);
    await move(phone, id, OLLAMA);

    ollama.stop();
    await control(monadd, "/v1/harness");
    expect(await listed(phone)).toEqual([`${OLLAMA} unreachable: The server ollama on the computer does not answer. Start it there.`]);
    await turn(phone, id, "three", "three");
    const events = await eventsOf(phone, id);
    expect(events.findLast(({ kind }) => kind === "error")?.payload).toEqual({
      message: "ollama does not answer. It may be off or asleep. Try again later or choose another model.",
      turn: { backend: "native:ollama/qwen3:8b", model: "qwen3:8b" },
    });
    const { text } = await phone.machine();
    expect([shown(text, [ollama.url]), text.includes(String(port)), shown(JSON.stringify(events), [ollama.url])]).toEqual([[], false, []]);
    expect(existsSync(join(home, "providers.json"))).toBe(false);
    // Once nobody has a chat there, nobody is told of it.
    expect((await phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {} })).status).toBe(200);
    expect(await listed(phone)).toEqual(nobody);
  } finally {
    ollama.stop();
  }
});

test("right after monadd's start a chat goes to a model that only its server names", async () => {
  configure(undefined, {}, [MODELS.claude]);
  const first = await boot();
  const phone = await pairedPhone(first);
  const id = await chat(phone, MODELS.claude, "one");
  await stop();
  const port = freePort();
  await boot({ MONAD_OLLAMA_PORT: String(port) });
  const appPort = () => (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  await waitFor(() => appPort() !== undefined, "the app listener");
  // The first look found nobody. No list is asked for after it, and the change of the model makes the next one.
  const back = phone.at(`http://127.0.0.1:${appPort()}`);
  await back.machine();
  const ollama = startFakeOllama({ port });
  try {
    const { ask, mark } = { ask: "The server ollama, on Mac mini, gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.", mark: "6f6c6c616d610000" };
    expect(refusal(await move(back, id, OLLAMA))).toEqual([409, "agreement_needed"]);
    expect((await back.send("POST", providerPath(id), { body: { backend: OLLAMA, ask, mark }, nonce: await back.challenge() })).status).toBe(200);
    await turn(back, id, "two", "two");
    expect([ollama.chats().length, servers.claude.requests.length]).toEqual([1, 1]);
  } finally {
    ollama.stop();
  }
});

test("a model that the settings do not name any more: the chat finds the way back to it, also to another address", async () => {
  const [old, moved] = [startFakeOpenAI(), startFakeOpenAI()];
  try {
    const at = (baseURL: string, named?: string[]) => configure(undefined, { pc: { baseURL } }, named);
    at(old.url);
    const phone = await pairedPhone(await boot());
    const id = await chat(phone, MODELS.nemo, "one");
    expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
    at(moved.url, [MODELS.claude]);
    expect(await providerOf(phone, MODELS.nemo)).toBeUndefined();
    const { own } = SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
    expect(own?.map(({ id, state }) => [id, state])).toEqual([[MODELS.nemo, "unknown"]]);
    expect(refusal(await move(phone, id, MODELS.nemo))).toEqual([409, "agreement_needed"]);
    expect((await agree(phone, id, MODELS.nemo, own?.[0]?.provider)).status).toBe(200);
    await turn(phone, id, "two", "two");
    expect([old.requests.length, moved.requests.length, servers.claude.requests.length]).toEqual([1, 1, 0]);
  } finally {
    old.stop();
    moved.stop();
  }
});

test("a provider that cannot be used any more: the phone is told without a key, an address or a path, and its messages wait for another one", async () => {
  configure(servers.nemo.url);
  let phone = await pairedPhone(await boot());
  const id = await chat(phone, MODELS.nemo, "read it");
  expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
  const file = join(home, "providers.json");
  const without = (name: string) => {
    const { providers, models } = JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, object>; models: object };
    writeFileSync(file, JSON.stringify({ providers: { ...providers, [name]: {} }, models }));
  };
  const said = async () => (await eventsOf(phone, id)).filter(({ kind }) => kind === "error").map(({ payload }) => (payload as { message: string }).message);
  const queue = async () => {
    const { held, prompts } = (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json as { held: boolean; prompts: Array<{ id: string }> };
    return [held, prompts.map((prompt) => prompt.id)];
  };
  const unusable =
    "monad cannot use anthropic as it is set up now. On the computer run: monad harness. The message waits: choose another model, and it is sent.";
  const unreadable =
    "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness. The message was not sent. It waits: send a message, and both are sent.";

  // The first message there, after the key was taken out: the loop that runs hears of it.
  without("anthropic");
  await turn(phone, id, "one", "read it, one");
  expect([await said(), await queue()]).toEqual([[unusable], [true, ["one"]]]);
  expect((await eventsOf(phone, id)).at(-1)?.payload).toMatchObject({ refused: "model", promptId: "one", waits: "choice" });
  expect((await move(phone, id, MODELS.nemo)).status).toBe(200);
  await waitFor(async () => (await queue())[0] === false, "the message that waited");
  await idle(phone, id);
  configure(servers.nemo.url);
  expect((await move(phone, id, MODELS.claude)).status).toBe(200);
  // The same as monadd starts again, for a key that would go out in the clear, and for a file that is none.
  await stop();
  configure(servers.nemo.url, { anthropic: { apiKey: KEYS.anthropic, baseURL: "http://192.0.2.7:8443/v1" } });
  phone = await again(phone);
  await turn(phone, id, "two", "read it, two");
  writeFileSync(file, `{"providers": "${KEYS.anthropic}`);
  expect((await say(phone, id, "three", "read it, three")).json.state).toBe("queued");
  await waitFor(async () => (await said()).length === 3, "the refusal");
  await idle(phone, id);
  expect([(await said()).slice(1), await queue()]).toEqual([[unusable, unreadable], [true, ["two", "three"]]]);
  const answers = [
    (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).text,
    (await phone.send("GET", `/app/v1/sessions/${id}`)).text,
    (await phone.send("GET", "/app/v1/sessions")).text,
  ];
  // The log has the session's own folder, as ever. Of the settings there is nothing in it but the name of the file.
  const hidden = ["192.0.2.7", ":8443", JSON.stringify(file).slice(1, -1), "API_KEY", "apiKey"];
  expect(answers.map((text) => [...shown(text), ...hidden.filter((secret) => text.includes(secret))])).toEqual([[], [], []]);
  expect(servers.claude.requests).toHaveLength(0);

  // No message was lost, and the next model has each of them once.
  configure(servers.nemo.url);
  expect((await move(phone, id, MODELS.nemo)).status).toBe(200);
  expect((await say(phone, id, "four", "read it, four")).json.state).toBe("queued");
  await waitFor(async () => (await queue())[0] === false, "what waited");
  await idle(phone, id);
  expect(servers.nemo.refusals).toEqual([]);
  expect((await said()).length).toBe(3);
  const { messages } = servers.nemo.requests.at(-1)?.body as { messages: Array<{ role: string; content: string }> };
  expect(messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual(["read it", ...["one", "two", "three", "four"].map((word) => `read it, ${word}`)]);
});

test("a server that is off: the message is kept, and the next provider gets it with the one after it", async () => {
  // On Windows monadd would inherit the port of a server that was there before it, and then nothing there refuses.
  const phone = await pairedPhone(await boot());
  const gone = startFakeOpenAI();
  configure(undefined, { pc: { baseURL: gone.url } });
  const id = await chat(phone, MODELS.nemo, "one");
  gone.stop();
  await turn(phone, id, "two", "is somebody there?");
  const failed = (await eventsOf(phone, id)).at(-1);
  expect(failed).toMatchObject({ kind: "error", payload: { message: "pc does not answer. It may be off or asleep. Try again later or choose another model." } });
  expect((await agree(phone, id, MODELS.claude)).status).toBe(200);
  await turn(phone, id, "three", "read it");
  expect([servers.claude.refusals, servers.claude.requests.length]).toEqual([[], 2]);
  const { messages } = servers.claude.requests[0]?.body as { messages: Array<{ role: string; content: Array<{ text: string }> }> };
  expect(messages.map(({ role, content }) => [role, content.map(({ text }) => text).join("\n")])).toEqual([
    ["user", "one"],
    ["assistant", "echo: one"],
    ["user", expect.stringMatching(/^is somebody there\?\s+read it$/)],
  ]);
  const seen = [await phone.machine(), await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`), await phone.send("GET", `/app/v1/sessions/${id}`)];
  expect(seen.map(({ text }) => shown(text, [gone.url]))).toEqual([[], [], []]);
});

test("in fix mode another provider changes no answer of the policy, and its agreement lets no held queue go on", async () => {
  const [one, two] = [startFakeOpenAI(), startFakeOpenAI()];
  const pc = gate(new URL(one.url).origin);
  try {
    configure(undefined, { pc: { baseURL: `${pc.url}/v1` }, openai: { apiKey: KEYS.openai, baseURL: two.url } });
    const first = await boot();
    const phone = await pairedPhone(first);
    const id = await start(phone, await project(first), MODELS.nemo, "fix", "one");
    const stateOf = async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json.state;
    const cancel = async () => {
      expect((await phone.send("POST", `/app/v1/sessions/${id}/cancel`, { body: {} })).status).toBe(200);
      await idle(phone, id);
    };
    /** What the policy says of each of these: it answers by itself, or it asks a person, whom nobody is here. */
    const judged = async (round: string) => {
      const said: Array<[string, unknown]> = [];
      for (const [at, text] of ["read it", "perm it", "shell git status --short", "shell cat /etc/hosts", "shell git push"].entries()) {
        const before = (await eventsOf(phone, id)).at(-1)?.seq ?? 0;
        await say(phone, id, `${round}-${at}`, text);
        await waitFor(async () => (await stateOf()) !== "running", "what the policy says");
        const asks = (await stateOf()) === "waiting_for_permission";
        const resolved = (await eventsOf(phone, id)).filter(({ seq, kind }) => seq > before && kind === "permission_resolved");
        said.push([text, asks ? "asks" : resolved.map(({ payload }) => (payload as { outcome: object }).outcome)]);
        if (asks) {
          await cancel();
        }
      }
      return said;
    };
    const before = await judged("a");
    const allowed = [{ outcome: "selected", optionId: "allow-once" }];
    expect(before.map(([, says]) => says)).toEqual([allowed, allowed, "asks", "asks", "asks"]);

    pc.shut();
    await say(phone, id, "runs", "two");
    await waitFor(() => pc.waiting() === 1, "the turn");
    await say(phone, id, "waits", "three");
    await cancel();
    pc.open();
    const queue = async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
    expect(await queue()).toMatchObject({ held: true, prompts: [{ id: "waits" }] });
    expect((await agree(phone, id, MODELS.openai)).status).toBe(200);
    await Bun.sleep(300);
    expect([await queue(), two.requests.length]).toEqual([expect.objectContaining({ held: true, prompts: [expect.objectContaining({ id: "waits" })] }), 0]);
    expect((await say(phone, id, "sends", "four")).json.state).toBe("queued");
    await waitFor(() => two.requests.length === 2, "both messages");
    await idle(phone, id);

    expect(await judged("b")).toEqual(before);
  } finally {
    pc.stop();
    one.stop();
    two.stop();
  }
});
