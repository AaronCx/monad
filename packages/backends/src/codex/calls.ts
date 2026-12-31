import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk";
import { containmentOf, pathWithin, PIECE_KEY, PRINTED_META_KEY, type PrintedEnd, printedPiece, resolvePhysicalPath } from "@aaroncx/engine";
import { NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY, UNREAD_META_KEY } from "@aaroncx/protocol";
import { isThere, PRINTED_ALL } from "./gate.ts";

/**
 * What Codex says of a call, put together. codex-acp 2.17.0 says it in two messages with the same id: the call, with the diffs
 * of a patch, and the question, with the files and the command's folder. Neither names the tool, and neither says that a yes to
 * a command can count outside the sandbox. A person decides about both together, so the question gets what the call said
 * (decision record 0020). One whose call monad did not see stays as it is: then its card says what is missing.
 */

const OUTSIDE = "where it can do all that you can on this computer, the network included.";
const MAY_LEAVE = `With a yes Codex may also run this outside its sandbox, ${OUTSIDE}`;
const TRIED = `Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, ${OUTSIDE}`;
const NO_SANDBOX = `Codex runs this without its sandbox, ${OUTSIDE}`;
/** What the adapter's own answer to `/status` says of the sandbox. It goes by its mode there, which the gate does not. */
const ITS_SANDBOX = /^\*\*Sandbox:\*\* \S+/m;

type Diff = Extract<ToolCallContent, { type: "diff" }>;

interface Call {
  title: string;
  /** What Codex runs: a shell with the command as one word. Absent for a patch, and for a command that Codex calls a read. */
  line?: string;
  cwd?: string;
  diffs: Diff[];
  /** The line that got a yes. */
  allowed?: string;
  /** What the question said of a change that got one. Codex calls every change "Editing files", also when it is over. */
  change?: string;
  sessionId: string;
  printed: Printed;
}

/** As much of what a command prints as Claude Code gives its model: the rest helps nobody on a phone. Half of it is the beginning. */
const PRINTED_MAX = 30_000;
const HALF = PRINTED_MAX / 2;
/** Where Codex itself leaves the middle out: it keeps 1 MiB of what a command prints. */
const CUT = /\n\.\.\. \d+ bytes omitted \.\.\.\n/;
const left = (text: string): string => {
  const { length } = text.replace(CUT, "");
  return `\n[${length < text.length ? "More than " : ""}${length} characters are left out here]\n`;
};
/** So many of the first and of the last characters of a text, and between them how much is left out. */
const shortened = (text: string, first: number, last: number): string =>
  text.length <= first + last ? text : text.slice(0, first) + left(text.slice(first, text.length - last)) + text.slice(text.length - last);
/** What a person sees who watches a command that prints more than the beginning. */
const LATER = "\n[The rest comes when the command has ended.]";

/** A text that every reader takes: with another sign for the half of a letter that a cut left. */
const whole = (text: string): string => Buffer.from(text).toString();

/** What a command prints: the beginning of it while it runs, how much of that is in the log, and all of it with the end. */
class Printed {
  private first = "";
  private isLonger = false;
  private logged = 0;
  private isNoted = false;
  /** How many pieces the log has, and what waits to be the next one. */
  pieces = 0;
  timer?: Timer;
  /** What Codex says at the end. */
  all?: string;

  add(data: string): void {
    this.isLonger ||= this.first.length + data.length > HALF;
    this.first += data.slice(0, HALF - this.first.length);
  }

  /** The next piece: what the log does not have yet of the beginning, or the word that the rest comes later. Undefined where it has both. */
  get next(): { data: string; isNote: boolean } | undefined {
    const data = this.first.slice(this.logged);
    const isNote = data === "" && this.isLonger && !this.isNoted;
    return data === "" && !isNote ? undefined : { data: isNote ? LATER : whole(data), isNote };
  }

  /** The log has the next piece. */
  took({ isNote }: { isNote: boolean }): void {
    this.isNoted ||= isNote;
    if (!isNote) {
      this.logged = this.first.length;
      this.pieces += 1;
    }
  }

  /**
   * What the end of the command says beside its pieces. They are where they stand in the whole text, or in what Codex left out of it.
   * Where they are not of this text at all, it comes after them: a command can run twice under one name, first in the sandbox.
   */
  get end(): PrintedEnd {
    const { all = this.first, pieces } = this;
    const shown = this.first.slice(0, this.logged);
    const at = all.indexOf(shown);
    const cut = at === -1 ? CUT.exec(all) : null;
    const gap = cut === null ? 0 : cut.index + cut[0].length;
    const before = shortened(all.slice(0, at === -1 ? gap : at), HALF, 0);
    const after = shortened(all.slice(at === -1 ? gap : at + shown.length), cut === null ? HALF - shown.length : 0, HALF);
    return { pieces, ...(before === "" ? {} : { before: whole(before) }), after: whole(after) };
  }
}

/** The shells that a computer brings along. Any other program with these words can be anything. */
const SHELL = /^(\/usr)?\/bin\/(ba|z|da)?sh$/;

/** The words of a command line, where every shell reads the same ones; undefined where one would do more than split it. */
function wordsOf(line: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at] as string;
    if (char === " ") {
      words.push(...(word === undefined ? [] : [word]));
      word = undefined;
      continue;
    }
    word ??= "";
    if (char === "'") {
      const end = line.indexOf("'", at + 1);
      if (end === -1) {
        return undefined;
      }
      word += line.slice(at + 1, end);
      at = end;
    } else if (char === '"') {
      const [quoted, inner] = /^"((?:[^"\\$`]|\\["\\$`])*)"/.exec(line.slice(at)) ?? [];
      if (quoted === undefined || inner === undefined) {
        return undefined;
      }
      word += inner.replace(/\\(.)/gs, "$1");
      at += quoted.length - 1;
    } else if (/[\w@%+=:,./-]/.test(char)) {
      word += char;
    } else {
      return undefined;
    }
  }
  return [...words, ...(word === undefined ? [] : [word])];
}

/** The command that Codex gave to one of the computer's shells, or undefined where the line is anything else. */
export function scriptOf(line: string): string | undefined {
  const [shell = "", flag = "", script, ...more] = wordsOf(line) ?? [];
  return SHELL.test(shell) && /^-l?c$/.test(flag) && more.length === 0 ? script : undefined;
}

const kindOf = ({ _meta }: Diff): unknown => _meta?.kind;

/** The adapter shows no longer change than this either. */
const SHOWN_MAX = 1024 * 1024;

/** The text that a file has now, or undefined where a card cannot show it: it is too large, no text or no file, or closed to monad. */
function textOf(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= SHOWN_MAX ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a path leads into the folder. What monad itself reads for a card goes into its log, and a link can lead anywhere. */
function leadsInto(folder: string, path: string): boolean {
  const [root, place] = [resolvePhysicalPath(folder), resolvePhysicalPath(path)];
  return root !== undefined && place !== undefined && containmentOf(root, place) === "inside";
}

/** What a patch does, in words for each file, and which of its diffs a person can read as a change. */
interface PatchRead {
  words: string[];
  kinds: Set<"edit" | "delete" | "move">;
  /** The text of each file that a new one takes the place of. */
  replaced: Map<string, string>;
  /** The files of which the diffs show places, and not all. */
  parts: Set<string>;
  /** What the diffs, the question and the disk do not say alike, or not at all. */
  unread: string[];
}

/** Whether a question is about a change of files. A no to such a one ends Codex's answer, and a no to a command does not. */
const isChange = ({ toolCall }: RequestPermissionRequest): boolean => toolCall.kind === "edit";

export class CodexCalls {
  private readonly calls = new Map<string, Call>();
  /** The commands that got a yes and whose end Codex has not reported. */
  private readonly started = new Set<string>();
  /** Those of them that the log has as left behind. */
  private readonly told = new Set<string>();
  /** Whether a change got a no since the last message. */
  refusedChange = false;
  /** Whether the answer to the last message has no sandbox, because nothing asked as it went out. A person can be asked there after that. */
  hasNoSandbox = false;

  private closed = false;

  /** `folder` is the session's. `say` puts a piece of what a command prints into the log, about every `everyMs` while it runs. */
  constructor(
    private readonly folder: string,
    private readonly say: (piece: SessionNotification) => void = () => {},
    private readonly everyMs = 1_000,
  ) {}

  /** Whether a command still runs, also one that Codex left behind as it ended an answer. */
  get running(): boolean {
    return this.started.size > 0;
  }

  /** Whether one was left behind that this has not been asked about before. */
  leftBehind(): boolean {
    const more = [...this.started].filter((id) => !this.told.has(id));
    more.forEach((id) => this.told.add(id));
    return more.length > 0;
  }

  /** A new message goes out. Of what was before it only a command that still runs can say more. */
  begin(): void {
    this.refusedChange = false;
    for (const id of this.calls.keys()) {
      if (!this.started.has(id)) {
        this.calls.delete(id);
      }
    }
  }

  /** Codex is gone. What is known of a command that ran goes into the log, and nothing after that. */
  close(): void {
    for (const [id, { printed, sessionId }] of this.calls) {
      if (printed.timer !== undefined) {
        this.piece(sessionId, id, printed);
        clearTimeout(printed.timer);
      }
    }
    this.closed = true;
  }

  /** The next piece of what a command prints goes into the log. One that the log did not take is tried again. */
  private piece(sessionId: string, id: string, printed: Printed): void {
    clearTimeout(printed.timer);
    printed.timer = undefined;
    const { next } = printed;
    if (next !== undefined) {
      try {
        this.say(printedPiece(sessionId, id, next.data, next.isNote));
        printed.took(next);
      } catch (error) {
        console.error(`monadd: the log did not take what a command of Codex's prints: ${(error as Error).message}`);
      }
      this.wait(sessionId, id, printed);
    }
  }

  /** The longer a command runs, the longer is the wait for its next piece: an hour of it makes some hundreds. */
  private wait(sessionId: string, id: string, printed: Printed): void {
    if (printed.next !== undefined && !this.closed) {
      printed.timer ??= setTimeout(() => this.piece(sessionId, id, printed), this.everyMs * (1 + printed.pieces / 30));
    }
  }

  /**
   * An update as the log gets it. Codex sends what a command prints in very many pieces, so they are put together: the log gets one
   * from time to time, and with the end what it does not have by then, which is all of a command that is over at once
   * (printed.ts in the engine). Undefined for a piece of Codex's.
   */
  update(params: SessionNotification): SessionNotification | undefined {
    const { update } = params;
    if (this.hasNoSandbox && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.messageId == null) {
      // The adapter's own words: what the model says has an id.
      const text = update.content.text.replace(ITS_SANDBOX, "**Sandbox:** off while nothing asks");
      return { ...params, update: { ...update, content: { ...update.content, text } } };
    }
    if (update.sessionUpdate === "tool_call") {
      const input = (update.rawInput ?? {}) as { command?: unknown; cwd?: unknown };
      this.calls.set(update.toolCallId, {
        title: update.title,
        ...(typeof input.command === "string" ? { line: input.command } : {}),
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
        diffs: (update.content ?? []).filter((part) => part.type === "diff"),
        sessionId: params.sessionId,
        printed: new Printed(),
      });
      return params;
    }
    const call = update.sessionUpdate === "tool_call_update" ? this.calls.get(update.toolCallId) : undefined;
    if (update.sessionUpdate !== "tool_call_update" || call === undefined) {
      return params;
    }
    const { [PIECE_KEY]: delta, ..._meta } = update._meta ?? {};
    const { data } = (delta ?? {}) as { data?: unknown };
    const { printed } = call;
    const isOver = update.status === "completed" || update.status === "failed";
    if (typeof data === "string" && (isOver || data.startsWith(PRINTED_ALL))) {
      // With the end itself it is there where no piece came before.
      printed.all = isOver ? data : data.slice(PRINTED_ALL.length);
    } else if (typeof data === "string") {
      printed.add(data);
    }
    if (!isOver) {
      if (typeof data !== "string") {
        return params;
      }
      this.wait(params.sessionId, update.toolCallId, printed);
      return undefined;
    }
    clearTimeout(printed.timer);
    this.started.delete(update.toolCallId);
    this.calls.delete(update.toolCallId);
    const { end } = printed;
    const text = (end.before ?? "") + end.after;
    const said = text === "" && call.change !== undefined && update.status === "failed" ? "Codex did not finish this change." : text;
    const content: ToolCallContent[] = [...(update.content ?? []), ...(end.pieces > 0 || said === "" ? [] : [{ type: "content" as const, content: { type: "text" as const, text: said } }])];
    const meta = end.pieces > 0 ? { ..._meta, [PRINTED_META_KEY]: end } : _meta;
    return { ...params, update: { title: call.change ?? call.title, ...update, ...(update._meta || end.pieces > 0 ? { _meta: meta } : {}), ...(content.length === 0 ? {} : { content }) } };
  }

  /** The question with what its call said, and what a no does. */
  question(params: RequestPermissionRequest): RequestPermissionRequest {
    const call = this.calls.get(params.toolCall.toolCallId);
    if (isChange(params)) {
      const asked = { ...params, _meta: { ...params._meta, [NO_ENDS_ANSWER_META_KEY]: true } };
      return call === undefined ? asked : this.patch(asked, call);
    }
    return call === undefined ? params : this.command(params, call);
  }

  /**
   * What became of a question: `params` as Codex asked it, `asked` as the person saw it. Gives the question once more where the
   * files of a change with a yes are not as they were then, because Codex would go by what they are now.
   */
  answered(params: RequestPermissionRequest, asked: RequestPermissionRequest, { outcome }: RequestPermissionResponse): RequestPermissionRequest | undefined {
    const { toolCall, options } = params;
    const chosen = outcome.outcome === "selected" ? options.find(({ optionId }) => optionId === outcome.optionId)?.kind : undefined;
    const isYes = chosen?.startsWith("allow") === true;
    if (isChange(params)) {
      this.refusedChange ||= chosen !== undefined && !isYes;
      // Of a call that is over nothing is left to say, and Codex does nothing with the answer.
      const call = this.calls.get(toolCall.toolCallId);
      const now = isYes && call ? this.question(params) : asked;
      if (!isDeepStrictEqual(now, asked)) {
        return now;
      }
      if (call) {
        call.change = isYes ? (asked.toolCall.title ?? call.title) : undefined;
      }
      return undefined;
    }
    if (isYes) {
      this.started.add(toolCall.toolCallId);
      const call = this.calls.get(toolCall.toolCallId);
      if (call) {
        call.allowed = lineOf(toolCall);
      }
    }
    return undefined;
  }

  private command(params: RequestPermissionRequest, call: Call): RequestPermissionRequest {
    const { toolCall } = params;
    const line = lineOf(toolCall);
    const input = toolCall.rawInput as { cwd?: unknown };
    if (line === undefined || (call.line !== undefined && (call.line !== line || call.cwd !== input.cwd))) {
      return params;
    }
    const command = scriptOf(line) ?? line;
    // The same command of the same call, after a yes: only a sandbox that stopped it has Codex ask twice.
    const description = this.hasNoSandbox ? NO_SANDBOX : call.allowed === line ? TRIED : MAY_LEAVE;
    return { ...params, toolCall: { ...toolCall, name: "exec_command", kind: "execute", title: command, rawInput: { ...input, command, description } } };
  }

  private patch(params: RequestPermissionRequest, call: Call): RequestPermissionRequest {
    const { toolCall, _meta } = params;
    const { words, kinds, replaced, parts, unread } = this.readPatch(call.diffs, toolCall.locations?.map(({ path }) => path) ?? []);
    const before = _meta?.[UNREAD_META_KEY];
    const left = [...(typeof before === "string" ? [before] : []), ...new Set(unread)].join(", ");
    // An empty file that goes or moves is no change of a text. A new one has no old text.
    const diffs = call.diffs.map((diff) => (replaced.has(diff.path) ? { ...diff, oldText: replaced.get(diff.path) } : diff));
    const content = diffs.filter(({ oldText, newText }) => oldText !== newText);
    const [first] = kinds;
    const isPlain = first === "edit" && kinds.size === 1 && content.length > 0;
    const more = words.length - 3;
    return {
      ...params,
      _meta: { ..._meta, ...(left === "" ? {} : { [UNREAD_META_KEY]: left }), ...(parts.size === 0 ? {} : { [PARTS_META_KEY]: [...parts] }) },
      toolCall: {
        ...toolCall,
        name: "apply_patch",
        kind: kinds.size === 1 ? first : "edit",
        title: words.length === 0 ? toolCall.title : words.slice(0, 3).join(", ") + (more > 0 ? ` and ${more} more` : ""),
        ...(isPlain || words.length === 0 ? {} : { rawInput: words.join("\n") }),
        ...(content.length === 0 ? {} : { content }),
      },
    };
  }

  /**
   * What happens to each file of a question. Its files are those of the patch in order, a file that moves with its new place
   * behind it, and each diff names the place that its file has in the end. A file without a diff can be one that moves, or one
   * whose diff the adapter left out because it is too large: it moves only where nothing is at the new place yet.
   *
   * Codex goes by what is there when it does it: a new file takes the place of one that is there, and what is deleted is what
   * the file has then. Its diff says neither, so monad looks itself, each time that it makes the question.
   *
   * Of a file that changes there is a diff for each place, with a line before and after it. All of a short file can be in one, and
   * that is so only where monad finds the same text in the file.
   */
  private readPatch(diffs: Diff[], files: string[]): PatchRead {
    const read: PatchRead = { words: [], kinds: new Set(), replaced: new Map(), parts: new Set(), unread: [] };
    const say = (file: string) => {
      const path = pathWithin(this.folder, file);
      return /^[^\s"',]+$/.test(path) ? path : JSON.stringify(path);
    };
    const untold = (paths: string[]) => read.unread.push(...paths.map((path) => `the changes of ${say(path)}`));
    const strange: string[] = [];
    let next = 0;
    for (const path of new Set(diffs.map((diff) => diff.path))) {
      const at = files.indexOf(path, next);
      if (at === -1) {
        strange.push(`a change of ${say(path)} that the question does not name`);
        continue;
      }
      const parts = diffs.filter((diff) => diff.path === path);
      const [kind, before] = [parts[0] && kindOf(parts[0]), files.slice(next, at)];
      const [from] = before;
      next = at + 1;
      const showsAll = (now: string | undefined) => parts.length === 1 && parts[0]?.oldText === now;
      if (new Set(parts.map(kindOf)).size > 1) {
        // Two things at one place, and only one of them would be in the words.
        untold([path]);
      }
      if (kind === "update" && from !== undefined && before.length === 1 && !isThere(path) && isThere(from)) {
        const changes = parts.some(({ oldText, newText }) => oldText !== newText);
        read.words.push(`Move ${say(from)} to ${say(path)}${changes ? " and change it" : ""}`);
        read.kinds.add("move");
        if (changes && !showsAll(textOf(from))) {
          read.parts.add(path);
        }
        continue;
      }
      untold(before);
      const isReplaced = kind === "add" && isThere(path);
      const now = kind !== "add" || (isReplaced && leadsInto(this.folder, path)) ? textOf(path) : undefined;
      if (isReplaced ? now === undefined : kind === "delete" && !showsAll(now)) {
        read.unread.push(`the text that ${say(path)} has now`);
      } else if (isReplaced) {
        read.replaced.set(path, now as string);
      } else if (kind !== "add" && !showsAll(now)) {
        read.parts.add(path);
      }
      read.words.push(`${isReplaced ? "Replace" : kind === "add" ? "Add" : kind === "delete" ? "Delete" : "Change"} ${say(path)}`);
      read.kinds.add(kind === "delete" ? "delete" : "edit");
    }
    untold(files.slice(next));
    read.unread.push(...strange);
    return read;
  }
}

function lineOf({ rawInput }: RequestPermissionRequest["toolCall"]): string | undefined {
  const { command } = (rawInput ?? {}) as { command?: unknown };
  return typeof command === "string" ? command : undefined;
}
