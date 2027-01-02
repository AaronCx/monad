import {
  MIXED_BACKEND,
  type PermissionsReason,
  type PermissionsRefusal,
  parseBackendId,
  type SessionMode,
  type SessionRecord,
  type TrustLevel,
  type Unasked,
} from "@aaroncx/protocol";
import type { DeviceStore } from "./devices.ts";
import type { Projects } from "./projects.ts";
import type { OriginKind } from "./writing-tables.ts";

/**
 * Sessions in which not a person says yes (decision record 0018), because nothing asks or because the vendor decides by itself:
 * which can be one, and what is said about it. When that is so, and when it ends, is SessionManager's.
 */

/** How long such a session goes on without a message, from the end of its last answer (SessionManagerOptions.permissionsEndMs). */
export const PERMISSIONS_END_MS = 60 * 60 * 1000;

/** What the rule looks at. Of a session that is about to start it can all be told before anything is made. */
export interface WhatAsks extends PermissionsFacts {
  mode: SessionMode;
  backend: string;
  trust: TrustLevel;
  pullRequest?: boolean;
  /** What monad knows of how the session's folder came to be (WritingTables.origin): none for the registered folder itself. */
  origin?: OriginKind;
}

/** What only the daemon can say: of the folder, of the phone that wants it, and of the harness as it is set up. */
export interface PermissionsFacts {
  /** The session's folder is a registered one, and still is what it was. */
  registered: boolean;
  /** The person at the computer allowed it to this very phone, the one word that it wants. */
  allowed: boolean;
  /** Of `auto` alone: whether the harness can decide by itself as monadd runs it now, or why not. Absent is no. */
  canDecide?: true | PermissionsRefusal;
}

export type PermissionsJudge = (record: SessionRecord, deviceId: string | undefined, to: Unasked) => PermissionsFacts;

/**
 * Why a session has to go on asking, or undefined when it need not. What the session is comes first: where that is in the
 * way, nothing that somebody does at the computer helps.
 */
export function whyItAsks(to: Unasked, about: WhatAsks): PermissionsRefusal | undefined {
  if (parseBackendId(about.backend)?.kind === "claude-local") {
    return "harness_cannot"; // Nowhere and in no mode (decision record 0025).
  }
  const canDecide = about.canDecide ?? "not_available";
  if (to === "auto" && canDecide === "not_available") {
    return canDecide; // Nowhere on this computer, so no other folder and no other mode helps.
  }
  if (about.mode !== "interactive") {
    return about.mode;
  }
  if (about.pullRequest) {
    return "pull_request";
  }
  if (about.backend === MIXED_BACKEND) {
    return "mixed";
  }
  switch (about.origin) {
    case undefined:
      break;
    case "chat":
      return "chat";
    case "copy":
      return "own_copy";
    default:
      return "picked_folder";
  }
  if (about.trust !== "trusted") {
    return "not_trusted";
  }
  if (to === "auto") {
    if (parseBackendId(about.backend)?.kind !== "claude-acp") {
      return "harness_cannot";
    }
    if (canDecide !== true) {
      return canDecide;
    }
  }
  if (!about.registered) {
    return "not_registered";
  }
  return about.allowed ? undefined : "allow_on_computer";
}

const REFUSALS: Record<PermissionsRefusal, string> = {
  not_available: "The mode in which the agent decides by itself is not available yet.",
  review: "A review asks for nothing and changes nothing. It stays that way.",
  fix: "Fix mode has rules of its own for what it does without a question.",
  pull_request: "Work on a pull request always asks.",
  chat: "A plain chat always asks. This is only possible in the project's own folder.",
  mixed: "A mixed session always asks.",
  own_copy: "A session in a copy that monad made always asks. This is only possible in the project's own folder.",
  picked_folder: "A session in a folder that was picked on a phone always asks. This is only possible in a folder that is registered on the computer.",
  not_trusted: "This session always asks: monad does not know whose code is in its folder.",
  not_registered: "This is only possible in a folder that is registered on the computer: monad project add <folder>.",
  allow_on_computer: "The computer does not allow this phone that yet. Type there once: monad permissions allow",
  harness_cannot: "Only Claude Code can decide by itself in monad so far.",
  model_cannot: "This model has no automatic mode in Claude Code. Choose another one.",
  changed_address: "This is only possible where Claude Code talks to Anthropic's own address. Here it may talk to another one.",
  version_too_old: "The Claude Code that runs here is no version of which monad knows that it can decide by itself.",
};

const LOCAL_ASKS = "A local model in Claude Code always asks.";

const CODEX_IS_FREE = "Codex then also works without its sandbox: what it runs can do all that you can on this computer, the network included.";

/**
 * What is different with a harness where nothing asks, for whoever is about to choose it: undefined where the general words are the
 * whole truth, as with Claude Code and with monad's own loop.
 */
export function whereNothingAsks(backend: string): string | undefined {
  switch (parseBackendId(backend)?.kind) {
    case "codex-acp":
      return CODEX_IS_FREE;
    case "opencode-acp":
      return "opencode has no sandbox: what it runs can do all that you can on this computer, the network included. monad still refuses some things there, such as a command that is to go on after the answer, and that ends the answer.";
  }
}

/** Somebody wanted a session to stop asking, or to write to one that did, and may not. The message is for that person. */
export class PermissionsRefusedError extends Error {
  /** `wanted` is the word that they wanted. The computer allows each of the two by itself. `backend` is the session's. */
  constructor(
    readonly reason: PermissionsRefusal,
    readonly wanted: Unasked,
    backend = "",
  ) {
    const isLocal = reason === "harness_cannot" && parseBackendId(backend)?.kind === "claude-local";
    super(isLocal ? LOCAL_ASKS : reason === "allow_on_computer" ? `${REFUSALS[reason]} ${wanted}` : REFUSALS[reason]);
    this.name = "PermissionsRefusedError";
  }
}

const NOTHING_ASKS =
  "Nothing asks in this session from now on. Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again.";

/** What Claude Code does in `auto` without a word of its judge, measured (packages/backends/test/vendor-auto.test.ts). */
export const JUDGE_DOES_NOT_SEE =
  "The judge does not see everything: Claude can change files in the folder and read any file of yours without it, and what your own Claude settings allow runs without it too.";

/** What the log says as a session stops asking. True ones: what it changes and starts outlives it. */
export const STOPS_ASKING: Record<Unasked, string> = {
  skip: NOTHING_ASKS,
  auto: `Claude decides by itself in this session from now on, and most things run without a question. The judge is Anthropic's, not monad's: it can be wrong, and it is no sandbox. ${JUDGE_DOES_NOT_SEE} Some things are refused, and after several refusals in one answer you are asked. What Claude still runs in the background from before ends with the next message. Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again.`,
};

/** The same in a session with this backend. With Codex it has to say that the sandbox is off too. */
export function stopsAsking(to: Unasked, backend: string): string {
  return to === "skip" && parseBackendId(backend)?.kind === "codex-acp" ? `${STOPS_ASKING.skip} ${CODEX_IS_FREE}` : STOPS_ASKING[to];
}

const AGAIN: Record<PermissionsReason, string> = {
  person: "From now on this session asks.",
  hour: "No message went out for an hour. This session asks again.",
  restart: "monad was restarted. This session asks again.",
  computer: "The computer does not allow it any more. This session asks again.",
  mode: "The mode of this session is being switched. It asks again.",
  closed: "This session was closed. When it is opened again, it asks.",
  model: "This model has no automatic mode in Claude Code. This session asks again.",
  address: "Claude Code may talk to another address than Anthropic's own now. This session asks again.",
  harness: "Claude Code did not decide by itself in the way that monad counts on. This session asks again.",
  handover: "Another AI goes on here. This session asks again.",
};
/** The ends that somebody brings about while something may run. */
const MEANWHILE: PermissionsReason[] = ["person", "computer", "mode"];

/**
 * What the log says as a session asks again in which `from` held. Where the vendor decided by itself that stops the answer that
 * runs (`stopped`), since nothing of it could be asked about any more. Where nothing asked, it goes on and asks.
 */
export function asksAgain(from: Unasked, reason: PermissionsReason, stopped = false): string {
  const goesOn = from === "skip" ? "What it has already started goes on." : "Commands that it has started can go on.";
  return [AGAIN[reason], ...(stopped ? ["What Claude was doing was stopped."] : []), ...(stopped || MEANWHILE.includes(reason) ? [goesOn] : [])].join(" ");
}

/** What the log says where the phone that chose it may still have the vendor decide, and the one whose message it answers may not. */
export const SENDER_MAY_NOT =
  "The phone that sent this message may not have Claude decide by itself any more. What Claude was doing was stopped. Commands that it has started can go on.";

/** What somebody at the computer hears who writes to such a session. */
export function onlyFromThePhone(id: string, now: Unasked): string {
  return `${now === "auto" ? "Claude decides by itself" : "Nothing asks"} in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${id}`;
}

/** The daemon's word on the facts, from the list of folders, that of phones, and what it knows of its harness. */
export function permissionsJudge(projects: Projects, devices: DeviceStore, canDecide?: () => true | PermissionsRefusal | undefined): PermissionsJudge {
  return (record, deviceId, to) => ({
    registered: projects.writable(record).writable,
    allowed: deviceId !== undefined && devices.may(to, deviceId),
    canDecide: to === "auto" ? canDecide?.() : undefined,
  });
}
