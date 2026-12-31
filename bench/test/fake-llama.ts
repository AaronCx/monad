/**
 * A stand-in for llama-server. Field names, event order and status codes follow
 * its source (tools/server/server-task.cpp, server-context.cpp, server-http.cpp
 * at December 2026). It holds no model: the caller says what each answer costs.
 */

export interface Answer {
  /** usage.prompt_tokens, the cached part of it, and usage.completion_tokens. */
  prompt: number;
  cached: number;
  output: number;
  /**
   * - "hang": starts (a stream sends its first event) and never finishes.
   * - "die": a stream whose connection breaks after the first event.
   * - "error": a stream that ends with an error event about the model's output.
   * - "compute-error": a stream that ends because the computation failed.
   * - "linger": a complete stream whose connection stays open.
   */
  ending?: "hang" | "die" | "error" | "compute-error" | "linger";
  /** Answer with this status and no model output. 500 alone is a complaint about the model's output. */
  status?: number;
}

export interface FakeLlama {
  /** Ends in /v1. */
  url: string;
  /** The bodies that arrived, parsed. */
  requests: Record<string, any>[];
  /** Headers of the last request. */
  headers: Headers | undefined;
  /** Requests whose connection the proxy dropped. */
  dropped: number;
  next: (answer: Answer) => void;
  /** From now on every computation fails, as with a GPU out of memory. The GET endpoints still work. */
  broken: boolean;
  /** Answers /props with this status once. */
  propsFailure: number | undefined;
  /** What /slots says while a request hangs. Undefined turns the endpoint off. */
  slots: object[] | undefined;
  /** Called when a request for /v1/completions arrives, before it is answered. */
  onCompletion: (() => void) | undefined;
  stop(): void;
}

/** One busy slot as llama-server lists it, with the fields a reader needs. */
export const busySlot = (processed: number, cached: number, decoded: number): object => ({
  id: 0,
  n_ctx: 32768,
  speculative: false,
  is_processing: true,
  id_task: 7,
  n_prompt_tokens: processed + cached + decoded,
  n_prompt_tokens_processed: processed,
  n_prompt_tokens_cache: cached,
  next_token: [{ has_next_token: true, has_new_line: false, n_remain: 8000, n_decoded: decoded }],
});

const MODEL = "test-model";
const COMPUTE_ERROR = { code: 500, message: "Compute error.", type: "server_error" };
const PARSE_ERROR = { code: 500, message: "failed to parse the output", type: "server_error" };

export function startFakeLlama(port = 0): FakeLlama {
  const queue: Answer[] = [];
  const encode = (text: string) => new TextEncoder().encode(text);

  const timings = ({ prompt, cached, output }: Answer) => ({
    cache_n: cached,
    prompt_n: prompt - cached,
    prompt_ms: 30.958,
    prompt_per_token_ms: 30.958,
    prompt_per_second: 32.3,
    predicted_n: output,
    predicted_ms: 661.064,
    predicted_per_token_ms: 18.88,
    predicted_per_second: 52.94,
  });
  const chatUsage = ({ prompt, cached, output }: Answer) => ({
    completion_tokens: output,
    prompt_tokens: prompt,
    total_tokens: prompt + output,
    prompt_tokens_details: { cached_tokens: cached },
  });
  const responsesUsage = ({ prompt, cached, output }: Answer) => ({
    input_tokens: prompt,
    output_tokens: output,
    total_tokens: prompt + output,
    input_tokens_details: { cached_tokens: cached },
  });

  // The input leaves out what was cached.
  const messagesUsage = ({ prompt, cached, output }: Answer) => ({
    cache_read_input_tokens: cached,
    input_tokens: prompt - cached,
    output_tokens: output,
  });

  function chatEvents(answer: Answer, includeUsage: boolean): string[] {
    const chunk = (choices: object[], extra: object = {}) =>
      `data: ${JSON.stringify({ choices, created: 1, id: "chatcmpl-1", model: MODEL, system_fingerprint: "b1-abc", object: "chat.completion.chunk", ...extra })}\n\n`;
    const choice = (delta: object, finish_reason: string | null = null) => [{ finish_reason, index: 0, delta }];
    const first = chunk(choice({ role: "assistant", content: null }));
    // A model can write anything, also what looks like a count.
    const text = chunk(choice({ content: 'secret answer "usage": {"prompt_tokens": 999999}' }));
    const last = includeUsage
      ? chunk(choice({}, "stop")) + chunk([], { usage: chatUsage(answer), timings: timings(answer) })
      : chunk(choice({}, "stop"), { timings: timings(answer) });
    return [first, text, last, "data: [DONE]\n\n"];
  }

  function responsesEvents(answer: Answer): string[] {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const response = { id: "resp_1", object: "response", created_at: 1, model: MODEL, output: [] };
    return [
      event("response.created", { response: { ...response, status: "in_progress" } }),
      event("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "secret" }),
      event("response.completed", {
        response: { ...response, status: "completed", usage: responsesUsage(answer) },
        timings: timings(answer),
      }),
    ];
  }

  function messagesEvents(answer: Answer): string[] {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const message = { id: "msg_1", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null };
    return [
      // The output is not known yet.
      event("message_start", { message: { ...message, usage: { ...messagesUsage(answer), output_tokens: 0 } } }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "secret" } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: answer.output } }),
      event("message_stop", {}),
    ];
  }

  const fake: FakeLlama = {
    url: "",
    requests: [],
    headers: undefined,
    dropped: 0,
    next: (answer) => queue.push(answer),
    broken: false,
    propsFailure: undefined,
    slots: undefined,
    onCompletion: undefined,
    stop: () => void server.stop(true),
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") return Response.json({ object: "list", data: [{ id: MODEL, object: "model" }] });
      if (path === "/props") {
        const status = fake.propsFailure;
        fake.propsFailure = undefined;
        if (status) return new Response("", { status });
        return Response.json({
          default_generation_settings: { n_ctx: 32768 },
          total_slots: 1,
          model_path: "/somewhere/private/test-model-Q4_K_M.gguf",
          build_info: "b13171-abcdef",
        });
      }
      if (path === "/slots") {
        const message = "This server does not support slots endpoint. Start it with `--slots`";
        return fake.slots
          ? Response.json(fake.slots)
          : Response.json({ error: { code: 501, message, type: "not_supported_error" } }, { status: 501 });
      }
      const body = (await request.json()) as Record<string, any>;
      if (path === "/v1/completions") fake.onCompletion?.();
      if (fake.broken) return Response.json({ error: COMPUTE_ERROR }, { status: 500 });
      if (path === "/v1/completions") {
        return Response.json({ object: "text_completion", choices: [{ text: "x", index: 0, finish_reason: "length" }] });
      }
      fake.requests.push(body);
      fake.headers = request.headers;
      const answer = queue.shift() ?? { prompt: 100, cached: 0, output: 10 };
      if (answer.status) {
        const unavailable = { message: "Loading model", type: "unavailable_error", code: 503 };
        const refused = { message: "request exceeds the available context size", type: "exceed_context_size_error" };
        const compute = answer.ending === "compute-error";
        const error =
          answer.status === 503
            ? unavailable
            : answer.status === 500
              ? compute ? COMPUTE_ERROR : PARSE_ERROR
              : { code: answer.status, ...refused };
        return Response.json({ error }, { status: answer.status });
      }
      const chat = path === "/v1/chat/completions";
      const messages = path === "/v1/messages";
      if (!body.stream) {
        if (answer.ending === "hang") {
          await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
          fake.dropped++;
          return new Response();
        }
        if (messages) {
          const content = [{ type: "text", text: "secret" }];
          return Response.json({ id: "msg_1", type: "message", role: "assistant", content, usage: messagesUsage(answer) });
        }
        return Response.json(
          chat
            ? {
                choices: [{ finish_reason: "stop", index: 0, message: { role: "assistant", content: "secret" } }],
                created: 1,
                model: MODEL,
                object: "chat.completion",
                usage: chatUsage(answer),
                id: "chatcmpl-1",
                timings: timings(answer),
              }
            : { id: "resp_1", object: "response", output: [], status: "completed", usage: responsesUsage(answer) },
        );
      }
      const events = chat
        ? chatEvents(answer, body.stream_options?.include_usage === true)
        : messages
          ? messagesEvents(answer)
          : responsesEvents(answer);
      const stream = new ReadableStream<Uint8Array>({
        async start(out) {
          // The server pings a silent stream with comments.
          out.enqueue(encode(`:\n\n${events[0]}`));
          if (answer.ending === "hang") return;
          await Bun.sleep(20);
          if (answer.ending === "die") return out.error(new Error("crash"));
          if (answer.ending === "error" || answer.ending === "compute-error") {
            const error = answer.ending === "error" ? PARSE_ERROR : COMPUTE_ERROR;
            out.enqueue(encode(`data: ${JSON.stringify({ error })}\n\n`));
          } else {
            const rest = encode(events.slice(1).join(""));
            // Cut in the middle of a line, as a network does.
            out.enqueue(rest.slice(0, rest.length - 100));
            await Bun.sleep(5);
            out.enqueue(rest.slice(rest.length - 100));
            if (answer.ending === "linger") return;
          }
          out.close();
        },
        cancel() {
          fake.dropped++;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}/v1`;
  return fake;
}
