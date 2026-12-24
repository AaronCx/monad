import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendHooks } from "@aaroncx/engine";
import type { BackendState, HarnessState, ModelChoice } from "@aaroncx/protocol";
import { AcpClientBackend } from "../acp-client.ts";
import { defaultChildEnv } from "../claude.ts";
import { type HarnessLook, lookAtHarness } from "../harness.ts";
import { aboutOf, CLIENT, isSignedOut } from "./backend.ts";
import { GateError, REFUSED } from "./gate.ts";
import { CODEX_HARNESS, effortsHere, SIGN_IN } from "./harness.ts";
import { codexHome, machineFolder, strangeSettings } from "./home.ts";
import { type CodexPair, codexUnavailable } from "./pair.ts";
import { requireSandbox } from "./run.ts";
import { type CodexStart, type CodexStartOptions, prepareCodexStart } from "./start.ts";

type Env = Record<string, string | undefined>;

/**
 * How Codex stands. `not_available` is for the person at the computer: monad does not start it here, whatever they set up in
 * monad. With a `hint` it is about this one computer, and without one nobody can change it.
 */
export type CodexLook = Omit<HarnessLook, "state"> & {
  state: HarnessState;
  /** What a session can run on, when it is ready. */
  models?: ModelChoice[];
};

/** What a person with a phone reads of each state: why, and the one next step. The computer's own person gets `detail` too. */
export const CODEX_HINTS: Record<Exclude<BackendState, "ready">, string> & { stopped: string } = {
  not_installed: "Codex is not set up for monad. On the computer run: monad harness (it shows what is missing)",
  not_signed_in: `${SIGN_IN} (it shows a link and a code for any device)`,
  unreachable: "Codex does not start. For the reason run on the computer: monad harness",
  unknown: "monad does not know yet how Codex stands. Open the list again in a moment.",
  stopped: "monad does not start Codex the way this computer is set up. For the reason run there: monad harness",
};
/** What is known before the first look has ended. */
export const CODEX_UNKNOWN = { state: "unknown", hint: CODEX_HINTS.unknown } as const;

export interface CodexLookOptions extends Pick<CodexStartOptions, "passedOn" | "machine" | "pair" | "program" | "testServer"> {
  /** A folder of monad's own, in which Codex is asked for its sign-in. */
  cwd: string;
  signal: AbortSignal;
  env?: Env;
  limitMs?: number;
}

/** A look takes a second or two. One that takes this long hangs. */
const LOOK_LIMIT_MS = 30_000;

export interface WhyNoCodexOptions extends Pick<CodexLookOptions, "env" | "passedOn" | "machine"> {
  pair?: Pick<CodexPair, "codex">;
  signal?: AbortSignal;
}

/** Why no session with Codex starts on this computer, in a sentence, or undefined where one can. */
export async function whyNoCodex({ env = process.env, passedOn, machine = machineFolder(env), pair, signal }: WhyNoCodexOptions): Promise<string | undefined> {
  const why = codexUnavailable(process.platform, process.arch, passedOn) ?? strangeSettings(codexHome(env), machine);
  if (why !== undefined || process.platform !== "linux") {
    return why;
  }
  let command: string[];
  try {
    command = pair === undefined ? CODEX_HARNESS.command(env) : [pair.codex];
  } catch {
    return undefined; // It is not set up, and nothing can be tried. Whoever asks says so.
  }
  const empty = mkdtempSync(join(tmpdir(), "monad-codex-look-"));
  try {
    await requireSandbox(command, empty, defaultChildEnv({}, process.platform, env), signal);
    return undefined;
  } catch (error) {
    if (error instanceof GateError) {
      return error.message;
    }
    throw error;
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

/** Nobody asks anything of the conversation of a look, and nothing of it is kept. */
const NOBODY: BackendHooks = {
  onUpdate: () => {},
  requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  setAgentSessionId: () => {},
  onError: () => {},
  onVendorModeChange: () => {},
  replayLog: () => [],
};

/** The least of the adapter's modes, for each of monad's. */
const LEAST = { interactive: "read-only", review: "read-only", fix: "read-only" };

/**
 * Starts Codex in an empty folder as a session does, through the adapter and the gate, and gives the models that it has. Throws a
 * GateError where monad does not start it: a request of the adapter's that is not on the gate's list has to be refused, and in the
 * conversation that begins Codex has to show that it asks (gate.ts). That gets no message, so no model is asked and Codex keeps
 * nothing of it.
 */
async function tryStart({ env = process.env, passedOn, machine, pair, program, testServer, signal }: CodexLookOptions): Promise<ModelChoice[]> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-look-")));
  let start: CodexStart | undefined;
  let acp: AcpClientBackend | undefined;
  try {
    start = await prepareCodexStart({ cwd: folder, env, passedOn, machine, pair, program, testServer, signal });
    acp = await AcpClientBackend.start({
      harness: { ...CODEX_HARNESS, modes: LEAST },
      command: start.command,
      cwd: folder,
      env: start.env,
      monadSessionId: "look",
      hooks: NOBODY,
      clientInfo: CLIENT,
      stderr: "ignore", // It can name the account.
      sessionMeta: {},
      signal,
    });
    const session = await acp.newSession();
    // Codex has no session that monad gives a mode: the gate refuses each, also the one that it is in.
    await acp.setSessionMode("interactive").then(
      () => {
        throw new GateError("monad's gate let a request of the adapter's through that it has to refuse, so monad does not start Codex.");
      },
      (error: Error) => {
        if (aboutOf(error.cause).details !== REFUSED) {
          throw error;
        }
      },
    );
    start.confirm(session);
    const efforts = effortsHere(env);
    return (acp.offer()?.models ?? []).map((model) => ({ ...model, efforts: efforts.get(model.id)?.all ?? [] }));
  } catch (error) {
    const ended = start?.ended();
    if (ended !== undefined && !(error instanceof GateError)) {
      throw new GateError(ended);
    }
    // What the adapter says can name the account.
    throw start === undefined || error instanceof GateError || isSignedOut(error) ? error : new Error(`${start.command.join(" ")} did not start Codex, or ended before it had.`);
  } finally {
    await acp?.close().catch(() => {});
    await start?.gone();
    await start?.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The look at Codex: one state, and the one next step. Ready only where Codex started just now, as for a session. Never throws. */
export async function lookAtCodex(options: CodexLookOptions): Promise<CodexLook> {
  return await codexLooks(options)(options.signal);
}

/** How long it counts that Codex started. Every start of a session tries the gate again before a message goes out. */
const STARTED_COUNTS_MS = 60 * 60_000;

/**
 * The looks at Codex of one monadd, one after the other. What is on the disk and who is signed in is looked at each time, which
 * takes a twentieth of a second and asks nobody. Codex is started where that has not been for an hour, or with `again`: it takes one
 * second, and Codex asks the account's server six or seven small things.
 */
export function codexLooks(options: Omit<CodexLookOptions, "signal">, now: () => number = Date.now): (signal: AbortSignal, again?: boolean) => Promise<CodexLook> {
  const { env = process.env, limitMs = LOOK_LIMIT_MS } = options;
  const { version } = CODEX_HARNESS;
  /** What Codex started with, and until when that counts. */
  let started: { signIn: number; until: number; models: ModelChoice[] } | undefined;
  /** Another sign-in is another file. monad never opens it. */
  const signIn = () => statSync(join(codexHome(env), "auth.json"), { throwIfNoEntry: false })?.mtimeMs ?? 0;

  const look = async (signal: AbortSignal): Promise<CodexLook> => {
    const why = await whyNoCodex({ ...options, pair: undefined, signal });
    if (why !== undefined) {
      const isKind = codexUnavailable(process.platform, process.arch, options.passedOn) !== undefined;
      return { state: "not_available", ...(isKind ? {} : { hint: CODEX_HINTS.stopped }), detail: why };
    }
    const seen = await lookAtHarness(CODEX_HARNESS, { cwd: options.cwd, env, signal, limitMs });
    if (seen.state !== "ready") {
      return { ...seen, hint: CODEX_HINTS[seen.state] };
    }
    const mark = signIn();
    if (started === undefined || started.signIn !== mark || started.until <= now()) {
      try {
        started = { signIn: mark, until: now() + STARTED_COUNTS_MS, models: await tryStart({ ...options, signal }) };
      } catch (error) {
        if (error instanceof GateError) {
          return { state: "not_available", hint: CODEX_HINTS.stopped, detail: error.message, version };
        }
        if (isSignedOut(error)) {
          return { state: "not_signed_in", hint: CODEX_HINTS.not_signed_in, version };
        }
        throw error;
      }
    }
    return { state: "ready", version, models: started.models };
  };

  return async (signal, again = false) => {
    if (again) {
      started = undefined;
    }
    const limit = AbortSignal.timeout(limitMs);
    const isNot = (detail: string): CodexLook => ({ state: "unreachable", hint: CODEX_HINTS.unreachable, detail, version });
    let seen = await look(AbortSignal.any([signal, limit])).catch((error: Error) => isNot(error.message));
    if (seen.state !== "ready") {
      started = undefined;
      // What a look says that was ended says nothing of Codex. One that took too long says that a session would too.
      seen = signal.aborted ? CODEX_UNKNOWN : limit.aborted ? isNot(`it did not answer within ${limitMs / 1000} seconds.`) : seen;
    }
    return seen;
  };
}
