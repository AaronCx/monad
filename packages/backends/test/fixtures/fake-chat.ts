/**
 * A model server on loopback that speaks OpenAI's chat completions, as opencode's settings name one. It holds no model: each
 * request gets the next answer that the test put into `next`, and a plain "done" when there is none.
 */

/** A call of a tool. `input` as a text goes out as it is, also where it is no JSON. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown> | string;
  id?: string;
}

/** Words, or calls. Several calls in one answer are done at once. */
export type NextAnswer = string | ToolCall | ToolCall[];

export interface FakeChat {
  url: string;
  next: NextAnswer[];
  /** Every request to a model, as it came. */
  requests: Array<{ model: string; tools: string[]; effort?: string; messages: Array<Record<string, any>>; text: string }>;
  /** Every other request, as "METHOD /path". */
  others: string[];
  /** What the server counts for each request, as it says it. */
  used: Record<string, unknown>;
  /** Answers instead of the model, for a server that refuses or does not answer. */
  instead?: () => Response | undefined;
  stop(): void;
}

export const shell = (command: string, more: Record<string, unknown> = {}): ToolCall => ({ name: "shell", input: { command, ...more } });
export const tool = (name: string, input: ToolCall["input"]): ToolCall => ({ name, input });
export const patch = (...lines: string[]): ToolCall => tool("patch", { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

/** An answer that never ends, after its first word. */
export const forever = (): Response => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode(": wait\n\n")) }), { headers: { "content-type": "text/event-stream" } });

const nameOf = (each: { function?: { name: string }; custom?: { name: string } }): string => (each.function ?? each.custom)?.name ?? "";

export function startFakeChat(): FakeChat {
  let count = 0;
  const fake: Omit<FakeChat, "url" | "stop"> = { next: [], requests: [], others: [], used: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (!pathname.endsWith("/chat/completions")) {
        fake.others.push(`${request.method} ${pathname}`);
        return new Response("{}", { status: 404 });
      }
      const text = await request.text();
      const { model, tools = [], messages, reasoning_effort: effort } = JSON.parse(text);
      fake.requests.push({ model, tools: tools.map(nameOf).toSorted(), effort, messages, text });
      const instead = fake.instead?.();
      if (instead !== undefined) {
        return instead;
      }
      const answer = fake.next.shift() ?? "done";
      count += 1;
      const say = (delta: object, finish_reason: string | null = null, more: object = {}) =>
        `data: ${JSON.stringify({ id: `chat-${count}`, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }], ...more })}\n\n`;
      const usage = { usage: fake.used };
      const parts =
        typeof answer === "string"
          ? [say({ role: "assistant", content: answer }), say({}, "stop", usage)]
          : [
              ...[answer].flat().map(({ name, input, id }, index) => {
                const words = typeof input === "string" ? input : JSON.stringify(input);
                // The newest models of OpenAI's take a change as plain text, and call its tool so.
                const isPlain = tools.some((each: any) => each.type === "custom" && nameOf(each) === name);
                const call = isPlain ? { type: "custom", custom: { name, input: (input as { patchText?: string }).patchText ?? words } } : { type: "function", function: { name, arguments: words } };
                return say({ role: "assistant", tool_calls: [{ index, id: id ?? `call-${count}-${index}`, ...call }] });
              }),
              say({}, "tool_calls", usage),
            ];
      return new Response(`${parts.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return Object.assign(fake, { url: `http://127.0.0.1:${server.port}/v1`, stop: () => void server.stop(true) });
}
