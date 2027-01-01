import { modelInId, parseBackendId, type SessionMode } from "@aaroncx/protocol";

/**
 * What holds for a vendor's program that runs behind a gate of monad's, Codex (decision record 0020) and opencode (0021), and for
 * Claude Code on a local model (0025). It is there for a session that a person talks with and nothing else yet, it asks before
 * everything, and a chat leaves it only at a limit, for the next AI of the person's list (SessionManager.nextFor).
 */
const NAMES = new Map([
  ["codex-acp", "Codex"],
  ["opencode-acp", "opencode"],
  ["claude-local", "A local model in Claude Code"],
]);

/** The name of such a program for people, by the id of its backend; undefined for any other backend. */
export const gatedHarness = (backend: string): string | undefined => NAMES.get(parseBackendId(backend)?.kind ?? "");

/**
 * What a chat calls the harness that has it, in its lines and in the record for the next one. Undefined where the id of the backend names a
 * model, which goes by its own name.
 */
export function harnessName(backend: string): string | undefined {
  const kind = parseBackendId(backend)?.kind;
  return kind === "claude-acp" ? "Claude" : kind === "claude-local" ? undefined : gatedHarness(backend);
}

/** What people call an AI to which nobody gave another name: by its harness, and one on a model of monad's own by that model. */
export function plainName(backend: string): string {
  return harnessName(backend) ?? modelInId(backend) ?? backend;
}

/** What somebody hears who wants one for anything but a session to talk with; undefined where the backend can be had for that. */
export function onlyTalks(backend: string): string | undefined {
  const name = gatedHarness(backend);
  return name && `${name} is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.`;
}

/**
 * The modes in which a phone can start a session with this backend: the machine's list names them, and a start in any other is refused
 * (mode_refused). A fix needs a copy of a registered folder besides. `hasTools` is false of a model whose server says that it has none:
 * it can change no file, and a fix would end at its first message (decision record 0017).
 */
export const modesToStart = (backend: string, hasTools = true): SessionMode[] =>
  hasTools && onlyTalks(backend) === undefined ? ["interactive", "fix"] : ["interactive"];

/** Whether it is Claude Code that does the work, with Claude or with a local model. */
export const isClaudeCode = (backend: string): boolean => /^claude-(acp|local)$/.test(parseBackendId(backend)?.kind ?? "");

const isOpencode = (backend: string): boolean => parseBackendId(backend)?.kind === "opencode-acp";

export const NEEDS_MODEL = "opencode takes no model by itself. Pick one for this chat.";
export const STAYS_WITH_PROVIDER =
  "A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat.";

const STAYS_WITH_MODEL = "A chat with a local model in Claude Code stays with that model. For another one start a new chat.";

/** Whose model it is, by opencode's name for it: `anthropic/claude-sonnet-4-6`. */
export const modelProvider = (model: string): string => model.split("/")[0] ?? "";

/** Why no session begins like this, in a sentence, or undefined where one can. */
export function whyNoSession(backend: string, { mode, pullRequest = false, model }: { mode: SessionMode; pullRequest?: boolean; model?: string }): string | undefined {
  if (mode !== "interactive" || pullRequest) {
    return onlyTalks(backend);
  }
  return isOpencode(backend) && model === undefined ? NEEDS_MODEL : undefined;
}

/**
 * Why a session does not change from one model to another, in a sentence, or undefined where it can. With opencode the model says who
 * gets the chat, and nothing that a phone sends with the choice could be a person's word on that (decision record 0021).
 */
export function whyNotThisModel(backend: string, from: string | undefined, to: string | undefined): string | undefined {
  const spec = parseBackendId(backend);
  if (spec?.kind === "claude-local") {
    return to === undefined || to === spec.model ? undefined : STAYS_WITH_MODEL;
  }
  if (!isOpencode(backend)) {
    return undefined;
  }
  return to === undefined ? NEEDS_MODEL : from !== undefined && modelProvider(from) !== modelProvider(to) ? STAYS_WITH_PROVIDER : undefined;
}
