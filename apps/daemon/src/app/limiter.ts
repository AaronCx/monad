export const FAILURE_LIMIT = 10;
export const FAILURE_WINDOW_MS = 60_000;
/** The most failures remembered; past it the limit holds anyway, and memory stays bounded under a flood. */
const REMEMBERED = 1000;

/**
 * Failed authentications on the app listener, across all callers (decision record 0014). Once there were
 * `limit` in the window, a failing request gets 429 with Retry-After instead of its plain refusal. A request whose
 * proof fits never asks the limiter, so it is always served: a flood of others cannot shut the phone out.
 */
export class FailureLimiter {
  private failures: number[] = [];
  private inBurst = false;
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { limit?: number; windowMs?: number; now?: () => number } = {}) {
    this.limit = options.limit ?? FAILURE_LIMIT;
    this.windowMs = options.windowMs ?? FAILURE_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  /** Whole seconds until a failing request would get its plain refusal again; undefined when it gets it now. */
  retryAfterSeconds(): number | undefined {
    this.prune();
    if (this.failures.length < this.limit) {
      return undefined;
    }
    const freedAt = (this.failures[this.failures.length - this.limit] as number) + this.windowMs;
    return Math.max(1, Math.ceil((freedAt - this.now()) / 1000));
  }

  /** Counts one failure. True when it is the one that reached the limit: a burst starts, worth one audit row. */
  record(): boolean {
    this.prune();
    this.failures.push(this.now());
    if (this.failures.length > REMEMBERED) {
      this.failures.shift();
    }
    if (!this.inBurst && this.failures.length >= this.limit) {
      this.inBurst = true;
      return true;
    }
    return false;
  }

  private prune(): void {
    const since = this.now() - this.windowMs;
    while (this.failures.length > 0 && (this.failures[0] as number) <= since) {
      this.failures.shift();
    }
    if (this.failures.length < this.limit) {
      this.inBurst = false;
    }
  }
}

/** At most `limit` acts of one kind by one device within a window: a cancel takes no signature of the approval key. */
export class DeviceLimiter {
  private readonly acts = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the device has an act left in this window. Counts none. */
  has(deviceId: string): boolean {
    const since = this.now() - this.windowMs;
    return (this.acts.get(deviceId) ?? []).filter((time) => time > since).length < this.limit;
  }

  /** Counts one act. False when the device had its number of them in this window: then it does not count. */
  take(deviceId: string): boolean {
    const now = this.now();
    for (const [id, times] of this.acts) {
      const recent = times.filter((time) => time > now - this.windowMs);
      if (recent.length === 0) {
        this.acts.delete(id);
      } else {
        this.acts.set(id, recent);
      }
    }
    const mine = this.acts.get(deviceId) ?? [];
    if (mine.length >= this.limit) {
      return false;
    }
    this.acts.set(deviceId, [...mine, now]);
    return true;
  }
}
