import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PermissionOption, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { COMMANDS_META_KEY, isWellFormed, NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY, QUESTION_CARD_MAX_BYTES, type QuestionCard, type QuestionChange, type QuestionChoice, UNREAD_META_KEY, WORKTREE_META_KEY } from "@aaroncx/protocol";
import { pathWithin, resolvePhysicalPath, vendorOpensAsWritten } from "./containment.ts";
import { isMonadChecksTool, permissionToolNameTrusted, VENDOR_MUTATING_TOOL_KINDS } from "./policy.ts";

/**
 * A question as a phone shows it (decision record 0014, milestone 4), and `monad` in a terminal: made from the agent's
 * request, the session's folder and where the files of the call are on the disk, and of nothing else. So the same open
 * question gives the same text for as long as its files are where they were, and an answer that names the text's SHA-256
 * is about exactly what was read.
 *
 * What an answer would allow is on the card, or the card says that something is not: `cut` for a part of a question
 * that was too large, `missing` for what there is no place for, in words. Neither can be allowed from a phone.
 * Every text is the agent's own, character by character: the phone makes visible what shows as nothing.
 */

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const isBlank = (value: string): boolean => value.trim() === "";

/** The arguments that a change shows, by the names Claude's file tools and monad's own give them. */
const PATH_KEYS = ["file_path", "path", "notebook_path"];
const OLD_KEYS = ["old_string"];
const NEW_KEYS = ["new_string", "content", "file_text", "file_content"];
/**
 * The kind of every tool of monad's agents that cannot be called with nothing, by its name: Claude's (claude-agent-acp
 * 0.117.1, tool-calls/reporters), those of monad's own loop, and Codex's two. An agent can leave out the kind or give
 * another one, so the name is evidence beside it, and either can only ask for more.
 */
const TOOL_KINDS: ReadonlyMap<string, string> = new Map([
  ...VENDOR_MUTATING_TOOL_KINDS,
  ["shell", "execute"],
  ["edit_file", "edit"],
  ["write_file", "edit"],
  ["exec_command", "execute"],
  ["apply_patch", "edit"],
  ["Read", "read"],
  ["read_file", "read"],
  ["Glob", "search"],
  ["Grep", "search"],
  ["WebFetch", "fetch"],
  ["WebSearch", "fetch"],
]);
/** What an agent says a command is for. */
const REASON_KEYS = ["description", "command_description"];

/** Levels of arguments that are written on lines of their own. */
const LINES_MAX_DEPTH = 16;

function isShallow(value: unknown, levels = LINES_MAX_DEPTH): boolean {
  return typeof value !== "object" || value === null || (levels > 0 && Object.values(value).every((each) => isShallow(each, levels - 1)));
}

/**
 * Arguments as JSON to read, on many lines where that is short: every level indents all that is in it, so lines for
 * deep ones would take time and memory with the square of the depth, for a call of a few kilobytes.
 */
function argumentText(args: Json): string {
  const line = JSON.stringify(args);
  return line.length <= QUESTION_CARD_MAX_BYTES && isShallow(args) ? JSON.stringify(args, null, 2) : line;
}

/** The diffs among the content of a tool call, and what else it holds: its texts, and what is no text. `parts`: PARTS_META_KEY. */
function readContent(content: unknown, parts: unknown): { changes: QuestionChange[]; texts: string[]; unshown: string[] } {
  const changes: QuestionChange[] = [];
  const texts: string[] = [];
  const unshown: string[] = [];
  for (const entry of Array.isArray(content) ? content : []) {
    const type = isRecord(entry) ? entry.type : undefined;
    if (isRecord(entry) && type === "diff" && typeof entry.path === "string" && typeof entry.newText === "string") {
      const { path, oldText: old, newText } = entry;
      const isPart = Array.isArray(parts) && parts.includes(path);
      changes.push({ path, ...(typeof old === "string" ? { old } : {}), new: newText, ...(isPart && typeof old === "string" ? { part: true } : {}) });
      continue;
    }
    const block = isRecord(entry) && type === "content" && isRecord(entry.content) ? entry.content : undefined;
    if (block?.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else {
      unshown.push(`something that is no text (${text(block?.type) ?? text(type) ?? "unknown"})`);
    }
  }
  return { changes, texts, unshown };
}

/** The change that the arguments of a file tool describe, for an agent that sends no diff: monad's own loop. */
function changeOf(args: Json, path: string | undefined): QuestionChange | undefined {
  const named = path ?? PATH_KEYS.map((key) => text(args[key])).find((value) => value !== undefined);
  const after = NEW_KEYS.map((key) => text(args[key])).find((value) => value !== undefined);
  if (named === undefined || after === undefined) {
    return undefined;
  }
  const before = text(args.old_string);
  return { path: named, ...(before === undefined ? {} : { old: before }), new: after };
}

/** Whether an argument is a part of this change: its path, also one written from the folder, or its old or new text. Not a
 * path with "..", which leads past a link where its letters do not. */
function isPartOf(change: QuestionChange, key: string, value: unknown, folder: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return (
    (PATH_KEYS.includes(key) && (value === change.path || (!value.split(/[\\/]/).includes("..") && resolve(folder, value) === change.path))) ||
    (OLD_KEYS.includes(key) && value === change.old) ||
    (NEW_KEYS.includes(key) && value === change.new)
  );
}

/** The arguments that are not on the card yet. */
function notShown(args: Json, shown: { command?: string; reason?: string; changes: QuestionChange[]; folder: string }): Json {
  const { command, reason, changes, folder } = shown;
  const given = Object.entries(args).filter(([, value]) => value !== undefined);
  // Of several changes the arguments are about one, whole: a path of one with the text of another is on no change.
  const parts = given.filter(([key]) => [...PATH_KEYS, ...OLD_KEYS, ...NEW_KEYS].includes(key));
  const change = changes.length === 1 ? changes[0] : changes.find((each) => parts.every(([key, value]) => isPartOf(each, key, value, folder)));
  return Object.fromEntries(
    given.filter(
      ([key, value]) =>
        !(key === "command" && value === command) &&
        !(REASON_KEYS.includes(key) && typeof value === "string" && value === reason) &&
        !(change !== undefined && isPartOf(change, key, value, folder)) &&
        !(changes.length > 0 && key === "replace_all" && value === false),
    ),
  );
}

/** The file tools of monad's own loop, which open a path as it is. */
const OWN_FILE_TOOLS = ["read_file", "edit_file", "write_file"];
/** Those, and Codex's one tool that changes files, which opens a path as it is too. */
const OPENED_AS_WRITTEN = [...OWN_FILE_TOOLS, "apply_patch"];
/** Codex's tool that runs a command. Each call has the folder that it runs in, which the model can choose. */
const SAYS_WHERE = "exec_command";
/** Longer paths no system opens. */
const PATH_MAX_LENGTH = 4096;
/** The parts of paths that are looked up on the disk for one card, so that no call takes much time. */
const LOOKUPS_MAX = 10_000;

/** The place of a file on the disk as the tool will open it, or undefined where monad cannot tell. */
function placeOf(file: string, tool: string | undefined): string | undefined {
  if (tool !== undefined && OPENED_AS_WRITTEN.includes(tool)) {
    return resolvePhysicalPath(file);
  }
  // Claude's file tools compose the letters of a path, and change some others in ways that depend on them.
  const opened = file.normalize("NFC");
  return vendorOpensAsWritten(opened) ? resolvePhysicalPath(opened) : undefined;
}

/** Two spellings of one name, where the file system takes them for one (APFS and HFS+). */
const spelling = (path: string): string => (process.platform === "darwin" ? path.normalize("NFC") : path);

interface Places {
  /** Where the session's folder itself is, or undefined where monad cannot tell. */
  root?: string;
  /** The path and the place of each file that is somewhere else than its path says. */
  led: Array<[asked: string, real: string]>;
  /** The files that monad cannot place. */
  unknown: string[];
}

/**
 * Where the files of a call lead, and the folder that they are in: a repository can bring a link, and an edit through it
 * lands somewhere else than its path says. A path may be written from the folder's name or from its real place.
 */
function whereFilesLead(files: string[], tool: string | undefined, folder: string): Places {
  const root = resolvePhysicalPath(folder);
  const led: Array<[string, string]> = [];
  const unknown: string[] = [];
  let lookups = 0;
  for (const file of new Set(files)) {
    lookups += file.split(/[\\/]/).length;
    const place = root === undefined || file.length > PATH_MAX_LENGTH || lookups > LOOKUPS_MAX ? undefined : placeOf(file, tool);
    if (root === undefined || place === undefined) {
      unknown.push(file);
      continue;
    }
    const real = pathWithin(root, place);
    if (![folder, root].some((base) => pathWithin(spelling(base), spelling(file)) === spelling(real))) {
      led.push([pathWithin(folder, file), real]);
    }
  }
  return { root, led, unknown };
}

/** The session's folder, with where it is when a link stands in its place: by then it can be another project. */
function folderShown(folder: string, root: string | undefined): string {
  const written = spelling(resolve(folder)).replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  return root === undefined || written === spelling(root) ? folder : `${folder} -> ${root}`;
}

/** The server of an MCP tool as claude-agent-acp says it: its name, and where its definition comes from. */
function mcpServerOf(call: Json): unknown {
  const claudeCode = isRecord(call._meta) ? call._meta.claudeCode : undefined;
  return (isRecord(claudeCode) ? claudeCode.mcpServer : undefined) ?? undefined;
}

function choicesOf(options: unknown): { choices: QuestionChoice[]; unread: number } {
  const given: unknown[] = Array.isArray(options) ? options : [];
  const choices = given.flatMap((option): QuestionChoice[] => {
    const { optionId, name, kind } = (isRecord(option) ? option : {}) as Partial<PermissionOption>;
    return typeof optionId === "string" && typeof name === "string" && typeof kind === "string" ? [{ id: optionId, name, kind }] : [];
  });
  return { choices, unread: given.length - choices.length };
}

/** Whether a call asks to go on with a plan. EnterPlanMode, of the same kind, has nothing to say. */
const asksForPlan = (tool: string | undefined, kind: string | undefined): boolean =>
  tool === "ExitPlanMode" || (tool !== "EnterPlanMode" && kind === "switch_mode");

const noEndsAnswer = ({ _meta }: RequestPermissionRequest): Pick<QuestionCard, "noEndsAnswer"> => (_meta?.[NO_ENDS_ANSWER_META_KEY] === true ? { noEndsAnswer: true } : {});

/** A card, and whether the files of its call are still where it says. */
interface PlacedCard {
  card: QuestionCard;
  isCurrent(): boolean;
}

/** The whole card, however long. */
function wholeCard(params: RequestPermissionRequest, folder: string): PlacedCard {
  const call = params.toolCall as unknown as Json;
  const kind = text(call.kind);
  const missing: string[] = [];

  const left = text(params._meta?.[UNREAD_META_KEY]);
  if (left !== undefined) {
    missing.push(`what monad could not read: ${left}`);
  }
  const tool = permissionToolNameTrusted(params);
  if (tool === undefined || isBlank(tool)) {
    // A title is only the agent's word for the call, also where something else than the call's own name names the tool.
    const named = tool === undefined && call.name !== undefined && call.name !== null;
    missing.push(named ? "which tool asks, because what names it disagrees" : "which tool asks");
  }

  const own = tool === undefined ? undefined : TOOL_KINDS.get(tool);
  const is = (...kinds: string[]): boolean => kinds.some((each) => each === kind || each === own);

  const input = call.rawInput ?? undefined;
  const args: Json = isRecord(input) ? input : {};
  /** Nothing said of arguments, or that there are none. */
  const bare = input === undefined || (typeof input === "object" && Object.keys(input).length === 0);
  const { changes, texts, unshown } = readContent(call.content, params._meta?.[PARTS_META_KEY]);
  missing.push(...unshown);
  const locations: unknown[] = Array.isArray(call.locations) ? call.locations : [];
  const paths = locations.flatMap((location) => (isRecord(location) && typeof location.path === "string" ? [location.path] : []));
  const only = paths.length === 1 ? paths[0] : undefined;
  if (changes.length === 0 && kind === "edit") {
    const change = changeOf(args, only);
    if (change) {
      changes.push(change);
    }
  }

  /** What a shell runs, as it was given. */
  const line = text(input) ?? (is("execute") ? text(args.command) : undefined);
  // Of monad's own checks tool the arguments name no command: monad says which ones it would start.
  let command = text(params._meta?.[COMMANDS_META_KEY]) ?? line;
  let reason = line === undefined ? undefined : REASON_KEYS.map((key) => text(args[key])).find((value) => value !== undefined && !isBlank(value));
  let rest = notShown(args, { command, reason, changes, folder });
  if (command === undefined && changes.length === 0 && Object.keys(rest).length > 0) {
    // No shell command and no change: the arguments say what it is about. A plan is read as the text it is.
    const plan = kind === "switch_mode" ? text(args.plan) : undefined;
    if (plan !== undefined && !isBlank(plan)) {
      command = plan;
      const { plan: _shown, ...others } = rest;
      rest = others;
    } else {
      command = argumentText(rest);
      rest = {};
    }
  }
  if (!bare && !isRecord(input)) {
    command ??= JSON.stringify(input);
  }
  let runsIn: string | undefined;
  if (tool === SAYS_WHERE) {
    const { cwd, ...others } = rest;
    if (typeof cwd === "string" && isAbsolute(cwd)) {
      [runsIn, rest] = [cwd, others];
    } else {
      missing.push("where it runs");
    }
  }
  // Its title is the agent's word for it, and not what runs, changes or is agreed to. An agent may leave out the kind
  // and the arguments: a call that says it has none ({}) is whole where its tool can do without, one that says nothing
  // of them is not. Only for a file editor does a diff say all that the arguments would.
  const toldByDiff = changes.length > 0 && own === "edit" && (kind === undefined || kind === "edit");
  // Monitor can watch a WebSocket in place of a command: then its arguments are the whole of it.
  const runs = own === "execute" && !(tool === "Monitor" && isRecord(args.ws)) ? line : command;
  if (is("execute") && runs === undefined) {
    missing.push("the command");
  } else if (asksForPlan(tool, kind) && isBlank(text(input) ?? text(args.plan) ?? "")) {
    missing.push("the plan");
  } else if (bare && (is("delete", "move") || (is("edit") && changes.length === 0))) {
    missing.push("what it changes");
  } else if (input === undefined ? !toldByDiff : bare && is("read", "search", "fetch")) {
    missing.push("what it was called with");
  }
  const alters = is("edit", "delete", "move");
  // An edit without a change here, as of a notebook, names its file in its arguments alone.
  const named = alters && changes.length === 0 ? PATH_KEYS.map((key) => text(args[key]) ?? "") : [];
  const files = [...changes.map(({ path }) => path), ...paths, ...named].filter((path) => !isBlank(path));
  const places = whereFilesLead(files, tool, folder);
  const { led, unknown } = places;
  if (places.root === undefined) {
    // Nor could monad tell that it leads somewhere else by the time of the yes, which is about a command as well.
    missing.push("where its folder is");
  }
  const runsAt = runsIn === undefined ? undefined : resolvePhysicalPath(runsIn);
  if (runsIn !== undefined && runsAt === undefined) {
    missing.push("where it runs");
  }
  const inFolder = runsIn === undefined || runsAt === places.root ? folderShown(folder, places.root) : folderShown(runsIn, runsAt);
  // To a read, and to a search, whose place can be a pattern, it is only said where monad can tell.
  const changed = new Set(changes.map(({ path }) => path));
  const unsure = alters ? unknown : unknown.filter((path) => changed.has(path));
  if (unsure.length > 0) {
    missing.push(unsure.length === 1 ? `where ${unsure[0]} leads` : `where ${unsure.length} of its files lead`);
  }
  // Whatever else the agent says about it, once.
  const said = new Set([command, reason, ...Object.values(args)]);
  const more = texts.filter((each) => !isBlank(each) && !said.has(each));
  reason = [...(reason === undefined ? [] : [reason]), ...more].join("\n\n") || undefined;

  let title = text(call.title) ?? tool ?? "";
  if (command !== undefined ? isBlank(command) : changes.length > 0 ? changes.some((change) => isBlank(change.path)) : isBlank(title)) {
    missing.push("what it is about");
  }
  // Beside a command or a change there is one more place that is always shown.
  const others = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : "";
  if (others !== "" && title === command) {
    title = tool ?? "with";
  }
  for (const [asked, real] of led) {
    // monad's own loop has it in its title.
    if (!(tool !== undefined && OWN_FILE_TOOLS.includes(tool) && title.endsWith(` ${asked} -> ${real}`))) {
      title = title.endsWith(` ${asked}`) ? `${title} -> ${real}` : `${title} (${asked} -> ${real})`;
    }
  }
  title += others;
  const mcpServer = mcpServerOf(call);
  if (mcpServer !== undefined && !isMonadChecksTool(params)) {
    // The tool's name has the server's, which a repository can choose, monad's own included. Where it comes from says whose it is.
    title = `${title} ${JSON.stringify({ mcpServer })}`;
  }

  const { choices, unread } = choicesOf(params.options);
  if (unread > 0) {
    missing.push(`${unread} of the choices`);
  }
  const card: QuestionCard = {
    title,
    ...(tool === undefined ? {} : { tool }),
    ...(kind === undefined ? {} : { kind }),
    ...(command === undefined ? {} : { command }),
    folder: inFolder + (params._meta?.[WORKTREE_META_KEY] === true ? ", or a git worktree of it" : ""),
    ...(reason === undefined ? {} : { reason }),
    ...(changes.length === 0 ? {} : { changes }),
    ...(paths.length === 0 ? {} : { paths }),
    choices,
    ...noEndsAnswer(params),
  };
  const all = JSON.stringify(card);
  // JSON writes half of an emoji as an escape, which no phone can show.
  if (HALF_CHARACTER.test(all) && !isWhole(card)) {
    missing.push("half of a character, which cannot be shown");
  }
  return {
    card: missing.length === 0 ? card : { ...card, missing: [...new Set(missing)].join("; ") },
    isCurrent: () => isDeepStrictEqual(whereFilesLead(files, tool, folder), places) && (runsIn === undefined || resolvePhysicalPath(runsIn) === runsAt),
  };
}

const HALF_CHARACTER = /\\ud[89a-f][0-9a-f]{2}/;

/** Whether every text of a value is well formed: a command can also just say "\\ud800". */
function isWhole(value: unknown): boolean {
  if (typeof value === "string") {
    return isWellFormed(value);
  }
  return typeof value !== "object" || value === null || Object.values(value).every(isWhole);
}

/** The first `length` characters, never with half of one at the end. */
function head(value: string, length: number): string {
  if (value.length <= length) {
    return value;
  }
  const last = value.charCodeAt(length - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/** A part of a card: its texts at most `length` characters each, its lists at most `entries` long. */
function partOf(card: QuestionCard, length: number, entries: number): QuestionCard {
  let [kept, total] = [0, 0];
  const cut = (value: string): string => {
    const part = head(value, length);
    kept += part.length;
    total += value.length;
    return part;
  };
  const gone: string[] = [];
  const some = <T>(list: T[], what: string): T[] => {
    if (list.length > entries) {
      gone.push(`${list.length - entries} more ${what}`);
    }
    return list.slice(0, entries);
  };
  const { title, tool, kind, command, folder, reason, changes, paths, noEndsAnswer, missing } = card;
  // An id is never cut: an answer names a choice by it.
  const choices = card.choices.filter((choice) => choice.id.length <= length);
  const part: QuestionCard = {
    title: cut(title),
    ...(tool === undefined ? {} : { tool: cut(tool) }),
    ...(kind === undefined ? {} : { kind: cut(kind) }),
    ...(command === undefined ? {} : { command: cut(command) }),
    folder: cut(folder),
    ...(reason === undefined ? {} : { reason: cut(reason) }),
    ...(changes === undefined
      ? {}
      : {
          changes: some(changes, "changes").map((change) => ({
            path: cut(change.path),
            ...(change.old === undefined ? {} : { old: cut(change.old) }),
            new: cut(change.new),
            ...(change.part && { part: true }),
          })),
        }),
    ...(paths === undefined ? {} : { paths: some(paths, "paths").map(cut) }),
    choices: some(choices, "choices").map(({ id, name, kind: how }) => ({ id, name: cut(name), kind: cut(how) })),
    ...(noEndsAnswer && { noEndsAnswer }),
    cut: true,
  };
  if (choices.length < card.choices.length) {
    gone.push(`${card.choices.length - choices.length} choices`);
  }
  if (total > kept) {
    gone.unshift(`${total - kept} of ${total} characters`);
  }
  return { ...part, missing: [...gone, ...(missing === undefined ? [] : [head(missing, length)])].join("; ") };
}

/** A card and the exact text of it that a phone shows and signs. */
export interface MadeCard extends PlacedCard {
  text: string;
}

/** A card that fits, whole or a part of it. */
function fitted({ card: whole, isCurrent }: PlacedCard): MadeCard {
  let result = { card: whole, text: JSON.stringify(whole) };
  // Halved until it fits. The smallest step always does: 32 characters of each text, two entries of each list.
  for (let length = QUESTION_CARD_MAX_BYTES / 2, entries = 512; Buffer.byteLength(result.text) > QUESTION_CARD_MAX_BYTES && length >= 32; length /= 2) {
    const card = partOf(whole, length, entries);
    result = { card, text: JSON.stringify(card) };
    entries = Math.max(2, entries / 2);
  }
  return { ...result, isCurrent };
}

/** A question's card. One that cannot be made, for want of memory say, is a card that says so: a no to it counts. */
export function questionCard(params: RequestPermissionRequest, folder: string): MadeCard {
  try {
    return fitted(wholeCard(params, folder));
  } catch {
    const { choices } = choicesOf(params.options);
    const title = text(params.toolCall.title) ?? "";
    const card = { title, folder, choices, ...noEndsAnswer(params), missing: "all that it is about, because monad could not write it down" };
    return fitted({ card, isCurrent: () => true });
  }
}
