import { existsSync, realpathSync } from "node:fs";
import { type PromptRequest, type PromptResponse, RequestError } from "@agentclientprotocol/sdk";
import { ENGINE_VERSION } from "@aaroncx/checks";
import { type BackendFactory, type BackendHooks, BackendSetupError, LimitReachedError, type RunOptions, type SessionBackend, SessionOptionError } from "@aaroncx/engine";
import { AcpClientBackend } from "../acp-client.ts";
import { QUOTA_EXCEEDED } from "../limit.ts";
import { orAPicture } from "../vendor-pictures.ts";
import { CodexCalls } from "./calls.ts";
import { GateError, REFUSED } from "./gate.ts";
import { CODEX_HARNESS, effortsHere, SIGN_IN } from "./harness.ts";
import { codexHome, machineFolder } from "./home.ts";
import { type CodexStart, type CodexStartOptions, prepareCodexStart } from "./start.ts";

type Env = Record<string, string | undefined>;

export interface CodexBackendOptions extends Pick<CodexStartOptions, "nodeDir" | "passedOn" | "pair" | "program" | "machine" | "testServer"> {
  /** monad's own environment, of which Codex gets what a vendor's program gets (defaultChildEnv). */
  env?: Env;
  /** Where the words of the adapter and of the gate for monadd's log go. */
  stderr?: "inherit" | "ignore";
  /** How long a start may take. */
  startLimitMs?: number;
}

/** A start takes a second or two. One that takes this long hangs, as with a look (look.ts). */
const START_LIMIT_MS = 30_000;

/** Codex tells its servers this name and its own version. The gate reads the version behind it (record 0019). */
export const CLIENT = { name: "monad", version: ENGINE_VERSION };

/** ACP's codes for an error of the agent's, for "nobody is signed in" and for "there is no such conversation". */
const INTERNAL = -32603;
const NOT_SIGNED_IN = -32000;
const NOT_THERE = -32002;
/** What the adapter hands on of Codex's where a sign-in is there and says nothing of an account, and of a conversation that another Codex has. */
const NO_ACCOUNT = "plan type is required for chatgpt authentication";
const IN_USE = "thread_active_writer";

const HAS_IT = "The Codex that had this conversation last has not ended yet";
const NO_START = "Codex did not start. The reason is in monadd's log on the computer";
const TOO_LATE = "Codex did not answer in time, so monad ended it. For the reason run on the computer: monad harness";
const ENDED_BEFORE = "Codex ended before it had the message";
const ENDED = "Codex ended in the middle of its answer. What it did until then is done, and a command that it started can go on. Your next message starts it again.";
/** All that the adapter says of an answer that failed. It sends Codex's own words before that, as words of the model's. */
const TURN_FAILED = "Codex turn failed.";
const ANSWER_FAILED = "Codex could not finish this answer. What it says about it is above.";
const FAILED = "Codex could not finish this answer. The reason is in monadd's log on the computer.";
const RUNS_ON = "A command that Codex started still runs. It ends when you stop Codex's next answer, after 30 minutes without a message, or with monad daemon stop on the computer. Leaving the terminal does not end it.";
const NOT_ASKED = "monad refused a change of Codex's by itself, without asking you: it names one file twice, or could, and then a text can get lost. Codex was told that you refused.";
const NO_TO_A_CHANGE = "A no to a change ends Codex's answer.";
/** Beside that, where nothing goes out by itself. */
export const WRITE_TO_GO_ON = " Write a message to go on: what waits goes out then too.";

/** What the log says where a conversation is gone and another one begins. `gone` says whose it is and why, without an end. */
export const beginsAnew = (gone: string, hooks: BackendHooks): string =>
  hooks.hearsRecord?.()
    ? `${gone}. A new one begins here, and monad tells it what was said before.`
    : `${gone}, so it does not know what was said before. A new one begins here.`;

/** How long a stop waits for Codex to end its answer. It takes a moment, and one that hangs is ended. */
const STOP_LIMIT_MS = 5_000;

/** An error with this sentence, as a vendor sends one: monadd hands its message on as it is. */
const saying = (sentence: string): RequestError => new RequestError(INTERNAL, sentence);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What an error of the adapter's says beside its message, where Codex's own words are. */
export function aboutOf(error: unknown): { details?: string; reason?: string; message?: string } {
  return error instanceof RequestError && typeof error.data === "object" && error.data !== null ? error.data : {};
}

/** Whether nobody is signed in, as far as Codex can use it. */
export const isSignedOut = (error: unknown): boolean => error instanceof RequestError && (error.code === NOT_SIGNED_IN || aboutOf(error).details === NO_ACCOUNT);

/**
 * BackendFactory for sessions with Codex (decision record 0020): the pinned Codex behind the gate (record 0019), one for each
 * session, with the conversation that it had. No message goes to one of which the gate has not said that it asks. A session that
 * cannot start says why, and its message waits.
 */
export function createCodexBackend(options: CodexBackendOptions = {}): BackendFactory {
  return async (record, hooks, stop) => {
    const { env = process.env, stderr, startLimitMs = START_LIMIT_MS, ...rest } = options;
    /** A sentence of the gate's without the folders in it, which are nobody's business but the computer's. */
    const forAnyone = (sentence: string) =>
      [options.machine ?? machineFolder(env), codexHome(env)].reduce((said, folder) => said.replace(`, in ${folder}`, "").replace(`, ${folder},`, ""), sentence);
    if (!existsSync(record.cwd)) {
      throw new BackendSetupError(`the folder of the session is not there: ${record.cwd}`, "The folder of this session is not there any more");
    }
    const late = new AbortController();
    const limit = setTimeout(() => late.abort(), startLimitMs);
    const signal = AbortSignal.any([stop, late.signal]);
    let start: CodexStart | undefined;
    let acp: AcpClientBackend | undefined;
    /** What a start that takes too long still waits for. For monadd's log. */
    let waitsFor = "git and the start files of the shells";
    /** Why this start ends, as the engine keeps the message for it. The log says the sentence without a stop at its end. */
    const failed = (error: unknown): unknown => {
      if (stop.aborted || error instanceof SessionOptionError || error instanceof BackendSetupError) {
        return error;
      }
      if (late.signal.aborted) {
        return new BackendSetupError(`Codex did not start within ${startLimitMs / 1000} seconds. It still waited for ${waitsFor}`, TOO_LATE);
      }
      const ended = start?.ended() ?? (error instanceof GateError ? error.message : undefined);
      if (ended !== undefined) {
        return new BackendSetupError(ended, forAnyone(ended).replace(/\.$/, ""));
      }
      if (isSignedOut(error)) {
        return new BackendSetupError(SIGN_IN, SIGN_IN);
      }
      const { details, reason } = aboutOf(error);
      const whole = details === undefined ? messageOf(error) : `${messageOf(error)}: ${details}`;
      return new BackendSetupError(whole, reason === IN_USE ? HAS_IT : NO_START);
    };
    try {
      start = await prepareCodexStart({ ...rest, cwd: record.cwd, env, trust: record.trust, signal });
      waitsFor = "the adapter";
      // The gate takes no other name for the folder.
      const folder = realpathSync.native(record.cwd);
      const calls = new CodexCalls(folder, hooks.onUpdate);
      const efforts: ReturnType<typeof effortsHere> = new Map();
      acp = await AcpClientBackend.start({
        harness: CODEX_HARNESS,
        effortOf: (model) => efforts.get(model)?.own,
        command: start.command,
        cwd: folder,
        env: start.env,
        monadSessionId: record.id,
        hooks: {
          ...hooks,
          onUpdate: (params) => {
            const update = calls.update(params);
            if (update !== undefined) {
              hooks.onUpdate(update);
            }
          },
          requestPermission: async (params, signal) => {
            for (let asked = calls.question(params); ; ) {
              const answer = await hooks.requestPermission(asked, signal);
              const again = calls.answered(params, asked, answer);
              if (again === undefined) {
                return answer;
              }
              asked = again;
            }
          },
        },
        clientInfo: CLIENT,
        stderr,
        sessionMeta: {},
        signal,
      });
      waitsFor = record.agentSessionId === undefined ? "a new conversation" : "the conversation that it had";
      const session = await converse(acp, record.agentSessionId, start, hooks);
      start.confirm(session);
      acp.noteOffer();
      for (const [model, its] of effortsHere(env)) {
        efforts.set(model, its);
      }
      waitsFor = "the model";
      await acp.applyOptions({ model: record.model, effort: record.effort });
      return new CodexBackend(acp, start, calls, hooks, forAnyone);
    } catch (error) {
      clearTimeout(limit);
      await acp?.close().catch(() => {});
      const why = failed(error);
      await start?.gone();
      await start?.dispose();
      throw why;
    } finally {
      clearTimeout(limit);
    }
  };
}

/**
 * Goes on with a conversation, or begins one. One is given up only when Codex does not have it any more or cannot open it, and
 * begins another: where it cannot do that either, it is not the conversation's fault. The log says so.
 */
async function converse(acp: AcpClientBackend, known: string | undefined, start: CodexStart, hooks: BackendHooks): Promise<string> {
  if (known === undefined) {
    return await acp.newSession();
  }
  let why = "does not have this conversation any more";
  try {
    await acp.loadSession(known);
    if (start.opened(known) || start.ended() !== undefined) {
      return known;
    }
  } catch (error) {
    if (!(error instanceof RequestError) || ![NOT_THERE, INTERNAL].includes(error.code) || start.ended() !== undefined) {
      throw error;
    }
    if (error.code === INTERNAL) {
      why = "cannot open this conversation any more";
      console.error(`monadd: Codex cannot open the conversation ${known}: ${aboutOf(error).details ?? error.message}`);
    }
  }
  const begun = await acp.newSession();
  hooks.onError({ message: beginsAnew(`Codex ${why}`, hooks), agentSessionId: known });
  return begun;
}

class CodexBackend implements SessionBackend {
  private closing?: Promise<void>;
  /** A person stopped the answer that runs, or whatever goes on after the last one. */
  private stopped = false;
  private answering = false;

  constructor(
    private readonly acp: AcpClientBackend,
    private readonly start: CodexStart,
    private readonly calls: CodexCalls,
    private readonly hooks: BackendHooks,
    private readonly forAnyone: (sentence: string) => string,
  ) {}

  /** Also from the moment that it is being ended, or that the gate or Codex is gone: the adapter runs on then, and helps nobody. */
  get ended(): boolean {
    return this.closing !== undefined || this.acp.ended || this.start.ended() !== undefined || !this.start.isRunning();
  }

  useOptions(options: RunOptions): void {
    this.acp.useOptions(options);
  }

  async prompt(params: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    const [given, refused] = [this.start.given(), this.start.refused()];
    let isSent = false;
    let kept: unknown;
    let why: unknown; // Why the answer failed, if it did.
    this.answering = true;
    this.stopped = false;
    this.calls.begin();
    try {
      const response = await this.acp.prompt(params, () => {
        try {
          beforeSend();
        } catch (error) {
          kept = error;
          throw error;
        }
        const nothingAsks = this.hooks.nothingAsks?.() === true;
        this.start.nothingAsks(nothingAsks);
        this.calls.hasNoSandbox = nothingAsks;
        isSent = true;
      });
      if (response.stopReason === "cancelled" && !this.stopped && this.calls.refusedChange) {
        this.hooks.onError({ message: NO_TO_A_CHANGE + (this.hooks.wordsFollow?.() ? "" : WRITE_TO_GO_ON), notice: true });
      }
      return response;
    } catch (error) {
      if (isSent && this.stopped) {
        return { stopReason: "cancelled" };
      }
      why = error === kept ? error : this.failed(error, isSent, this.start.given() > given);
      throw why;
    } finally {
      this.answering = false;
      if (this.start.refused() > refused) {
        this.hooks.onError({ message: NOT_ASKED, notice: true });
      }
      this.endWhatRuns();
      if (!this.ended && this.calls.leftBehind()) {
        const runsOn = { message: RUNS_ON, notice: true as const };
        if (why instanceof LimitReachedError) {
          why.leftBehind = { stays: runsOn }; // Where another AI goes on, the command ends with Codex.
        } else {
          this.hooks.onError(runsOn);
        }
      }
    }
  }

  /**
   * Codex ends the command that it waits for. One that it does not wait for any more goes on after its answer, and nothing in ACP
   * ends it: then the adapter goes, which ends Codex and all of its commands, and the next message starts it again.
   */
  async cancel(): Promise<void> {
    this.stopped = true;
    if (!this.answering) {
      this.endWhatRuns();
      return;
    }
    const limit = setTimeout(() => {
      if (this.answering && this.stopped) {
        this.end();
      }
    }, STOP_LIMIT_MS);
    limit.unref?.();
    await this.acp.cancel();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.acp.close();
      this.calls.close();
      await this.start.gone();
      await this.start.dispose();
    })();
    return this.closing;
  }

  private endWhatRuns(): void {
    if (this.stopped && this.calls.running) {
      this.end();
    }
  }

  private end(): void {
    this.close().catch((error) => console.error(`monadd: ending Codex failed: ${messageOf(error)}`));
  }

  /**
   * Why an answer failed, for the log and for whoever sent the message. One that Codex never had waits, and the engine keeps it
   * for that. What the gate has reported says which, and not how far monad or the adapter got with it.
   */
  private failed(error: unknown, isSent: boolean, hadIt: boolean): unknown {
    const ended = this.start.ended();
    const code = error instanceof RequestError ? error.code : undefined;
    const isOut = isSignedOut(error);
    const isGone = this.ended || (code === undefined && !(error instanceof SessionOptionError));
    if (!isGone && !isSent) {
      return error;
    }
    if (isGone || isOut) {
      // The adapter goes too, so that the next message gets a start that is looked at, and the sign-in of then.
      this.end();
      const sentence = ended !== undefined ? this.forAnyone(ended) : isOut ? SIGN_IN : hadIt ? ENDED : ENDED_BEFORE;
      if (!hadIt) {
        return new BackendSetupError(ended ?? messageOf(error), sentence.replace(/\.$/, ""));
      }
      console.error(`monadd: Codex ended in the middle of an answer: ${ended ?? messageOf(error)}`);
      return saying(sentence);
    }
    const { details, message } = aboutOf(error);
    // With that code the message is Codex's, for a person, be it about money or about a limit.
    const known = code === QUOTA_EXCEEDED ? messageOf(error) : message === TURN_FAILED ? ANSWER_FAILED + orAPicture(this.hooks) : details === REFUSED ? REFUSED : undefined;
    const whole = `${messageOf(error)} ${JSON.stringify(aboutOf(error))}`;
    if (known === undefined && !hadIt) {
      return new BackendSetupError(whole, "Codex did not take it");
    }
    if (known === undefined) {
      console.error(`monadd: Codex did not finish an answer: ${whole}`);
    }
    const sentence = known ?? FAILED;
    return error instanceof LimitReachedError ? new LimitReachedError(INTERNAL, sentence, undefined, error.until) : saying(sentence);
  }
}
