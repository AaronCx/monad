import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opencodeHome } from "./home.ts";

type Env = Record<string, string | undefined>;

/**
 * A file of monad's own that says that somebody signed in or out: another text each time, and no file where nobody ever did. opencode
 * keeps its sign-ins in its database, which monad does not open and which changes with every chat.
 */
const markOf = (env: Env): string => join(opencodeHome(env), "sign-in");

/** What stands there now, or undefined where nobody is signed in as far as monad knows. */
export function signInMark(env: Env = process.env): string | undefined {
  try {
    return readFileSync(markOf(env), "utf8");
  } catch {
    return undefined;
  }
}

/** Somebody may be signed in with another provider from now on. */
export function noteSignIn(env: Env = process.env): void {
  mkdirSync(opencodeHome(env), { recursive: true, mode: 0o700 });
  writeFileSync(markOf(env), crypto.randomUUID(), { mode: 0o600 });
}

/** Nobody is signed in any more. */
export function forgetSignIn(env: Env = process.env): void {
  rmSync(markOf(env), { force: true });
}
