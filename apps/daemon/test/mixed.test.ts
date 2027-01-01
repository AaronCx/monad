import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { throws } from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createMixedResolver } from "@aaroncx/backends/native";
import { loadProvidersConfig } from "../../../packages/backends/src/native/provider.ts";
import { DeviceStore, MixedSessions, Projects, SessionManager, SessionStore } from "@aaroncx/engine";
import {
  MIXED_STREAM_TYPE,
  MixedCatalogSchema,
  MixedHostPageSchema,
  type MixedPreview,
  type MixedTurnRequest,
  type MixedTurnResult,
  MixedTurnStreamLineSchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeLmStudio } from "../../../packages/backends/test/fixtures/fake-servers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { createControlHandler } from "../src/control.ts";
import { bootDaemon, DAEMON_MAIN, endDaemon, waitFor } from "./helpers.ts";

const GATEWAY_KEY = "synthetic-gateway-key";
const HOSTED_KEY = "synthetic-hosted-key";
const DRAFT = "A reversible plan: start with step A.";
const LOCAL = "http://127.0.0.1:1/v1";
const FLEET = "http://127.0.0.1:2/v1";
const FLEET_MODEL = "fleet-exact-fixture";
const GATEWAY_MODEL = "gateway-fixture";
const GATEWAY = "https://gateway.example/v1";
const MODEL_OPTIONS = { store: false, metadata: { purpose: "fixture" } };

interface ModelRequest {
  url: string;
  headers: Headers;
  authorization: string | null;
  body: Record<string, unknown>;
}

let dir: string;
let store: SessionStore;
let primaryStore: SessionStore;
let projects: Projects;
let manager: SessionManager;
let sessions: MixedSessions;
let resolver: ReturnType<typeof createMixedResolver>;
let requests: ModelRequest[];
let closing: (() => Promise<void>) | undefined;
let handle: ReturnType<typeof createControlHandler>;
/** How many turns ran as each began. */
let began: number[];
let reply: (request: ModelRequest, signal?: AbortSignal | null) => Response | Promise<Response>;

function result(text: string, finishReason = "stop", usage: unknown = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }) {
  return Response.json({
    id: "fixture-response",
    model: "fixture",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason }],
    usage,
  });
}

const fetchFixture = (async (input: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  const request = {
    url: String(input),
    headers,
    authorization: headers.get("authorization"),
    body: JSON.parse(String(init?.body)),
  };
  requests.push(request);
  return await reply(request, init?.signal);
}) as typeof fetch;

function writeConfig(config: object): void {
  writeFileSync(join(dir, "providers.json"), JSON.stringify(config), { mode: 0o600 });
}

function configure(gateway = GATEWAY, useHostedKey = true): void {
  writeConfig({
    providers: {
      "openai-compatible": { baseURL: gateway, apiKey: GATEWAY_KEY },
      openai: useHostedKey ? { apiKey: HOSTED_KEY } : {},
    },
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      hosted: "native:openai/hosted-fixture",
      fleet: `native:openai-compatible/${FLEET_MODEL}@${FLEET}`,
      gateway: `native:openai-compatible/${GATEWAY_MODEL}`,
    },
    models: { "openai/hosted-fixture": { providerOptions: MODEL_OPTIONS } },
  });
}

function open() {
  resolver = createMixedResolver({ MONAD_HOME: dir }, fetchFixture);
  return new MixedSessions(store, resolver, { projects, onTurn: () => began.push(sessions.turns) });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-mixed-test-"));
  configure();
  primaryStore = new SessionStore({ dbPath: ":memory:" });
  projects = new Projects(primaryStore, { home: dir, env: { MONAD_HOME: join(dir, "state") } });
  manager = new SessionManager({ store: primaryStore, createBackend: () => { throw new Error("unexpected primary backend"); } });
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  requests = [];
  began = [];
  closing = undefined;
  reply = () => result(DRAFT);
  sessions = open();
  handle = createControlHandler({
    manager, mixed: () => sessions, mixedTurns: () => sessions.turns, mixedDestinations: () => resolver.list(), mixedUnavailable: () => resolver.unavailable(), version: "test", startedAt: new Date(), requestShutdown: () => {},
  });
});

afterEach(async () => {
  await closing?.();
  await sessions.shutdown();
  store.close();
  primaryStore.close();
  await removeDir(dir);
});

/** Run the real control handler in process with request and response stream doubles. No sockets. */
function control(method: string, url: string, body?: unknown, receipts?: string[]): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url, headers: receipts ? { accept: MIXED_STREAM_TYPE } : {},
    });
    let status = 0;
    const response = {
      setHeader() {},
      writeHead(code: number) { status = code; },
      write(data: string) { receipts?.push(data); },
      end(data: string) { resolve({ status, body: JSON.parse(data) }); },
    };
    handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  });
}

async function start(): Promise<string> {
  const response = await control("POST", "/v1/mixed");
  expect(response.status).toBe(201);
  return response.body.id;
}

async function turn(id: string, input: MixedTurnRequest) {
  const path = `/v1/mixed/${id}`;
  if (input.shareTurn === undefined) {
    return control("POST", `${path}/turn`, input);
  }
  const prepared = await control("POST", `${path}/prepare`, input);
  return prepared.status === 200
    ? control("POST", `${path}/turn`, { ...input, approval: prepared.body.approval })
    : prepared;
}

const draft = { destination: "local", role: "drafter", text: "Draft a plan." };
const review = { destination: "hosted", role: "reviewer", text: "Review the draft." };
const paired = (id: string) => ({ id, isCurrent: () => true });

function approve(preview: MixedPreview) {
  return { confirmation: preview.confirmation, previewSha256: sha256Hex(JSON.stringify(preview)) };
}

function sent(request: ModelRequest): unknown {
  const messages = request.body.messages as Array<{ role: string; content: string }>;
  expect(messages).toHaveLength(1);
  expect(messages[0]?.role).toBe("user");
  expect(request.body.tools).toBeUndefined();
  expect(request.body.providerOptions).toBeUndefined();
  return JSON.parse(messages[0]!.content);
}

test("a turn sends the options its model is configured with, whatever the provider", async () => {
  const privacy = { store: false, provider: { data_collection: "deny", allow_fallbacks: false } };
  writeConfig({
    providers: {
      "openai-compatible": { baseURL: GATEWAY, apiKey: GATEWAY_KEY },
      openai: { apiKey: HOSTED_KEY },
      anthropic: { apiKey: HOSTED_KEY },
    },
    mixedModels: {
      gateway: `native:openai-compatible/${GATEWAY_MODEL}`,
      hosted: "native:openai/hosted-fixture",
      critic: "native:anthropic/claude-fixture",
      plain: `native:openai-compatible/local-fixture@${LOCAL}`,
    },
    models: {
      [`openai-compatible/${GATEWAY_MODEL}`]: { providerOptions: privacy },
      "openai/hosted-fixture": { providerOptions: { store: false, serviceTier: "default" } },
      "anthropic/claude-fixture": { providerOptions: { inferenceGeo: "us", metadata: { userId: "fixture-user" } } },
    },
  });
  const id = await start();
  for (const destination of ["gateway", "hosted", "critic", "plain"]) await turn(id, { ...draft, destination });
  const own = ["model", "max_tokens", "messages"];
  const options = requests.map(({ body }) => Object.fromEntries(Object.entries(body).filter(([name]) => !own.includes(name))));
  expect(options).toEqual([
    privacy,
    { store: false, service_tier: "default" },
    { inference_geo: "us", metadata: { user_id: "fixture-user" } },
    {},
  ]);
  expect(requests.map(({ body }) => body.model)).toEqual([GATEWAY_MODEL, "hosted-fixture", "claude-fixture", "local-fixture"]);
});

test.each([
  "models", "fallbacks", "context_window_fallbacks", "content_policy_fallbacks", "route", "preset",
  "mcpServers", "container", "plugins", "web_search_options",
  "thread", "previous_response_id", "conversation",
])(
  "an alias whose options could bring in %s is not offered, and an ordinary session keeps them",
  async (name) => {
    writeConfig({
      mixedModels: {
        chosen: `native:openai-compatible/${FLEET_MODEL}@${FLEET}`,
        local: `native:openai-compatible/local-fixture@${LOCAL}`,
      },
      models: { [`openai-compatible/${FLEET_MODEL}`]: { providerOptions: { [name]: ["another-model"] } } },
    });
    const id = await start();
    expect((await turn(id, { ...draft, destination: "chosen" })).status).toBe(503);
    expect(resolver.list().map((destination) => destination.name)).toEqual(["local"]);
    expect(requests).toHaveLength(0);
    expect(loadProvidersConfig({ MONAD_HOME: dir }).models).toBeDefined();
  },
);

test("an alias whose provider would leave out one of its options is not offered, and the reason has the names it takes", async () => {
  const models = {
    "openai/gateway": { store: false, provider: { data_collection: "deny" } },
    "openai/wire": { service_tier: "flex" },
    "openai/fine": { store: false, serviceTier: "flex" },
    "anthropic/wire": { inference_geo: "us" },
    "anthropic/fine": { inferenceGeo: "us" },
  };
  writeConfig({
    providers: { openai: { apiKey: HOSTED_KEY, baseURL: GATEWAY }, anthropic: { apiKey: HOSTED_KEY } },
    mixedModels: Object.fromEntries(Object.keys(models).map((id) => [id.replace("/", "-"), `native:${id}`])),
    models: Object.fromEntries(Object.entries(models).map(([id, providerOptions]) => [id, { providerOptions }])),
  });
  expect(resolver.list().map(({ name }) => name)).toEqual(["openai-fine", "anthropic-fine"]);
  const reason = (provider: string, name: string) =>
    expect.stringMatching(new RegExp(`^the ${provider} provider leaves out 1 of its model's providerOptions: it takes only .*\\b${name}\\b`));
  expect(resolver.unavailable()).toEqual([
    { name: "openai-gateway", reason: reason("openai", "store") },
    { name: "openai-wire", reason: reason("openai", "serviceTier") },
    { name: "anthropic-wire", reason: reason("anthropic", "inferenceGeo") },
  ]);
  expect((await turn(await start(), { ...draft, destination: "anthropic-wire" })).status).toBe(503);
  expect(requests).toHaveLength(0);
});

test("an option that the chosen model does not take is a line in the log, without the text of the turn", async () => {
  writeConfig({
    providers: { openai: { apiKey: HOSTED_KEY } },
    mixedModels: { hosted: "native:openai/gpt-4o" },
    models: { "openai/gpt-4o": { providerOptions: { store: false, serviceTier: "flex" } } },
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = await start();
    expect((await turn(id, { ...draft, destination: "hosted" })).status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.service_tier).toBeUndefined();
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([expect.stringMatching(/^monad mixed: openai\/gpt-4o: .*serviceTier/)]);
    expect(lines.join()).not.toContain(draft.text);
  } finally {
    log.mockRestore();
  }
});

function registerProject() {
  const root = join(dir, "private-folder");
  mkdirSync(join(root, ".git"), { recursive: true });
  return projects.add(root, "Private project label");
}

test("a registered project survives switches and reopen without supplying a workspace or provider context", async () => {
  const { path, id: projectId, name } = registerProject();
  const route = "/v1/mixed/project";
  for (const body of [{}, { projectId: path }, { projectId, path }, { projectId, url: LOCAL }]) {
    expect((await control("POST", route, body)).status).toBe(400);
  }
  expect((await control("POST", "/v1/mixed", { projectId })).status).toBe(400);
  expect((await control("POST", route, { projectId: crypto.randomUUID() })).status).toBe(404);
  expect(store.list()).toEqual([]);
  const started = await control("POST", route, { projectId });
  expect(started.status).toBe(201);
  const { id } = started.body;
  expect(started.body).toEqual({ id, projectId });
  expect(store.get(id)).toMatchObject({ cwd: "", trust: "untrusted" });
  expect(primaryStore.get(id)).toBeUndefined();
  const first = await turn(id, draft);
  const shared = { ...review, shareTurn: first.body.turnId };
  const preview = sessions.preview(id, shared);
  expect(preview.outgoing).toEqual({ role: review.role, instruction: review.text, selectedContext: DRAFT });
  await sessions.confirm(id, preview.confirmation);
  await sessions.shutdown();
  store.close();
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  sessions = open();
  expect((await turn(id, draft)).status).toBe(200);
  const { session, events } = sessions.show(id);
  expect(session).toEqual({ id, status: "idle", project: { id: projectId, available: true, name } });
  expect(requests.map(sent)).toEqual([
    { role: draft.role, instruction: draft.text },
    { role: review.role, instruction: review.text, selectedContext: DRAFT },
    { role: draft.role, instruction: draft.text },
  ]);
  const wire = JSON.stringify([preview, events, requests.map(({ url, headers, body }) => [url, Array.from(headers), body])]);
  for (const privateValue of [path, projectId, name]) expect(wire.includes(privateValue)).toBe(false);
});

test("a removed registration stops new turns and even a same-tick re-add requires fresh consent", async () => {
  const { id: projectId, path, addedAt } = registerProject();
  const { id } = sessions.start(undefined, projectId);
  const { turnId } = await sessions.turn(id, draft);
  const input = { ...review, shareTurn: turnId };
  const { approval } = sessions.prepareShare(id, input);
  const { confirmation } = sessions.preview(id, input);
  expect(projects.add(path, "Updated label").addedAt).toBe(addedAt);
  expect(projects.remove(projectId)?.id).toBe(projectId);
  expect(sessions.show(id).session).toMatchObject({ project: { id: projectId, available: false } });
  expect(() => sessions.preview(id, draft)).toThrow("unavailable");
  expect(() => sessions.prepareShare(id, input)).toThrow("unavailable");
  expect((await turn(id, draft)).status).toBe(404);
  try {
    setSystemTime(new Date(addedAt));
    const again = projects.add(path);
    expect(again.id).toBe(projectId);
    expect(Date.parse(again.addedAt)).toBe(Date.parse(addedAt) + 1);
  } finally {
    setSystemTime();
  }
  await expect(sessions.confirm(id, confirmation)).rejects.toThrow("unavailable");
  await expect(sessions.turn(id, input, approval)).rejects.toThrow("unavailable");
  expect(requests).toHaveLength(1);
  expect(sessions.show(id).events).toHaveLength(3);
  const fresh = sessions.preview(id, input);
  await sessions.confirm(id, fresh.confirmation);
  expect(requests).toHaveLength(2);
});

test("losing a project between the durable claim and dispatch records a failure without a model call", async () => {
  const { id: projectId } = registerProject();
  const { id } = sessions.start(undefined, projectId);
  const running = sessions.turn(id, draft);
  projects.remove(projectId);
  await expect(running).rejects.toThrow("unavailable");
  const { events, session } = sessions.show(id);
  expect(session.status).toBe("idle");
  expect(events.map(({ kind }) => kind)).toEqual(["session_created", "prompt", "error"]);
  expect(requests).toHaveLength(0);
});

test("hosted, local, hosted review and back to local on one ID with only the selected answer shared", async () => {
  const id = await start();
  const primary = manager.createRecord({ cwd: dir });
  primaryStore.append(primary.id, "prompt", { prompt: [{ type: "text", text: "ordinary history marker" }] });
  reply = (request) => result(request.url.startsWith(LOCAL) ? DRAFT : "Hosted answer.");
  expect((await turn(id, { ...review, text: "first hosted prompt" })).status).toBe(200);
  const draftResult = await turn(id, draft);
  expect(draftResult.body).toMatchObject({
    destination: "local", role: "drafter", text: DRAFT, usage: { inputTokens: 5, outputTokens: 7 },
  });
  const reviewResult = await turn(id, { ...review, shareTurn: draftResult.body.turnId });
  expect(reviewResult.status).toBe(200);
  expect(reviewResult.body).toMatchObject({
    destination: "hosted", role: "reviewer", backend: "native:openai/hosted-fixture", text: "Hosted answer.",
  });
  expect((await turn(id, { ...draft, text: "Return to local." })).status).toBe(200);

  expect(requests.map(({ url }) => url)).toEqual([
    "https://api.openai.com/v1/chat/completions",
    `${LOCAL}/chat/completions`,
    "https://api.openai.com/v1/chat/completions",
    `${LOCAL}/chat/completions`,
  ]);
  expect(requests.map(sent)).toEqual([
    { role: "reviewer", instruction: "first hosted prompt" },
    { role: "drafter", instruction: draft.text },
    { role: "reviewer", instruction: review.text, selectedContext: DRAFT },
    { role: "drafter", instruction: "Return to local." },
  ]);
  expect(requests[1]?.authorization).toBeNull();
  expect(requests[2]?.authorization).toBe(`Bearer ${HOSTED_KEY}`);
  const transcript = (await control("GET", `/v1/mixed/${id}`)).body;
  expect(transcript.session).toEqual({ id, status: "idle" });
  expect(transcript.events.map((event: { kind: string }) => event.kind)).toEqual([
    "session_created", "prompt", "turn_ended", "prompt", "turn_ended", "prompt", "turn_ended", "prompt", "turn_ended",
  ]);
  expect(transcript.events[5].payload._meta["monad.mixed"].shareTurn).toBe(draftResult.body.turnId);
  expect((await control("GET", "/v1/sessions")).body.sessions.map((record: { id: string }) => record.id)).toEqual([primary.id]);
  expect((await control("GET", `/v1/mixed/${primary.id}`)).status).toBe(404);
  expect(manager.get(id)).toBeUndefined();
});

test.each([draft, review])("missing or invalid token counts never hide a successful $destination answer", async (input) => {
  const id = await start();
  for (const [usage, expected] of [
    [{ total_tokens: 12 }, undefined],
    [{ prompt_tokens: null, completion_tokens: 4 }, { outputTokens: 4 }],
    [{ prompt_tokens: 0, completion_tokens: null }, { inputTokens: 0 }],
    [{ prompt_tokens: -1, completion_tokens: 2.5 }, undefined],
    [{ prompt_tokens: 8, completion_tokens: Number.MAX_SAFE_INTEGER + 1 }, { inputTokens: 8 }],
    [{ prompt_tokens: 1, completion_tokens: 0, detail: "opaque usage metadata" }, { inputTokens: 1, outputTokens: 0 }],
    [{ prompt_tokens: "unknown", completion_tokens: 4 }, { outputTokens: 4 }],
    [{ prompt_tokens: 3, completion_tokens: {}, total_tokens: "none" }, { inputTokens: 3 }],
    [{ prompt_tokens: 6, completion_tokens_details: { reasoning_tokens: "unknown" } }, { inputTokens: 6 }],
    ["not reported", undefined],
  ] as const) {
    reply = () => result(DRAFT, "stop", usage);
    const { body } = await control("POST", `/v1/mixed/${id}/turn`, input, []);
    expect(MixedTurnStreamLineSchema.safeParse(body).success).toBe(true);
    expect(body.type).toBe("result");
    expect(body.result.text).toBe(DRAFT);
    expect(body.result.usage).toEqual(expected);
    const saved = sessions.show(id).events.at(-1)?.payload as MixedTurnResult;
    expect(saved.text).toBe(DRAFT);
    expect(saved.usage).toEqual(expected);
  }
  expect(requests).toHaveLength(10);
});

test("an unusable chat answer still fails when its usage is malformed", async () => {
  const id = await start();
  for (const [message, reason] of [
    [{ role: "assistant", content: { text: "wrong content shape" } }, "the endpoint's answer could not be read"],
    [{ role: "assistant", content: "a proposed action", tool_calls: [
      { id: "fixture", type: "function", function: { name: "unavailable", arguments: "{}" } },
    ] }, "the model did not answer with text alone"],
  ] as const) {
    reply = () => Response.json({
      id: "fixture", choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: { prompt_tokens: "unknown", completion_tokens: 2 },
    });
    const { body } = await control("POST", `/v1/mixed/${id}/turn`, draft, []);
    expect(body).toEqual({ type: "error", status: 502, reason });
    expect(sessions.show(id).events.at(-1)?.kind).toBe("error");
  }
  expect(requests).toHaveLength(2);
});

test("a failed turn says why in monad's own words, in the reply and on the record", async () => {
  const secret = "private words of the endpoint";
  const cases: Array<[() => Response | Promise<Response>, string]> = [
    [() => new Response(secret, { status: 401 }), "the endpoint refused the credentials (HTTP 401)"],
    [() => new Response(secret, { status: 403 }), "the endpoint refused the credentials (HTTP 403)"],
    [() => new Response(secret, { status: 500 }), "the endpoint answered HTTP 500"],
    [() => new Response(secret), "the endpoint's answer could not be read"],
    [() => result("  "), "the model answered without any text"],
    [() => result("", "length"), "the model used its limit of 2048 output tokens before it wrote any text"],
    [() => result("half", "content_filter"), "the provider or its model refused to answer"],
    [() => result("x".repeat(24_001)), "the answer is longer than 24000 characters"],
    [() => result("x".repeat(1024 * 1024)), "the endpoint sent more than 1 MiB"],
  ];
  const id = await start();
  for (const [answer, reason] of cases) {
    reply = answer;
    const error = `mixed destination failed: ${reason}`;
    expect(await turn(id, draft)).toEqual({ status: 502, body: { error } });
    expect(sessions.show(id).events.at(-1)).toMatchObject({ kind: "error", payload: { message: error } });
  }
  expect(JSON.stringify(sessions.show(id))).not.toContain(secret);
  expect(requests).toHaveLength(cases.length);
  writeConfig({
    providers: { openai: { apiKey: HOSTED_KEY } },
    mixedModels: { hosted: "native:openai/hosted-fixture" },
    models: { "openai/hosted-fixture": { providerOptions: { serviceTier: "fixture" } } },
  });
  sessions = open();
  expect((await turn(id, review)).body.error).toBe("mixed destination failed: the provider does not take the providerOptions of this model");
  expect(requests).toHaveLength(cases.length);
});

test.each([
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "the endpoint's certificate is not trusted (DEPTH_ZERO_SELF_SIGNED_CERT)"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "the endpoint's certificate is not trusted (ERR_TLS_CERT_ALTNAME_INVALID)"],
  ["ENETUNREACH", "the call failed for a reason that monad does not know (ENETUNREACH)"],
  ["private words", "the call failed for a reason that monad does not know"],
  [undefined, "the call failed for a reason that monad does not know"],
])("a call that fails with the code %s says so, without the error's own words", async (code, reason) => {
  reply = () => { throw Object.assign(new Error("private words"), { code }); };
  const id = await start();
  const error = `mixed destination failed: ${reason}`;
  expect(await turn(id, draft)).toEqual({ status: 502, body: { error } });
  const { kind, payload } = sessions.show(id).events.at(-1)!;
  expect({ kind, payload }).toEqual({ kind: "error", payload: { message: error, _meta: expect.any(Object) } });
  expect(requests).toHaveLength(1);
});

test("a destination that breaks in a way of its own is a failure too, without the error's words", async () => {
  const info = { name: "local", model: "m", backend: "native:openai-compatible/m", transport: "loopback" as const };
  const broken = () => ({ info, prepare: () => () => Promise.reject(new Error("private words")) });
  sessions = new MixedSessions(store, Object.assign(broken, { list: () => [info] }));
  const id = await start();
  await expect(sessions.turn(id, draft)).rejects.toThrow("mixed destination failed");
  const { kind, payload } = sessions.show(id).events.at(-1)!;
  expect({ kind, payload }).toEqual({ kind: "error", payload: { message: "mixed destination failed", _meta: expect.any(Object) } });
});

test("a turn ends when its time is over, and says so", async () => {
  const never = Promise.withResolvers<Response>();
  const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => never.promise });
  try {
    writeConfig({ mixedModels: { local: `native:openai-compatible/m@http://127.0.0.1:${silent.port}/v1` } });
    sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }, undefined, 200));
    const id = await start();
    const error = "mixed destination failed: no answer within 0.2 seconds";
    expect(await turn(id, draft)).toEqual({ status: 502, body: { error } });
    expect(sessions.show(id).session.status).toBe("idle");
  } finally {
    never.resolve(new Response("late")); // On Bun 1.3.10 a server with an open request never stops.
    await silent.stop(true);
  }
});

test("an endpoint that nobody serves, and one that redirects, are told apart", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect("http://127.0.0.1:1/", 307) });
  const model = `native:openai-compatible/m@http://127.0.0.1:${server.port}/v1`;
  writeConfig({ mixedModels: { local: model } });
  sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }));
  const id = await start();
  expect((await turn(id, draft)).body.error).toEndWith(": the endpoint answered with a redirect, which monad never follows");
  await server.stop(true);
  expect((await turn(id, draft)).body.error).toEndWith(": the endpoint could not be reached");
});

test("a turn asks for the output tokens its model is configured with, and for 2,048 without", async () => {
  writeConfig({
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      long: `native:openai-compatible/long-fixture@${LOCAL}`,
      small: `native:openai-compatible/small-fixture@${LOCAL}`,
    },
    models: {
      "openai-compatible/long-fixture": { maxOutputTokens: 6000 },
      "openai-compatible/small-fixture": { contextWindow: 1000 },
    },
  });
  const id = await start();
  for (const destination of ["local", "long", "small"]) await turn(id, { ...draft, destination });
  expect(requests.map(({ body }) => body.max_tokens)).toEqual([2048, 6000, 500]);
});

test("a placeholder key that is an ordinary word blocks and hides nothing, and a real one still does", async () => {
  for (const word of ["ollama", "EMPTY", "Placeholder", "not-needed", "x"]) {
    writeConfig({
      providers: { "openai-compatible": { baseURL: LOCAL, apiKey: word }, openai: { apiKey: HOSTED_KEY } },
      mixedModels: { [word]: "native:openai-compatible/local-fixture" },
    });
    sessions = open();
    const id = await start();
    const text = `How do I start ${word}?`;
    reply = () => result(`Run ${word} serve, not ${HOSTED_KEY}.`);
    const answer = await turn(id, { destination: word, role: word, text });
    expect(answer.body.text).toBe(`Run ${word} serve, not [redacted].`);
    expect(sent(requests.at(-1)!)).toEqual({ role: word, instruction: text });
    expect(requests.at(-1)?.authorization).toBe(`Bearer ${word}`);
    expect((await turn(id, { ...draft, destination: word, text: HOSTED_KEY })).status).toBe(400);
  }
  for (const key of ["zx17", "aBcDefGh", "pass1234", "correcthorsebatterystaple", "sk-hgfdkjtrewq"]) {
    writeConfig({
      providers: { "openai-compatible": { baseURL: LOCAL, apiKey: key } },
      mixedModels: { local: "native:openai-compatible/local-fixture" },
    });
    sessions = open();
    expect((await turn(await start(), { ...draft, text: `Use ${key}.` })).body.error).toBe("mixed input contains a configured API key");
  }
});

test.each([
  ["openai-compatible", { baseURL: GATEWAY }],
  ["openai", {}], // The vendor's own address.
  ["anthropic", { baseURL: GATEWAY }],
])("a key of %s that goes to another machine is a secret also when it looks like a word", async (provider, entry) => {
  const key = "qwzxvkjhpltrnm";
  writeConfig({
    providers: { [provider]: { ...entry, apiKey: key } },
    mixedModels: { local: `native:openai-compatible/local-fixture@${LOCAL}`, [key]: `native:openai-compatible/other@${LOCAL}` },
  });
  sessions = open();
  const id = await start();
  expect((await turn(id, { ...draft, text: `Use ${key}.` })).body.error).toBe("mixed input contains a configured API key");
  reply = () => result(`Use ${key}.`);
  expect((await turn(id, draft)).body.text).toBe("Use [redacted].");
  expect(resolver.unavailable()).toEqual([{ name: undefined, reason: "it holds a configured API key" }]);
  expect(requests).toHaveLength(1);
});

test("a key in the place of a model's name, or of a destination's, reaches no list, also when nobody configured it", () => {
  const made = ["sk-", "aB3dE5fG7hJ9", "kL1mN3pQ5rS7"].join("");
  const own = "0a1b2c3d".repeat(4);
  writeConfig({
    providers: { "openai-compatible": { baseURL: LOCAL, apiKey: own } },
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      helper: `native:openai-compatible/${made}@${LOCAL}`,
      [made]: `native:openai-compatible/other@${LOCAL}`,
      // Written so that it is not the same text.
      hidden: `native:openai-compatible/0%61${own.slice(2)}@${LOCAL}`,
    },
  });
  expect(resolver.list().map(({ name }) => name)).toEqual(["local"]);
  const reason = "it, or its model's name, looks like an API key";
  expect(resolver.unavailable()).toEqual([{ name: "helper", reason }, { name: undefined, reason }, { name: "hidden", reason }]);
});

test("redaction cannot expand a successful answer beyond the preview and receipt limit", async () => {
  const short = "zx17";
  writeConfig({
    providers: { "openai-compatible": { baseURL: LOCAL, apiKey: short } },
    mixedModels: { local: "native:openai-compatible/local-fixture" },
  });
  const id = await start();
  reply = () => result(short.repeat(3100));
  const { body } = await control("POST", `/v1/mixed/${id}/turn`, draft, []);
  expect(body.type).toBe("error");
  expect(body.status).toBe(502);
  const log = sessions.show(id);
  expect(log.events.at(-1)?.kind).toBe("error");
  expect(JSON.stringify(log).includes(short)).toBe(false);
  expect(requests).toHaveLength(1);
});

test("the named Anthropic reviewer receives only the selected answer and local resumes without reasoning", async () => {
  const anthropicKey = "synthetic-anthropic-key";
  const model = "claude-exact-fixture";
  const reviewText = "The draft is ready.";
  const reasoning = "Anthropic thinking marker.";
  const earlierPrompt = "Earlier local instruction.";
  const earlierAnswer = "Earlier local answer.";
  const localPrompt = "Return to local.";
  writeConfig({
    providers: { anthropic: { apiKey: anthropicKey }, openai: { apiKey: HOSTED_KEY } },
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      critic: `native:anthropic/${model}`,
    },
  });
  const id = await start();
  reply = () => result(earlierAnswer);
  expect((await turn(id, { ...draft, text: earlierPrompt })).status).toBe(200);
  reply = () => result(DRAFT);
  const selected = await turn(id, draft);
  expect(selected.status).toBe(200);

  reply = () => Response.json({
    id: "fixture-anthropic-response",
    type: "message",
    role: "assistant",
    model,
    content: [
      { type: "thinking", thinking: reasoning, signature: "fixture-signature" },
      { type: "text", text: reviewText },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 11, output_tokens: 13 },
  });
  const reviewed = await turn(id, { ...review, destination: "critic", shareTurn: selected.body.turnId });
  const usage = { inputTokens: 11, outputTokens: 13 };
  expect(reviewed.status).toBe(200);
  expect(reviewed.body).toMatchObject({
    destination: "critic", role: review.role, backend: `native:anthropic/${model}`, text: reviewText, usage,
  });
  expect(sessions.show(id).events.at(-1)?.payload).toMatchObject({ text: reviewText, usage });

  reply = () => result(DRAFT);
  expect((await turn(id, { ...draft, text: localPrompt })).status).toBe(200);
  expect(requests).toHaveLength(4);
  const anthropic = requests[2]!;
  expect(anthropic.url).toBe("https://api.anthropic.com/v1/messages");
  expect(anthropic.headers.get("x-api-key") === anthropicKey).toBe(true);
  expect(anthropic.headers.has("authorization")).toBe(false);
  const wire = JSON.stringify([anthropic.url, [...anthropic.headers], anthropic.body]);
  expect(wire.includes(HOSTED_KEY)).toBe(false);
  expect(wire).not.toContain(earlierPrompt);
  expect(wire).not.toContain(earlierAnswer);
  expect(wire).not.toContain(draft.text);
  expect(anthropic.body.model).toBe(model);
  expect(anthropic.body.system).toBeUndefined();
  expect(anthropic.body.tools).toBeUndefined();
  expect(anthropic.body.messages).toEqual([{
    role: "user",
    content: [{
      type: "text",
      text: JSON.stringify({ role: review.role, instruction: review.text, selectedContext: DRAFT }),
    }],
  }]);
  const local = requests[3]!;
  expect(local.url).toBe(`${LOCAL}/chat/completions`);
  expect(sent(local)).toEqual({ role: draft.role, instruction: localPrompt });
  expect(JSON.stringify(local.body)).not.toContain(reasoning);
});

test("unknown destinations, endpoint injection, cross-session and unsuccessful references make no provider call", async () => {
  const id = await start();
  const other = await start();
  const complete = (await turn(id, draft)).body as MixedTurnResult;
  reply = () => result("Incomplete response.", "length");
  const truncated = (await turn(id, draft)).body as MixedTurnResult;
  reply = () => Response.json({ error: { message: "private provider failure body" } }, { status: 503 });
  expect(await turn(id, draft)).toEqual({ status: 502, body: { error: "mixed destination failed: the endpoint answered HTTP 503" } });
  const failed = sessions.show(id).events.at(-1)!;
  expect(JSON.stringify(failed)).not.toContain("private provider failure body");
  expect(requests).toHaveLength(3);

  expect((await turn(other, { ...review, shareTurn: complete.turnId })).status).toBe(400);
  for (const seq of [truncated.turnId, failed.seq, failed.seq - 1, failed.seq + 99]) {
    expect((await turn(id, { ...review, shareTurn: seq })).status).toBe(400);
  }
  expect((await turn(id, { ...review, destination: "unknown" })).status).toBe(400);
  expect((await turn(id, { ...review, destination: "https://other.example" })).status).toBe(400);
  expect((await turn(id, { ...review, endpoint: "https://other.example" } as MixedTurnRequest)).status).toBe(400);
  expect((await turn(id, { ...review, text: HOSTED_KEY })).status).toBe(400);
  expect((await turn(id, { ...review, shareTurn: complete.turnId, context: "also share this" })).status).toBe(400);
  expect(requests).toHaveLength(3);
});

test("a gateway is host-configured and a saved answer can be selected after reopening the database", async () => {
  const id = await start();
  const first = (await turn(id, draft)).body as MixedTurnResult;
  configure("https://different-gateway.example/v1");
  const viaGateway = { ...review, destination: "gateway", shareTurn: first.turnId };
  expect((await turn(id, viaGateway)).status).toBe(200);
  expect(requests[1]).toMatchObject({ url: `${GATEWAY}/chat/completions`, authorization: `Bearer ${GATEWAY_KEY}` });
  const stale = (await control("POST", `/v1/mixed/${id}/prepare`, viaGateway)).body.approval;
  expect(typeof stale).toBe("string");

  await sessions.shutdown();
  store.close();
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  sessions = open();
  sessions.recover();
  expect((await control("POST", `/v1/mixed/${id}/turn`, { ...viaGateway, approval: stale })).status).toBe(400);
  expect(requests).toHaveLength(2);
  expect((await turn(id, viaGateway)).status).toBe(200);
  expect(requests[2]?.url).toBe("https://different-gateway.example/v1/chat/completions");
  expect(requests[2]?.body.model).toBe(GATEWAY_MODEL);
  expect(sent(requests[2]!)).toEqual({ role: "reviewer", instruction: review.text, selectedContext: DRAFT });
  expect(sessions.show(id).session).toEqual({ id, status: "idle" });
});

test("cancellation retains the write claim until the first call settles and cancelled output is unshareable", async () => {
  const id = await start();
  const paused = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  let abort: AbortSignal | null | undefined;
  reply = (_request, signal) => {
    abort = signal;
    entered.resolve();
    return paused.promise;
  };
  closing = async () => { paused.resolve(result("late answer")); };
  const running = turn(id, draft);
  await entered.promise;

  const otherStore = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  const another = new MixedSessions(otherStore, createMixedResolver({ MONAD_HOME: dir }, fetchFixture), { pid: process.pid + 1 });
  try {
    expect((await turn(id, review)).status).toBe(409);
    await expect(another.turn(id, review)).rejects.toThrow("busy");
    expect(() => another.cancel(id)).toThrow("another runner");
    // `monad daemon install` asks this before it stops monadd.
    expect((await control("GET", "/v1/status")).body.mixedTurns).toBe(1);
    expect(began).toEqual([1]); // Said once it counts, so the computer does not fall asleep under it.
    expect((await control("POST", `/v1/mixed/${id}/cancel`)).status).toBe(200);
    expect(abort?.aborted).toBe(true);
    expect((await turn(id, review)).status).toBe(409);
    await expect(another.turn(id, review)).rejects.toThrow("busy");
    paused.resolve(result("late answer"));
    const complete = await running;
    expect((await control("GET", "/v1/status")).body.mixedTurns).toBe(0);
    expect(complete.body).toMatchObject({ stopReason: "cancelled" });
    expect(complete.body.text).toBeUndefined();
    expect((await turn(id, { ...review, shareTurn: complete.body.turnId })).status).toBe(400);
    expect(JSON.stringify(sessions.show(id))).not.toContain("late answer");
    expect(requests).toHaveLength(1);
  } finally {
    otherStore.close();
  }
});

test("a second handle in this process cannot recover a live claim", async () => {
  const id = await start();
  const paused = Promise.withResolvers<Response>();
  closing = async () => { paused.resolve(result("finish")); };
  reply = () => paused.promise;
  const running = turn(id, draft);
  await waitFor(() => requests.length === 1, "the held model call");
  const other = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  try {
    const reader = new MixedSessions(other, resolver);
    reader.recover();
    expect(reader.show(id).session.status).toBe("running");
    expect(() => reader.preview(id, review)).toThrow("busy");
    await expect(reader.turn(id, review)).rejects.toThrow("busy");
    expect(() => reader.cancel(id)).toThrow("another runner");
    expect(reader.show(id).events.map(({ kind }) => kind)).toEqual(["session_created", "prompt"]);
    paused.resolve(result("finished once"));
    expect((await running).body.text).toBe("finished once");
    expect(reader.show(id).session.status).toBe("idle");
    expect(requests).toHaveLength(1);
  } finally {
    other.close();
  }
});

test("a turn that runs in another process is read, never recovered, cancelled or doubled, and keeps its answer", async () => {
  const id = await start();
  // The claims of this process would hide the check of the other one's pid: a second Bun runs the turn.
  const other = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "-e", `
    import { MixedSessions, SessionStore } from "@aaroncx/engine";
    const store = new SessionStore({ dbPath: process.env.DB, mixed: true });
    const info = { name: "local", model: "m", backend: "native:openai-compatible/m", transport: "loopback" };
    const answer = async () => {
      console.log("sent");
      for await (const _ of process.stdin) break;
      return { stopReason: "end_turn", text: "from the other process" };
    };
    const sessions = new MixedSessions(store, Object.assign(() => ({ info, prepare: () => answer }), { list: () => [info] }));
    await sessions.turn(process.env.ID, { destination: "local", role: "drafter", text: "over there" });
    store.close();
    process.exit(0);
  `], {
    cwd: import.meta.dir,
    env: { ...process.env, DB: join(dir, "mixed.db"), ID: id, MONAD_HOME: dir },
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  try {
    const { value } = await other.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toStartWith("sent");
    sessions.recover();
    expect(sessions.show(id).session).toEqual({ id, status: "running" });
    expect(sessions.hostSessions().sessions).toMatchObject([{ id, status: "running" }]);
    expect((await turn(id, draft)).status).toBe(409);
    expect((await control("POST", `/v1/mixed/${id}/preview`, draft)).status).toBe(409);
    expect((await control("POST", `/v1/mixed/${id}/cancel`)).status).toBe(409);
    expect(sessions.show(id).events.map(({ kind }) => kind)).toEqual(["session_created", "prompt"]);
    expect(requests).toHaveLength(0);
    other.stdin.write("answer\n");
    await other.stdin.end();
    expect(await other.exited).toBe(0);
    const { session, events } = sessions.show(id);
    expect(session.status).toBe("idle");
    expect(events.at(-1)).toMatchObject({ kind: "turn_ended", payload: { text: "from the other process" } });
  } finally {
    other.kill("SIGKILL");
    await other.exited;
  }
}, 30_000);

test("every end of a turn names its own prompt", async () => {
  const id = await start();
  const paused = Promise.withResolvers<Response>();
  closing = async () => paused.resolve(result("late"));
  const answers = [() => result(DRAFT), () => result("half", "length"), () => new Response("", { status: 500 }), () => paused.promise];
  for (const [index, answer] of answers.entries()) {
    reply = answer;
    const running = turn(id, draft);
    if (index === answers.length - 1) {
      await waitFor(() => requests.length === answers.length, "the held call");
      sessions.cancel(id);
      paused.resolve(result("late"));
    }
    await running;
  }
  const ends = sessions.show(id).events.slice(1);
  expect(ends.map(({ kind }) => kind)).toEqual(["prompt", "turn_ended", "prompt", "turn_ended", "prompt", "error", "prompt", "turn_ended"]);
  for (let at = 0; at < ends.length; at += 2) {
    expect(ends[at + 1]?.payload).toMatchObject({ _meta: { "monad.mixed": { promptSeq: ends[at]?.seq } } });
  }
});

test("an answer is dropped when its prompt is no longer the last word of the log", async () => {
  const id = await start();
  const paused = Promise.withResolvers<Response>();
  closing = async () => paused.resolve(result("late"));
  reply = () => paused.promise;
  const running = sessions.turn(id, draft);
  await waitFor(() => requests.length === 1, "the held call");
  // As another daemon would that took the session over and gave it back.
  store.append(id, "mixed_cancelled", null);
  paused.resolve(result("an answer to nothing"));
  await expect(running).rejects.toThrow("ownership changed");
  expect(sessions.show(id).session.status).toBe("idle");
  const { events } = sessions.show(id);
  expect(events.map(({ kind }) => kind)).toEqual(["session_created", "prompt", "mixed_cancelled", "error"]);
  expect(JSON.stringify(events)).not.toContain("an answer to nothing");
});

test("the mixed database has no search index, and the ordinary one has", async () => {
  await sessions.turn(await start(), draft);
  const ordinary = join(dir, "ordinary.db");
  new SessionStore({ dbPath: ordinary }).close();
  const tables = (path: string) => {
    const db = new Database(path, { readonly: true });
    try {
      return db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name);
    } finally {
      db.close();
    }
  };
  const index = ["search_fts", "session_repos", "index_state"];
  expect(tables(ordinary)).toEqual(expect.arrayContaining(index));
  expect(tables(join(dir, "mixed.db")).filter((name) => index.includes(name) || name.startsWith("search"))).toEqual([]);
});

test.each(["show", "appEvents"] as const)("%s reads the status and turn events from one snapshot", async (method) => {
  const { id } = sessions.start("phone");
  const other = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  const reader = new MixedSessions(other, resolver);
  // A second handle claims the turn right before the first reads its events.
  let pending: Promise<MixedTurnResult> | undefined;
  const read = () => method === "show" ? reader.show(id) : reader.appEvents(id, "phone");
  const replay = other.replay.bind(other);
  const page = other.eventsBefore.bind(other);
  const log = spyOn(other, "replay").mockImplementation((...args) => {
    pending ??= sessions.turn(id, draft);
    return replay(...args);
  });
  const events = spyOn(other, "eventsBefore").mockImplementation((...args) => {
    pending ??= sessions.turn(id, draft);
    return page(...args);
  });
  try {
    const during = read();
    expect(pending !== undefined).toBe(true);
    expect(during.session.status).toBe(during.events.at(-1)?.kind === "prompt" ? "running" : "idle");
    await pending;
    const settled = read();
    expect(settled.session.status).toBe("idle");
    expect(settled.events.at(-1)?.kind).toBe("turn_ended");
    expect(requests).toHaveLength(1);
  } finally {
    log.mockRestore();
    events.mockRestore();
    await pending;
    other.close();
  }
});

test("an interrupted prompt stays attributed and unshareable without replay or copying its text", async () => {
  const id = await start();
  const { turnId } = await sessions.turn(id, draft);
  const meta = { destination: review.destination, role: review.role, backend: "native:openai/hosted-fixture", shareTurn: turnId };
  const prompt = store.append(id, "prompt", {
    sessionId: id, prompt: [{ type: "text", text: "private prompt marker" }],
    _meta: { "monad.mixed": { ...meta, unexpected: "private field marker" } },
  }, () => {
    expect(store.transitionTurn(id, null, process.pid)).toBe(true);
  });
  sessions.recover();
  sessions.recover();
  const { events, session } = sessions.show(id);
  expect(session.status).toBe("idle");
  expect(events.filter(({ kind }) => kind === "error")).toHaveLength(1);
  expect(events.at(-1)?.payload).toEqual({
    message: "mixed turn interrupted; the endpoint may have the text", _meta: { "monad.mixed": { ...meta, promptSeq: prompt.seq } },
  });
  expect(() => sessions.preview(id, { ...review, shareTurn: events.at(-1)!.seq })).toThrow("successful answer");
  expect(requests).toHaveLength(1);
});

test("a stale or malformed targeted stop never cancels a later turn or invalidates a pending preview", async () => {
  const id = await start();
  const url = `/v1/mixed/${id}`;
  const stop = (body?: unknown) => control("POST", `${url}/cancel-turn`, body);
  await sessions.turn(id, draft);
  const stale = sessions.show(id).events.find(({ kind }) => kind === "prompt")!.seq;
  const preview = sessions.preview(id, review);
  expect((await stop({ promptSeq: stale })).status).toBe(409);
  const paused = Promise.withResolvers<Response>();
  closing = async () => { paused.resolve(result("finish")); };
  let abort: AbortSignal | null | undefined;
  reply = (_, signal) => { abort = signal; return paused.promise; };
  const running = control("POST", `${url}/confirm`, { confirmation: preview.confirmation });
  await waitFor(() => requests.length === 2, "the new prompt");
  const { session, events } = (await control("GET", url)).body;
  const promptSeq = events.at(-1).seq;
  expect(session.activePrompt).toBe(promptSeq);
  expect(promptSeq).toBeGreaterThan(stale);
  for (const body of [undefined, null, {}, { promptSeq: 0 }, { promptSeq, unknown: 1 }, { promptSeq: String(promptSeq) }]) {
    expect((await stop(body)).status).toBe(400);
  }
  expect((await control("POST", `${url}/cancel`, { promptSeq: stale })).status).toBe(400);
  expect((await stop({ promptSeq: stale })).status).toBe(409);
  expect(abort?.aborted).toBe(false);
  expect((await stop({ promptSeq })).status).toBe(200);
  expect(abort?.aborted).toBe(true);
  paused.resolve(result("late private answer"));
  expect((await running).body.stopReason).toBe("cancelled");
  expect((await stop({ promptSeq })).status).toBe(409);
  expect(JSON.stringify(sessions.show(id))).not.toContain("late private answer");
  expect(requests).toHaveLength(2);
});

test.each(["turn", "confirm"])("interactive %s identifies just its own durable prompt before completion", async (action) => {
  const id = await start();
  const path = `/v1/mixed/${id}`;
  const paused = Promise.withResolvers<Response>();
  closing = async () => { paused.resolve(result("late")); };
  reply = () => paused.promise;
  const data = action === "turn" ? draft : { confirmation: sessions.preview(id, draft).confirmation };
  const receipts: string[] = [];
  const running = control("POST", `${path}/${action}`, data, receipts);
  await waitFor(() => requests.length === 1, "the interactive call to start");
  const promptSeq = sessions.show(id).events.at(-1)!.seq;
  expect(receipts).toEqual([`${JSON.stringify({ type: "started", sessionId: id, promptSeq })}\n`]);
  expect(sessions.show(id).session.activePrompt).toBe(promptSeq);
  const busy: string[] = [];
  expect((await control("POST", `${path}/turn`, draft, busy)).status).toBe(409);
  expect(busy).toEqual([]);
  expect((await control("POST", `${path}/cancel-turn`, { promptSeq })).status).toBe(200);
  paused.resolve(result("late"));
  const { body, status } = await running;
  expect(status).toBe(200);
  expect(MixedTurnStreamLineSchema.parse(body)).toMatchObject({
    type: "result", result: { stopReason: "cancelled", destination: draft.destination, role: draft.role },
  });
  expect(body.result.text).toBeUndefined();
  expect(sent(requests[0]!)).toEqual({ role: draft.role, instruction: draft.text });
  expect(requests).toHaveLength(1);
});

test("interactive failures use a safe terminal frame, without echoing untrusted provider errors", async () => {
  writeConfig({ mixedModels: {
    fleet: { backend: `native:openai-compatible/${FLEET_MODEL}@${FLEET}`, scope: { kind: "pool", label: "Test pool" } },
  } });
  const id = await start();
  reply = () => new Response("private provider body", { status: 503 });
  const receipts: string[] = [];
  const answer = await control("POST", `/v1/mixed/${id}/turn`, { ...draft, destination: "fleet" }, receipts);
  expect(receipts).toHaveLength(1);
  expect(answer).toEqual({ status: 200, body: { type: "error", status: 503, routeUnavailable: true } });
  expect(sessions.show(id).events.at(-1)?.kind).toBe("error");
  expect(requests).toHaveLength(1);
});

test("recovery journals an interrupted claim and lets the next explicit turn proceed", async () => {
  const id = await start();
  expect(store.transitionTurn(id, null, process.pid)).toBe(true);
  sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }, fetchFixture), { isProcessAlive: () => true });
  sessions.recover();
  sessions.recover();
  expect(sessions.show(id).events.map((event) => event.kind)).toEqual(["session_created", "error"]);
  const interrupted = sessions.show(id).events.at(-1)!;
  expect((await turn(id, { ...review, shareTurn: interrupted.seq })).status).toBe(400);
  expect((await turn(id, draft)).status).toBe(200);
  expect(requests).toHaveLength(1);
});

test("only the exact approved request consumes a grant, once, before it expires", async () => {
  let clock = 1;
  sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }, fetchFixture), { isProcessAlive: () => true, now: () => clock });
  const id = await start();
  const foreignId = await start();
  const draftTurn = (await turn(id, draft)).body as MixedTurnResult;
  const request = { ...review, shareTurn: draftTurn.turnId };
  const path = `/v1/mixed/${id}`;
  const { body: { approval } } = await control("POST", `${path}/prepare`, request);
  expect((await control("POST", `${path}/turn`, request)).status).toBe(400);
  expect((await control("POST", `${path}/turn`, { ...request, destination: "gateway", approval })).status).toBe(400);
  expect((await control("POST", `${path}/turn`, { ...request, text: "changed", approval })).status).toBe(400);
  expect((await control("POST", `/v1/mixed/${foreignId}/turn`, { ...request, approval })).status).toBe(400);
  expect(requests).toHaveLength(1);

  expect((await control("POST", `${path}/turn`, { ...request, approval })).status).toBe(200);
  expect((await control("POST", `${path}/turn`, { ...request, approval })).status).toBe(400);
  const fresh = (await control("POST", `${path}/prepare`, request)).body.approval;
  clock += 30_001;
  expect((await control("POST", `${path}/turn`, { ...request, approval: fresh })).status).toBe(400);

  const pending = (await control("POST", `${path}/prepare`, request)).body.approval;
  expect((await control("POST", `${path}/cancel`)).status).toBe(200);
  expect((await control("POST", `${path}/turn`, { ...request, approval: pending })).status).toBe(400);
  expect(requests).toHaveLength(2);
});

test("an abandoned direct share releases its prepared answer without another request", async () => {
  const id = await start();
  const answer = await sessions.turn(id, draft);
  const request = { ...review, shareTurn: answer.turnId };
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const { approval } = sessions.prepareShare(id, request);
    const expire = timers.mock.calls.find(([, ms]) => ms === 30_000)?.[0];
    expect(typeof expire).toBe("function");
    if (typeof expire !== "function") throw new Error("missing mixed share expiry");
    // Deliver the timer while the monotonic clock still permits the grant. Expiry must remove it.
    expire();
    await expect(sessions.turn(id, request, approval)).rejects.toThrow("mixed share approval");
    expect(requests).toHaveLength(1);
  } finally {
    timers.mockRestore();
  }
});

test("an unavailable hosted alias does not block local inference or trigger fallback", async () => {
  configure(GATEWAY, false);
  const id = await start();
  expect((await turn(id, review)).status).toBe(503);
  expect(requests).toHaveLength(0);
  expect((await turn(id, draft)).status).toBe(200);
  expect(requests[0]?.url).toBe(`${LOCAL}/chat/completions`);
});

test("the named loopback fleet gets the exact model and only explicitly selected context", async () => {
  const id = await start();
  const hostedPrompt = "An earlier hosted prompt.";
  const hostedAnswer = "The exact selected answer.";
  const fleetAnswer = "An unrelated fleet answer.";
  reply = (request) => result(request.url.startsWith(FLEET) ? fleetAnswer : hostedAnswer);
  const selected = await turn(id, { ...review, text: hostedPrompt });
  expect(selected.status).toBe(200);
  expect(requests[0]?.authorization).toBe(`Bearer ${HOSTED_KEY}`);

  const fleet = { destination: "fleet", role: "drafter", text: "Draft with no context." };
  expect((await turn(id, fleet)).status).toBe(200);
  const withContext = { destination: "fleet", role: "reviewer", text: "Review the selected answer." };
  const reviewed = await turn(id, { ...withContext, shareTurn: selected.body.turnId });
  expect(reviewed.status).toBe(200);
  expect(reviewed.body).toMatchObject({
    destination: "fleet", role: "reviewer", backend: `native:openai-compatible/${FLEET_MODEL}`,
  });

  expect(requests).toHaveLength(3);
  const fleetRequests = requests.slice(1);
  for (const request of fleetRequests) {
    expect(request.url).toBe(`${FLEET}/chat/completions`);
    expect(request.body.model).toBe(FLEET_MODEL);
    expect(request.authorization).toBeNull();
    const wire = JSON.stringify([request.url, [...request.headers], request.body]);
    for (const privateValue of [HOSTED_KEY, GATEWAY_KEY, hostedPrompt, fleetAnswer]) {
      expect(wire).not.toContain(privateValue);
    }
  }
  expect(fleetRequests.map(sent)).toEqual([
    { role: fleet.role, instruction: fleet.text },
    { role: withContext.role, instruction: withContext.text, selectedContext: hostedAnswer },
  ]);
});

test.each(["reserved", "unavailable"])("fleet 503 (%s) makes one attempt and leaves no shareable answer", async (reason) => {
  const id = await start();
  const selected = await turn(id, draft);
  expect(selected.status).toBe(200);
  reply = () => Response.json({ error: { message: reason } }, { status: 503 });

  const failure = await turn(id, {
    destination: "fleet", role: "reviewer", text: "Review the draft.", shareTurn: selected.body.turnId,
  });
  expect(failure).toEqual({ status: 502, body: { error: "mixed destination failed: the endpoint answered HTTP 503" } });
  const failed = sessions.show(id).events.at(-1)!;
  expect(failed.kind).toBe("error");
  expect((await turn(id, { ...review, shareTurn: failed.seq })).status).toBe(400);
  expect(requests.map(({ url, body }) => [url, body.model])).toEqual([
    [`${LOCAL}/chat/completions`, "local-fixture"],
    [`${FLEET}/chat/completions`, FLEET_MODEL],
  ]);
});

test.each(["machine", "pool"] as const)("the configured %s stays on the record and a 503 reports only a safe refusal", async (kind) => {
  const id = await start();
  const scope = { kind, label: "Approved fixture" };
  const backend = `native:openai-compatible/${FLEET_MODEL}`;
  writeConfig({ mixedModels: {
    chosen: { backend: `${backend}@${FLEET}`, scope },
    direct: `native:openai-compatible/local-fixture@${LOCAL}`,
  } });
  const request = { ...draft, destination: "chosen" };
  const success = await turn(id, request);
  expect(success.body).toMatchObject({ backend, transport: "loopback", configuredScope: scope });
  reply = () => Response.json({ error: { message: "Private upstream details" } }, { status: 503 });
  const preview = sessions.preview(id, { ...request, shareTurn: success.body.turnId });
  expect(preview.destination.configuredScope).toEqual(scope);
  const refusal = await control("POST", `/v1/mixed/${id}/confirm`, { confirmation: preview.confirmation });
  expect(refusal).toEqual({
    status: 503, body: { error: "The selected route is unavailable (HTTP 503). No other destination was tried." },
  });
  expect(requests.map(({ url }) => url)).toEqual([`${FLEET}/chat/completions`, `${FLEET}/chat/completions`]);
  for (const { body } of requests) expect(JSON.stringify(body)).not.toContain(scope.label);
  const { events } = sessions.show(id);
  expect(events.map(({ kind }) => kind)).toEqual(["session_created", "prompt", "turn_ended", "prompt", "error"]);
  for (const event of events.slice(1)) {
    expect(event.payload).toMatchObject({ _meta: { "monad.mixed": {
      backend, destination: request.destination, transport: "loopback", configuredScope: scope,
    } } });
  }
  expect(events.at(-1)?.payload).toMatchObject({ message: refusal.body.error });
  expect(JSON.stringify(events)).not.toContain("Private upstream details");
  expect(() => sessions.preview(id, { ...request, shareTurn: events.at(-1)!.seq })).toThrow("successful answer");
  await sessions.shutdown();
  writeConfig({ mixedModels: { chosen: `native:openai-compatible/local-fixture@${LOCAL}` } });
  sessions = open();
  expect(sessions.show(id).events).toEqual(events);
  expect(requests).toHaveLength(2);
});

test("direct loopback inference works with only a direct alias configured", async () => {
  writeConfig({ mixedModels: { local: `native:openai-compatible/local-fixture@${LOCAL}` } });
  const id = await start();
  expect((await turn(id, draft)).status).toBe(200);
  expect(requests.map(({ url, body }) => [url, body.model])).toEqual([
    [`${LOCAL}/chat/completions`, "local-fixture"],
  ]);
});

test("a mixed turn on Ollama asks it as a session does: looked at first, with the size of the text, and with its own counts", async () => {
  const server = startFakeOllama({ models: { "qwen3:8b": { context: 40_960 }, small: { context: 4096 } } });
  try {
    writeConfig({
      mixedModels: { local: "native:ollama/qwen3:8b", small: "native:ollama/small" },
      models: { "ollama/small": { maxOutputTokens: 9000 } },
    });
    const ollama = () => new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir, MONAD_OLLAMA_PORT: server.port }));
    sessions = ollama();
    const id = await start();
    const { status, body } = await turn(id, draft);
    const said = JSON.stringify({ role: draft.role, instruction: draft.text });
    expect([status, body.text]).toEqual([200, `echo: ${said}`]);
    expect(body.usage).toEqual({ inputTokens: expect.any(Number), outputTokens: 7 });
    expect(server.paths()).toEqual(["GET /api/version", "POST /api/show", "POST /api/chat"]);
    expect(server.requests.slice(0, 2).map(({ body }) => body)).toEqual([{}, { model: "qwen3:8b" }]);
    expect(server.chats()[0]?.body).toEqual({
      model: "qwen3:8b",
      messages: [{ role: "user", content: said }],
      stream: false,
      truncate: false,
      shift: false,
      options: { num_ctx: 32_768, num_predict: 2048 },
    });
    await turn(id, { ...draft, destination: "small" });
    expect(server.chats()[1]?.body.options).toEqual({ num_ctx: 4096, num_predict: 2048 });

    // Nothing of the text goes to one that would cut it, nor to another program.
    const failure = async () => (await turn(id, draft)).body.error;
    server.state.version = "0.12.5";
    expect(await failure()).toBe(
      "mixed destination failed: the endpoint is too old for monad: it is version 0.12.5. Update Ollama there to 0.12.6 or later, or choose another model.",
    );
    server.state.version = "a stranger's";
    expect(await failure()).toStartWith("mixed destination failed: the endpoint does not answer like Ollama does.");
    server.stop();
    expect(await failure()).toBe("mixed destination failed: the endpoint could not be reached");
    expect(server.chats()).toHaveLength(2);
  } finally {
    server.stop();
  }
});

test("a mixed turn on an Ollama under a name of the owner's is one on Ollama too", async () => {
  const server = startFakeOllama();
  try {
    writeConfig({ providers: { mini: { baseURL: `${server.url}v1` } }, mixedModels: { local: "native:mini/qwen3:8b" } });
    sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }));
    const { status, body } = await turn(await start(), draft);
    expect([status, body.usage]).toEqual([200, { inputTokens: expect.any(Number), outputTokens: 7 }]);
    expect(server.paths()).toEqual(["GET /api/version", "POST /api/show", "POST /api/chat"]);
    expect(server.chats()[0]?.body).toMatchObject({ truncate: false, options: { num_ctx: 32_768, num_predict: 2048 } });
  } finally {
    server.stop();
  }
});

test("a mixed turn on LM Studio has the model loaded, and a text that does not fit says so", async () => {
  const server = startFakeLmStudio();
  try {
    writeConfig({ mixedModels: { local: "native:lm-studio/qwen3-0.6b" } });
    sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir, MONAD_LM_STUDIO_PORT: server.port }));
    const id = await start();
    expect((await turn(id, draft)).status).toBe(200);
    expect(server.paths().slice(-1)).toEqual(["POST /v1/chat/completions"]);
    server.state.models = { "qwen3-0.6b": { max: 40_960, loaded: { "qwen3-0.6b": 2100 } } };
    const { body } = await turn(id, { ...draft, text: "1 2 3 4 5 6 7 8 9 0 ".repeat(200) });
    expect(body.error).toBe("mixed destination failed: the text does not fit the model at the endpoint");
    expect(server.state.cut).toBe(0);
  } finally {
    server.stop();
  }
});

test("a mixed turn needs no tools of a model, and gets none that another company runs, whatever its server is called", async () => {
  const context = 40_960;
  const server = startFakeOllama({ models: { talks: { context, capabilities: ["completion"] }, mine: { context, remote: "https://ollama.com:443" } } });
  try {
    const at = { baseURL: `${server.url}v1` };
    writeConfig({
      providers: { mini: at, "openai-compatible": at },
      mixedModels: { talks: "native:mini/talks", mine: "native:mini/mine", tag: "native:mini/big:cloud", plain: "native:openai-compatible/big:120b-cloud" },
    });
    sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir }));
    const id = await start();
    expect((await turn(id, { ...draft, destination: "talks" })).status).toBe(200);
    for (const destination of ["mine", "tag", "plain"]) {
      expect((await turn(id, { ...draft, destination })).body.error).toBe(
        "mixed destination failed: the endpoint runs this model at another company, and nobody agreed that it gets this chat. Choose another model.",
      );
    }
    expect(server.paths().filter((path) => path.startsWith("POST"))).toEqual(["POST /api/show", "POST /api/chat", "POST /api/show"]);
  } finally {
    server.stop();
  }
});

test("a mixed turn on an Ollama that is silent, or that answers with something else, says so", async () => {
  const server = startFakeOllama();
  const strange = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => Response.json(url.endsWith("/api/version") ? { version: "0.21.2" } : url.endsWith("/api/show") ? { details: {} } : { hello: "private words" }),
  });
  try {
    server.state.silent = ["/api/version"];
    const on = (port: unknown) => {
      writeConfig({ mixedModels: { local: "native:ollama/qwen3:8b" } });
      sessions = new MixedSessions(store, createMixedResolver({ MONAD_HOME: dir, MONAD_OLLAMA_PORT: String(port) }));
    };
    on(server.port);
    const id = await start();
    const busy = "the endpoint takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.";
    expect((await turn(id, draft)).body.error).toBe(`mixed destination failed: ${busy}`);
    expect(server.paths()).toEqual(["GET /api/version"]);
    on(strange.port);
    expect((await turn(id, draft)).body.error).toBe("mixed destination failed: the endpoint's answer could not be read");
  } finally {
    server.stop();
    await strange.stop(true);
  }
}, 30_000);

test("an Ollama on another computer needs https for a mixed turn, as any endpoint does", async () => {
  writeConfig({
    providers: { ollama: { baseURL: "http://192.0.2.7:11434/" } },
    mixedModels: { local: "native:ollama/qwen3:8b" },
  });
  resolver = createMixedResolver({ MONAD_HOME: dir }, fetchFixture);
  expect(resolver.unavailable()).toEqual([{ name: "local", reason: "its endpoint needs https or a loopback address" }]);
  writeConfig({ mixedModels: { local: "native:ollama/qwen3:8b" } });
  resolver = createMixedResolver({ MONAD_HOME: dir }, fetchFixture);
  expect(resolver.list()).toEqual([{ name: "local", backend: "native:ollama/qwen3:8b", model: "qwen3:8b", transport: "loopback" }]);
  expect(requests).toEqual([]);
});

async function expectPrimaryRefused(dbPath: string) {
  const run = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--app-port", "0", "--db", dbPath], {
    cwd: dir,
    env: { MONAD_HOME: dir, PATH: process.env.PATH, MONAD_OLLAMA_PORT: "1" },
    stdout: "ignore",
    stderr: "pipe",
  });
  const stop = setTimeout(() => run.kill("SIGKILL"), 15_000);
  try {
    const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("mixed session database cannot be used as the primary database");
  } finally {
    clearTimeout(stop);
  }
  expect(existsSync(join(dir, "monadd.json"))).toBe(false);
}

test("daemon rejects the reserved mixed database and its hard-link alias before listening", async () => {
  const privateDir = join(dir, "mixed-models");
  mkdirSync(privateDir, { mode: 0o700 });
  const path = join(privateDir, "sessions.db");
  const alias = join(dir, "primary.db");
  writeFileSync(path, "");
  linkSync(path, alias);
  await expectPrimaryRefused(path);
  await expectPrimaryRefused(alias);
}, 30_000);

test.each(["-wal", "-shm", "-journal"])("daemon reserves the mixed database %s sidecar before it exists", async (suffix) => {
  const path = join(dir, "mixed-models", `sessions.db${suffix}`);
  await expectPrimaryRefused(path);
  expect(existsSync(path)).toBe(false);
}, 30_000);

test.skipIf(process.platform === "win32")("a missing sidecar reached through a directory link and .. is reserved", async () => {
  const folder = join(dir, "mixed-models");
  mkdirSync(join(folder, "child"), { recursive: true, mode: 0o700 });
  const link = join(dir, "link");
  symlinkSync(join(folder, "child"), link);
  await expectPrimaryRefused(`${link}/../sessions.db-wal`);
  const alias = join(dir, "missing.db");
  symlinkSync(join(folder, "sessions.db-wal"), alias);
  await expectPrimaryRefused(alias);
  expect(existsSync(join(folder, "sessions.db-wal"))).toBe(false);
}, 30_000);

test("a copied mixed database cannot become a primary store, even with indexing off", async () => {
  const id = sessions.start("original-device").id;
  await sessions.turn(id, draft);
  await sessions.shutdown();
  store.close();
  const dbPath = join(dir, "monad.db");
  copyFileSync(join(dir, "mixed.db"), dbPath);
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  sessions = open();
  expect(() => new SessionStore({ dbPath }).close()).toThrow("mixed session database");
  expect(() => new SessionStore({ dbPath, index: false }).close()).toThrow("mixed session database");
  await expectPrimaryRefused(dbPath);
  expect(store.mixedDevice(id)).toBe("original-device");
  expect(sessions.show(id).events.at(-1)?.payload).toMatchObject({ text: DRAFT });
}, 30_000);

test("an ordinary database cannot be repurposed for mixed sessions", () => {
  const dbPath = join(dir, "ordinary.db");
  new SessionStore({ dbPath, index: false }).close();
  expect(() => new SessionStore({ dbPath, mixed: true }).close()).toThrow("primary database");
  expect(() => new MixedSessions(primaryStore, resolver)).toThrow("separate database");
  expect(() => primaryStore.create(sessions.start("original-device"))).toThrow("wrong database");
  expect(() => store.create(manager.createRecord({ cwd: dir }))).toThrow("wrong database");
  const ordinary = new SessionStore({ dbPath });
  try {
    expect(ordinary.list()).toEqual([]);
  } finally {
    ordinary.close();
  }
});

test("destination discovery offers safe configured names without contacting a provider or opening mixed storage", async () => {
  writeConfig({
    providers: { openai: { apiKey: HOSTED_KEY } },
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      hosted: "native:openai/hosted-fixture",
      [HOSTED_KEY]: "native:openai/rejected",
      fleet: {
        backend: `native:openai-compatible/${FLEET_MODEL}@${FLEET}`,
        scope: { kind: "pool", label: "Fixture pool" },
      },
      unicode: `native:openai/${"𐐀".repeat(110)}`,
      unknown: "native:anthropic/unconfigured",
      invalid: "native:openai/modelhttps://hidden.example",
    },
  });
  handle = createControlHandler({
    manager, mixed: () => { throw new Error("catalog opened mixed storage"); },
    mixedDestinations: resolver.list, version: "test", startedAt: new Date(), requestShutdown: () => {},
  });
  const catalog = await control("GET", "/v1/mixed/destinations");
  expect(MixedCatalogSchema.safeParse(catalog.body).success).toBe(true);
  expect(catalog).toEqual({
    status: 200,
    body: { destinations: [
      { name: "local", model: "local-fixture", backend: "native:openai-compatible/local-fixture", transport: "loopback" },
      { name: "hosted", model: "hosted-fixture", backend: "native:openai/hosted-fixture", transport: "remote" },
      {
        name: "fleet",
        model: FLEET_MODEL,
        backend: `native:openai-compatible/${FLEET_MODEL}`,
        transport: "loopback",
        configuredScope: { kind: "pool", label: "Fixture pool" },
      },
      { name: "unicode", model: "𐐀".repeat(110), backend: `native:openai/${"𐐀".repeat(110)}`, transport: "remote" },
    ] },
  });
  expect(requests).toHaveLength(0);
});

test("each alias that cannot be used is listed for the owner with its reason, and the others work", async () => {
  writeConfig({
    providers: { anthropic: { apiKey: HOSTED_KEY } },
    mixedModels: {
      local: `native:openai-compatible/local-fixture@${LOCAL}`,
      keyless: "native:openai/hosted-fixture",
      vendor: "claude-acp",
      codex: "codex-acp",
      plain: "native:openai-compatible/m@http://192.0.2.1/v1",
      shape: { backend: `native:openai-compatible/m@${FLEET}`, scope: { kind: "cluster", label: "x" } },
      number: 7,
      "gpt-5.1": `native:openai-compatible/m@${LOCAL}`,
      [HOSTED_KEY]: `native:openai-compatible/m@${LOCAL}`,
      leaking: `native:openai-compatible/${HOSTED_KEY}@${LOCAL}`,
    },
  });
  const { status, body } = await control("GET", "/v1/mixed/destinations");
  expect(status).toBe(200);
  expect(MixedCatalogSchema.parse(body).destinations.map(({ name }) => name)).toEqual(["local"]);
  const shape = "its value must be a native model id, or an object with a backend and a scope";
  const keyHeld = "it holds a configured API key";
  expect(body.unavailable).toEqual([
    { name: "keyless", reason: expect.stringContaining("native:openai needs an API key: set OPENAI_API_KEY") },
    { name: "vendor", reason: "it does not name a native model (native:<provider>/<model>)" },
    { name: "codex", reason: "it does not name a native model (native:<provider>/<model>)" },
    { name: "plain", reason: "its endpoint needs https or a loopback address" },
    { name: "shape", reason: shape },
    { name: "number", reason: shape },
    // The names may be anything here, a key included: these are not repeated.
    { reason: "a name has 1 to 64 letters, digits, - and _, and starts with a letter or a digit" },
    { reason: keyHeld },
    { name: "leaking", reason: keyHeld },
  ]);
  expect(JSON.stringify(body)).not.toContain(HOSTED_KEY);
  const id = await start();
  const refused = await turn(id, { ...draft, destination: "vendor" });
  expect(refused).toEqual({ status: 503, body: { error: `selected mixed destination is unavailable: ${body.unavailable[1].reason}` } });
  expect((await turn(id, draft)).status).toBe(200);
});

test("a map of aliases that is no map, and a file that cannot be read, say so", async () => {
  writeConfig({ mixedModels: ["native:openai/m"] });
  expect((await control("GET", "/v1/mixed/destinations")).body).toEqual({
    destinations: [], unavailable: [{ reason: "mixedModels must map names to native models" }],
  });
  resolver = createMixedResolver({ MONAD_HOME: dir }, fetchFixture);
  writeConfig({ mixedModel: { secret: HOSTED_KEY } });
  const { status, body } = await control("GET", "/v1/mixed/destinations");
  expect(status).toBe(503);
  expect(body.error).toStartWith("mixed destination configuration is unavailable: ");
  expect(body.error).toEndWith("has settings monad does not understand: the top level (unrecognized_keys)");
});

test("preview shows the exact submitted text and selected answer before requiring one confirmation", async () => {
  const id = await start();
  const other = await start();
  const first = await turn(id, draft);
  expect(first.status).toBe(200);
  const shareTurn = first.body.turnId;
  const path = `/v1/mixed/${id}`;
  const prepared = await control("POST", `${path}/preview`, { ...review, shareTurn });
  expect(prepared.status).toBe(200);
  const { confirmation, destination, outgoing } = prepared.body;
  expect(destination).toEqual({
    name: "hosted", model: "hosted-fixture", backend: "native:openai/hosted-fixture", transport: "remote",
  });
  expect(outgoing).toEqual({ role: review.role, instruction: review.text, selectedContext: DRAFT });
  expect(prepared.body.shareTurn).toBe(shareTurn);
  expect(requests).toHaveLength(1);
  expect(sessions.show(id).events).toHaveLength(3);
  expect((await control("POST", `/v1/mixed/${other}/confirm`, { confirmation })).status).toBe(400);
  expect((await control("POST", `${path}/confirm`, { confirmation, destination: "local" })).status).toBe(400);
  expect((await control("POST", `${path}/turn`, { ...draft, approval: confirmation })).status).toBe(400);
  expect(requests).toHaveLength(1);
  expect((await control("POST", `${path}/confirm`, { confirmation })).status).toBe(200);
  expect(sent(requests[1]!)).toEqual(outgoing);
  expect((await control("POST", `${path}/confirm`, { confirmation })).status).toBe(400);
  expect(requests).toHaveLength(2);
});

test("prompt previews expire, cancel, and invalidate when another runner changes the log", async () => {
  let clock = 1;
  sessions = new MixedSessions(store, resolver, { isProcessAlive: () => true, now: () => clock });
  const id = await start();
  const path = `/v1/mixed/${id}`;
  const makePreview = () => control("POST", `${path}/preview`, { ...draft, context: "an exact excerpt" });
  const confirm = (confirmation: string) => control("POST", `${path}/confirm`, { confirmation });

  const short = await makePreview();
  expect(short.body.outgoing).toEqual({ role: "drafter", instruction: draft.text, selectedContext: "an exact excerpt" });
  clock += short.body.expiresInMs;
  expect((await confirm(short.body.confirmation)).status).toBe(400);

  const cancelled = await makePreview();
  expect((await control("POST", `${path}/cancel`)).status).toBe(200);
  expect((await confirm(cancelled.body.confirmation)).status).toBe(400);
  expect(requests).toHaveLength(0);

  const superseded = await makePreview();
  const otherStore = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  try {
    const another = new MixedSessions(otherStore, resolver, { pid: process.pid + 1 });
    expect((await another.turn(id, draft)).stopReason).toBe("end_turn");
    expect((await confirm(superseded.body.confirmation)).status).toBe(409);
    expect(requests).toHaveLength(1);
    expect(sessions.show(id).session.status).toBe("idle");
  } finally {
    otherStore.close();
  }
});

test("idle cancel on a second runner invalidates preparation in the first", async () => {
  const id = await start();
  const first = await turn(id, draft);
  const input = { ...review, shareTurn: first.body.turnId };
  const path = `/v1/mixed/${id}`;
  const legacy = await control("POST", `${path}/prepare`, input);
  const old = await control("POST", `${path}/preview`, input);
  const recent = await control("POST", `${path}/preview`, { ...input, text: "Updated instruction." });
  expect((await control("POST", `${path}/confirm`, { confirmation: old.body.confirmation })).status).toBe(400);
  const other = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  try {
    new MixedSessions(other, resolver, { pid: process.pid + 1 }).cancel(id);
    expect((await control("POST", `${path}/confirm`, { confirmation: recent.body.confirmation })).status).toBe(409);
    expect((await control("POST", `${path}/turn`, { ...input, approval: legacy.body.approval })).status).toBe(409);
    expect(requests).toHaveLength(1);
  } finally {
    other.close();
  }
});

test.each([200, 503])("mixed caps streamed provider bodies before parsing HTTP %s responses", async (status) => {
  const id = await start();
  let chunks = 0;
  let cancelled = false;
  reply = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks += 1;
      // Keep the fixture finite even if the response guard regresses.
      if (chunks === 10) controller.close();
      else controller.enqueue(new Uint8Array(256 * 1024));
    },
    cancel() { cancelled = true; },
  }), { status, headers: { "content-type": "application/json" } });
  expect((await turn(id, draft)).status).toBe(502);
  expect(cancelled).toBe(true);
  expect(chunks).toBeLessThan(10);
  expect(requests).toHaveLength(1);
});

test("reading a session recovers a runner that died after this daemon opened", async () => {
  const id = await start();
  const staleRunner = process.pid + 1;
  sessions = new MixedSessions(store, resolver, { isProcessAlive: (pid) => pid !== staleRunner });
  expect(store.transitionTurn(id, null, staleRunner)).toBe(true);
  expect(sessions.show(id).session.status).toBe("idle");
  expect(sessions.show(id).events.filter(({ kind }) => kind === "error")).toHaveLength(1);
  expect(requests).toHaveLength(0);
});

test("device session pages survive restart and never include the host or another device", async () => {
  const owned = Array.from({ length: 35 }, () => {
    sessions.start("other");
    sessions.start();
    const { id, createdAt } = sessions.start("phone");
    return { id, createdAt };
  }).sort((left, right) => right.id.localeCompare(left.id));
  const first = sessions.appSessions("phone");
  expect(first.sessions).toEqual(owned.slice(0, 32));
  expect(first.before).toBe(owned[31]!.id);
  await sessions.shutdown();
  store.close();
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  sessions = open();
  const last = sessions.appSessions("phone", first.before);
  expect(last.sessions).toEqual(owned.slice(32));
  expect(last.before).toBeUndefined();
  expect(sessions.appSessions("unknown", first.before).sessions).toEqual([]);
  expect(() => sessions.appEvents(owned[0]!.id, "other")).toThrow("no such mixed session");
  expect(requests).toHaveLength(0);
});

test("device rows project only the latest turn attribution, even after a failed or truncated answer", async () => {
  const { id, createdAt } = sessions.start("phone");
  const listed = () => sessions.appSessions("phone").sessions[0];
  const selected = await sessions.turn(id, draft);
  const local = { destination: draft.destination, role: draft.role, backend: "native:openai-compatible/local-fixture" };
  const at = () => sessions.show(id).events.at(-1)!.ts;
  const finished = { id, createdAt, lastTurn: { ...local, at: at(), outcome: "end_turn" } };
  expect(listed()).toEqual(finished);
  sessions.cancel(id);
  expect(listed()).toEqual(finished);
  const request = { ...review, shareTurn: selected.turnId };
  const { approval } = sessions.prepareShare(id, request);
  reply = () => result("partial response", "length");
  await sessions.turn(id, request, approval);
  expect(listed()).toEqual({
    id, createdAt, lastTurn: {
      destination: review.destination, backend: "native:openai/hosted-fixture",
      role: review.role, at: at(), outcome: "max_tokens",
    },
  });
  expect(sessions.appSessions("other").sessions).toEqual([]);
  expect(sessions.hostSessions().sessions).toEqual([]);
  reply = () => new Response("private upstream message", { status: 503 });
  await expect(sessions.turn(id, { ...draft, context: "private excerpt" })).rejects.toThrow("destination failed");
  expect(listed()).toEqual({ id, createdAt, lastTurn: { ...local, at: at(), outcome: "error" } });
  expect(requests).toHaveLength(3);
});

test("host recovery pages contain only CLI session metadata, even after reopening and interleaving device turns", async () => {
  const root = "/v1/mixed";
  const { id: projectId, name, path } = registerProject();
  const privateDevice = sessions.start("phone").id;
  const typed = sessions.start(undefined, projectId);
  const marker = "only in the transcript";
  await sessions.turn(typed.id, { ...draft, text: marker });
  const finishedAt = sessions.show(typed.id).events.at(-1)!.ts;
  const rows = Array.from({ length: 34 }, () => {
    sessions.start("second");
    const { id, createdAt } = sessions.start();
    return { id, status: "idle" as const, createdAt };
  });
  await sessions.shutdown();
  store.close();
  store = new SessionStore({ dbPath: join(dir, "mixed.db"), mixed: true });
  sessions = open();
  const first = await control("GET", root);
  expect(first.status).toBe(200);
  const page = MixedHostPageSchema.parse(first.body);
  expect(page.sessions).toHaveLength(32);
  expect(page.before).toBe(page.sessions.at(-1)?.id);
  const rest = MixedHostPageSchema.parse((await control("GET", `${root}?before=${page.before}`)).body);
  expect(rest.before).toBeUndefined();
  const expected = [...rows, {
    id: typed.id, createdAt: typed.createdAt, status: "idle" as const, project: { id: projectId, name, available: true },
    lastTurn: {
      destination: draft.destination, role: draft.role, backend: "native:openai-compatible/local-fixture",
      at: finishedAt, outcome: "end_turn" as const,
    },
  }].sort((a, b) => b.id.localeCompare(a.id));
  expect([...page.sessions, ...rest.sessions]).toEqual(expected);
  const wire = JSON.stringify([page, rest]);
  for (const hidden of [marker, DRAFT, path, privateDevice]) expect(wire.includes(hidden)).toBe(false);
  for (const query of ["before=bad", "device=phone", `before=${typed.id}&before=${typed.id}`]) {
    expect((await control("GET", `${root}?${query}`)).status).toBe(400);
  }
  expect((await control("POST", `${root}?projectId=${projectId}`)).status).toBe(400);
  expect((await control("POST", `${root}/${typed.id}/cancel?promptSeq=2`)).status).toBe(400);
  expect(requests).toHaveLength(1);
});

test("a phone's third turn waits for cancellation to settle without spending its preview", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  closing = async () => {
    first.resolve(result("late"));
    second.resolve(result("second"));
  };
  reply = () => requests.length === 1 ? first.promise : second.promise;
  const prepare = () => {
    const { id } = sessions.start("phone");
    const proof = approve(sessions.preview(id, draft, paired("phone")));
    return { id, start: () => sessions.confirmForDevice(id, proof, paired("phone")) };
  };
  const running = prepare();
  const { promptSeq } = running.start();
  prepare().start();
  const waiting = prepare();
  await waitFor(() => requests.length === 2, "two active provider calls");
  throws(waiting.start, { status: 429 });
  sessions.cancelForDevice(running.id, promptSeq, "phone");
  throws(waiting.start, { status: 429 });
  expect(requests).toHaveLength(2);
  expect(sessions.appEvents(waiting.id, "phone").events.map(({ kind }) => kind)).toEqual(["session_created"]);
  first.resolve(result("late"));
  await waitFor(() => sessions.appEvents(running.id, "phone").session.status === "idle", "a settled cancellation");
  expect(sessions.appEvents(running.id, "phone").events.at(-1)?.payload).toMatchObject({ stopReason: "cancelled" });
  waiting.start();
  await waitFor(() => requests.length === 3, "the explicitly reconfirmed turn");
  throws(waiting.start, { status: 400 });
});

test("the global capacity bound covers different devices and direct turns without fallback", async () => {
  const release = Promise.withResolvers<void>();
  closing = async () => release.resolve();
  reply = async () => {
    await release.promise;
    return result("settled");
  };
  for (let i = 0; i < 8; i++) {
    const phone = `phone-${i}`;
    const { id } = sessions.start(phone);
    sessions.confirmForDevice(id, approve(sessions.preview(id, draft, paired(phone))), paired(phone));
  }
  await waitFor(() => requests.length === 8, "the global capacity limit");
  const { id } = sessions.start("another");
  const proof = approve(sessions.preview(id, review, paired("another")));
  throws(() => sessions.confirmForDevice(id, proof, paired("another")), { status: 429 });
  expect((await turn(await start(), review)).status).toBe(429);
  expect(requests.map(({ url }) => url)).toEqual(Array(8).fill(`${LOCAL}/chat/completions`));
});

test("one phone cannot reserve every preview and can replace its own at the limit", () => {
  const ids = Array.from({ length: 9 }, () => sessions.start("phone").id);
  for (const id of ids.slice(0, 8)) sessions.preview(id, draft, paired("phone"));
  throws(() => sessions.preview(ids[8]!, draft, paired("phone")), { status: 429 });
  expect(sessions.preview(ids[0]!, review, paired("phone")).destination.name).toBe("hosted");
  expect(sessions.preview(sessions.start("other").id, draft, paired("other")).destination.name).toBe("local");
  expect(sessions.preview(sessions.start().id, draft).destination.name).toBe("local");
  sessions.revokeDevice("phone");
  expect(sessions.preview(ids[8]!, draft, paired("phone")).destination.name).toBe("local");
  expect(requests).toHaveLength(0);
});

test("bounded device catch-up spans sequence gaps and reconnects without replaying or losing a turn", async () => {
  const { id } = sessions.start("phone");
  const { id: other } = sessions.start("other");
  const first = sessions.appEvents(id, "phone");
  const lastSeen = first.events.at(-1)!.seq;
  for (let i = 0; i < 17; i++) {
    await sessions.turn(id, draft);
    sessions.cancel(other);
  }
  const page = sessions.appEvents(id, "phone", undefined, lastSeen);
  expect(page.events).toHaveLength(32);
  expect(page.nextAfter).toBe(page.events.at(-1)!.seq);
  const end = sessions.appEvents(id, "phone", undefined, page.nextAfter);
  expect(end.events).toHaveLength(2);
  expect(end.nextAfter).toBeUndefined();
  const newest = sessions.appEvents(id, "phone");
  const oldest = sessions.appEvents(id, "phone", newest.before);
  expect(oldest.before).toBeUndefined();
  expect([...oldest.events, ...newest.events]).toEqual([...first.events, ...page.events, ...end.events]);
  expect(sessions.appEvents(id, "phone", undefined, end.events.at(-1)!.seq).events).toEqual([]);
  expect(requests).toHaveLength(17);
});

test("a device revoked elsewhere between acceptance and dispatch cannot send a prompt or supply an answer", async () => {
  const dbPath = join(dir, "devices.db");
  const devices = new DeviceStore({ dbPath });
  const other = new DeviceStore({ dbPath });
  try {
    const deviceId = Bun.randomUUIDv7();
    const keys = { publicKey: "fixture", requestKey: "fixture", machineKeys: "fixture", pairingId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" };
    const device = devices.add({ id: deviceId, name: "Fixture", keyKind: "software", ...keys });
    const owner = { id: deviceId, isCurrent: () => devices.stillActive(device) };
    const { id } = sessions.start(deviceId);
    const proof = approve(sessions.preview(id, draft, owner));
    const receipt = sessions.confirmForDevice(id, proof, owner);
    expect(other.revoke(deviceId, "computer")?.id).toBe(deviceId);
    await waitFor(() => sessions.appEvents(id, deviceId).session.status === "idle", "the interrupted claim");
    const { events } = sessions.appEvents(id, deviceId);
    expect(events.at(-2)?.seq).toBe(receipt.promptSeq);
    expect(events.at(-2)?.payload).toMatchObject({ _meta: { "monad.sh/device": deviceId } });
    expect(events.at(-1)?.payload).toMatchObject({ stopReason: "cancelled" });
    expect(() => sessions.preview(id, { ...review, shareTurn: events.at(-1)!.seq })).toThrow("successful answer");
    expect(requests).toHaveLength(0);
  } finally {
    other.close();
    devices.close();
  }
});

test("a device check failing before dispatch cancels without sending or exposing the prompt to a provider", async () => {
  const { id } = sessions.start("phone");
  let available = true;
  const device = { id: "phone", isCurrent() {
    if (!available) throw new Error("unavailable");
    return true;
  } };
  const proof = approve(sessions.preview(id, review, device));
  sessions.confirmForDevice(id, proof, device);
  available = false;
  await waitFor(() => sessions.appEvents(id, "phone").session.status === "idle", "the aborted turn");
  expect(sessions.appEvents(id, "phone").events.at(-1)?.payload).toMatchObject({ stopReason: "cancelled" });
  expect(requests).toHaveLength(0);
});

test("monadd says how many mixed turns run, which `monad daemon install` asks before it stops monadd", async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { asked.resolve(); return answer.promise; } });
  writeConfig({ mixedModels: { local: `native:openai-compatible/local-fixture@http://127.0.0.1:${server.port}/v1` } });
  const daemon = await bootDaemon(dir);
  const send = (path: string, body?: unknown): Promise<any> => fetch(`http://127.0.0.1:${daemon.port}/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((response) => response.json());
  try {
    expect((await send("status")).mixedTurns).toBe(0);
    const { id } = await send("mixed", {});
    const running = send(`mixed/${id}/turn`, draft);
    await asked.promise;
    expect((await send("status")).mixedTurns).toBe(1);
    answer.resolve(result(DRAFT));
    await running;
    expect((await send("status")).mixedTurns).toBe(0);
  } finally {
    answer.resolve(result(DRAFT));
    await endDaemon(daemon);
  }
});
