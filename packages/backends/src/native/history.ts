import type { EventRecord } from "@aaroncx/protocol";
import type { ModelMessage } from "ai";
import { z } from "zod";
import { NATIVE_TOOLS_BY_ACP_NAME, type ToolResult } from "./tools/index.ts";

export interface HistoryCall {
  /** monad's toolCallId; a provider never gets its own back. */
  id: string;
  name: string;
  input: unknown;
  result?: ToolResult;
}

/**
 * The name a call has in the messages, from the one it was logged under. One that is not in the tool table
 * is replaced, because providers refuse a history with a malformed name and the log would replay it into
 * every later request. The call's error text still has it.
 */
export function historyName(acpName: string): string {
  return NATIVE_TOOLS_BY_ACP_NAME.get(acpName)?.modelName ?? "unknown_tool";
}

/**
 * The most of one step's text, and of each argument of its calls, that a request holds. A model that ran away
 * would fill every later one with it. The loop goes lower when a conversation does not fit.
 */
export const SAID_LIMIT = 64_000;

/**
 * Stands after the text of every prompt in the messages. The log, and so every client, has the person's words
 * alone; the messages are always built from the log, so a restart sends the same as before. The last sentence
 * lets a turn end: a question may need no call at all.
 */
export const STEP_RULE =
  "[Automatic note on how to work: begin by looking at the files and the environment, then go on in small steps. Until the task is done, every reply has a sentence or two on what you found and what comes next, and at least one tool call. When nothing is left for the tools to do, as with a question you can already answer, or when a refused call or a decision that only the person can take stops you, end with your answer and no tool call.]";

/** A text's first `limit` characters and how many more it had, also if it was cut before. */
function cut(text: string, limit: number): string {
  const before = /\n\[\.\.\. (\d+) characters cut\]$/.exec(text);
  const kept = text.slice(0, before?.index);
  const rest = kept.length - limit + Number(before?.[1] ?? 0);
  return kept.length > limit ? `${Buffer.from(kept.slice(0, limit))}\n[... ${rest} characters cut]` : text;
}

/** The message with what the model wrote in it cut to `limit`. To cut it twice is to cut it to the lower one. */
export function cutSaid(message: ModelMessage, limit: number): ModelMessage {
  if (message.role !== "assistant" || typeof message.content === "string") {
    return message;
  }
  const argument = ([name, value]: [string, unknown]) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return [name, text.length > limit ? cut(text, limit) : value];
  };
  const content = message.content.map((part) => {
    if (part.type === "tool-call") {
      return { ...part, input: Object.fromEntries(Object.entries(part.input as object).map(argument)) };
    }
    return part.type === "text" ? { ...part, text: cut(part.text, limit) } : part;
  });
  return { ...message, content };
}

/** One model step as messages. The loop and the rebuild both use this, so the two cannot differ. */
export function stepMessages(text: string, calls: HistoryCall[], limit: number): ModelMessage[] {
  const asked = calls.map(({ id, name, input }) => {
    const isObject = typeof input === "object" && input !== null && !Array.isArray(input);
    return { type: "tool-call", toolCallId: id, toolName: name, input: isObject ? input : {} };
  });
  const results = calls.map(({ id, name, result }) => {
    const { ok, text: value } = result ?? { ok: false, text: "The call did not complete." };
    const output = { type: ok ? "text" : "error-text", value };
    return { type: "tool-result", toolCallId: id, toolName: name, output };
  });
  // Anthropic refuses a text block of whitespace only, which models like to send before a call.
  const said = text.trim() === "" ? [] : [{ type: "text", text }];
  const messages = [{ role: "assistant", content: [...said, ...asked] }, { role: "tool", content: results }];
  const filled = messages.filter(({ content }) => content.length > 0) as ModelMessage[];
  return filled.map((message) => cutSaid(message, limit));
}

const type = <T extends string>(value: T) => ({ type: z.literal(value) });
const Text = z.object({ ...type("text"), text: z.string() });
const Resource = z.object({ ...type("resource"), resource: z.object({ uri: z.string(), text: z.string() }) });
/** A prompt block as the text a model gets; v0 sends nothing else. */
const Block = z.union([
  Text.transform(({ text }) => text),
  Resource.transform(({ resource }) => `${resource.uri}\n${resource.text}`),
  z.object({ ...type("resource_link"), uri: z.string() }).transform(({ uri }) => `[resource link: ${uri}]`),
  z.object({ type: z.string() }).transform((block) => `[${block.type} omitted]`),
]);
const Prompt = z.object({ prompt: z.array(Block) });

const update = <T extends string>(value: T) => ({ sessionUpdate: z.literal(value) });
/** Every update AcpOutlet sends. Thoughts are read and dropped: no provider gets them back. */
const Update = z.discriminatedUnion("sessionUpdate", [
  z.object({ ...update("agent_message_chunk"), messageId: z.string(), content: Text }),
  z.object(update("agent_thought_chunk")),
  z.object({ ...update("tool_call"), toolCallId: z.string(), name: z.string(), rawInput: z.unknown().optional() }),
  z.object({
    ...update("tool_call_update"),
    toolCallId: z.string(),
    rawInput: z.unknown().optional(),
    status: z.string().optional(),
    content: z.tuple([z.object({ content: Text })]).optional(),
  }),
  z.object({ ...update("usage_update"), used: z.number() }),
]);

const RESTARTED =
  "\n[the session's backend restarted after this call: this process was stopped, and its pid may now belong to another process]";

export interface History {
  messages: ModelMessage[];
  /** The last token count a provider reported, and how many of the messages it covers. */
  measured?: { tokens: number; messages: number };
  /** Events that should be part of this and could not be read. */
  unreadable: number;
}

/**
 * The conversation, rebuilt from a session's prompt and update events, which are its only store. `ownCalls`
 * are the calls the running backend made: what any other left in the background is gone, and the model is
 * told so. `limit` is for what the model wrote, as in SAID_LIMIT.
 */
export function messagesFromLog(events: EventRecord[], ownCalls: ReadonlySet<string>, limit = SAID_LIMIT): History {
  const messages: ModelMessage[] = [];
  const history: History = { messages, unreadable: 0 };
  type Step = { text: string; calls: Map<string, HistoryCall>; messageId?: string; tokens?: number };
  let step: Step = { text: "", calls: new Map() };
  const flush = () => {
    if (step.tokens !== undefined) {
      history.measured = { tokens: step.tokens, messages: messages.length + 1 };
    }
    messages.push(...stepMessages(step.text, [...step.calls.values()], limit));
    step = { text: "", calls: new Map() };
  };

  for (const { kind, payload } of events) {
    if (kind === "prompt") {
      flush();
      const text = Prompt.safeParse(payload).data?.prompt.join("\n");
      history.unreadable += text === undefined ? 1 : 0;
      messages.push({ role: "user", content: `${text?.trim() ? text : "(empty message)"}\n\n${STEP_RULE}` });
      continue;
    }
    const event = Update.safeParse((payload as { update?: unknown } | null)?.update).data;
    const starts = event?.sessionUpdate === "agent_message_chunk" || event?.sessionUpdate === "tool_call";
    // Calls run after their step's stream, so output that follows a finished call is the next step's.
    if (starts && [...step.calls.values()].some(({ result }) => result !== undefined)) {
      flush();
    }
    if (event?.sessionUpdate === "agent_message_chunk") {
      if (step.messageId !== undefined && step.messageId !== event.messageId) {
        flush();
      }
      step.messageId = event.messageId;
      step.text += event.content.text;
    } else if (event?.sessionUpdate === "tool_call") {
      const { toolCallId: id, name, rawInput: input } = event;
      step.calls.set(id, { id, name: historyName(name), input });
    } else if (event?.sessionUpdate === "tool_call_update" && step.calls.has(event.toolCallId)) {
      const call = step.calls.get(event.toolCallId) as HistoryCall;
      call.input = event.rawInput ?? call.input;
      if (event.content !== undefined && event.status !== undefined) {
        const ok = event.status === "completed";
        const background = (call.input as { background?: unknown } | undefined)?.background === true;
        const gone = ok && call.name === "shell" && background && !ownCalls.has(call.id);
        call.result = { ok, text: `${event.content[0].content.text}${gone ? RESTARTED : ""}` };
      }
    } else if (event?.sessionUpdate === "usage_update") {
      step.tokens = event.used;
    } else if (event?.sessionUpdate !== "agent_thought_chunk") {
      history.unreadable += 1;
    }
  }
  flush();
  return history;
}
