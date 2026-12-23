import { randomBytes } from "node:crypto";
import { QUESTION_NONCE_TTL_MS, QUESTION_NONCES_PER_DEVICE } from "@aaroncx/protocol";

export const NONCE_TTL_MS = 60_000;
export const NONCES_PER_SUBJECT = 8;
/** Answers kept for a request that comes again, per device: the newest. */
const REPLIES_PER_SUBJECT = 32;

/** An answer that a signed request got, for the same request again. */
export interface KeptReply {
  status: number;
  body: unknown;
}

/**
 * The one-time numbers a signed request needs (decision record 0014). Each is bound to the device, or pairing,
 * it was issued to, lives a minute, and works once: presenting it spends it, whether or not the signature
 * holds and whoever presents it. Only this many are open per subject; a new one pushes out the oldest, so a
 * phone that asks and never signs cannot pile them up.
 *
 * One that came with a question (milestone 4) is also bound to that question, by its key: it answers that one and
 * nothing else, and no other number answers it. It lives longer, because a person reads the question first, and a
 * device has only a few for each question: a phone that lists again and again gets new ones for old ones.
 */
export class NonceBook {
  private readonly open = new Map<string, { subject: string; question?: string; expiresAt: number; dropped: number }>();
  /** What the requests whose number was spent were answered, by that number. */
  private readonly replies = new Map<string, { subject: string; request: string; reply: KeptReply; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly questionTtlMs: number;
  private readonly perSubject: number;
  private readonly now: () => number;
  private readonly dropped: () => number;

  /** `dropped` is how often another monadd on the same database took back every open number too (DeviceStore.numbersDropped). */
  constructor(options: { ttlMs?: number; questionTtlMs?: number; perSubject?: number; now?: () => number; dropped?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? NONCE_TTL_MS;
    this.questionTtlMs = options.questionTtlMs ?? QUESTION_NONCE_TTL_MS;
    this.perSubject = options.perSubject ?? NONCES_PER_SUBJECT;
    this.now = options.now ?? Date.now;
    this.dropped = options.dropped ?? (() => 0);
  }

  get lifetimeMs(): number {
    return this.ttlMs;
  }

  issue(subject: string, question?: string): string {
    this.sweep();
    // A Map keeps insertion order, so the first ones found are the oldest.
    const mine = [...this.open]
      .filter(([, entry]) => entry.subject === subject && entry.question === question)
      .map(([nonce]) => nonce);
    while (mine.length >= (question === undefined ? this.perSubject : QUESTION_NONCES_PER_DEVICE)) {
      this.open.delete(mine.shift() as string);
    }
    const nonce = randomBytes(32).toString("base64url");
    const ttlMs = question === undefined ? this.ttlMs : this.questionTtlMs;
    this.open.set(nonce, { subject, ...(question === undefined ? {} : { question }), expiresAt: this.now() + ttlMs, dropped: this.dropped() });
    return nonce;
  }

  /**
   * Spends a nonce. True only when it was open, unexpired and issued to `subject`, for `question` and nothing else
   * (or for no question); it is gone either way.
   */
  spend(nonce: string, subject: string, question?: string): boolean {
    const entry = this.open.get(nonce);
    this.open.delete(nonce);
    return (
      entry !== undefined &&
      entry.subject === subject &&
      entry.question === question &&
      entry.expiresAt > this.now() &&
      entry.dropped === this.dropped()
    );
  }

  /**
   * Keeps what a request was answered, under the number it spent. `request` is a digest of all that its signature
   * covers, so only the very same request finds it.
   */
  keepReply(nonce: string, subject: string, request: string, reply: KeptReply): void {
    this.sweep();
    const mine = [...this.replies].filter(([, entry]) => entry.subject === subject).map(([key]) => key);
    while (mine.length >= REPLIES_PER_SUBJECT) {
      this.replies.delete(mine.shift() as string);
    }
    this.replies.set(nonce, { subject, request, reply, expiresAt: this.now() + this.questionTtlMs });
  }

  /** What the same request was answered before, when it comes again. */
  reply(nonce: string, subject: string, request: string): KeptReply | undefined {
    const entry = this.replies.get(nonce);
    return entry && entry.subject === subject && entry.request === request && entry.expiresAt > this.now() ? entry.reply : undefined;
  }

  /** Drops every nonce of a subject: a revoked device or an ended pairing. */
  forget(subject: string): void {
    for (const book of [this.open, this.replies]) {
      for (const [nonce, entry] of book) {
        if (entry.subject === subject) {
          book.delete(nonce);
        }
      }
    }
  }

  /**
   * Drops every number that is open, of every subject, those of the questions too: what somebody signed over one and that is
   * still on its way does nothing any more. The answers of before are kept.
   */
  dropOpen(): void {
    this.open.clear();
  }

  size(subject?: string): number {
    this.sweep();
    return subject === undefined ? this.open.size : [...this.open.values()].filter((e) => e.subject === subject).length;
  }

  private sweep(): void {
    const now = this.now();
    for (const book of [this.open, this.replies]) {
      for (const [nonce, entry] of book) {
        if (entry.expiresAt <= now) {
          book.delete(nonce);
        }
      }
    }
  }
}
