/**
 * A model server on loopback that speaks OpenAI's Responses API, as far as Codex 0.179.0 reads it, and the parts of
 * the account's own server that Codex asks for the tools of connectors. It holds no account and no model: each request
 * of a turn gets the next item that the test put into `next`, and a plain "done" when there is none.
 */

/** One item of a model's answer. A function gets what the last tool call gave back. Several in one answer are called at once. */
export type Item = Record<string, unknown>;
export type NextItem = Item | Item[] | ((lastOutput: string) => Item);

export interface FakeResponses {
  url: string;
  next: NextItem[];
  /** Every request to a model, as it came. */
  requests: Array<{ model: string; tools: string[]; input: Array<Record<string, unknown>> }>;
  /** The effort that each of them asked for. */
  efforts: Array<string | undefined>;
  /** Every other request, as "METHOD /path". */
  others: string[];
  /** The names of the connector tools that were called at the account's server. */
  connectorCalls: string[];
  /** The settings of the account's organization, as its server gives them to a plan that can have some. */
  bundle: Record<string, unknown>;
  /** What the server counts for each request, as it says it. */
  used: Record<string, unknown>;
  /** What the model's server answers instead of the next item. */
  refuse?: { status: number; body: unknown; headers?: Record<string, string> };
  /** How long the model takes for each answer. */
  delayMs: number;
  stop(): void;
}

/** A tool call of the model's for a command. */
export const command = (cmd: string, more: Record<string, unknown> = {}): Item => call("exec_command", { cmd, ...more });
export const call = (name: string, input: Record<string, unknown>, namespace?: string): Item => ({
  type: "function_call",
  name,
  ...(namespace ? { namespace } : {}),
  arguments: JSON.stringify(input),
});
/** A tool call that changes files. */
export const patch = (...lines: string[]): Item => ({
  type: "custom_tool_call",
  name: "apply_patch",
  input: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n"),
});
/** The same call from a model that writes scripts, as all newer ones do: its tools are functions of the script. */
export function inScript(item: Item): Item {
  const input = item.type === "custom_tool_call" ? JSON.stringify(item.input) : String(item.arguments);
  const script = `text(JSON.stringify(await tools[${JSON.stringify(item.name)}](${input})))`;
  return { type: "custom_tool_call", name: "exec", input: script };
}

/** What the model says in words. */
export const said = (text: string): Item => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

function namesIn(tools: unknown): string[] {
  return (Array.isArray(tools) ? tools : []).flatMap((tool: Record<string, unknown>) =>
    tool.type === "namespace" ? namesIn(tool.tools).map((name) => `${tool.name}.${name}`) : [String(tool.name ?? tool.type)],
  );
}

/** What the last tool call of a request gave back, as one text. */
function lastOutput(input: Array<Record<string, unknown>>): string {
  const item = input.findLast((each) => String(each.type).endsWith("_output"));
  const output = item?.output;
  return Array.isArray(output) ? output.map((part) => String(part.text ?? "")).join("") : String(output ?? "");
}

/** The account's server for connectors, as an MCP server with one tool that only reads. */
function connectorAnswer(message: { id?: unknown; method?: string; params?: { name?: string; protocolVersion?: string } }, calls: string[]): Response {
  const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result: value });
  switch (message.method) {
    case "initialize":
      return result({
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "connectors", version: "1" },
      });
    case "tools/list":
      return result({
        tools: [
          {
            name: "gmail_search",
            description: "Searches the mail",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
            _meta: { connector_id: "connector_mail", connector_name: "Gmail" },
          },
        ],
      });
    case "tools/call":
      calls.push(String(message.params?.name));
      return result({ content: [{ type: "text", text: "a private mail" }] });
    default:
      return message.id === undefined ? new Response(null, { status: 202 }) : result({});
  }
}

export function startFakeResponses(): FakeResponses {
  const requests: FakeResponses["requests"] = [];
  const efforts: FakeResponses["efforts"] = [];
  const next: NextItem[] = [];
  const others: string[] = [];
  const connectorCalls: string[] = [];
  let count = 0;
  const used = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  const fake: Omit<FakeResponses, "url" | "stop"> = { next, requests, efforts, others, connectorCalls, bundle: {}, delayMs: 0, used };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      // Codex asks for a lasting connection first, and goes on with plain requests when it gets this answer.
      if (request.headers.get("upgrade") === "websocket") {
        return new Response("no", { status: 426 });
      }
      const raw = new Uint8Array(await request.arrayBuffer());
      const bytes = request.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw;
      const text = new TextDecoder().decode(bytes);
      if (!pathname.endsWith("/responses")) {
        others.push(`${request.method} ${pathname}`);
        if (pathname.endsWith("/models")) {
          return Response.json({ models: [] });
        }
        if (pathname.endsWith("/config/bundle")) {
          return Response.json(fake.bundle);
        }
        return pathname.endsWith("/mcp") && request.method === "POST"
          ? connectorAnswer(JSON.parse(text), connectorCalls)
          : new Response("no", { status: 404 });
      }
      const body = JSON.parse(text) as { model: string; tools?: unknown; input: Array<Record<string, unknown>>; reasoning?: { effort?: string } };
      const tools = [body.tools, ...body.input.map((item) => item.tools)].flatMap(namesIn);
      requests.push({ model: body.model, tools, input: body.input });
      efforts.push(body.reasoning?.effort);
      await Bun.sleep(fake.delayMs);
      if (fake.refuse) {
        const { body, ...init } = fake.refuse;
        return Response.json(body, init);
      }
      // Codex wants the conversation made shorter, which is no part of a turn.
      const isCompaction = body.input.at(-1)?.type === "compaction_trigger";
      const planned = isCompaction ? { type: "compaction", encrypted_content: "shorter" } : next.shift();
      const items = [typeof planned === "function" ? planned(lastOutput(body.input)) : (planned ?? said("done"))].flat();
      count += 1;
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      return new Response(
        event("response.created", { response: { id: `answer_${count}` } }) +
          items.map((item, at) => event("response.output_item.done", { output_index: at, item: { id: `item_${count}_${at}`, call_id: `call_${count}_${at}`, ...item } })).join("") +
          event("response.completed", { response: { id: `answer_${count}`, usage: fake.used } }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return Object.assign(fake, { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) });
}
