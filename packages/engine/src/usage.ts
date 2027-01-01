import type { PromptResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { modelInId, parseBackendId, type SessionId, type TokenCount, type Turn, TurnSchema, type TurnTokens, USAGE_PARTIAL_META_KEY, type UsageEntry } from "@aaroncx/protocol";
import { isClaudeCode } from "./gated-harness.ts";
import type { LoggedEvent, RunOptions } from "./store.ts";

/**
 * What a turn used, as the event that ends it has it (TurnSchema), and what the turns of some days used (decision record 0014,
 * milestone 5). Each harness counts in a way of its own, and only this file knows how. What nobody said is "not known", never 0.
 */

/** The counts of one model as a harness gives them. ACP's PromptResponse.usage has these names; one that is 0 can be absent. */
interface Counts {
  inputTokens?: unknown;
  cachedReadTokens?: unknown;
  cachedWriteTokens?: unknown;
  outputTokens?: unknown;
  thoughtTokens?: unknown;
}
/** ACP has `usage` as unstable, so the SDK's own type does not. */
type Answer = PromptResponse & { usage?: Counts | null };
type ModelRow = { model?: unknown; token_count?: (Counts & { cachedInputTokens?: unknown }) | null } | null | undefined;

const textOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const sizeOf = ({ input, output }: TurnTokens): number => input + output;

/** What a turn says of what it ran on: the model where somebody chose one, or where the id names it. */
export function ranOn({ backend, model }: RunOptions): Turn {
  const chosen = model ?? modelInId(backend);
  return { backend, ...(chosen === undefined ? {} : { model: chosen }) };
}

/** `has` is what a harness has inside of another count: monad's own loop the cache in the input, all but opencode the thinking in the output. */
function rowOf(model: string | undefined, counts: Counts, has: { cache: boolean; thinking: boolean }): TurnTokens | undefined {
  const { inputTokens: fresh, cachedReadTokens, cachedWriteTokens, outputTokens: said, thoughtTokens } = counts;
  const [cached, cacheWrite, thought] = [cachedReadTokens ?? 0, cachedWriteTokens ?? 0, has.thinking ? 0 : (thoughtTokens ?? 0)];
  const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (!isCount(fresh) || !isCount(cached) || !isCount(cacheWrite) || !isCount(said) || !isCount(thought)) {
    return undefined;
  }
  const input = has.cache ? fresh : fresh + cached + cacheWrite;
  return { ...(model === undefined ? {} : { model }), input, cached, cacheWrite, output: said + thought };
}

/**
 * The rows of an answer; undefined where it does not say what it used, or not in a way that can be read. A server that counts
 * nothing says 0 of everything, which no answer of a model is.
 */
function tokensOf({ backend, model }: Turn, { usage, _meta }: Answer): TurnTokens[] | undefined {
  const kind = parseBackendId(backend)?.kind;
  const perModel = (_meta?.quota as { model_usage?: unknown } | null | undefined)?.model_usage;
  const models: ModelRow[] = Array.isArray(perModel) ? perModel : [];
  const rows =
    isClaudeCode(backend)
      ? // Its `usage` is of the main conversation alone, without helpers and what it does on the side.
        models.map((row) => rowOf(modelInId(backend) ?? textOf(row?.model), { ...row?.token_count, cachedReadTokens: row?.token_count?.cachedInputTokens }, { cache: false, thinking: true }))
      : usage
        ? [rowOf(model ?? textOf(models[0]?.model), usage, { cache: kind === "native", thinking: kind !== "opencode-acp" })]
        : [];
  const read = rows.filter((row) => row !== undefined);
  const used = read.filter((row) => sizeOf(row) > 0).sort((a, b) => sizeOf(b) - sizeOf(a));
  return read.length < rows.length || used.length === 0 ? undefined : used;
}

/** `answer` is absent for a turn that failed or that a close ended. `lacksSome`: something of the turn is not in what the harness says. */
export function turnOf(runsOn: RunOptions, answer?: PromptResponse, lacksSome = false): Turn {
  const turn = ranOn(runsOn);
  const tokens = answer && tokensOf(turn, answer);
  if (!tokens) {
    return turn;
  }
  // Of a request that was stopped on its way nobody says what it used, or says a guess.
  const isPartial = lacksSome || answer.stopReason === "cancelled" || answer._meta?.[USAGE_PARTIAL_META_KEY] === true;
  return { ...turn, tokens, ...(isPartial ? { partial: true } : {}) };
}

/**
 * Whether an update says that the vendor shortens the conversation, and does not say in its answer what that used: Codex, by a call
 * that it draws like a tool, and opencode. Claude Code has it in its rows.
 */
export function shortensUnsaid(backend: string, { update }: SessionNotification): boolean {
  const kind = parseBackendId(backend)?.kind;
  if (kind === "codex-acp") {
    return update.sessionUpdate === "compaction_update" || (update.sessionUpdate === "tool_call" && update.kind === "think" && update.title === "Compact conversation");
  }
  return kind === "opencode-acp" && (update.sessionUpdate === "compaction_update" || update._meta?.["opencode/compaction"] !== undefined);
}

/**
 * The events that can say that something used tokens, as the index idx_turn_ends has them: the ends of turns, and the updates with a
 * cost, by which Claude Code says that it did something by itself (OwnWork). SQLite uses the index only for a query that has this word
 * for word.
 */
export const ENDS_A_TURN = `(kind IN ('turn_ended', 'error') OR (kind = 'update' AND instr(payload, '"cost":{') > 0))`;

/** A prompt of the log, with what it was to run on. */
export type LoggedPrompt = { seq: number; runsOn: RunOptions };

/**
 * What Claude Code did by itself in a session: because a command or a helper in the background had ended, or by its own clock. Its
 * tokens are in no turn's, and nobody says them. Only the update that ends such work, with the conversation's cost so far, says that there was some.
 */
class OwnWork {
  private cost: unknown;
  /** Whether the running turn had such an update of its own. */
  private endedItself = false;
  /** The end of the last turn, where its answer had the tokens of work by the clock and its own answer is still to come. */
  private early?: LoggedEvent;
  private work: LoggedEvent[] = [];

  /** `promptOf` gives the last prompt before an event. */
  constructor(private readonly promptOf: (event: LoggedEvent) => LoggedPrompt | undefined) {}

  read(event: LoggedEvent): void {
    const { update } = (event.payload ?? {}) as { update?: { sessionUpdate?: unknown; cost?: { amount?: unknown } | null; _meta?: Record<string, unknown> | null } | null };
    const { "_claude/origin": origin, "_claude/model": model } = update?._meta ?? {};
    if (update?.sessionUpdate !== "usage_update" || !update.cost || (!origin && !model)) {
      return; // opencode says a cost too.
    }
    if ((origin as { kind?: unknown } | undefined)?.kind === "human") {
      const { early } = this;
      this.early = undefined;
      if (early && (this.promptOf(event)?.seq ?? 0) < early.seq) {
        this.work.push(event);
      } else {
        this.endedItself = true;
      }
    } else if (update.cost.amount !== this.cost) {
      this.work.push(event); // With the same cost it stands for one of several things that ended at once, and nothing was done for that one alone.
    }
    this.cost = update.cost.amount;
  }

  /**
   * What there was until a turn ended. Claude Code can take a message into work that runs already. Then that work's end is the turn's, and
   * its answer has the tokens. Those of another AI, which went on with the message at a limit, say nothing of Claude Code's work.
   */
  until(end: LoggedEvent, { backend, tokens }: Turn): LoggedEvent[] {
    const isAnswered = isClaudeCode(backend) && tokens !== undefined && !this.endedItself;
    const last = this.work.at(-1);
    const isTheTurn = isAnswered && last !== undefined && last.seq > (this.promptOf(end)?.seq ?? 0);
    this.early = isAnswered && !isTheTurn ? end : undefined;
    this.endedItself = false;
    return this.rest().slice(0, isTheTurn ? -1 : undefined);
  }

  /** What there was since then. */
  rest(): LoggedEvent[] {
    return this.work.splice(0);
  }
}

function turnOfOwnWork({ payload }: LoggedEvent): Turn {
  const { update } = payload as SessionNotification;
  const model = textOf(update._meta?.["_claude/model"]);
  return { backend: "claude-acp", ...(model === undefined ? {} : { model }) };
}

/** What the event says of a turn that it ended; undefined for one that ended none, or whose message was never let out. */
function endedBy({ kind, payload }: LoggedEvent, prompt: () => LoggedPrompt | undefined): Turn | undefined {
  const { turn, notSent } = (payload ?? {}) as { turn?: unknown; notSent?: unknown };
  const before = () => ranOn(prompt()?.runsOn ?? { backend: "" });
  if (turn === undefined) {
    // From before usage-v1. An error of then does not say whether it ended a turn.
    return kind === "turn_ended" && notSent === undefined ? before() : undefined;
  }
  return TurnSchema.safeParse(turn).data ?? before();
}

const NOTHING: TokenCount = { input: 0, cached: 0, output: 0, turns: 0, unknownTurns: 0 };

/**
 * The entries of GET /app/v1/usage but for their folders, from the events of those days (SessionStore.turnEnds). `promptsOf` gives the
 * prompts of a session, oldest first (SessionStore.promptsRunOn).
 */
export function usageOf(events: LoggedEvent[], promptsOf: (id: SessionId) => LoggedPrompt[]): UsageEntry[] {
  const entries = new Map<string, UsageEntry>();
  const count = (event: LoggedEvent, { backend, model: ranOn, tokens, partial }: Turn) => {
    const day = dayOf(new Date(event.ts));
    const add = (model: string | undefined, more: Partial<TokenCount>) => {
      const key = JSON.stringify([day, backend, model, event.sessionId]);
      const entry = entries.get(key) ?? { day, backend, ...(model === undefined ? {} : { model }), sessionId: event.sessionId, tokens: { ...NOTHING } };
      for (const [name, count] of Object.entries(more) as Array<[keyof TokenCount, number]>) {
        entry.tokens[name] = (entry.tokens[name] ?? 0) + count;
      }
      entries.set(key, entry);
    };
    if (!tokens) {
      add(ranOn, { turns: 1, unknownTurns: 1 });
    }
    tokens?.forEach(({ model, input, cached, output }, place) => {
      const counted = place === 0 ? { turns: 1, ...(partial ? { partialTurns: 1 } : {}) } : {};
      add(model ?? ranOn, { input, cached, output, ...counted });
    });
  };

  const prompts = new Map<SessionId, LoggedPrompt[]>();
  const promptOf = ({ sessionId, seq }: LoggedEvent) => {
    const known = prompts.get(sessionId) ?? promptsOf(sessionId);
    prompts.set(sessionId, known);
    return known.findLast((prompt) => prompt.seq < seq);
  };
  const ownWork = new Map<SessionId, OwnWork>();
  for (const event of events) {
    const own = ownWork.get(event.sessionId) ?? new OwnWork(promptOf);
    ownWork.set(event.sessionId, own);
    if (event.kind === "update") {
      own.read(event);
      continue;
    }
    const turn = endedBy(event, () => promptOf(event));
    if (turn !== undefined) {
      count(event, turn);
      for (const each of own.until(event, turn)) {
        count(each, turnOfOwnWork(each));
      }
    }
  }
  for (const each of [...ownWork.values()].flatMap((own) => own.rest())) {
    count(each, turnOfOwnWork(each));
  }
  return [...entries.values()];
}

/** The day of a moment where this computer is, as in "2026-12-26". */
export function dayOf(at: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** When a day begins where this computer is, or the one `later` days after it: not every day has 24 hours. */
export function startOfDay(day: string, later = 0): Date {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date + later);
}
