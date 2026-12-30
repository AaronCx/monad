import { spyOn } from "bun:test";
import { isDeepStrictEqual } from "node:util";

/**
 * Fake model servers on loopback that refuse what the real ones refuse by their own documentation, in the words of it
 * where it has some. They are no copies: a real one can have a rule that its pages do not name.
 *
 * What each answers follows from the last message of the person. "read ..." calls read_file for README.md, "read
 * twice ..." and "read 8 times ..." do it again after each result, "both" makes two calls at once, and the answer then
 * begins with the server's name. Those that think do it before every answer, as the current models of their companies.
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

/** What a server answers: the events of a stream, or one object. */
function serve(answer: (asked: Asked) => object[] | object, marks: string[] = []) {
  const requests: Asked[] = [];
  const refusals: string[] = [];
  const looks: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      const path = new URL(http.url).pathname;
      if (http.method === "GET") {
        looks.push(path);
        return Response.json({ error: { message: `no such page: ${path}` } }, { status: 404 });
      }
      const raw = await http.text();
      const asked = { path, headers: http.headers, body: JSON.parse(raw) as Json, raw };
      requests.push(asked);
      try {
        const answered = answer(asked);
        if (!Array.isArray(answered)) {
          return Response.json(answered);
        }
        const events = answered.map((event) => `data: ${JSON.stringify(event)}\n\n`);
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
  /**
   * `marks`: every signature and every sealed thought that the server gave, in the order it gave them. `looks`: the pages that
   * it was asked for, of which it has none.
   */
  return { url: `http://127.0.0.1:${server.port}`, requests, refusals, looks, marks, stop: () => server.stop(true) };
}

/** A model's next step, or its answer in words. */
function next(name: string, said: string, results: string[]): { text: string; calls: { name: string; input: object }[] } {
  const times = Number(/read (\d+) times/.exec(said)?.[1] ?? (said.includes("twice") ? 2 : 1));
  const atOnce = said.includes("both") ? 2 : 1;
  return said.includes("read") && results.length < times * atOnce
    ? { text: said.includes("quietly") ? "\n" : `${name} looks.`, calls: Array(atOnce).fill({ name: "read_file", input: { path: "README.md" } }) }
    : { text: `${name} got: ${results.at(-1)?.split("\n", 1)[0] ?? "no file"}`, calls: [] };
}

/** The last message of the person in a request of the OpenAI-compatible form, and what the tools said since. */
function lastTurn(messages: Json[]): [said: string, results: string[]] {
  const at = messages.findLastIndex(({ role }) => role === "user");
  const results = messages.slice(at).filter(({ role }) => role === "tool");
  const said = messages[at]?.content;
  const words = Array.isArray(said) ? said.flatMap(({ text }) => text ?? []).join("\n") : said;
  return [words, results.map(({ content }) => content)];
}

/** An answer of the OpenAI-compatible form. What a gateway thought comes before it, and its calls can have a mark. */
function chatEvents({ text, calls }: ReturnType<typeof next>, thought: object[] = [], marked: object[] = []): object[] {
  const event = (fields: object) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...fields });
  const tools = calls.map(({ name, input }, index) => ({
    index,
    id: `chatcmpl-tool-${index}`, // vLLM's form, and the same in every step.
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
    ...marked[index],
  }));
  const deltas = [...thought, { role: "assistant", content: text }, ...(tools.length > 0 ? [{ tool_calls: tools }] : [])];
  const finish_reason = tools.length > 0 ? "tool_calls" : "stop";
  return [
    ...deltas.map((delta) => event({ choices: [{ index: 0, delta, finish_reason: null }] })),
    event({ choices: [{ index: 0, delta: {}, finish_reason }] }),
    event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
  ];
}

/** A refusal in OpenAI's form, which the servers that speak its older interface have too. */
function refuse(message: string, status = 400, code: string | null = null): never {
  throw new Refusal(message, { error: { message, type: "invalid_request_error", param: null, code } }, status);
}

/**
 * A local server with the chat template of Mistral Nemo, which is a program that ends a request with these errors:
 * https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407, tokenizer_config.json, chat_template.
 */
export function startNemo() {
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
 * A local server with the chat template that vLLM has for Llama 3.1, and Meta's own for 3.1 to 3.3, which end a request
 * with this error: https://github.com/vllm-project/vllm/blob/main/examples/tool_chat_template_llama3.1_json.jinja
 */
export function startLlama() {
  return serve(({ body }) => {
    const messages: Json[] = body.messages;
    if (messages.some(({ tool_calls = [] }) => tool_calls.length > 1)) {
      refuse("This model only supports single tool-calls at once!");
    }
    return chatEvents(next("llama", ...lastTurn(messages)));
  });
}

/**
 * Anthropic's Messages API: https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls for calls
 * and results, https://platform.claude.com/docs/en/api/errors for the form of an error and the last message. Its models
 * think: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks and
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/blocks have what a block may come back with.
 * That half an emoji is no JSON to it is on no page, but in many reports: https://github.com/langchain-ai/deepagentsjs/issues/631.
 * With `thinks`, the tokens of thinking in each answer, it counts a request as it is: four characters to a token, and what
 * it thought in full. Else it says 100. `step` is what it does next.
 */
export function startClaude({ thinks, step = next }: { thinks?: number; step?: typeof next } = {}) {
  const isThinking = ({ type }: Json) => type === "thinking" || type === "redacted_thinking";
  /** Every block of thinking that was given: the one before it, what stood before it, and how many its answer had. */
  const given = new Map<string, { previous?: string; prefix: string; count: number }>();
  const marks: string[] = [];
  /** What a block is bound to. Other thinking is not of it, because the oldest may be left out. */
  const prefixOf = ({ system, tools, messages }: Json, said: Json[]) =>
    JSON.stringify([system, tools, messages.map(({ content }: Json) => content.filter((block: Json) => !isThinking(block))), said]);
  const checkThinking = (body: Json) => {
    let previous: string | undefined;
    for (const [at, { content }] of (body.messages as { content: Json[] }[]).entries()) {
      const blocks = content.filter(isThinking);
      for (const block of blocks) {
        const known = given.get(JSON.stringify(block));
        const before = content.slice(0, content.indexOf(block)).filter((each) => !isThinking(each));
        if (known === undefined || known.count !== blocks.length) {
          refuse(`messages.${at}: \`thinking\` or \`redacted_thinking\` blocks cannot be modified`);
        }
        if (known?.prefix !== prefixOf({ ...body, messages: body.messages.slice(0, at) }, before)) {
          refuse(`messages.${at}: the \`thinking\` block is bound to a different conversation`);
        }
        if (previous !== undefined && known?.previous !== previous) {
          refuse(`messages.${at}: a \`thinking\` block before this one was left out or moved`);
        }
        previous = JSON.stringify(block);
      }
    }
    return previous;
  };
  const refuse = (message: string, status = 400, type = "invalid_request_error"): never => {
    throw new Refusal(message, { type: "error", error: { type, message } }, status);
  };
  return serve(({ path, headers, body, raw }) => {
    if (/(?<!\\)\\ud[89a-f]/.test(raw)) {
      refuse("The request body is not valid JSON: no low surrogate in string");
    }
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
    let previous = checkThinking(body);
    const isSaid = ({ content }: { content: Json[] }) => content.some(({ type }) => type === "text");
    const last = messages.findLastIndex((message) => message.role === "user" && isSaid(message));
    const said = messages[last]?.content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");
    const results = messages.slice(last + 1).flatMap(({ content }) => content.filter(({ type }) => type === "tool_result"));
    const { text, calls } = step("claude", said ?? "", results.map(({ content }) => content));
    const mark = (kind: string) => marks[marks.push(`${kind}-${marks.length}-of-claude`) - 1];
    const thoughts = [
      { type: "thinking", thinking: "", signature: mark("signature") }, // As without a summary, which is the default.
      { type: "redacted_thinking", data: mark("redacted") },
      { type: "thinking", thinking: "The file has it.", signature: mark("signature") },
    ];
    for (const block of thoughts) {
      given.set(JSON.stringify(block), { previous, prefix: prefixOf(body, []), count: thoughts.length });
      previous = JSON.stringify(block);
    }
    const blocks = [
      ...thoughts,
      { type: "text", text },
      ...calls.map(({ name, input }, index) => ({ type: "tool_use", id: `toolu_${messages.length}_${index}`, name, input })),
    ];
    if (thinks === undefined) {
      return claudeEvents(blocks, body.model);
    }
    const sent = messages.flatMap(({ content }) => content.filter(isThinking));
    const tokens = Math.ceil((raw.length - JSON.stringify(sent).length) / 4) + (sent.length / thoughts.length) * thinks;
    return claudeEvents(blocks, body.model, tokens, thinks + 10);
  }, marks);
}

function claudeEvents(blocks: Json[], model: string, input_tokens = 100, output_tokens = 10): object[] {
  const usage = { input_tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens };
  const empty: Json = { text: { text: "" }, tool_use: { input: {} }, thinking: { thinking: "", signature: "" } };
  const deltasOf: Record<string, (block: Json) => Json[]> = {
    text: ({ text }) => [{ type: "text_delta", text }],
    tool_use: ({ input }) => [{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
    thinking: ({ thinking, signature }) => [{ type: "thinking_delta", thinking }, { type: "signature_delta", signature }],
    redacted_thinking: () => [], // It comes whole.
  };
  return [
    { type: "message_start", message: { type: "message", id: "msg_1", role: "assistant", model, content: [], stop_reason: null, usage } },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: { ...block, ...empty[block.type] } },
      ...(deltasOf[block.type]?.(block) ?? []).map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: blocks.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn" }, usage },
    { type: "message_stop" },
  ];
}

/**
 * OpenAI at its own address. https://developers.openai.com/api/docs/guides/reasoning says of its older interface, Chat
 * Completions, that it "does not support function calling with GPT-6 Astra or GPT-6.1 Sol"; without tools it answers,
 * as a mixed turn asks. The Responses interface wants a result for every call and a call for every result, and what it
 * did not store cannot be named by an id (https://developers.openai.com/api/docs/guides/conversation-state). Its models
 * think, and what comes back of it must be what was given, in front of what followed it.
 */
export function startOpenAI() {
  /** Every item that was given, by its id, with the one that followed it. */
  const given = new Map<string, { item: Json; next?: Json }>();
  const marks: string[] = [];
  return serve(({ path, headers, body }) => {
    if (!headers.get("authorization")?.startsWith("Bearer ")) {
      refuse("You didn't provide an API key.", 401, "invalid_api_key");
    }
    if (path === "/v1/chat/completions") {
      if (body.tools !== undefined) {
        refuse(`Chat Completions does not support function calling with ${body.model}. Use the Responses API.`);
      }
      const message = { role: "assistant", content: next("openai", ...lastTurn(body.messages)).text };
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      return { id: "c", object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, message, finish_reason: "stop" }], usage };
    }
    if (path !== "/v1/responses") {
      refuse(`no such path: ${path}`, 404);
    }
    const input: Json[] = body.input.map((item: Json) => {
      const stored = item.type === "item_reference" && body.store !== false ? given.get(item.id)?.item : item;
      return stored ?? refuse(`Item with id '${item.id}' not found.`, 404);
    });
    const named = input.find(({ type }) => type === "item_reference");
    if (named !== undefined) {
      refuse(`Item with id '${named.id}' not found. Items are not persisted when \`store\` is set to false.`, 404);
    }
    /** What an item says, in the form in which it was given and in the one in which it comes back. */
    const gist = ({ call_id, content, encrypted_content }: Json = {}) => call_id ?? encrypted_content ?? content?.[0].text ?? content;
    for (const [at, item] of input.entries()) {
      const known = item.type === "reasoning" ? given.get(item.id) : undefined;
      if (item.type === "reasoning" && JSON.stringify([known?.item.encrypted_content, known?.item.summary]) !== JSON.stringify([item.encrypted_content, item.summary])) {
        refuse(`The encrypted content of item '${item.id}' could not be verified.`, 400, "invalid_encrypted_content");
      }
      if (known !== undefined && gist(known.next) !== gist(input[at + 1])) {
        refuse(`Item '${item.id}' of type 'reasoning' was provided without its required following item.`);
      }
    }
    const idsOf = (kind: string) => input.filter(({ type }) => type === kind).map(({ call_id }) => call_id as string);
    const [calls, outputs] = [idsOf("function_call"), idsOf("function_call_output")];
    const [open, stray] = [calls.find((id) => !outputs.includes(id)), outputs.find((id) => !calls.includes(id))];
    if (open !== undefined || stray !== undefined) {
      refuse(open ? `No tool output found for function call ${open}.` : `No tool call found for function call output with call_id ${stray}.`);
    }
    const last = input.findLastIndex(({ role }) => role === "user");
    const said = input[last]?.content.map(({ text }: Json) => text).join("\n");
    const results = input.slice(last).filter(({ type }) => type === "function_call_output").map(({ output }) => output);
    const { text, calls: asks } = next("openai", said, results);
    const at = input.length;
    const thought = (...summary: string[]) => ({
      type: "reasoning",
      id: `rs_${marks.length}`,
      summary: summary.map((text) => ({ type: "summary_text", text })),
      encrypted_content: marks[marks.push(`encrypted-${marks.length}-of-openai`) - 1],
    });
    const items = [
      thought("The file has it.", "One look will do."),
      { type: "message", id: `msg_${at}`, role: "assistant", phase: asks.length > 0 ? "commentary" : "final_answer", content: [{ type: "output_text", text, annotations: [] }] },
      ...asks.flatMap(({ name, input }, index) => [
        ...(index === 0 ? [thought()] : []),
        { type: "function_call", id: `fc_${at}_${index}`, call_id: `call_${at}_${index}`, name, arguments: JSON.stringify(input) },
      ]),
    ];
    for (const [index, item] of items.entries()) {
      given.set(item.id, { item, next: items[index + 1] });
    }
    return responseEvents(items);
  }, marks);
}

function responseEvents(output: Json[]): object[] {
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 } };
  const response = { id: "resp_1", object: "response", created_at: 1, model: "m", output: [] };
  const deltas = (item: Json, output_index: number): object[] => {
    if (item.type === "message") {
      return [{ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: item.content[0].text }];
    }
    if (item.type === "reasoning") {
      return item.summary.flatMap(({ text }: Json, summary_index: number) => {
        const of = { item_id: item.id, output_index, summary_index };
        return [
          { type: "response.reasoning_summary_part.added", ...of },
          { type: "response.reasoning_summary_text.delta", ...of, delta: text },
          { type: "response.reasoning_summary_part.done", ...of },
        ];
      });
    }
    return [{ type: "response.function_call_arguments.delta", item_id: item.id, output_index, delta: item.arguments }];
  };
  const begun: Json = { message: { content: [] }, function_call: { arguments: "" }, reasoning: { summary: [], encrypted_content: "" } };
  return [
    { type: "response.created", response },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item: { ...item, ...begun[item.type], status: "in_progress" } },
      ...deltas(item, output_index),
      { type: "response.output_item.done", output_index, item: { ...item, status: "completed" } },
    ]),
    { type: "response.completed", response: { ...response, output, usage } },
  ];
}

/**
 * A gateway that speaks OpenAI's older interface and refuses every field that is not of it. It can stand for two that
 * have a field of their own for what a model thought:
 * - "gemini": Google's, where the first call of each step of the running turn needs its mark
 *   (https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures);
 * - "openrouter": reasoning_details, which come in pieces and go back whole and as they were
 *   (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), and cache_control for Claude's models
 *   (https://openrouter.ai/docs/guides/best-practices/prompt-caching). It has its own path and wants a key.
 */
export function startGateway(form?: "gemini" | "openrouter") {
  /** What each answer had of it, by the id of its first call. */
  const given = new Map<string, unknown>();
  const marks: string[] = [];
  const FIELDS = ["model", "messages", "max_tokens", "tools", "tool_choice", "stream", "stream_options"];
  const PATH = form === "openrouter" ? "/api/v1/chat/completions" : "/v1/chat/completions";
  const OF_A_MESSAGE = ["role", "content", "tool_calls", "tool_call_id", ...(form === "openrouter" ? ["reasoning_details"] : [])];
  const markOf = (message: Json) =>
    form === "gemini" ? message.tool_calls[0].extra_content?.google?.thought_signature : message.reasoning_details;
  return serve(({ path, headers, body }) => {
    if (path !== PATH) {
      refuse(`no such path: ${path}`, 404);
    }
    if (form === "openrouter" && !headers.get("authorization")?.startsWith("Bearer ")) {
      refuse("No auth credentials found", 401);
    }
    const messages: Json[] = body.messages;
    const isMarked = form === "openrouter" && body.model.startsWith("anthropic/") && isDeepStrictEqual(body.cache_control, { type: "ephemeral" });
    const other = Object.keys(body).filter((name) => !FIELDS.includes(name) && !(isMarked && name === "cache_control"));
    const inside = messages.flatMap((message) => Object.keys(message).filter((name) => !OF_A_MESSAGE.includes(name)));
    if (other.length + inside.length > 0) {
      refuse(`Unrecognized request argument supplied: ${[...other, ...inside]}`);
    }
    const turn = messages.slice(messages.findLastIndex(({ role }) => role === "user"));
    for (const message of turn.filter(({ tool_calls }) => tool_calls !== undefined)) {
      const [mark, known] = [markOf(message), given.get(message.tool_calls[0].id)];
      if ((mark !== undefined || form === "gemini") && !isDeepStrictEqual(mark, known)) {
        refuse(form === "gemini" ? "Function call is missing a thought_signature in functionCall parts." : "Invalid signature in thinking block");
      }
    }
    const step = next("gateway", ...lastTurn(messages));
    const mark = (kind: string) => marks[marks.push(`${kind}-${marks.length}-of-${form}`) - 1];
    // A plain gateway names the calls of every step alike, as vLLM does.
    const names = step.calls.map((_, index) => (form ? { id: `call_${messages.length}_${index}` } : {}));
    const first = `call_${messages.length}_0`;
    if (form === "gemini" && step.calls.length > 0) {
      const thought_signature = mark("signature");
      given.set(first, thought_signature);
      return chatEvents(step, [{ reasoning_content: "The file has it." }], [{ ...names[0], extra_content: { google: { thought_signature } } }, ...names.slice(1)]);
    }
    if (form === "openrouter") {
      const text = { type: "reasoning.text", signature: null, id: "reasoning-text-1", format: "anthropic-claude-v1", index: 0 };
      const summary = { type: "reasoning.summary", id: "reasoning-summary-1", format: "openai-responses-v1", index: 3 };
      const [one, two] = [mark("signature"), mark("signature")];
      const sealed = { type: "reasoning.encrypted", data: mark("encrypted"), id: first, format: "google-gemini-v1", index: 2 };
      const pieces = [
        { ...text, text: "The file " }, { ...text, text: "has it." }, { ...text, text: "", signature: one },
        { ...text, text: "One look will do.", index: 1 }, { ...text, signature: two, index: 1 },
        sealed, { ...sealed, data: mark("encrypted") },
        { ...summary, summary: "It looks " }, { ...summary, summary: "into the file." },
      ];
      given.set(first, [
        { ...text, text: "The file has it.", signature: one }, { ...text, text: "One look will do.", signature: two, index: 1 },
        pieces[5], pieces[6], { ...summary, summary: "It looks into the file." },
      ]);
      return chatEvents(step, pieces.map((piece) => ({ reasoning: "so", reasoning_details: [piece] })), names);
    }
    return chatEvents(step);
  }, marks);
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
