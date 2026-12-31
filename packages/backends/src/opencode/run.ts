import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ENGINE_VERSION } from "@aaroncx/checks";
import type { BackendHooks } from "@aaroncx/engine";
import { AcpClientBackend } from "../acp-client.ts";
import { OPENCODE_HARNESS } from "./harness.ts";
import { opencodeHome } from "./home.ts";
import { endServer, serverOf } from "./server.ts";
import type { OpencodeStart } from "./start.ts";
import { type Heard, tryOpencode } from "./trial.ts";

type Env = Record<string, string | undefined>;

const CLIENT = { name: "monad", version: ENGINE_VERSION };

/** How long another start waits for one. It takes about a second. */
const START_LIMIT_MS = 20_000;

/**
 * One start in this home after the other, also of another program of monad's: opencode makes its database with the first one, and two
 * at once break it for one of them. The turn is a lock of SQLite's, which goes with the program that has it. A start that hangs
 * holds the others up only for so long.
 */
export async function inTurn<T>(env: Env | undefined, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  const turn = new Database(join(opencodeHome(env), "starting"));
  try {
    for (const end = performance.now() + START_LIMIT_MS; !takes(turn) && performance.now() < end; ) {
      await Bun.sleep(20);
      signal.throwIfAborted();
    }
    return await start();
  } finally {
    turn.close();
  }
}

function takes(turn: Database): boolean {
  try {
    turn.run("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "SQLITE_BUSY") {
      throw error;
    }
    return false;
  }
}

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
 * Starts the opencode that was made ready and has it pass monad's trial, all that a session does before its conversation. Gives it, and
 * the process of its server. One that does not pass is ended.
 */
export async function startTried(start: OpencodeStart, { env, id, hooks, heard, stderr, signal }: TriedOptions): Promise<{ acp: AcpClientBackend; server: number | undefined }> {
  const { command, trial: model, commands, bait } = start;
  const acp = await inTurn(env, signal, () =>
    AcpClientBackend.start({
      harness: OPENCODE_HARNESS,
      command,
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
  let server: number | undefined;
  try {
    server = await serverOf(acp.pid, command);
    await tryOpencode({ acp, model, commands, bait, heard, signal });
    return { acp, server };
  } catch (error) {
    await acp.close().catch(() => {});
    await endServer(server, command);
    throw error;
  }
}
