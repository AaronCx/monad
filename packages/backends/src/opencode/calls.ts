import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RequestPermissionRequest, SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk";
import { containmentOf, foldLoosely, pathWithin, resolvePhysicalPath } from "@aaroncx/engine";
import { PARTS_META_KEY, UNREAD_META_KEY } from "@aaroncx/protocol";
import { filesOf, type PatchPart } from "./patch.ts";

/**
 * What becomes of a question of opencode's 2.6.7 (decision record 0021). opencode asks before every call of its seven tools. monad
 * takes a question only in the form that it knows, whole, and looks at the disk itself: what a person reads is what happens
 * there. A read inside the session's folder goes on without a person. Everything else is asked, or refused by monad.
 */
export type Decision =
  | Asked
  /** Nobody is asked: it only reads, and inside the session's folder. */
  | { pass: true }
  /** Nobody is asked, and it does not happen. opencode ends its answer there, and this says why. */
  | { refuse: string };

/** What a person is asked, and what the yes is for. */
export interface Asked {
  ask: RequestPermissionRequest;
  /** Where each path of the call leads. The question has it as the model wrote it, and a link in it can lead to another place later. */
  places: string[];
  runs?: Command;
}

/** A command that the gate may let through after a yes. */
export interface Command {
  command: string;
  /** The real path of the folder that it runs in. */
  folder: string;
  /** How long opencode waits for it before it lets it go on alone. */
  timeoutMs: number;
}

type Input = Record<string, unknown>;
type Type = "string" | "number" | "boolean";

/** The fields of each tool: those that a call has, and those that it can have. */
const FIELDS: Record<string, { has: Record<string, Type>; may?: Record<string, Type> }> = {
  // opencode adds `cwd`, where the model gave no folder.
  shell: { has: { command: "string" }, may: { workdir: "string", timeout: "number", background: "boolean", cwd: "string" } },
  write: { has: { path: "string", content: "string" } },
  edit: { has: { path: "string", oldString: "string", newString: "string" }, may: { replaceAll: "boolean" } },
  patch: { has: { patchText: "string" } },
  read: { has: { path: "string" }, may: { offset: "number", limit: "number" } },
  glob: { has: { pattern: "string" }, may: { path: "string", hidden: "boolean", limit: "number" } },
  grep: {
    has: { pattern: "string" },
    may: { path: "string", include: "string", literal: "boolean", caseSensitive: "boolean", limit: "number" },
  },
};

/** opencode's own limits for a command: without a word of the model's, and at most. */
const TIMEOUT_MS = 120_000;
const TIMEOUT_MAX_MS = 600_000;
/** A model that gives less has seconds in mind. opencode would let the command go on alone at once. */
const TIMEOUT_MIN_MS = 1_000;

/** A longer change is not shown, as with Codex. */
const SHOWN_MAX = 1024 * 1024;
/** The lines around a change that a card shows. */
const AROUND = 3;

const NO_SANDBOX = "opencode has no sandbox: with a yes this can do all that you can on this computer, the network included.";

/** Why a call is refused. monad says it to the person, because opencode ends its answer after any no. */
class Refused extends Error {}

const goOn = (sentence: string): string => `${sentence} So monad refused it, and that ended opencode's answer. Write a message to go on.`;

const typeOf = (value: unknown): string => typeof value;

/** The call's fields, or a refusal where it is not a call as opencode 2.6.7 writes one. */
function inputOf(tool: string, input: unknown): Input {
  const fields = Object.hasOwn(FIELDS, tool) ? FIELDS[tool] : undefined;
  if (fields === undefined) {
    throw new Refused(`opencode asked for a tool that monad does not know: ${JSON.stringify(tool)}.`);
  }
  const given = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Input) : {};
  const known = { ...fields.has, ...fields.may };
  const strange = [
    ...Object.keys(given).filter((name) => !Object.hasOwn(known, name) || typeOf(given[name]) !== known[name]),
    ...Object.keys(fields.has).filter((name) => !Object.hasOwn(given, name)),
  ];
  if (strange.length > 0) {
    throw new Refused(`opencode asked for its tool ${tool} in a form that monad does not know (${strange.map((name) => name.slice(0, 40)).join(", ")}).`);
  }
  return given;
}

/** A path as a person reads it in a sentence. */
const inWords = (path: string): string => (/^[^\s"',]+$/.test(path) ? path : JSON.stringify(path));

function textIn(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= SHOWN_MAX ? new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether something is at a path: also a link that leads nowhere, through which a program can still write. */
function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * What changes between two texts: the lines from the first that differs to the last one, with a few around them. opencode gives
 * both texts whole, which would be too long for a card where the file is long.
 */
export function changedPart(before: string, after: string): { before: string; after: string } {
  const [old, now] = [before.split(/(?<=\n)/), after.split(/(?<=\n)/)];
  let [first, last] = [0, 0];
  while (first < Math.min(old.length, now.length) && old[first] === now[first]) {
    first += 1;
  }
  while (last < Math.min(old.length, now.length) - first && old.at(-1 - last) === now.at(-1 - last)) {
    last += 1;
  }
  const part = (lines: string[]) => lines.slice(Math.max(0, first - AROUND), lines.length - Math.max(0, last - AROUND)).join("");
  return first === old.length && first === now.length ? { before: "", after: "" } : { before: part(old), after: part(now) };
}

/**
 * What opencode holds for its project: the session's folder, or all of the Mercurial repository around it. It finds no git, so a
 * repository of git's ends the look for one.
 */
function projectOf(folder: string): string {
  for (let at = folder; dirname(at) !== at && !existsSync(join(at, ".git")); at = dirname(at)) {
    if (existsSync(join(at, ".hg"))) {
      return at;
    }
  }
  return folder;
}

export class OpencodeCalls {
  /** The calls that were asked about and have not ended. */
  private readonly asked = new Set<string>();
  /** The AGENTS.md files that a person let go to the model, as they were then. */
  private readonly given = new Set<string>();

  private readonly project: string;

  /** `folder` is the real path of the session's folder. `nothingAsks`: whether monad says yes by itself at this moment (BackendHooks). */
  constructor(
    private readonly folder: string,
    private readonly nothingAsks: () => boolean = () => false,
  ) {
    this.project = projectOf(folder);
  }

  /** A new message goes out: what was before it says nothing about the calls of its answer. */
  begin(): void {
    this.asked.clear();
  }

  /** An update as the log gets it: the texts of a changed file only where they changed. */
  update(params: SessionNotification): SessionNotification {
    const { update } = params;
    if (update.sessionUpdate !== "tool_call_update") {
      return params;
    }
    if (update.status === "completed" || update.status === "failed") {
      this.asked.delete(update.toolCallId);
    }
    const content = update.content?.map((part): ToolCallContent => {
      if (part.type !== "diff") {
        return part;
      }
      const { before, after } = changedPart(part.oldText ?? "", part.newText);
      return { ...part, oldText: part.oldText === null || part.oldText === undefined ? null : before, newText: after };
    });
    return { ...params, update: { ...update, ...(content === undefined ? {} : { content }) } };
  }

  /** What becomes of a question that opencode asks now. */
  decide(params: RequestPermissionRequest): Decision {
    const { toolCallId } = params.toolCall;
    // A read of a file that is not there: opencode opens one with nearly the same name, and its question names the first.
    if (this.asked.has(toolCallId)) {
      return { refuse: goOn("opencode asked for something else within one call, and did not say for what.") };
    }
    const decision = this.look(params);
    this.asked.add(toolCallId);
    return decision;
  }

  /**
   * After a yes: undefined where all is as the person saw it, and otherwise what becomes of the question now. A file that changed
   * while the question waited would be written over by a text that was made from the old one, and a link that changed leads to a
   * file that nobody was asked about.
   */
  answered(params: RequestPermissionRequest, asked: Asked): Decision | undefined {
    const now = this.look(params);
    if (isDeepStrictEqual(now, asked)) {
      this.instructions(params).forEach(({ mark }) => this.given.add(mark));
      return undefined;
    }
    return now;
  }

  private look(params: RequestPermissionRequest): Decision {
    try {
      const { name, rawInput } = params.toolCall;
      const input = inputOf(name ?? "", rawInput);
      switch (name) {
        case "shell":
          return this.command(params, input);
        case "read":
        case "glob":
        case "grep":
          return this.reading(params, name, input);
        case "patch":
          return this.patch(params, input.patchText as string);
        default:
          return this.change(params, name === "write" ? "write_file" : "edit_file", input);
      }
    } catch (error) {
      if (error instanceof Refused) {
        return { refuse: goOn(error.message) };
      }
      throw error;
    }
  }

  /**
   * A path as opencode opens it, from the session's folder, without a look at the disk. The forms that mean another place to
   * opencode than their letters say are refused: its home, its skills, and other computers.
   */
  private pathOf(path: string): string {
    if (path === "" || path.startsWith("~") || /^[\w.-]+:[~/\\]/.test(path)) {
      throw new Refused(`opencode asked for the path ${JSON.stringify(path)}, and monad cannot tell what it would open there.`);
    }
    return resolve(this.folder, path);
  }

  /** Where a path leads on the disk. */
  private placeOf(path: string): string {
    const place = resolvePhysicalPath(path);
    if (place === undefined) {
      throw new Refused(`opencode asked for ${inWords(pathWithin(this.folder, path))}, and monad cannot tell where that leads.`);
    }
    return place;
  }

  private isInside(place: string): boolean {
    return containmentOf(this.folder, place) === "inside";
  }

  private command(params: RequestPermissionRequest, input: Input): Decision {
    const { command, workdir, cwd, background, timeout = TIMEOUT_MS } = input as { command: string; workdir?: string; cwd?: string; background?: boolean; timeout?: number };
    // opencode puts the session's folder there, and does nothing with one that the model puts there.
    if (workdir === undefined ? cwd !== this.folder : cwd !== undefined) {
      throw new Refused(`opencode asked for a command and named another folder than the one that it would run in: ${command.slice(0, 200)}`);
    }
    if (background === true) {
      throw new Refused(`opencode wanted to run a command that goes on after its answer: ${command.slice(0, 200)}\nmonad runs none of those, because nobody would see what they do.`);
    }
    if (timeout < TIMEOUT_MIN_MS) {
      throw new Refused(`opencode wanted to run a command for ${timeout} milliseconds at most: ${command.slice(0, 200)}\nIt would go on after that with nobody waiting for it.`);
    }
    const folder = this.placeOf(this.pathOf(workdir ?? "."));
    const timeoutMs = Math.min(timeout, TIMEOUT_MAX_MS);
    const description = `${NO_SANDBOX} It ends after ${Math.round(timeoutMs / 1000)} seconds at the latest.`;
    const { content: _content, ...toolCall } = params.toolCall;
    return {
      ask: { ...params, toolCall: { ...toolCall, name: "exec_command", kind: "execute", title: command, locations: [], rawInput: { command, cwd: folder, description } } },
      places: [folder],
      runs: { command, folder, timeoutMs },
    };
  }

  private reading(params: RequestPermissionRequest, tool: string, input: Input): Decision {
    const asked = this.pathOf((input.path as string | undefined) ?? ".");
    const place = this.placeOf(asked);
    const more = tool === "read" ? this.instructions(params).filter(({ mark }) => !this.given.has(mark)) : [];
    if (this.isInside(place) && more.length === 0) {
      return { pass: true };
    }
    const shown = pathWithin(this.folder, asked);
    const what = tool === "read" ? `Read ${shown}` : `Search ${shown === "." ? "the session's folder" : shown} for ${input.pattern}`;
    const files = more.map(({ path }) => inWords(pathWithin(this.folder, path))).join(" and ");
    const { content: _content, ...toolCall } = params.toolCall;
    return {
      ask: {
        ...params,
        toolCall: {
          ...toolCall,
          name: tool === "read" ? "read_file" : tool,
          title: what,
          rawInput: input,
          locations: [{ path: asked }],
          ...(more.length === 0
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: `With a yes opencode also gives its model ${files}, as instructions that it follows.` } }] }),
        },
      },
      places: [place],
    };
  }

  /**
   * The AGENTS.md files that a read brings along. opencode gives its model the one in each folder from the file's real place
   * upwards, until it meets the session's folder or one above that. No setting stops it, and its question does not say it. It does
   * so for a path that begins in its project, also where a link in it leads out, and for no other.
   * It follows a link, so one that leads out of the session's folder is refused: the repository can have brought it.
   */
  private instructions(params: RequestPermissionRequest): Array<{ path: string; mark: string }> {
    const { name, rawInput } = params.toolCall;
    if (name !== "read") {
      return [];
    }
    const asked = this.pathOf((rawInput as { path: string }).path);
    if (isAbsolute(pathWithin(this.project, asked))) {
      return [];
    }
    const place = this.placeOf(asked);
    const stat = statSync(place, { throwIfNoEntry: false });
    const found: Array<{ path: string; mark: string }> = [];
    for (let at = stat?.isDirectory() ? place : dirname(place); stat && at !== this.folder && !this.folder.startsWith(at.endsWith(sep) ? at : at + sep); at = dirname(at)) {
      const path = join(at, "AGENTS.md");
      if (!isThere(path) || path === place) {
        continue;
      }
      const real = resolvePhysicalPath(path);
      if (real !== undefined && lstatSync(path).isSymbolicLink() && !this.isInside(real)) {
        throw new Refused(
          `With this read of ${inWords(pathWithin(this.folder, place))} opencode would also give its model ${inWords(pathWithin(this.folder, path))}, which is a link to a file outside the session's folder.`,
        );
      }
      const text = real === undefined ? undefined : textIn(real);
      if (real !== undefined && text !== undefined) {
        found.push({ path: real, mark: JSON.stringify([real, text]) });
      } else if (real === undefined || !statSync(real).isDirectory()) {
        throw new Refused(`With this read opencode would also give its model ${inWords(pathWithin(this.folder, path))}, which monad cannot read.`);
      }
    }
    return found;
  }

  /**
   * The texts of a file that changes, as a card shows them: `before` is what the disk has now, whatever opencode says. `to` is where
   * the file is afterwards. What the card has to say beside them goes into `beside`.
   */
  private changeAt(path: string, after: string, beside: Beside, to = path): Diff {
    if (!isThere(path)) {
      return { type: "diff", path: to, oldText: null, newText: after };
    }
    // What monad reads for a card goes into its log, so only a file of the session's.
    const now = this.isInside(this.placeOf(path)) ? textIn(path) : undefined;
    if (now === undefined) {
      beside.unread.push(`the text that ${inWords(pathWithin(this.folder, path))} has now`);
      return { type: "diff", path: to, newText: after };
    }
    const part = changedPart(now, after);
    if (part.before !== now) {
      beside.parts.push(to);
    }
    return { type: "diff", path: to, oldText: part.before, newText: part.after };
  }

  /** The question of a change, with what this says of its call and no more. */
  private changing(params: RequestPermissionRequest, call: Partial<RequestPermissionRequest["toolCall"]>, { unread, parts }: Beside, places: string[]): Asked {
    const before = params._meta?.[UNREAD_META_KEY];
    const left = [...(typeof before === "string" ? [before] : []), ...unread].join(", ");
    const _meta = { ...params._meta, ...(left === "" ? {} : { [UNREAD_META_KEY]: left }), ...(parts.length === 0 ? {} : { [PARTS_META_KEY]: parts }) };
    const { rawInput: _input, content: _content, ...toolCall } = params.toolCall;
    return { ask: { ...params, _meta, toolCall: { ...toolCall, ...call } }, places };
  }

  private change(params: RequestPermissionRequest, name: "write_file" | "edit_file", input: Input): Decision {
    const path = this.pathOf(input.path as string);
    const shown = inWords(pathWithin(this.folder, path));
    const [diff, ...more] = diffsOf(params);
    if (diff === undefined && name === "edit_file" && this.nothingAsks()) {
      // With a yes opencode tells its model what is wrong, and goes on. That yes is only monad's: a card that does not say what changes cannot be allowed.
      return this.changing(params, { name, kind: "edit", title: `Change ${shown}`, locations: [{ path }] }, { unread: [], parts: [] }, [this.placeOf(path)]);
    }
    if (diff === undefined || more.length > 0 || diff.path !== path) {
      throw new Refused(
        name === "edit_file"
          ? `opencode asked for a change of ${shown} and did not show it. Mostly the text that it wants to replace is not there, or is there more than once.`
          : `opencode asked to write ${shown} and did not show what changes.`,
      );
    }
    const place = this.placeOf(path);
    const beside: Beside = { unread: [], parts: [] };
    // A write is shown as the model wrote it. For opencode leaves out the mark that a text can begin with.
    const content = [this.changeAt(path, name === "write_file" ? (input.content as string) : diff.newText, beside)];
    return this.changing(params, { name, kind: "edit", title: `${isThere(path) ? "Change" : "Add"} ${shown}`, locations: [{ path }], content }, beside, [place]);
  }

  /**
   * opencode prepares all parts of a patch and then does them one after the other. Its question shows each of them against the
   * files as they were before, and does not say what a new file or a moved one takes the place of. So such parts are refused.
   */
  private patch(params: RequestPermissionRequest, patchText: string): Decision {
    const parts = filesOf(patchText);
    if (parts === undefined) {
      throw new Refused("opencode asked for a patch that monad cannot read.");
    }
    const diffs = diffsOf(params);
    const at = ({ path, to }: PatchPart) => this.pathOf(to ?? path);
    if (diffs.length !== parts.length || parts.some((part, index) => diffs[index]?.path !== at(part))) {
      throw new Refused("opencode asked for a patch and did not show all that it changes.");
    }
    const paths = parts.flatMap(({ path, to }) => [path, ...(to === undefined ? [] : [to])]).map((path) => this.pathOf(path));
    const places = paths.map((path) => this.placeOf(path));
    if (new Set(places.map(foldLoosely)).size < places.length) {
      throw new Refused("opencode asked for a patch that names one file twice, and then a text can get lost.");
    }
    const taken = parts.find((part) => (part.kind === "add" || part.to !== undefined) && isThere(at(part)));
    if (taken !== undefined) {
      throw new Refused(`opencode asked for a patch that puts a ${taken.kind === "add" ? "new" : "moved"} file in the place of ${inWords(pathWithin(this.folder, at(taken)))}, which is there already.`);
    }
    const say = (path: string) => inWords(pathWithin(this.folder, this.pathOf(path)));
    const beside: Beside = { unread: [], parts: [] };
    const [words, content] = [[] as string[], [] as ToolCallContent[]];
    for (const [index, part] of parts.entries()) {
      const after = diffs[index]?.newText ?? "";
      const change = this.changeAt(this.pathOf(part.path), after, beside, at(part));
      words.push(part.to === undefined ? `${{ add: "Add", delete: "Delete", update: "Change" }[part.kind]} ${say(part.path)}` : `Move ${say(part.path)} to ${say(part.to)}`);
      // A file that only moves, and an empty one that goes, is no change of a text.
      if (change.oldText !== change.newText) {
        content.push(change);
      }
    }
    const kinds = new Set(parts.map(({ kind, to }) => (to !== undefined ? "move" : kind === "delete" ? "delete" : "edit")));
    const [first = "edit"] = kinds;
    const more = words.length - 3;
    return this.changing(
      params,
      {
        name: "apply_patch",
        kind: kinds.size === 1 ? first : "edit",
        title: words.slice(0, 3).join(", ") + (more > 0 ? ` and ${more} more` : ""),
        locations: paths.map((path) => ({ path })),
        ...(kinds.size === 1 && first === "edit" && content.length > 0 ? {} : { rawInput: words.join("\n") }),
        ...(content.length === 0 ? {} : { content }),
      },
      beside,
      places,
    );
  }
}

type Diff = Extract<ToolCallContent, { type: "diff" }>;

/** What a card says beside its texts: which of them monad could not read, and which are places of a longer file. */
interface Beside {
  unread: string[];
  parts: string[];
}

const diffsOf = (params: RequestPermissionRequest): Diff[] => (params.toolCall.content ?? []).filter((part) => part.type === "diff");
