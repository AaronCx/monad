import type { ContentBlock, SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk";
import { attachmentOf, gatedHarness, shownSize } from "@aaroncx/engine";
import {
  BACKEND_META_KEY,
  cleanDisplayName,
  HandoverSchema,
  type MonadErrorNotification,
  modelInId,
  type OptionsNotification,
  type PermissionsNotification,
  REPLAY_COUNT_META_KEY,
  readableParts,
  TEXT_KIND,
} from "@aaroncx/protocol";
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
  /** The session's backend id, which decides what a replay calls the agent. claude-acp where it is absent. */
  backend?: string;
}

type BufferedItem =
  | { type: "update"; params: SessionNotification }
  | { type: "error"; params: MonadErrorNotification }
  | { type: "permissions"; params: PermissionsNotification }
  | { type: "options"; params: OptionsNotification };

/** An event of the log's kind "error" with `notice` tells of something, and nothing failed (decision record 0014). */
const errorLine = ({ message, notice }: MonadErrorNotification): string => (notice === true ? message : `error: ${message}`);

/** What a replay calls the agent of a backend. */
const labelOf = (backend: string): string => (modelInId(backend) === undefined ? (gatedHarness(backend)?.toLowerCase() ?? "claude") : "agent");

/** What the answer to session/load says of the replay, for beginLive: how many updates it has, and the backend that it begins with. */
export function replayOf(loaded: { _meta?: Record<string, unknown> | null } | undefined): [count: number, backend?: string] {
  const { [REPLAY_COUNT_META_KEY]: count, [BACKEND_META_KEY]: backend } = loaded?._meta ?? {};
  return [typeof count === "number" && count >= 0 ? count : 0, typeof backend === "string" ? backend : undefined];
}

const codeOf = (char: string): string => `\\u{${char.codePointAt(0)?.toString(16)}}`;

/**
 * Text monad did not write itself, safe to print: control characters (all but line ends and tab) come out as \u{..},
 * and so does every character that shows nothing, every blank but the plain space, and every character that turns the
 * text around. Otherwise a command or a path could redraw the very question a human is answering about it, or look like
 * another one.
 */
export function displayText(text: string): string {
  return readableParts(text)
    .map((part) => part.replace(/(?![\n\t ]|\r\n)[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, codeOf))
    .join("");
}

/** Folds a name as a person would compare it: cleaned like the phone's own, then without case. */
export function nameKey(name: string): string | undefined {
  return cleanDisplayName(name, 1000)?.toLowerCase();
}

/** A time of a phone on the list, by this computer's clock. */
export function localTime(iso: string | undefined): string {
  if (iso === undefined) {
    return "never";
  }
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** displayText for what an agent writes to be read: characters that show nothing, and blanks of other widths, belong to many languages and emoji. */
export function displayProse(text: string): string {
  return text.replace(/(?![\n\t]|\r\n)[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, codeOf);
}

/** displayText for what is one item on the screen: its further lines are indented, so none passes for its own. */
export function displayLine(text: string): string {
  return displayText(text).replaceAll("\n", "\n    ");
}

function contentText(block: ContentBlock): string {
  if (block.type === "text") {
    return displayProse(block.text);
  }
  const sent = attachmentOf(block);
  return sent ? `[${sent.kind === TEXT_KIND ? "file" : "picture"} ${displayLine(sent.name)}, ${shownSize(sent)}]` : `[${block.type}]`;
}

/**
 * A replay without its next update for this long has lost one, and what is there is all of it: the ACP SDK
 * drops an update of a kind it does not know, as a newer monadd can send.
 */
const REPLAY_SILENCE_MS = 2000;

/** Settles once the last text printed has left the process, or never will: a pipe takes no more while its reader is slow. */
let printed = Promise.resolve();

function print(text: string): void {
  if (text !== "") {
    printed = new Promise((resolve) => {
      process.stdout.write(text, () => resolve());
    });
  }
}

/**
 * Ends the program once what was printed here has left it: at process.exit bun drops what still waits for the reader of
 * a pipe, which is the end of a long answer. A reader that is gone is not waited for.
 */
export async function exitPrinted(code: number): Promise<never> {
  process.stdout.once("error", () => process.exit(code));
  await printed;
  process.exit(code);
}

export class Renderer {
  /** Settles once the replay is on the screen, or at beginLive without one. */
  readonly live: Promise<void>;
  private wentLive: () => void = () => {};
  private readonly thoughts: boolean;
  private readonly divider: boolean;
  /** What the session runs on, as far as it was told here. Another AI can take it over and give it back. */
  backend: string;
  private agentLabel: string;
  /** Another AI has the session since the last text of one. Its first text says whose it is, live too. */
  private isAnew = false;
  /** What the session runs on from the next message on, where somebody chose that since the last one. */
  private chosen?: string;
  /** A message went out from here. Whatever the replay still brings was before it. */
  private hasSent = false;
  private readonly useColor: boolean;
  private buffer: BufferedItem[] | undefined = [];
  private expectedReplay = 0;
  private replayed = 0;
  private dividerPrinted = false;
  private replaySilence?: ReturnType<typeof setTimeout>;
  /** Which chunk stream currently has an unterminated stdout line. */
  private openStream: "agent" | "thought" | null = null;
  /** Of the open stream. */
  private messageId: string | null | undefined;

  constructor(options: RendererOptions = {}) {
    this.thoughts = options.thoughts ?? false;
    this.divider = options.divider ?? false;
    this.backend = options.backend ?? "claude-acp";
    this.agentLabel = labelOf(this.backend);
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

  /** What the log told of what went wrong since `newTurn`. */
  private readonly told = new Set<string>();

  /** A message goes out. What went wrong before it says nothing about it. */
  newTurn(): void {
    this.told.clear();
    this.hasSent = true;
    if (!this.inReplay()) {
      this.takeChosen();
    }
  }

  /** Whether the log told exactly this since then, with a full stop or without one. */
  hasTold(message: string): boolean {
    return this.told.has(message.replace(/\.$/, ""));
  }

  /** Handles one incoming _monad.sh/error extension notification. */
  onError(params: MonadErrorNotification): void {
    this.told.add(params.message.replace(/\.$/, ""));
    if (this.buffer) {
      this.buffer.push({ type: "error", params });
      return;
    }
    this.renderError(params);
  }

  /** Handles one incoming _monad.sh/permissions_changed extension notification. */
  onPermissions(params: PermissionsNotification): void {
    if (this.buffer) {
      this.buffer.push({ type: "permissions", params });
      return;
    }
    this.renderNotice(params.message);
  }

  /** Handles one incoming _monad.sh/options_changed extension notification. */
  onOptions(params: OptionsNotification): void {
    if (this.buffer) {
      this.buffer.push({ type: "options", params });
      return;
    }
    this.chosen = params.backend;
    if (params.replayed === true && this.hasSent && !this.inReplay()) {
      this.takeChosen(); // The message that it holds for is out already.
    }
  }

  /** A message begins. One of monad's own models that stands in has its name before its texts, so another one that was chosen has its own. */
  private takeChosen(): void {
    if (this.chosen === undefined) {
      return;
    }
    const isAnother = this.chosen !== this.backend && this.agentLabel !== labelOf(this.backend);
    const model = modelInId(this.chosen);
    this.backend = this.chosen;
    this.chosen = undefined;
    if (isAnother && model !== undefined) {
      this.agentLabel = displayLine(model);
      this.isAnew = true;
    }
  }

  /**
   * Called once the replay count is known (0 for run). Flushes the buffer;
   * anything beyond the count is live. `backend` is the one that the replay
   * begins with, which an older monadd does not say.
   */
  beginLive(expectedReplay: number, backend = this.backend): void {
    this.expectedReplay = expectedReplay;
    this.backend = backend;
    this.agentLabel = labelOf(backend);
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
      } else if (item.type === "error") {
        this.renderError(item.params);
      } else if (item.type === "options") {
        this.onOptions(item.params);
      } else {
        this.renderNotice(item.params.message);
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
      print("\n");
      this.openStream = null;
    }
  }

  /** Another message begins a line of its own. Behind an answer that broke off and was asked for again nothing else comes between. */
  private partMessages(messageId: string | null | undefined): void {
    if (messageId !== this.messageId) {
      this.ensureLine();
    }
    this.messageId = messageId;
  }

  turnEnded(stopReason: string): void {
    this.ensureLine();
    if (stopReason !== "end_turn") {
      this.line(this.dim(`(${stopReason})`));
    }
  }

  line(text: string): void {
    this.ensureLine();
    print(`${text}\n`);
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
      print("--- live ---\n");
    }
    if (this.hasSent) {
      this.takeChosen();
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
        this.partMessages(update.messageId);
        if (this.openStream !== "agent") {
          this.ensureLine();
          if (replay || this.isAnew) {
            print(`${prefix}${this.agentLabel}: `);
          }
          this.openStream = "agent";
          this.isAnew = false;
        }
        print(text);
        return;
      }
      case "agent_thought_chunk": {
        if (!this.thoughts) {
          return;
        }
        const text = contentText(update.content);
        this.partMessages(update.messageId);
        if (this.openStream !== "thought") {
          this.ensureLine();
          print(this.dim(`${replay ? "[replay] " : ""}[thought] `));
          this.openStream = "thought";
        }
        print(this.dim(text));
        return;
      }
      case "user_message_chunk": {
        this.ensureLine();
        this.takeChosen();
        const text = contentText(update.content);
        if (replay) {
          print(`${prefix}${this.dim(`you: ${text}`)}\n`);
        } else {
          // Another attached client prompted this session.
          print(`${this.dim(`user: ${text}`)}\n`);
        }
        return;
      }
      case "tool_call": {
        this.ensureLine();
        const title = update.title ?? update.toolCallId;
        const status = update.status ?? "pending";
        print(`${prefix}${this.dim(`tool: ${displayLine(title)} (${status})`)}\n`);
        return;
      }
      case "tool_call_update": {
        this.ensureLine();
        const label = update.title ?? update.toolCallId;
        const status = update.status ?? "in_progress";
        print(`${prefix}${this.dim(`tool: ${displayLine(label)} (${status})`)}\n`);
        return;
      }
      default:
        // plan, available_commands_update, usage_update, mode and config
        // changes: stored in the daemon's log, not rendered in M1.
        return;
    }
  }

  /** With what follows from it where it says that another AI has the session from here on. */
  private renderError(params: MonadErrorNotification): void {
    this.renderNotice(errorLine(params));
    const handover = HandoverSchema.safeParse(params.handover).data;
    if (handover === undefined) {
      return;
    }
    const { why, to } = handover;
    if (why === "limit") {
      this.renderNotice(`To go back: monad back ${params.sessionId}`);
    }
    this.backend = to.backend;
    this.chosen = undefined; // That was for the one before.
    this.agentLabel = modelInId(to.backend) === undefined ? labelOf(to.backend) : displayLine(to.name);
    this.isAnew = true;
  }

  private renderNotice(text: string): void {
    this.ensureLine();
    const prefix = this.inReplay() ? this.dim("[replay] ") : "";
    print(`${prefix}${displayLine(text)}\n`);
  }
}
