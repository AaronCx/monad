import type { BackendSpec, BackendState, HarnessState, ModelChoice, SessionMode } from "@aaroncx/protocol";
import { CLAUDE_HARNESS, defaultChildEnv, withNodeFolder } from "./claude.ts";
import { CLAUDE_LOCAL_HARNESS } from "./claude-local.ts";
import { CODEX_HARNESS } from "./codex/harness.ts";
import { OPENCODE_HARNESS } from "./opencode/harness.ts";

/** What does the work in a session: a vendor's own program, or monad's own loop (decision record 0016). */
export interface Harness {
  /** What a phone knows it by. It stays when the program gets another name. */
  id: string;
  name: string;
  /** MachineBackendSchema.readsUnasked: whether its model reads files in the session's folder without a question. */
  readsUnasked: boolean;
  /** MachineBackendSchema.seesPictures, where it is the same for all of its models. */
  seesPictures?: boolean;
}

type Env = Record<string, string | undefined>;

/** What starts a vendor's program. */
export interface CommandLine {
  argv: string[];
  /** For the front of its PATH (withNodeFolder). Only where a node runs it that was found behind a version manager's shim. */
  nodeFolder?: string;
}

/** How a vendor's program says that it decides by itself, and how it says that it does not. */
export interface VendorDecides {
  /** The mode, and the id of the session option that names the one that holds. */
  mode: string;
  option: string;
  /** The mode that it takes instead, with a word that it is done, for a model that has no such mode. */
  whenModelCannot: string;
  /** The mode in which it plans: what changes something is asked there, and a person approves the plan. */
  planMode: string;
  /** The choice in the approval of a plan that leads back to it. */
  planChoice: string;
  /** What stands in the message of its own in which it says that its judge is not there. */
  noJudgement: string;
}

/** A vendor's program that monad starts and speaks ACP with. */
export interface AcpHarness extends Harness {
  /** The one version that monad was checked against, and starts. */
  version: string;
  /** The variable with which somebody puts another program in its place, whose version nobody knows. */
  commandEnv?: string;
  /**
   * The command line of the program that is asked for the sign-in. Throws, and says how to set it up, where it is not installed, and where
   * `signal` ended what it had to ask for it.
   */
  command: (env: Env, signal?: AbortSignal) => CommandLine | Promise<CommandLine>;
  /**
   * The vendor's own mode under each of monad's. One that lets the vendor decide by itself may not be here. Absent where
   * monad sets none, because something else makes the vendor ask.
   */
  modes?: Record<SessionMode, string>;
  /** The one in which it decides by itself, in place of that of an interactive session (decision record 0018). Absent where it has none. */
  decides?: VendorDecides;
  /** The ids of the vendor's session options for the model and the effort, and of the one that is "on" for ULTRACODE. */
  options: Record<"model" | "effort", string> & { ultracode?: string };
  /**
   * The pool of its plan in ACP's `quota/status_update`. Only a vendor with one here is listened to, because its error does not always
   * say that the plan is used up, and monad keeps nothing of the update but that and until when (planPools). Claude Code's adapter sends
   * the same updates. Its error names the plan by itself, once for each limit (stillNamed), and whether monad may read how much is left
   * of that plan is not decided.
   */
  planPool?: string;
  /** The effort that gives the choice back to the vendor. Absent where it has none (AcpClientBackendOptions.effortOf). */
  ownEffort?: string;
  /**
   * Starts it to ask whether it is signed in. It may cost no model request and open no login, and what it learns of the
   * account stays in it. `env` is the program's, and `own` is monad's, which says where monad keeps things.
   */
  signInState: (start: { command: string[]; cwd: string; env: Env; own: Env; signal: AbortSignal }) => Promise<SignInState>;
}

/** What a program says of its sign-in: ACP's word for it, absent where it has none, and whether it is one with somebody else than its company. */
export interface SignInState {
  state?: string;
  elsewhere?: boolean;
}

/**
 * The harnesses of this monad, by the kind of their backend ids. A kind that is new in the protocol does not compile
 * without its row here and its case in createBackendFactory.
 */
export const HARNESSES = {
  "claude-acp": CLAUDE_HARNESS,
  "codex-acp": CODEX_HARNESS,
  "opencode-acp": OPENCODE_HARNESS,
  "claude-local": CLAUDE_LOCAL_HARNESS,
  // The policy answers for a read that is surely inside the folder (engine/policy.ts).
  native: { id: "monad", name: "monad", readsUnasked: true },
} satisfies Record<BackendSpec["kind"], Harness>;

/** How a harness stands now. */
export interface HarnessLook {
  state: BackendState;
  /** For a phone, where there is something to do or to know: at most two sentences of monad's own, no path, address or account. */
  hint?: string;
  /** For the person at this computer: why, with the paths and commands. No phone gets it. */
  detail?: string;
  version?: string;
  /**
   * Of one that is ready: whoever is signed in there talks to another company that has its models, or to a gateway. It decides what
   * the list says of who gets a message (`receiver`), and is in no answer itself.
   */
  elsewhere?: true;
}

/**
 * How Codex or opencode stands, which monad starts behind a gate of its own. `not_available` is for the person at the computer: monad
 * does not start it here, whatever they set up in monad. With a `hint` it is about this one computer, and without one nobody can
 * change it.
 */
export type GatedLook = Omit<HarnessLook, "state" | "elsewhere"> & {
  state: HarnessState;
  /** What a session can run on, when it is ready. */
  models?: ModelChoice[];
};

/** The real adapter took 0.5 to 1 s on a Mac mini, and it gives Claude Code 5 s to answer. */
const LOOK_LIMIT_MS = 30_000;

/** What a word of ACP's `auth/status` means here. ACP takes any that is not known for "unknown". */
function stateOf(word: string | undefined): BackendState {
  switch (word) {
    case "authenticated":
    case "not_required":
      return "ready";
    case "unauthenticated":
      return "not_signed_in";
    default:
      return "unknown";
  }
}

/**
 * Starts a vendor's program to see whether a session could run on it now. `cwd` is a folder of monad's own, since the
 * vendor would read the settings of a project. The program gets the environment that a session's gets, so that it finds
 * the same login. Never throws.
 */
export async function lookAtHarness(
  harness: AcpHarness,
  options: { cwd: string; signal: AbortSignal; env?: Env; limitMs?: number },
): Promise<HarnessLook> {
  const { cwd, signal, env = process.env, limitMs = LOOK_LIMIT_MS } = options;
  // Nobody knows the version of a program that someone put in its place.
  const version = harness.commandEnv && env[harness.commandEnv]?.trim() ? {} : { version: harness.version };
  const stop = AbortSignal.any([signal, AbortSignal.timeout(limitMs)]);
  let start: CommandLine;
  try {
    start = await harness.command(env, stop);
  } catch (error) {
    if (stop.aborted) {
      return { state: "unknown", ...version };
    }
    const hint = `${harness.name} is not set up for monad. On the computer run: monad harness`;
    return { state: "not_installed", hint, detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    const signIn = await harness.signInState({
      command: start.argv,
      cwd,
      env: withNodeFolder(defaultChildEnv({}, process.platform, env), start.nodeFolder),
      own: env,
      signal: stop,
    });
    const state = stateOf(signIn.state);
    return state === "not_signed_in"
      ? { state, hint: `${harness.name} is not signed in. On the computer run: monad harness`, ...version }
      : { state, ...version, ...(state === "ready" && signIn.elsewhere ? { elsewhere: true } : {}) };
  } catch {
    if (stop.aborted) {
      return { state: "unknown", ...version };
    }
    // What the program said is not here: it can name the account.
    return {
      state: "unreachable",
      hint: `${harness.name} does not start. On the computer run: monad harness`,
      detail: `${start.argv.join(" ")} did not start, or ended before it answered.`,
      ...version,
    };
  }
}
