import { componentsInside, type ContainmentHost, containmentOf, resolvePhysicalPath } from "./containment.ts";
import { MONAD_HOME_ENV } from "./paths.ts";
import { worktreesRoot } from "./worktree.ts";

/**
 * monad's own folder (monadStateDir) has monadd's token, the keys of paid models, the pairing of the phones and the log of every chat.
 * No AI reads there unasked, in no mode but the one in which nothing asks, and fix mode changes nothing there by itself. What is free
 * is the session's own part: the copy of a project or the worktree of a pull request, `worktrees/<repository>/<session>`, and the
 * folder of a chat, `worktrees/chat/<session>`.
 */

/** Whose reading is judged: monad's own folder, and the folder of the session. */
export interface OwnFolder {
  stateDir: string;
  cwd: string;
}

/**
 * The two names below `worktrees` of the session's own part, or undefined where it has none. A session that somebody opened in
 * `worktrees` itself, or in the folder of one repository there, has none: below it are the copies of other sessions.
 */
export function ownCopyOf({ stateDir, cwd }: OwnFolder, host: ContainmentHost = {}): [string, string] | undefined {
  const [repository, session] = componentsInside(worktreesRoot({ [MONAD_HOME_ENV]: stateDir }, host.path), cwd, host) ?? [];
  return repository === undefined || session === undefined ? undefined : [repository, session];
}

/**
 * Whether `path`, a relative one from the session's folder, can lie in monad's own folder and outside of the session's part of it. A
 * place that nobody can be sure of counts as one there.
 */
export function isMonadsOwn(path: string, own: OwnFolder, host: ContainmentHost = {}): boolean {
  const state = resolvePhysicalPath(own.stateDir, host);
  const place = resolvePhysicalPath(path, { ...host, base: own.cwd });
  if (state !== undefined && place !== undefined && containmentOf(state, place, host) === "outside") {
    return false;
  }
  const copy = ownCopyOf(own, host);
  const below = componentsInside(worktreesRoot({ [MONAD_HOME_ENV]: own.stateDir }, host.path), path, { ...host, base: own.cwd });
  return copy === undefined || below?.[0] !== copy[0] || below[1] !== copy[1];
}
