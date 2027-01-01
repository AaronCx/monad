import { redactSecretsInWindow } from "@aaroncx/checks";
import { type Handover, HandoverSchema } from "@aaroncx/protocol";
import { cutShownLine, oneLine, promptAttachments, promptTexts } from "./indexer.ts";

/**
 * What the phone's list of sessions shows of each log (decision record 0014, milestone 3a): the last line,
 * how full the context is, how the newest turn ended, and which events of the kinds that are sent whole every
 * time are the newest. Kept as the log grows, in memory and in the table session_summary, so that a list of
 * hundreds of sessions reads no log. Derived like the index (decision record 0012): the log can always give it
 * back, and a row of another SUMMARY_VERSION is made again from it.
 */

/**
 * Generation of what session_summary holds. A row of another one is made again from the log. 2: a turn that
 * goes on is kept as the outcome "running", and an error counts only inside a turn.
 */
export const SUMMARY_VERSION = 2;

/** The longest last line, in characters (code points). */
export const LAST_LINE_MAX = 200;

/** How much of the newest text is kept to find its last line. */
export const LAST_LINE_WINDOW = 8 * 1024;

/**
 * How the newest turn ended: "ok" with turn_ended, "failed" with an error inside it; "running" from its prompt
 * until it ends. An error outside a turn (a failed start, a failed change of mode, a vendor that reports one
 * while idle) is no outcome of a turn.
 */
export type TurnOutcome = "ok" | "failed" | "running";

export interface LogSummary {
  /** The newest event it has taken in. */
  seq: number;
  /** One line of the newest agent text or prompt, redacted, at most LAST_LINE_MAX characters. */
  lastLine?: string;
  /** From the newest usage_update of the AI that has the session. */
  context?: { used: number; size: number };
  /** How the newest turn ended, or "running" while it goes on; undefined before the first prompt. */
  outcome?: TurnOutcome;
  /** The newest available_commands_update, or the newest change to another AI behind it: every older list is superseded. */
  commandsSeq?: number;
  /** The same of config_option_update. */
  configSeq?: number;
}

/** What these functions read of an event: its kind, which can be one of a newer monad, and its payload. */
export interface LogEntry {
  kind: string;
  payload?: unknown;
}

/** The ACP session/update kinds that carry a whole list each time, so that the newest makes the older ones moot. */
export const SUPERSEDED_UPDATE_KINDS = ["available_commands_update", "config_option_update"] as const;

/** A line says something when it has a letter or a digit: not a code fence, a rule or a bullet alone. */
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The `update` of an update event, or undefined. */
export function sessionUpdateOf(event: LogEntry): Record<string, unknown> | undefined {
  return event.kind === "update" ? asRecord(asRecord(event.payload)?.update) : undefined;
}

/** The kind of an update event (`sessionUpdate`), or undefined for any other event. */
export function updateKindOf(event: LogEntry): string | undefined {
  const kind = sessionUpdateOf(event)?.sessionUpdate;
  return typeof kind === "string" ? kind : undefined;
}

/** What an event says of another AI that has the session from there on (HandoverSchema), or undefined for any other event. */
export function handoverOf(event: LogEntry): Handover | undefined {
  const handover = event.kind === "error" ? asRecord(event.payload)?.handover : undefined;
  return handover === undefined ? undefined : HandoverSchema.safeParse(handover).data;
}

/** A streamed piece of text of the agent: its kind, its message and its text; undefined for anything else. */
export function textChunkOf(
  event: LogEntry,
): { kind: "agent_message_chunk" | "agent_thought_chunk"; messageId: string | null; text: string } | undefined {
  const update = sessionUpdateOf(event);
  const kind = update?.sessionUpdate;
  if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") {
    return undefined;
  }
  const content = asRecord(update?.content);
  if (content?.type !== "text" || typeof content.text !== "string") {
    return undefined;
  }
  const messageId = update?.messageId;
  return { kind, messageId: typeof messageId === "string" ? messageId : null, text: content.text };
}

/**
 * The last line of `text` that says something, as one line (oneLine) with secrets redacted: its first
 * LAST_LINE_MAX characters. Only the last LAST_LINE_WINDOW characters are read; `cut` says that the text was
 * cut at its start already. A line that the window cuts is left out when a whole one follows it; when none
 * does, that line is longer than the window, and its end is shown, from the first word that is whole.
 */
export function lastLineOf(text: string, cut = false): string | undefined {
  let window = text.length > LAST_LINE_WINDOW ? text.slice(-LAST_LINE_WINDOW) : text;
  let partial = false;
  if (cut || window.length < text.length) {
    const lineEnd = window.search(/[\r\n]/);
    partial = lineEnd === -1;
    window = partial ? window.replace(/^[\udc00-\udfff]/, "") : window.slice(lineEnd + 1);
  }
  // What the end of the text cuts off is redacted too: the rest of a token may still be on its way.
  const lines = redactSecretsInWindow(window, 0).text.split(/\r\n|\r|\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const shown = oneLine(lines[index] as string);
    if (!SAYS_SOMETHING.test(shown)) {
      continue;
    }
    if (!partial) {
      return cutShownLine(shown, LAST_LINE_MAX);
    }
    const end = Array.from(shown).slice(-LAST_LINE_MAX).join("");
    // From a space on, so that the line never starts with the half of a word, or of a redaction.
    const space = end.search(/\s\S/);
    return space === -1 ? undefined : end.slice(space + 1);
  }
  return undefined;
}

/** A positive or zero whole number, or undefined. */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * One session's summary, fed the session's events in order. A streamed text chunk is taken in memory only:
 * feed() says when the saved part changed, and a store writes the row then and at every event that is not
 * an update. So the row is always at an event after which no text is waiting, and feeding the events after
 * its `seq` to a tracker made from the row gives what one that saw everything has.
 */
export class SummaryTracker {
  private state: LogSummary;
  /** The text message being streamed: its message id, the last of its text, and how often that changed. */
  private message: { id: string | null; tail: string; cut: boolean; version: number } | undefined;
  /** The line of `message`, computed when asked for, for one version of its tail. */
  private line: { version: number; value: string | undefined } | undefined;

  constructor(saved: LogSummary = { seq: 0 }) {
    this.state = { ...saved };
  }

  get seq(): number {
    return this.state.seq;
  }

  /** What there is now, with the line of a message that is still being written. */
  summary(): LogSummary {
    const streaming = this.streamingLine();
    return streaming === undefined ? { ...this.state } : { ...this.state, lastLine: streaming };
  }

  /** The part a row keeps: without a message in progress, which a row never holds. */
  saved(): LogSummary {
    return { ...this.state };
  }

  /** For a write that is rolled back. */
  snapshot(): () => void {
    const [state, message, line] = [{ ...this.state }, this.message && { ...this.message }, this.line];
    return () => {
      [this.state, this.message, this.line] = [state, message, line];
    };
  }

  /** Takes one event. True when the saved part changed. */
  feed(event: LogEntry & { seq: number }): boolean {
    this.state.seq = event.seq;
    const chunk = textChunkOf(event);
    if (chunk?.kind === "agent_message_chunk") {
      if (this.message === undefined || this.message.id !== chunk.messageId) {
        this.endMessage();
        this.message = { id: chunk.messageId, tail: "", cut: false, version: 0 };
      }
      this.message.tail += chunk.text;
      this.message.version += 1;
      if (this.message.tail.length > 2 * LAST_LINE_WINDOW) {
        this.message.tail = this.message.tail.slice(-LAST_LINE_WINDOW);
        this.message.cut = true;
      }
      return false;
    }
    if (chunk !== undefined && this.message === undefined) {
      return false; // A thought while no text is waiting changes nothing that is kept.
    }
    const before = this.key();
    this.endMessage();
    switch (event.kind) {
      case "prompt": {
        // A message without words is its pictures and files.
        this.state.lastLine = lastLineOf(promptTexts(event.payload).join("\n")) ?? lastLineOf(promptAttachments(event.payload).map(({ name }) => name).join(", ")) ?? this.state.lastLine;
        this.state.outcome = "running";
        break;
      }
      case "turn_ended":
        this.state.outcome = "ok";
        break;
      case "error":
        if (handoverOf(event) !== undefined) {
          // How full the conversation is, the commands and the options were of the AI before. The lists of that one are all superseded,
          // also until this one has sent its own. And the turn goes on, if one runs.
          this.state.context = undefined;
          this.state.commandsSeq = event.seq;
          this.state.configSeq = event.seq;
          break;
        }
        // Inside a turn it is the turn's outcome until a turn_ended says otherwise; outside one it is none.
        if (this.state.outcome === "running") {
          this.state.outcome = "failed";
        }
        break;
      case "update": {
        const update = sessionUpdateOf(event);
        if (update?.sessionUpdate === "usage_update") {
          const [used, size] = [count(update.used), count(update.size)];
          if (used !== undefined && size !== undefined) {
            this.state.context = { used, size };
          }
        } else if (update?.sessionUpdate === "available_commands_update") {
          this.state.commandsSeq = event.seq;
        } else if (update?.sessionUpdate === "config_option_update") {
          this.state.configSeq = event.seq;
        }
        break;
      }
      default:
        break;
    }
    return this.key() !== before;
  }

  /** The saved part without the seq, which moves with every event and is no change by itself. */
  private key(): string {
    const { lastLine, context, outcome, commandsSeq, configSeq } = this.state;
    return JSON.stringify([lastLine, context?.used, context?.size, outcome, commandsSeq, configSeq]);
  }

  /** Ends text that waits: at an open, after which no turn goes on. True when the saved part changed. */
  settle(): boolean {
    const before = this.key();
    this.endMessage();
    return this.key() !== before;
  }

  /** A message that is not followed by more of it has ended: its line is kept. */
  private endMessage(): void {
    if (this.message !== undefined) {
      this.state.lastLine = this.streamingLine() ?? this.state.lastLine;
      this.message = undefined;
      this.line = undefined;
    }
  }

  private streamingLine(): string | undefined {
    const message = this.message;
    if (message === undefined) {
      return undefined;
    }
    if (this.line?.version !== message.version) {
      this.line = { version: message.version, value: lastLineOf(message.tail, message.cut) };
    }
    return this.line.value;
  }
}
