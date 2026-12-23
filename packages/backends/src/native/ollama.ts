import { APICallError, type LanguageModel } from "ai";
import { z } from "zod";

/**
 * Ollama through its own interface (decision record 0011, "Ollama"). Only there does a request say how much text the model
 * has to hold and that nothing of the chat may be left out, so nobody has to set anything in Ollama.
 */

type Model = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Asked = Parameters<Model["doStream"]>[0];
type Message = Asked["prompt"][number];
type StreamPart = Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type Finish = Omit<Extract<StreamPart, { type: "finish" }>, "type">;

/** Where an Ollama is, and what goes there with each request. */
export interface OllamaServer {
  baseURL: string;
  apiKey?: string;
  fetch: typeof fetch;
}

/** One call can be a whole file, and comes in one line. */
const LINE_LIMIT = 8 * 1024 * 1024;
const ERROR_LIMIT = 64 * 1024;
const Count = z.int().nonnegative().optional().catch(undefined);
const Call = z.object({ id: z.string().min(1).optional(), function: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).nullish() }) });
/** A line of a stream, or a whole answer. */
const Answer = z.object({
  message: z.object({ content: z.string().nullish(), thinking: z.string().nullish(), tool_calls: z.array(Call).nullish() }),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: Count,
  eval_count: Count,
});
type Answer = z.infer<typeof Answer>;
/** Ollama's own form of an error, and the one of a gateway before it. */
const Failure = z.object({ error: z.union([z.string(), z.object({ message: z.string() }).transform(({ message }) => message)]) });

const notOllama = () => new Error("the server sent something that is no answer of Ollama's");
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const urlOf = ({ baseURL }: OllamaServer, path: string) => `${baseURL.replace(/\/$/, "")}${path}`;

/** What Bun and the system say when a connection could not be made, or broke before an answer. */
const NO_ANSWER = new Set(["ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"]);

/** An answer with a status of success. A failure is the SDK's own kind, which its second try and monad's sentences know. */
async function ask(server: OllamaServer, path: string, body: object | undefined, signal?: AbortSignal): Promise<Response> {
  const { apiKey, fetch } = server;
  const url = urlOf(server, path);
  const headers = { ...(body && { "content-type": "application/json" }), ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }) };
  let response: Response;
  try {
    response = await fetch(url, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), signal });
  } catch (error) {
    if (!NO_ANSWER.has(String((error as { code?: unknown }).code))) {
      throw error;
    }
    const message = `Cannot connect to Ollama: ${(error as Error).message}`;
    throw new APICallError({ message, url, requestBodyValues: {}, cause: error, isRetryable: true });
  }
  if (response.ok) {
    return response;
  }
  const responseBody = (await textOf(response, ERROR_LIMIT)) ?? "";
  const message = Failure.safeParse(parsed(responseBody)).data?.error ?? (response.statusText || "no words");
  const { status: statusCode } = response;
  const responseHeaders = Object.fromEntries(response.headers);
  throw new APICallError({ message, url, requestBodyValues: {}, statusCode, responseHeaders, responseBody });
}

/** A body as text, or undefined when it has more bytes than `limit`: any program can sit on a port. */
export async function textOf({ body }: Response, limit: number): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let [text, size] = ["", 0];
  for await (const bytes of body ?? []) {
    size += bytes.byteLength;
    if (size > limit) {
      return undefined; // To leave the loop is to cancel the body.
    }
    text += decoder.decode(bytes, { stream: true });
  }
  return text + decoder.decode();
}

/** What is wrong with a server that did answer, in words that go on after its name. */
export class UnfitServerError extends Error {}

/** The first one that knows `truncate` for a chat. One before it leaves messages out without a word. */
const OLDEST = [0, 12, 6];
export const OLDEST_OLLAMA = OLDEST.join(".");
/** What a person can do at the computer of an Ollama to have a model that monad can work with. */
export const GET_A_MODEL = "run: ollama pull qwen3:8b";
/** For each of the two questions. A computer that is asleep would otherwise be waited for as long as a slow model. */
const LOOK_LIMIT_MS = 5000;
const LOOK_SIZE_LIMIT = 1024 * 1024;
const Version = z.object({ version: z.string().transform((text) => /^\d+\.\d+\.\d+/.exec(text)?.[0]).pipe(z.string()) });
const Shown = z.object({
  model_info: z.record(z.string(), z.unknown()),
  capabilities: z.array(z.string()).optional().catch(undefined),
  remote_host: z.string().nullish(),
});

/** Whether it leaves messages out of a chat without a word. */
export function isTooOld(version: string): boolean {
  const numbers = version.split(".").map(Number);
  const at = OLDEST.findIndex((number, index) => number !== numbers[index]);
  return at !== -1 && (numbers[at] as number) < (OLDEST[at] as number);
}

/** What a server says to a question that is no chat. Undefined where that is no JSON, or more than anybody reads. */
async function question(server: OllamaServer, path: string, body: object | undefined, signal: AbortSignal): Promise<unknown> {
  const limit = AbortSignal.timeout(LOOK_LIMIT_MS);
  try {
    const response = await ask(server, path, body, AbortSignal.any([signal, limit]));
    return parsed((await textOf(response, LOOK_SIZE_LIMIT)) ?? "");
  } catch (error) {
    if (!limit.aborted || signal.aborted) {
      throw error;
    }
    const message = `Ollama did not answer within ${LOOK_LIMIT_MS / 1000} s`;
    throw new APICallError({ message, url: urlOf(server, path), requestBodyValues: {}, cause: error });
  }
}

/** The version of an Ollama, or undefined where another program answers. Throws where nobody does, or not to this key. */
export async function versionOf(server: OllamaServer, signal: AbortSignal): Promise<string | undefined> {
  try {
    return Version.safeParse(await question(server, "/api/version", undefined, signal)).data?.version;
  } catch (error) {
    const { code, statusCode = 0 } = error as { code?: unknown; statusCode?: number };
    // A refused key and a gateway's trouble have sentences of their own.
    if (code === "UnexpectedRedirect" || (statusCode >= 400 && statusCode < 500 && statusCode !== 401 && statusCode !== 403)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether another company runs the model, by its name alone. Ollama passes every question about such a one on to that company,
 * a chat as well as /api/show, whose answer then does not say so.
 */
export const isCloudName = (modelId: string) => /:(?:[^:/]*-)?cloud$/i.test(modelId);

/** What an Ollama has: the entries of its list as they came, or undefined where that is no list. */
export async function listOf(server: OllamaServer, signal: AbortSignal): Promise<unknown[] | undefined> {
  const { data } = z.object({ models: z.array(z.unknown()).nullable() }).safeParse(await question(server, "/api/tags", undefined, signal));
  return data && (data.models ?? []);
}

/** What an Ollama says of a model, or undefined where that is no answer of Ollama's. */
export async function shownBy(server: OllamaServer, modelId: string, signal: AbortSignal) {
  const { data } = Shown.safeParse(await question(server, "/api/show", { model: modelId }, signal));
  if (!data) {
    return undefined;
  }
  const { model_info: info, capabilities, remote_host } = data;
  return {
    /** The most that it holds, where Ollama says it. */
    context: z.int().positive().safeParse(info[`${info["general.architecture"]}.context_length`]).data,
    /** What it can do: "completion", "tools" and others. */
    capabilities,
    /** Whether another company runs it. */
    isElsewhere: Boolean(remote_host),
  };
}

/**
 * Looks whether a chat may go to an Ollama, and gives the most that its model holds where it says so. Throws where nobody
 * answers, where it is one that cuts a chat, and where it would pass the chat on to a company that nobody agreed to. Nothing
 * of a chat goes out.
 *
 * Another program is refused where the name says that it is an Ollama (`isNamedSo`). Under any other name it is nothing
 * wrong, and the answer is undefined: such a server is asked as all others are, and says itself what else is wrong. Others
 * too have a page with their version, so there only a model that it can show makes it an Ollama.
 */
export async function lookAtOllama(
  modelId: string,
  server: OllamaServer,
  signal: AbortSignal,
  isNamedSo: boolean,
): Promise<{ context?: number } | undefined> {
  /** For any trouble but silence, in which another server would get the chat in the wrong way. */
  const orElse = (goesOn: boolean) => (error: unknown) => {
    const isSilence = APICallError.isInstance(error) && error.statusCode === undefined;
    if (signal.aborted || !goesOn || (isSilence && !isNamedSo)) {
      throw error;
    }
    return undefined;
  };
  const version = await versionOf(server, signal).catch(orElse(!isNamedSo));
  if (version === undefined) {
    if (!isNamedSo) {
      return undefined;
    }
    throw new UnfitServerError(
      "does not answer like Ollama does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.",
    );
  }
  const isCloud = isCloudName(modelId);
  const isOld = isTooOld(version);
  // Where the name says enough, nothing more is asked of one that gets no chat. Else the chat itself says what is wrong, such as
  // a model that is not there.
  const shown = isCloud || (isOld && isNamedSo) ? undefined : await shownBy(server, modelId, signal).catch(orElse(true));
  if (!shown && !isCloud && !isNamedSo) {
    return undefined;
  }
  if (isOld) {
    throw new UnfitServerError(
      `is too old for monad: it is version ${version}. Update Ollama there to ${OLDEST_OLLAMA} or later, or choose another model.`,
    );
  }
  if (isCloud || shown?.isElsewhere) {
    throw new UnfitServerError("runs this model at another company, and nobody agreed that it gets this chat. Choose another model.");
  }
  return { context: shown?.context };
}

/** One message of the chat. A result of a call is a message of its own. */
function messagesOf(message: Message): object[] {
  if (message.role === "system") {
    return [{ role: "system", content: message.content }];
  }
  if (message.role === "tool") {
    return message.content.flatMap((part) => {
      if (part.type !== "tool-result") {
        return [];
      }
      const { output, toolName, toolCallId } = part;
      const content = output.type === "text" || output.type === "error-text" ? output.value : JSON.stringify(output);
      return [{ role: "tool", content, tool_name: toolName, tool_call_id: toolCallId }];
    });
  }
  const content = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  const tool_calls = message.content.flatMap((part) =>
    part.type === "tool-call" ? [{ id: part.toolCallId, function: { name: part.toolName, arguments: part.input } }] : [],
  );
  return [{ role: message.role, content, ...(tool_calls.length > 0 ? { tool_calls } : {}) }];
}

function finishOf({ done_reason: raw, done, prompt_eval_count, eval_count }: Partial<Answer>, calls: number): Finish {
  const unified = !done ? "interrupted" : raw === "length" ? "length" : calls > 0 ? "tool-calls" : "stop";
  return {
    finishReason: { unified, raw },
    usage: {
      inputTokens: { total: prompt_eval_count, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: eval_count, text: undefined, reasoning: undefined },
      raw: { ...(prompt_eval_count !== undefined && { prompt_eval_count }), ...(eval_count !== undefined && { eval_count }) },
    },
  };
}

/** The calls of an answer. They come whole. One from an older Ollama has no id. */
const callsOf = ({ message }: Answer) =>
  (message.tool_calls ?? []).map(({ id = crypto.randomUUID(), function: { name, arguments: input } }) => ({
    type: "tool-call" as const,
    toolCallId: id,
    toolName: name,
    input: JSON.stringify(input ?? {}),
  }));

/** The lines of a stream as the SDK's parts. */
function readLines(): TransformStream<Uint8Array, StreamPart> {
  const decoder = new TextDecoder();
  let rest = "";
  let open: "text" | "reasoning" | undefined;
  let calls = 0;
  let last: Partial<Answer> = {};
  let failed = false;
  type Out = TransformStreamDefaultController<StreamPart>;
  const idOf = { text: "text", reasoning: "thought" };
  const close = (out: Out) => {
    if (open) {
      out.enqueue({ type: `${open}-end`, id: idOf[open] });
    }
    open = undefined;
  };
  const say = (out: Out, type: "text" | "reasoning", delta: string | null | undefined) => {
    if (!delta) {
      return;
    }
    if (open !== type) {
      close(out);
      out.enqueue({ type: `${type}-start`, id: idOf[type] });
      open = type;
    }
    out.enqueue({ type: `${type}-delta`, id: idOf[type], delta });
  };
  const read = (out: Out, line: string) => {
    if (failed || line.trim() === "") {
      return;
    }
    const content = parsed(line);
    const { data } = Answer.safeParse(content);
    if (!data) {
      const message = Failure.safeParse(content).data?.error;
      failed = true;
      out.enqueue({ type: "error", error: message === undefined ? notOllama() : { message } });
      return;
    }
    say(out, "reasoning", data.message.thinking);
    say(out, "text", data.message.content);
    for (const call of callsOf(data)) {
      const { toolCallId: id, toolName, input } = call;
      close(out);
      out.enqueue({ type: "tool-input-start", id, toolName });
      out.enqueue({ type: "tool-input-delta", id, delta: input });
      out.enqueue({ type: "tool-input-end", id });
      out.enqueue(call);
      calls += 1;
    }
    last = data;
  };
  return new TransformStream({
    start: (out) => out.enqueue({ type: "stream-start", warnings: [] }),
    transform(bytes, out) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
      rest = lines.pop() as string;
      for (const line of lines) {
        read(out, line);
      }
      if (rest.length > LINE_LIMIT) {
        rest = "";
        out.error(notOllama());
      }
    },
    flush(out) {
      read(out, rest + decoder.decode());
      close(out);
      const { finishReason, usage } = finishOf(last, calls);
      out.enqueue({ type: "finish", finishReason: failed ? { unified: "error", raw: undefined } : finishReason, usage });
    },
  });
}

/**
 * The model behind POST /api/chat. `providerOptions.ollama` are the owner's and the size of the text (`num_ctx`). They go into
 * Ollama's own `options`, but for the two that have a place beside them.
 */
export function ollamaModel(modelId: string, server: OllamaServer): Model {
  const chat = ({ prompt, tools = [], maxOutputTokens, providerOptions, abortSignal }: Asked, stream: boolean) => {
    const { think, keep_alive, ...options } = providerOptions?.ollama ?? {};
    const functions = tools.flatMap((tool) =>
      tool.type === "function"
        ? [{ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }]
        : [],
    );
    const body = {
      model: modelId,
      messages: prompt.flatMap(messagesOf),
      ...(functions.length > 0 ? { tools: functions } : {}),
      stream,
      // Without these Ollama leaves out the oldest messages, or goes on without them in the middle of an answer, and says nothing.
      truncate: false,
      shift: false,
      think,
      keep_alive,
      options: { ...options, num_predict: maxOutputTokens },
    };
    return ask(server, "/api/chat", body, abortSignal);
  };
  return {
    specificationVersion: "v4",
    provider: "ollama",
    modelId,
    supportedUrls: {},
    async doStream(asked) {
      const { body } = await chat(asked, true);
      return { stream: (body ?? new Blob([]).stream()).pipeThrough(readLines()) };
    },
    async doGenerate(asked) {
      const response = await chat(asked, false);
      const { data } = Answer.safeParse(parsed((await textOf(response, LINE_LIMIT)) ?? ""));
      if (!data) {
        const { message } = notOllama();
        throw new APICallError({ message, url: response.url, requestBodyValues: {}, statusCode: response.status });
      }
      const { thinking, content } = data.message;
      const calls = callsOf(data);
      const said = [
        ...(thinking ? [{ type: "reasoning" as const, text: thinking }] : []),
        ...(content ? [{ type: "text" as const, text: content }] : []),
      ];
      return { content: [...said, ...calls], ...finishOf(data, calls.length), warnings: [] };
    },
  };
}
