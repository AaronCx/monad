/**
 * A fake Ollama on a free port of loopback. What it does with the size of a text, with the kinds of its answers and
 * with its refusals was measured on Ollama 0.21.2 (decision record 0011, "Ollama") or read in its source:
 *
 * - `num_ctx` counts for each request, and one above the model's own maximum is lowered to it. Without one it is 4,096.
 * - A chat that is longer is refused with 400 when `truncate` is false. Otherwise its oldest messages are left out, and
 *   the answer comes with 200 and says nothing of it (`cut` counts them). One before 0.12.6 does not know `truncate`.
 * - Arguments of a call are an object, and a string is refused. A model without tools refuses a request that has any.
 * - Pictures are beside the text of a message, each a base64. One counts as many tokens as with Gemma, whatever its size
 *   (`pictureTokens`). A model without `vision` refuses them, which was not measured.
 * - A model with `remote` runs at another company. /api/tags, /api/show and each line of an answer name it, but /api/show not
 *   where the name's tag ends in "cloud": such a question goes on to that company, whose answer has no word of it.
 * - Its first page says that it is an Ollama, which other programs with some of its pages do not (`KOBOLD`).
 *
 * What it answers follows from the last message of the person, behind the record of what another AI did before, if it has one:
 *
 *   "read ..."     a read_file call for README.md, whole and in one line of the stream, then "result: <its first line>"
 *   "both ..."     two of them at once
 *   "think ..."    a thought in two pieces, then the same as anything else
 *   "load ..."     nothing at all, not even headers, as while a model is loaded
 *   "stall ..."    one word, then nothing
 *   "length ..."   one word, then done_reason length
 *   "drop ..."     one word, and the answer ends without its last line
 *   "crash ..."    one word, then the error of a program that is gone as the next line
 *   anything else  "echo: <the message>" in two deltas
 */
type Json = Record<string, any>;

export interface FakeModel {
  /** The most that it holds, as /api/show names it. */
  context: number;
  capabilities?: string[];
  /** The company that runs it. */
  remote?: string;
}

export interface OllamaAsked {
  method: string;
  path: string;
  authorization: string | null;
  body: Json;
  /** Whether the client has closed the connection before the answer was complete. */
  aborted: boolean;
}

/** The size that a model is loaded with where a request names none. */
const USUAL_CONTEXT = 4096;

/** What 0.21.2 says when the program that runs a model is gone in the middle of an answer, as for want of memory (seen on a real one). */
export const RUNNER_GONE = "an error was encountered while running the model: unexpected EOF";
/** What it says with status 500 when that program ends each time that it loads the model (seen on a real one). */
export const NOT_LOADED = "model failed to load, this may be due to resource limitations or an internal error, check ollama server logs for details";

/** The characters of a chat, which are as good a count of its tokens as a fake can have. A picture has none. */
const charsOf = (...sent: unknown[]) => sent.map((each) => JSON.stringify(each ?? "", (name, value) => (name === "images" ? undefined : value)).length).reduce((a, b) => a + b);
const picturesIn = (messages: Json[]) => messages.reduce((sum, { images = [] }) => sum + images.length, 0);

const atLeast = (version: string, least: number[]) => {
  const has = version.split(".").map(Number);
  const at = least.findIndex((number, index) => has[index] !== number);
  return at === -1 || (has[at] as number) > (least[at] as number);
};

const remoteOf = (model: string, remote_host: string) => ({ remote_model: model, remote_host });

/**
 * The pages of Ollama's that KoboldCpp has too, as its public source has them (koboldcpp.py, read 2026-12-23): always the same old version, a
 * list, and any model with tools. Its first page is its own.
 */
export const KOBOLD: Record<string, () => Response> = {
  "/": () => new Response("<!DOCTYPE html><html><title>KoboldAI Lite</title></html>", { headers: { "content-type": "text/html" } }),
  "/api/version": () => Response.json({ version: "0.7.0" }),
  "/api/tags": () => Response.json({ models: [{ name: "koboldcpp/some-model", model: "koboldcpp/some-model:latest", digest: "b5dc5e78", details: { family: "koboldcpp" } }] }),
  "/api/show": () => Response.json({ modelfile: "KoboldCpp", capabilities: ["completion", "tools"], details: {}, model_info: {} }),
};

/** The lines of one answer; undefined at the end when it never comes to one. */
function answer(messages: Json[]): (Json | undefined)[] {
  const at = messages.findLastIndex(({ role }) => role === "user");
  const text = ((messages[at]?.content ?? "") as string).replace(/^\[monad: .*\n\[End of record \w+\]\n[^\n]*\n+/s, "");
  const results = messages.slice(at).filter(({ role }) => role === "tool");
  const say = (...pieces: string[]) => pieces.map((content) => ({ message: { role: "assistant", content } }));
  const done = (done_reason: string) => ({ message: { role: "assistant", content: "" }, done: true, done_reason });
  const word = text.split(" ", 1)[0];
  if (word === "stall") return [...say("one"), undefined];
  if (word === "length") return [...say("one"), done("length")];
  if (word === "drop") return say("one");
  if (word === "crash") return [...say("one"), { error: RUNNER_GONE }];
  if ((word === "read" || word === "both") && results.length === 0) {
    const call = (index: number) => ({ id: `call_${index}`, function: { index, name: "read_file", arguments: { path: "README.md" } } });
    const calls = word === "both" ? [call(0), call(1)] : [call(0)];
    return [...say("I look. "), { message: { role: "assistant", content: "", tool_calls: calls } }, done("stop")];
  }
  const thought = ["hm, ", "so"].map((thinking) => ({ message: { role: "assistant", content: "", thinking } }));
  const said = results.length > 0 ? say("result: ", results.at(-1)?.content.split("\n", 1)[0]) : say("echo: ", text);
  return [...(word === "think" ? thought : []), ...said, done("stop")];
}

/** `port`: for one that comes to a place where somebody looks already. */
export function startFakeOllama(
  options: { version?: string; key?: string; models?: Record<string, FakeModel>; charsPerToken?: number; pictureTokens?: number; port?: number } = {},
) {
  const tokensOf = (messages: Json[], tools: unknown) => Math.ceil(charsOf(messages, tools) / (options.charsPerToken ?? 4)) + picturesIn(messages) * (options.pictureTokens ?? 256);
  const requests: OllamaAsked[] = [];
  /** By model, the size that it was last loaded with: what `ollama ps` shows. */
  const loaded: Record<string, number> = {};
  const state = {
    version: options.version ?? "0.21.2",
    models: options.models ?? { "qwen3:8b": { context: 40_960, capabilities: ["completion", "tools", "thinking"] } },
    /** Messages that were left out of a chat without a word. */
    cut: 0,
    /** So long the next chat waits after one whose client has gone: Ollama reads a prompt to its end before it notices. */
    readsOnMs: 0,
    /** The paths that get no answer, as on a computer that is asleep behind something that takes connections for it. */
    silent: [] as string[],
    /** Makes another answer to /api/show from the right one, which has no body for a model that is not there. */
    show: undefined as ((shown?: Json) => Response) | undefined,
    /** Another answer to a chat, where it gives one. */
    chat: undefined as ((messages: Json[]) => Response | undefined) | undefined,
  };
  let free: Promise<unknown> = Promise.resolve();
  const refuse = (error: string, status = 400) => Response.json({ error }, { status });

  function chat(asked: OllamaAsked): Response | Promise<Response> {
    const { body } = asked;
    const { model, messages, tools, stream = true, truncate, options: sizes = {} } = body;
    const found = state.models[model];
    if (!found) {
      return refuse(`model '${model}' not found`, 404);
    }
    if (messages.some(({ tool_calls = [] }: Json) => tool_calls.some((call: Json) => typeof call.function.arguments !== "object"))) {
      return refuse("json: cannot unmarshal string into Go struct field ChatRequest.messages.tool_calls of type api.ToolCallFunctionArguments");
    }
    if (tools?.length > 0 && !(found.capabilities ?? ["completion", "tools"]).includes("tools")) {
      return refuse(`registry.ollama.ai/library/${model} does not support tools`);
    }
    if (picturesIn(messages) > 0 && !found.capabilities?.includes("vision")) {
      return refuse("this model is missing data required for image input");
    }
    const size = Math.min(sizes.num_ctx ?? USUAL_CONTEXT, found.context);
    loaded[model] = size;
    const sent = [...messages];
    if (tokensOf(sent, tools) > size) {
      if (truncate === false && atLeast(state.version, [0, 12, 6])) {
        return refuse("the input length exceeds the context length");
      }
      while (sent.length > 2 && tokensOf(sent, tools) > size) {
        sent.splice(1, 1); // The first one is the system's, and it stays.
        state.cut += 1;
      }
    }
    const last = sent.findLast(({ role }) => role === "user")?.content ?? "";
    if (last.startsWith("load ")) {
      return new Promise(() => {});
    }
    const counts = { prompt_eval_count: tokensOf(sent, tools), eval_count: 7, total_duration: 1 };
    const from = found.remote && remoteOf(model, found.remote);
    const lines = answer(sent).map((line) => line && { model, created_at: "2026-12-23T10:00:00Z", done: false, ...line, ...from, ...(line.done && counts) });
    if (!stream) {
      const whole = Object.assign({}, ...lines);
      const said = lines.flatMap((line) => (line?.message ? [line.message as Json] : []));
      const [content, thinking] = ["content", "thinking"].map((name) => said.map((message) => message[name] ?? "").join(""));
      const { tool_calls } = said.find((message) => message.tool_calls) ?? {};
      whole.message = { role: "assistant", content, ...(thinking && { thinking }), ...(tool_calls && { tool_calls }) };
      return Response.json(whole);
    }
    const bytes = lines.map((line) => line && new TextEncoder().encode(`${JSON.stringify(line)}\n`));
    return new Response(
      new ReadableStream({
        async start(controller) {
          for (const line of bytes) {
            if (line === undefined) return; // It stays silent for as long as the client waits.
            // In two pieces, because a line of the stream need not come as one, nor a character.
            const half = line.length >> 1;
            controller.enqueue(line.slice(0, half));
            await Bun.sleep(0);
            controller.enqueue(line.slice(half));
          }
          controller.close();
        },
        cancel() {
          asked.aborted = true;
        },
      }),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 0,
    async fetch(http) {
      const { pathname: path } = new URL(http.url);
      const text = await http.text();
      const asked: OllamaAsked = {
        method: http.method,
        path,
        authorization: http.headers.get("authorization"),
        body: text === "" ? {} : JSON.parse(text),
        aborted: false,
      };
      requests.push(asked);
      http.signal.addEventListener("abort", () => {
        asked.aborted = true;
        if (path === "/api/chat") {
          free = Bun.sleep(state.readsOnMs);
        }
      });
      if (options.key !== undefined && asked.authorization !== `Bearer ${options.key}`) {
        return refuse("unauthorized", 401);
      }
      if (state.silent.includes(path)) {
        return await new Promise<Response>(() => {});
      }
      switch (`${http.method} ${path}`) {
        case "GET /api/version":
          return Response.json({ version: state.version });
        case "GET /api/tags":
          return Response.json({
            models: Object.entries(state.models).map(([name, model]) => ({
              name,
              model: name,
              modified_at: "2026-12-23T10:00:00Z",
              size: 1,
              // Another one for a model that was fetched again.
              digest: new Bun.CryptoHasher("sha256").update(JSON.stringify([name, model])).digest("hex"),
              details: { family: "fake" },
              ...(model.remote && remoteOf(name, model.remote)),
            })),
          });
        case "POST /api/show": {
          const { context, capabilities = ["completion", "tools"], remote } = state.models[asked.body.model] ?? {};
          const shown = context === undefined ? undefined : {
            license: "words ".repeat(2000),
            details: { family: "fake" },
            model_info: { "general.architecture": "fake", "fake.context_length": context, "fake.vision.context_length": 77 },
            capabilities,
            ...(remote && !asked.body.model.endsWith("cloud") && remoteOf(asked.body.model, remote)),
          };
          return state.show?.(shown) ?? (shown ? Response.json(shown) : refuse(`model '${asked.body.model}' not found`, 404));
        }
        case "GET /":
          return new Response("Ollama is running");
        case "POST /api/chat":
          await free;
          return state.chat?.(asked.body.messages) ?? (await chat(asked));
        default:
          return new Response("404 page not found", { status: 404 });
      }
    },
  });
  const url = `http://127.0.0.1:${server.port}/`;
  return {
    url,
    port: String(server.port),
    requests,
    loaded,
    state,
    /** The requests that had a chat in them. */
    chats: () => requests.filter(({ path }) => path === "/api/chat"),
    paths: () => requests.map(({ method, path }) => `${method} ${path}`),
    stop: () => server.stop(true),
  };
}
