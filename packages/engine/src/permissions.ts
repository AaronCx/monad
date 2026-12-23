import {
  MIXED_BACKEND,
  type Permissions,
  type PermissionsReason,
  type PermissionsRefusal,
  type SessionMode,
  type SessionRecord,
  type TrustLevel,
} from "@aaroncx/protocol";
import type { DeviceStore } from "./devices.ts";
import type { Projects } from "./projects.ts";
import type { OriginKind } from "./writing-tables.ts";

/**
 * Sessions in which nothing asks (decision record 0018): which can be one, and what is said about it. When monad then
 * says yes, and when that ends, is SessionManager's.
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

/** What only the daemon can say: of the folder, and of the phone that wants it. */
export interface PermissionsFacts {
  /** The session's folder is a registered one, and still is what it was. */
  registered: boolean;
  /** The person at the computer allowed it to this very phone. */
  allowed: boolean;
}

export type PermissionsJudge = (record: SessionRecord, deviceId: string | undefined) => PermissionsFacts;

/**
 * Why a session has to go on asking, or undefined when it need not. What the session is comes first: where that is in the
 * way, nothing that somebody does at the computer helps.
 */
export function whyItAsks(to: Exclude<Permissions, "ask">, about: WhatAsks): PermissionsRefusal | undefined {
  if (to !== "skip") {
    return "not_available";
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
  allow_on_computer: "The computer does not allow this phone that yet. Type there once: monad permissions allow skip",
};

/** Somebody wanted a session to stop asking, or to write to one that did, and may not. The message is for that person. */
export class PermissionsRefusedError extends Error {
  constructor(readonly reason: PermissionsRefusal) {
    super(REFUSALS[reason]);
    this.name = "PermissionsRefusedError";
  }
}

/** What the log says as a session stops asking. True ones: what it changes and starts outlives it. */
export const NOTHING_ASKS =
  "Nothing asks in this session from now on. Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again.";

const GOES_ON = "What it has already started goes on.";

/** What the log says as a session asks again. */
export const ASKS_AGAIN: Record<PermissionsReason, string> = {
  person: `From now on this session asks. ${GOES_ON}`,
  hour: "No message went out for an hour. This session asks again.",
  restart: "monad was restarted. This session asks again.",
  computer: `The computer does not allow it any more. This session asks again. ${GOES_ON}`,
  mode: `The mode of this session is being switched. It asks again. ${GOES_ON}`,
  closed: "This session was closed. When it is opened again, it asks.",
};

/** What somebody at the computer hears who writes to such a session. */
export function onlyFromThePhone(id: string): string {
  return `Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${id}`;
}

/** The daemon's word on both facts, from the list of folders and that of phones. */
export function permissionsJudge(projects: Projects, devices: DeviceStore): PermissionsJudge {
  return (record, deviceId) => ({
    registered: projects.writable(record).writable,
    allowed: deviceId !== undefined && devices.maySkip(deviceId),
  });
}
