import type { SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk";
import { sessionUpdateOf } from "./summary.ts";

/**
 * What a command prints while it runs (decision record 0020). It is in the log in pieces, each an update of the command's call that
 * says nothing else, in the form that Codex's adapter has for it. The update that ends the command has beside it what the pieces do
 * not have, so the log says nothing twice. Whoever reads that update from the store or hears of it gets all of it as its content,
 * where every client looks, also one that does not know of the pieces.
 */

/** _meta key of an update in the log: PrintedEnd where the command ends, and `"note"` for a piece that the command did not print. */
export const PRINTED_META_KEY = "monad.sh/printed";
/** _meta key of a piece: `{ data, terminal_id }`, as the adapter names it. */
export const PIECE_KEY = "terminal_output_delta";

export interface PrintedEnd {
  /** How many pieces of the command are in the log. */
  pieces: number;
  /** What it printed before the first of them. */
  before?: string;
  /** What it printed after the last. */
  after?: string;
}

export function printedPiece(sessionId: string, toolCallId: string, data: string, isNote = false): SessionNotification {
  const _meta = { [PIECE_KEY]: { data, terminal_id: toolCallId }, ...(isNote ? { [PRINTED_META_KEY]: "note" } : {}) };
  return { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, _meta } };
}

type Logged = { kind: string; payload?: unknown };

function metaOf(event: Logged): Record<string, unknown> | undefined {
  const update = event.kind === "update" ? sessionUpdateOf(event) : undefined;
  return update?.sessionUpdate === "tool_call_update" ? ((update._meta ?? undefined) as Record<string, unknown> | undefined) : undefined;
}

/** The text of a piece, or undefined for any other event. A client that shows the end of a command and nothing before it leaves pieces out. */
export function pieceOf(event: Logged): string | undefined {
  const { data } = (metaOf(event)?.[PIECE_KEY] ?? {}) as { data?: unknown };
  return typeof data === "string" && sessionUpdateOf(event)?.status === undefined ? data : undefined;
}

/**
 * Whether an event says only that a call still runs, which is no activity of its session: a piece, or how long the call has run, which
 * Claude Code's adapter says every 30 seconds.
 */
export function stillRuns(event: Logged): boolean {
  const { claudeCode } = (metaOf(event) ?? {}) as { claudeCode?: { toolResponse?: { elapsedTimeSeconds?: unknown } | null } | null };
  return pieceOf(event) !== undefined || (typeof claudeCode?.toolResponse?.elapsedTimeSeconds === "number" && sessionUpdateOf(event)?.status === undefined);
}

const isText = (value: unknown): boolean => value === undefined || typeof value === "string";

/** An event as it is to be read: `pieces` gives the last ones of a command, oldest first. */
export function withPrinted<E extends Logged>(event: E, pieces: (toolCallId: string, count: number) => string[]): E {
  const end = metaOf(event)?.[PRINTED_META_KEY] as PrintedEnd | null | undefined;
  if (!Number.isSafeInteger(end?.pieces) || (end?.pieces as number) < 1 || !isText(end?.before) || !isText(end?.after)) {
    return event;
  }
  const { pieces: count, before = "", after = "" } = end as PrintedEnd;
  const payload = event.payload as SessionNotification & { update: { toolCallId: string; content?: ToolCallContent[] | null } };
  const { [PRINTED_META_KEY]: _, ..._meta } = payload.update._meta as Record<string, unknown>;
  const text = before + pieces(payload.update.toolCallId, count).join("") + after;
  const content = [...(payload.update.content ?? []), { type: "content", content: { type: "text", text } }];
  return { ...event, payload: { ...payload, update: { ...payload.update, content, _meta } } };
}
