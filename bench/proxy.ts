/**
 * The counting proxy: every model request of every harness goes through it.
 *
 * It exists for two promises of the report. Tokens are counted by one method for
 * all harnesses, from what the model server itself reports. And every request
 * carries the same model name, settings (sampling, reasoning effort, thinking
 * budget) and output limit, from bench/models/<name>.json, whatever the harness
 * sent. Of the rest of a request only the fields on a list are passed on, see
 * PASSED: a field that changes how the model samples has many names, and a new
 * one would slip past a list of what to remove. What is dropped is counted by
 * name.
 *
 * A server with one slot works on one request at a time and queues the rest
 * itself, where nobody can tell which request is whose. So by default the proxy
 * passes a trial's requests on one after the other, and counts the waiting.
 *
 * A trial gets its own random path, so a request is counted for the trial that
 * made it and for no other. The path stops working when the trial is over: Harbor
 * does not stop a timed out agent inside its container, and without this it would
 * go on using the model while the tests run.
 *
 * Request and response text passes through and is never kept, only numbers are,
 * and the names of the fields that were dropped.
 */
import { randomBytes } from "node:crypto";
import type { Json } from "./lib/harnesses.ts";
import { OUTPUT_LIMITS } from "./lib/models.ts";
import { type Upstream, authorization } from "./lib/server.ts";

/** What one request cost, as the server reported it. `cached` is part of `input`. */
interface Count {
  input: number;
  cached: number | null;
  output: number;
}

/** Totals of one trial. A token total is null when the server left any part of it out. */
export interface TrialUsage {
  requests: number;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  /** Requests that used the model without the server saying how much. */
  uncounted: number;
  /** Requests answered with an error before any token was generated. */
  refused: number;
  /** Requests the server failed on (an error 500), for its own reasons or over what the model wrote. */
  failed: number;
  /** Times the server was unreachable, still loading, unable to compute, or gone in the middle of an answer. */
  server_down: number;
  /**
   * The part of `server_down` since the server last answered anything. Above zero
   * when the trial ended in an outage, zero when the harness got past it.
   */
  down_at_end: number;
  /** Requests since then that got no answer, and the server did not show that it was working on them. */
  open_at_end: number;
  /** Requests that came after the trial was over. Refused, and in no other number. */
  late: number;
  /** Requests that waited for an earlier one of the same trial to finish, and how long in all. */
  queued: number;
  queue_ms: number;
  /** Fields of the trial's requests that were not passed on, by name, and how often. */
  dropped: Record<string, number>;
}

export interface ProxyOptions {
  /** Where the model server is now, or undefined while it is not ready. Its key goes only to it. */
  upstream: () => Upstream | undefined;
  port: number;
  model: string;
  /** Sent on every request. */
  settings: Record<string, Json>;
  maxOutputTokens: number;
  /** Pass a trial's requests on one after the other. */
  oneAtATime: boolean;
}

export interface OpenTrial {
  /** The base path of this trial's endpoint. It ends in /v1. */
  path: string;
  /**
   * Ends the trial: cuts what is still running and refuses everything after. Can
   * be called again; `late` then includes what came since.
   */
  close(): Promise<TrialUsage>;
}

export interface CountingProxy {
  port: number;
  /** One trial at a time. `timeoutSec` is its agent timeout. */
  open(timeoutSec: number): OpenTrial;
  stop(): Promise<void>;
}

const API = { "chat/completions": "max_tokens", responses: "max_output_tokens", messages: "max_tokens" } as const;

/**
 * The fields of a request that are passed on as the harness sent them: what it
 * asks and how the answer comes, never how the model samples or how long it
 * thinks. The model name, the output limit and the settings of the model file
 * are set by the proxy. Anything else is dropped and counted. The lists hold what
 * the harnesses sent when they were measured (harnesses.md), and the fields
 * of the same kind that their APIs have.
 */
const PASSED: Record<keyof typeof API, string[]> = {
  "chat/completions": [
    ...["messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options"],
    ...["response_format", "stop", "store", "metadata"],
  ],
  responses: [
    ...["input", "instructions", "previous_response_id", "tools", "tool_choice", "parallel_tool_calls", "stream"],
    // Only text.format: text.verbosity changes how long the model writes.
    ...["text", "include", "store", "metadata"],
    // codex sends these. A server uses them for its cache or its logs, if at all.
    ...["prompt_cache_key", "client_metadata"],
  ],
  messages: ["messages", "system", "tools", "tool_choice", "stream", "stop_sequences", "metadata"],
};

/** A dropped field is counted under its name only when that is a plain one: a name is all that is kept of it. */
const PLAIN_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

type Body = Record<string, any>;

/**
 * Makes a request equal to every other harness's in all but its content. The
 * names of the fields it drops go into `dropped`.
 */
export function normalize(
  body: Body,
  api: keyof typeof API,
  options: Pick<ProxyOptions, "model" | "settings" | "maxOutputTokens">,
  dropped: string[] = [],
): Body {
  const { reasoning_effort: effort, ...rest } = options.settings;
  const { thinking_budget_tokens: budget, ...others } = rest;
  // In the Messages API llama-server takes the budget only in the field that Anthropic has for it.
  const settings: Body =
    api === "messages" && budget !== undefined ? { ...others, thinking: { type: "enabled", budget_tokens: budget } } : rest;
  // The Responses API has its own field for the effort. The Messages API has none that llama-server reads: there it is
  // among the settings for the chat template.
  const reasoning: Body =
    effort === undefined || api === "messages" ? {} : api === "responses" ? { reasoning: { effort } } : { reasoning_effort: effort };
  // Set by the proxy: a harness's own value of these goes without a word.
  const replaced = new Set(["model", ...OUTPUT_LIMITS, ...Object.keys(options.settings), ...Object.keys(settings), ...Object.keys(reasoning)]);
  const result: Body = {};
  for (const [name, value] of Object.entries(body)) {
    if (!PASSED[api].includes(name)) {
      if (!replaced.has(name)) dropped.push(name);
    } else if (name !== "text") result[name] = value;
    else if (typeof value !== "object" || value === null || Array.isArray(value)) dropped.push(name);
    else {
      const { format, ...rest } = value;
      dropped.push(...Object.keys(rest).map((key) => `text.${key}`));
      if (format !== undefined) result.text = { format };
    }
  }
  // A request for less output than the limit stays: it is part of how a harness
  // works (a short title, say) and gives it no advantage.
  const asked = OUTPUT_LIMITS.map((name) => body[name]).filter((value) => typeof value === "number" && value > 0);
  return {
    ...result,
    ...settings,
    ...reasoning,
    model: options.model,
    [API[api]]: Math.min(options.maxOutputTokens, ...asked),
  };
}

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

/**
 * The count in one answer, or in one event of a stream. Every API has a `usage`
 * object, under different names, and that of the Messages API leaves what was cached out of its input. llama-server also adds `timings` to the last
 * event, and that is all a chat client gets that did not ask for usage.
 */
export function readCount(message: Body): Count | undefined {
  const usage: Body | undefined = (message.response ?? message).usage;
  if (usage) {
    const input = usage.prompt_tokens ?? usage.input_tokens;
    const output = usage.completion_tokens ?? usage.output_tokens;
    if (isCount(usage.cache_read_input_tokens) && isCount(input) && isCount(output)) {
      return { input: input + usage.cache_read_input_tokens, cached: usage.cache_read_input_tokens, output };
    }
    const cached = (usage.prompt_tokens_details ?? usage.input_tokens_details)?.cached_tokens;
    if (isCount(input) && isCount(output)) return { input, output, cached: isCount(cached) ? cached : null };
  }
  const timings: Body | undefined = message.timings;
  if (timings && isCount(timings.prompt_n) && isCount(timings.cache_n) && isCount(timings.predicted_n)) {
    return { input: timings.prompt_n + timings.cache_n, cached: timings.cache_n, output: timings.predicted_n };
  }
  return undefined;
}

/**
 * What llama-server says when the computation itself fails, on a Mac mostly
 * because the GPU is out of memory (tools/server/server-context.cpp,
 * update_slots). It comes with the same status as a complaint about the model's
 * own output, and no harness can do anything about it.
 */
const COMPUTE_ERROR = "Compute error.";
const isComputeError = (message: Body | undefined): boolean =>
  (message?.error ?? message?.response?.error)?.message === COMPUTE_ERROR;

const LAST_EVENTS = ["response.completed", "response.incomplete", "response.failed", "message_stop", "error"];

/** Follows a server-sent event stream for its count and its proper end. */
class StreamReader {
  count: Count | undefined;
  ended = false;
  /** The chat API's last line came. A server may hold the connection open after it. */
  done = false;
  /** Set when the stream ended with an error in place of the rest of an answer. */
  failure: Body | undefined;
  /** The Messages API says the input when the answer begins, and the output when it ends. */
  private begun: Body | undefined;
  private line = "";
  private decoder = new TextDecoder();

  push(bytes: Uint8Array): void {
    const lines = (this.line + this.decoder.decode(bytes, { stream: true })).split("\n");
    this.line = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) this.event(line.slice(5).trim());
  }

  private event(data: string): void {
    if (data === "[DONE]") {
      this.ended = true;
      this.done = true;
      return;
    }
    let message: Body;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message === null || typeof message !== "object") return;
    if (message.error || LAST_EVENTS.includes(message.type)) this.ended = true;
    if (message.error || message.type === "error" || message.type === "response.failed") this.failure = message;
    if (message.type === "message_start") this.begun = message.message?.usage;
    const said = message.type === "message_delta" ? { usage: { ...this.begun, ...message.usage } } : message;
    // The last one wins: some servers repeat a running total in every event.
    this.count = readCount(said) ?? this.count;
  }
}

/** A request the proxy has passed on and the server has not finished. */
interface Flight {
  cut(): Promise<void>;
}

const refusal = (status: number, message: string): Response =>
  Response.json({ error: { message: `monad bench proxy: ${message}`, type: "proxy_error", code: status } }, { status });

export function startProxy(options: ProxyOptions): CountingProxy {
  const base = ({ url }: Upstream): string => url.href.replace(/\/+$/, "");
  let trial: Trial | undefined;

  /**
   * How far the server got with the request it is working on. llama-server tells
   * at /slots, and only while the request runs. With more than one request in
   * flight there is no telling which slot is whose.
   */
  async function unfinishedCount(inFlight: number, target: Upstream): Promise<Count | undefined> {
    if (inFlight !== 1) return undefined;
    try {
      const answer = await fetch(`${base(target).replace(/\/v1$/, "")}/slots`, {
        headers: authorization(target.key),
        signal: AbortSignal.timeout(15_000),
        redirect: "manual",
      });
      const slots = (await answer.json()) as Body[];
      const busy = slots.filter((slot) => slot.is_processing === true);
      if (busy.length !== 1) return undefined;
      const { n_prompt_tokens_processed: read, n_prompt_tokens_cache: cached, next_token } = busy[0]!;
      const output = (Array.isArray(next_token) ? next_token[0] : next_token)?.n_decoded;
      if (!isCount(read) || !isCount(cached) || !isCount(output)) return undefined;
      return { input: read + cached, cached, output };
    } catch {
      return undefined;
    }
  }

  class Trial implements OpenTrial {
    readonly key = randomBytes(12).toString("hex");
    readonly path = `/t/${this.key}/v1`;
    private total = { input: 0, cached: 0 as number | null, output: 0 };
    private tally = {
      ...{ requests: 0, uncounted: 0, refused: 0, failed: 0, server_down: 0, down_at_end: 0, open_at_end: 0, late: 0 },
      ...{ queued: 0, queue_ms: 0 },
    };
    private dropped: Record<string, number> = {};
    private flights = new Set<Flight>();
    /** Settles when the request that has the turn is finished. */
    private turn: Promise<void> = Promise.resolve();
    /** Requests that have the turn or wait for it. */
    private waiting = 0;
    private closed = false;
    private deadline: Timer | undefined;

    constructor(private timeoutSec: number) {}

    async close(): Promise<TrialUsage> {
      this.closed = true;
      clearTimeout(this.deadline);
      await Promise.all([...this.flights].map((flight) => flight.cut()));
      if (trial === this) trial = undefined;
      const known = this.tally.uncounted === 0;
      return {
        requests: this.tally.requests,
        input_tokens: known ? this.total.input : null,
        cached_tokens: known ? this.total.cached : null,
        output_tokens: known ? this.total.output : null,
        uncounted: this.tally.uncounted,
        refused: this.tally.refused,
        failed: this.tally.failed,
        server_down: this.tally.server_down,
        down_at_end: this.tally.down_at_end,
        open_at_end: this.tally.open_at_end,
        late: this.tally.late,
        queued: this.tally.queued,
        queue_ms: Math.round(this.tally.queue_ms),
        dropped: { ...this.dropped },
      };
    }

    /** Waits until no earlier request of this trial is in flight. Returns what gives the turn on. */
    private async takeTurn(): Promise<() => void> {
      if (!options.oneAtATime) return () => {};
      const before = this.turn;
      let release = (): void => {};
      this.turn = new Promise((resolve) => {
        release = resolve;
      });
      if (this.waiting++ > 0) {
        const since = performance.now();
        this.tally.queued++;
        await before;
        this.tally.queue_ms += performance.now() - since;
      }
      let given = false;
      return () => {
        if (given) return;
        given = true;
        this.waiting--;
        release();
      };
    }

    /** The server is up: it answered, if only that it will not do this, or it was busy answering. */
    private answered(): void {
      this.tally.down_at_end = 0;
      this.tally.open_at_end = 0;
    }

    private down(): void {
      this.tally.server_down++;
      this.tally.down_at_end++;
      this.tally.open_at_end++;
    }

    /** The server failed on one request. Its tokens, if there were any, are unknown. */
    private failed(error: Body | undefined, count?: Count): void {
      this.add(count);
      if (isComputeError(error)) this.down();
      else {
        this.tally.failed++;
        this.tally.open_at_end++;
      }
    }

    private add(count: Count | undefined): void {
      if (!count) {
        this.tally.uncounted++;
        return;
      }
      this.total.input += count.input;
      this.total.output += count.output;
      this.total.cached = this.total.cached === null || count.cached === null ? null : this.total.cached + count.cached;
    }

    async handle(request: Request, resource: string): Promise<Response> {
      const body: unknown = request.method === "POST" ? await request.json().catch(() => undefined) : undefined;
      if (this.closed) {
        this.tally.late++;
        return refusal(410, "this trial is over");
      }
      if (request.method === "GET" && resource === "models") {
        const target = options.upstream();
        const answer =
          target &&
          (await fetch(`${base(target)}/models`, { headers: authorization(target.key), redirect: "manual" }).catch(
            () => undefined,
          ));
        return answer?.ok ? Response.json(await answer.json()) : refusal(502, "the model server does not answer");
      }
      const countable = Object.hasOwn(API, resource) && body !== null && typeof body === "object";
      const release = countable ? await this.takeTurn() : () => {};
      // A client that gave up while it waited sent nothing.
      if (request.signal.aborted) {
        release();
        return refusal(499, "the client went away");
      }
      // Nothing may wait between this check and the request joining `flights`,
      // or it could slip past close().
      if (this.closed) {
        release();
        this.tally.late++;
        return refusal(410, "this trial is over");
      }
      this.tally.requests++;
      // A backstop, a little late because it starts at the first request. The
      // runner closes the trial as soon as Harbor reports the timeout.
      this.deadline ??= setTimeout(() => void this.close(), this.timeoutSec * 1000);
      if (!countable) {
        // Anything else could use the model without being counted.
        this.tally.refused++;
        return refusal(404, `only ${Object.keys(API).join(" and ")} can be counted`);
      }
      return this.forward(request, resource as keyof typeof API, body as Body, release);
    }

    private async forward(request: Request, api: keyof typeof API, body: Body, release: () => void): Promise<Response> {
      const target = options.upstream();
      if (!target) {
        // Taken away for someone else, or lost. The runner does not count such a trial.
        this.down();
        release();
        return refusal(503, "the model server is not ready");
      }
      const connection = new AbortController();
      let cutting: Promise<void> | undefined;
      let settled = false;
      const settle = (record: () => void): void => {
        if (settled) return;
        settled = true;
        this.flights.delete(flight);
        record();
        release();
      };
      const serverDied = (count?: Count): void =>
        settle(() => {
          this.down();
          this.add(count);
        });
      const flight: Flight = {
        // The server is asked first and the connection dropped after, because a
        // dropped request is gone from the server. An answer that completes in
        // between is counted as usual.
        cut: async () => {
          if (settled) return connection.abort();
          cutting ??= unfinishedCount(this.flights.size, target).then((count) => {
            settle(() => {
              this.add(count);
              // With a count, the server was at work on it.
              if (count) this.answered();
              else this.tally.open_at_end++;
            });
            connection.abort();
          });
          return cutting;
        },
      };
      this.flights.add(flight);
      request.signal.addEventListener("abort", () => void flight.cut());

      const dropped: string[] = [];
      const sent = JSON.stringify(normalize(body, api, options, dropped));
      for (const name of dropped) {
        const key = PLAIN_NAME.test(name) ? name : "(a name that is not plain)";
        this.dropped[key] = (this.dropped[key] ?? 0) + 1;
      }
      let answer: Response;
      try {
        answer = await fetch(`${base(target)}/${api}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...authorization(target.key) },
          body: sent,
          signal: connection.signal,
          // A redirect could lead to a server that was never checked.
          redirect: "manual",
          // Bun gives up after five minutes by default. A slow model may need more.
          timeout: false,
        } as RequestInit);
      } catch (error) {
        if (!cutting) {
          if ((error as { code?: string }).code === "ConnectionRefused") settle(() => this.down());
          else serverDied();
        }
        return refusal(502, "the model server does not answer");
      }

      const type = answer.headers.get("content-type") ?? "application/json";
      if (answer.ok && type.includes("event-stream")) {
        return new Response(this.follow(answer.body!, flight, settle, serverDied, () => cutting !== undefined), {
          headers: { "content-type": type, "cache-control": "no-cache" },
        });
      }
      let text: string;
      try {
        text = await answer.text();
      } catch {
        if (!cutting) serverDied();
        return refusal(502, "the model server closed the connection");
      }
      if (answer.ok) {
        settle(() => {
          this.add(readCount(parse(text) ?? {}));
          this.answered();
        });
        return new Response(text, { headers: { "content-type": type } });
      }
      settle(() => {
        if ([502, 503, 504].includes(answer.status)) this.down();
        else if (answer.status >= 500) this.failed(parse(text));
        else {
          this.tally.refused++;
          this.answered();
        }
      });
      if (answer.status < 400) return refusal(502, "the model server sent a redirect");
      return new Response(text, { status: answer.status, headers: { "content-type": type } });
    }

    /** Passes a stream on byte for byte and reads along. */
    private follow(
      source: ReadableStream<Uint8Array>,
      flight: Flight,
      settle: (record: () => void) => void,
      serverDied: (count?: Count) => void,
      isCut: () => boolean,
    ): ReadableStream<Uint8Array> {
      const reader = new StreamReader();
      let clientGone = false;
      return new ReadableStream<Uint8Array>({
        start: async (client) => {
          let broken = false;
          try {
            for await (const bytes of source) {
              reader.push(bytes);
              // Before the client sees the end: it may hang up on it at once.
              if (reader.ended) {
                settle(() => {
                  if (reader.failure) this.failed(reader.failure, reader.count);
                  else {
                    this.add(reader.count);
                    this.answered();
                  }
                });
              }
              if (!clientGone) client.enqueue(bytes);
              // Some servers hold the connection open after the last line, and some
              // clients wait for it to close.
              if (reader.done) {
                await flight.cut();
                break;
              }
            }
          } catch {
            // Dropping the connection on purpose is no break.
            broken = !reader.done;
          }
          if (!reader.ended && !isCut()) serverDied(reader.count);
          if (clientGone) return;
          if (broken) client.error(new Error("the model server closed the connection"));
          else client.close();
        },
        cancel: () => {
          clientGone = true;
          return flight.cut();
        },
      });
    }
  }

  function parse(text: string): Body | undefined {
    try {
      const message: unknown = JSON.parse(text);
      return message !== null && typeof message === "object" ? (message as Body) : undefined;
    } catch {
      return undefined;
    }
  }

  // Trials that are over, so that a late request is told apart from a wrong path.
  const over = new Map<string, Trial>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    // A connection may stay silent for as long as the model thinks.
    idleTimeout: 0,
    async fetch(request) {
      const [, key, resource] = /^\/t\/([0-9a-f]+)\/v1\/(.+)$/.exec(new URL(request.url).pathname) ?? [];
      const target = trial && trial.key === key ? trial : over.get(key ?? "");
      return target && resource ? target.handle(request, resource) : refusal(404, "no such trial");
    },
    error: () => refusal(500, "internal error"),
  });

  return {
    port: server.port!,
    open(timeoutSec) {
      if (trial) throw new Error("a trial is open already");
      trial = new Trial(timeoutSec);
      over.set(trial.key, trial);
      return trial;
    },
    stop: async () => {
      await trial?.close();
      await server.stop(true);
    },
  };
}
