import { existsSync } from "node:fs";
import { MessageTooLargeError, type PromptRequest, type PromptResponse, RequestError, type RequestPermissionRequest, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import {
  type BackendFactory,
  type BackendHooks,
  BackendSetupError,
  LimitReachedError,
  modelProvider,
  NEEDS_MODEL,
  type RunOptions,
  type SessionBackend,
  SessionOptionError,
} from "@aaroncx/engine";
import { NO_ENDS_ANSWER_META_KEY } from "@aaroncx/protocol";
import type { AcpClientBackend } from "../acp-client.ts";
import { WRITE_TO_GO_ON } from "../codex/backend.ts";
import { GateError } from "../codex/gate.ts";
import { QUOTA_EXCEEDED } from "../limit.ts";
import { orAPicture } from "../vendor-pictures.ts";
import { type Command, type Decision, OpencodeCalls } from "./calls.ts";
import type { Allowed } from "./commands.ts";
import { asksForModels, nameOf, OPENCODE_PROVIDERS, reason, signInAt } from "./home.ts";
import { startTried } from "./run.ts";
import { signInMark } from "./sign-in.ts";
import { type OpencodeStart, type OpencodeStartOptions, prepareOpencodeStart } from "./start.ts";
import { noteTold } from "./told.ts";
import { type Heard, wholeList } from "./trial.ts";

export interface OpencodeBackendOptions
  extends Pick<OpencodeStartOptions, "env" | "nodeDir" | "passedOn" | "gateProgram" | "machine" | "testProviders" | "proxy"> {
  /** Where opencode's own words for monadd's log go. */
  stderr?: "inherit" | "ignore";
  /** For tests: how long a start may take. */
  startLimitMs?: number;
  /** A provider has other models for this account than were known of it (told.ts): a list from before does not count any more. */
  onTold?: () => void;
}

/** A start takes a second or two, and waits for another one's at most 20 (run.ts). One that takes this long hangs. */
const START_LIMIT_MS = 30_000;

/** ACP's codes for an error of the agent's, for "nobody is signed in" and for "there is no such conversation". */
const INTERNAL = -32603;
const NOT_SIGNED_IN = -32000;
const NOT_THERE = -32602;
/** opencode's name for the error that nobody is there for the model of the chat. */
const NO_ROUTE = "provider.no-route";
/** Its name for the error that its own server is gone. The process that says so ends too, a moment later. */
const NO_SERVER = "ServerUnavailable";
/** What it says of a picture that it cannot read. It looks at each before it takes the message, and has nothing of that one then. */
const NOT_READ = "Invalid params: Image could not be decoded";

const notTaken = (provider: string): string => `${nameOf(provider)} did not take the key or the sign-in that is on the computer. Run there: monad harness login opencode`;
const signedOut = (provider: string): string =>
  `The sign-in with ${nameOf(provider)} was taken back or changed, and this chat's model went with it. On the computer run: monad harness login opencode (it shows with whom you are signed in)`;
const NO_START = "opencode did not start. The reason is in monadd's log on the computer";
const TOO_LATE = "opencode did not answer in time, so monad ended it. For the reason run on the computer: monad harness";
const ENDED = "opencode ended in the middle of its answer. What it did until then is done. Your next message starts it again.";
const ENDED_BEFORE = "opencode ended before it had the message";
const ENDED_AT_ONCE = "opencode ended before anything of its answer came. Your next message starts it again. If it does not know of this one then, send it again.";
const FAILED = "opencode could not finish this answer. The reason is in monadd's log on the computer.";
const PICTURE_NOT_READ = "opencode could not read a picture of this message. Send it without that one.";
const NO_ENDS_IT = "A no ends opencode's answer.";
const unseen = (title: string): string =>
  `opencode did something that you did not say yes to, or went past monad's gate: ${title.slice(0, 200)}\nThe opencode that monad was tested with does not do that, so monad ended it. Look at what it did before you go on.`;
const notAtGate = (title: string): string =>
  `A command of opencode's was not at monad's gate when its time was up: ${title.slice(0, 200)}\nMostly the computer was too busy to start it in that time, and then it did not run. monad ended opencode to be sure. Look at what it did before you go on.`;
const TOOK_LONGER = "A command of opencode's took longer than its limit, and monad ended it and opencode.";
const LEFT_RUNNING = `${TOOK_LONGER} Your next message starts opencode again.`;
const ONLY_THESE = "monad gives opencode only text and pictures. A file or a link in a message would be read without a question. Name the file in the text, and opencode reads it itself.";
const TOO_LARGE =
  "opencode said more at once than monad takes, which is 32 MB. The change of a large file does that: opencode shows it with the whole text of before and of after. What it did until then is done. Your next message starts it again.";
const SHORTEN_ALONE =
  "opencode takes a message that begins with /compact for its command to shorten the conversation, and drops all else in it. So monad did not send it. Send /compact by itself, or begin the message with another word.";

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
/** opencode's own error: one about the session's model has it as its cause. */
const ownOf = (error: unknown): unknown => (error instanceof SessionOptionError ? (error.cause ?? error) : error);
/** opencode's name for an error. */
const nameIn = (error: unknown): unknown => ((ownOf(error) as RequestError | undefined)?.data as { errorName?: unknown } | undefined)?.errorName;

/** A no to a question of opencode's. */
function no({ options }: RequestPermissionRequest): RequestPermissionResponse {
  const reject = options.find(({ kind }) => kind === "reject_once");
  return { outcome: reject === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: reject.optionId } };
}

/** The kind of the choice that an answer names. */
const chosen = ({ options }: RequestPermissionRequest, { outcome }: RequestPermissionResponse): string | undefined =>
  outcome.outcome === "selected" ? options.find(({ optionId }) => optionId === outcome.optionId)?.kind : undefined;

/**
 * Whether a message has opencode's command `/compact` and more beside it. opencode reads the texts as one, without the blanks around them. Where
 * that begins with the command, it drops all else. Behind the text of a phone's file the command is only a word, and nobody would hear of that.
 */
function losesWords(prompt: PromptRequest["prompt"]): boolean {
  const texts = prompt.flatMap((block) => (block.type === "text" ? [block.text] : []));
  const [text, last] = [texts.join("\n").trim(), texts.at(-1)?.trim() ?? ""];
  return [text, last].some((each) => /^\/compact(?!\S)/.test(each)) && (text !== "/compact" || prompt.some(({ type }) => type !== "text"));
}

/**
 * BackendFactory for sessions with opencode (decision record 0021): the pinned opencode with monad's gate in place of its shell,
 * one for each session, with the conversation that it had. It gets no message before it has passed monad's trial in the same
 * process. A session that cannot start says why, and its message waits.
 */
export function createOpencodeBackend(options: OpencodeBackendOptions = {}): BackendFactory {
  return async (record, hooks, stop) => {
    const { stderr, startLimitMs = START_LIMIT_MS, onTold, ...rest } = options;
    if (!existsSync(record.cwd)) {
      throw new BackendSetupError(`the folder of the session is not there: ${record.cwd}`, "The folder of this session is not there any more");
    }
    if (record.model === undefined) {
      throw new BackendSetupError(NEEDS_MODEL, NEEDS_MODEL, "model");
    }
    const provider = modelProvider(record.model);
    if (![...OPENCODE_PROVIDERS, ...Object.keys(options.testProviders ?? {})].includes(provider)) {
      throw new SessionOptionError("model", `monad does not let opencode use the model "${record.model}"`);
    }
    const late = new AbortController();
    const limit = setTimeout(() => late.abort(), startLimitMs);
    const signal = AbortSignal.any([stop, late.signal]);
    let start: OpencodeStart | undefined;
    let backend: OpencodeBackend | undefined;
    const signIns = signInMark(options.env);
    /** What opencode says before the session has it. */
    const heard: Heard = { updates: [], questions: [] };
    try {
      const ready = await prepareOpencodeStart({ ...rest, cwd: record.cwd, trust: record.trust, provider, signal });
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
        // For the session alone: what a list has of them comes from the look at opencode (look.ts), which knows the efforts of each.
        noteOffer: ({ models }) => {
          offered = models.map(({ id }) => id).filter((id) => modelProvider(id) === provider);
          if (asksForModels(provider) && noteTold(provider, offered, signIns, options.env)) {
            onTold?.();
          }
        },
      };
      const acp = await startTried(ready, { env: options.env, id: record.id, hooks: ours, heard, stderr, signal });
      backend = new OpencodeBackend(acp, ready, hooks, provider, () => offered);
      await converse(acp, record.agentSessionId, hooks);
      await wholeList(acp, signal);
      acp.noteOffer();
      if (offered.length === 0) {
        throw new BackendSetupError(signInAt(provider), signInAt(provider));
      }
      await backend.begin({ model: record.model, effort: record.effort });
      return backend;
    } catch (thrown) {
      const error = nameIn(thrown) === NO_SERVER ? ownOf(thrown) : thrown;
      await backend?.close().catch(() => {});
      start?.dispose();
      if (stop.aborted || error instanceof SessionOptionError || error instanceof BackendSetupError) {
        throw error;
      }
      if (late.signal.aborted) {
        throw new BackendSetupError(`opencode did not start within ${startLimitMs / 1000} seconds`, TOO_LATE);
      }
      if (error instanceof GateError) {
        throw reason(error.message);
      }
      throw codeOf(error) === NOT_SIGNED_IN ? new BackendSetupError(signInAt(provider), signInAt(provider)) : new BackendSetupError(messageOf(error), NO_START);
    } finally {
      clearTimeout(limit);
    }
  };
}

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
  /** Ends opencode where a stop does not end its answer in time. It goes with the answer. */
  private stopLimit?: ReturnType<typeof setTimeout>;
  private answering = false;
  /** The answer that runs got a no from a person. */
  private refused = false;
  /** Something of the answer that runs has come, so opencode had the message. A model that thinks in silence had it too. */
  private began = false;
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
    private readonly start: OpencodeStart,
    private readonly hooks: BackendHooks,
    /** Who gets the chat, by opencode's name for them. */
    private readonly provider: string,
    /** The models of that one which it offers now. */
    private readonly offered: () => string[],
  ) {
    this.calls = new OpencodeCalls(start.folder, () => hooks.nothingAsks?.() === true);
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

  /**
   * opencode offers only what its settings let it, and monad's own two of the trial, which are for no session. Of a provider that says
   * itself what an account has, that is the reason.
   */
  private mayRunOn({ model = "" }: Wanted): void {
    const offered = this.offered();
    if (offered.includes(model)) {
      return;
    }
    // One provider can have hundreds, and a phone reads this too.
    const more = offered.length > NAMED ? ` and ${offered.length - NAMED} more` : "";
    const who = asksForModels(this.provider) ? `${nameOf(this.provider)} does not offer your account` : "opencode does not offer";
    const why = `${who} the model "${model}" (offered: ${offered.slice(0, NAMED).join(", ")}${more})`;
    throw new BackendSetupError(why, why, "model");
  }

  update(params: Parameters<BackendHooks["onUpdate"]>[0]): void {
    const { update } = params;
    if (update.sessionUpdate === "tool_call") {
      this.titles.set(update.toolCallId, { tool: update.name ?? "", title: update.title });
    } else if (update.sessionUpdate === "tool_call_update" && update.title) {
      this.titles.set(update.toolCallId, { tool: this.titles.get(update.toolCallId)?.tool ?? "", title: update.title });
    }
    this.began ||= /^(agent_|tool_call)/.test(update.sessionUpdate);
    if (update.sessionUpdate === "tool_call_update" && update.status === "failed") {
      const allowed = this.yes.get(update.toolCallId);
      if (allowed !== undefined) {
        // It never got to the gate. A later command of the same words has a yes and a time of its own.
        this.start.commands.forget(allowed);
      }
      this.yes.delete(update.toolCallId);
    }
    if (update.sessionUpdate === "tool_call_update" && update.status === "completed") {
      const { metadata } = (update.rawOutput ?? {}) as { metadata?: { status?: unknown } };
      const isRunning = metadata?.status === "running";
      if (this.isUnseen(update.toolCallId)) {
        const title = this.titles.get(update.toolCallId)?.title ?? "";
        const isLate = isRunning && this.yes.has(update.toolCallId) && this.start.strange() === undefined;
        this.last = isLate ? notAtGate(title) : unseen(title);
        this.end();
      } else if (isRunning) {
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
        this.hooks.onError({ message: decision.refuse, notice: true });
        return no(params);
      }
      if ("pass" in decision) {
        this.yes.set(params.toolCall.toolCallId, undefined);
        return { outcome: { outcome: "selected", optionId: yes.optionId } };
      }
      const { _meta } = decision.ask;
      const answer = await this.hooks.requestPermission({ ...decision.ask, _meta: { ..._meta, [NO_ENDS_ANSWER_META_KEY]: true } }, signal);
      if (chosen(params, answer) !== "allow_once") {
        this.refused = true;
        return answer;
      }
      if (!this.takesAnswers) {
        return no(params);
      }
      const strange = this.start.strange();
      if (strange !== undefined) {
        this.last = strange.message;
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
    let isSent = false;
    let kept: unknown;
    let why: unknown; // Why the answer failed, if it did.
    this.calls.begin();
    this.yes.clear();
    this.titles.clear();
    this.unasked = 0;
    this.start.commands.turnedAway = 0;
    [this.answering, this.stopped, this.refused, this.began, this.last, this.retry] = [true, false, false, false, undefined, undefined];
    try {
      const response = await this.acp.prompt(params, () => {
        try {
          const strange = this.start.strange();
          if (strange !== undefined) {
            this.last = strange.message;
            throw strange;
          }
          beforeSend();
        } catch (error) {
          kept = error;
          throw error;
        }
        isSent = true;
      });
      if (response.stopReason === "cancelled" && !this.stopped && this.refused) {
        this.hooks.onError({ message: NO_ENDS_IT + (this.hooks.wordsFollow?.() ? "" : WRITE_TO_GO_ON), notice: true });
      }
      return response;
    } catch (error) {
      if (isSent && this.stopped) {
        return { stopReason: "cancelled" };
      }
      why = error === kept ? error : this.failed(error, isSent);
      throw why;
    } finally {
      this.answering = false;
      clearTimeout(this.stopLimit);
      this.stopLimit = undefined;
      this.last ??= isSent && this.closing === undefined ? this.start.strange()?.message : undefined;
      if (this.last !== undefined) {
        if (isSent && this.last === LEFT_RUNNING && why instanceof LimitReachedError) {
          why.leftBehind = { stays: { message: LEFT_RUNNING }, ends: { message: TOOK_LONGER } }; // Another AI can get the next message.
        } else if (isSent) {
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
    this.stopLimit ??= setTimeout(() => this.end(), STOP_LIMIT_MS);
    await this.acp.cancel();
  }

  close(): Promise<void> {
    this.closing ??= this.acp.close().finally(() => this.start.dispose());
    return this.closing;
  }

  private end(): void {
    this.close().catch((error) => console.error(`monadd: ending opencode failed: ${messageOf(error)}`));
  }

  /** Why an answer failed, for the log and for whoever sent the message. One that opencode never had waits, and the engine keeps it for that. */
  private failed(error: unknown, isSent: boolean): unknown {
    const code = codeOf(error);
    const isGone = this.isOver || (code === undefined && !(error instanceof SessionOptionError)) || nameIn(error) === NO_SERVER;
    if (!isGone && !isSent) {
      return error;
    }
    if (isGone) {
      // Before the end, which takes away what monad wrote.
      this.last ??= isSent && this.closing === undefined ? this.start.strange()?.message : undefined;
      this.end();
      if (!isSent) {
        return new BackendSetupError(messageOf(error), ENDED_BEFORE);
      }
      console.error(`monadd: opencode ended in the middle of an answer: ${this.last ?? messageOf(error)}`);
      return saying(error instanceof MessageTooLargeError ? TOO_LARGE : this.began ? ENDED : ENDED_AT_ONCE);
    }
    if (code === NOT_SIGNED_IN || nameIn(error) === NO_ROUTE) {
      // The next message gets an opencode with the sign-in of then.
      this.end();
      return saying((code === NOT_SIGNED_IN ? notTaken : signedOut)(this.provider));
    }
    // With that code the message is the provider's, for a person, be it about money or about a limit.
    const known = code === QUOTA_EXCEEDED ? messageOf(error) : messageOf(error).startsWith(NOT_READ) ? PICTURE_NOT_READ : undefined;
    if (known === undefined) {
      console.error(`monadd: opencode did not finish an answer: ${messageOf(error)} ${JSON.stringify((error as RequestError).data ?? {})}`);
    }
    const sentence = known ?? FAILED + orAPicture(this.hooks, PICTURE_NOT_READ);
    return error instanceof LimitReachedError ? new LimitReachedError(INTERNAL, sentence, undefined, error.until) : saying(sentence);
  }
}
