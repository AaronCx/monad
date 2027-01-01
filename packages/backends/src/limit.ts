import { type PromptResponse, RequestError } from "@agentclientprotocol/sdk";
import { LimitReachedError, turnOf } from "@aaroncx/engine";

/** ACP's code for an account that has nothing left: its plan is used up, or its money. */
export const QUOTA_EXCEEDED = -32003;
/** opencode's name for the limit of a ChatGPT plan, which it sends with an ordinary code. */
const CHATGPT_LIMIT = "provider.chatgpt-limit";
/**
 * What codex-acp says is used up where an account lives on credits that somebody has to buy. It says so of a used-up plan too where
 * the account has no credits beside it and its server did not send the header `x-codex-rate-limit-reached-type`. That was measured
 * with a server of monad's own. Whether the real one always sends the header is not known, so monadd's log names this pool.
 */
const CREDITS = "credits";
/**
 * The pool in which claude-agent-acp has what a person may pay in a month beside the plan. It is used up only after the plan is, so the
 * account is at a limit. But its time is when the next month begins, and the plan can go on long before that. So that time is none.
 */
const EXTRA_USAGE = "extra_usage";
/** The pool in which it has the plan itself, which is used up for every model. Its others are each the week of one model. */
const PLAN = "plan";
/** What claude-agent-acp says of a limit of any kind, with ACP's code and without it. It tells no plan from a burst (namesAPlan). */
const RATE_LIMIT = "rate_limit";

const MINUTE_MS = 60_000;
/** Two clocks differ by less than this, and a burst is over sooner. */
const A_LITTLE_MS = 5 * MINUTE_MS;
/** The longest limits are those of a month. */
const TOO_LONG_MS = 35 * 24 * 60 * MINUTE_MS;

/**
 * In how many milliseconds the account can go on. ACP's `resetsAt` is a date (Claude Code, Codex), and opencode's `retryAfterMs`
 * counts from now. A time that cannot be is none.
 */
function waitOf({ resetsAt, retryAfterMs }: Record<string, unknown>, now: number): number | undefined {
  const wait = typeof resetsAt === "string" ? Date.parse(resetsAt) - now : retryAfterMs;
  return typeof wait === "number" && wait > -A_LITTLE_MS && wait < TOO_LONG_MS ? wait : undefined;
}

/** What an error of the vendor's says beside its words, if anything. */
const dataOf = (error: unknown) => (error instanceof RequestError ? (error.data ?? {}) : {}) as Record<string, unknown>;

/** The pool that an error says is used up, if it has one. */
function poolOf({ poolId }: Record<string, unknown>): string | undefined {
  return typeof poolId === "string" && poolId !== "" ? poolId : undefined;
}

/**
 * Whether an error with ACP's code names a plan that is used up. Only the pool does, and the code alone is the same for a burst and
 * for an account without money. Measured with the real adapters, each with a server of monad's own:
 * - claude-agent-acp, signed in with a plan, names "plan", or "seven_day_opus" for the week of one model, also where it has no time.
 *   A burst has the same code and the same RATE_LIMIT, after three minutes of trying again, and no pool. With a key instead of a
 *   plan both have another code.
 * - codex-acp names the plan's pool only where the account's server sent a header that says so (CREDITS). It names nothing for a key
 *   without money, and for a plan that Codex is no part of. What it sent before the error can tell more (usedUpPlan).
 * - opencode has one name, `provider.quota`, for a plan, for a key without money, and for a burst where the provider calls that a
 *   quota too, and it has no pools. So it names none.
 *
 * Not measured, because no real limit was seen: what the vendors' own servers send. Only read in the adapters: that Codex's names
 * nothing for the spend limit of a key, a project or an organization either, and that Claude's has the pool "extra_usage" for the
 * monthly limit of paid extra usage.
 */
function namesAPlan(data: Record<string, unknown>): boolean {
  const pool = poolOf(data);
  return pool !== undefined && pool !== CREDITS;
}

/** A plan that is used up, and when it can go on, where its vendor has a time. */
export type UsedUpPlan = { resetsAt?: string };
/**
 * The pools of an account's plans by their names, and of each that is used up until when it is. The other names are needed too: the
 * next message can go to another model, and only they tell whether that one has a pool of its own.
 */
export type PlanPools = ReadonlyMap<string, UsedUpPlan | undefined>;

const recordsOf = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter((each) => typeof each === "object" && each !== null) : [];

/**
 * Whether one of a pool's windows is used up: it is "exceeded". Of several the last one to begin anew counts, and where one of them has
 * no time nobody knows when that is.
 */
function usedUp(windows: Array<Record<string, unknown>>): UsedUpPlan | undefined {
  const full = windows.filter(({ status }) => status === "exceeded");
  if (full.length === 0) {
    return undefined;
  }
  const last = Math.max(...full.map(({ resetsAt }) => (typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN)));
  return Number.isNaN(last) ? {} : { resetsAt: new Date(last).toISOString() };
}

/**
 * What monad keeps of ACP's `quota/status_update`. Nothing else of it is kept, no percentage and nothing of the credits.
 *
 * codex-acp sends each pool that it knows. One without a window says nothing of them, so what was known `before` stays: as a message
 * goes to another model, Codex begins with such a word, and where it has to make the conversation shorter for that model first, its
 * server's refusal of that brings no other (measured on 2.17.0). A pool that is gone is known no more: the adapter forgets them all when
 * the sign-in changes (only read, in its AccountQuota).
 */
export function planPools(update: unknown, before: PlanPools): PlanPools {
  const pools = recordsOf((update as { pools?: unknown } | undefined)?.pools);
  return new Map(
    pools.flatMap((pool) => {
      const id = poolOf(pool);
      const windows = recordsOf(pool.meters);
      return id === undefined || id === CREDITS ? [] : [[id, windows.length === 0 ? before.get(id) : usedUp(windows)] as const];
    }),
  );
}

const isOver = ({ resetsAt }: UsedUpPlan): boolean => resetsAt !== undefined && Date.parse(resetsAt) <= Date.now();

/**
 * What of `pools` still holds as the next message goes out. codex-acp does not say the same twice: where a second message meets the
 * same limit, only the error comes (measured on 2.17.0). So what it said before a message holds until its own time has come, for
 * whatever model the message goes to. Without a time it holds until the next word, as it does for the adapter itself: nobody knows
 * when it is over, and it counts only where an error says that the account has nothing left (orLimit).
 */
export function stillUsedUp(pools: PlanPools): PlanPools {
  return new Map([...pools].map(([id, plan]) => [id, plan && !isOver(plan) ? plan : undefined]));
}

/**
 * The plan that `model` runs on, where that is used up. codex-acp goes by the pool that has the name of the model, where there is one,
 * and by `ordinary` otherwise (exceededData in its AccountQuota), so this does too.
 */
export function usedUpPlan(pools: PlanPools, model: string | undefined, ordinary: string | undefined): UsedUpPlan | undefined {
  const id = [model, ordinary].find((name) => name !== undefined && pools.has(name));
  return id === undefined ? undefined : pools.get(id);
}

/** The limit that an error named, for the messages after it. `model` is absent where no model goes on. */
export type NamedLimit = { plan: UsedUpPlan; model?: string };

/**
 * The limit that counts as named after `failure` (orLimit): the one in it, or the one from `before` where it has no word of its own on a
 * limit. Such a word without a pool is about a burst. The limit from before is over by then, and the next error in which Claude Code says
 * nothing new is about that burst (stillNamed). `model` is the one that the message went to.
 */
export function namedLimit(failure: unknown, model: string | undefined, before: NamedLimit | undefined): NamedLimit | undefined {
  const data = dataOf(failure);
  const pool = failure instanceof LimitReachedError ? poolOf(data) : undefined;
  if (pool === undefined) {
    return data.rateLimit === undefined ? before : undefined;
  }
  const plan = { resetsAt: (failure as LimitReachedError).until };
  return pool === PLAN || pool === EXTRA_USAGE ? { plan } : { plan, model };
}

/**
 * The plan that `named` says is used up, where `error` can be about it alone. Claude Code tells of a limit once: for the next message at
 * the same one it says nothing new, and claude-agent-acp then gives an ordinary error with RATE_LIMIT in it, without its `rateLimit`, a
 * pool or a time (measured on 0.119.2 with Claude Code 2.1.355). Where the answer has a word of its own on the limit, that one counts.
 */
export function stillNamed(error: unknown, named: NamedLimit | undefined, model: string | undefined): UsedUpPlan | undefined {
  const data = dataOf(error);
  const isSilent = data.errorKind === RATE_LIMIT && data.rateLimit === undefined;
  return named && isSilent && !isOver(named.plan) && (named.model === undefined || named.model === model) ? named.plan : undefined;
}

/**
 * Whether a model of Claude's had a part in this answer, so that the limit which was named is over (stillNamed). Claude Code answers
 * `/usage` and `/context` by itself, and after a Stop an answer can end before any model began: neither counts a token.
 */
export const isOfAModel = (answer: PromptResponse): boolean => turnOf({ backend: "claude-acp" }, answer).tokens !== undefined;

/**
 * What the engine gets for the error that an answer failed with: a LimitReachedError with its code, its words and its data where
 * the account of the vendor is at a limit, and the same error otherwise. An account without money is at none: nobody knows when
 * it goes on. Where the error can be about either it is none too, because a chat must not go to another company over a key that
 * nobody paid for. A burst is none, because it is over in minutes. `plan` is for an error that names no plan or no time itself, and
 * for the time of one that names CREDITS. It makes a limit of RATE_LIMIT with an ordinary code too (stillNamed).
 *
 * monadd's log has a line for each error about a limit, also for one that does not count: no vendor sends a real one for a test,
 * and where one comes in another form than this expects, the line shows it. It is about the error alone. The vendor's words are not
 * in it, nothing that names an account, and no pool by its name but CREDITS and EXTRA_USAGE: others can have the names of the account's
 * server.
 */
export function orLimit(error: unknown, harness: string, plan?: UsedUpPlan): unknown {
  if (!(error instanceof RequestError)) {
    return error;
  }
  const { code, message } = error;
  const data = (typeof error.data === "object" && error.data !== null ? error.data : {}) as Record<string, unknown>;
  const name = data.errorKind ?? data.errorName;
  if (code !== QUOTA_EXCEEDED && name !== CHATGPT_LIMIT && name !== RATE_LIMIT) {
    return error;
  }
  const now = Date.now();
  const wait = waitOf(data, now);
  const lasts = wait !== undefined && wait > A_LITTLE_MS;
  const isLimit = name === CHATGPT_LIMIT || (code === QUOTA_EXCEEDED && (lasts || namesAPlan(data))) || plan !== undefined;
  const pool = poolOf(data);
  const facts = [
    `code ${code}`,
    ...(typeof name === "string" && /^[\w.-]{1,64}$/.test(name) ? [name] : []),
    ...(typeof data.status === "number" ? [`HTTP ${data.status}`] : []),
    pool === CREDITS || pool === EXTRA_USAGE ? `pool ${pool}` : `${pool === undefined ? "without" : "with"} a pool`,
    `${wait === undefined ? "without" : "with"} a time`,
  ];
  const what = isLimit ? "reached a limit of its account" : "stopped at a limit that monad does not take for one of its account";
  console.error(`monadd: ${harness} ${what}: ${facts.join(", ")}`);
  const planned = plan && waitOf(plan, now);
  // Where the plan and the credits beside it are both used up, the account goes on with whichever comes back first (exceededData).
  const ends = pool === CREDITS && wait !== undefined && planned !== undefined ? Math.min(wait, planned) : (wait ?? planned);
  const until = ends === undefined || pool === EXTRA_USAGE ? undefined : new Date(now + ends).toISOString();
  return isLimit ? new LimitReachedError(code, message, error.data, until) : error;
}
