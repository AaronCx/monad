import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { MachineResponseSchema, type ModelProvider, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { startClaude, startGateway, startNemo, startOpenAI, type StrictServer } from "../../../packages/backends/test/fixtures/strict-servers.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, type TestDaemon, waitFor } from "./helpers.ts";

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
/** providers.json with a server of the owner's, "pc", at this address, and the three companies. */
function configure(pc: string | undefined, more: Record<string, object> = {}): void {
  const companies = Object.fromEntries(Object.entries(KEYS).map(([name, apiKey]) => [name, { apiKey }]));
  const providers = { ...(pc === undefined ? {} : { pc: { baseURL: `${pc}/v1` } }), ...companies, ...more };
  const models = Object.fromEntries(Object.values(MODELS).map((id) => [id.slice("native:".length), {}]));
  writeFileSync(join(home, "providers.json"), JSON.stringify({ providers, models }), { mode: 0o600 });
}

async function boot(): Promise<TestDaemon> {
  const env = {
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
  // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
  await post("pairing");
  const config = readAppConfig(join(home, "app.json"));
  writeAppConfig({ machineId: config?.machineId as string, address: "https://monad-test.example.ts.net:7443", name: "Mac mini" }, join(home, "app.json"));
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
  waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json?.state === "idle", "the end of the turn", 60_000);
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
const shown = (text: string) => {
  const ports = Object.values(servers).map(({ url }) => `:${new URL(url).port}`);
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

  const { text } = await phone.machine();
  expect([shown(text), ...answers.map(shown)]).toEqual([[], [], [], [], []]);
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
    const { ask, ...provider } = await providerOf(phone, backend);
    expect(provider).toEqual({ id: name, name, here: true, paid: true });
    expect(ask).toStartWith(`The server that is set up on Mac mini under the name ${name} gets this whole chat: `);
  }
  expect(readFileSync(join(home, "providers.json"), "utf8")).toContain(KEYS.anthropic);
});
