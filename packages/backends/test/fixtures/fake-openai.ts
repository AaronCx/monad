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
 *   anything else     "echo: <the message>" in two deltas
 *
 * Tests start it in their own process. Run alone, it prints its base URL and serves until it is killed.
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

/** The deltas of one answer, and why it ends; undefined when it never does. */
function answer(messages: ChatMessage[]): { deltas: Delta[]; finish?: Finish; noUsage?: boolean } {
  const said = messages.findLastIndex(({ role }) => role === "user");
  const text = messages[said]?.content ?? "";
  const word = text.split(" ", 1)[0] as string;
  const shell: [string, unknown] = ["shell", { command: text.slice("shell ".length) }];
  const result = messages.slice(said).findLast(({ role }) => role === "tool")?.content;
  if (word === "stall") {
    return { deltas: [{ content: "one moment" }] };
  }
  if (word === "length" || word === "refuse") {
    return { deltas: [{ content: "cut" }], finish: word === "length" ? "length" : "content_filter" };
  }
  const call = word === "shell" ? shell : new Map(Object.entries(CALLS)).get(word);
  if (call && (result == null || word === "steps")) {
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
  const words = result == null ? ["echo: ", text] : ["result: ", result.split("\n", 1)[0] as string];
  return { deltas: words.map((content) => ({ content })), finish: "stop", noUsage: word === "nousage" };
}

export function startFakeOpenAI() {
  const requests: ChatRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // "stall" stays silent for as long as the client waits.
    async fetch(http) {
      const body = (await http.json()) as Pick<ChatRequest, "model" | "messages" | "tools">;
      const { pathname: path } = new URL(http.url);
      const request = { ...body, path, authorization: http.headers.get("authorization"), aborted: false };
      requests.push(request);
      const { deltas, finish, noUsage } = answer(body.messages);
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
  console.log(startFakeOpenAI().url);
}
