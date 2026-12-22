import { spyOn } from "bun:test";

/**
 * Fake model servers on loopback that refuse what the real ones refuse by their own documentation, in the words of it
 * where it has some. They are no copies: a real one can have a rule that its pages do not name.
 *
 * What each answers follows from the last message of the person. "read ..." calls read_file for README.md, "read
 * twice ..." does it again after the first result, and the answer then begins with the server's name.
 */
type Json = Record<string, any>;

export interface Asked {
  path: string;
  headers: Headers;
  body: Json;
  raw: string;
}

export type StrictServer = ReturnType<typeof serve>;

/** What a rule throws: the answer that the server gives in place of a model's. */
class Refusal extends Error {
  constructor(message: string, readonly body: object, readonly status = 400) {
    super(message);
  }
}

function serve(answer: (asked: Asked) => object[]) {
  const requests: Asked[] = [];
  const refusals: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      const raw = await http.text();
      const asked = { path: new URL(http.url).pathname, headers: http.headers, body: JSON.parse(raw) as Json, raw };
      requests.push(asked);
      try {
        const events = answer(asked).map((event) => `data: ${JSON.stringify(event)}\n\n`);
        return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
      } catch (error) {
        if (!(error instanceof Refusal)) {
          throw error;
        }
        refusals.push(error.message);
        return Response.json(error.body, { status: error.status });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, refusals, stop: () => server.stop(true) };
}

/** A model's next step, or its answer in words. */
function next(name: string, said: string, results: string[]): { text: string; calls: { name: string; input: object }[] } {
  const reads = said.includes("twice") ? 2 : said.includes("read") ? 1 : 0;
  return results.length < reads
    ? { text: `${name} looks.`, calls: [{ name: "read_file", input: { path: "README.md" } }] }
    : { text: `${name} got: ${results.at(-1)?.split("\n", 1)[0] ?? "no file"}`, calls: [] };
}

/** The last message of the person in a request of the OpenAI-compatible form, and what the tools said since. */
function lastTurn(messages: Json[]): [said: string, results: string[]] {
  const at = messages.findLastIndex(({ role }) => role === "user");
  const results = messages.slice(at).filter(({ role }) => role === "tool");
  return [messages[at]?.content, results.map(({ content }) => content)];
}

/** An answer of the OpenAI-compatible form. */
function chatEvents({ text, calls }: ReturnType<typeof next>): object[] {
  const event = (fields: object) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...fields });
  const tools = calls.map(({ name, input }, index) => ({
    index,
    id: `chatcmpl-tool-${index}`, // vLLM's form, and the same in every step.
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  }));
  const deltas = [{ role: "assistant", content: text }, ...(tools.length > 0 ? [{ tool_calls: tools }] : [])];
  const finish_reason = tools.length > 0 ? "tool_calls" : "stop";
  return [
    ...deltas.map((delta) => event({ choices: [{ index: 0, delta, finish_reason: null }] })),
    event({ choices: [{ index: 0, delta: {}, finish_reason }] }),
    event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
  ];
}

/**
 * A local server with the chat template of Mistral Nemo, which is a program that ends a request with these errors:
 * https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407, tokenizer_config.json, chat_template.
 */
export function startNemo() {
  const refuse = (message: string): never => {
    throw new Refusal(message, { error: { message, type: "invalid_request_error" } });
  };
  return serve(({ path, body }) => {
    if (path !== "/v1/chat/completions") {
      refuse(`no such path: ${path}`);
    }
    const messages: Json[] = body.messages[0].role === "system" ? body.messages.slice(1) : body.messages;
    // Like the template, which leaves the calls and their results out of the count.
    const spoken = messages.filter(({ role, tool_calls }) => role !== "tool" && tool_calls === undefined);
    if (spoken.some(({ role }, at) => (role === "user") !== (at % 2 === 0))) {
      refuse("After the optional system message, conversation roles must alternate user/assistant/user/assistant/...");
    }
    const ids = messages.flatMap(({ tool_calls = [], tool_call_id = [] }) =>
      [...tool_calls.map(({ id }: Json) => id), tool_call_id].flat(),
    );
    if (ids.some((id) => !/^[a-zA-Z0-9]{9}$/.test(id))) {
      refuse("Tool call IDs should be alphanumeric strings with length 9!");
    }
    return chatEvents(next("nemo", ...lastTurn(messages)));
  });
}

/**
 * Anthropic's Messages API: https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls for calls
 * and results, https://platform.claude.com/docs/en/api/errors for the form of an error and the last message.
 */
export function startClaude() {
  const refuse = (message: string, status = 400, type = "invalid_request_error"): never => {
    throw new Refusal(message, { type: "error", error: { type, message } }, status);
  };
  return serve(({ path, headers, body }) => {
    if (path !== "/v1/messages") {
      refuse(`no such path: ${path}`, 404, "not_found_error");
    }
    if (!headers.get("x-api-key")) {
      refuse("x-api-key header is required", 401, "authentication_error");
    }
    const messages: { role: string; content: Json[] }[] = body.messages;
    if (messages.at(-1)?.role !== "user") {
      refuse("This model does not support assistant message prefill. The conversation must end with a user message.");
    }
    for (const [at, { content }] of messages.entries()) {
      if (content.some(({ type, text }) => type === "text" && text.trim() === "")) {
        refuse(`messages.${at}: text content blocks must contain non-whitespace text`);
      }
      const calls = content.filter(({ type }) => type === "tool_use").map(({ id }) => id);
      const after = messages[at + 1]?.content ?? [];
      // The results come first in the message right after the calls, and any text of the person behind them.
      const answered = after.slice(0, calls.length).map(({ tool_use_id }) => tool_use_id);
      if (calls.some((id) => !/^[a-zA-Z0-9_-]+$/.test(id)) || new Set(calls).size < calls.length) {
        refuse(`messages.${at}: tool_use ids must be unique and match ^[a-zA-Z0-9_-]+$`);
      }
      if (calls.some((id) => !answered.includes(id))) {
        refuse(`messages.${at}: tool_use ids were found without tool_result blocks immediately after: ${calls}`);
      }
      const asked = (messages[at - 1]?.content ?? []).filter(({ type }) => type === "tool_use").map(({ id }) => id);
      if (content.some(({ type, tool_use_id }) => type === "tool_result" && !asked.includes(tool_use_id))) {
        refuse(`messages.${at}: unexpected tool_use_id found in tool_result blocks`);
      }
    }
    const isSaid = ({ content }: { content: Json[] }) => content.some(({ type }) => type === "text");
    const last = messages.findLastIndex((message) => message.role === "user" && isSaid(message));
    const said = messages[last]?.content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");
    const results = messages.slice(last + 1).flatMap(({ content }) => content.filter(({ type }) => type === "tool_result"));
    const { text, calls } = next("claude", said ?? "", results.map(({ content }) => content));
    const blocks = [
      { type: "text", text },
      ...calls.map(({ name, input }, index) => ({ type: "tool_use", id: `toolu_${messages.length}_${index}`, name, input })),
    ];
    return claudeEvents(blocks, body.model);
  });
}

function claudeEvents(blocks: Json[], model: string): object[] {
  const usage = { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 };
  const empty: Json = { text: { text: "" }, tool_use: { input: {} } };
  const deltas = (block: Json): Json[] =>
    block.type === "tool_use"
      ? [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }]
      : [{ type: "text_delta", text: block.text }];
  return [
    { type: "message_start", message: { type: "message", id: "msg_1", role: "assistant", model, content: [], stop_reason: null, usage } },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: { ...block, ...empty[block.type] } },
      ...deltas(block).map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: blocks.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn" }, usage },
    { type: "message_stop" },
  ];
}

/** What goes to a company's own address reaches its fake, and nothing leaves this computer. Restore the mock after. */
export function divert(fakes: Record<string, { url: string }>) {
  const real = globalThis.fetch;
  return spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL, init?: RequestInit) => {
    const { origin, hostname, pathname } = new URL(input);
    const fake = fakes[origin];
    if (fake === undefined && hostname !== "127.0.0.1") {
      throw new Error(`the test would have asked ${origin}`);
    }
    return await real(fake ? `${fake.url}${pathname}` : input, init);
  }) as typeof fetch);
}
