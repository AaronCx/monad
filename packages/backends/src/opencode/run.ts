import { join } from "node:path";
import { ENGINE_VERSION } from "@aaroncx/checks";
import { type BackendHooks, inTurn as startInTurn } from "@aaroncx/engine";
import { AcpClientBackend } from "../acp-client.ts";
import { OPENCODE_HARNESS } from "./harness.ts";
import { opencodeHome } from "./home.ts";
import type { OpencodeStart } from "./start.ts";
import { type Heard, tryOpencode } from "./trial.ts";

type Env = Record<string, string | undefined>;

const CLIENT = { name: "monad", version: ENGINE_VERSION };

/** How long another start waits for one. It takes about a second. */
const START_LIMIT_MS = 20_000;

/**
 * One start in this home after the other, also of another program of monad's: opencode makes its database with the first one, and two
 * at once break it for one of them.
 */
export const inTurn = async <T>(env: Env | undefined, signal: AbortSignal, start: () => Promise<T>): Promise<T> =>
  await startInTurn(join(opencodeHome(env), "starting"), { limitMs: START_LIMIT_MS, signal }, start);

export interface TriedOptions {
  env?: Env;
  /** monad's own id of the session. */
  id: string;
  hooks: BackendHooks;
  /** What opencode says during the trial, which `hooks` put there (tryOpencode). */
  heard: Heard;
  stderr?: "inherit" | "ignore";
  signal: AbortSignal;
}

/**
 * Starts the opencode that was made ready and has it pass monad's trial, all that a session does before its conversation. One that does
 * not pass is ended.
 */
export async function startTried(start: OpencodeStart, { env, id, hooks, heard, stderr, signal }: TriedOptions): Promise<AcpClientBackend> {
  const { command, trial: model, commands, bait } = start;
  const acp = await inTurn(env, signal, () =>
    AcpClientBackend.start({
      harness: OPENCODE_HARNESS,
      command,
      // A second process of the same program, which does the work. It ends by itself once the first one is gone, and one that hangs does not.
      program: "opencode's server",
      cwd: start.folder,
      startIn: start.startIn,
      env: start.env,
      monadSessionId: id,
      hooks,
      clientInfo: CLIENT,
      stderr,
      sessionMeta: {},
      signal,
    }),
  );
  try {
    await tryOpencode({ acp, model, commands, bait, heard, signal });
    return acp;
  } catch (error) {
    await acp.close().catch(() => {});
    throw error;
  }
}
