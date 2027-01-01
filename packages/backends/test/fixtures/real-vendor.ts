import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { SessionPr } from "@aaroncx/protocol";
import { vendorSessionMeta } from "../../src/index.ts";

/**
 * The vendor binary the pinned adapter carries, run on its own against a model
 * API on loopback, for the tests that measure what the vendor does by itself
 * in an untrusted session (decision record 0009). Each run gets the options
 * vendorSessionMeta gives an untrusted session, as flags, the way the Agent
 * SDK passes them: `--settings`, `--setting-sources`, `--strict-mcp-config`
 * and `--disallowedTools`.
 *
 * Not on Windows, where Claude Code's shell needs Git Bash and none of this
 * has been measured.
 */

/** The vendor binary for this platform, or undefined where none is installed. */
function vendorBinary(): string | undefined {
  const adapter = dirname(
    createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"),
  );
  const sdk = dirname(
    createRequire(join(adapter, "package.json")).resolve("@anthropic-ai/claude-agent-sdk"),
  );
  const fromSdk = createRequire(join(sdk, "package.json"));
  for (const suffix of ["", "-musl"]) {
    try {
      const manifest = fromSdk.resolve(
        `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`,
      );
      const binary = join(dirname(manifest), "claude");
      if (existsSync(binary)) {
        return binary;
      }
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

export const VENDOR = process.platform === "win32" ? undefined : vendorBinary();

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

export interface VendorOptions {
  settings: Record<string, unknown>;
  settingSources: string[];
  strictMcpConfig: boolean;
  disallowedTools?: string[];
}

/** The options vendorSessionMeta gives an untrusted review. */
export function untrustedOptions(): VendorOptions {
  const meta = vendorSessionMeta({ mode: "review", trust: "untrusted", pr: PR, fromPhone: false }) as {
    claudeCode: { options: VendorOptions };
  };
  return meta.claudeCode.options;
}

/**
 * What the judge of Claude Code's automatic mode says of a call (decision record 0018). It is the vendor's server, which gives its
 * word in the same answer as the call, so the fake model plays it too. `silent`: no word on this call. `down`: none on any.
 * `rubbish`: what no reader knows. `none`: an answer that has nothing of a judge in it, as behind a proxy that drops it.
 */
export type Judge = "agrees" | "objects" | "silent" | "down" | "rubbish" | "none";

function verdictOf(judge: Judge, id: string): Record<string, unknown> {
  const results = (status: unknown) => ({ safeguard_results: [{ type: "dangerous_tool_use", status }] });
  const said = (word: unknown) => results({ type: "available", tool_uses: { [id]: word } });
  switch (judge) {
    case "agrees":
      return said({ type: "evaluated", outcome: "not_flagged" });
    case "objects":
      return said({ type: "evaluated", outcome: "flagged", explanation: "[Test rule] the test says no" });
    case "silent":
      return said({ type: "unavailable" });
    case "down":
      return results({ type: "unavailable" });
    case "rubbish":
      return said({ type: "perhaps", outcome: 7 });
    case "none":
      return {};
  }
}

/** A tool call the fake model makes, one per turn of the main loop. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  /** What the judge says of this one, in place of FakeModelApi.judge. */
  judge?: Judge;
  /** Kept for a conversation whose first message has this text: a helper agent's own. It does not wait for those before it. */
  in?: string;
}

export interface FakeModelApi {
  url: string;
  /** The text of every tool result the vendor sent back, in order. */
  results: string[];
  /** What each request of the main loop asked for, in order. */
  asked: Array<{ model: string | undefined; effort: string | undefined }>;
  /** The name of every tool the vendor offered the model. */
  offered: Set<string>;
  /** Everything the vendor sent a model, as it came. */
  sent: string[];
  /** What the judge says of every call, where the vendor asks for its word. */
  judge: Judge;
  /**
   * What the server counts for each request of the main loop, as it says it. Nothing for the others: the vendor asks for a title
   * beside a turn, and that request ends in this turn or in the next.
   */
  used: Record<string, number>;
  /** Holds a request of the main loop back before it is answered. `first` is the first message of its conversation, `at` its place in `asked`. */
  hold?: (first: string, at: number) => Promise<unknown> | undefined;
  /** Answers a request of the main loop in place of the model, where it has something to say. `at` is the place in `asked`. */
  refuse?: (at: number) => Response | undefined;
  /**
   * The same for every other request. A server whose account is at its limit refuses the one for a title too. Answered as if nothing was,
   * it makes Claude Code say that the account may go on, and the answer that fails beside it then counts as no limit.
   */
  refuseBeside?: () => Response | undefined;
  stop(): void;
}

/** One streamed answer: each event of the Messages API as a server-sent event. */
function sse(events: Array<{ type: string; [field: string]: unknown }>): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/**
 * A model API that makes `calls`, one per request of the vendor's main loop
 * (a request that offers a shell, or files to read as in a review), and then ends the turn with "ok".
 */
export function fakeModelApi(calls: ToolCall[] = []): FakeModelApi {
  const results: string[] = [];
  const asked: FakeModelApi["asked"] = [];
  const offered = new Set<string>();
  const sent: string[] = [];
  const answered = new Set<string>();
  /** The places in `calls` of those that were made. */
  const made = new Set<number>();
  const judged: Pick<FakeModelApi, "judge" | "used" | "hold" | "refuse" | "refuseBeside"> = { judge: "agrees", used: { input_tokens: 1, output_tokens: 1 } };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/v1/messages")) {
        return Response.json({});
      }
      if (pathname.includes("count_tokens")) {
        return Response.json({ input_tokens: 1 });
      }
      const text = await request.text();
      sent.push(text);
      const body = JSON.parse(text) as {
        model?: string;
        stream?: boolean;
        tools?: Array<{ name: string }>;
        messages?: Array<{ content?: unknown }>;
        output_config?: { effort?: string };
        safeguards?: unknown;
      };
      for (const tool of body.tools ?? []) {
        offered.add(tool.name);
      }
      // Each once, by the id of its call: the vendor can put a message of its own behind a result.
      for (const block of (body.messages ?? []).flatMap(({ content }) => (Array.isArray(content) ? content : []))) {
        const { type, content, tool_use_id: id = "" } = block as { type?: string; content?: unknown; tool_use_id?: string };
        if (type === "tool_result" && !answered.has(id)) {
          answered.add(id);
          results.push(typeof content === "string" ? content : JSON.stringify(content));
        }
      }
      const message = {
        id: `msg_${made.size}`,
        type: "message",
        role: "assistant",
        model: body.model ?? "fake",
        content: [] as unknown[],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 } as Record<string, number>,
      };
      const mainLoop = (body.tools ?? []).some(({ name }) => name === "Bash" || name === "Read");
      if (mainLoop) {
        message.usage = judged.used;
      }
      const usage = { output_tokens: message.usage.output_tokens };
      if (mainLoop) {
        const at = asked.push({ model: body.model, effort: body.output_config?.effort }) - 1;
        await judged.hold?.(JSON.stringify(body.messages?.[0] ?? ""), at);
        const refusal = judged.refuse?.(at);
        if (refusal) {
          return refusal;
        }
      }
      const beside = mainLoop ? undefined : judged.refuseBeside?.();
      if (beside) {
        return beside;
      }
      const next = calls.findIndex((_, place) => !made.has(place));
      const words = JSON.stringify(body.messages?.[0] ?? "");
      const has = (tool: string) => (body.tools ?? []).some(({ name }) => name === tool);
      // One of a tool that only another conversation has is that one's.
      const isFor = (call: ToolCall, place: number) => (call.in === undefined ? place === next && (has(call.name) || !offered.has(call.name)) : words.includes(call.in));
      const at = calls.findIndex((call, place) => !made.has(place) && isFor(call, place));
      const due = calls[at];
      const call = mainLoop || (due?.in !== undefined && has(due.name)) ? due : undefined;
      if (!body.stream) {
        return Response.json({ ...message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      }
      if (call === undefined) {
        return sse([
          { type: "message_start", message },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
          { type: "message_stop" },
        ]);
      }
      made.add(at);
      const id = `toolu_${made.size}`;
      const verdict = body.safeguards === undefined ? {} : verdictOf(call.judge ?? judged.judge, id);
      return sse([
        { type: "message_start", message },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id, name: call.name, input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null, ...verdict }, usage },
        { type: "message_stop" },
      ]);
    },
  });
  return Object.assign(judged, { url: `http://127.0.0.1:${server.port}`, results, asked, offered, sent, stop: () => server.stop(true) });
}

/** What the vendor's process gets: `home`, so that no setting or login of this machine applies, and the fake model. */
export function vendorEnv(home: string, api: FakeModelApi): Record<string, string | undefined> {
  return {
    HOME: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: "fake",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
}

/**
 * Runs one `claude -p` turn in `cwd` with `options`, `home` as its HOME (so no
 * setting or login of this machine applies) and `env` on top. Says whether
 * the turn ended with "ok", and what the vendor printed when it did not.
 */
export async function runVendor(input: {
  cwd: string;
  home: string;
  api: FakeModelApi;
  options: VendorOptions;
  env?: Record<string, string>;
}): Promise<{ ok: boolean; output: string }> {
  const { options } = input;
  const args = [
    "-p",
    "Say ok.",
    "--output-format",
    "json",
    "--settings",
    JSON.stringify(options.settings),
    "--setting-sources",
    options.settingSources.join(","),
    ...(options.strictMcpConfig ? ["--strict-mcp-config"] : []),
    ...(options.disallowedTools?.length ? ["--disallowedTools", options.disallowedTools.join(",")] : []),
    "--permission-mode",
    "default",
  ];
  const proc = Bun.spawn([VENDOR as string, ...args], {
    cwd: input.cwd,
    env: { ...vendorEnv(input.home, input.api), ...input.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const ok = code === 0 && stdout.includes('"result":"ok"');
  return { ok, output: ok ? "" : `${stdout}\n${stderr}` };
}
