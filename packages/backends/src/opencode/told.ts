import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { opencodeHome } from "./home.ts";
import { signInMark } from "./sign-in.ts";

type Env = Record<string, string | undefined>;

/** The models of some providers, by opencode's name for each provider. */
export type Told = Readonly<Record<string, readonly string[]>>;

const ToldSchema = z.object({ mark: z.string(), models: z.record(z.string(), z.array(z.string())) });

/**
 * What the last session of each provider heard of its models, of those that opencode asks for them as a session starts (asksForModels):
 * a plan of GitHub Copilot's has not every model that opencode brings. A look at opencode reaches nobody, so it cannot hear that
 * itself. It counts until somebody signs in or out.
 */
const toldIn = (env: Env): string => join(opencodeHome(env), "told");

export function toldModels(env: Env = process.env): Told {
  try {
    const { mark, models } = ToldSchema.parse(JSON.parse(readFileSync(toldIn(env), "utf8")));
    return mark === signInMark(env) ? models : {};
  } catch {
    return {}; // No session yet, or a file that is being written.
  }
}

/**
 * What a session heard that began with the sign-ins of `mark` (signInMark). Gives whether that is another list than before. One that
 * goes on after somebody signed in or out can speak of the account from before, and teaches nothing any more.
 */
export function noteTold(provider: string, models: string[], mark: string | undefined, env: Env = process.env): boolean {
  const before = toldModels(env);
  if (mark === undefined || mark !== signInMark(env) || isDeepStrictEqual(before[provider], models)) {
    return false;
  }
  writeFileSync(toldIn(env), JSON.stringify({ mark, models: { ...before, [provider]: models } }), { mode: 0o600 });
  return true;
}
