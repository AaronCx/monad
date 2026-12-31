import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import type { SessionBackend } from "@aaroncx/engine";
import type { SessionRecord } from "@aaroncx/protocol";
import { createClaudeLocalBackend } from "../../src/index.ts";
import { createClaudeDoor } from "../../src/native/claude-door.ts";
import { type FakeModel, startFakeOllama } from "./fake-ollama.ts";
import type { ToolCall } from "./real-vendor.ts";
import { closeVendor, type Place } from "./vendor-turn.ts";

/**
 * The pinned Claude Code on a model of a fake Ollama, as monadd runs it: started by createClaudeLocalBackend, with the door between the
 * two behind a server that stands for monadd's own. HOME and all of monad's are made up. Every way out of the computer that is not
 * loopback leads to a proxy that lets nothing through and writes down who asked.
 */

type Json = Record<string, any>;
export const MODEL = "qwen3:8b";
export const TOKEN = "made-up-token-of-the-door";
export const SIZE = 49_152;

/** The words with which Claude Code asks for a summary, to shorten a chat. */
export const isSummary = (body: Json) => JSON.stringify(body.messages.at(-1)).includes("Your task is to create a detailed summary");

export interface LocalClaude {
  /** With pictures in front of the words, as from a phone. */
  prompt(text: string, ...pictures: Buffer[]): Promise<Json>;
  /** Its error, as the engine gets it. */
  failed(text: string): Promise<string>;
  /** What Claude Code sent to the door, in order, and what the door sent to the model's server. */
  asked: Array<{ path: string; headers: Record<string, string>; body: Json }>;
  chats(): Json[];
  /** Results of tools, as the model got them. */
  results(): string[];
  questions: RequestPermissionRequest[];
  updates: SessionNotification["update"][];
  errors: string[];
  /** What the door told the person. */
  told: string[];
  /** What the model said in the chat. */
  said(): string;
  /** Each start of Claude Code: its arguments and the names in its environment. */
  starts(): Array<{ args: string; env: string[] }>;
  /** The hosts that something wanted to reach outside the computer. */
  outside: string[];
  offered: unknown[];
  server: ReturnType<typeof startFakeOllama>;
  backend: SessionBackend;
  agentSessionId(): string | undefined;
  close(): Promise<void>;
}

export interface LocalClaudeOptions {
  /** What the model does, one step for each request with a chat: a call, or its words. Without one it says "ok". */
  steps?: Array<ToolCall | string | (() => Response)>;
  /** What it says to a request for a summary. */
  summary?: string;
  yes?: (request: RequestPermissionRequest) => boolean;
  model?: FakeModel;
  size?: number;
  answer?: number;
  /** Tokens that the server counts for each request, in place of its own count. */
  counts?: () => number;
  /** Of an earlier one in the same place, to load it again. */
  agentSessionId?: string;
  /** The folder of an administrator's settings. */
  managed?: string;
  /** monad's own folder. */
  stateDir?: string;
}

const line = (value: Json) => `${JSON.stringify({ model: MODEL, created_at: "2026-12-23T10:00:00Z", done: false, ...value })}\n`;
/** An answer of Ollama's with these parts of a message. */
export const says = (message: Json, { reason = "stop", input = 100 }: { reason?: string; input?: number } = {}) =>
  new Response(
    line({ message: { role: "assistant", content: "", ...message } }) +
      line({ message: { role: "assistant", content: "" }, done: true, done_reason: reason, prompt_eval_count: input, eval_count: 7, total_duration: 1 }),
    { headers: { "content-type": "application/x-ndjson" } },
  );

/** An Ollama whose model takes these steps, whichever chat asks. One that is added later is taken too. */
export function ollamaThatDoes({ steps = [], summary = "<summary>We said ok.</summary>", counts = () => 100, model }: Pick<LocalClaudeOptions, "steps" | "summary" | "counts" | "model">) {
  const server = startFakeOllama({ models: { [MODEL]: model ?? { context: 131_072, capabilities: ["completion", "tools", "thinking"] } }, charsPerToken: 1000 });
  let step = 0;
  server.state.chat = () => {
    const input = counts();
    if (isSummary(server.chats().at(-1)?.body as Json)) {
      return says({ content: summary }, { input });
    }
    const next = steps[step];
    step += 1;
    if (typeof next === "function") {
      return next();
    }
    return typeof next === "object"
      ? says({ tool_calls: [{ id: `call_${step}`, function: { index: 0, name: next.name, arguments: next.input } }] }, { input })
      : says({ content: next ?? "ok" }, { input });
  };
  return server;
}

export async function startLocalClaude(place: Place, options: LocalClaudeOptions = {}): Promise<LocalClaude> {
  const server = ollamaThatDoes(options);

  const asked: LocalClaude["asked"] = [];
  const told: string[] = [];
  const chat = { tell: (message: string) => told.push(message) };
  const door = createClaudeDoor({ env: { MONAD_HOME: join(place.root, "monad"), MONAD_OLLAMA_PORT: server.port } });
  const monadd = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const text = await request.text();
      asked.push({ path: pathname, headers: Object.fromEntries(request.headers), body: text === "" ? {} : JSON.parse(text) });
      if (pathname !== "/claude/s/v1/messages" || request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return Response.json({ type: "error", error: { type: "not_found_error", message: "not here" } }, { status: 404 });
      }
      return await door(`native:ollama/${MODEL}`, asked.at(-1)?.body, request.signal, chat);
    },
  });
  const outside: string[] = [];
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        outside.push(data.toString().split("\r\n", 1)[0] as string);
        socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      },
    },
  });

  // Claude Code itself, which writes down first how it was started, each in a file of its own: two can start at once.
  const log = join(place.root, "starts");
  mkdirSync(log, { recursive: true });
  const vendor = join(place.root, "claude-code");
  const oneLine = "tr '\\n' ' '";
  writeFileSync(vendor, `#!/bin/sh\nargs=$(printf '%s ' "$@" | ${oneLine})\nnames=$(env | sed 's/=.*//' | ${oneLine})\nprintf '%s\\n%s\\n' "$args" "$names" > '${log}'/$$\nexec '${place.vendor}' "$@"\n`, { mode: 0o755 });

  const questions: RequestPermissionRequest[] = [];
  const updates: SessionNotification["update"][] = [];
  const errors: string[] = [];
  const offered: unknown[] = [];
  let agentSessionId = options.agentSessionId;
  const through = `http://127.0.0.1:${proxy.port}`;
  const { stateDir = join(place.root, "monad") } = options;
  mkdirSync(stateDir, { recursive: true });
  const start = createClaudeLocalBackend({
    localModel: async () => ({
      address: `http://127.0.0.1:${monadd.port}/claude/s`,
      token: TOKEN,
      model: MODEL,
      size: options.size ?? SIZE,
      answer: options.answer ?? 10_000,
    }),
    stateDir,
    managed: options.managed ?? join(place.root, "administrator"),
    stderr: "ignore",
    env: {
      HOME: place.home,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      CLAUDE_CODE_EXECUTABLE: vendor,
      HTTP_PROXY: through,
      HTTPS_PROXY: through,
      DISABLE_AUTOUPDATER: "1",
    },
  });
  const record: SessionRecord = {
    id: "s",
    cwd: place.cwd,
    backend: `claude-local:ollama/${MODEL}`,
    model: MODEL, // As a phone names it too.
    mode: "interactive",
    status: "idle",
    trust: "trusted",
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...(agentSessionId === undefined ? {} : { agentSessionId }),
  };
  const stop = () => {
    monadd.stop(true);
    proxy.stop(true);
    server.stop();
  };
  const backend = await Promise.resolve(
    start(
      record,
      {
        onUpdate: ({ update }) => updates.push(update),
        onError: ({ message }) => errors.push(message),
        noteOffer: (offer) => offered.push(offer),
        setAgentSessionId(id) {
          agentSessionId = id;
        },
        onVendorModeChange: (mode) => errors.push(`mode ${mode}`),
        replayLog: () => [],
        async requestPermission(request) {
          questions.push(request);
          const kind = (options.yes?.(request) ?? true) ? "allow_once" : "reject_once";
          return { outcome: { outcome: "selected", optionId: request.options.find((option) => option.kind === kind)?.optionId as string } };
        },
      },
      new AbortController().signal,
    ),
  ).catch((error) => {
    stop();
    throw error;
  });
  const prompt = async (text: string, ...pictures: Buffer[]): Promise<Json> => {
    backend.useOptions?.(record); // As the engine does before each.
    const images = pictures.map((picture) => ({ type: "image" as const, mimeType: picture[0] === 0x89 ? "image/png" : "image/jpeg", data: picture.toString("base64") }));
    return await backend.prompt({ sessionId: "s", prompt: [...images, { type: "text", text }] }, () => {});
  };
  return {
    prompt,
    failed: (text) => prompt(text).then(() => "it did not fail", (error: Error) => error.message),
    asked,
    chats: () => server.chats().map(({ body }) => body),
    results: () => (server.chats().at(-1)?.body.messages ?? []).flatMap(({ role, content }: Json) => (role === "tool" ? [content as string] : [])),
    questions,
    updates,
    errors,
    told,
    said: () => updates.map((update) => (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : "")).join(""),
    starts: () =>
      readdirSync(log).map((file) => {
        const [args = "", env = ""] = readFileSync(join(log, file), "utf8").split("\n");
        return { args, env: env.trim().split(" ") };
      }),
    outside,
    offered,
    server,
    backend,
    agentSessionId: () => agentSessionId,
    async close() {
      await closeVendor(place, () => backend.close());
      stop();
    },
  };
}
