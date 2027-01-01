import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "@aaroncx/checks";
import { findNode } from "../claude.ts";
import type { AcpHarness } from "../harness.ts";
import { codexHome, NO_REPOSITORY } from "./home.ts";
import { CODEX_VERSION, resolveCodexPair } from "./pair.ts";

type Env = Record<string, string | undefined>;

/**
 * Has Codex keep its sign-in in the home folder that monad gives it, in a file, also before monad has written its settings
 * there. In the system's keychain it would be one for every Codex of the user.
 */
export const OWN_SIGN_IN = ["-c", 'cli_auth_credentials_store="file"'];

/** What to do where nobody is signed in, wherever somebody hears of it. */
export const SIGN_IN = "Codex is not signed in. On the computer run: monad harness login codex";

/** The environment of a Codex that monad runs for its sign-in: `base` is a vendor's (defaultChildEnv), so no key is in it. */
export const signInEnv = (base: Env, own: Env): Env => ({ ...base, ...NO_REPOSITORY, CODEX_HOME: codexHome(own) });

/** Asks the pinned Codex itself, which sends nothing for it. Its words can name the account, and stay here. */
function askSignIn({ command, cwd, env, own, signal }: Parameters<AcpHarness["signInState"]>[0]): ReturnType<AcpHarness["signInState"]> {
  if (!existsSync(codexHome(own))) {
    return Promise.resolve({ state: "unauthenticated" }); // Codex starts in no home that is not there.
  }
  const [file = "", ...first] = command;
  return new Promise((resolve, reject) => {
    execFile(file, [...first, ...OWN_SIGN_IN, "login", "status"], { cwd, env: signInEnv(env, own), signal, windowsHide: true }, (error, _stdout, stderr) => {
      if (error === null) {
        resolve({ state: "authenticated" });
      } else if (/^(not logged in\s*$|error checking login status:)/im.test(stderr)) {
        // The second one is about a file that it cannot read, and a new sign-in puts another in its place.
        resolve({ state: "unauthenticated" });
      } else {
        reject(new Error("Codex did not say whether it is signed in"));
      }
    });
  });
}

/**
 * Codex behind codex-acp and monad's gate: its row in the table of harnesses (decision record 0020). It has no modes here: the
 * gate writes into every turn that Codex asks, and refuses every other word about it (decision record 0019).
 */
export const CODEX_HARNESS: AcpHarness = {
  id: "codex",
  name: "Codex",
  // Each read of its model is a command, and asks. What Codex itself reads of the folder are its skills (decision record 0019).
  readsUnasked: false,
  // Every model in the list of the pinned Codex does.
  seesPictures: true,
  version: CODEX_VERSION,
  command: async (env, signal) => {
    const { codex } = resolveCodexPair(env);
    await requireNode(env, undefined, signal);
    return { argv: [codex] }; // No node runs this one, so none has a folder for its PATH.
  },
  options: { model: "model", effort: "reasoning_effort" },
  planPool: "codex",
  signInState: askSignIn,
};

/** The node that the adapter runs under, and what goes on the PATH with it (CommandLine.nodeFolder). Throws, and says what to do, where there is none. */
export async function requireNode(env: Env, nodeDir?: string, signal?: AbortSignal): Promise<{ node: string; nodeFolder?: string }> {
  const { node, folder, searched, advice } = await findNode(env, nodeDir, undefined, signal);
  if (node === null) {
    throw new Error(`codex-acp needs node >= 22 and none was found ${searched}; ${advice}`);
  }
  return { node, nodeFolder: folder };
}

/**
 * The efforts of each model, by the list of models in Codex's home (the gate writes it there, home.ts), and which it has by itself. A
 * session without an effort of its own gets that one: Codex keeps the one from before when the model changes, and has no word for
 * giving it back. The adapter names the efforts of one model at a time.
 */
export function effortsHere(env: Env): Map<string, { all: string[]; own?: string }> {
  const { models } = JSON.parse(readFileSync(join(codexHome(env), "models.json"), "utf8")) as {
    models: Array<{ slug: string; default_reasoning_level?: string | null; supported_reasoning_levels: Array<{ effort: string }> }>;
  };
  return new Map(models.map(({ slug, default_reasoning_level: own, supported_reasoning_levels: levels }) => [slug, { all: levels.map(({ effort }) => effort), ...(own ? { own } : {}) }]));
}
