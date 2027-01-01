import type { ErrorPayload, Handover, HandoverAi } from "@aaroncx/protocol";

/**
 * Payloads of a session's log as monadd stores them (packages/protocol/src/events.ts), for tests of what is
 * read from a log: the phone's list, pages and streams.
 */

/** What an `error` event tells a person, and before it whether it says of itself that nothing failed. */
export const toldBy = (payload: unknown): string => {
  const { message, notice } = payload as ErrorPayload;
  return notice ? `notice: ${message}` : message;
};

export const prompt = (sessionId: string, text: string) => ({
  sessionId,
  prompt: [{ type: "text", text }],
});

export const chunk = (sessionId: string, text: string, messageId?: string) => ({
  sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) },
});

export const thought = (sessionId: string, text: string) => ({
  sessionId,
  update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
});

export const toolCall = (sessionId: string, toolCallId: string, title = "Read README.md") => ({
  sessionId,
  update: { sessionUpdate: "tool_call", toolCallId, title, kind: "read", status: "pending" },
});

export const toolUpdate = (sessionId: string, toolCallId: string, output = "done") => ({
  sessionId,
  update: {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: output } }],
  },
});

export const usage = (sessionId: string, used: number, size: number) => ({
  sessionId,
  update: { sessionUpdate: "usage_update", used, size },
});

/** About as large as the 23 KB Claude sends each time. */
export const commands = (sessionId: string, marker: string) => ({
  sessionId,
  update: {
    sessionUpdate: "available_commands_update",
    availableCommands: Array.from({ length: 40 }, (_, index) => ({ name: `${marker}-${index}`, description: "x".repeat(400) })),
  },
});

export const config = (sessionId: string, model: string) => ({
  sessionId,
  update: {
    sessionUpdate: "config_option_update",
    configOptions: [{ id: "model", name: "Model", type: "select", currentValue: model, options: [] }],
  },
});

/** That another AI has the session from there on, as the chat says it. */
export const handover = (why: Handover["why"], from: HandoverAi, to: HandoverAi, more: Partial<Handover> = {}) => ({
  message: `${to.name} goes on here.`,
  notice: true,
  handover: { why, from, to, ...more },
});

export const permissionRequested = (sessionId: string, toolCallId: string) => ({
  sessionId,
  toolCall: { toolCallId, title: "Run tests", kind: "execute" },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
});

export const permissionResolved = (toolCallId: string) => ({
  outcome: { outcome: "selected", optionId: "allow" },
  by: "human",
  optionId: "allow",
  toolCallId,
});
