import { RequestError } from "@agentclientprotocol/sdk";
import { LimitReachedError } from "@aaroncx/engine";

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

/** A plan whose vendor says that it is used up, for the model that runs on it, and when it can go on, where the vendor has a time. */
export type UsedUpPlan = { model?: string; resetsAt?: string };

const recordsOf = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter((each) => typeof each === "object" && each !== null) : [];

/**
 * What ACP's `quota/status_update` says of the plan that `model` runs on, where that is used up: a window of it is "exceeded". Of
 * several the last one to begin anew counts, and where one of them has no time nobody knows when that is. Nothing else of the update
 * is kept, no percentage and no other pool.
 *
 * codex-acp goes by the pool that has the name of the model, where there is one, and by `ordinary` otherwise (exceededData in its
 * AccountQuota), so this does too. Credits are another pool.
 */
export function usedUpPlan(update: unknown, model: string | undefined, ordinary: string): UsedUpPlan | undefined {
  const pools = recordsOf((update as { pools?: unknown } | undefined)?.pools);
  const pool = pools.find(({ poolId }) => poolId === (model ?? ordinary)) ?? pools.find(({ poolId }) => poolId === ordinary);
  const full = recordsOf(pool?.meters).filter(({ status }) => status === "exceeded");
  if (full.length === 0) {
    return undefined;
  }
  const last = Math.max(...full.map(({ resetsAt }) => (typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN)));
  return { model, ...(Number.isNaN(last) ? {} : { resetsAt: new Date(last).toISOString() }) };
}

/**
 * What of `plan` still holds as the next message goes out to `model`. codex-acp does not say the same twice: where a second message
 * meets the same limit, only the error comes (measured on 2.17.0). So what it said before a message holds for as long as its own time
 * is ahead, and for the same model, and nothing else from before does.
 */
export function stillUsedUp(plan: UsedUpPlan | undefined, model: string | undefined): UsedUpPlan | undefined {
  const wait = plan && waitOf(plan, Date.now());
  return wait !== undefined && wait > 0 && plan?.model === model ? plan : undefined;
}

/**
 * What the engine gets for the error that an answer failed with: a LimitReachedError with its code, its words and its data where
 * the account of the vendor is at a limit, and the same error otherwise. An account without money is at none: nobody knows when
 * it goes on. Where the error can be about either it is none too, because a chat must not go to another company over a key that
 * nobody paid for. A burst is none, because it is over in minutes. `plan` is for an error that names no plan or no time itself.
 *
 * monadd's log has a line for each error about a limit, also for one that does not count: no vendor sends a real one for a test,
 * and where one comes in another form than this expects, the line shows it. It is about the error alone. The vendor's words are not
 * in it, nothing that names an account, and no pool by its name but CREDITS: others can have the names of the account's server.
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
  const isLimit = name === CHATGPT_LIMIT || (code === QUOTA_EXCEEDED && (lasts || namesAPlan(data) || plan !== undefined));
  const pool = poolOf(data);
  const facts = [
    `code ${code}`,
    ...(typeof name === "string" && /^[\w.-]{1,64}$/.test(name) ? [name] : []),
    ...(typeof data.status === "number" ? [`HTTP ${data.status}`] : []),
    pool === CREDITS ? `pool ${CREDITS}` : `${pool === undefined ? "without" : "with"} a pool`,
    `${wait === undefined ? "without" : "with"} a time`,
  ];
  const what = isLimit ? "reached a limit of its account" : "stopped at a limit that monad does not take for one of its account";
  console.error(`monadd: ${harness} ${what}: ${facts.join(", ")}`);
  const ends = wait ?? (plan && waitOf(plan, now));
  const until = ends === undefined ? undefined : new Date(now + ends).toISOString();
  return isLimit ? new LimitReachedError(code, message, error.data, until) : error;
}
