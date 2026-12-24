import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_VERSION } from "@aaroncx/checks";
import type { BackendState, HarnessState, ModelChoice } from "@aaroncx/protocol";
import { defaultChildEnv } from "../claude.ts";
import { type HarnessLook, lookAtHarness } from "../harness.ts";
import { GateError, type Message, REFUSED } from "./gate.ts";
import { CODEX_HARNESS, SIGN_IN } from "./harness.ts";
import { codexHome, machineFolder, strangeSettings } from "./home.ts";
import { type CodexPair, codexUnavailable } from "./pair.ts";
import { messagesOf, requireSandbox } from "./run.ts";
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

/** A look takes a second. One that takes this long hangs. */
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

/** Fails as soon as the signal says so, and never ends otherwise. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** What Codex calls a model, as its adapter shows it: the test of the look compares the two. */
const shown = (name: string): string =>
  !/^gpt-/i.test(name)
    ? name
    : name
        .slice("gpt-".length)
        .split(/[-/]+/)
        .filter(Boolean)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");

interface ListedModel {
  id: string;
  displayName: string;
  description?: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
}

const choiceOf = ({ id, displayName, description, supportedReasoningEfforts }: ListedModel): ModelChoice => ({
  id,
  name: shown(displayName),
  ...(description ? { description } : {}),
  efforts: supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
});

/**
 * Tries the gate in an empty folder, spoken to as the adapter speaks to it, and gives the models that Codex has: a request that is
 * not on its list is refused, and a conversation begins, for which Codex has to show that it asks (gate.ts). That has no
 * message, so no model is asked and Codex keeps nothing of it. Throws a GateError where monad does not start Codex.
 */
async function tryGate({ env = process.env, passedOn, machine, pair, program, testServer }: CodexLookOptions, signal: AbortSignal): Promise<ModelChoice[]> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-look-")));
  let start: CodexStart | undefined;
  try {
    start = await prepareCodexStart({ cwd: folder, env, passedOn, machine, pair, program, testServer, signal });
    return await tryStart(start, folder, signal);
  } catch (error) {
    const ended = start?.ended();
    throw ended === undefined || error instanceof GateError ? error : new GateError(ended);
  } finally {
    await start?.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The gate ends Codex and then itself as soon as nobody speaks to it any more, in half the time. */
const END_LIMIT_MS = 3_000;

async function tryStart(start: CodexStart, folder: string, signal: AbortSignal): Promise<ModelChoice[]> {
  const { command, cwd } = start.gate;
  const child = Bun.spawn([...command, "app-server"], { cwd, env: start.env, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const waiting = new Map<unknown, (message: Message) => void>();
  const over = (async () => {
    for await (const message of messagesOf(child.stdout)) {
      waiting.get(message.id)?.(message);
    }
    throw new Error("Codex ended before it had answered");
  })();
  const aborted = untilAborted(signal);
  // Either can fail while nothing waits for it.
  over.catch(() => {});
  aborted.catch(() => {});
  const send = (message: Message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.flush();
  };
  const ask = async (method: string, params: object): Promise<Message> => {
    const id = waiting.size + 1;
    const answer = new Promise<Message>((resolve) => waiting.set(id, resolve));
    send({ id, method, params });
    return await Promise.race([answer, over, aborted]);
  };
  const get = async (method: string, params: object) => {
    const { result, error } = await ask(method, params);
    if (error) {
      throw new Error(`Codex did not take ${method}`);
    }
    return result;
  };
  try {
    await get("initialize", { clientInfo: { name: "monad", version: ENGINE_VERSION }, capabilities: null });
    send({ method: "initialized" });
    // Codex has this request, and it runs a command without a question. Without a command it does nothing.
    const { error } = await ask("thread/shellCommand", {});
    if (error?.message !== REFUSED) {
      throw new GateError("monad's gate let a request of the adapter's through that it has to refuse, so monad does not start Codex.");
    }
    const { data } = (await get("model/list", { limit: 1000 })) as { data: ListedModel[] };
    const { thread } = (await get("thread/start", { cwd: folder })) as { thread: { id: string } };
    start.confirm(thread.id);
    return data.map(choiceOf);
  } finally {
    child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(END_LIMIT_MS)]);
    child.kill("SIGKILL");
    await child.exited;
    await start.gone();
  }
}

/** The look at Codex: one state, and the one next step. Ready only where the gate held just now. Never throws. */
export async function lookAtCodex(options: CodexLookOptions): Promise<CodexLook> {
  return await codexLooks(options)(options.signal);
}

/** How long it counts that the gate held. Every start of a session tries it again before a message goes out. */
const HELD_COUNTS_MS = 60 * 60_000;

/**
 * The looks at Codex of one monadd, one after the other. What is on the disk and who is signed in is looked at each time, which
 * takes a twentieth of a second and asks nobody. The gate is tried where that has not been for an hour: it takes one second, and
 * the Codex behind it asks the account's server four or five small things.
 */
export function codexLooks(options: Omit<CodexLookOptions, "signal">, now: () => number = Date.now): (signal: AbortSignal) => Promise<CodexLook> {
  const { env = process.env, limitMs = LOOK_LIMIT_MS } = options;
  /** What the gate held for, and until when that counts. */
  let held: { signIn: number; until: number; models: ModelChoice[] } | undefined;
  /** Another sign-in is another file. monad never opens it. */
  const signIn = () => statSync(join(codexHome(env), "auth.json"), { throwIfNoEntry: false })?.mtimeMs ?? 0;

  const look = async (stop: AbortSignal): Promise<CodexLook> => {
    const why = await whyNoCodex({ ...options, pair: undefined, signal: stop });
    if (why !== undefined) {
      const isKind = codexUnavailable(process.platform, process.arch, options.passedOn) !== undefined;
      return { state: "not_available", ...(isKind ? {} : { hint: CODEX_HINTS.stopped }), detail: why };
    }
    const seen = await lookAtHarness(CODEX_HARNESS, { cwd: options.cwd, env, signal: stop, limitMs });
    if (seen.state !== "ready") {
      return { ...seen, hint: CODEX_HINTS[seen.state] };
    }
    const { version } = seen;
    const mark = signIn();
    if (held === undefined || held.signIn !== mark || held.until <= now()) {
      try {
        held = { signIn: mark, until: now() + HELD_COUNTS_MS, models: await tryGate({ ...options, signal: stop }, stop) };
      } catch (error) {
        if (stop.aborted) {
          return { ...CODEX_UNKNOWN, version };
        }
        return error instanceof GateError
          ? { state: "not_available", hint: CODEX_HINTS.stopped, detail: error.message, version }
          : { state: "unreachable", hint: CODEX_HINTS.unreachable, detail: "it did not start, or ended before it had answered.", version };
      }
    }
    return { state: "ready", version, models: held.models };
  };

  return async (signal) => {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(limitMs)]);
    const seen = await look(stop).catch((error): CodexLook => {
      if (!stop.aborted) {
        console.error(`monadd: the look at Codex failed: ${(error as Error).message}`);
      }
      return CODEX_UNKNOWN;
    });
    if (seen.state !== "ready") {
      held = undefined;
    }
    return seen;
  };
}
