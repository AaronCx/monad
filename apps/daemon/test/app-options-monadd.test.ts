import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type DaemonInfo, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, SessionOptionsSchema, ULTRACODE } from "@aaroncx/protocol";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { alive, bootDaemon, control, endLeft, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Another model from a phone against a real monadd (decision record 0014, "Model and effort"): src/main.ts under bun
 * with a MONAD_HOME of its own, the fake ACP agent as its vendor, and a fake model server for monad's own loop. What
 * counts is what the vendor and the server were asked to run, also after the vendor's process ended and after monadd did.
 */

setDefaultTimeout(120_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));

let root: string;
let home: string;
let daemon: TestDaemon | undefined;
let fake: ReturnType<typeof startFakeOpenAI>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-options-")));
  home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  fake = startFakeOpenAI();
  const providers = { "openai-compatible": { baseURL: fake.url } };
  const models = { "openai-compatible/qwen": {}, "openai-compatible/llama": {} };
  writeFileSync(join(home, "providers.json"), JSON.stringify({ providers, models }), { mode: 0o600 });
});
afterEach(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  daemon = undefined;
  endLeft(vendorCalls().map(({ pid }) => pid));
  fake.stop();
  await removeDir(root);
});

const vendorLog = () => join(root, "vendor.jsonl");
function vendorCalls(): Array<{ pid: number; method: string; text?: string; model?: string; effort?: string; ultracode?: string }> {
  return existsSync(vendorLog())
    ? readFileSync(vendorLog(), "utf8")
        .split("\n")
        .slice(0, -1) // What has no line break yet is still being written.
        .map((line) => JSON.parse(line))
    : [];
}
const vendorRan = () => vendorCalls().flatMap(({ method, text, model, effort }) => (method === "session/prompt" ? [[text, model, effort]] : []));
async function boot(...vendor: string[]): Promise<TestDaemon> {
  const env = {
    MONAD_APP_TEST: "1",
    MONAD_BACKEND_CMD: [process.execPath, FAKE_AGENT, `--log=${vendorLog()}`, ...vendor].join(" "),
    MONAD_IDLE_END_MS: "500",
  };
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
  return daemon;
}

/** monadd ends and starts again, with another vendor; the same phone at its new port. */
async function restart(phone: TestPhone, ...vendor: string[]): Promise<TestPhone> {
  await control(daemon as TestDaemon, "/v1/shutdown", "POST");
  await daemon?.proc.exited;
  await boot(...vendor);
  const appPort = () => (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  await waitFor(() => appPort() !== undefined, "the app listener");
  return phone.at(`http://127.0.0.1:${appPort()}`);
}

async function pairedPhone({ port, token }: TestDaemon): Promise<TestPhone> {
  const post = (path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/v1/app/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
  expect((await post("pairing")).status).toBe(409);
  const config = readAppConfig(join(home, "app.json"));
  writeAppConfig({ machineId: config?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  const opened = (await (await post("pairing")).json()) as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Phone", login: "phone-owner@example.com" });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  await phone.collect();
  expect((await post(`pairing/${opened.id}/confirm`, { digits: phone.digits() })).status).toBe(200);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

/** A plain chat, which has no project, after its first answer. */
async function chat(phone: TestPhone, body: { backend: string; model?: string; effort?: string }, text: string): Promise<string> {
  const start = { ...body, mode: "interactive", ownCopy: false, prompt: { id: "first", text } };
  const { status, json } = await phone.send("POST", "/app/v1/sessions", { body: start, nonce: await phone.challenge() });
  expect(status).toBe(200);
  expect(json).toMatchObject({ project: null, writable: true });
  await idle(phone, json.id);
  return json.id;
}
const idle = (phone: TestPhone, id: string) =>
  waitFor(async () => (await phone.send("GET", `/app/v1/sessions/${id}`)).json?.state === "idle", "the end of the turn", 60_000);
const say = (phone: TestPhone, id: string, promptId: string, text: string) =>
  phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: promptId, text } });
async function options(phone: TestPhone, id: string, change?: { model?: string; effort?: string }) {
  const target = `/app/v1/sessions/${id}/options`;
  const { status, json } = await (change ? phone.send("PUT", target, { body: change }) : phone.send("GET", target));
  expect(status).toBe(200);
  const { models, permissions: _permissions, backend, seesPictures, ...chosen } = SessionOptionsSchema.parse(json);
  expect(seesPictures).toBe(backend === "claude-acp" ? true : undefined);
  return { models: models.map((model) => model.id), ...chosen };
}

test("a chat with Claude: chosen while its process sleeps, kept over a restart, and again when the vendor drops the model", async () => {
  let phone = await pairedPhone(await boot());
  const id = await chat(phone, { backend: "claude-acp", model: "opus", effort: "high" }, "one");
  const all = ["default", "opus", "sonnet", "haiku"];
  expect(await options(phone, id)).toEqual({ models: all, model: "opus", effort: "high" });

  // No turn for half a second: the vendor's process ends, and a change does not start it.
  const [first] = vendorCalls().filter(({ method }) => method === "session/prompt");
  await waitFor(() => !alive(first?.pid as number), "the idle end", 60_000);
  const before = vendorCalls().filter(({ method }) => method.startsWith("session/")).length;
  expect(await options(phone, id, { model: "sonnet" })).toEqual({ models: all, model: "sonnet" });
  expect(vendorCalls().filter(({ method }) => method.startsWith("session/"))).toHaveLength(before);
  await say(phone, id, "second", "two");
  await waitFor(() => vendorRan().length === 2, "the second message", 60_000);
  await idle(phone, id);
  // By now the efforts of this model are known.
  expect(await options(phone, id, { effort: "low" })).toEqual({ models: all, model: "sonnet", effort: "low" });

  phone = await restart(phone);
  expect(await options(phone, id)).toEqual({ models: all, model: "sonnet", effort: "low" });
  await say(phone, id, "third", "three");
  await waitFor(() => vendorRan().length === 3, "the message after the restart", 60_000);
  await idle(phone, id);

  phone = await restart(phone, "--drop-model=sonnet");
  await say(phone, id, "fourth", "four");
  const queue = async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
  await waitFor(async () => (await queue()).held, "the refusal", 60_000);
  expect((await queue()).prompts).toMatchObject([{ id: "fourth", text: "four" }]);
  // The vendor said what it offers now as it refused.
  expect(await options(phone, id)).toEqual({ models: ["default", "opus", "haiku"], model: "sonnet", effort: "low" });
  // In a chat's folder nothing else can have taken it away, so nobody is offered it for a start either.
  const { models } = (await phone.machine()).json.backends[0];
  expect(models.map((model: { id: string }) => model.id)).toEqual(["default", "opus", "haiku"]);
  expect(await options(phone, id, { model: "opus", effort: "low" })).toMatchObject({ model: "opus", effort: "low" });
  await waitFor(() => vendorRan().length === 4, "the message that waited", 60_000);
  await idle(phone, id);
  expect(vendorRan()).toEqual([
    ["one", "opus", "high"],
    ["two", "sonnet", "default"],
    ["three", "sonnet", "low"],
    ["four", "opus", "low"],
  ]);
});

test("a chat with ultracode: started with it, after a restart, and off with another effort", async () => {
  // The person has it on in Claude Code's own settings, so each of its processes begins with it.
  let phone = await pairedPhone(await boot("--ultracode=on"));
  const id = await chat(phone, { backend: "claude-acp", model: "opus", effort: ULTRACODE }, "one");
  const efforts = ["default", "low", "medium", "high", "xhigh", ULTRACODE];
  const effortsOf = (models: Array<{ id: string; efforts?: string[] }>) => models.find((model) => model.id === "opus")?.efforts;
  expect(effortsOf((await phone.machine()).json.backends[0].models)).toEqual(efforts);
  const answer = SessionOptionsSchema.parse((await phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
  expect([answer.effort, effortsOf(answer.models)]).toEqual([ULTRACODE, efforts]);

  phone = await restart(phone, "--ultracode=off");
  await say(phone, id, "second", "two");
  await waitFor(() => vendorRan().length === 2, "the second message", 60_000);
  await idle(phone, id);
  phone = await restart(phone, "--ultracode=on");
  expect(await options(phone, id, { effort: "low" })).toMatchObject({ model: "opus", effort: "low" });
  await say(phone, id, "third", "three");
  await waitFor(() => vendorRan().length === 3, "the third message", 60_000);
  await idle(phone, id);
  expect(vendorCalls().flatMap(({ method, text, effort, ultracode }) => (method === "session/prompt" ? [[text, effort, ultracode]] : []))).toEqual([
    ["one", "xhigh", "on"],
    ["two", "xhigh", "on"],
    ["three", "low", "off"],
  ]);
});

test("a model that has no effort any more: the message waits, and naming the model sends it", async () => {
  const phone = await pairedPhone(await boot());
  const id = await chat(phone, { backend: "claude-acp", model: "opus", effort: "high" }, "one");
  const effortsOf = async (model: string) => {
    const { json } = await phone.send("GET", `/app/v1/sessions/${id}/options`);
    return SessionOptionsSchema.parse(json).models.find((choice) => choice.id === model)?.efforts;
  };
  expect(await effortsOf("opus")).toContain("high");
  // The vendor says so in this turn.
  await say(phone, id, "second", "fake-agent:drop-effort");
  await waitFor(() => vendorRan().length === 2, "the second message", 60_000);
  await idle(phone, id);
  await say(phone, id, "third", "three");
  const queue = async () => (await phone.send("GET", `/app/v1/sessions/${id}/queue`)).json;
  await waitFor(async () => (await queue()).held, "the refusal", 60_000);
  const { events } = (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end`)).json;
  expect(events.at(-1)?.payload).toEqual({
    message: 'the vendor does not offer effort "high" (offered: none). The message waits: choose another effort or a model, and it is sent.',
    refused: "effort",
    promptId: "third",
    waits: "choice",
    notSent: events.findLast((event: { kind: string }) => event.kind === "prompt").seq,
    becomes: "waits",
  });
  // No effort is offered any more, so none can be chosen that would be refused again.
  expect(await effortsOf("opus")).toEqual([]);
  for (const effort of ["low", "default"]) {
    const { status, json } = await phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { effort } });
    expect([status, json.error.code]).toEqual([400, "effort_unavailable"]);
  }
  expect(await options(phone, id, { model: "opus" })).toEqual({ models: ["default", "opus", "sonnet", "haiku"], model: "opus" });
  await waitFor(() => vendorRan().length === 3, "the message that waited", 60_000);
  expect(vendorRan().at(-1)?.slice(0, 2)).toEqual(["three", "opus"]);
  await idle(phone, id);
});

test("a folder's own settings decide what its sessions can run on, and nobody else's", async () => {
  const running = await boot();
  const phone = await pairedPhone(running);
  const all = ["default", "opus", "sonnet", "haiku"];
  const id = await chat(phone, { backend: "claude-acp", model: "opus" }, "one");
  // Of such a folder, Claude Code offers only what its settings leave.
  const folder = join(root, "small");
  mkdirSync(join(folder, ".claude"), { recursive: true });
  execFileSync("git", ["init", "-q", folder]);
  writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ availableModels: ["haiku"] }));
  const registered = await fetch(`http://127.0.0.1:${running.port}/v1/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${running.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: folder }),
  });
  const { project } = (await registered.json()) as { project: { id: string } };
  const start = async (promptId: string, model: string) => {
    const body = { projectId: project.id, backend: "claude-acp", model, mode: "interactive", ownCopy: false, prompt: { id: promptId, text: promptId } };
    return await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  };
  const small = (await start("two", "haiku")).json.id as string;
  await idle(phone, small);

  expect(await options(phone, small)).toEqual({ models: ["default", "haiku"], model: "haiku" });
  expect(await options(phone, id)).toEqual({ models: all, model: "opus" });
  const offered = async () => (await phone.machine()).json.backends[0].models.map((model: { id: string }) => model.id);
  expect(await offered()).toEqual(all);
  const refused = await phone.send("PUT", `/app/v1/sessions/${small}/options`, { body: { model: "sonnet" } });
  expect([refused.status, refused.json.error.code]).toEqual([400, "model_unavailable"]);
  // The list for starts knows no folder, so there the vendor itself says no.
  const start400 = await start("three", "opus");
  expect([start400.status, start400.json.error.code]).toEqual([400, "model_unavailable"]);

  // The chat has them all still, and what is known of a model's efforts is known everywhere.
  expect(await options(phone, id, { model: "sonnet" })).toEqual({ models: all, model: "sonnet" });
  await say(phone, id, "second", "four");
  await waitFor(() => vendorRan().length === 3, "the chat's next message", 60_000);
  await idle(phone, id);
  expect(vendorRan().map(([text, model]) => [text, model])).toEqual([
    ["one", "opus"],
    ["two", "haiku"],
    ["four", "sonnet"],
  ]);
  const { models } = (await phone.send("GET", `/app/v1/sessions/${id}/options`)).json;
  expect(models.find((model: { id: string }) => model.id === "haiku").efforts).toEqual(["default"]);
});

test("a chat with monad's own loop: the next model has the whole conversation, also after a restart", async () => {
  let phone = await pairedPhone(await boot());
  const id = await chat(phone, { backend: "native:openai-compatible/qwen", model: "qwen" }, "one");
  expect(await options(phone, id)).toEqual({ models: ["qwen", "llama"], model: "qwen" });
  expect(await options(phone, id, { model: "llama" })).toEqual({ models: ["qwen", "llama"], model: "llama" });
  await say(phone, id, "second", "two");
  await waitFor(() => fake.requests.length === 2, "the second message", 60_000);
  await idle(phone, id);
  phone = await restart(phone);
  expect((await phone.send("GET", `/app/v1/sessions/${id}`)).json).toMatchObject({ backend: "native:openai-compatible/llama", model: "llama" });
  await say(phone, id, "third", "three");
  await waitFor(() => fake.requests.length === 3, "the message after the restart", 60_000);
  await idle(phone, id);

  const asked = fake.requests.map(({ model, messages }) => [model, messages.filter(({ role }) => role !== "system").map(({ content }) => content)]);
  expect(asked).toEqual([
    ["qwen", ["one"]],
    ["llama", ["one", "echo: one", "two"]],
    ["llama", ["one", "echo: one", "two", "echo: two", "three"]],
  ]);
  // Claude's program was asked whether it is signed in, and for no session.
  expect(vendorCalls().filter(({ method }) => method.startsWith("session/"))).toEqual([]);
});
