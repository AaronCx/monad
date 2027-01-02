import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { type BackendFactory, type NextAis, type Receiver, type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { type EventRecord, parseBackendId, type SessionMode } from "@aaroncx/protocol";
import { MockLanguageModelV4 } from "ai/test";
import {
  createNativeBackend,
  type NativeBackend,
  type NativeBackendOptions,
  type TurnStats,
} from "../../src/native/index.ts";
import { addressMark, providerPlace } from "../../src/native/provider.ts";
import { toldBy } from "../../../engine/test/fixtures/log-events.ts";
import { forgetServers } from "../fixtures/forget-servers.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

type Stream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
export type Part = Stream extends ReadableStream<infer P> ? P : never;
export type Request = Parameters<MockLanguageModelV4["doStream"]>[0];
/** One model step: its parts, or a function of the request. "hang" as the last part never ends the stream. */
export type Script = (Part | "hang")[] | ((request: Request) => (Part | "hang")[] | Promise<(Part | "hang")[]>);

export const say = (...deltas: string[]): Part[] => [
  { type: "text-start", id: "t" },
  ...deltas.map((delta) => ({ type: "text-delta", id: "t", delta }) as const),
  { type: "text-end", id: "t" },
];
export const think = (...deltas: string[]): Part[] => [
  { type: "reasoning-start", id: "r" },
  ...deltas.map((delta) => ({ type: "reasoning-delta", id: "r", delta }) as const),
  { type: "reasoning-end", id: "r" },
];
/** A whole tool call; a string is sent as the raw argument text. */
export function call(toolName: string, args: unknown, id = crypto.randomUUID() as string): Part[] {
  const input = typeof args === "string" ? args : JSON.stringify(args);
  return [
    { type: "tool-input-start", id, toolName },
    { type: "tool-input-delta", id, delta: input },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName, input },
  ];
}
type Reason = Extract<Part, { type: "finish" }>["finishReason"]["unified"];
type Tokens = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };
export const finish = (unified: Reason = "stop", tokens: Tokens = { input: 100, output: 10 }): Part => ({
  type: "finish",
  finishReason: { unified, raw: unified },
  usage: {
    inputTokens: {
      total: tokens.input,
      noCache: undefined,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
    },
    outputTokens: { total: tokens.output, text: undefined, reasoning: tokens.reasoning },
  },
});

/** A model that plays its scripts in order, one per request, and records the requests. */
export function scriptedModel(scripts: Script[]): MockLanguageModelV4 {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doStream: async (request) => {
      const script = scripts[model.doStreamCalls.length - 1];
      if (script === undefined) {
        throw new Error(`the test has no script for model step ${model.doStreamCalls.length}`);
      }
      const parts = typeof script === "function" ? await script(request) : script;
      const stream: Stream = new ReadableStream({
        start(controller) {
          for (const part of parts) {
            if (part !== "hang") {
              controller.enqueue(part);
            }
          }
          if (parts.at(-1) !== "hang") {
            controller.close();
          }
        },
      });
      return { stream };
    },
  });
  return model;
}

export const selected = (optionId: string): RequestPermissionResponse => ({
  outcome: { outcome: "selected", optionId },
});
export const ALLOW = selected("allow-once");
export const BACKEND = "native:openai-compatible/test@http://127.0.0.1:9/v1";

export interface Client extends SessionClient {
  events: EventRecord[];
  requests: RequestPermissionRequest[];
}

/** A client that records what it sees and gives `answer` to every question. */
export function client(
  answer: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse> = async () => ALLOW,
): Client {
  const events: EventRecord[] = [];
  const requests: RequestPermissionRequest[] = [];
  return {
    events,
    requests,
    onEvent: (event) => events.push(event),
    requestPermission: (params) => {
      requests.push(params);
      return answer(params);
    },
  };
}

export interface Setup {
  backend?: string;
  mode?: SessionMode;
  /** The content of providers.json. */
  config?: unknown;
  env?: Record<string, string>;
  options?: Partial<NativeBackendOptions>;
  /** Reused to start a second daemon on the same log and directories. */
  store?: SessionStore;
  root?: string;
  /** Who goes on at a limit in a chat of this manager, and what serves the sessions that are not on monad's own loop. */
  next?: NextAis;
  others?: BackendFactory;
}

/** The same session served by a new daemon over the same store and directories. */
export async function restart(run: Awaited<ReturnType<typeof session>>, scripts: Script[]) {
  await run.manager.shutdown();
  const next = daemon(scripts, { store: run.store, root: run.root });
  const attached = client();
  next.manager.attach(run.id, attached);
  const prompt = (text: string) =>
    next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] }, attached);
  return { ...next, prompt };
}

const open: { manager: SessionManager; store: SessionStore; root: string }[] = [];

/** A manager whose sessions the native backend serves with a scripted model, over an in-memory store. */
export function daemon(scripts: Script[], setup: Setup = {}) {
  const root = setup.root ?? realpathSync.native(mkdtempSync(join(tmpdir(), "monad-loop-")));
  const [cwd, home] = [join(root, "repo"), join(root, "home")];
  for (const dir of [cwd, home]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (setup.config !== undefined) {
    writeFileSync(join(home, "providers.json"), JSON.stringify(setup.config), { mode: 0o600 });
  }
  const env = { PATH: process.env.PATH, HOME: home, MONAD_HOME: home, ...setup.env };
  const store = setup.store ?? new SessionStore({ dbPath: ":memory:" });
  const model = scriptedModel(scripts);
  const stats: TurnStats[] = [];
  const backends: NativeBackend[] = [];
  const factory = createNativeBackend({
    scratchRoot: join(home, "scratch"),
    shellEnv: "minimal",
    backgroundOnClose: "kill",
    idBaseUrl: "loopback-or-configured",
    onStats: (latest) => stats.push(latest),
    env,
    model,
    ...setup.options,
  });
  const receiverOf = (backend: string): Receiver | undefined => {
    const spec = parseBackendId(backend);
    const place = spec?.kind === "native" && spec.baseURL === undefined ? providerPlace(spec.provider, env) : undefined;
    return place && { mark: addressMark(place, "a secret"), ask: `${place.id} gets it` }; // monadd has whole sentences.
  };
  const manager = new SessionManager({
    store,
    env,
    receiverOf,
    ...(setup.next && { next: setup.next }),
    createBackend: async (record, hooks, signal) => {
      if (setup.others && parseBackendId(record.backend)?.kind !== "native") {
        return await setup.others(record, hooks, signal);
      }
      const backend = await factory(record, hooks);
      backends.push(backend);
      return backend;
    },
  });
  open.push({ manager, store, root });
  return { root, cwd, home, store, manager, receiverOf, model, stats, backends };
}

/** One session on such a manager, with a client attached. */
export async function session(scripts: Script[], setup: Setup = {}, attached: Client | undefined = client()) {
  const base = daemon(scripts, setup);
  const { id } = await base.manager.create({
    cwd: base.cwd,
    backend: setup.backend ?? BACKEND,
    mode: setup.mode,
  });
  if (attached) {
    base.manager.attach(id, attached);
  }
  const prompt = (text: string) =>
    base.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text }] }, attached);
  return { ...base, id, prompt, client: attached as Client, log: () => base.store.replay(id) };
}

export async function cleanUpDaemons(): Promise<void> {
  const all = open.splice(0);
  for (const { manager } of all) {
    await manager.shutdown();
  }
  for (const store of new Set(all.map((entry) => entry.store))) {
    store.close();
  }
  for (const { root } of all) {
    await removeDir(root);
  }
  forgetServers();
}

export const updateOf = (event: EventRecord | undefined) => (event?.payload as SessionNotification).update;

/** The shape of a log: event kinds, and for an update its own kind, with the status when it has one. */
export function shape(events: EventRecord[]): string[] {
  return events.map((event) => {
    if (event.kind !== "update") {
      return event.kind;
    }
    const update = updateOf(event);
    const status = update.sessionUpdate === "tool_call_update" ? update.status : undefined;
    return status ? `${update.sessionUpdate}:${status}` : update.sessionUpdate;
  });
}

/** The text of every finished call, in order. */
export function results(events: EventRecord[]): string[] {
  return events
    .filter(({ kind }) => kind === "update")
    .map(updateOf)
    .flatMap((update) =>
      update.sessionUpdate === "tool_call_update" && update.status
        ? (update.content ?? []).map((item) =>
            item.type === "content" && item.content.type === "text" ? item.content.text : "",
          )
        : [],
    );
}

export const errors = (events: EventRecord[]): string[] =>
  events.filter(({ kind }) => kind === "error").map(({ payload }) => toldBy(payload));
