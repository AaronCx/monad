import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MessageTooLargeError, type PromptRequest, type PromptResponse, RequestError, type RequestPermissionRequest, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { ENGINE_VERSION } from "@aaroncx/checks";
import {
  type BackendFactory,
  type BackendHooks,
  BackendSetupError,
  type RunOptions,
  type SessionBackend,
  SessionOptionError,
} from "@aaroncx/engine";
import { AcpClientBackend } from "../acp-client.ts";
import { GateError } from "../codex/gate.ts";
import { type Command, type Decision, OpencodeCalls } from "./calls.ts";
import type { Allowed } from "./commands.ts";
import { OPENCODE_PROVIDERS, opencodeHome } from "./home.ts";
import { endServer, serverOf } from "./server.ts";
import { type OpencodeStart, type OpencodeStartOptions, prepareOpencodeStart } from "./start.ts";
import { type Heard, tryOpencode } from "./trial.ts";

export interface OpencodeBackendOptions
  extends Pick<OpencodeStartOptions, "env" | "nodeDir" | "passedOn" | "gateProgram" | "machine" | "testProviders" | "testProxy"> {
  /** Where opencode's own words for monadd's log go. */
  stderr?: "inherit" | "ignore";
}

const CLIENT = { name: "monad", version: ENGINE_VERSION };

/** What opencode calls its two options. Without a word of the person's a model has the effort that it has by itself. */
const HARNESS = { options: { model: "model", effort: "effort" }, ownEffort: "default" } as const;

/** ACP's codes for an error of the agent's, for "nobody is signed in" and for "there is no such conversation". */
const INTERNAL = -32603;
const NOT_SIGNED_IN = -32000;
const NOT_THERE = -32602;
/** opencode's code for a provider that wants money first. Its message is the provider's, for a person. */
const LIMIT_REACHED = -32003;

const SIGN_IN = "opencode is not signed in. On the computer run: monad harness login opencode";
const NO_MODEL = "This session has no model yet, and opencode takes none by itself. Pick one for it";
const ENDED = "opencode ended in the middle of its answer. What it did until then is done. Your next message starts it again.";
const ENDED_BEFORE = "opencode ended before it had the message";
const FAILED = "opencode could not finish this answer. The reason is in monadd's log on the computer.";
const NO_ENDS_IT = "A no ends opencode's answer. Write a message to go on: what waits goes out then too.";
const unseen = (title: string): string =>
  `opencode did something that you did not say yes to, or went past monad's gate: ${title.slice(0, 200)}\nThe opencode that monad was tested with does not do that, so monad ended it. Look at what it did before you go on.`;
const LEFT_RUNNING = "A command of opencode's took longer than its limit, and monad ended it and opencode. Your next message starts opencode again.";
const ONLY_THESE = "monad gives opencode only text and pictures. A file or a link in a message would be read without a question. Name the file in the text, and opencode reads it itself.";
const TOO_LARGE =
  "opencode said more at once than monad takes, which is 32 MB. The change of a large file does that: opencode shows it with the whole text of before and of after. What it did until then is done. Your next message starts it again.";
const SHORTEN_ALONE =
  "opencode takes a message that begins with /compact for its command to shorten the conversation, and drops all else in it. So monad did not send it. Send /compact by itself, or begin the message with another word.";

/** How long the start of another session waits for one. It takes about a second. */
const START_LIMIT_MS = 20_000;
/** So many models stand in the sentence for one that is not offered. */
const NAMED = 5;
/** How long a stop waits for opencode to end its answer. It takes a moment, and one that hangs is ended. */
const STOP_LIMIT_MS = 5_000;
/** opencode lets a command go on alone when its time is up. The gate ends it so much earlier, or at half of a shorter time. */
const EARLIER_MS = 2_500;

/** An error with this sentence, as a vendor sends one: monadd hands its message on as it is. */
const saying = (sentence: string): RequestError => new RequestError(INTERNAL, sentence);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): number | undefined => (error instanceof RequestError ? error.code : undefined);

/** Whose model it is, by opencode's name for it: `anthropic/claude-sonnet-4-6`. */
const providerOf = (model: string): string => model.split("/")[0] ?? "";

/** A no to a question of opencode's. */
function no({ options }: RequestPermissionRequest): RequestPermissionResponse {
  const reject = options.find(({ kind }) => kind === "reject_once");
  return { outcome: reject === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: reject.optionId } };
}

/** The kind of the choice that an answer names. */
const chosen = ({ options }: RequestPermissionRequest, { outcome }: RequestPermissionResponse): string | undefined =>
  outcome.outcome === "selected" ? options.find(({ optionId }) => optionId === outcome.optionId)?.kind : undefined;

/**
 * One start in this home after the other, also of another program of monad's: opencode makes its database with the first one, and two
 * at once break it for one of them. The turn is a lock of SQLite's, which goes with the program that has it. A start that hangs
 * holds the others up only for so long.
 */
async function inTurn<T>(home: string, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  const turn = new Database(join(home, "starting"));
  try {
    for (const end = performance.now() + START_LIMIT_MS; !takes(turn) && performance.now() < end; ) {
      await Bun.sleep(20);
      signal.throwIfAborted();
    }
    return await start();
  } finally {
    turn.close();
  }
}

function takes(turn: Database): boolean {
  try {
    turn.run("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "SQLITE_BUSY") {
      throw error;
    }
    return false;
  }
}

/** Whether opencode would take a message for its command `/compact` and drop what else is in it. It reads the texts as one, without the blanks around them. */
function losesWords(prompt: PromptRequest["prompt"]): boolean {
  const text = prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  return /^\/compact(?!\S)/.test(text) && (text !== "/compact" || prompt.some(({ type }) => type !== "text"));
}

/**
 * BackendFactory for sessions with opencode (decision record 0021): the pinned opencode with monad's gate in place of its shell,
 * one for each session, with the conversation that it had. It gets no message before it has passed monad's trial in the same
 * process. A session that cannot start says why, and its message waits.
 */
export function createOpencodeBackend(options: OpencodeBackendOptions = {}): BackendFactory {
  return async (record, hooks, signal) => {
    const { stderr, ...rest } = options;
    if (!existsSync(record.cwd)) {
      throw new BackendSetupError(`the folder of the session is not there: ${record.cwd}`, "The folder of this session is not there any more");
    }
    const allowed = [...OPENCODE_PROVIDERS, ...Object.keys(options.testProviders ?? {})];
    let start: OpencodeStart | undefined;
    let acp: AcpClientBackend | undefined;
    let backend: OpencodeBackend | undefined;
    /** What opencode says before the session has it. */
    const heard: Heard = { updates: [], questions: [] };
    try {
      const ready = await prepareOpencodeStart({ ...rest, cwd: record.cwd, trust: record.trust, signal });
      start = ready;
      let offered: string[] = [];
      const ours: BackendHooks = {
        ...hooks,
        onUpdate: (params) => void (backend === undefined ? heard.updates.push(params.update) : backend.update(params)),
        requestPermission: async (params, signal) => {
          if (backend !== undefined) {
            return await backend.question(params, signal);
          }
          heard.questions.push(params);
          return no(params);
        },
        setAgentSessionId: (id) => void (backend !== undefined && hooks.setAgentSessionId(id)),
        noteOffer: ({ models: all }) => {
          const models = all.filter(({ id }) => allowed.includes(providerOf(id)));
          offered = models.map(({ id }) => id);
          if (backend !== undefined) {
            hooks.noteOffer?.({ models });
          }
        },
      };
      acp = await inTurn(opencodeHome(options.env), signal, () =>
        AcpClientBackend.start({
          harness: HARNESS,
          command: ready.command,
          cwd: ready.folder,
          startIn: ready.startIn,
          env: ready.env,
          monadSessionId: record.id,
          hooks: ours,
          clientInfo: CLIENT,
          stderr,
          sessionMeta: {},
          signal,
        }),
      );
      const server = await serverOf(acp.pid, ready.command);
      await tryOpencode({ acp, model: ready.trial, commands: ready.commands, bait: ready.bait, heard });
      backend = new OpencodeBackend(acp, server, ready, hooks, allowed, () => offered);
      await converse(acp, record.agentSessionId, hooks);
      acp.noteOffer();
      if (offered.length === 0) {
        throw new BackendSetupError(SIGN_IN, SIGN_IN);
      }
      await backend.begin({ model: record.model, effort: record.effort });
      return backend;
    } catch (error) {
      await (backend ?? acp)?.close().catch(() => {});
      start?.dispose();
      if (signal.aborted || error instanceof SessionOptionError || error instanceof BackendSetupError) {
        throw error;
      }
      if (error instanceof GateError) {
        throw new BackendSetupError(error.message, forAnyone(error.message));
      }
      throw codeOf(error) === NOT_SIGNED_IN ? new BackendSetupError(SIGN_IN, SIGN_IN) : new BackendSetupError(messageOf(error), "opencode did not start");
    }
  };
}

/** A sentence for the log, which phones read: without a stop at its end, and without the folders of this computer. */
const forAnyone = (sentence: string): string => sentence.replace(/, in \/.*?(?=[.,] |$)/g, "").replace(/\.$/, "");

/** Goes on with a conversation, or begins one. One is given up only when opencode does not have it any more, and the log says so. */
async function converse(acp: AcpClientBackend, known: string | undefined, hooks: BackendHooks): Promise<void> {
  if (known !== undefined) {
    try {
      await acp.loadSession(known);
      return;
    } catch (error) {
      if (codeOf(error) !== NOT_THERE) {
        throw error;
      }
    }
  }
  await acp.newSession();
  if (known !== undefined) {
    hooks.onError({ message: "opencode does not have this conversation any more, so it does not know what was said before. A new one begins here.", agentSessionId: known });
  }
}

type Wanted = Pick<RunOptions, "model" | "effort">;

class OpencodeBackend implements SessionBackend {
  private readonly calls: OpencodeCalls;
  private closing?: Promise<void>;
  private wanted: Wanted = {};
  /** A person stopped the answer that runs. */
  private stopped = false;
  private answering = false;
  /** The answer that runs got a no from a person. */
  private refused = false;
  /** Why this opencode ends when its answer has, if it does. */
  private last: string | undefined;
  /** What the log says last of tries that opencode makes again. */
  private retry: string | undefined;
  /** The calls of this answer that got a yes, monad's own for a read among them, by their ids. A command's is there until the gate took it. */
  private readonly yes = new Map<string, Allowed | undefined>();
  /** The tool and the title of each call of this answer. */
  private readonly titles = new Map<string, { tool: string; title: string }>();
  /** How many commands of this answer opencode did not ask about. Each of them has to end at the gate. */
  private unasked = 0;

  constructor(
    private readonly acp: AcpClientBackend,
    private readonly server: number | undefined,
    private readonly start: OpencodeStart,
    private readonly hooks: BackendHooks,
    private readonly providers: string[],
    /** The models that it offers now, of those that monad lets it use. */
    private readonly offered: () => string[],
  ) {
    this.calls = new OpencodeCalls(start.folder);
  }

  /** Also where it still runs and may not go on: the next message starts it anew then. */
  get ended(): boolean {
    return this.isOver || this.start.strange() !== undefined;
  }

  private get isOver(): boolean {
    return this.closing !== undefined || this.acp.ended;
  }

  /** The options of a session as it starts: one that opencode does not offer ends the start. */
  async begin(options: Wanted): Promise<void> {
    this.wanted = options;
    this.mayRunOn(options);
    await this.acp.applyOptions(options);
  }

  useOptions(options: RunOptions): void {
    this.wanted = options;
    this.acp.useOptions(options);
  }

  /** opencode offers only what its settings let it, and monad's own two of the trial, which are for no session. */
  private mayRunOn({ model }: Wanted): void {
    const offered = this.offered();
    if (model === undefined || offered.includes(model)) {
      return;
    }
    if (!this.providers.includes(providerOf(model))) {
      throw new SessionOptionError("model", `monad does not let opencode use the model "${model}"`);
    }
    // One provider can have hundreds, and a phone reads this too.
    const near = offered.filter((id) => providerOf(id) === providerOf(model));
    const names = near.length > 0 ? near : offered;
    const more = names.length > NAMED ? ` and ${names.length - NAMED} more` : "";
    throw new SessionOptionError("model", `opencode does not offer the model "${model}" (offered: ${names.slice(0, NAMED).join(", ")}${more})`);
  }

  update(params: Parameters<BackendHooks["onUpdate"]>[0]): void {
    const { update } = params;
    if (update.sessionUpdate === "tool_call") {
      this.titles.set(update.toolCallId, { tool: update.name ?? "", title: update.title });
    } else if (update.sessionUpdate === "tool_call_update" && update.title) {
      this.titles.set(update.toolCallId, { tool: this.titles.get(update.toolCallId)?.tool ?? "", title: update.title });
    }
    if (update.sessionUpdate === "tool_call_update" && update.status === "completed") {
      const { metadata } = (update.rawOutput ?? {}) as { metadata?: { status?: unknown } };
      if (this.isUnseen(update.toolCallId)) {
        this.last = unseen(this.titles.get(update.toolCallId)?.title ?? "");
        this.end();
      } else if (metadata?.status === "running") {
        // Its end would wake the model, with no message of a person's.
        this.last ??= LEFT_RUNNING;
      }
    }
    const { message } = ((update._meta?.["opencode/retry"] ?? {}) as { error?: { message?: unknown } }).error ?? {};
    if (typeof message === "string" && message !== this.retry) {
      this.retry = message;
      this.hooks.onError({ message: `The model did not answer, and opencode tries again: ${message.slice(0, 500)}` });
    }
    this.hooks.onUpdate(this.calls.update(params));
  }

  /**
   * Whether opencode did a call without a yes, or without the gate. That is after the fact, and nothing should ever come to it:
   * it says so where opencode changed, or where the gate was gone for a moment.
   */
  private isUnseen(id: string): boolean {
    if (this.yes.has(id)) {
      return this.yes.get(id)?.isUsed === false;
    }
    this.unasked += 1;
    return this.titles.get(id)?.tool !== "shell" || this.start.commands.turnedAway < this.unasked;
  }

  /** Answers a question of opencode's, with a person where one has to say yes. Outside an answer nothing gets one. */
  async question(params: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse> {
    const yes = params.options.find(({ kind }) => kind === "allow_once");
    if (!this.takesAnswers || yes === undefined) {
      return no(params);
    }
    for (let decision: Decision | undefined = this.calls.decide(params); ; ) {
      if ("refuse" in decision) {
        this.hooks.onError({ message: decision.refuse });
        return no(params);
      }
      if ("pass" in decision) {
        this.yes.set(params.toolCall.toolCallId, undefined);
        return { outcome: { outcome: "selected", optionId: yes.optionId } };
      }
      const answer = await this.hooks.requestPermission(decision.ask, signal);
      if (chosen(params, answer) !== "allow_once") {
        this.refused = true;
        return answer;
      }
      if (!this.takesAnswers) {
        return no(params);
      }
      const strange = this.start.strange();
      if (strange !== undefined) {
        this.last = strange;
        this.end();
        return no(params);
      }
      const now = this.calls.answered(params, decision);
      if (now === undefined) {
        this.yes.set(params.toolCall.toolCallId, decision.runs && this.letRun(decision.runs));
        return answer;
      }
      decision = now;
    }
  }

  /** Whether a yes counts now: an answer runs that nobody stopped. */
  private get takesAnswers(): boolean {
    return this.answering && !this.stopped && !this.isOver;
  }

  private letRun({ command, folder, timeoutMs }: Command): Allowed {
    return this.start.commands.allow({ command, folder, limitMs: timeoutMs - Math.min(EARLIER_MS, timeoutMs / 2) });
  }

  async prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    if (params.prompt.some((block) => !(block.type === "text" || (block.type === "image" && block.data !== "" && (block.uri ?? "") === "")))) {
      throw saying(ONLY_THESE);
    }
    if (losesWords(params.prompt)) {
      throw saying(SHORTEN_ALONE);
    }
    this.mayRunOn(this.wanted);
    if (this.wanted.model === undefined) {
      throw new BackendSetupError(NO_MODEL, NO_MODEL, "model");
    }
    let isSent = false;
    let kept: unknown;
    this.calls.begin();
    this.yes.clear();
    this.titles.clear();
    this.unasked = 0;
    this.start.commands.turnedAway = 0;
    [this.answering, this.stopped, this.refused, this.last, this.retry] = [true, false, false, undefined, undefined];
    try {
      const response = await this.acp.prompt(params, () => {
        try {
          this.last = this.start.strange();
          if (this.last !== undefined) {
            throw new BackendSetupError(this.last, forAnyone(this.last));
          }
          beforeSend();
        } catch (error) {
          kept = error;
          throw error;
        }
        isSent = true;
      });
      if (response.stopReason === "cancelled" && !this.stopped && this.refused) {
        this.hooks.onError({ message: NO_ENDS_IT });
      }
      return response;
    } catch (error) {
      if (isSent && this.stopped) {
        return { stopReason: "cancelled" };
      }
      throw error === kept ? error : this.failed(error, isSent);
    } finally {
      this.answering = false;
      this.last ??= isSent && this.closing === undefined ? this.start.strange() : undefined;
      if (this.last !== undefined) {
        if (isSent) {
          this.hooks.onError({ message: this.last });
        }
        // opencode first: it would tell the model of a command that ends.
        this.end();
      } else {
        this.start.commands.end();
      }
    }
  }

  /** opencode ends the command that runs, and its answer. */
  async cancel(): Promise<void> {
    if (!this.answering) {
      return;
    }
    this.stopped = true;
    const limit = setTimeout(() => {
      if (this.answering && this.stopped) {
        this.end();
      }
    }, STOP_LIMIT_MS);
    limit.unref?.();
    await this.acp.cancel();
  }

  close(): Promise<void> {
    this.closing ??= this.acp
      .close()
      .then(() => endServer(this.server, this.start.command))
      .finally(() => this.start.dispose());
    return this.closing;
  }

  private end(): void {
    this.close().catch((error) => console.error(`monadd: ending opencode failed: ${messageOf(error)}`));
  }

  /** Why an answer failed, for the log and for whoever sent the message. One that opencode never had waits, and the engine keeps it for that. */
  private failed(error: unknown, isSent: boolean): unknown {
    const code = codeOf(error);
    const isGone = this.isOver || (code === undefined && !(error instanceof SessionOptionError));
    if (!isGone && !isSent) {
      return error;
    }
    if (isGone) {
      this.end();
      if (!isSent) {
        return new BackendSetupError(messageOf(error), ENDED_BEFORE);
      }
      console.error(`monadd: opencode ended in the middle of an answer: ${this.last ?? messageOf(error)}`);
      return saying(error instanceof MessageTooLargeError ? TOO_LARGE : ENDED);
    }
    if (code === NOT_SIGNED_IN) {
      // A provider that takes the key no more. The next message gets an opencode with the sign-in of then.
      this.end();
      return saying(SIGN_IN);
    }
    if (code === LIMIT_REACHED) {
      return saying(messageOf(error));
    }
    console.error(`monadd: opencode did not finish an answer: ${messageOf(error)} ${JSON.stringify((error as RequestError).data ?? {})}`);
    return saying(FAILED);
  }
}
