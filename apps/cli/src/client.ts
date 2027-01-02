import * as readline from "node:readline";
import {
  type ClientConnection,
  client,
  type InitializeResponse,
  methods,
  type PermissionOption,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { claudeAgentSearchRoots, resolveClaudeAgentBin } from "@aaroncx/backends";
import { createHttpStream } from "@aaroncx/engine/transport";
import { gatedHarness, PROMPT_IN_FLIGHT_ERROR_CODE, questionCard } from "@aaroncx/engine";
import {
  COMMANDS_META_KEY,
  ERROR_NOTIFICATION_METHOD,
  MonadErrorNotificationSchema,
  NOBODY_TO_ASK_META_KEY,
  OPTIONS_NOTIFICATION_METHOD,
  OptionsNotificationSchema,
  PERMISSIONS_NOTIFICATION_METHOD,
  PermissionsNotificationSchema,
  type QuestionCard,
  QUESTION_KEY_META_KEY,
  QUESTION_SETTLED_METHOD,
  type QuestionSettledNotification,
  QuestionSettledNotificationSchema,
} from "@aaroncx/protocol";
import type { DaemonHandle } from "./daemon.ts";
import { displayLine, displayText, type Renderer } from "./render.ts";

/** The SDK's RequestError.authRequired() code (vendor login missing). */
const AUTH_REQUIRED_CODE = -32000;

export interface AcpSession {
  connection: ClientConnection;
  init: InitializeResponse;
}

export interface PermissionPrompter {
  /** `signal` aborts once somebody else settled the question. */
  ask(params: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse>;
  /** Who settled a question this CLI was asked, when it was not the answer given here. */
  settled?(news: QuestionSettledNotification): void;
}

/**
 * Opens the CLI's own ACP connection to the daemon (one connection per
 * client is the transport's model: each SSE mailbox has a single receiver).
 */
export async function connectAcp(
  handle: DaemonHandle,
  renderer: Renderer,
  permissions: PermissionPrompter,
): Promise<AcpSession> {
  const stream = createHttpStream(`${handle.url}/acp`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  const connection = client({ name: "monad-cli" })
    .onNotification(methods.client.session.update, (ctx) => {
      renderer.onUpdate(ctx.params);
    })
    .onNotification(ERROR_NOTIFICATION_METHOD, MonadErrorNotificationSchema, (ctx) => {
      renderer.onError(ctx.params);
    })
    .onNotification(PERMISSIONS_NOTIFICATION_METHOD, PermissionsNotificationSchema, (ctx) => {
      renderer.onPermissions(ctx.params);
    })
    .onNotification(OPTIONS_NOTIFICATION_METHOD, OptionsNotificationSchema, (ctx) => {
      renderer.onOptions(ctx.params);
    })
    .onNotification(QUESTION_SETTLED_METHOD, QuestionSettledNotificationSchema, (ctx) => {
      permissions.settled?.(ctx.params);
    })
    .onRequest(methods.client.session.requestPermission, (ctx) => permissions.ask(ctx.params, ctx.signal))
    .connect(stream);
  const init = await connection.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });
  return { connection, init };
}

function isRequestError(error: unknown): error is RequestError {
  return error instanceof RequestError;
}

/**
 * The claude-agent-acp entry the auth hint tells the user to run: the one
 * monadd itself runs, found by the daemon's own resolver
 * (resolveClaudeAgentBin over claudeAgentSearchRoots: the checkout's
 * backends package and the provisioned vendor tree, never the working
 * directory, whose node_modules can be a cloned repo's or a pull request's).
 * Written as commandForEntry, because the user pastes it into a terminal.
 * When no pinned adapter is found, the bare command name. `roots` and
 * `platform` are injectable for tests.
 */
export function claudeAgentBinHint(
  roots: string[] = claudeAgentSearchRoots(),
  platform: NodeJS.Platform = process.platform,
): string {
  try {
    return commandForEntry(resolveClaudeAgentBin(process.env, roots), platform);
  } catch {
    return "claude-agent-acp";
  }
}

/** What signs Claude Code in, in the person's own terminal. */
export function claudeLoginCommand(): string {
  return `${claudeAgentBinHint()} --cli auth login --claudeai`;
}

/**
 * The command that runs the script `entry` when pasted into the platform's
 * terminal, and passes it exactly that path.
 *
 * - macOS and Linux: the entry alone (its shebang finds node) as one POSIX
 *   shell word, unchanged when it holds nothing a shell reads specially.
 * - Windows: a .js file does not run by itself there, so `node` and the entry
 *   as a PowerShell literal string (PowerShell is the Windows terminal's
 *   default shell). Nothing expands inside single quotes; a quote is written
 *   twice, and PowerShell takes the typographic single quotes for quotes too.
 */
export function commandForEntry(entry: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `node '${entry.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
  }
  return /^[\w@%+:,./-]+$/.test(entry) ? entry : `'${entry.replaceAll("'", `'\\''`)}'`;
}

/** What monadd threw: the SDK calls it "Internal error" and has the words beside it. */
function reasonOf(error: RequestError): string {
  const details = (error.data as { details?: unknown } | undefined)?.details;
  return typeof details === "string" && details.length > 0 ? details : error.message;
}

/**
 * Maps a failed session/prompt to a user-facing message. auth_required
 * surfaces at prompt time (never at initialize or session/new), and monad
 * never proxies the login flow: the user runs the vendor command directly.
 */
export function describePromptError(error: unknown): string {
  if (isRequestError(error)) {
    if (error.code === AUTH_REQUIRED_CODE) {
      return [
        "Claude login is required. Run this in your terminal, then retry:",
        `  ${claudeLoginCommand()}`,
        "(monad never stores or forwards vendor tokens; the login lives inside the vendor binary)",
      ].join("\n");
    }
    if (error.code === PROMPT_IN_FLIGHT_ERROR_CODE) {
      return "a prompt is already in flight for this session; wait for the turn to end";
    }
    return `error: ${displayLine(reasonOf(error))}`;
  }
  return `error: ${displayLine(error instanceof Error ? error.message : String(error))}`;
}

/**
 * Maps a failed session/new to a user-facing message instead of a stack
 * trace. The daemon wraps backend-start failures as internal errors whose
 * data.details carries the real cause (for example the vendor adapter not
 * being installed anywhere the daemon can see).
 */
export function describeSessionStartError(error: unknown): string {
  if (isRequestError(error)) {
    return `could not start the session: ${reasonOf(error)}`;
  }
  return `could not start the session: ${error instanceof Error ? error.message : String(error)}`;
}

type InputState = "idle" | "turn" | "permission";

/** How long a question that was withdrawn waits to hear who settled it: the two come on different streams. */
const WHO_SETTLED_IT_MS = 1500;
/** A key that arrives this soon after a question came up was typed before anybody can have read it. */
const STRAY_KEY_MS = 700;
/** Ctrl-C and Ctrl-D: at a question they cancel the turn, not only the question. */
const stops = (pressed: string): boolean => pressed.includes("\x03") || pressed.includes("\x04");
/** How many questions are remembered, those that wait aside, to say when an answer came too late. */
const ASKED_KEPT = 50;
/** What run and attach exit with when something did not run because nobody could answer. */
const UNANSWERED_EXIT_CODE = 4;

/** A question this terminal was asked. */
interface AskedHere {
  params: RequestPermissionRequest;
  /** Set once it went away without an answer from here: what to say about it. */
  over?: string;
  /** Takes it off the screen, while it is there. */
  drop?: () => void;
  answered: boolean;
}

/** Who settled a question elsewhere and how, in words for this terminal. */
function settledWords({ by, optionId, message }: QuestionSettledNotification, params: RequestPermissionRequest): string {
  const chosen = params.options.find((option) => option.optionId === optionId);
  const who = by === null ? undefined : by === "computer" ? "in another window on this computer" : `by ${displayLine(by)}`;
  if (chosen && who) {
    return `answered ${who}: ${displayLine(chosen.name)}`;
  }
  return by === "computer" ? "cancelled on this computer" : who ? `cancelled ${who}` : `no longer asked: ${displayLine(message ?? "nobody answered")}`;
}

/** What can push the rest of a question out of the window without a letter: this many empty lines, or spaces. */
const EMPTY_LINES = /\n(?:[^\S\n]*\n){3,}/g;
const SPACES = /[^\S\n]{40,}/g;

/**
 * Somebody else's text as rows of the screen: the first behind `lead`, every other behind `    <sign> `, also where a
 * line is wider than the window and goes on, so that no text of an agent or a file can pass for a line of monad's.
 */
function rowsOf(lead: string, value: string, width: number, sign = "|"): string[] {
  const text = displayText(value)
    .replaceAll("\t", "    ")
    .replace(EMPTY_LINES, (run) => `\n[${run.split("\n").length - 2} empty lines]\n`)
    .replace(SPACES, (run) => `[${run.length} spaces]`);
  const rows: string[] = [];
  let row = lead;
  let left = width - lead.length;
  const next = () => {
    rows.push(row);
    row = `    ${sign} `;
    left = width - row.length;
  };
  for (const char of text) {
    // How wide a character is differs between terminals, but none takes more than two places.
    const wide = char >= " " && char <= "~" ? 1 : 2;
    if (char === "\n") {
      next();
      continue;
    }
    if (wide > left) {
      next();
    }
    row += char;
    left -= wide;
  }
  return [...rows, row];
}

/** A question as rows of a window: all that the phone's card shows of it (decision record 0014), and the choices. */
function questionRows(card: QuestionCard, options: PermissionOption[], also: string, { width, height }: { width: number; height: number }): string[] {
  const { title, tool, command, folder, reason, changes = [], paths = [], missing } = card;
  const rows = (lead: string, value: string | undefined, sign?: string) => (value === undefined ? [] : rowsOf(lead, value, width, sign));
  const asked = rows("permission requested: ", title + also);
  const about = [
    ...(command === title ? [] : rows("    | ", command)),
    ...changes.flatMap((change) => [...rows("  ", change.path), ...rows("    - ", change.old, "-"), ...rows("    + ", change.new, "+")]),
    ...paths.filter((path) => !changes.some((change) => change.path === path)).flatMap((path) => rows("  ", path)),
  ];
  const question = [
    ...asked,
    ...about,
    ...rows("  tool: ", tool),
    ...rows("  folder: ", folder),
    ...rows("  reason: ", reason),
    ...rows("  not shown here: ", missing),
  ];
  const choices = options.flatMap(({ name, kind }, index) => rows(`  [${index + 1}] `, `${name} (${kind})`));
  // One more for the line that says which keys there are, and two for a key that came too soon (readChoice).
  if (question.length + choices.length + 3 > height) {
    question.push(`  ${question.length} lines above, more than the window shows. They begin with`, ...asked.slice(0, 1), ...about.slice(0, 1));
  }
  return [...question, ...choices];
}

/**
 * Owns stdin for run and attach: lines are prompts, and while a permission
 * request is pending one keypress (TTY) or one line (piped stdin) picks an
 * option.
 */
export class InteractiveSession implements PermissionPrompter {
  private readonly renderer: Renderer;
  /** The session's, which a question is about. */
  private readonly folder: string;
  private rl?: readline.Interface;
  private state: InputState = "idle";
  /** How many turns sent from here run or are refused. A question can outlive them: the state after one follows from this, not from before it. */
  private turns = 0;
  /** The turn ended while a question was on the screen: the prompt comes after the last one. */
  private promptDue = false;
  /** Takes the line that answers; undefined when stdin ended before one came. */
  private permissionResolve?: (choice: string | undefined) => void;
  private session?: AcpSession;
  private sessionId?: string;
  private closing = false;
  /**
   * Serializes permission questions. The daemon can ask several at once (an
   * agent issues tool calls in parallel, and attaching to a session with
   * requests held re-delivers all of them), but one terminal can only ask a
   * human one thing at a time: without this the second question would print
   * over the first and steal the keypress meant for it. Questions are asked
   * in arrival order, which for a re-delivery is oldest first.
   */
  private permissionQueue: Promise<unknown> = Promise.resolve();
  private permissionsWaiting = 0;
  /** The questions asked here, by key: those that wait, and the last ones that were answered. */
  private readonly asked = new Map<string, AskedHere>();
  /** What was asked and cancelled here because nobody could answer. */
  private readonly unanswered: string[] = [];

  constructor(renderer: Renderer, folder: string) {
    this.renderer = renderer;
    this.folder = folder;
  }

  bind(session: AcpSession, sessionId: string): void {
    this.session = session;
    this.sessionId = sessionId;
  }

  /** Cancels the turn that runs in the session. Without a session of monadd's, as in `monad exec`, the program does. */
  private async cancelTurn(): Promise<void> {
    if (this.session && this.sessionId) {
      await this.session.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {});
    } else {
      process.emit("SIGINT", "SIGINT");
    }
  }

  /** Sends one prompt turn and renders its outcome. Returns the stopReason. */
  async sendPrompt(text: string): Promise<string | undefined> {
    if (!this.session || !this.sessionId) {
      throw new Error("sendPrompt before bind");
    }
    this.renderer.newTurn();
    try {
      const response = await this.session.connection.agent.request(methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      });
      this.renderer.turnEnded(response.stopReason);
      return response.stopReason;
    } catch (error) {
      // Mostly the log has told it already, but never how to sign in.
      if (!isRequestError(error) || error.code === AUTH_REQUIRED_CODE || !this.renderer.hasTold(reasonOf(error))) {
        this.renderer.line(describePromptError(error));
      }
      return undefined;
    }
  }

  /** Runs the interactive line loop until EOF (ctrl+D). */
  async runLoop(): Promise<void> {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: "> ",
    });
    this.rl = rl;
    rl.on("SIGINT", () => {
      if (this.state === "turn") {
        void this.cancelTurn();
      } else if (this.state === "idle") {
        rl.close();
      } // A question takes the key itself (readChoice).
    });
    // attach can bring a held question, and the prompt would clear the line that says which keys answer it.
    if (this.permissionsWaiting === 0) {
      rl.prompt();
    }
    let currentTurn: Promise<unknown> | undefined;
    await new Promise<void>((resolve) => {
      rl.on("line", (raw) => {
        const line = raw.trim();
        if (this.state === "permission") {
          this.permissionResolve?.(line);
          return;
        }
        if (!line) {
          rl.prompt();
          return;
        }
        // Also while a turn runs: monadd ends one that only lasts for a workflow, and refuses the line in any other.
        this.state = "turn";
        this.turns += 1;
        const turn = this.sendPrompt(line).finally(() => {
          this.turns -= 1;
          if (this.turns > 0) {
            return;
          }
          if (this.state === "permission") {
            this.promptDue = true; // The next line answers the question.
            return;
          }
          this.state = "idle";
          if (!this.closing) {
            rl.prompt();
          }
        });
        currentTurn = Promise.all([currentTurn, turn]);
      });
      rl.on("close", () => {
        this.closing = true;
        // stdin ended while a permission question was open: cancel it so the
        // turn can finish instead of hanging. closing also short-circuits any
        // question still queued behind it.
        this.permissionResolve?.(undefined);
        // Drain the in-flight turn (piped stdin hits EOF right after the
        // last line) before tearing the connection down.
        void Promise.resolve(currentTurn).finally(() => resolve());
      });
    });
  }

  /**
   * What run and attach exit with after a turn that did not fail: 0, or a code of its own when something did not
   * run because nobody could answer. A script hears that on stderr too, in one line.
   */
  exitCode(): number {
    if (this.unanswered.length === 0) {
      return 0;
    }
    // Codex and opencode have no fix mode (decision records 0020 and 0021).
    const what =
      gatedHarness(this.renderer.backend) !== undefined
        ? `Answer in a terminal, or start it from the phone (monad attach ${this.sessionId}).`
        : `Answer in a terminal, or start it from the phone; fix mode asks less (monad attach ${this.sessionId} --mode fix).`;
    console.error(`monad: nobody could answer, so this did not run: ${this.unanswered.join("; ")}. ${what}`);
    return UNANSWERED_EXIT_CODE;
  }

  /** Cancels a question because nobody can answer it, and remembers what it was about. */
  private nobodyToAsk({ toolCall, _meta }: RequestPermissionRequest): RequestPermissionResponse {
    const commands = _meta?.[COMMANDS_META_KEY];
    const about = `${toolCall?.title ?? "a request without a title"}${typeof commands === "string" ? ` (${commands})` : ""}`;
    this.unanswered.push(displayText(about).replace(/\s+/g, " "));
    return { outcome: { outcome: "cancelled" }, _meta: { [NOBODY_TO_ASK_META_KEY]: true } };
  }

  /**
   * ACP session/request_permission handler. Queues behind any question
   * already on screen and answers them one at a time, in the order they
   * arrived, so a parallel pair of tool calls (or a whole backlog delivered
   * on attach) is all shown to the human rather than clobbering each other.
   */
  ask(params: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse> {
    this.permissionsWaiting += 1;
    const question: AskedHere = { params, answered: false };
    const key = params._meta?.[QUESTION_KEY_META_KEY];
    if (typeof key === "string") {
      this.remember(key, question);
    }
    // Any ACP agent can withdraw a request; who settled it, monadd says in a message of its own (settled).
    const withdrawn = () => {
      setTimeout(() => this.drop(question, "no longer asked"), WHO_SETTLED_IT_MS).unref?.();
    };
    if (signal?.aborted) {
      withdrawn();
    } else {
      signal?.addEventListener("abort", withdrawn, { once: true });
    }
    const answer = this.permissionQueue.then(
      () => this.askOne(question),
      () => this.askOne(question),
    );
    // Keep the chain alive whatever one question does, and never leave a
    // rejected promise unhandled on it.
    this.permissionQueue = answer.then(
      () => undefined,
      () => undefined,
    );
    return answer.finally(() => {
      this.permissionsWaiting -= 1;
      if (this.promptDue && this.permissionsWaiting === 0 && !this.closing) {
        this.promptDue = false;
        this.rl?.prompt();
      }
    });
  }

  /** A question asked here was settled by somebody else: it goes off the screen, and the terminal says by whom. */
  settled(news: QuestionSettledNotification): void {
    const question = this.asked.get(news.questionKey);
    if (!question) {
      return;
    }
    this.asked.delete(news.questionKey);
    const words = settledWords(news, question.params);
    if (question.answered) {
      this.renderer.ensureLine();
      this.renderer.line(`your answer came too late, it was ${words}`);
    } else {
      this.drop(question, words);
    }
  }

  private remember(key: string, question: AskedHere): void {
    this.asked.set(key, question);
    for (const [old, { answered, over }] of this.asked) {
      if (this.asked.size <= ASKED_KEPT) {
        return;
      }
      if (answered || over !== undefined) {
        this.asked.delete(old);
      }
    }
  }

  private drop(question: AskedHere, words: string): void {
    if (question.answered || question.over !== undefined) {
      return;
    }
    question.over = words;
    question.drop?.();
  }

  /** Asks one permission question: options plus one choice. */
  private async askOne(question: AskedHere): Promise<RequestPermissionResponse> {
    const { params } = question;
    // A held question arrives with the replay of what led to it: it belongs under that, not above it.
    await this.renderer.live;
    if (question.over !== undefined) {
      return { outcome: { outcome: "cancelled" } }; // Settled before it was its turn: it was never on this screen.
    }
    if (this.closing) {
      // stdin is gone; nobody can answer, so do not hang the vendor's turn.
      return this.nobodyToAsk(params);
    }
    this.renderer.ensureLine();
    const { card } = questionCard(params, this.folder);
    const queued = this.permissionsWaiting - 1;
    const also = queued > 0 ? ` (${queued} more waiting)` : "";
    const options = params.options;
    // Text in a pipe has no window, but a person at a terminal who sends it through another program has one, whose
    // size stderr still knows.
    const { columns, rows } = process.stdout.isTTY ? process.stdout : process.stderr;
    const window = process.stdin.isTTY ? { width: Math.max(10, (columns || 80) - 1), height: rows || 24 } : { width: Number.POSITIVE_INFINITY, height: Number.POSITIVE_INFINITY };
    for (const row of questionRows(card, options, also, window)) {
      this.renderer.line(row);
    }
    this.state = "permission";
    this.renderer.hold();
    const strayUntil = Date.now() + STRAY_KEY_MS;
    try {
      for (;;) {
        const choice = await this.readChoice(options.length, question, strayUntil);
        if (question.over !== undefined) {
          this.renderer.line(this.renderer.dim(question.over));
          return { outcome: { outcome: "cancelled" } };
        }
        if (choice === null || choice === undefined) {
          question.answered = true;
          this.renderer.line(this.renderer.dim("cancelled"));
          return choice === null ? { outcome: { outcome: "cancelled" } } : this.nobodyToAsk(params);
        }
        const option = options[choice];
        if (option) {
          question.answered = true;
          this.renderer.line(this.renderer.dim(`chose: ${displayLine(option.name)}`));
          return { outcome: { outcome: "selected", optionId: option.optionId } };
        }
        this.renderer.line(`pick 1-${options.length}, or q to cancel`);
      }
    } finally {
      this.state = this.turns > 0 ? "turn" : "idle";
      this.renderer.flush();
    }
  }

  /**
   * Begins a row, and takes a keypress out of readline's edit buffer, where it lands as well. readline then draws its
   * line anew from as many rows further up as that has, which would be the question's.
   */
  private clearTyped(): void {
    process.stdout.write("\n".repeat(1 + (this.rl?.getCursorPos().rows ?? 0)));
    this.rl?.write(null as unknown as string, { ctrl: true, name: "u" });
  }

  /**
   * Reads one option choice: a raw single keypress on a TTY, one line
   * otherwise. A key from before `strayUntil` answers nothing: the terminal
   * keeps what was typed before the question, for the question before it or
   * for what the agent wrote to look like one. Once the next key counts, that
   * is said. Returns the zero-based option index, or null for cancel, also
   * when the question goes away meanwhile (question.over says so). undefined
   * when nobody can answer.
   */
  private async readChoice(optionCount: number, question: AskedHere, strayUntil: number): Promise<number | null | undefined> {
    const stdin = process.stdin;
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      const hint = `press 1-${optionCount}, or q to cancel: `;
      process.stdout.write(hint);
      const key = await new Promise<string>((resolve) => {
        const wasRaw = stdin.isRaw === true;
        let tooSoon: ReturnType<typeof setTimeout> | undefined;
        const done = (text: string) => {
          clearTimeout(tooSoon);
          question.drop = undefined;
          stdin.off("data", onData);
          stdin.setRawMode(wasRaw);
          resolve(text);
        };
        const onData = (buffer: Buffer) => {
          const pressed = buffer.toString("utf8");
          // Whatever question they were meant for, these stop the agent.
          if (Date.now() >= strayUntil || stops(pressed)) {
            done(pressed);
            return;
          }
          tooSoon ??= setTimeout(() => {
            this.clearTyped();
            process.stdout.write(`\rtoo soon, press it again\n${hint}`);
          }, strayUntil - Date.now());
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
        question.drop = () => done("q");
      });
      this.clearTyped();
      if (stops(key)) {
        // Before the answer, so that the agent does not go on with a no and nobody at the keyboard.
        this.asked.delete(String(question.params._meta?.[QUESTION_KEY_META_KEY])); // Nobody else settles it.
        await this.cancelTurn();
        return null;
      }
      if (key === "q" || key === "Q" || key === "\x1b") {
        return null;
      }
      const index = Number.parseInt(key, 10) - 1;
      return Number.isInteger(index) ? index : Number.NaN;
    }
    if (!this.rl) {
      // Piped stdin with no line loop (run -p from a script): nobody can
      // answer, so cancel instead of hanging the turn.
      this.renderer.line("no interactive input available; cancelling the permission request");
      return undefined;
    }
    const line = await new Promise<string | undefined>((resolve) => {
      this.permissionResolve = resolve;
      question.drop = () => resolve("q");
    });
    question.drop = undefined;
    this.permissionResolve = undefined;
    if (line === undefined) {
      return undefined;
    }
    if (line === "q" || line === "Q" || line === "") {
      return null;
    }
    const index = Number.parseInt(line, 10) - 1;
    return Number.isInteger(index) ? index : Number.NaN;
  }
}
