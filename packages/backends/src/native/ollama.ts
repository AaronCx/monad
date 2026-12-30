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

/** Where an Ollama is, or another server that is asked in this way, and what goes there with each request. */
export interface OllamaServer {
  baseURL: string;
  apiKey?: string;
  fetch: typeof fetch;
  /** No proxy takes the connection for it. So one that is taken says that the server is there. */
  isDirect?: boolean;
}

/** One call can be a whole file, and comes in one line. */
const LINE_LIMIT = 8 * 1024 * 1024;
const ERROR_LIMIT = 64 * 1024;
const Count = z.int().nonnegative().optional().catch(undefined);
const Call = z.object({ id: z.string().min(1).optional(), function: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).nullish() }) });
/** A line of a stream, or a whole answer. */
const Answer = z.object({
  /** Whoever runs the model, where that is another company. */
  remote_host: z.string().nullish(),
  message: z.object({ content: z.string().nullish(), thinking: z.string().nullish(), tool_calls: z.array(Call).nullish() }),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: Count,
  eval_count: Count,
});
type Answer = z.infer<typeof Answer>;
/** Ollama's own form of an error, and the one of a gateway before it. */
const Failure = z.object({ error: z.union([z.string(), z.object({ message: z.string() }).transform(({ message }) => message)]) });

/** Ollama's own words of a model that it does not have, the same in all versions (server/routes.go, read 2026-12-24). */
const LACKS_IT = /^model '.*' not found$/s;

const notOllama = () => new Error("the server sent something that is no answer of Ollama's");
export const parsed = (text = ""): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const urlOf = ({ baseURL }: OllamaServer, path: string) => `${baseURL.replace(/\/$/, "")}${path}`;

/** What Bun and the system say when a connection could not be made. */
const NOT_MADE = new Set(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED"]);
/** And when it broke before an answer. */
const BROKEN = new Set(["ConnectionClosed", "ECONNRESET", "ETIMEDOUT", "EPIPE"]);

const codeOf = (error: unknown) => String((Object(error) as { code?: unknown }).code);
export const isRefused = (error: unknown) => NOT_MADE.has(codeOf(error));
/** Whether a connection could not be made, or broke. */
export const isBroken = (error: unknown) => isRefused(error) || BROKEN.has(codeOf(error));

/** Bun unpacks a packed answer as a whole, and a few bytes can become more than there is memory. So one is read as it comes. */
export const UNPACKED = { headers: { "accept-encoding": "identity" }, init: { decompress: false } as RequestInit };

/** The same body. Bun keeps a connection open whose body somebody leaves before its end, and the server writes on. */
function closing(body: ReadableStream<Uint8Array>, stop: AbortController): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(out) {
      const { done, value } = await reader.read();
      if (done) {
        out.close();
      } else {
        out.enqueue(value);
      }
    },
    cancel: () => stop.abort(),
  });
}

/** An answer with a status of success. A failure is the SDK's own kind, which its second try and monad's sentences know. */
async function ask(server: OllamaServer, path: string, body: object | undefined, signal?: AbortSignal): Promise<Pick<Response, "body">> {
  const { apiKey, fetch } = server;
  const url = urlOf(server, path);
  const headers = {
    ...UNPACKED.headers,
    ...(body && { "content-type": "application/json" }),
    ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
  };
  const stop = new AbortController();
  const stops = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let response: Response;
  try {
    response = await fetch(url, { ...UNPACKED.init, method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), signal: stops });
  } catch (error) {
    if (!isBroken(error)) {
      throw error;
    }
    const message = `Cannot connect to the server: ${(error as Error).message}`;
    throw new APICallError({ message, url, requestBodyValues: {}, cause: error, isRetryable: true });
  }
  const answer = { body: response.body && closing(response.body, stop) };
  if (response.ok) {
    return answer;
  }
  const responseBody = (await textOf(answer, ERROR_LIMIT)) ?? "";
  const message = Failure.safeParse(parsed(responseBody)).data?.error ?? (response.statusText || "no words");
  const { status: statusCode } = response;
  const responseHeaders = Object.fromEntries(response.headers);
  throw new APICallError({ message, url, requestBodyValues: {}, statusCode, responseHeaders, responseBody });
}

/** A body as text, or undefined when it has more bytes than `limit`: any program can sit on a port. */
export async function textOf({ body }: Pick<Response, "body">, limit: number): Promise<string | undefined> {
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
/** It is there, and that is all that monad knows. */
export class BusyServerError extends UnfitServerError {
  constructor() {
    super("takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.");
  }
}
export const missing = () => new UnfitServerError("does not have this model. Fetch it there, or choose another model.");
/** A person copies the command, and a name can come from the server itself: only one that a shell takes for a single plain word. */
const notPulled = (modelId: string) =>
  /^[a-z0-9][\w.:/-]*$/i.test(modelId) ? new UnfitServerError(`does not have this model. Fetch it there with: ollama pull ${modelId}. Or choose another model.`) : missing();
/** Such a chat would go to another provider than the person agreed to. */
export const elsewhere = () => new UnfitServerError("runs this model at another company, and nobody agreed that it gets this chat. Choose another model.");

/** Its other pages may be open, and a chat too, so it would be cut or passed on. */
export const locked = () =>
  new UnfitServerError("does not accept the API key for what it says of its models, or wants one and has none. Check it on the computer that monad runs on.");
export const onlyToTalk = () =>
  new UnfitServerError("has this model only to talk with: it cannot read files or run commands, and this session has to. Choose a model that can use tools.");

/** The first one that knows `truncate` for a chat. One before it leaves messages out without a word. */
const OLDEST = [0, 12, 6];
export const OLDEST_OLLAMA = OLDEST.join(".");
/** What a person can do at the computer of an Ollama to have a model that monad can work with. */
export const GET_A_MODEL = "run: ollama pull qwen3:8b";
/** For each of the two questions. A computer that is asleep would otherwise be waited for as long as a slow model. */
const LOOK_LIMIT_MS = 5000;
const LOOK_SIZE_LIMIT = 1024 * 1024;
const Version = z.object({ version: z.string().transform((text) => /^\d+\.\d+\.\d+/.exec(text)?.[0]).pipe(z.string()) });
/** Some versions leave out what they know nothing of. The company counts also where nothing else can be read. */
const Shown = z
  .object({
    details: z.unknown().optional(),
    model_info: z.record(z.string(), z.unknown()).optional().catch(undefined),
    capabilities: z.array(z.string()).optional().catch(undefined),
    remote_host: z.string().nullish(),
  })
  .refine(({ details, model_info, remote_host }) => Boolean(details ?? model_info ?? remote_host));

/** Whether it leaves messages out of a chat without a word. */
export function isTooOld(version: string): boolean {
  const numbers = version.split(".").map(Number);
  const at = OLDEST.findIndex((number, index) => number !== numbers[index]);
  return at !== -1 && (numbers[at] as number) < (OLDEST[at] as number);
}

/** What a server says to a question that is no chat. Undefined where that is more than anybody reads. */
export async function question(
  server: OllamaServer,
  path: string,
  body: object | undefined,
  signal: AbortSignal,
  limitMs = LOOK_LIMIT_MS,
): Promise<string | undefined> {
  const limit = AbortSignal.timeout(limitMs);
  const stops = AbortSignal.any([signal, limit]);
  try {
    const answer = await ask(server, path, body, stops);
    return await textOf(answer, LOOK_SIZE_LIMIT).catch((error) => {
      if (stops.aborted) {
        throw error;
      }
      // Half an answer says nothing of who gave it, so it is none.
      throw new APICallError({ message: "the answer of the server broke off", url: urlOf(server, path), requestBodyValues: {}, cause: error });
    });
  } catch (error) {
    if (!limit.aborted || signal.aborted) {
      throw error;
    }
    if (server.isDirect) {
      throw new BusyServerError();
    }
    const message = `the server did not answer within ${limitMs / 1000} s`;
    throw new APICallError({ message, url: urlOf(server, path), requestBodyValues: {}, cause: error });
  }
}

/** Whether nobody answered. Any other failure is an answer, or somebody's own stop. */
export const isSilence = (error: unknown) => (APICallError.isInstance(error) && error.statusCode === undefined) || error instanceof BusyServerError;

/**
 * The addresses where the last who said what it is was another program than an Ollama. One that does one thing at a time says
 * nothing while it has a chat. It is taken for what it was then, and the next chat waits for its turn there.
 */
export const others = new Set<string>();
export const wasOther = ({ baseURL }: OllamaServer) => others.has(baseURL);
export function isNow({ baseURL }: OllamaServer, what: "ollama" | "other"): void {
  if (what === "other") {
    others.add(baseURL);
  } else {
    others.delete(baseURL);
  }
}

/** The version of an Ollama, or undefined where another program answers. Throws where nobody does, or not to this key. */
export async function versionOf(server: OllamaServer, signal: AbortSignal): Promise<string | undefined> {
  try {
    return Version.safeParse(parsed(await question(server, "/api/version", undefined, signal))).data?.version;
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
 * Whether it says of itself that it is an Ollama, on the first page of each. Other programs have some of Ollama's other pages, a few
 * of them with the version of an old one (KoboldCpp). Throws where nobody says it: nobody answers, or one who stands before the
 * server and cannot reach it (502 and above). 500 and 501 are what simple servers say of a page that they do not have.
 */
export async function saysItIsOllama(server: OllamaServer, signal: AbortSignal): Promise<boolean> {
  try {
    return (await question(server, "/", undefined, signal))?.trim() === "Ollama is running";
  } catch (error) {
    if (signal.aborted || isSilence(error) || Number((error as Partial<APICallError>).statusCode) > 501) {
      throw error;
    }
    return false;
  }
}

/**
 * Whether another company runs the model of an Ollama, by its name alone. Ollama passes every question about such a one on to
 * that company, a chat as well as /api/show, whose answer then does not say so. So none is asked.
 */
export const isCloudName = (modelId: string) => /:(?:[^:/]*-)?cloud$/i.test(modelId);

/** What an Ollama has: the entries of its list as they came, or undefined where that is no list. */
export async function listOf(server: OllamaServer, signal: AbortSignal): Promise<unknown[] | undefined> {
  const { data } = z.object({ models: z.array(z.unknown()).nullable() }).safeParse(parsed(await question(server, "/api/tags", undefined, signal)));
  return data && (data.models ?? []);
}

/** What an Ollama says of a model, or undefined where that is no answer of Ollama's. */
export async function shownBy(server: OllamaServer, modelId: string, signal: AbortSignal) {
  const { data } = Shown.safeParse(parsed(await question(server, "/api/show", { model: modelId }, signal)));
  if (!data) {
    return undefined;
  }
  const { model_info: info = {}, capabilities, remote_host } = data;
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
 * Looks whether a chat may go to an Ollama, and gives what its model can do and the most that it holds, where it says so. Throws
 * where nobody answers, where it is one that cuts a chat, where another company would get the chat, and where it does not say
 * whether one does. Nothing of a chat goes out.
 *
 * Another program is refused where the name says that it is an Ollama (`isNamedSo`). Under any other name it is nothing
 * wrong, and the answer is "other", or "busy" for one that was another and says nothing now: such a server says itself what
 * else is wrong. Behind a key (`isKeyed`) a gateway may answer a chat alone, so it need not say who it is, and can have a model
 * for one that the Ollama lacks. One that says it is an Ollama has to say who runs the model all the same: "silent" where it
 * says nothing of that now.
 */
export async function lookAtOllama(modelId: string, server: OllamaServer, signal: AbortSignal, { isNamedSo, isKeyed }: { isNamedSo: boolean; isKeyed: boolean }) {
  let isBusy = false;
  const version = await versionOf(server, signal).catch(async (error) => {
    if (error instanceof BusyServerError && wasOther(server)) {
      isBusy = true;
      return undefined;
    }
    // Only its own first page makes it another program. In the other way the chat of an Ollama could be cut or passed on.
    if (signal.aborted || isNamedSo || isSilence(error) || (!isKeyed && (await saysItIsOllama(server, signal)))) {
      throw error;
    }
    return undefined;
  });
  const isOld = version !== undefined && isTooOld(version);
  let trouble: unknown;
  let isSilent = false;
  const shown =
    version === undefined || isOld
      ? undefined
      : await shownBy(server, modelId, signal).catch(async (error) => {
          isSilent = isSilence(error);
          const isKnown = !isSilent || (isKeyed && (await saysItIsOllama(server, signal).catch(() => false)));
          if (signal.aborted || !isKnown) {
            throw error;
          }
          trouble = error;
          return undefined;
        });
  // One that can show the model is as good as an Ollama. Any other has to say that it is one.
  if (!shown && (version === undefined || !(await saysItIsOllama(server, signal)))) {
    isNow(server, "other");
    if (!isNamedSo) {
      return isBusy ? "busy" : "other";
    }
    throw new UnfitServerError(
      "does not answer like Ollama does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.",
    );
  }
  isNow(server, "ollama");
  if (isSilent) {
    return "silent";
  }
  if (isOld) {
    throw new UnfitServerError(
      `is too old for monad: it is version ${version}. Update Ollama there to ${OLDEST_OLLAMA} or later, or choose another model.`,
    );
  }
  if (!shown) {
    const { statusCode, message = "" } = Object(trouble) as Partial<APICallError>;
    if (isKeyed && (statusCode === 401 || statusCode === 403)) {
      throw locked();
    }
    if (statusCode === 404 && !isKeyed) {
      throw notPulled(modelId);
    }
    if (statusCode === 404 && LACKS_IT.test(message)) {
      return "other"; // Any other 404 is of whoever stands before it.
    }
    throw statusCode === 401
      ? trouble // That has a sentence of its own.
      : new UnfitServerError("does not say who runs this model, so it gets no chat. Try again later, or choose another model.");
  }
  if (shown.isElsewhere) {
    throw elsewhere();
  }
  return shown;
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
  const content = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  // It has them beside the text, whatever their place in it was.
  const images = message.content.flatMap((part) => (part.type === "file" && part.data.type === "data" ? [part.data.data] : []));
  const tool_calls = message.content.flatMap((part) =>
    part.type === "tool-call" ? [{ id: part.toolCallId, function: { name: part.toolName, arguments: part.input } }] : [],
  );
  return [{ role: message.role, content, ...(images.length > 0 ? { images } : {}), ...(tool_calls.length > 0 ? { tool_calls } : {}) }];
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
  const isOver = () => failed || last.done === true;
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
    if (isOver() || line.trim() === "") {
      return;
    }
    const content = parsed(line);
    const { data } = Answer.safeParse(content);
    if (!data || data.remote_host) {
      const message = Failure.safeParse(content).data?.error;
      failed = true;
      // It was another model before the turn. That company has this request, and gets no more.
      out.enqueue({ type: "error", error: data ? elsewhere() : message === undefined ? notOllama() : { message } });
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
  const finish = (out: Out) => {
    close(out);
    const { finishReason, usage } = finishOf(last, calls);
    out.enqueue({ type: "finish", finishReason: failed ? { unified: "error", raw: undefined } : finishReason, usage });
  };
  return new TransformStream({
    start: (out) => out.enqueue({ type: "stream-start", warnings: [] }),
    transform(bytes, out) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
      rest = lines.pop() as string;
      for (const line of lines) {
        read(out, line);
      }
      if (isOver()) {
        finish(out);
        out.terminate(); // Whatever else the server does with the connection.
      } else if (rest.length > LINE_LIMIT) {
        rest = "";
        out.error(notOllama());
      }
    },
    flush(out) {
      read(out, rest + decoder.decode());
      finish(out);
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
    return ask(server, "/api/chat", body, abortSignal).catch((error) => {
      // It was there as the turn began.
      throw (error as Partial<APICallError>).statusCode === 404 ? notPulled(modelId) : error;
    });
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
      const { data } = Answer.safeParse(parsed(await textOf(response, LINE_LIMIT)));
      if (data?.remote_host) {
        throw elsewhere();
      }
      if (!data) {
        const { message } = notOllama();
        throw new APICallError({ message, url: urlOf(server, "/api/chat"), requestBodyValues: {}, statusCode: 200 });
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
