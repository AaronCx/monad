import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk";
import { containmentOf, pathWithin, resolvePhysicalPath } from "@aaroncx/engine";
import { UNREAD_META_KEY } from "@aaroncx/protocol";
import { isThere } from "./gate.ts";

/**
 * What Codex says of a call, put together. codex-acp 2.17.0 says it in two messages with the same id: the call, with the diffs
 * of a patch, and the question, with the files and the command's folder. Neither names the tool, and neither says that a yes to
 * a command can count outside the sandbox. A person decides about both together, so the question gets what the call said
 * (decision record 0020). One whose call monad did not see stays as it is: then its card says what is missing.
 */

const OUTSIDE = "where it can do all that you can on this computer, the network included.";
const MAY_LEAVE = `With a yes Codex may also run this outside its sandbox, ${OUTSIDE}`;
const TRIED = `Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, ${OUTSIDE}`;

type Diff = Extract<ToolCallContent, { type: "diff" }>;

interface Call {
  title: string;
  /** What Codex runs: a shell with the command as one word. Absent for a patch, and for a command that Codex calls a read. */
  line?: string;
  cwd?: string;
  diffs: Diff[];
  /** The line that got a yes. */
  allowed?: string;
  printed: Printed;
}

/** As much of what a command prints as Claude Code gives its model: the rest helps nobody on a phone. */
const PRINTED_MAX = 30_000;

/** What a command printed: the beginning and the end of a long text. */
class Printed {
  private first = "";
  private last = "";
  private total = 0;

  add(data: string): void {
    const free = PRINTED_MAX / 2 - this.first.length;
    this.total += data.length;
    this.first += data.slice(0, Math.max(0, free));
    this.last = (this.last + data.slice(Math.max(0, free))).slice(-PRINTED_MAX / 2);
  }

  get text(): string {
    const left = this.total - this.first.length - this.last.length;
    return left === 0 ? this.first + this.last : `${this.first}\n[${left} characters are left out here]\n${this.last}`;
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
  /** What the diffs, the question and the disk do not say alike, or not at all. */
  unread: string[];
}

export class CodexCalls {
  private readonly calls = new Map<string, Call>();
  /** The commands that got a yes and whose end Codex has not reported. */
  private readonly started = new Set<string>();
  /** Those of them that the log has as left behind. */
  private readonly told = new Set<string>();
  /** Whether a change got a no since the last message. */
  refusedChange = false;

  /** `folder` is the session's. */
  constructor(private readonly folder: string) {}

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

  /**
   * An update as the log gets it. Codex sends what a command prints in a form of its own and piece by piece, which no client of
   * monad's shows: it goes with the end of the command, where every client looks for it. Undefined for such a piece.
   */
  update(params: SessionNotification): SessionNotification | undefined {
    const { update } = params;
    if (update.sessionUpdate === "tool_call") {
      const input = (update.rawInput ?? {}) as { command?: unknown; cwd?: unknown };
      this.calls.set(update.toolCallId, {
        title: update.title,
        ...(typeof input.command === "string" ? { line: input.command } : {}),
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
        diffs: (update.content ?? []).filter((part) => part.type === "diff"),
        printed: new Printed(),
      });
      return params;
    }
    const call = update.sessionUpdate === "tool_call_update" ? this.calls.get(update.toolCallId) : undefined;
    if (update.sessionUpdate !== "tool_call_update" || call === undefined) {
      return params;
    }
    const { terminal_output_delta: delta, ..._meta } = update._meta ?? {};
    const { data } = (delta ?? {}) as { data?: unknown };
    if (typeof data === "string") {
      call.printed.add(data);
    }
    if (update.status !== "completed" && update.status !== "failed") {
      return typeof data === "string" ? undefined : params;
    }
    this.started.delete(update.toolCallId);
    this.calls.delete(update.toolCallId);
    const { text } = call.printed;
    const content: ToolCallContent[] = [...(update.content ?? []), ...(text === "" ? [] : [{ type: "content" as const, content: { type: "text" as const, text } }])];
    return { ...params, update: { title: call.title, ...update, ...(update._meta ? { _meta } : {}), ...(content.length === 0 ? {} : { content }) } };
  }

  /** The question with what its call said. */
  question(params: RequestPermissionRequest): RequestPermissionRequest {
    const { toolCall } = params;
    const call = this.calls.get(toolCall.toolCallId);
    if (call === undefined) {
      return params;
    }
    return toolCall.kind === "edit" ? this.patch(params, call) : this.command(params, call);
  }

  /**
   * What became of a question: `params` as Codex asked it, `asked` as the person saw it. Gives the question once more where the
   * files of a change with a yes are not as they were then, because Codex would go by what they are now.
   */
  answered(params: RequestPermissionRequest, asked: RequestPermissionRequest, { outcome }: RequestPermissionResponse): RequestPermissionRequest | undefined {
    const { toolCall, options } = params;
    const chosen = outcome.outcome === "selected" ? options.find(({ optionId }) => optionId === outcome.optionId)?.kind : undefined;
    const isYes = chosen?.startsWith("allow") === true;
    if (toolCall.kind === "edit") {
      this.refusedChange ||= chosen !== undefined && !isYes;
      // Of a call that is over nothing is left to say, and Codex does nothing with the answer.
      const now = isYes && this.calls.has(toolCall.toolCallId) ? this.question(params) : asked;
      return isDeepStrictEqual(now, asked) ? undefined : now;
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
    const description = call.allowed === line ? TRIED : MAY_LEAVE;
    return { ...params, toolCall: { ...toolCall, name: "exec_command", kind: "execute", title: command, rawInput: { ...input, command, description } } };
  }

  private patch(params: RequestPermissionRequest, call: Call): RequestPermissionRequest {
    const { toolCall, _meta } = params;
    const { words, kinds, replaced, unread } = this.readPatch(call.diffs, toolCall.locations?.map(({ path }) => path) ?? []);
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
      ...(left === "" ? {} : { _meta: { ..._meta, [UNREAD_META_KEY]: left } }),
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
   */
  private readPatch(diffs: Diff[], files: string[]): PatchRead {
    const read: PatchRead = { words: [], kinds: new Set(), replaced: new Map(), unread: [] };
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
      if (new Set(parts.map(kindOf)).size > 1) {
        // Two things at one place, and only one of them would be in the words.
        untold([path]);
      }
      if (kind === "update" && from !== undefined && before.length === 1 && !isThere(path) && isThere(from)) {
        const changes = parts.some(({ oldText, newText }) => oldText !== newText);
        read.words.push(`Move ${say(from)} to ${say(path)}${changes ? " and change it" : ""}`);
        read.kinds.add("move");
        continue;
      }
      untold(before);
      const isReplaced = kind === "add" && isThere(path);
      const now = kind === "delete" || (isReplaced && leadsInto(this.folder, path)) ? textOf(path) : undefined;
      if (isReplaced ? now === undefined : kind === "delete" && now !== parts[0]?.oldText) {
        read.unread.push(`the text that ${say(path)} has now`);
      } else if (isReplaced) {
        read.replaced.set(path, now as string);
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
