import { createHash } from "node:crypto";
import { attachmentOf } from "@aaroncx/engine";
import type { EventRecord } from "@aaroncx/protocol";
import type { AssistantModelMessage, ModelMessage, ToolModelMessage } from "ai";
import { z } from "zod";
import { Secrets } from "./output.ts";
import { NATIVE_TOOLS_BY_ACP_NAME, type ToolResult } from "./tools/index.ts";

export interface HistoryCall {
  /** monad's toolCallId; a provider never gets its own back. */
  id: string;
  name: string;
  input: unknown;
  result?: ToolResult;
}

/**
 * The id a call has in the messages: nine letters and digits, made from monad's own. The chat template of Mistral's
 * models refuses any other, no provider refuses these, and a call has the same one again after a restart.
 */
export const requestId = (id: string): string =>
  BigInt(`0x${createHash("sha256").update(id).digest("hex")}`).toString(36).slice(-9);

/**
 * The name a call has in the messages, from the one it was logged under. One that is not in the tool table
 * is replaced, because providers refuse a history with a malformed name and the log would replay it into
 * every later request. The call's error text still has it.
 */
export function historyName(acpName: string): string {
  return NATIVE_TOOLS_BY_ACP_NAME.get(acpName)?.modelName ?? NO_TOOL;
}
const NO_TOOL = "unknown_tool";

/**
 * The most of one step's text, and of each argument of its calls, that a request holds. A model that ran away
 * would fill every later one with it. The loop goes lower when a conversation does not fit.
 */
export const SAID_LIMIT = 64_000;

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

/**
 * The same with a replacement character for every half of a surrogate pair, in names too. A model or a phone that cuts
 * an emoji in two leaves one, JSON writes it as an escape, and strict servers refuse the whole request for it.
 */
const wellFormed = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value).replace(/\\(?:ud[89a-f]..|.)/g, (code) => (code.length > 2 ? "\\ufffd" : code)));

/** One model step as messages. The loop and the rebuild both use this, so the two cannot differ. */
export function stepMessages(text: string, calls: HistoryCall[], limit: number): ModelMessage[] {
  const asked = calls.map(({ id, name, input }) => {
    const isObject = typeof input === "object" && input !== null && !Array.isArray(input);
    return { type: "tool-call", toolCallId: requestId(id), toolName: name, input: isObject ? input : {} };
  });
  const results = calls.map(({ id, name, result }) => {
    const { ok, text: value } = result ?? { ok: false, text: "The call did not complete." };
    const output = { type: ok ? "text" : "error-text", value };
    return { type: "tool-result", toolCallId: requestId(id), toolName: name, output };
  });
  // Anthropic refuses a text block of whitespace only, which models like to send before a call.
  const said = text.trim() === "" ? [] : [{ type: "text", text }];
  const messages = [{ role: "assistant", content: [...said, ...asked] }, { role: "tool", content: results }];
  const filled = messages.filter(({ content }) => content.length > 0) as ModelMessage[];
  return wellFormed(filled).map((message) => cutSaid(message, limit));
}

/**
 * The same conversation with every call in a message of its own and its result right behind it, for a server whose chat
 * template takes no two calls at once, as those of Llama 3 do.
 */
export function callsApart(messages: ModelMessage[]): ModelMessage[] {
  const apart: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "tool" || message.content.length === 1) {
      apart.push(message);
      continue;
    }
    const asked = (apart.pop() as AssistantModelMessage).content as Exclude<AssistantModelMessage["content"], string>;
    const words = asked.length - message.content.length;
    message.content.forEach((result, at) => {
      const call: AssistantModelMessage = { role: "assistant", content: asked.slice(at === 0 ? 0 : words + at, words + at + 1) };
      apart.push(call, { role: "tool", content: [result] } satisfies ToolModelMessage);
    });
  }
  return apart;
}

/** What a command's result ends with once it ran, however it ended (tools/shell.ts). */
const RAN = /\n?\[(?:exit code \d+|killed by \w+|.*; the process group was killed)\]$/;

/**
 * The same conversation for a model without tools: what was said, and under each answer one line with the tools that were
 * used for it. Nothing of what they read or wrote is there. A call that was refused, or did nothing, used none.
 */
export function wordsAlone(messages: ModelMessage[]): ModelMessage[] {
  const words: ModelMessage[] = [];
  let said: string[] = [];
  let used = new Set<string>();
  const answered = () => {
    if (used.size > 0) {
      said.push(`[Tools used for this answer: ${[...used].join(", ")}]`);
    }
    if (said.length > 0) {
      words.push({ role: "assistant", content: [{ type: "text", text: said.join("\n\n") }] });
    }
    [said, used] = [[], new Set()];
  };
  for (const message of messages) {
    if (message.role === "user") {
      answered();
      words.push(message);
    } else if (message.role === "assistant" && typeof message.content !== "string") {
      for (const part of message.content) {
        if (part.type === "text") {
          said.push(part.text);
        }
      }
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result" || part.toolName === NO_TOOL) {
          continue;
        }
        const { type, value } = part.output as { type: string; value: unknown };
        if (type === "text" || (part.toolName === "shell" && RAN.test(String(value)))) {
          used.add(part.toolName);
        }
      }
    }
  }
  answered();
  return words;
}

/** What stands for a picture from a phone (decision record 0024). */
const UNSEEN_PICTURE = "[A picture was here. This model cannot see pictures.]";

const type = <T extends string>(value: T) => ({ type: z.literal(value) });
const Text = z.object({ ...type("text"), text: z.string() });
const Resource = z.object({ ...type("resource"), resource: z.object({ uri: z.string(), text: z.string() }) });
/** A prompt block as the text a model gets; v0 sends nothing else. */
const Block = z.union([
  Text.transform(({ text }) => text),
  Resource.transform(({ resource }) => `${resource.uri}\n${resource.text}`),
  z.object({ ...type("resource_link"), uri: z.string() }).transform((link) => (attachmentOf(link) ? UNSEEN_PICTURE : `[resource link: ${link.uri}]`)),
  z.object({ type: z.string() }).transform((block) => `[${block.type} omitted]`),
]);
const Prompt = z.object({ prompt: z.array(Block) });

const update = <T extends string>(value: T) => ({ sessionUpdate: z.literal(value) });
/** Every update AcpOutlet sends. Thoughts are read and dropped: no provider gets them back from the log (thinking.ts). */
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

/** What stands for the answer that a turn did not come to. Mistral's template wants one between a result and a message. */
const UNANSWERED = "(The turn ended here.)";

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
 * told so. `limit` is for what the model wrote, as in SAID_LIMIT. `keys` are those known now: one that somebody said
 * before monad had it is still in the log. They are taken out before anything is cut here. Where a tool's output was cut
 * before it was logged, a part of such a key can be left.
 */
export function messagesFromLog(
  events: EventRecord[],
  ownCalls: ReadonlySet<string>,
  limit = SAID_LIMIT,
  keys = new Secrets(),
): History {
  const messages: ModelMessage[] = [];
  const history: History = { messages, unreadable: 0 };
  type Step = { text: string; calls: Map<string, HistoryCall>; messageId?: string; tokens?: number };
  let step: Step = { text: "", calls: new Map() };
  const flush = () => {
    if (step.tokens !== undefined) {
      history.measured = { tokens: step.tokens, messages: messages.length + 1 };
    }
    const calls = keys.scrubDeep([...step.calls.values()]) as HistoryCall[];
    messages.push(...stepMessages(keys.scrub(step.text), calls, limit));
    step = { text: "", calls: new Map() };
  };

  for (const { kind, payload } of events) {
    if (kind === "prompt") {
      flush();
      const text = Prompt.safeParse(payload).data?.prompt.join("\n");
      history.unreadable += text === undefined ? 1 : 0;
      const said = text?.trim() ? wellFormed(keys.scrub(text)) : "(empty message)";
      const last = messages.at(-1);
      if (last?.role === "user") {
        last.content = `${last.content}\n\n${said}`; // The turn between them failed. Mistral's template refuses two.
        continue;
      }
      if (last?.role === "tool") {
        messages.push({ role: "assistant", content: [{ type: "text", text: UNANSWERED }] });
      }
      messages.push({ role: "user", content: said });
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
