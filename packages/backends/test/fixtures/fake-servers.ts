/**
 * A fake LM Studio, llama.cpp and vLLM, each on a free port of loopback. What they answer was measured on the real programs on
 * 2026-12-24 (decision record 0017, "Other model servers"): LM Studio's daemon llmster 0.1.6-1, llama.cpp's llama-server v1.2.0
 * (b13368-7b923e60a), alone and as a router, and vLLM 0.35.0 for the processor.
 *
 * - LM Studio says who it is on /lmstudio-greeting, answers a page that it does not have with 200 and an error, and loads a model
 *   when a chat for it comes. A name that it does not know, or a model that it may not load by itself, is answered by another
 *   model that is loaded, with 200 and that one's name. A model that it loads ends the answers of the one before, and of two that come
 *   at once one fails.
 * - llama-server looks at no name: whatever is asked for, the model that is loaded answers. As a router it knows the names. While
 *   it loads, every page is a 503. A tool for a model without tools is left out without a word.
 * - vLLM knows its names. An adapter beside its model has that as its parent, and no size. It refuses tools when it was started without a parser for them.
 * - A picture is a part of a message, as a data URL. One counts as many tokens as with Gemma, whatever its size. A model without
 *   `vision` refuses it, in the words of llama.cpp's source: what the others say was not measured.
 * - llama.cpp and vLLM refuse a chat that is too long. An old llama.cpp cuts it (`cuts`). LM Studio leaves out what is between the first
 *   message of the person and the last message of all, with 200, and refuses only what is still too long then. For a model of MLX it
 *   gives no number.
 *
 * What they say to a chat follows from the last message of the person:
 *
 *   "read ..."     a read_file call for README.md, its arguments in pieces, then "result: <its first line>"
 *   "stall ..."    one word, then nothing
 *   "wait ..."     one word, and the rest when the test says so (`goOn`)
 *   "drop ..."     one word, and the connection ends
 *   "crowd ..."    one word, then llama.cpp's error of a memory that several chats filled together
 *   "cut ..."      a thought that ends at the limit of the answer. Behind an answer that was begun for it, the rest of that
 *   "list ..."     the same with the first line of a list. Its line break comes once more with the rest, as from llama.cpp b13171
 *   "quit ..."     one word, then what llama.cpp says when it is told to stop. LM Studio passes on both in its own words
 *   anything else  "echo: <the message>" in two pieces
 */
type Json = Record<string, any>;

export interface ServerAsked {
  method: string;
  /** With what comes after the "?". */
  path: string;
  authorization: string | null;
  body: Json;
  /** Whether the client has closed the connection before the answer was complete. */
  aborted: boolean;
}

const PICTURE = 256;
/** The words of a message, whose pictures have none. */
const wordsOf = (content: unknown): string => (Array.isArray(content) ? content.flatMap(({ text }: Json) => text ?? []).join("\n") : String(content ?? ""));
const picturesIn = (messages: Json[]): number => messages.flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type }: Json) => type === "image_url").length;
const NOT_SEEN = "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj";
const charsOf = (...sent: unknown[]) => sent.map((each) => JSON.stringify(each ?? "").length).reduce((a, b) => a + b);
const tokensOf = (messages: Json[], tools?: unknown) =>
  Math.ceil(charsOf(messages.map((message) => (Array.isArray(message.content) ? { ...message, content: wordsOf(message.content) } : message)), tools) / 4) + PICTURE * picturesIn(messages);
/** About as a real one counts: eight letters of a word are one, and so are three signs, and each digit, with the space before it. */
const countOf = (text: string) => text.match(/ ?(?:[a-z_]{1,8}|\d|[^a-z_\d ]{1,3})| /gi)?.length ?? 0;

type Delta = Json | "silence" | "wait" | "gone" | "crowd" | "quit";

/** What the model writes, and how it ends. */
function deltasOf(messages: Json[], hasTools: boolean): { deltas: Delta[]; finish: string } {
  const at = messages.findLastIndex(({ role }) => role === "user");
  const text = wordsOf(messages[at]?.content);
  const results = messages.slice(at).filter(({ role }) => role === "tool");
  const word = text.split(" ", 1)[0];
  if (word === "stall") return { deltas: [{ content: "one" }, "silence"], finish: "" };
  if (word === "wait") return { deltas: [{ content: "one" }, "wait", { content: " two" }], finish: "stop" };
  if (word === "drop") return { deltas: [{ content: "one" }, "gone"], finish: "" };
  if (word === "quit") return { deltas: [{ content: "one" }, "quit"], finish: "" };
  const isBegun = messages.at(-1)?.role === "assistant";
  if (word === "list" && isBegun) return { deltas: [{ content: `${hasTools ? /\n{0,2}$/.exec(wordsOf(messages.at(-1)?.content)) : ""}2. two` }], finish: "stop" };
  if (word === "list") return { deltas: [{ content: "1. one" }, { content: "\n" }], finish: "length" };
  if (word === "cut" && isBegun) return { deltas: [{ content: " write the sum." }], finish: "stop" };
  if (word === "cut") return { deltas: [{ reasoning_content: "The sum is" }, { reasoning_content: " 50, so" }], finish: "length" };
  if (word === "crowd") return { deltas: [{ content: "one" }, "crowd"], finish: "" };
  if (word === "read" && results.length === 0 && hasTools) {
    const call = (part: Json) => ({ tool_calls: [{ index: 0, ...part }] });
    return {
      deltas: [
        { reasoning_content: "I look. " },
        call({ id: "call_1", type: "function", function: { name: "read_file", arguments: "" } }),
        call({ function: { arguments: '{"path":' } }),
        call({ function: { arguments: '"README.md"}' } }),
      ],
      finish: "tool_calls",
    };
  }
  const said = results.length > 0 ? ["result: ", String(results.at(-1)?.content).split("\n", 1)[0]] : ["echo: ", text];
  return { deltas: said.map((content) => ({ content })), finish: "stop" };
}

interface Answering {
  /** What it read. */
  tokens?: number;
  /** Until the test lets it go on. */
  goOn?: Promise<unknown>;
  /** LM Studio's own: the words with which it ends an answer when it takes the model away. */
  taken?: Promise<string>;
}

/** An answer in OpenAI's form, by the model that `model` says. */
function answerOf(body: Json, model: string, hasTools: boolean, asked: ServerAsked, { tokens, goOn, taken }: Answering = {}): Response {
  const isLmStudio = taken !== undefined;
  const { deltas, finish } = deltasOf(body.messages, hasTools);
  const usage = { prompt_tokens: tokens ?? tokensOf(body.messages, hasTools ? body.tools : undefined), completion_tokens: 7, total_tokens: 0 };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1_798_099_632, model, system_fingerprint: "fake" };
  if (body.stream !== true) {
    const content = deltas.flatMap((delta) => (typeof delta === "object" && delta.content ? [delta.content] : [])).join("");
    return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish || "stop" }], usage });
  }
  const line = (data: unknown) => new TextEncoder().encode(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  const chunk = (delta: Json, finish_reason: string | null = null) => line({ ...base, choices: [{ index: 0, delta, finish_reason }] });
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const delta of deltas) {
          if (delta === "silence") return;
          if (delta === "wait") {
            const message = await Promise.race([goOn, taken]);
            if (typeof message === "string") {
              controller.enqueue(new TextEncoder().encode(`event: error\ndata: ${JSON.stringify({ error: { message }, message })}\n\n`));
              return controller.close();
            }
            continue;
          }
          if (delta === "gone") return controller.error(new Error("gone"));
          if (delta === "quit" || delta === "crowd") {
            const error =
              delta === "quit"
                ? { code: 503, message: "server is shutting down", type: "unavailable_error" }
                : { code: 500, message: "Context size has been exceeded.", type: "server_error" };
            const message = `Engine protocol predict stream returned an error: ${JSON.stringify(error)}`;
            controller.enqueue(isLmStudio ? new TextEncoder().encode(`event: error\ndata: ${JSON.stringify({ error: { message }, message })}\n\n`) : line({ error }));
            return controller.close();
          }
          controller.enqueue(chunk(delta));
          await Bun.sleep(0);
        }
        controller.enqueue(chunk({}, finish));
        controller.enqueue(line({ ...base, choices: [], usage }));
        controller.enqueue(line("[DONE]"));
        controller.close();
      },
      cancel() {
        asked.aborted = true;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function serve(port: number, answer: (asked: ServerAsked, url: URL) => Response | Promise<Response>, headers: Record<string, string>) {
  const requests: ServerAsked[] = [];
  /** The paths that get no answer. */
  const silent: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    development: false,
    error: () => new Response(null, { status: 500 }), // "drop" is no news.
    async fetch(http) {
      const url = new URL(http.url);
      const text = await http.text();
      const asked: ServerAsked = {
        method: http.method,
        path: `${url.pathname}${url.search}`,
        authorization: http.headers.get("authorization"),
        body: text === "" ? {} : JSON.parse(text),
        aborted: false,
      };
      requests.push(asked);
      http.signal.addEventListener("abort", () => {
        asked.aborted = true;
      });
      if (silent.includes(url.pathname)) {
        return await new Promise<Response>(() => {});
      }
      const response = await answer(asked, url);
      for (const [name, value] of Object.entries(headers)) {
        response.headers.set(name, value);
      }
      return response;
    },
  });
  return {
    /** The address of its OpenAI interface, as people write it down. */
    url: `http://127.0.0.1:${server.port}/v1`,
    port: String(server.port),
    requests,
    silent,
    paths: () => requests.map(({ method, path }) => `${method} ${path}`),
    /** The requests that had a chat of monad's loop in them: the ones that load a model have one word. */
    chats: () => requests.filter(({ path, body }) => path === "/v1/chat/completions" && body.stream === true),
    /** Those that only ask how long a text is. */
    counts: () => requests.filter(({ path, body }) => path === "/v1/chat/completions" && body.stream !== true && body.messages[0].content !== "Hi"),
    stop: () => server.stop(true),
  };
}

export interface FakeLmModel {
  /** The most that it holds. */
  max: number;
  type?: "llm" | "embedding";
  tools?: boolean;
  vision?: boolean;
  /** Those that are loaded, by their ids, with their sizes. */
  loaded?: Record<string, number>;
  /** More than this does not fit into the memory. */
  most?: number;
  /** What its file is; null where it has none. */
  format?: string | null;
  size?: number;
}

const NO_PAGE = (method: string, path: string, status = 200) => Response.json({ error: `Unexpected endpoint or method. (${method} ${path})` }, { status });
const NO_MODEL = { error: { message: "No models loaded. Please load a model in the developer page or use the 'lms load' command.", type: "invalid_request_error", param: "model", code: null } };
const LM_USUAL = 8192;

/** LM Studio. `jit`: whether it loads a model when a chat for it comes, which is so unless its person says otherwise. */
export function startFakeLmStudio(options: { models?: Record<string, FakeLmModel>; jit?: boolean; port?: number; loadMs?: number } = {}) {
  const state = {
    models: options.models ?? { "qwen3-0.6b": { max: 40_960, tools: true } },
    jit: options.jit ?? true,
    /** Before 0.4.0 it had no /api/v1. */
    old: false,
    /** It wants a token for everything but its greeting: this one, or one that nobody has. */
    key: undefined as string | undefined,
    locked: false,
    loadMs: options.loadMs ?? 0,
    /** The chats of which it left a part out. */
    cut: 0,
    /** Lets the answers go on that wait. */
    goOn: Promise.withResolvers<void>(),
  };
  /** Ends the answers that run. */
  let taken = Promise.withResolvers<string>();
  let isLoading = false;
  const loadedNow = () => Object.entries(state.models).flatMap(([key, { loaded = {} }]) => Object.entries(loaded).map(([id, size]) => ({ key, id, size })));
  const find = (name: string) => loadedNow().find(({ id }) => id === name) ?? loadedNow().find(({ key }) => key === name);
  const refuse = (message: string, status: number, more: Json = {}) => Response.json({ error: { message, type: "invalid_request", param: "model", ...more } }, { status });

  /** Takes every model out of the memory. */
  function take(words = "Model unloaded by user or API request."): void {
    for (const each of Object.values(state.models)) {
      each.loaded = {};
    }
    taken.resolve(words);
    taken = Promise.withResolvers<string>();
  }

  /** A model that a chat brings in takes the place of the one before. */
  async function load(key: string, wanted: number): Promise<Response | undefined> {
    const model = state.models[key] as FakeLmModel;
    const size = Math.min(wanted, model.max);
    if (size > (model.most ?? Number.POSITIVE_INFINITY)) {
      return refuse(
        `Failed to load model "${key}". Error: Model loading was stopped due to insufficient system resources. Under the current settings, this model requires approximately 26.87 GB of memory, and continuing to load it would likely overload your system and cause it to freeze. If you think this is incorrect, you can adjust the model loading guardrails in settings.`,
        400,
      );
    }
    if (isLoading) {
      return Response.json({ error: { message: "Model does not exist.", type: "internal_error", code: "unknown", param: null } }, { status: 500 });
    }
    isLoading = true;
    take('Engine protocol predict stream returned an error: {"code":503,"message":"server is shutting down","type":"unavailable_error"}');
    await Bun.sleep(state.loadMs);
    isLoading = false;
    model.loaded = { [key]: size };
    return undefined;
  }

  const server = serve(options.port ?? 0, async (asked, { pathname: path }) => {
    const { method, body } = asked;
    if (path === "/lmstudio-greeting") {
      return Response.json({ lmstudio: true });
    }
    if (state.locked || (state.key !== undefined && asked.authorization !== `Bearer ${state.key}`)) {
      return Response.json({ error: { message: "Unauthorized", type: "invalid_request" } }, { status: 401 });
    }
    if (path === "/v1/models") {
      const ids = [...loadedNow().map(({ id }) => id), ...(state.jit ? Object.keys(state.models) : [])];
      return Response.json({ data: [...new Set(ids)].map((id) => ({ id, object: "model", owned_by: "organization_owner" })), object: "list" });
    }
    if (path === "/api/v1/models" && !state.old) {
      return Response.json({
        models: Object.entries(state.models).map(([key, { type = "llm", max, tools = false, vision = false, loaded = {}, format = "gguf", size = 396_705_472 }]) => ({
          type,
          publisher: "someone",
          key,
          display_name: `The ${key}`,
          ...(type === "llm" ? { architecture: "fake" } : {}),
          quantization: { name: "Q4_K_M", bits_per_weight: 4 },
          size_bytes: size,
          params_string: "0.6B",
          loaded_instances: Object.entries(loaded).map(([id, context_length]) => ({ id, engine: "llama.cpp", config: { context_length, eval_batch_size: 2048, parallel: 4 }, remaining_ttl_seconds: 3600 })),
          max_context_length: max,
          format,
          ...(type === "llm" ? { capabilities: { vision, trained_for_tool_use: tools }, description: null } : {}),
        })),
      });
    }
    if (method === "POST" && path === "/api/v1/chat" && !state.old) {
      const { model, context_length = LM_USUAL } = body;
      const found = find(model);
      if (!found || found.size !== Math.min(context_length, (state.models[found.key] as FakeLmModel).max)) {
        if (!state.jit) {
          return refuse(
            `Invalid model identifier "${model}". No matching loaded model found, and just-in-time (JIT) model loading is disabled. Ensure you have this model loaded first. JIT loading can be enabled in LM Studio Server Settings.`,
            404,
            { code: "model_not_found" },
          );
        }
        if (!state.models[model]) {
          return refuse(`Invalid model identifier "${model}". Please specify a valid downloaded model (e.g., qwen3-0.6b).`, 404, { code: "model_not_found" });
        }
        const refusal = await load(model, context_length);
        if (refusal) {
          return refusal;
        }
      }
      return Response.json({ model_instance_id: model, output: [], stats: { input_tokens: 9, total_output_tokens: 1 } });
    }
    if (method === "POST" && path === "/v1/chat/completions") {
      if (state.jit && state.models[body.model] && !find(body.model)) {
        const refusal = await load(body.model, LM_USUAL);
        if (refusal) {
          return refusal;
        }
      }
      const found = find(body.model) ?? loadedNow()[0]; // It takes another one without a word.
      if (!found) {
        return Response.json(NO_MODEL, { status: 400 });
      }
      if (picturesIn(body.messages) > 0 && !state.models[found.key]?.vision) {
        return refuse(NOT_SEEN, 400);
      }
      const n_ctx = found.size;
      const read = (messages: Json[]) =>
        countOf([JSON.stringify(body.tools ?? ""), ...messages.map(({ role, content, tool_calls }) => `${role} ${wordsOf(content)} ${JSON.stringify(tool_calls ?? "")}`)].join("\n")) + PICTURE * picturesIn(messages);
      const all = read(body.messages);
      const first = body.messages.findIndex(({ role }: Json) => role === "user");
      const n_prompt_tokens = all < n_ctx ? all : read([...body.messages.slice(0, first + 1), ...body.messages.slice(first + 1).slice(-1)]);
      if (n_prompt_tokens >= n_ctx && state.models[found.key]?.format === "mlx") {
        const message = "The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input";
        return Response.json({ error: message }, { status: 400 });
      }
      if (n_prompt_tokens >= n_ctx) {
        const inner = { error: { code: 400, message: `request (${n_prompt_tokens} tokens) exceeds the available context size (${n_ctx} tokens), try increasing it`, type: "exceed_context_size_error", n_prompt_tokens, n_ctx } };
        const message = `Engine protocol predict request returned 400: ${JSON.stringify(inner)}`;
        return body.stream
          ? new Response(`event: error\ndata: ${JSON.stringify({ error: { message }, message })}\n\n`, { headers: { "content-type": "text/event-stream" } })
          : Response.json({ error: message }, { status: 400 });
      }
      state.cut += all < n_ctx ? 0 : 1;
      return answerOf(body, found.id, body.tools?.length > 0, asked, { tokens: n_prompt_tokens, goOn: state.goOn.promise, taken: taken.promise });
    }
    return NO_PAGE(method, path, path.startsWith("/api/v1/") && !state.old ? 404 : 200);
  }, { "x-powered-by": "Express" });
  return { ...server, state, take };
}

export interface FakeGguf {
  /** What it holds as it is loaded now, or as a router would load it. */
  size: number;
  tools?: boolean;
  vision?: boolean;
  aliases?: string[];
  /** Of a router's model: "loaded" where it says nothing else. */
  status?: "loaded" | "unloaded" | "loading" | "sleeping" | "downloading" | "incomplete";
  /** What it gives: text, but for a voice. */
  out?: string[];
  /** Its program ends as it is loaded. */
  broken?: boolean;
}

const llamaError = (code: number, message: string, type: string, more: Json = {}) => Response.json({ error: { message, type, code, ...more } }, { status: code });

/** llama-server: with one model, or as a router (`router`) that has several and loads them. */
export function startFakeLlama(options: { models?: Record<string, FakeGguf>; router?: boolean; port?: number } = {}) {
  const state = {
    models: options.models ?? { "/Users/somebody/models/Qwen3-0.6B-Q4_K_M.gguf": { size: 8192, tools: true } },
    loading: false,
    /** Whether a router loads a model when it is asked for. */
    autoload: true,
    /** One of before 2025 says none. */
    build: "b13368-7b923e60a" as string | undefined,
    /** One of before 2026 does not say what a chat template can do. */
    caps: true,
    /** One of before b6206, or with --context-shift until 2026, leaves the beginning of a long chat out. */
    cuts: false,
    cut: 0,
    key: undefined as string | undefined,
    /** What it says to every chat, in place of an answer. */
    trouble: undefined as string | undefined,
  };
  const find = (name: string) => Object.entries(state.models).find(([id, { aliases = [] }]) => id === name || aliases.includes(name));
  const isLoaded = ({ status = "loaded" }: FakeGguf) => status === "loaded" || status === "sleeping";
  const props = (id: string, { size, tools = false, vision = false }: FakeGguf) =>
    Response.json({
      default_generation_settings: { params: { n_keep: 0 }, n_ctx: size },
      total_slots: 4,
      model_alias: id,
      model_path: id,
      modalities: { vision, audio: false },
      chat_template: "{% for message in messages %}...",
      ...(state.caps ? { chat_template_caps: { supports_tools: tools, supports_tool_calls: tools, supports_system_role: true } } : {}),
      build_info: state.build,
      is_sleeping: false,
    });
  const architecture = ({ out = ["text"], vision }: FakeGguf) => ({ input_modalities: ["text", ...(vision ? ["image"] : [])], output_modalities: out });

  const server = serve(options.port ?? 0, async (asked, { pathname: path, searchParams }) => {
    const { method, body } = asked;
    if (state.key !== undefined && asked.authorization !== `Bearer ${state.key}`) {
      return llamaError(401, "Invalid API Key", "authentication_error");
    }
    if (state.loading) {
      return llamaError(503, "Loading model", "unavailable_error");
    }
    if (method === "GET" && path === "/props") {
      if (!options.router) {
        const [[id, model]] = Object.entries(state.models) as [[string, FakeGguf]];
        return props(id, model);
      }
      const name = searchParams.get("model");
      if (name === null) {
        return Response.json({ role: "router", max_instances: 1, models_autoload: state.autoload, model_alias: "llama-server", model_path: "none", default_generation_settings: { params: null, n_ctx: 0 }, build_info: state.build });
      }
      const [id, model] = find(name) ?? [];
      if (!id || !model) {
        return llamaError(400, `model '${name}' not found`, "invalid_request_error");
      }
      if (!isLoaded(model)) {
        if (!state.autoload || searchParams.get("autoload") === "false") {
          return llamaError(400, "model is not loaded", "invalid_request_error");
        }
        if (model.broken) {
          return llamaError(500, `model name=${id} failed to load`, "server_error");
        }
        for (const other of Object.values(state.models)) {
          other.status = "unloaded";
        }
        model.status = "loaded";
      }
      return props(id, model);
    }
    if (method === "GET" && path === "/v1/models") {
      const data = Object.entries(state.models).map(([id, model]) => {
        const { size, aliases = [], status = "loaded" } = model;
        const meta = { vocab_type: 2, n_vocab: 151_936, n_ctx: size, n_ctx_train: 40_960, n_embd: 1024, n_params: 751_632_384, size: 390_000_000, ftype: "Q4_K - Medium" };
        const common = { id, aliases, tags: [], object: "model", owned_by: "llamacpp", created: 1_798_099_632, architecture: architecture(model) };
        return options.router
          ? { ...common, status: { value: status, args: ["--model", `/Users/somebody/models/${id}.gguf`] }, source: "models_dir", can_remove: false, context_length: 40_960, ...(isLoaded(model) ? { meta } : {}) }
          : { ...common, meta };
      });
      const [id] = Object.keys(state.models);
      return Response.json(options.router ? { data, object: "list" } : { models: [{ name: id, model: id, capabilities: ["completion"], details: { format: "gguf" } }], object: "list", data });
    }
    if (method === "POST" && path === "/v1/chat/completions") {
      if (state.trouble !== undefined) {
        return llamaError(400, state.trouble, "invalid_request_error");
      }
      const [id, model] = options.router ? (find(body.model) ?? []) : (Object.entries(state.models)[0] as [string, FakeGguf]);
      if (!id || !model) {
        return llamaError(400, `model '${body.model}' not found`, "invalid_request_error");
      }
      if (picturesIn(body.messages) > 0 && !model.vision) {
        return llamaError(500, NOT_SEEN, "server_error");
      }
      if (body.messages.slice(-2).every(({ role }: Json) => role === "assistant")) { // Measured on b13171.
        return llamaError(400, "Cannot have 2 or more assistant messages at the end of the list.", "invalid_request_error");
      }
      const tools = model.tools ? body.tools : undefined;
      const [n_prompt_tokens, n_ctx] = [tokensOf(body.messages, tools), model.size];
      if (n_prompt_tokens > n_ctx) {
        if (!state.cuts) {
          return llamaError(400, `request (${n_prompt_tokens} tokens) exceeds the available context size (${n_ctx} tokens), try increasing it`, "exceed_context_size_error", { n_prompt_tokens, n_ctx });
        }
        state.cut += 1;
      }
      return answerOf(body, id, tools?.length > 0, asked);
    }
    return llamaError(404, "File Not Found", "not_found_error");
  }, { server: "llama.cpp" });
  return { ...server, state };
}

/** vLLM. `parser`: whether it was started with one for tool calls. A model has its size, and an adapter the name of its model. */
export function startFakeVllm(options: { models?: Record<string, number | string>; parser?: boolean; key?: string; port?: number } = {}) {
  const state = { models: options.models ?? { "ibm-granite/granite-4.0-350m": 32_768 }, parser: options.parser ?? true, version: "0.35.0" };
  const refuse = (code: number, message: string, type: string, param: string | null = null) => Response.json({ error: { message, type, param, code } }, { status: code });
  const server = serve(options.port ?? 0, (asked, { pathname: path }) => {
    const { method, body, authorization } = asked;
    if (path === "/version") {
      return Response.json({ version: state.version });
    }
    if (options.key !== undefined && path.startsWith("/v1") && authorization !== `Bearer ${options.key}`) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (path === "/v1/models") {
      return Response.json({
        object: "list",
        data: Object.entries(state.models).map(([id, max_model_len]) => ({ id, object: "model", created: 1_798_099_141, owned_by: "vllm", root: "/models/granite", ...(typeof max_model_len === "string" ? { parent: max_model_len, max_model_len: null } : { parent: null, max_model_len }), permission: [{ id: "modelperm-1", object: "model_permission", organization: "*" }] })),
      });
    }
    if (method === "POST" && path === "/v1/chat/completions") {
      const own = state.models[body.model];
      const size = typeof own === "string" ? (state.models[own] as number) : own;
      if (size === undefined) {
        return refuse(404, `The model \`${body.model}\` does not exist. Valid aliases: ${Object.keys(state.models).join(", ")}.`, "NotFoundError", "model");
      }
      if (body.tools?.length > 0 && !state.parser) {
        return refuse(400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set', "BadRequestError");
      }
      const sent = tokensOf(body.messages, body.tools);
      if (sent > size) {
        return refuse(
          400,
          `This model's maximum context length is ${size} tokens. However, your prompt contains at least ${size + 1} input tokens, which exceeds this limit even without any output tokens. Please reduce the length of the input prompt. (parameter=input_tokens, value=${size + 1})`,
          "BadRequestError",
          "input_tokens",
        );
      }
      return answerOf(body, body.model, body.tools?.length > 0, asked);
    }
    return Response.json({ detail: "Not Found" }, { status: 404 });
  }, { server: "uvicorn" });
  return { ...server, state };
}
