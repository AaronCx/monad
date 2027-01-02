import type { BackendHooks } from "@aaroncx/engine";
import type { Attachment, EventRecord } from "@aaroncx/protocol";
import { type FilePart, type FinishReason, InvalidToolInputError, type LanguageModelUsage, type ModelMessage } from "ai";
import { NoSuchToolError, streamText, type ToolModelMessage, type ToolResultPart, type ToolSet } from "ai";
import { z } from "zod";
import { type AcpOutlet, type CallOutcome, TURN_ENDED } from "./acp.ts";
import { withFiles } from "./files.ts";
import { callsApart, cutSaid, type History, type HistoryCall, historyName, messagesFromLog, SAID_LIMIT, stepMessages, wellFormed, wordsAlone } from "./history.ts";
import { CutChatError } from "./lm-studio.ts";
import type { Secrets } from "./output.ts";
import { PICTURE_TOKENS, picturesIn, withoutPicture } from "./pictures.ts";
import { isRefused, isTooLong, isUnreadable, type NativeModel, type Refusal, UNREADABLE_CALL, UNREADABLE_TRIES } from "./provider.ts";
import { NATIVE_TOOLS, type NativeTool, type ToolContext } from "./tools/index.ts";

/** In one step. Every delta is a row in the log, and a server need not honor maxOutputTokens. */
export const STEP_SIZE_LIMIT = 4 * 1024 * 1024;
/** What a call counts for in that besides its arguments: about the size of the rows that start and end it. */
const CALL_SIZE = 1024;
/** What a part counts for besides its text: a row is far larger than a delta of one character. */
export const PART_SIZE = 16;
/** How far SAID_LIMIT may go down. */
const LEAST_SAID = 500;
/** The least a token count is taken to be. A server that cuts a long prompt reports fewer than it got. */
const TOKENS_PER_CHAR = 0.25;
/** The same for a chat that another AI had, before this model counts it: what a character of code, JSON and the output of commands can be. */
const TOKENS_PER_CHAR_OF_OTHERS = 0.4;
/** So often in a row a turn goes on after an answer that was cut before any call (decision record 0011, "After a cut answer"). */
const MOST_CUTS = 3;
/** Begins the answer of a model that had only thought: without a word behind it the server lets it think on. The next word brings its own space. */
const FIRST_WORDS = "Let me";
/** Marks of a chat template: behind the first the server takes the rest of a thought for the answer, and one with the second it refuses. */
const MARKS = /<\/think>|<tool_call>/;

export interface Limits {
  /** Model steps in one turn. */
  maxSteps: number;
  /** Model and tool time of one turn. The wait for a human's answer does not count. */
  wallClockMs: number;
  /** When everything stops, whatever the turn is doing (Date.now() time). */
  deadlineAt?: number;
  /** The wait for a step's first output: the server reads the whole prompt in it. */
  firstChunkMs: number;
  /** The longest silence after that. */
  chunkMs: number;
}

type Ending = "end_turn" | "max_tokens" | "refusal" | "max_steps" | "wall_clock" | "context" | "cancelled";
/** Token counts are null until a step reports usage. */
const NO_TOKENS = {
  /** The first request: the instructions, the tool definitions and the prompts so far. Null if it had no count. */
  firstInputTokens: null as number | null,
  /** Totals. Input includes what came from a cache or was written to one. */
  inputTokens: null as number | null,
  outputTokens: null as number | null,
  cacheTokens: null as number | null,
  cacheWriteTokens: null as number | null,
};
export type TurnStats = typeof NO_TOKENS & {
  steps: number;
  stop: "running" | Ending | "error";
  /** How many answers ended at the output limit before any call, and the totals up to and with the first. Not there until one did. */
  cut?: { answers: number; first: { input: number | null; output: number | null } };
};

/** What every request has beside the chat. */
export interface Kit {
  instructions: string;
  tools: NativeTool<any>[];
  toolSet: ToolSet;
  /** Characters of the instructions and the tool definitions. */
  scaffoldChars: number;
}

/** What one backend keeps for all its turns. */
export interface Agent extends Kit, Pick<NativeModel, "model" | "thinking" | "settings" | "look" | "oneCallEach"> {
  /** What a model gets that has no tools (settings.onlyTalks), in place of the rest. */
  talk: Kit;
  limits: Limits;
  outlet: AcpOutlet;
  secrets: Secrets;
  /** Those of them that are no placeholder: what a request does not hold, whoever said it. */
  keys: Secrets;
  context(toolCallId: string): ToolContext;
  onError: BackendHooks["onError"];
  /** A picture of the chat for a model that sees, or the sentence for one that is not there any more. */
  picture(picture: Attachment): FilePart | string;
  /** The text of a file of the chat with the lines around it, or the sentence for one that is not there any more. */
  file(file: Attachment): string;
  /** What a provider's error may say in the log. */
  errorText(error: unknown): string;
  /** Whether a request can have been refused for what is in it. */
  refusalOf(error: unknown): Refusal | undefined;
  onStats(stats: TurnStats): void;
  /** Every call this backend has made, by monad's id, and those whose output it has elided, by requestId. */
  ownCalls: Set<string>;
  elided: Set<string>;
  /** The most that requests now hold of what the model wrote in one step: SAID_LIMIT or lower. */
  saidLimit: number;
  /** The files that requests do not have now, to make room, by their places in the chat, and the tokens that each was taken for. */
  oldFiles: ReadonlyMap<number, number>;
  /** So many of the chat's oldest pictures are in no request any more, for the same reason. */
  oldPictures: number;
  /** Those that are in none for as long as this backend runs, by their places in the chat: one with them was refused, and one without them was not. */
  refusedPictures: Set<number>;
  /** The same where the server said only that it failed. The next message has them again, and a second time they are refused. */
  doubtedPictures: Set<number>;
  /** Those of the last request that the server began to answer. It has nothing against these, alone or together. */
  takenPictures: Set<number>;
  /** What a picture took at the most, by its place in the chat, once this model has counted it. */
  pictureSizes: Map<number, number>;
  /** As last measured; undefined until then. */
  tokensPerChar?: number;
  /** Whether that is from this model's own count of a request without thinking. No other may end a turn. */
  isCounted?: boolean;
  /** Whether a refusal has taught it: then it is no guess, and what is cut for it stays so. */
  isTaught?: boolean;
  /** Whether what is elided or cut may be so for a number that is not that. After the next count it is whole again. */
  isGuessed?: boolean;
}

interface Call {
  id: string;
  /** Providers repeat theirs, also within one step. */
  providerId: string;
  toolName: string;
  /** Set once the model has finished the call. */
  made?: { toolName: string; input: unknown; invalid?: boolean; error?: unknown };
}

interface Step {
  text: string;
  calls: Call[];
  /** Whether the server had begun an answer, also one of which there is no word yet. */
  hasBegun: boolean;
  /** Whether it thinks before any word, where it had an answer to go on from: that is a new answer, and the server does not go on. */
  isAnother?: boolean;
  usage?: LanguageModelUsage;
  finishReason?: FinishReason;
  failure?: unknown;
  /** Where its text and its thoughts were logged. */
  said: Chunks;
  thoughts: Chunks;
}

type Chunks = ReturnType<AcpOutlet["chunks"]>;

/** An answer that was cut, as the next request has it at its end. The model goes on behind it, and so does the log. */
interface Begun extends Pick<Step, "said" | "thoughts"> {
  message: ModelMessage;
  /** What monad put behind its text. In the log only once the model goes on. */
  words: string;
}

/** What a stream has where the server has not begun an answer. */
export const NO_ANSWER = ["start", "start-step", "ping", "raw", "error", "abort", "finish-step", "finish"];

type TextResult = ToolResultPart & { output: { type: "text" | "error-text"; value: string } };

/** Without the pictures, which are no text: each has a size of its own (Turn.sizeOfPictures). */
const charsOf = (messages: ModelMessage[]) =>
  JSON.stringify(messages.map(({ content }) => (typeof content === "string" ? content : (content as { type: string }[]).filter(({ type }) => type !== "file")))).length;
/** The most tokens of a request, beside the longest answer. */
const roomIn = ({ contextWindow, maxOutputTokens }: Pick<NativeModel["settings"], "contextWindow" | "maxOutputTokens">) => contextWindow - maxOutputTokens;
const toolMessages = (messages: ModelMessage[]) =>
  messages.filter((message): message is ToolModelMessage => message.role === "tool");
const resultsIn = (messages: ToolModelMessage[]) => messages.flatMap(({ content }) => content as TextResult[]);

/** One prompt: model steps, and the calls they ask for one at a time, until something ends it. */
export class Turn {
  private readonly controller = new AbortController();
  private readonly signal = this.controller.signal;
  private readonly stats: TurnStats = { steps: 0, ...NO_TOKENS, stop: "running" };
  private stopped: { ending: Ending; message?: string } | undefined;
  private log: EventRecord[] = [];
  private messages: ModelMessage[] = [];
  /** So many of them are of the log. Behind them are the steps of this turn. */
  private fromLog = 0;
  /** The pictures of the chat, and how many of them are of the message that this turn answers. */
  private pictures: History["pictures"] = [];
  private newPictures = 0;
  /** The text files of the chat (Filled), and how many of them the last message brought. */
  private files: number[] = [];
  private newFiles = 0;
  /** Whether a request was made in this turn, also one that a server refused. Until then no model has its message. */
  private hasAsked = false;
  /** So many of the chat's oldest pictures this turn leaves out, because the server refused a request with them. */
  private refusedNow = 0;
  /** That request, until there is an answer without them: its pictures, and what the log says then. */
  private refused: { shown: number[]; isSure: boolean; message: string } | undefined;
  /** Tokens of the next request that are in none of these: what the model gets back of its thinking in this turn. */
  private thought = 0;
  /** The most that can be: what the model has thought, or written, since it last got none of its thinking back. */
  private mostThought = 0;
  /** The steps whose server said what they used. */
  private counted = 0;
  /** So many of the last answers ended in a call that nobody can read. */
  private unreadable = 0;
  /** What the next request goes on from, and how often in a row the turn did that. */
  private begun: Begun | undefined;
  private cuts = 0;
  private timeLeft: number;
  private runningSince = 0;
  private timer: Timer | undefined;

  /** `isNext`: the chat is another AI's until the first request goes out (BackendHooks.isNext). */
  constructor(private readonly agent: Agent, private readonly isNext = false) {
    this.timeLeft = agent.limits.wallClockMs;
  }

  /** Whether its first answer is still to come, or the calls that this asked for still run. */
  get inFirstStep(): boolean {
    return this.stats.steps <= 1;
  }

  /** Whether the token counts of the stats are of all its steps. One that was stopped or failed on its way has none. */
  get isCounted(): boolean {
    return this.counted === this.stats.steps;
  }

  /** Stops the model, a running tool and any wait for an answer. The first reason counts. */
  abort(ending: Ending, message?: string): void {
    this.stopped ??= { ending, message };
    this.controller.abort();
  }

  /** Throws on a provider error; every other ending is in the stats. */
  async run(log: EventRecord[]): Promise<TurnStats> {
    const { agent, stats } = this;
    const { deadlineAt } = agent.limits;
    const expire = () => this.abort("wall_clock", "the run reached its deadline");
    const deadline = deadlineAt && setTimeout(expire, deadlineAt - Date.now());
    this.clock(true);
    try {
      await this.look(); // It says what kind of a chat the model can have.
      this.log = log;
      const unreadable = this.load();
      if (unreadable > 0) {
        agent.onError({ message: `${unreadable} stored events could not be read; the model does not see them` });
      }
      while (stats.stop === "running") {
        stats.stop = this.ending() ?? (await this.step()) ?? "running";
        agent.onStats({ ...stats });
      }
      return stats;
    } catch (error) {
      agent.onStats({ ...stats, stop: "error" });
      throw error;
    } finally {
      clearTimeout(deadline);
      this.clock(false);
    }
  }

  private get kit(): Kit {
    const { agent } = this;
    return agent.settings.onlyTalks ? agent.talk : agent;
  }

  /** The look at the server before a turn. A stop ends it, and then the turn as any other wait. */
  private async look(): Promise<void> {
    const { agent, signal } = this;
    try {
      agent.settings = (await agent.look?.(signal)) ?? agent.settings;
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }

  /** The wall clock: runs, except while a human is being asked. */
  private clock(run: boolean): void {
    clearTimeout(this.timer);
    if (run) {
      const minutes = Math.round(this.agent.limits.wallClockMs / 60_000);
      const message = `the turn stopped at its wall-clock limit (${minutes} minutes of model and tool time)`;
      this.runningSince = Date.now();
      this.timer = setTimeout(() => this.abort("wall_clock", message), this.timeLeft);
    } else {
      this.timeLeft -= Date.now() - this.runningSince;
    }
  }

  /** The messages of the log, with what was cut only for a guess whole again, and how many events of it could not be read. */
  private load(): number {
    const { agent } = this;
    if (agent.isGuessed && (agent.isCounted || this.refusedNow > 0)) {
      Object.assign(agent, { elided: new Set(), saidLimit: SAID_LIMIT, oldFiles: new Map(), oldPictures: 0, isGuessed: !agent.isCounted });
    }
    return this.build();
  }

  /** Makes the messages of the log, without what is left out now, in front of the steps of this turn. */
  private build(): number {
    const { agent } = this;
    const refused = (at: number) => at < this.refusedNow || agent.refusedPictures.has(at);
    const { ownCalls, elided, saidLimit, tokensPerChar, keys, oneCallEach } = agent;
    const seen = agent.settings.seesPictures ? { leftOut: agent.oldPictures, refused, read: agent.picture } : undefined;
    const { log, files, newFiles } = withFiles(this.log, agent.oldFiles, agent.file);
    const { messages, pictures, newPictures, measured, unreadable } = messagesFromLog(log, ownCalls, saidLimit, keys, seen);
    Object.assign(this, { pictures, newPictures, files, newFiles });
    const said = agent.settings.onlyTalks ? wordsAlone(messages) : oneCallEach ? callsApart(messages) : messages;
    this.messages = [...said, ...this.messages.slice(this.fromLog)];
    this.fromLog = said.length;
    resultsIn(toolMessages(messages)).filter(({ toolCallId }) => elided.has(toolCallId)).forEach(elide);
    // Once this backend has its own count it keeps that: the log does not say what was cut from the messages, nor how
    // much of its count was thinking.
    if (measured !== undefined && tokensPerChar === undefined) {
      // For the thinking in it, it is taken for a token a character at the most: text has hardly more.
      const read = messages.slice(0, measured.messages);
      this.learn(Math.min(1, (measured.tokens - PICTURE_TOKENS * picturesIn(read)) / this.charsIn(read)), false);
      agent.isGuessed = true;
    }
    return unreadable;
  }

  private learn(tokensPerChar: number, isCounted: boolean, isTaught = false): void {
    Object.assign(this.agent, { tokensPerChar: Math.max(TOKENS_PER_CHAR, tokensPerChar), isCounted, isTaught });
  }

  /** The most tokens of a request. */
  private get budget(): number {
    return roomIn(this.agent.settings);
  }

  /** The pictures of the next request, by their places in the chat. */
  private get shown(): number[] {
    return this.pictures.flatMap((part, at) => (part === undefined || at < this.agent.oldPictures ? [] : [at]));
  }

  /** Whether one of them was in no count of this model yet. */
  private get hasUncounted(): boolean {
    return this.shown.some((at) => !this.agent.pictureSizes.has(at));
  }

  /** What they are taken for. */
  private sizeOfPictures(): number {
    return this.shown.reduce((sum, at) => sum + (this.agent.pictureSizes.get(at) ?? PICTURE_TOKENS), 0);
  }

  /** Characters of a request with these messages. */
  private charsIn(messages: ModelMessage[]): number {
    return this.kit.scaffoldChars + charsOf(messages);
  }

  /** Why no further step may start, if so. A limit is also named in the log. */
  private ending(): Ending | undefined {
    const { limits, onError } = this.agent;
    const { steps } = this.stats;
    if (steps >= limits.maxSteps) {
      this.abort("max_steps", `the turn stopped after ${steps} model steps (the step limit)`);
    }
    const { oldFiles } = this.agent;
    // What goes on is the same request, and there is room (goOn).
    const tokens = this.stopped || this.begun ? 0 : Math.max(this.shrink(this.budget), this.leastForOthers());
    if (tokens > this.budget) {
      let message = `the conversation no longer fits in the model's context window (${tokens} tokens)`;
      if (!this.hasAsked) {
        this.agent.oldFiles = oldFiles; // The chat goes on without it, so no file went for it.
      }
      if (this.newFiles > 0) {
        message = this.hasAsked ? `${message}. The next message goes without the files of this one if there is still no room for them` : this.withoutRoom(tokens);
      }
      this.abort("context", message);
    }
    if (this.stopped?.message !== undefined) {
      onError({ message: this.stopped.message });
    }
    return this.stopped?.ending;
  }

  /**
   * What a chat that is another AI's still counts for at the least, so that the next one of the person's list gets it where there is hardly
   * room for it here. This model's own count comes only with the chat, which it then has. And the record of what was before never gets
   * shorter, so every turn could end with its first request.
   */
  private leastForOthers(): number {
    return this.isNext && !this.hasAsked ? Math.ceil(TOKENS_PER_CHAR_OF_OTHERS * this.charsIn(this.messages)) : 0;
  }

  /** Why a message that brings files is not sent. No other model is named where this one could have the room: monad would ask for no more of that one either. */
  private withoutRoom(tokens: number): string {
    const { whole } = this.agent.settings;
    const shown = (count: number) => count.toLocaleString("en-US");
    const more =
      whole && tokens <= roomIn(whole)
        ? `give this model more room with its contextWindow in providers.json on the computer: it can hold ${shown(whole.size)}`
        : "choose a model with more room";
    return `This message was not sent. With it the chat needs about ${shown(tokens)} tokens, and there is room for ${shown(this.budget)} beside an answer. Send it again with a part of its files, or ${more}`;
  }

  /**
   * The size of the next request in tokens, an estimate. Near the budget the model's thinking of this turn goes
   * first, since any change of the messages ends it too. Then the oldest tool outputs are cut to a line each, well
   * below it, because every such change makes the server read the prompt anew. If that is not enough, the pictures of
   * earlier messages go, the oldest first, then their files (weighFiles), or one that is too long would end the chat, and
   * then what the model wrote is cut, or one answer that ran away would end the session. The last two outputs go only when the
   * turn would end without that, and only if the person has written since they came. A count that is not this model's own can be far too high, so it shortens, and what is returned is
   * the least size there can be. Its own count of an earlier turn can be too, where the person sent another kind of text
   * since, and so can one that had thinking in it. Only a request that is sent corrects them. What a picture takes no
   * count says, and it can be far less than it is taken for: so pictures shorten, and none of them ends a turn.
   */
  private shrink(budget: number): number {
    const { agent } = this;
    const { elided, tokensPerChar = TOKENS_PER_CHAR } = agent;
    const words = (perChar = tokensPerChar) => Math.ceil(perChar * this.charsIn(this.messages)) + this.thought;
    const size = () => words() + this.sizeOfPictures();
    const shorten = (old: ToolModelMessage[]) => {
      for (const result of resultsIn(old).filter(({ toolCallId }) => !elided.has(toolCallId))) {
        if (size() <= 0.6 * budget) {
          break;
        }
        elide(result);
        elided.add(result.toolCallId);
      }
    };
    if (this.thought > 0 && size() > 0.9 * budget) {
      agent.thinking?.drop();
      this.thought = 0;
    }
    if (size() > 0.9 * budget) {
      agent.isGuessed ||= !agent.isTaught && (agent.thinking?.sent || this.hasUncounted);
      shorten(toolMessages(this.messages).slice(0, -2));
    }
    while (size() > budget && agent.oldPictures < this.pictures.length - this.newPictures) {
      this.messages = withoutPicture(this.messages, this.pictures[agent.oldPictures]);
      agent.oldPictures += 1;
    }
    const hasOldFiles = this.files.length > this.newFiles;
    if (size() > budget && hasOldFiles) {
      this.weighFiles(budget, size());
    }
    const withSaid = size();
    while (size() > budget && agent.saidLimit > LEAST_SAID) {
      agent.saidLimit /= 2;
      this.messages = this.messages.map((message) => cutSaid(message, agent.saidLimit));
    }
    if (size() > budget) {
      shorten(toolMessages(this.messages.slice(0, this.messages.findLastIndex(({ role }) => role === "user"))));
    }
    if (size() < withSaid && hasOldFiles) {
      this.weighFiles(budget, size()); // There can be room for some again.
    }
    if (agent.isCounted && this.stats.steps === 0 && words() > budget) {
      Object.assign(agent, { isCounted: false, isGuessed: true });
    }
    return words(agent.isCounted ? tokensPerChar : TOKENS_PER_CHAR);
  }

  /**
   * Which files of earlier messages the next request has, now that something has to go: from the newest on, each for which there is room. So
   * the oldest go first, and a small one that went before is back when a long one goes. One that is out counts for no less than when it went:
   * the server can have refused it, or have counted more for it than for what is there now.
   */
  private weighFiles(budget: number, size: number): void {
    const { agent, files, newFiles } = this;
    const { oldFiles, tokensPerChar = TOKENS_PER_CHAR } = agent;
    const tokens = files.slice(0, files.length - newFiles).map((chars, at) => Math.max(tokensPerChar * chars, oldFiles.get(at) ?? 0));
    const out = new Map<number, number>();
    let used = tokens.reduce((rest, each, at) => (oldFiles.has(at) ? rest : rest - each), size);
    for (const [at, each] of [...tokens.entries()].toReversed()) {
      if (used + each <= budget) {
        used += each;
      } else {
        out.set(at, each);
      }
    }
    agent.oldFiles = out;
    this.build();
  }

  /** One model call and the tool calls it asks for. Returns how the turn ends, if it does. */
  private async step(): Promise<Ending | undefined> {
    const { agent, messages, signal, begun } = this;
    const { thinking } = agent;
    this.begun = undefined;
    this.stats.steps += 1;
    this.hasAsked = true;
    const asked = begun ? [...messages, begun.message] : messages;
    const chars = this.charsIn(asked);
    const hasNoOther = this.shown.every((at) => agent.takenPictures.has(at));
    const { text, calls, hasBegun, isAnother, usage, finishReason, failure, said, thoughts } = await this.stream(asked, begun);
    if (begun && !hasBegun && isRefused(failure) && !signal.aborted) {
      agent.errorText(failure); // For monadd's own log.
      this.stats.steps -= 1; // Nothing came of it: the turn ends with the answer that was cut.
      return "max_tokens";
    }
    if (failure === undefined && !signal.aborted) {
      this.answered(); // One without a word is an answer too.
    }
    if (usage?.inputTokens !== undefined) {
      if (!thinking?.sent && !begun) { // The thought in it is thinner than a chat of code and numbers, and no later request has it.
        this.tellApart(usage.inputTokens, chars);
      }
      this.count(usage, usage.inputTokens);
    }
    const isCut = finishReason === "length" && calls.length === 0 && failure === undefined && !signal.aborted;
    if (isCut) {
      const { cut, inputTokens: input, outputTokens: output } = this.stats;
      this.stats.cut = { answers: (cut?.answers ?? 0) + 1, first: cut?.first ?? { input, output } };
    }
    agent.onStats({ ...this.stats }); // Now: the calls can run for minutes.
    const finished: HistoryCall[] = [];
    for (const { id, toolName, made } of calls) {
      const { input, ...result } = await this.finish(id, made, finishReason === "length");
      const name = historyName(NATIVE_TOOLS.get(toolName)?.acpName ?? toolName);
      finished.push({ id, name, input, result });
    }
    if (failure !== undefined && hasBegun && calls.length === 0 && !signal.aborted && this.unreadable < UNREADABLE_TRIES && isUnreadable(failure)) {
      this.unreadable += 1;
      agent.errorText(failure); // For monadd's own log.
      return undefined; // The same request goes out again. Behind these words the model would only go on with them.
    }
    this.unreadable = 0;
    this.cuts = isCut ? this.cuts + 1 : 0;
    this.begun = isCut && !isAnother ? this.goOn(said, thoughts, usage) : undefined;
    if (this.begun) {
      return undefined;
    }
    const step = stepMessages(text, finished, agent.saidLimit);
    if (thinking && usage?.inputTokens !== undefined) {
      this.weigh(usage, thinking.sent, this.charsIn([...messages, ...step.slice(0, 1)]));
    }
    messages.push(...step);
    if (failure !== undefined && !signal.aborted) {
      // After a whole call there is something to go on with: local servers end streams without a finish reason.
      // Arguments that are not JSON, which come as a string, were cut off by the failure.
      if (!calls.some(({ made }) => typeof made?.input === "object")) {
        const refusal = hasNoOther ? undefined : this.mayBeForPictures(failure, hasBegun);
        if (refusal !== undefined) {
          this.leaveOut(failure, refusal, hasBegun);
          if (!hasBegun) {
            this.stats.steps -= 1; // It is made once more.
            return undefined;
          }
          this.answered(); // For the next message. This one has had its answer.
        } else if (isTooLong(failure) && !thinking?.sent) {
          // It was over the budget then, whatever the estimate said, and nobody knows by how much. So the next message
          // finds half of it at the most, if that much can go.
          this.learn(Math.max(agent.tokensPerChar ?? 0, (2 * this.budget) / chars), false, true);
          agent.isGuessed = false;
        }
        throw failure;
      }
      const why = agent.errorText(failure);
      agent.onError({ message: `the model's answer failed after a whole call; the turn goes on: ${isUnreadable(failure) ? UNREADABLE_CALL : why}` });
    }
    if (signal.aborted || (calls.length > 0 && !agent.settings.onlyTalks)) {
      return undefined;
    }
    const endings: Partial<Record<FinishReason, Ending>> = { length: "max_tokens", "content-filter": "refusal" };
    const saysNothing = begun !== undefined && ["", FIRST_WORDS].includes(text.trim()); // Still only the answer that was cut.
    return endings[finishReason ?? "stop"] ?? (saysNothing ? "max_tokens" : "end_turn");
  }

  /**
   * What the model wrote and thought in an answer that was cut, as the beginning of the next one. Undefined where the turn ends with it: the
   * server is not known to go on from there, or there is no room for that and the longest answer. The thought is in no other request.
   */
  private goOn(said: Chunks, thoughts: Chunks, { inputTokens = 0, outputTokens = 0 }: Partial<LanguageModelUsage> = {}): Begun | undefined {
    const { settings, tokensPerChar = TOKENS_PER_CHAR } = this.agent;
    if (!settings.continuesAnswers || this.cuts > MOST_CUTS || MARKS.test(thoughts.text)) {
      return undefined;
    }
    const words = said.text.trim() === "" ? FIRST_WORDS : "";
    const content = [{ type: "reasoning" as const, text: thoughts.text }, { type: "text" as const, text: said.text + words }];
    const message = wellFormed<ModelMessage>({ role: "assistant", content });
    // The next request is the last one and its answer, and the server has counted both. One that counts nothing can say 0.
    const isKnown = inputTokens > 0 && outputTokens > 0;
    const size = isKnown ? inputTokens + outputTokens : Math.ceil(tokensPerChar * this.charsIn([...this.messages, message])) + this.sizeOfPictures();
    return size > this.budget ? undefined : { message, words, said, thoughts };
  }

  /**
   * Whether a request can have failed for its pictures, where it had one that the last answered one had not: so never in a later step of a
   * turn. One that the server had begun to answer was not refused, but LM Studio can have cut the chat, and its count says so only at the end.
   */
  private mayBeForPictures(failure: unknown, hasBegun: boolean): Refusal | undefined {
    return hasBegun ? (isTooLong(failure) ? "sure" : undefined) : this.agent.refusalOf(failure);
  }

  /**
   * Leaves out the pictures of earlier messages, or the new ones too where none of those was there, and has again what was cut for their
   * size. A server refuses every later request with a picture that it cannot read or does not want, and some take only so many in one: the
   * chat would be over. An answer without them says that it was for them. After any other end of the turn the next message has them again.
   */
  private leaveOut(failure: unknown, refusal: Refusal, hasBegun: boolean): void {
    const { agent, pictures, shown } = this;
    const earlier = pictures.length - this.newPictures;
    const areNew = (shown[0] as number) >= earlier;
    const goAll = hasBegun || areNew;
    const which = areNew && this.refusedNow === 0 ? "the new" : goAll && this.newPictures > 0 ? "its" : "the earlier";
    this.refusedNow = goAll ? pictures.length : earlier;
    const message = `The model gets this chat without ${which} pictures, because a request with them was refused: ${agent.errorText(failure)}`;
    this.refused = { shown, isSure: refusal === "sure", message };
    this.load();
  }

  /**
   * The server answers a request. Where the one before was refused, it was for the pictures that this one has not: they stay out, and the
   * log says so. A server that said only that it failed can have been in trouble, so there it takes a second time.
   */
  private answered(): void {
    const { agent, refused, shown } = this;
    const { refusedPictures, doubtedPictures } = agent;
    agent.takenPictures = new Set(shown);
    shown.forEach((at) => doubtedPictures.delete(at));
    if (refused === undefined) {
      return;
    }
    this.refused = undefined;
    for (const at of refused.shown.filter((each) => !shown.includes(each))) {
      (refused.isSure || doubtedPictures.has(at) ? refusedPictures : doubtedPictures).add(at);
    }
    agent.onError({ message: refused.message, notice: true });
  }

  /**
   * Tells the pictures of a request without thinking from its text, in the tokens that the server counted for both. New ones
   * get what is left beside a text as dense as before: no more than they were taken for, unless the text would have more than a
   * token a character then. After that they keep their size. So both together are taken for what the server counted.
   */
  private tellApart(tokens: number, chars: number): void {
    const { agent, shown, hasUncounted } = this;
    const { isCounted, tokensPerChar = TOKENS_PER_CHAR, pictureSizes } = agent;
    const left = tokens - chars * (hasUncounted && isCounted ? tokensPerChar : TOKENS_PER_CHAR);
    const taken = Math.max(0, hasUncounted ? tokens - chars : 0, Math.min(this.sizeOfPictures(), left));
    if (tokens > 0) { // A server that counts nothing can say 0.
      agent.saidLimit = hasUncounted && agent.isGuessed ? SAID_LIMIT : agent.saidLimit; // There can be room now for what was cut.
      shown.forEach((at) => pictureSizes.set(at, taken / shown.length));
    }
    this.learn((tokens - taken) / chars, true);
  }

  /**
   * Tells what the model thought from the text, in the tokens of a request and its answer: they have both, and `chars`
   * are of the text alone. It has thought no more than the server says, or than it has written where that says nothing.
   * So the rest is text, also where that is denser than what the turn began with. And it has thought no less than
   * nothing, so the text is not denser than all of it over its length. Pictures are neither.
   */
  private weigh(usage: LanguageModelUsage, wasSent: boolean, chars: number): void {
    const { agent } = this;
    const { inputTokens = 0, outputTokens = 0, outputTokenDetails } = usage;
    const all = Math.max(0, inputTokens + outputTokens - this.sizeOfPictures());
    this.mostThought = (wasSent ? this.mostThought : 0) + (outputTokenDetails.reasoningTokens ?? outputTokens);
    const perChar = Math.min(all / chars, Math.max((all - this.mostThought) / chars, agent.tokensPerChar ?? 0));
    agent.tokensPerChar = Math.max(TOKENS_PER_CHAR, perChar);
    this.thought = Math.max(0, all - Math.ceil(agent.tokensPerChar * chars));
  }

  private count(usage: LanguageModelUsage, inputTokens: number): void {
    const { stats, agent } = this;
    const add = (total: number | null, n: number | undefined) => (n === undefined ? total : (total ?? 0) + n);
    this.counted += inputTokens > 0 && usage.outputTokens !== undefined ? 1 : 0; // A server that counts nothing can say 0 of everything.
    stats.firstInputTokens = stats.steps === 1 ? inputTokens : stats.firstInputTokens;
    stats.inputTokens = add(stats.inputTokens, inputTokens);
    stats.outputTokens = add(stats.outputTokens, usage.outputTokens);
    stats.cacheTokens = add(stats.cacheTokens, usage.inputTokenDetails.cacheReadTokens);
    stats.cacheWriteTokens = add(stats.cacheWriteTokens, usage.inputTokenDetails.cacheWriteTokens);
    const used = inputTokens + (usage.outputTokens ?? 0);
    agent.outlet.send({ sessionUpdate: "usage_update", used, size: agent.settings.contextWindow });
  }

  /** Runs a call, or answers one that cannot run with what is wrong, so the model can try again. */
  private finish(id: string, made: Call["made"], outOfTokens: boolean): Promise<CallOutcome> | CallOutcome {
    const { outlet, tools, secrets, ownCalls, context, settings } = this.agent;
    if (settings.onlyTalks) {
      return outlet.reject(id, "This model only talks, so nothing ran.", made?.input);
    }
    const tool = made && !made.invalid && NATIVE_TOOLS.get(made.toolName);
    if (tool) {
      ownCalls.add(id);
      return outlet.call(tool, made.input, context(id), this.signal, (waiting) => this.clock(!waiting));
    }
    const cutOff = this.signal.aborted ? TURN_ENDED : "The model's tool call was cut off.";
    const why = made ? repairText(made.toolName, made.error, tools, secrets) : cutOff;
    const hint = " Your output hit the token limit in the middle of the call; send smaller pieces.";
    return outlet.reject(id, outOfTokens ? why + hint : why, made?.input);
  }

  /** One model call, logged as it streams. A failure is in the result: what came before it still counts. */
  private async stream(messages: ModelMessage[], begun?: Begun): Promise<Step> {
    const { model, settings, outlet, limits } = this.agent;
    const { instructions, toolSet } = this.kit;
    const messageId = crypto.randomUUID();
    const text = begun?.said ?? outlet.chunks("agent_message_chunk", messageId);
    const thoughts = begun?.thoughts ?? outlet.chunks("agent_thought_chunk", messageId);
    const calls: Call[] = [];
    const callFor = (providerId: string, toolName: string): Call => {
      let call = calls.find((each) => each.providerId === providerId && each.toolName === toolName && !each.made);
      if (!call) {
        text.pause();
        thoughts.pause();
        call = { id: outlet.announce(toolName), providerId, toolName };
        calls.push(call);
      }
      return call;
    };
    /** The provider ids of calls whose arguments have begun to arrive. */
    const argued = new Set<string>();
    const step: Partial<Step> = {};
    const stop = new AbortController();
    const fail = (message: string) => {
      step.failure ??= new Error(message);
      stop.abort();
    };
    // Not the SDK's own timeouts: they start at the response headers, which a server may send with its
    // first token, and they end the stream without an error.
    let silence: Timer | undefined;
    const allow = (ms: number) => {
      clearTimeout(silence);
      silence = setTimeout(() => fail(`the model server sent nothing for ${ms / 1000} s`), ms);
    };
    let size = 0;
    let repeated = 0;
    allow(limits.firstChunkMs);
    try {
      const { stream } = streamText({
        model,
        instructions,
        messages,
        tools: toolSet,
        abortSignal: AbortSignal.any([this.signal, stop.signal]),
        maxRetries: 2,
        maxOutputTokens: settings.maxOutputTokens,
        providerOptions: settings.providerOptions,
        onWarning: ({ warnings }) => console.error(`monad native: warning: ${JSON.stringify(warnings, unquoted)}`),
        onError: () => {}, // It is also a part of the stream.
      });
      for await (const part of stream) {
        if (part.type !== "start" && part.type !== "start-step") {
          allow(limits.chunkMs);
        }
        if (!step.hasBegun && !NO_ANSWER.includes(part.type)) {
          step.hasBegun = true;
          this.answered();
          if (begun) {
            step.isAnother = part.type === "reasoning-start";
            text.push(step.isAnother ? "" : begun.words);
            // Where it has tools, llama.cpp sends the line breaks at the end of a begun text once more, two at the most (b13171).
            repeated = (/\n{0,2}$/.exec(text.text) as RegExpExecArray)[0].length;
          }
        }
        const delta = "text" in part ? part.text : "delta" in part ? part.delta : "";
        // A provider may send a call without deltas, or without announcing it.
        const late = part.type === "tool-call" && !argued.has(part.toolCallId) ? JSON.stringify(part.input) : "";
        size += PART_SIZE + delta.length + late.length;
        if (size + calls.length * CALL_SIZE > STEP_SIZE_LIMIT) {
          calls.forEach((call) => Object.assign(call, { made: undefined })); // Nothing of such a step runs.
          fail("the model sent more than 4 MiB in one step; the step was stopped");
          break;
        }
        if (part.type === "text-delta") {
          thoughts.pause();
          const fresh = delta.replace(new RegExp(`^\\n{0,${repeated}}`), "");
          repeated = fresh === "" ? repeated - delta.length : 0;
          text.push(fresh);
        } else if (part.type === "reasoning-delta") {
          text.pause();
          thoughts.push(delta);
        } else if (part.type === "tool-input-start") {
          callFor(part.id, part.toolName);
        } else if (part.type === "tool-input-delta" && delta !== "") {
          argued.add(part.id);
        } else if (part.type === "tool-call") {
          callFor(part.toolCallId, part.toolName).made = part;
        } else if (part.type === "finish-step") {
          step.usage = part.usage;
          step.finishReason = part.finishReason;
        } else if (part.type === "error") {
          step.failure ??= part.error;
        }
      }
      if (step.finishReason === "interrupted") {
        fail("the model's answer was cut off before it was complete");
      }
    } catch (error) {
      step.failure ??= error;
    }
    clearTimeout(silence);
    if (step.failure !== undefined) {
      // The SDK makes {} of no arguments, and a failure right after a call's name leaves none: it was cut off.
      const isBare = (call: Call) => !argued.has(call.providerId) && Object.keys(call.made?.input ?? {}).length === 0;
      calls.filter(isBare).forEach((call) => Object.assign(call, { made: undefined }));
    }
    if (step.failure instanceof CutChatError) {
      calls.forEach((call) => Object.assign(call, { made: undefined })); // They are of another chat than this one.
    }
    text.end();
    thoughts.end();
    return { ...step, text: text.text, calls, hasBegun: step.hasBegun === true, said: text, thoughts };
  }
}

/** For JSON.stringify: a warning of the SDK can quote a whole part of the request, sealed thinking included. */
const unquoted = (_: string, value: unknown) => (typeof value === "string" ? value.split("{", 1)[0] : value);

/** Cuts an old tool output to one line, unless that would not make it shorter. */
function elide(result: TextResult): void {
  const { value } = result.output;
  const start = [...(value.split("\n", 1)[0] as string)].slice(0, 100).join("");
  const line = `[output elided to save context: ${result.toolName}, ${value.length} characters; it began: ${start}]`;
  result.output = { ...result.output, value: line.length < value.length ? line : value };
}

/** What the model is told about a call that names no tool or whose arguments do not fit. Scrubbed before it is cut. */
function repairText(toolName: string, error: unknown, tools: NativeTool<any>[], secrets: Secrets): string {
  if (NoSuchToolError.isInstance(error)) {
    const names = tools.map(({ modelName }) => modelName).join(", ");
    return `There is no tool named "${secrets.scrub(toolName).slice(0, 64)}". Available tools: ${names}.`;
  }
  // The SDK wraps the reason twice, and its own message starts with everything the model sent.
  const wrapped = InvalidToolInputError.isInstance(error) ? (error.cause as Error).cause : undefined;
  // The engine quotes a name it did not expect, and cuts a long one, which can leave part of a key.
  const other = String(wrapped ?? error).replace(/ "[^"]*\.\.\."$/, "");
  const reason = wrapped instanceof z.ZodError ? z.prettifyError(wrapped) : other;
  return `Invalid arguments for ${toolName}: ${secrets.scrub(reason).slice(0, 1000)}\nCall it again with arguments that match the schema.`;
}
