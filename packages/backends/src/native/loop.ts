import type { BackendHooks } from "@aaroncx/engine";
import type { EventRecord } from "@aaroncx/protocol";
import { type FinishReason, InvalidToolInputError, type LanguageModelUsage, type ModelMessage } from "ai";
import { NoSuchToolError, streamText, type ToolModelMessage, type ToolResultPart, type ToolSet } from "ai";
import { z } from "zod";
import { type AcpOutlet, type CallOutcome, TURN_ENDED } from "./acp.ts";
import { cutSaid, type HistoryCall, historyName, messagesFromLog, stepMessages } from "./history.ts";
import type { Secrets } from "./output.ts";
import type { NativeModel } from "./provider.ts";
import { NATIVE_TOOLS, type NativeTool, type ToolContext } from "./tools/index.ts";

/** In one step. Every delta is a row in the log, and a server need not honor maxOutputTokens. */
const STEP_SIZE_LIMIT = 4 * 1024 * 1024;
/** What a call counts for in that besides its arguments: about the size of the rows that start and end it. */
const CALL_SIZE = 1024;
/** What a part counts for besides its text: a row is far larger than a delta of one character. */
const PART_SIZE = 16;
/** How far SAID_LIMIT may go down. */
const LEAST_SAID = 500;
/** The least a token count is taken to be. A server that cuts a long prompt reports fewer than it got. */
const TOKENS_PER_CHAR = 0.25;
/** How often in a row a turn goes on after an answer that hit the output limit before any call. */
const MAX_CUT_STEPS = 3;
/** What the model is told then. Of its thoughts it gets nothing back, so what it wrote is all it has. */
const GO_ON =
  "[Automatic message: your last answer was cut off at the output limit of one step. Go on from where it stopped, in a smaller step: think briefly, and split long content over several tool calls.]";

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
export type TurnStats = typeof NO_TOKENS & { steps: number; stop: "running" | Ending | "error" };

/** What one backend keeps for all its turns. */
export interface Agent extends Pick<NativeModel, "model" | "settings"> {
  instructions: string;
  tools: NativeTool<any>[];
  toolSet: ToolSet;
  /** Characters of the instructions and the tool definitions, sent with every request. */
  scaffoldChars: number;
  limits: Limits;
  outlet: AcpOutlet;
  secrets: Secrets;
  context(toolCallId: string): ToolContext;
  onError: BackendHooks["onError"];
  /** What a provider's error may say in the log. */
  errorText(error: unknown): string;
  onStats(stats: TurnStats): void;
  /** Every call this backend has made, and those whose output it has elided. */
  ownCalls: Set<string>;
  elided: Set<string>;
  /** The most that requests now hold of what the model wrote in one step: SAID_LIMIT or lower. */
  saidLimit: number;
  /** As last measured; undefined until then. */
  tokensPerChar?: number;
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
  usage?: LanguageModelUsage;
  finishReason?: FinishReason;
  failure?: unknown;
}

type TextResult = ToolResultPart & { output: { type: "text" | "error-text"; value: string } };

const charsOf = (messages: ModelMessage[]) => JSON.stringify(messages.map(({ content }) => content)).length;
const toolMessages = (messages: ModelMessage[]) =>
  messages.filter((message): message is ToolModelMessage => message.role === "tool");
const resultsIn = (messages: ToolModelMessage[]) => messages.flatMap(({ content }) => content as TextResult[]);

/** One prompt: model steps, and the calls they ask for one at a time, until something ends it. */
export class Turn {
  private readonly controller = new AbortController();
  private readonly signal = this.controller.signal;
  private readonly stats: TurnStats = { steps: 0, ...NO_TOKENS, stop: "running" };
  private stopped: { ending: Ending; message?: string } | undefined;
  private messages: ModelMessage[] = [];
  private cutSteps = 0;
  private timeLeft: number;
  private runningSince = 0;
  private timer: Timer | undefined;

  constructor(private readonly agent: Agent) {
    this.timeLeft = agent.limits.wallClockMs;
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
      this.load(log);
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

  private load(log: EventRecord[]): void {
    const { ownCalls, elided, saidLimit, tokensPerChar, onError } = this.agent;
    const { messages, measured, unreadable } = messagesFromLog(log, ownCalls, saidLimit);
    this.messages = messages;
    resultsIn(toolMessages(messages)).filter(({ toolCallId }) => elided.has(toolCallId)).forEach(elide);
    // Once this backend has its own count it keeps that: the log does not say what was cut from the messages.
    if (measured !== undefined && tokensPerChar === undefined) {
      this.measure(measured.tokens, messages.slice(0, measured.messages));
    }
    if (unreadable > 0) {
      onError({ message: `${unreadable} stored events could not be read; the model does not see them` });
    }
  }

  /** Learns how many tokens a character is from what the provider counted. */
  private measure(tokens: number, messages: ModelMessage[]): void {
    this.agent.tokensPerChar = Math.max(TOKENS_PER_CHAR, tokens / (this.agent.scaffoldChars + charsOf(messages)));
  }

  /** Why no further step may start, if so. A limit is also named in the log. */
  private ending(): Ending | undefined {
    const { limits, settings, onError } = this.agent;
    const { steps } = this.stats;
    if (steps >= limits.maxSteps) {
      this.abort("max_steps", `the turn stopped after ${steps} model steps (the step limit)`);
    }
    const budget = settings.contextWindow - settings.maxOutputTokens;
    const tokens = this.stopped ? 0 : this.shrink(budget);
    if (tokens > budget) {
      this.abort("context", `the conversation no longer fits in the model's context window (${tokens} tokens)`);
    }
    if (this.stopped?.message !== undefined) {
      onError({ message: this.stopped.message });
    }
    return this.stopped?.ending;
  }

  /**
   * The size of the next request in tokens, an estimate. Near the budget the oldest tool outputs are first
   * cut to a line each, well below it, because every such change makes the server read the prompt anew. If that
   * is not enough, so is what the model wrote, or one answer that ran away would end the session.
   */
  private shrink(budget: number): number {
    const { agent } = this;
    const { scaffoldChars, elided, tokensPerChar = TOKENS_PER_CHAR } = agent;
    const size = () => Math.ceil(tokensPerChar * (scaffoldChars + charsOf(this.messages)));
    const old = size() > 0.9 * budget ? resultsIn(toolMessages(this.messages).slice(0, -2)) : [];
    for (const result of old.filter(({ toolCallId }) => !elided.has(toolCallId))) {
      if (size() <= 0.6 * budget) {
        break;
      }
      elide(result);
      elided.add(result.toolCallId);
    }
    while (size() > budget && agent.saidLimit > LEAST_SAID) {
      agent.saidLimit /= 2;
      this.messages = this.messages.map((message) => cutSaid(message, agent.saidLimit));
    }
    return size();
  }

  /** One model call and the tool calls it asks for. Returns how the turn ends, if it does. */
  private async step(): Promise<Ending | undefined> {
    const { agent, messages, signal } = this;
    this.stats.steps += 1;
    const { text, calls, usage, finishReason, failure } = await this.stream();
    if (usage?.inputTokens !== undefined) {
      this.measure(usage.inputTokens, messages);
      this.count(usage, usage.inputTokens);
    }
    agent.onStats({ ...this.stats }); // Now: the calls can run for minutes.
    const finished: HistoryCall[] = [];
    for (const { id, toolName, made } of calls) {
      const { input, ...result } = await this.finish(id, made, finishReason === "length");
      const name = historyName(NATIVE_TOOLS.get(toolName)?.acpName ?? toolName);
      finished.push({ id, name, input, result });
    }
    messages.push(...stepMessages(text, finished, agent.saidLimit));
    if (failure !== undefined && !signal.aborted) {
      // After a whole call there is something to go on with: local servers end streams without a finish reason.
      // Arguments that are not JSON, which come as a string, were cut off by the failure.
      if (!calls.some(({ made }) => typeof made?.input === "object")) {
        throw failure;
      }
      const why = agent.errorText(failure);
      agent.onError({ message: `the model's answer failed after a whole call; the turn goes on: ${why}` });
    }
    if (calls.length > 0 || signal.aborted) {
      this.cutSteps = 0;
      return undefined;
    }
    if (finishReason === "length" && this.cutSteps < MAX_CUT_STEPS) {
      this.cutSteps += 1;
      agent.outlet.tell(GO_ON);
      messages.push({ role: "user", content: GO_ON });
      return undefined;
    }
    const endings: Partial<Record<FinishReason, Ending>> = { length: "max_tokens", "content-filter": "refusal" };
    return endings[finishReason ?? "stop"] ?? "end_turn";
  }

  private count(usage: LanguageModelUsage, inputTokens: number): void {
    const { stats, agent } = this;
    const add = (total: number | null, n: number | undefined) => (n === undefined ? total : (total ?? 0) + n);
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
    const { outlet, tools, secrets, ownCalls, context } = this.agent;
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
  private async stream(): Promise<Step> {
    const { model, settings, instructions, toolSet, outlet, limits } = this.agent;
    const messageId = crypto.randomUUID();
    const text = outlet.chunks("agent_message_chunk", messageId);
    const thoughts = outlet.chunks("agent_thought_chunk", messageId);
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
    allow(limits.firstChunkMs);
    try {
      const { stream } = streamText({
        model,
        instructions,
        messages: this.messages,
        tools: toolSet,
        abortSignal: AbortSignal.any([this.signal, stop.signal]),
        maxRetries: 2,
        maxOutputTokens: settings.maxOutputTokens,
        providerOptions: settings.providerOptions,
        onWarning: ({ warnings }) => console.error(`monad native: warning: ${JSON.stringify(warnings)}`),
        onError: () => {}, // It is also a part of the stream.
      });
      for await (const part of stream) {
        if (part.type !== "start" && part.type !== "start-step") {
          allow(limits.chunkMs);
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
          text.push(delta);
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
    text.end();
    thoughts.end();
    return { ...step, text: text.text, calls };
  }
}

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
