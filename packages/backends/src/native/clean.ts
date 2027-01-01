import { Secrets } from "./output.ts";
import { loadProvidersConfig, secretKeys } from "./provider.ts";

/** So that a text in many parts does not read the file for each of them. */
const READ_AGAIN_MS = 1000;

/**
 * Takes the keys of monad's own models out of a text that another AI gets, such as what was said and done in a chat. They are
 * those of providers.json and the environment now, and every one that was there before: what a chat read of it then is in its
 * log for good. Where the file cannot be read, those of the environment and the earlier ones are known still.
 */
export function keysOut(env: Record<string, string | undefined> = process.env, now: () => number = Date.now): (text: string) => string {
  const secrets = new Secrets();
  let readAgain = Number.NEGATIVE_INFINITY;
  const config = () => {
    try {
      return loadProvidersConfig(env);
    } catch {
      return {};
    }
  };
  return (text) => {
    if (now() >= readAgain) {
      readAgain = now() + READ_AGAIN_MS;
      secrets.add(secretKeys(config(), env));
    }
    return secrets.scrub(text);
  };
}
