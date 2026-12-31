/** A request as Claude Code 2.1.355 sends it, short, and its answer read as Claude Code reads one (decision record 0025). */
type Json = Record<string, any>;

const BASH = { name: "Bash", description: "Runs a command.", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
const READ = { name: "Read", description: "Reads a file.", input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { file_path: { type: "string" } } }, eager_input_streaming: true };

/** `messages` can be the words of the person alone. */
export function claudeRequest(messages: string | Json[], more: Json = {}): Json {
  return {
    model: "claude-sonnet-5-6",
    max_tokens: 10_000,
    stream: true,
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355.433; cc_entrypoint=sdk-ts;" },
      { type: "text", text: "You are a Claude agent.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Be brief." },
    ],
    messages: typeof messages === "string" ? [{ role: "user", content: [{ type: "text", text: messages, cache_control: { type: "ephemeral" } }] }] : messages,
    tools: [BASH, READ],
    metadata: { user_id: '{"device_id":"made-up"}' },
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    ...more,
  };
}

/** The events of an answer, in their order, without the signs of life. */
export async function eventsOf(response: Response): Promise<Json[]> {
  const text = await response.text();
  return text.split("\n\n").flatMap((each) => {
    const data = each.split("\n").find((line) => line.startsWith("data: "));
    const event = data && (JSON.parse(data.slice(6)) as Json);
    return !event || event.type === "ping" ? [] : [event];
  });
}

/** What an answer comes to: its blocks as they stand at its end, why it ends, what it used, and what went wrong. */
export function wholeOf(events: Json[]): { blocks: Json[]; stop?: string; usage?: Json; error?: string } {
  const blocks: Json[] = [];
  for (const { type, index, content_block, delta } of events) {
    if (type === "content_block_start") {
      blocks[index] = { ...content_block, ...(content_block.type === "tool_use" ? { input: "" } : {}) };
    } else if (type === "content_block_delta") {
      const block = blocks[index] as Json;
      block.text += delta.text ?? "";
      block.thinking += delta.thinking ?? "";
      block.input += delta.partial_json ?? "";
    }
  }
  const last = events.find(({ type }) => type === "message_delta");
  return {
    blocks: blocks.map(({ type, text, thinking, name, input }) => (type === "tool_use" ? { name, input: JSON.parse(input) } : type === "text" ? { text } : { thinking })),
    ...(last ? { stop: last.delta.stop_reason, usage: last.usage } : {}),
    ...(events.at(-1)?.type === "error" ? { error: events.at(-1)?.error.message } : {}),
  };
}
