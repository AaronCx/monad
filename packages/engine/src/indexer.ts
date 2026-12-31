import { findSecretSpans, redactSecretsInWindow } from "@aaroncx/checks";
import type { Attachment, EventRecord, SearchKind } from "@aaroncx/protocol";
import { attachmentOf } from "./attachments.ts";
import { toolCallPaths, toolCallUpdate } from "./repos.ts";

/**
 * The session index planner (monad Link, decision record 0012): turns the
 * events of one session, in order, into the full-text rows and the title they
 * imply. It touches neither SQLite nor the filesystem, so every rule about
 * coalescing and redaction is unit-testable on plain values; SessionStore
 * writes what it returns inside the same transaction as the append.
 *
 * This is the only code path that decides what is searchable. Live appends
 * and the backfill of databases that predate the index both feed events
 * through it, so they index identically.
 */

/** A row ends at the first white space past this many characters... */
export const ROW_SOFT_LIMIT = 8 * 1024;

/** ...or here, white space or not. */
export const ROW_HARD_LIMIT = 16 * 1024;

/**
 * How much of a turn's text waits in memory before its rows are written. Long
 * enough that a secret is practically never cut, short enough that redacting
 * and indexing it does not hold up the daemon.
 */
export const WINDOW = 256 * 1024;

/**
 * How much text on each side of a window redaction sees. A secret that only
 * shows as one with what follows it (a quote that closes) is recognized when
 * this much is enough.
 */
export const REDACTION_OVERLAP = 4 * 1024;

/** How much of one prompt, error or tool call is searchable. */
export const MAX_EVENT_TEXT = 1024 * 1024;

/** Derived titles stop here (characters, never splitting a code point). */
export const MAX_DERIVED_TITLE_LENGTH = 80;

/** One full-text row: redacted text, and the inclusive range of the log it came from. */
export interface IndexRow {
  kind: SearchKind;
  text: string;
  firstSeq: number;
  lastSeq: number;
  ts: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Text of every `text` content block of an ACP prompt request, in order. */
export function promptTexts(payload: unknown): string[] {
  const prompt = asRecord(payload)?.prompt;
  if (!Array.isArray(prompt)) {
    return [];
  }
  const texts: string[] = [];
  for (const block of prompt) {
    const record = asRecord(block);
    if (record?.type === "text" && typeof record.text === "string") {
      texts.push(record.text);
    }
  }
  return texts;
}

/** A prompt's pictures and files, in order. */
export function promptAttachments(payload: unknown): Attachment[] {
  const prompt = asRecord(payload)?.prompt;
  return Array.isArray(prompt) ? prompt.flatMap((block) => attachmentOf(block) ?? []) : [];
}

/**
 * The first line of a peer-delivered prompt (Link phase 2) names its sender.
 * It says who sent the message, not what the session is about, so a title
 * skips it.
 */
const PROVENANCE_HEADER = /^\[message from (?:monad session |the human\b)/;

/** The start of a redaction placeholder, as redactSecrets writes it. */
const PLACEHOLDER_START = "[REDACTED:";

/**
 * Cuts a shown line to `max` code points, nothing appended. A cut that lands
 * inside a redaction placeholder drops the partial placeholder, so a title or
 * the last line of a session never ends in half of one.
 */
export function cutShownLine(line: string, max: number): string {
  if (line.length <= max) {
    return line;
  }
  const points = Array.from(line);
  if (points.length <= max) {
    return line;
  }
  const cut = points.slice(0, max).join("");
  // `cut` is a prefix of `line`, so an index into one is an index into both.
  const open = cut.lastIndexOf("[");
  if (open !== -1 && !cut.includes("]", open) && line.startsWith(PLACEHOLDER_START, open)) {
    return cut.slice(0, open).trimEnd();
  }
  return cut;
}

/**
 * Controls, blanks without width, and the marks that make text run the other
 * way: with them a title or a snippet could show as something else. Not those
 * that join letters or emoji.
 */
const UNSEEN = /[\p{Cc}\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/gu;

/** Text as one line that shows what it says. */
export function oneLine(text: string): string {
  return text.replace(UNSEEN, " ").replace(/\s+/g, " ").trim();
}

/**
 * A session title from its first prompt: the first text block's first
 * non-empty line (after any provenance header) as one line, cut to 80
 * characters on a code point boundary with nothing appended. Undefined when
 * the prompt has no usable text, a message of attachments alone for one, so the
 * next prompt gets a turn.
 *
 * The text is redacted BEFORE the line is picked and cut. Cutting first would
 * leave a token's prefix, which no longer matches its pattern (a ghp_ token
 * needs all 36 characters) and so survives redaction; redacting the whole
 * block, with the blocks after it as context, also catches a secret that spans
 * lines or blocks, such as a private key or a quoted multi-line password. A
 * title is shown to other sessions and on the phone, so it gets the same
 * redaction as the index.
 */
export function deriveTitle(payload: unknown): string | undefined {
  const texts = promptTexts(payload);
  const first = (texts[0] ?? "").slice(0, WINDOW);
  const whole = texts.join("\n").slice(0, WINDOW + REDACTION_OVERLAP);
  for (const line of redactSecretsInWindow(whole, 0, first.length, [first.length]).text.split(/\r?\n/)) {
    const shown = oneLine(line);
    if (shown.length === 0 || PROVENANCE_HEADER.test(shown)) {
      continue;
    }
    const title = cutShownLine(shown, MAX_DERIVED_TITLE_LENGTH);
    if (title.length > 0) {
      return title;
    }
  }
  return undefined;
}

/** An agent_message_chunk's text, or undefined for any other event. */
export function agentChunkText(event: EventRecord): string | undefined {
  if (event.kind !== "update") {
    return undefined;
  }
  const update = asRecord(asRecord(event.payload)?.update);
  if (update?.sessionUpdate !== "agent_message_chunk") {
    return undefined;
  }
  const content = asRecord(update.content);
  return content?.type === "text" && typeof content.text === "string" ? content.text : undefined;
}

interface TextRow {
  start: number;
  end: number;
  text: string;
}

/**
 * `text[from, to)` as rows, redacted with the rest of `text` as context, and
 * where the text after them starts. No row ends inside a secret. One that
 * `to` would cut is left for the next rows, or is in these whole when there
 * is nothing before it. A line break goes to each of `breaks` outside a secret,
 * and what one of them or of `ends` cuts off is a secret too.
 */
function redactedRows(
  text: string,
  from: number,
  to: number,
  breaks: number[] = [],
  ends: number[] = breaks,
): { rows: TextRow[]; next: number } {
  const spans = findSecretSpans(text, ends).filter((span) => span.end > from && span.start < to);
  const last = spans.at(-1);
  const cut = last !== undefined && last.end > to;
  const next = !cut ? to : last.start > from ? last.start : last.end;
  const rows: TextRow[] = [];
  let [span, nextBreak] = [0, 0];
  for (let start = from; start < next; ) {
    let end = next;
    if (next - start > ROW_HARD_LIMIT) {
      const space = text.slice(start + ROW_SOFT_LIMIT, start + ROW_HARD_LIMIT).search(/\s/);
      end = start + (space === -1 ? ROW_HARD_LIMIT : ROW_SOFT_LIMIT + space + 1);
      end = spans.find((each) => each.start < end && each.end > end)?.end ?? end;
    }
    let out = "";
    let at = start;
    const copy = (until: number) => {
      for (; (breaks[nextBreak] ?? next) < until; nextBreak += 1) {
        const here = Math.max(at, breaks[nextBreak] as number);
        out += here > at ? `${text.slice(at, here)}\n` : "";
        at = here;
      }
      out += text.slice(at, until);
      at = until;
    };
    for (; (spans[span]?.start ?? end) < end; span += 1) {
      const secret = spans[span] as (typeof spans)[number];
      copy(Math.max(at, secret.start));
      out += `[REDACTED:${secret.id}]`;
      at = Math.max(at, secret.end);
    }
    copy(Math.max(at, end));
    if (out.trim() !== "") {
      rows.push({ start, end, text: out });
    }
    start = end;
  }
  return { rows, next };
}

/**
 * Indexes one session. Agent text waits in memory until its turn ends or a
 * window of it is full, and only then is redacted and written, whole. So a
 * token that arrives in pieces is never searchable in part, and a streamed
 * word costs next to nothing. What waits is lost with the process and comes
 * back from the log, which has it all.
 */
export class SessionIndexer {
  /** Unredacted, as is `context`. */
  private raw = "";
  /** Where each chunk starts in `raw`, and the event it came with. */
  private chunks: { at: number; seq: number; ts: string }[] = [];
  /** Where in `raw` another message begins: the id of its chunks is another one, or a tool call came between. */
  private breaks: number[] = [];
  private messageId: unknown;
  /** The end of what went into rows before `raw`. */
  private context = "";

  constructor(public titled: boolean) {}

  /** True when no text waits: the index then has everything up to the last event. */
  get idle(): boolean {
    return this.raw === "";
  }

  /**
   * - prompt: ends the turn before it, then rows of all its text blocks. The
   *   first prompt of an untitled session names it.
   * - agent_message_chunk: waits. Thought chunks are not indexed (they are the
   *   model's scratch work, and noisy).
   * - tool_call / tool_call_update: the title and the paths, only when either
   *   is present. Tool output is never indexed.
   * - error: ends the turn, then its message.
   * - turn_ended, closed: end the turn.
   */
  feed(event: EventRecord): { rows: IndexRow[]; title?: string } {
    const { seq, ts } = event;
    const rowsOf = (kind: SearchKind, parts: string[]): IndexRow[] => {
      const text = parts.join("\n");
      const ends: number[] = [];
      for (const part of parts.slice(0, 50)) {
        ends.push((ends.at(-1) ?? -1) + 1 + part.length);
      }
      const to = Math.min(text.length, MAX_EVENT_TEXT);
      const { rows } = redactedRows(text.slice(0, MAX_EVENT_TEXT + REDACTION_OVERLAP), 0, to, [], ends.filter((end) => end <= to));
      return rows.map((row) => ({ kind, text: row.text, firstSeq: seq, lastSeq: seq, ts }));
    };
    switch (event.kind) {
      case "prompt": {
        const rows = [...this.finish(), ...rowsOf("prompt", promptTexts(event.payload))];
        const title = this.titled ? undefined : deriveTitle(event.payload);
        this.titled ||= title !== undefined;
        return { rows, title };
      }
      case "update": {
        const chunk = agentChunkText(event);
        if (chunk !== undefined) {
          if (chunk !== "") {
            const { messageId } = asRecord(asRecord(event.payload)?.update) ?? {};
            if (messageId !== this.messageId) {
              this.breakHere();
            }
            this.messageId = messageId;
            this.chunks.push({ at: this.raw.length, seq, ts });
            this.raw += chunk;
          }
          return { rows: this.raw.length >= WINDOW + REDACTION_OVERLAP ? this.take(false) : [] };
        }
        const update = toolCallUpdate(event);
        if (update === undefined) {
          return { rows: [] };
        }
        if (update.sessionUpdate === "tool_call") {
          this.breakHere();
        }
        const title = typeof update.title === "string" ? update.title.trim() : "";
        return { rows: rowsOf("tool", [title, ...toolCallPaths(update)].filter((part) => part !== "")) };
      }
      case "error": {
        const message = asRecord(event.payload)?.message;
        return { rows: [...this.finish(), ...rowsOf("error", typeof message === "string" ? [message.trim()] : [])] };
      }
      case "turn_ended":
      case "closed":
        return { rows: this.finish() };
      default:
        return { rows: [] };
    }
  }

  /** The text that waits, as rows: its turn is over. */
  finish(): IndexRow[] {
    const rows = this.take(true);
    this.context = "";
    return rows;
  }

  private breakHere(): void {
    if (!this.idle && this.breaks.at(-1) !== this.raw.length) {
      this.breaks.push(this.raw.length);
    }
  }

  private take(all: boolean): IndexRow[] {
    const rows: IndexRow[] = [];
    while (this.raw !== "" && (all || this.raw.length >= WINDOW + REDACTION_OVERLAP)) {
      const before = this.context.length;
      const to = before + Math.min(this.raw.length, WINDOW);
      const text = this.context + this.raw.slice(0, WINDOW + REDACTION_OVERLAP);
      const breaks = this.breaks.map((at) => at + before);
      const { rows: taken, next } = redactedRows(text, before, to, breaks);
      const length = next - before;
      let chunk = 0;
      const chunkAt = (position: number) => {
        while ((this.chunks[chunk + 1]?.at ?? Number.POSITIVE_INFINITY) <= position) {
          chunk += 1;
        }
        return this.chunks[chunk] as (typeof this.chunks)[number];
      };
      for (const { start, end, text } of taken) {
        const { seq: firstSeq, ts } = chunkAt(start - before);
        rows.push({ kind: "agent", text, firstSeq, lastSeq: chunkAt(end - before - 1).seq, ts });
      }
      this.context = text.slice(0, next).slice(-REDACTION_OVERLAP);
      this.raw = this.raw.slice(length);
      const last = this.chunks.findLastIndex(({ at }) => at <= length);
      this.chunks = this.raw === "" ? [] : this.chunks.slice(last).map((each) => ({ ...each, at: Math.max(0, each.at - length) }));
      this.breaks = this.breaks.filter((at) => at > length).map((at) => at - length);
    }
    return rows;
  }
}

/** How much of a query is read. */
const MAX_QUERY_LENGTH = 1000;

/** Most words of one term or phrase, and of all of them; SQLite compares each with every place of the others. */
const MAX_TERM_WORDS = 16;
const MAX_QUERY_WORDS = 32;

const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** A high surrogate with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** True when the tokenizer would find at least one token in the text. */
function hasToken(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

interface QueryPart {
  value: string;
  phrase: boolean;
  words: string[];
}

/** The terms and phrases of a query that are searched for (see toFtsQuery). */
function queryParts(input: string): QueryPart[] {
  // NUL never belongs in a query; the rest of the control range is harmless
  // inside a quoted string. A lone UTF-16 surrogate (JSON `"\ud800"` decodes
  // to one) is not: bun:sqlite encodes it together with the code unit after
  // it, so a lone high surrogate before the closing `"` swallows the quote
  // and the query escapes its quoting. Both become separators.
  const text = input.slice(0, MAX_QUERY_LENGTH).replace(LONE_SURROGATE, " ").replace(/\0/g, " ");
  const parts: QueryPart[] = [];
  let left = MAX_QUERY_WORDS;
  const add = (value: string, phrase: boolean) => {
    if (!hasToken(value) || left === 0) {
      return;
    }
    const words = [...value.matchAll(WORD)];
    const beyond = words[Math.min(MAX_TERM_WORDS, left)];
    const kept = words.slice(0, Math.min(MAX_TERM_WORDS, left)).map(([word]) => word);
    left -= kept.length;
    parts.push({ value: beyond === undefined ? value : value.slice(0, beyond.index).trimEnd(), phrase, words: kept });
  };
  let i = 0;
  while (i < text.length && left > 0) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      const close = text.indexOf('"', i + 1);
      if (close !== -1) {
        add(text.slice(i + 1, close), true);
        i = close + 1;
        continue;
      }
      // An unbalanced quote is just a character of the next term.
    }
    let end = i;
    while (end < text.length && !/\s/.test(text[end] ?? "")) {
      end += 1;
    }
    add(text.slice(i, end), false);
    i = end;
  }
  return parts;
}

/**
 * Turns free text into a safe FTS5 MATCH expression. User text is NEVER
 * passed to MATCH as written: FTS5 query syntax (AND, OR, NOT, NEAR, `*`,
 * `^`, `:`, `-`, parentheses, column filters) would let a query error out or
 * mean something its author did not type.
 *
 * Rules: `"quoted phrases"` are kept as phrases; everything else splits on
 * whitespace into terms. Every phrase and term is wrapped in double quotes
 * (an embedded `"` doubled), which makes FTS5 read it as a plain string to
 * tokenize, operators included. A term with no letter or digit is dropped.
 * The last element gets a trailing `*` (prefix match, so search-as-you-type
 * works) when it is a bare term, not when it is a phrase the user quoted.
 * Elements join with spaces, which FTS5 reads as AND, or with OR. A query is
 * read up to 1,000 characters and 32 words, 16 of one element. Returns
 * undefined when nothing searchable is left, and the caller returns no hits.
 */
export function toFtsQuery(input: string, join: "all" | "any" = "all"): string | undefined {
  const parts = queryParts(input);
  if (parts.length === 0) {
    return undefined;
  }
  return parts
    .map(({ value, phrase }, index) => {
      const quoted = `"${value.replace(/"/g, '""')}"`;
      return index === parts.length - 1 && !phrase ? `${quoted}*` : quoted;
    })
    .join(join === "all" ? " " : " OR ");
}

/** Snippet highlight markers around each matched word. */
export const SNIPPET_OPEN = "\u00ab";
export const SNIPPET_CLOSE = "\u00bb";

/** Characters of a snippet, about. */
const SNIPPET_LENGTH = 160;

/** A word as the index compares it, roughly: no case, no accents. */
const fold = (word: string) =>
  (/[^\x20-\x7e]/.test(word) ? word.normalize("NFD").replace(/\p{M}+/gu, "") : word).toLowerCase();

/** Without the endings the index's stemmer takes off. Rough: it only decides what a snippet marks. */
const stem = (word: string) => {
  const root = word.replace(/(?:ings?|ed|ions?|ies|es|s|e|y)$/, "");
  return root.length >= 3 ? root : word;
};

/**
 * The words of a query as foldedHasWords looks for them: without case or
 * accents, each once, at most as many as a search reads, each after a space.
 * Read once per search, not once per title.
 */
export function queryWords(query: string): string[] {
  return [...new Set(queryParts(query).flatMap(({ words }) => words.map((word) => ` ${fold(word)}`)))];
}

/**
 * The words of `text` without case or accents, each after a space (a folded
 * word has none), for foldedHasWords: a title is folded once, not at every
 * search. Empty for a text without a word.
 */
export function foldedWords(text: string): string {
  return [...text.matchAll(WORD)].map(([word]) => ` ${fold(word)}`).join("");
}

/**
 * Whether every one of `wanted` (queryWords) begins a word of `folded`
 * (foldedWords): how a title is found, which is not in the index when a
 * person set it. False when the query has no word.
 */
export function foldedHasWords(folded: string, wanted: readonly string[]): boolean {
  return wanted.length > 0 && wanted.every((each) => folded.includes(each));
}

/**
 * The part of a row where most of the query's words are close together, as one
 * line, with those words marked. Not SQLite's snippet(), whose time grows with
 * the square of the matches in a row: one message of "the the the" took
 * minutes.
 */
export function snippetOf(text: string, query: string): string {
  const wanted = [...new Set(queryParts(query).flatMap(({ words }) => words.map((word) => stem(fold(word)))))];
  const found: { start: number; end: number; which: number }[] = [];
  for (const match of text.matchAll(WORD)) {
    const word = fold(match[0]);
    const which = wanted.findIndex((each) => word.startsWith(each));
    if (which !== -1) {
      found.push({ start: match.index, end: match.index + match[0].length, which });
    }
    if (found.length === 500) {
      break;
    }
  }
  // The most different words, and of those the place where they are closest.
  let best = { at: 0, words: 0, length: 0 };
  for (const [first, { start }] of found.entries()) {
    const seen = new Set<number>();
    let length = 0;
    for (const { end, which } of found.slice(first, first + 50)) {
      if (end > start + SNIPPET_LENGTH) {
        break;
      }
      if (!seen.has(which)) {
        seen.add(which);
        length = end - start;
      }
    }
    if (seen.size > best.words || (seen.size === best.words && length < best.length)) {
      best = { at: start, words: seen.size, length };
    }
  }
  // From a little before it, with whole words at both ends where white space is near enough.
  const before = text.slice(Math.max(0, best.at - 40), best.at);
  const from = best.at <= 40 ? 0 : best.at - before.length + before.search(/\s/) + 1;
  const after = text.slice(best.at, best.at + SNIPPET_LENGTH);
  const to = best.at + SNIPPET_LENGTH >= text.length ? text.length : best.at + Math.max(after.search(/\s\S*$/), best.length, 1);
  let out = "";
  let at = from;
  for (const { start, end } of found) {
    if (start >= at && end <= to) {
      out += `${text.slice(at, start)}${SNIPPET_OPEN}${text.slice(start, end)}${SNIPPET_CLOSE}`;
      at = end;
    }
  }
  out += text.slice(at, to);
  return `${from > 0 ? "..." : ""}${oneLine(out)}${to < text.length ? "..." : ""}`;
}
