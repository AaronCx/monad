/** The most a tool returns, in bytes. */
export const OUTPUT_LIMIT = 16_000;

/**
 * The configured API keys, replaced in everything the loop logs, shows or feeds back to the model. Values
 * under 8 characters would redact ordinary text and are left alone, and an encoded copy passes: what keeps
 * keys out of a tool's reach is fs.ts and shellEnvironment, not this.
 */
export class Secrets {
  private values: string[] = [];
  /** Every proper beginning of every key. */
  private starts: string[] = [];
  longest = 0;

  constructor(values: readonly string[] = []) {
    this.add(values);
  }

  /** Everyone who holds these scrubs the new ones too. */
  add(values: readonly string[]): void {
    const all = new Set([...this.values, ...values.filter((value) => value.length >= 8)]);
    this.values = [...all].sort((a, b) => b.length - a.length);
    this.longest = this.values[0]?.length ?? 0;
    this.starts = this.values.flatMap((value) => value.split("").map((_, length) => value.slice(0, length)));
  }

  scrub(text: string): string {
    return this.values.reduce((rest, value) => rest.replaceAll(value, "[redacted]"), text);
  }

  /** How many characters at the end of `text` could be the start of a key that goes on in what follows. */
  unfinished(text: string): number {
    return Math.max(0, ...this.starts.filter((start) => text.endsWith(start)).map(({ length }) => length));
  }

  /** `value` with every string in it scrubbed, object keys included. */
  scrubDeep(value: unknown): unknown {
    if (typeof value !== "object" || value === null) {
      return typeof value === "string" ? this.scrub(value) : value;
    }
    const entries = Object.entries(value).map(([key, item]) => [this.scrub(key), this.scrubDeep(item)]);
    return Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries);
  }
}

/**
 * `size` bytes as text: whole, or the first and last 8,000 around a line saying how much was cut. Both ends
 * are read one key longer, scrubbed, then cut, so a cut never leaves part of a key.
 */
export function capOutput(size: number, slice: (start: number, end: number) => Buffer, secrets: Secrets): string {
  if (size <= OUTPUT_LIMIT) {
    return secrets.scrub(slice(0, size).toString("utf8"));
  }
  const half = OUTPUT_LIMIT / 2;
  const margin = secrets.longest;
  // latin1 is one character per byte, so the cut is exact; keys are ASCII.
  const read = (start: number, end: number) => secrets.scrub(slice(start, end).toString("latin1"));
  const utf8 = (bytes: string) => Buffer.from(bytes, "latin1").toString("utf8");
  const head = read(0, Math.min(size, half + margin));
  const tail = read(Math.max(0, size - half - margin), size);
  const first = utf8(head.slice(0, Math.min(half, head.length - margin)));
  const last = utf8(tail.slice(Math.max(margin, tail.length - half)));
  return `${first}\n[... ${size - OUTPUT_LIMIT} bytes cut from the middle ...]\n${last}`;
}
