import { type FinishReason, jsonSchema, type LanguageModelUsage, type ModelMessage, type streamText, tool, type ToolSet } from "ai";
import { z } from "zod";
import { callsApart, requestId, UNANSWERED, wellFormed } from "./history.ts";
import { CutChatError } from "./lm-studio.ts";

/**
 * What Claude Code says to its model, and what it hears from it, in the form of Anthropic's Messages interface, for the client
 * that monad's own loop has for a local server (decision record 0025). A local server does not know all of that form: marks for a
 * cache, an effort, thinking that a company signed, tools that load later, instructions in the middle of a chat. What it has no
 * use for is left out here, and what the model has to know is said in words.
 */

/** A local model gets no picture and no document: many servers refuse the whole chat for one, and it stays in the chat for good. */
const PICTURE = "[A picture. This model cannot see pictures.]";
const DOCUMENT = "[A document. This model cannot open documents.]";
/** The first block of the instructions, for Anthropic's books. It is another one in each session, and a server keeps what it has read only up to there. */
const FOR_THE_BOOKS = "x-anthropic-billing-header:";
/** How Claude Code marks what it says itself in the place of the person. */
const REMINDER = "<system-reminder>";
/** What the pinned Claude Code asks for when it shortens a chat (test/claude-local.test.ts holds it to these words). */
const ASKS_FOR_A_SUMMARY = "Your task is to create a detailed summary of the conversation";

const type = <T extends string>(value: T) => ({ type: z.literal(value) });
/** A block as the words that the model gets. */
const Words = z.union([
  z.object({ ...type("text"), text: z.string() }).transform(({ text }) => text),
  z.object(type("image")).transform(() => PICTURE),
  z.object(type("document")).transform(() => DOCUMENT),
  z.object({ type: z.string() }).transform((block) => `[${block.type} omitted]`),
]);
/** What the model thought is not sent back, as with monad's own loop: no local server signs it. */
const Thought = z.union([z.object(type("thinking")), z.object(type("redacted_thinking"))]).transform(() => []);
const Call = z.object({ ...type("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) });
const Result = z.object({
  ...type("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(Words).transform((words) => words.join("\n"))]).default(""),
  is_error: z.boolean().default(false),
});
const Asked = z.object({
  /** The whole answer in one piece would come without a sign of life before it. */
  stream: z.literal(true),
  max_tokens: z.int().positive(),
  system: z.union([z.string().transform((text) => [text]), z.array(Words)]).default([]),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant", "system"]),
        content: z.union([z.string().transform((text) => [text]), z.array(z.union([Call, Result, Thought, Words]))]),
      }),
    )
    .min(1),
  tools: z.array(z.object({ name: z.string(), description: z.string().optional(), input_schema: z.record(z.string(), z.unknown()) })).default([]),
});

/** One request of Claude Code's, as the client of a local server takes it. */
export interface AskedByClaude {
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet;
  maxOutputTokens: number;
  /** It is to shorten the chat: the answer is a summary of all of it. */
  isSummary: boolean;
  /** Characters of all that the model reads. */
  chars: number;
}

/** Throws where it is no request that monad knows. */
export function askedByClaude(body: unknown, oneCallEach: boolean): AskedByClaude {
  const { system, messages: said, tools, max_tokens } = Asked.parse(body);
  const messages: ModelMessage[] = [];
  /** The place of each call's result, which stands behind the call from the beginning: a server refuses one without. */
  const results = new Map<string, { type: "text" | "error-text"; value: string }>();
  /** Two messages of the person never stand together, and none right behind a result: some chat templates refuse both. */
  const say = (text: string) => {
    const last = messages.at(-1);
    if (last?.role === "user") {
      last.content = `${last.content}\n\n${text}`;
      return;
    }
    const result = last?.role === "tool" ? last.content.at(-1) : undefined;
    if (result?.type === "tool-result" && text.startsWith(REMINDER)) {
      const output = result.output as { value: string };
      output.value = `${output.value}\n\n${text}`;
      return;
    }
    if (result) {
      messages.push({ role: "assistant", content: [{ type: "text", text: UNANSWERED }] });
    }
    messages.push({ role: "user", content: text });
  };
  for (const { role, content } of said) {
    if (role !== "assistant") {
      const words: string[] = [];
      for (const block of content.flat()) {
        if (typeof block === "string") {
          words.push(role === "system" ? `${REMINDER}\n${block}\n</system-reminder>` : block);
        } else if (block.type === "tool_result") {
          const output = results.get(block.tool_use_id);
          if (output) {
            Object.assign(output, { type: block.is_error ? "error-text" : "text", value: block.content });
          }
        }
      }
      words.filter((text) => text.trim() !== "").forEach(say);
      continue;
    }
    const blocks = content.flat();
    const calls = blocks.flatMap((block) => (typeof block !== "string" && block.type === "tool_use" ? [block] : []));
    const text = blocks.filter((block) => typeof block === "string").join("\n");
    const asked = calls.map(({ id, name, input }) => ({ type: "tool-call" as const, toolCallId: requestId(id), toolName: name, input }));
    const parts = [...(text.trim() === "" ? [] : [{ type: "text" as const, text }]), ...asked];
    if (parts.length > 0) {
      messages.push({ role: "assistant", content: parts });
    }
    if (calls.length > 0) {
      const content = calls.map(({ id, name }) => {
        const output = { type: "error-text" as const, value: "The call did not complete." };
        results.set(id, output);
        return { type: "tool-result" as const, toolCallId: requestId(id), toolName: name, output };
      });
      messages.push({ role: "tool", content });
    }
  }
  const last = said.at(-1)?.content.flat() ?? [];
  const instructions = wellFormed(system.filter((text) => !text.startsWith(FOR_THE_BOOKS)).join("\n\n"));
  return {
    instructions,
    messages: wellFormed(oneCallEach ? callsApart(messages) : messages),
    tools: Object.fromEntries(tools.map(({ name, description, input_schema }) => [name, tool({ description, inputSchema: jsonSchema(input_schema) })])),
    maxOutputTokens: max_tokens,
    isSummary: last.some((block) => typeof block === "string" && block.includes(ASKS_FOR_A_SUMMARY)),
    chars: JSON.stringify([instructions, messages, tools]).length,
  };
}

/** One event of an answer, as Claude Code reads it. */
export type AnswerEvent = { type: string; [field: string]: unknown };

type Part = ReturnType<typeof streamText>["stream"] extends AsyncIterable<infer P> ? P : never;

const STOPS: Partial<Record<FinishReason, string>> = { length: "max_tokens", "content-filter": "refusal" };

/**
 * An answer of the model as events. `tokens` is what the request has by monad's estimate: Claude Code counts by it until the server has
 * said its own number, which comes last. Throws what the server failed with, unless a whole call came before that: then there is
 * something to go on with, as in monad's own loop.
 */
export async function* answerToClaude(parts: AsyncIterable<Part>, { model, tokens }: { model: string; tokens: number }): AsyncGenerator<AnswerEvent> {
  const id = () => crypto.randomUUID().replaceAll("-", "");
  const message = { id: `msg_${id()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: tokens, output_tokens: 0 } };
  let index = -1;
  let open: "text" | "thinking" | undefined;
  /** They go out when the answer is whole: by then it is known whether it is one to this chat. */
  const made: { id: string; name: string; input: string }[] = [];
  let usage: LanguageModelUsage | undefined;
  let finish: FinishReason | undefined;
  let failure: unknown;
  const begin = (content_block: object): AnswerEvent => {
    index += 1;
    return { type: "content_block_start", index, content_block };
  };
  const go = (delta: object): AnswerEvent => ({ type: "content_block_delta", index, delta });
  const close = (): AnswerEvent[] => {
    const was = open;
    open = undefined;
    return was ? [{ type: "content_block_stop", index }] : [];
  };
  yield { type: "message_start", message };
  for await (const part of parts) {
    if (part.type === "text-delta" || part.type === "reasoning-delta") {
      const kind = part.type === "text-delta" ? "text" : "thinking";
      if (part.text === "") {
        continue;
      }
      if (open !== kind) {
        yield* close();
        yield begin(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "", signature: "" });
        open = kind;
      }
      yield go(kind === "text" ? { type: "text_delta", text: part.text } : { type: "thinking_delta", thinking: part.text });
    } else if (part.type === "tool-call") {
      // Servers repeat their own ids, and by this one Claude Code, monad and the phone know the call.
      made.push({ id: `toolu_${id()}`, name: part.toolName, input: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}) });
    } else if (part.type === "finish-step") {
      ({ usage, finishReason: finish } = part);
    } else if (part.type === "error") {
      failure ??= part.error;
    }
  }
  yield* close();
  if (failure instanceof CutChatError || (made.length === 0 && (failure !== undefined || finish === "interrupted"))) {
    throw failure ?? new Error("the model's answer was cut off before it was complete");
  }
  for (const { id, name, input } of made) {
    yield begin({ type: "tool_use", id, name, input: {} });
    yield go({ type: "input_json_delta", partial_json: input });
    yield { type: "content_block_stop", index };
  }
  const { inputTokens = tokens, outputTokens = 0, inputTokenDetails: { cacheReadTokens = 0 } = {} } = usage ?? {};
  yield {
    type: "message_delta",
    delta: { stop_reason: made.length > 0 ? "tool_use" : (STOPS[finish ?? "stop"] ?? "end_turn"), stop_sequence: null },
    usage: { input_tokens: inputTokens - cacheReadTokens, cache_read_input_tokens: cacheReadTokens, output_tokens: outputTokens },
  };
  yield { type: "message_stop" };
}
