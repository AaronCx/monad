import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What monadd starts with where Windows starts it by itself (decision record 0022). What Windows starts at a sign-in is one command: it
 * has no place for an environment and none for a log. So `monad daemon install` writes both into this file, and Windows runs
 * `monadd --by-itself`, which reads it. It imports nothing of monad's, because that first program stays as long as monadd runs.
 */
export interface ByItself {
  madeBy: "monad daemon install";
  /** monadd, by its whole path. */
  program: string[];
  /** What it gets on top of the account's own environment. */
  env: Record<string, string>;
  /** The name of its task. */
  task?: string;
  /**
   * Why Windows did not take it as a task, so that it stands in the account's list of what starts at a sign-in. With a `task` beside it
   * Windows can have one all the same, as an earlier one that this account may not change.
   */
  noTask?: string;
  /** Somebody stopped it, so nothing starts it by itself. The task is switched off then too, but not every account may do that with its own. */
  off?: true;
}

export const BY_ITSELF_FLAG = "--by-itself";

/** Only the monadd of ~/.monad starts by itself, so a MONAD_HOME that the account has by now says nothing here. */
export const byItselfPath = (): string => join(homedir(), ".monad", "by-itself.json");

/** Undefined where there is none. Throws where it cannot be used. */
export function readByItself(path = byItselfPath()): ByItself | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const given = JSON.parse(text) as Partial<ByItself> | null;
  if (!Array.isArray(given?.program) || typeof given.program[0] !== "string" || typeof given.env?.MONAD_HOME !== "string") {
    throw new Error(`${path} does not say how monadd starts`);
  }
  return given as ByItself;
}
