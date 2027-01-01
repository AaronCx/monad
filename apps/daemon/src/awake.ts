import type { SessionChange } from "@aaroncx/engine";
import {
  AWAKE_LOW_PERCENT,
  AWAKE_PHONE_MINUTES,
  AWAKE_QUESTION_MINUTES,
  type AwakeNeed,
  type AwakeResponse,
  type AwakeSetting,
  type Power,
} from "@aaroncx/protocol";
import { type Hold, holdAwake, readPower } from "./awake-hold.ts";

/**
 * When monadd keeps its computer from falling asleep by itself (decision record 0029): while somebody may need it from a phone. What
 * needs it is counted here from what is in memory anyway, and never from the database; what holds it is in awake-hold.ts.
 */

const MINUTE_MS = 60_000;
/** So much longer than the last need: between two turns, or two questions, it does not let go and hold again. */
const MOMENT_MS = MINUTE_MS;
/**
 * So long a review that is not at its turn yet counts at most. Its checks have limits of their own, but a git that waits for the network, or for a
 * password that nobody types, can wait for good, and nobody can stop a review.
 */
const REVIEW_MS = 60 * MINUTE_MS;
/**
 * As often it looks again while anything depends on it: what still needs it, whether it is plugged in, how full the battery is, and whether
 * its holder lives. Nothing that happens makes it look more often while it is held: a turn has thousands of events.
 */
const LOOK_MS = MINUTE_MS;

/** The time, and the means to be called later. Tests have one of their own. */
export interface Clock {
  /** What every end is reckoned with. It only goes forward: with the computer's clock, one that is put back would make each last longer. */
  now(): number;
  /** What the computer's clock shows now, for the time at which an end is said to come. */
  date(): number;
  /** Calls `run` after so long, unless the function that it returns is called before. */
  after(ms: number, run: () => void): () => void;
}

const systemClock: Clock = {
  now: () => performance.now(),
  date: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export interface AwakeOptions {
  /** The SessionManager. */
  sessions: {
    observe(listener: (change: SessionChange) => void): unknown;
    turns(): string[];
    questions(): { sessionId: string }[];
  };
  /** How many mixed turns run, without opening what mixed sessions need. */
  mixedTurns: () => number;
  setting: AwakeSetting;
  /** Writes a new setting down. What it throws goes to whoever wanted that, and the setting stays as it was. */
  save: (setting: AwakeSetting) => void;
  hold?: () => Promise<Hold | string>;
  power?: () => Promise<Power>;
  clock?: Clock;
}

export class Awake {
  private setting: AwakeSetting;
  private readonly clock: Clock;
  private readonly hold: () => Promise<Hold | string>;
  private readonly readPower: () => Promise<Power>;
  private held: Hold | undefined;
  /** As the last look found it. Undefined where nothing depended on it. */
  private power: Power | undefined;
  private needs: AwakeNeed[] = [];
  private error: string | undefined;
  /** Something needs it, and it cannot be held: then too only the next minute looks again, and not each request. */
  private blocked = false;
  /** When each paired phone asked last. */
  private readonly phoneAt = new Map<string, number>();
  /** The reviews that are not at their turn yet, and when each began. */
  private readonly reviews = new Set<{ at: number }>();
  /** Of each session with a question that waits: when it last did something. */
  private readonly lastOf = new Map<string, number>();
  private wasNeeded = false;
  /** When the moment behind the last need is over. */
  private momentUntil: number | undefined;
  private next: { soon: boolean; cancel: () => void } | undefined;
  /** The look that runs, and what waits for it. */
  private looking: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: AwakeOptions) {
    this.setting = options.setting;
    this.clock = options.clock ?? systemClock;
    this.hold = options.hold ?? holdAwake;
    this.readPower = options.power ?? readPower;
    options.sessions.observe((change) => this.changed(change));
  }

  /** From now on `always` holds too. Everything else holds once it is needed. */
  start(): void {
    this.soon();
  }

  /** A mixed turn began. Its end is seen within a minute. */
  begins(): void {
    this.soon();
  }

  /**
   * A review began. Before its turn it can take many minutes to fetch, to install and to run the checks, and no session works then. Whoever
   * began it calls what this returns as its turn begins, and at its end, which can come before that. Its turn counts as any other.
   */
  reviewBegins(): () => void {
    const review = { at: this.clock.now() };
    this.reviews.add(review);
    this.soon();
    return () => void this.reviews.delete(review);
  }

  /** A paired phone asked for something, and proved that it is the one. Nothing of this is waited for, and mostly it only keeps the time. */
  phoneAsked(deviceId: string): void {
    this.phoneAt.set(deviceId, this.clock.now());
    this.soon();
  }

  /** It is paired no longer, so what it asked for last counts no longer. */
  phoneRemoved(deviceId: string): void {
    this.phoneAt.delete(deviceId);
  }

  /** How it is, after a look. */
  async now(): Promise<AwakeResponse> {
    await this.look();
    const { setting, needs, power, error } = this;
    return { setting, held: this.held !== undefined, needs, ...(power && { power }), ...(error !== undefined && { error }) };
  }

  async set(setting: AwakeSetting): Promise<AwakeResponse> {
    this.options.save(setting);
    this.setting = setting;
    return await this.now();
  }

  /** Lets go, and holds nothing any more. */
  async close(): Promise<void> {
    this.closed = true;
    await this.look();
  }

  private changed(change: SessionChange): void {
    if (this.lastOf.has(change.sessionId)) {
      this.lastOf.set(change.sessionId, this.clock.now());
    }
    this.soon();
  }

  /** Something may need it now. Whoever says so goes on first. */
  private soon(): void {
    if (this.setting !== "never" && !this.held && !this.blocked && !this.next?.soon) {
      this.lookIn(0, true);
    }
  }

  private lookIn(ms: number, soon = false): void {
    this.next?.cancel();
    this.next = this.closed ? undefined : { soon, cancel: this.clock.after(ms, () => void this.look()) };
  }

  /** One look at a time, each after the one before. */
  private look(): Promise<void> {
    this.looking = this.looking.then(() => this.lookNow());
    return this.looking;
  }

  private async lookNow(): Promise<void> {
    this.next?.cancel();
    this.next = undefined;
    const isOff = (): boolean => this.closed || this.setting === "never";
    // `always` depends on the power alone, and so that is looked at also while nothing else needs the computer.
    const depends = !isOff() && (this.setting === "always" || this.count().length > 0);
    this.power = depends ? await this.readPower() : undefined;
    // Counted again: it can be another one by now.
    this.needs = isOff() ? [] : this.count();
    if (isOff()) {
      this.wasNeeded = false;
      this.momentUntil = undefined;
    } else if (this.setting === "always" && this.power?.source === "plugged") {
      this.needs = [{ kind: "always" }, ...this.needs];
    }
    const { needs, power } = this;
    const lasts = power?.source !== "battery" || (power.percent ?? 0) >= AWAKE_LOW_PERCENT;
    if (needs.length > 0 && lasts) {
      await this.take();
    } else {
      this.error = undefined;
      await this.letGo();
    }
    this.blocked = needs.length > 0 && !this.held;
    if (this.closed) {
      await this.letGo();
    } else if ((depends || needs.length > 0) && !this.next) {
      // Otherwise something came since it was counted, and the next look is there already.
      const ends = needs.flatMap((need) => ("until" in need ? [Date.parse(need.until) - this.clock.date()] : []));
      this.lookIn(Math.max(0, Math.min(LOOK_MS, ...ends)));
    }
  }

  /** What needs the computer now. The moment behind the last need is one too. */
  private count(): AwakeNeed[] {
    const now = this.clock.now();
    const until = (at: number): string => new Date(this.clock.date() + at - now).toISOString();
    const needs: AwakeNeed[] = [];
    const asking = new Set(this.options.sessions.questions().map(({ sessionId }) => sessionId));
    for (const id of this.lastOf.keys()) {
      if (!asking.has(id)) {
        this.lastOf.delete(id);
      }
    }
    for (const id of asking) {
      this.lastOf.set(id, this.lastOf.get(id) ?? now);
    }
    // A turn that waits for a person counts as its question, which has an end.
    const turns = this.options.sessions.turns().filter((id) => !asking.has(id)).length + this.options.mixedTurns();
    if (turns > 0) {
      needs.push({ kind: "turns", count: turns });
    }
    const reviews = [...this.reviews].filter(({ at }) => at + REVIEW_MS > now).length;
    if (reviews > 0) {
      needs.push({ kind: "reviews", count: reviews });
    }
    const waits = [...this.lastOf.values()].map((at) => at + AWAKE_QUESTION_MINUTES * MINUTE_MS).filter((at) => at > now);
    if (waits.length > 0) {
      needs.push({ kind: "questions", count: waits.length, until: until(Math.max(...waits)) });
    }
    const phoneUntil = Math.max(...this.phoneAt.values()) + AWAKE_PHONE_MINUTES * MINUTE_MS;
    if (phoneUntil > now) {
      needs.push({ kind: "phone", until: until(phoneUntil) });
    }
    if (needs.length > 0) {
      this.wasNeeded = true;
      this.momentUntil = undefined;
      return needs;
    }
    if (this.wasNeeded) {
      this.wasNeeded = false;
      this.momentUntil = now + MOMENT_MS;
    }
    return this.momentUntil !== undefined && this.momentUntil > now ? [{ kind: "moment", until: until(this.momentUntil) }] : [];
  }

  private async take(): Promise<void> {
    if (this.held) {
      return;
    }
    const hold = await this.hold();
    if (typeof hold === "string") {
      this.error = hold;
      return;
    }
    this.error = undefined;
    this.held = hold;
    void hold.ended.then(() => {
      if (this.held === hold) {
        // The next minute starts another one. At once, one that ends each time would be started without a pause.
        this.held = undefined;
        this.blocked = true;
      }
    });
  }

  private async letGo(): Promise<void> {
    const { held } = this;
    this.held = undefined;
    await held?.end();
  }
}
