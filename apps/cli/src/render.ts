import type { ContentBlock, SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk";
import { type MonadErrorNotification, parseBackendId } from "@aaroncx/protocol";
import { allowsColor } from "./terminal.ts";

/**
 * Plain stdout rendering for run and attach. No TUI framework in M1.
 *
 * Replay handling follows decision record 0004: the transport gives no
 * ordering between the session/load response and the replayed
 * session/update notifications, so updates buffer until the caller learns
 * the replay count from the load response _meta. The first N update
 * notifications render with a dim [replay] prefix, then exactly one
 * "--- live ---" divider prints, and everything after streams live.
 */

export interface RendererOptions {
  /** Show agent_thought_chunk updates (hidden by default). */
  thoughts?: boolean;
  /** Print the "--- live ---" divider when replay completes (attach). */
  divider?: boolean;
  /** The session's backend id, which decides what a replay calls the agent. */
  backend?: string;
}

type BufferedItem =
  | { type: "update"; params: SessionNotification }
  | { type: "error"; params: MonadErrorNotification };

/**
 * Text monad did not write itself, safe to print: control characters (all but line ends and tab) and the
 * characters that reverse text come out as \u{..}. Otherwise a command or a path could redraw the very
 * question a human is answering about it.
 */
export function displayText(text: string): string {
  return text.replace(
    /(?![\n\t]|\r\n)[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u{${char.charCodeAt(0).toString(16)}}`,
  );
}

/** displayText for what is one item on the screen: its further lines are indented, so none passes for its own. */
export function displayLine(text: string): string {
  return displayText(text).replaceAll("\n", "\n    ");
}

function contentText(block: ContentBlock): string {
  if (block.type === "text") {
    return displayText(block.text);
  }
  return `[${block.type}]`;
}

/**
 * A replay without its next update for this long has lost one, and what is there is all of it: the ACP SDK
 * drops an update of a kind it does not know, as a newer monadd can send.
 */
const REPLAY_SILENCE_MS = 2000;

export class Renderer {
  /** Settles once the replay is on the screen, or at beginLive without one. */
  readonly live: Promise<void>;
  private wentLive: () => void = () => {};
  private readonly thoughts: boolean;
  private readonly divider: boolean;
  private readonly agentLabel: string;
  private readonly useColor: boolean;
  private buffer: BufferedItem[] | undefined = [];
  private expectedReplay = 0;
  private replayed = 0;
  private dividerPrinted = false;
  private replaySilence?: ReturnType<typeof setTimeout>;
  /** Which chunk stream currently has an unterminated stdout line. */
  private openStream: "agent" | "thought" | null = null;

  constructor(options: RendererOptions = {}) {
    this.thoughts = options.thoughts ?? false;
    this.divider = options.divider ?? false;
    this.agentLabel = parseBackendId(options.backend ?? "")?.kind === "native" ? "agent" : "claude";
    this.useColor = Boolean(process.stdout.isTTY) && allowsColor(process.env);
    this.live = new Promise((resolve) => {
      this.wentLive = resolve;
    });
  }

  /** Handles one incoming session/update notification. */
  onUpdate(params: SessionNotification): void {
    if (this.buffer) {
      this.buffer.push({ type: "update", params });
      return;
    }
    this.renderUpdate(params);
  }

  /** Handles one incoming _monad.sh/error extension notification. */
  onError(params: MonadErrorNotification): void {
    if (this.buffer) {
      this.buffer.push({ type: "error", params });
      return;
    }
    this.renderError(params);
  }

  /**
   * Called once the replay count is known (0 for run). Flushes the buffer;
   * anything beyond the count is live.
   */
  beginLive(expectedReplay: number): void {
    this.expectedReplay = expectedReplay;
    this.maybePrintDivider();
    this.flush();
    this.watchReplay();
  }

  /**
   * While a question is on the screen, updates wait: another agent of the
   * session can go on, and below the real choices its text could show others.
   */
  hold(): void {
    this.buffer ??= [];
  }

  /** Prints what waited, and from now on whatever comes. */
  flush(): void {
    const buffered = this.buffer ?? [];
    this.buffer = undefined;
    for (const item of buffered) {
      if (item.type === "update") {
        this.renderUpdate(item.params);
      } else {
        this.renderError(item.params);
      }
    }
  }

  /** A permission question waits for the end of the replay, so a replay that stays short has to end too. */
  private watchReplay(): void {
    clearTimeout(this.replaySilence);
    if (this.inReplay()) {
      this.replaySilence = setTimeout(() => {
        this.expectedReplay = this.replayed;
        this.maybePrintDivider();
      }, REPLAY_SILENCE_MS);
    }
  }

  /** Terminates any open streamed line so the next write starts clean. */
  ensureLine(): void {
    if (this.openStream !== null) {
      process.stdout.write("\n");
      this.openStream = null;
    }
  }

  turnEnded(stopReason: string): void {
    this.ensureLine();
    if (stopReason !== "end_turn") {
      this.line(this.dim(`(${stopReason})`));
    }
  }

  line(text: string): void {
    this.ensureLine();
    process.stdout.write(`${text}\n`);
  }

  dim(text: string): string {
    return this.useColor ? `\x1b[2m${text}\x1b[22m` : text;
  }

  private inReplay(): boolean {
    return this.replayed < this.expectedReplay;
  }

  private maybePrintDivider(): void {
    if (this.dividerPrinted || this.inReplay()) {
      return;
    }
    this.dividerPrinted = true;
    if (this.divider) {
      this.ensureLine();
      process.stdout.write("--- live ---\n");
    }
    this.wentLive();
  }

  private renderUpdate(params: SessionNotification): void {
    const replay = this.inReplay();
    if (replay) {
      this.replayed += 1;
    }
    this.renderUpdateBody(params.update, replay);
    if (replay) {
      this.maybePrintDivider();
      this.watchReplay();
    }
  }

  private renderUpdateBody(update: SessionUpdate, replay: boolean): void {
    const prefix = replay ? this.dim("[replay] ") : "";
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (replay) {
          if (this.openStream !== "agent") {
            this.ensureLine();
            process.stdout.write(`${prefix}${this.agentLabel}: `);
            this.openStream = "agent";
          }
          process.stdout.write(text);
          return;
        }
        if (this.openStream !== "agent") {
          this.ensureLine();
          this.openStream = "agent";
        }
        process.stdout.write(text);
        return;
      }
      case "agent_thought_chunk": {
        if (!this.thoughts) {
          return;
        }
        const text = contentText(update.content);
        if (this.openStream !== "thought") {
          this.ensureLine();
          process.stdout.write(this.dim(`${replay ? "[replay] " : ""}[thought] `));
          this.openStream = "thought";
        }
        process.stdout.write(this.dim(text));
        return;
      }
      case "user_message_chunk": {
        this.ensureLine();
        const text = contentText(update.content);
        if (replay) {
          process.stdout.write(`${prefix}${this.dim(`you: ${text}`)}\n`);
        } else {
          // Another attached client prompted this session.
          process.stdout.write(`${this.dim(`user: ${text}`)}\n`);
        }
        return;
      }
      case "tool_call": {
        this.ensureLine();
        const title = update.title ?? update.toolCallId;
        const status = update.status ?? "pending";
        process.stdout.write(`${prefix}${this.dim(`tool: ${displayLine(title)} (${status})`)}\n`);
        return;
      }
      case "tool_call_update": {
        this.ensureLine();
        const label = update.title ?? update.toolCallId;
        const status = update.status ?? "in_progress";
        process.stdout.write(`${prefix}${this.dim(`tool: ${displayLine(label)} (${status})`)}\n`);
        return;
      }
      default:
        // plan, available_commands_update, usage_update, mode and config
        // changes: stored in the daemon's log, not rendered in M1.
        return;
    }
  }

  private renderError(params: MonadErrorNotification): void {
    this.ensureLine();
    const prefix = this.inReplay() ? this.dim("[replay] ") : "";
    process.stdout.write(`${prefix}error: ${displayLine(params.message)}\n`);
  }
}
