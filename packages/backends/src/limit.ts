import { RequestError } from "@agentclientprotocol/sdk";
import { LimitReachedError } from "@aaroncx/engine";

/** ACP's code for an account that has nothing left: its plan is used up, or its money. */
export const QUOTA_EXCEEDED = -32003;
/** opencode's name for the limit of a ChatGPT plan, which it sends with an ordinary code. */
const CHATGPT_LIMIT = "provider.chatgpt-limit";
/**
 * What codex-acp says is used up where an account lives on credits that somebody has to buy. It says so of a used-up plan too where
 * the account has no credits beside it and its server did not send the header `x-codex-rate-limit-reached-type`. Whether the real
 * server always sends that is not known. So monadd's log names this pool: after a real limit it shows whether this was the reason
 * that it did not count.
 */
const CREDITS = "credits";
/**
 * What claude-agent-acp says of a limit of any kind. Without ACP's code it is a burst, or a limit of which Claude Code did not
 * say enough (isQuotaExceeded in its quota-status.js).
 */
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

/**
 * Whether an error with ACP's code names a plan that is used up. The code alone is the same for an account without money:
 * - claude-agent-acp sends it only where Claude Code said that the plan is used up, and always with its name for a limit.
 * - codex-acp names what is used up. It names nothing for a key without money, for a plan that Codex is no part of, and where the
 *   account's server did not say how much of the plan is used. Nobody can tell these three apart by what it sends.
 * - opencode has one name, `provider.quota`, for a plan, for a key without money, and for a burst where the provider calls that a
 *   quota too. So it names none.
 */
function namesAPlan({ errorKind, poolId }: Record<string, unknown>): boolean {
  return errorKind === RATE_LIMIT || (typeof poolId === "string" && poolId !== CREDITS);
}

/**
 * What the engine gets for the error that an answer failed with: a LimitReachedError with its code, its words and its data where
 * the account of the vendor is at a limit, and the same error otherwise. An account without money is at none: nobody knows when
 * it goes on. Where the error can be about either it is none too, because a chat must not go to another company over a key that
 * nobody paid for.
 *
 * monadd's log has a line for each error about a limit, also for one that does not count: no vendor sends a real one for a test,
 * and where one comes in another form than this expects, the line shows it. The vendor's words are not in it, and nothing that
 * names an account.
 */
export function orLimit(error: unknown, harness: string): unknown {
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
  const isLimit = name === CHATGPT_LIMIT || (code === QUOTA_EXCEEDED && (lasts || namesAPlan(data)));
  const facts = [
    `code ${code}`,
    ...(typeof name === "string" && /^[\w.-]{1,64}$/.test(name) ? [name] : []),
    ...(data.poolId === CREDITS ? [`pool ${CREDITS}`] : []),
    ...(typeof data.status === "number" ? [`HTTP ${data.status}`] : []),
    `${wait === undefined ? "without" : "with"} a time`,
  ];
  const what = isLimit ? "reached a limit of its account" : "stopped at a limit that monad does not take for one of its account";
  console.error(`monadd: ${harness} ${what}: ${facts.join(", ")}`);
  const until = wait === undefined ? undefined : new Date(now + wait).toISOString();
  return isLimit ? new LimitReachedError(code, message, error.data, until) : error;
}
