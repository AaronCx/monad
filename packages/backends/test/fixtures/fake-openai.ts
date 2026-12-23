/**
 * A fake OpenAI-compatible server on a free port: POST <url>/chat/completions, streamed as SSE, with a usage
 * chunk at the end. No key, no network, deterministic. What it answers follows from the last user message:
 *
 *   "perm ..."        a write_file call, then "permission outcome: <allowed|denied>" once it has the result
 *   "read ..."        a read_file call for README.md, then "result: <the first line of the output>"
 *   "checks ..."      a run_checks call, then the same
 *   "shell ..."       a shell call with the rest of the message as the command, then the same
 *   "background ..."  a shell call that leaves a process running, then the same
 *   "steps ..."       a read_file call every time, so the turn never ends by itself
 *   "stall ..."       one text delta, then nothing
 *   "length ..."      one text delta, then finish_reason length
 *   "refuse ..."      the same with content_filter
 *   "nousage ..."     like anything else, with no usage chunk
 *   "long ..."        LONG_ANSWER
 *   anything else     "echo: <the message>" in two deltas
 *
 * It also follows the prompts of the live acceptance scripts in apps/cli/test/acceptance, so they can be rehearsed
 * here: "Join these two parts ...: a and b" answers "ab"; "Reply with only the ... word you answered ..." answers
 * from the assistant messages it was sent (none, when the history was lost); "Create a file named <f> ...
 * containing exactly the word <w>" and "create <f> containing <w>" call write_file, the first of them followed by
 * `cat <f>`, as a real model checked its work; "Read the file <f> ..." calls read_file; "print ... with <command>"
 * calls shell. For the model "forgetful" every such recall answer is wrong.
 *
 * `before` is asked at every request, and its answer waits for that, so that a test can act between two steps of a turn.
 * With a key, a request without "Authorization: Bearer <key>" gets HTTP 401, as from a server that wants one.
 * GET /health answers 200, as llama-server does. Tests start it in their own process. Run alone, it takes the
 * key from FAKE_OPENAI_KEY, prints its base URL and serves until it is killed.
 */
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

interface ChatRequest {
  /** Of the URL it was sent to. */
  path: string;
  authorization: string | null;
  model: string;
  messages: ChatMessage[];
  tools: { function: { name: string } }[];
  /** Whether the client has closed the connection before the answer was complete. */
  aborted: boolean;
}

/** More than a pipe holds. */
export const LONG_ANSWER = "x".repeat(200_000);

const USAGE = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };

const CALLS: Record<string, [name: string, args: unknown]> = {
  perm: ["write_file", { path: "held.txt", content: "held" }],
  read: ["read_file", { path: "README.md" }],
  steps: ["read_file", { path: "README.md" }],
  checks: ["run_checks", { only: ["secrets"] }],
  background: ["shell", { command: "echo up; sleep 300", background: true }],
};

type Delta = { content: string } | { tool_calls: unknown[] };
type Finish = "stop" | "tool_calls" | "length" | "content_filter";

/** What a model that follows the acceptance prompts says to one, or the call it makes. */
function acceptance(text: string, before: ChatMessage[], model: string): string | [string, unknown] | undefined {
  const join = /^Join these two parts .*: (\S+) and (\S+)$/.exec(text);
  if (join) {
    return `${join[1]}${join[2]}`;
  }
  if (text.startsWith("Reply with only the ")) {
    const said = before.flatMap(({ role, content }) => (role === "assistant" && content ? [content] : []));
    const word = (text.includes("very first") ? said[0] : said.at(-1)) ?? "";
    const cased = text.includes("uppercase") ? word.toUpperCase() : text.includes("lowercase") ? word.toLowerCase() : word;
    return model === "forgetful" ? "I do not remember." : `${cased}${/the digit (\d)/.exec(text)?.[1] ?? ""}`;
  }
  const create = /^[Cc]reate (?:a file named )?(\S+) .*?containing (?:exactly the word )?([^\s.]+)/.exec(text);
  if (create) {
    return ["write_file", { path: create[1], content: create[2] }];
  }
  const read = /^Read the file (\S+) /.exec(text);
  if (read) {
    return ["read_file", { path: read[1] }];
  }
  const print = /^print .* with (.+)$/.exec(text);
  return print ? ["shell", { command: print[1] }] : undefined;
}

/** The deltas of one answer, and why it ends; undefined when it never does. */
function answer(messages: ChatMessage[], model: string): { deltas: Delta[]; finish?: Finish; noUsage?: boolean } {
  const said = messages.findLastIndex(({ role }) => role === "user");
  const text = messages[said]?.content ?? "";
  const word = text.split(" ", 1)[0] as string;
  const shell: [string, unknown] = ["shell", { command: text.slice("shell ".length) }];
  const results = messages.slice(said).filter(({ role }) => role === "tool");
  const result = results.at(-1)?.content;
  const created = /^Create a file named (\S+) /.exec(text)?.[1];
  const checksWork = created !== undefined && results.length === 1;
  const scripted: ReturnType<typeof acceptance> = checksWork
    ? ["shell", { command: `cat ${created}` }]
    : acceptance(text, messages.slice(0, said), model);
  if (typeof scripted === "string") {
    return { deltas: [{ content: scripted }], finish: "stop" };
  }
  if (word === "stall") {
    return { deltas: [{ content: "one moment" }] };
  }
  if (word === "length" || word === "refuse") {
    return { deltas: [{ content: "cut" }], finish: word === "length" ? "length" : "content_filter" };
  }
  const call = scripted ?? (word === "shell" ? shell : new Map(Object.entries(CALLS)).get(word));
  if (call && (result == null || checksWork || word === "steps")) {
    const [name, args] = call;
    const id = `call-${messages.length}`;
    // The name first and the arguments in two pieces, as servers stream them.
    const json = JSON.stringify(args);
    const part = (fn: object, more = {}) => ({ tool_calls: [{ index: 0, ...more, function: fn }] });
    const deltas = [
      part({ name, arguments: "" }, { id, type: "function" }),
      part({ arguments: json.slice(0, 9) }),
      part({ arguments: json.slice(9) }),
    ];
    return { deltas, finish: "tool_calls" };
  }
  if (word === "perm") {
    const outcome = result?.startsWith("wrote ") ? "allowed" : "denied";
    return { deltas: [{ content: `permission outcome: ${outcome}` }], finish: "stop" };
  }
  if (word === "long") {
    return { deltas: [{ content: LONG_ANSWER }], finish: "stop" };
  }
  const words = result == null ? ["echo: ", text] : ["result: ", result.split("\n", 1)[0] as string];
  return { deltas: words.map((content) => ({ content })), finish: "stop", noUsage: word === "nousage" };
}

export function startFakeOpenAI(options: { key?: string; before?: () => Promise<unknown> | undefined } = {}) {
  const requests: ChatRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // "stall" stays silent for as long as the client waits.
    async fetch(http) {
      const { pathname: path } = new URL(http.url);
      if (http.method === "GET" && path === "/health") {
        return Response.json({ status: "ok" });
      }
      if (http.method === "GET") {
        return Response.json({ error: { message: `no such page: ${path}` } }, { status: 404 });
      }
      if (options.key !== undefined && http.headers.get("authorization") !== `Bearer ${options.key}`) {
        return Response.json({ error: { message: "Invalid API Key", type: "authentication_error" } }, { status: 401 });
      }
      const body = (await http.json()) as Pick<ChatRequest, "model" | "messages" | "tools">;
      const request = { ...body, path, authorization: http.headers.get("authorization"), aborted: false };
      requests.push(request);
      await options.before?.();
      const { deltas, finish, noUsage } = answer(body.messages, body.model);
      const chunk = (fields: object) =>
        `data: ${JSON.stringify({ id: "chat-1", object: "chat.completion.chunk", created: 1, model: body.model, ...fields })}\n\n`;
      const stream = new ReadableStream({
        start(controller) {
          const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
          for (const delta of deltas) {
            send(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
          }
          if (finish !== undefined) {
            send(chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }));
            if (!noUsage) {
              send(chunk({ choices: [], usage: USAGE }));
            }
            send("data: [DONE]\n\n");
            controller.close();
          }
        },
        cancel() {
          request.aborted = true;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const url = `http://127.0.0.1:${server.port}/v1`;
  return { url, backend: `native:openai-compatible/fake@${url}`, requests, stop: () => server.stop(true) };
}

if (import.meta.main) {
  console.log(startFakeOpenAI({ key: process.env.FAKE_OPENAI_KEY || undefined }).url);
}
