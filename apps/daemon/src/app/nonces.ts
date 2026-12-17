import { randomBytes } from "node:crypto";

export const NONCE_TTL_MS = 60_000;
export const NONCES_PER_SUBJECT = 8;

/**
 * The one-time numbers a signed request needs (decision record 0014). Each is bound to the device, or pairing,
 * it was issued to, lives a minute, and works once: presenting it spends it, whether or not the signature
 * holds and whoever presents it. Only this many are open per subject; a new one pushes out the oldest, so a
 * phone that asks and never signs cannot pile them up.
 */
export class NonceBook {
  private readonly open = new Map<string, { subject: string; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly perSubject: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; perSubject?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? NONCE_TTL_MS;
    this.perSubject = options.perSubject ?? NONCES_PER_SUBJECT;
    this.now = options.now ?? Date.now;
  }

  get lifetimeMs(): number {
    return this.ttlMs;
  }

  issue(subject: string): string {
    this.sweep();
    // A Map keeps insertion order, so the first ones found are the oldest.
    const mine = [...this.open].filter(([, entry]) => entry.subject === subject).map(([nonce]) => nonce);
    while (mine.length >= this.perSubject) {
      this.open.delete(mine.shift() as string);
    }
    const nonce = randomBytes(32).toString("base64url");
    this.open.set(nonce, { subject, expiresAt: this.now() + this.ttlMs });
    return nonce;
  }

  /** Spends a nonce. True only when it was open, unexpired and issued to `subject`; it is gone either way. */
  spend(nonce: string, subject: string): boolean {
    const entry = this.open.get(nonce);
    this.open.delete(nonce);
    return entry !== undefined && entry.subject === subject && entry.expiresAt > this.now();
  }

  /** Drops every nonce of a subject: a revoked device or an ended pairing. */
  forget(subject: string): void {
    for (const [nonce, entry] of this.open) {
      if (entry.subject === subject) {
        this.open.delete(nonce);
      }
    }
  }

  size(subject?: string): number {
    this.sweep();
    return subject === undefined ? this.open.size : [...this.open.values()].filter((e) => e.subject === subject).length;
  }

  private sweep(): void {
    const now = this.now();
    for (const [nonce, entry] of this.open) {
      if (entry.expiresAt <= now) {
        this.open.delete(nonce);
      }
    }
  }
}
