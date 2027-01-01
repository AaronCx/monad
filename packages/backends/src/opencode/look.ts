import type { BackendHooks } from "@aaroncx/engine";
import type { BackendState } from "@aaroncx/protocol";
import { GateError } from "../codex/gate.ts";
import type { GatedLook } from "../harness.ts";
import { type AskOptions, askOpencode, modelsOf } from "./ask.ts";
import { OPENCODE_HARNESS } from "./harness.ts";
import { machinePlaces, machineSettings } from "./home.ts";
import { leftOut, type OpencodeModel, type OpencodeReceiver, offerOf, readyWith, receiversOf, whyNotOn } from "./models.ts";
import { opencodeUnavailable, requireOpencodeAsPinned, resolveOpencode } from "./program.ts";
import { startTried } from "./run.ts";
import { endServer } from "./server.ts";
import { signInMark } from "./sign-in.ts";
import { toldModels } from "./told.ts";
import type { Heard } from "./trial.ts";

/** What a person with a phone reads of each state: why, and the one next step. The computer's own person gets `detail` too. */
export const OPENCODE_HINTS: Record<Exclude<BackendState, "ready">, string> & { stopped: string } = {
  not_installed: "opencode is not set up for monad. On the computer run: monad harness (it shows what is missing)",
  not_signed_in: "opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)",
  unreachable: "opencode does not start. For the reason run on the computer: monad harness",
  unknown: "monad does not know yet how opencode stands. Open the list again in a moment.",
  stopped: "monad does not start opencode the way this computer is set up. For the reason run there: monad harness",
};

export interface OpencodeLookOptions extends Omit<AskOptions, "signal" | "connect"> {
  limitMs?: number;
  /** For tests: where the pinned program is looked for. */
  roots?: string[];
}

/** A look takes two or three seconds. One that takes this long hangs. */
const LOOK_LIMIT_MS = 30_000;

/** How long it counts that opencode started. Every start of a session has its own trial before a message goes out. */
const STARTED_COUNTS_MS = 60 * 60_000;

/**
 * Every model that opencode has with the sign-ins that it keeps, and that a session would start: the same start and the same trial as
 * each session's, in an empty folder. Without a sign-in nothing is tried. No provider hears of it, so it says nothing of whether a
 * sign-in is still good.
 */
async function lookInside(options: AskOptions): Promise<OpencodeModel[]> {
  return await askOpencode(options, async (start) => {
    const { env, signal } = options;
    const models = await modelsOf(start, env, signal);
    if (offerOf(models).models.length > 0) {
      const heard: Heard = { updates: [], questions: [] };
      const { acp, server } = await startTried(start, { env, id: "look", hooks: listening(heard), heard, stderr: "ignore", signal });
      await acp.close().catch(() => {});
      await endServer(server, start.command);
    }
    return models;
  });
}

/** Nobody is asked anything in a look. */
const listening = (heard: Heard): BackendHooks => ({
  onUpdate: ({ update }) => void heard.updates.push(update),
  requestPermission: async (params) => {
    heard.questions.push(params);
    const no = params.options.find(({ kind }) => kind === "reject_once");
    return { outcome: no === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: no.optionId } };
  },
  setAgentSessionId: () => {},
  onError: () => {},
  onVendorModeChange: () => {},
  replayLog: () => [],
});

export interface OpencodeLooks {
  (signal: AbortSignal, again?: boolean): Promise<GatedLook>;
  /** Why no session can run on this model, by all that the last look that was ready saw and not only what a list has (whyNotOn). */
  whyNotOn(model: string): string | undefined;
  /** Who gets a chat on each model that the last look found (receiversOf). Undefined before the first one has ended. */
  receivers(): OpencodeReceiver[] | undefined;
}

/**
 * The looks at opencode of one monadd, one after the other. What is on the disk is looked at each time, and opencode is started only
 * where somebody signed in for monad (signInMark), and then where that has not been for an hour, after another sign-in, after a look
 * that found something wrong, or with `again`. None of them ever throws.
 */
export function opencodeLooks(options: OpencodeLookOptions = {}, now: () => number = Date.now): OpencodeLooks {
  const { limitMs = LOOK_LIMIT_MS, roots, ...ask } = options;
  const { env = process.env, machine = machinePlaces() } = options;
  const { version } = OPENCODE_HARNESS;
  /** What opencode had as it last started, and until when that counts. */
  let started: { mark: string; until: number; models: OpencodeModel[] } | undefined;
  /** The same of the last look that ended, which counts while another one runs. */
  let last: OpencodeModel[] | undefined;

  const look = async (signal: AbortSignal): Promise<GatedLook> => {
    const isKind = opencodeUnavailable(process.platform, process.arch, options.passedOn);
    if (isKind !== undefined) {
      return { state: "not_available", detail: isKind };
    }
    const settings = machineSettings(machine);
    if (settings !== undefined) {
      return { state: "not_available", hint: OPENCODE_HINTS.stopped, detail: settings.message };
    }
    try {
      await requireOpencodeAsPinned(resolveOpencode(env, roots));
    } catch (error) {
      return { state: "not_installed", hint: OPENCODE_HINTS.not_installed, detail: (error as Error).message };
    }
    const mark = signInMark(env);
    if (mark !== undefined && (started === undefined || started.mark !== mark || started.until <= now())) {
      try {
        started = { mark, until: now() + STARTED_COUNTS_MS, models: await lookInside({ ...ask, signal }) };
      } catch (error) {
        if (error instanceof GateError) {
          return { state: "not_available", hint: OPENCODE_HINTS.stopped, detail: error.message, version };
        }
        throw error;
      }
    }
    const offer = offerOf(mark === undefined ? [] : (started?.models ?? []), undefined, toldModels(env));
    if (offer.models.length === 0) {
      return { state: "not_signed_in", hint: OPENCODE_HINTS.not_signed_in, version };
    }
    const hint = leftOut(offer);
    return { state: "ready", ...(hint === undefined ? {} : { hint }), detail: readyWith(offer), version, models: offer.models };
  };

  const lookNow = async (signal: AbortSignal, again = false): Promise<GatedLook> => {
    if (again) {
      started = undefined;
    }
    const limit = AbortSignal.timeout(limitMs);
    const isNot = (detail: string): GatedLook => ({ state: "unreachable", hint: OPENCODE_HINTS.unreachable, detail, version });
    let seen = await look(AbortSignal.any([signal, limit])).catch((error: Error) => isNot(error.message));
    if (seen.state !== "ready" && seen.state !== "not_signed_in") {
      started = undefined;
      // What a look says that was ended says nothing of opencode. One that took too long says that a session would too.
      seen = signal.aborted ? OPENCODE_UNKNOWN : limit.aborted ? isNot(`it did not answer within ${limitMs / 1000} seconds.`) : seen;
    }
    last = seen.state === "ready" ? started?.models : [];
    return seen;
  };
  return Object.assign(lookNow, {
    whyNotOn: (model: string) => started && whyNotOn(model, started.models),
    receivers: () => last && receiversOf(last, toldModels(env)),
  });
}

/** What is known before the first look has ended. */
export const OPENCODE_UNKNOWN = { state: "unknown", hint: OPENCODE_HINTS.unknown } as const;
