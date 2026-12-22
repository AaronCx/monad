import { type HarnessLook, HARNESSES } from "@aaroncx/backends";
import type { NativeSetup } from "@aaroncx/backends/native";
import { type HarnessEntry, type MachineBackend, parseBackendId } from "@aaroncx/protocol";

/**
 * The list of harnesses (decision record 0016): what a session can run on, how each stands and why. A phone gets it in
 * GET /app/v1/machine without the details, and `monad harness` in GET /v1/harness with them.
 */

/** The list, from what was seen. Claude is always first, and monad's own loop is in it without a model too. */
export function harnessList(claude: HarnessLook, native: NativeSetup, server?: HarnessLook): HarnessEntry[] {
  const { id, name } = HARNESSES["claude-acp"];
  const loop: MachineBackend["harness"] = { ...HARNESSES.native };
  const first: HarnessEntry = { id: "claude-acp", name: "Claude", harness: { id, name }, ...claude };
  if (native.models.length === 0) {
    // No session can name this id, so a start on it is refused like one on a backend that does not exist.
    const nothing: HarnessEntry = { id: "native", name: HARNESSES.native.name, harness: loop, state: "not_installed" };
    const { problem } = native;
    return [
      first,
      problem === undefined
        ? { ...nothing, hint: "No model is set up for monad's own loop on this computer. Name one in providers.json." }
        : { ...nothing, hint: "monad cannot read its providers.json. On the computer run: monad harness", detail: problem },
    ];
  }
  return [
    first,
    ...native.models.map(({ id, model }): HarnessEntry => {
      const spec = parseBackendId(id);
      const look = server && spec?.kind === "native" && spec.provider === "openai-compatible" ? server : { state: "ready" as const };
      return { id, name: model, harness: loop, models: [{ id: model, name: model }], ...look };
    }),
  ];
}

/**
 * How long a look counts. What is wrong is often being put right while somebody waits for it. A program that gave no
 * clear answer can hang each time it is asked, and a session may be started with it all the same.
 */
const LOOK_COUNTS_MS = 5 * 60_000;
const WRONG_COUNTS_MS = 30_000;

/** What was last seen of a program or a server. */
class Kept {
  private seen: HarnessLook = { state: "unknown" };
  private until = 0;
  private looking: Promise<HarnessLook> | undefined;

  constructor(private readonly look: () => Promise<HarnessLook>) {}

  /** At once, and where that is old, a new look begins for whoever asks next. */
  now(): HarnessLook {
    if (Date.now() >= this.until) {
      void this.fresh();
    }
    return this.seen;
  }

  /** After a look that ends from now on; one that is under way is not begun twice. */
  fresh(): Promise<HarnessLook> {
    this.looking ??= this.look().then((seen) => {
      this.seen = seen;
      const wrong = seen.state !== "ready" && seen.state !== "unknown";
      this.until = Date.now() + (wrong ? WRONG_COUNTS_MS : LOOK_COUNTS_MS);
      this.looking = undefined;
      return seen;
    });
    return this.looking;
  }

  /** The end of a look that is under way. */
  async idle(): Promise<void> {
    await this.looking;
  }
}

export interface HarnessesOptions {
  /** Looks whether Claude Code could run a session now. Never throws, and ends its program when the signal aborts. */
  lookAtClaude: (signal: AbortSignal) => Promise<HarnessLook>;
  /** What providers.json sets up, read each time, so a change shows at once. */
  native: () => NativeSetup;
  isListening: (baseURL: string) => Promise<boolean>;
}

/** Keeps what was seen of each harness, so that no phone's request waits for a vendor's program or a server. */
export class Harnesses {
  private readonly stopping = new AbortController();
  private readonly claude: Kept;
  private server: { baseURL: string; kept: Kept } | undefined;

  constructor(private readonly options: HarnessesOptions) {
    this.claude = new Kept(() => options.lookAtClaude(this.stopping.signal));
  }

  /** The list as far as it is known now. */
  list(): HarnessEntry[] {
    const native = this.options.native();
    return harnessList(this.claude.now(), native, this.serverOf(native)?.now());
  }

  /** The list after a new look at everything. */
  async look(): Promise<HarnessEntry[]> {
    const native = this.options.native();
    const [claude, server] = await Promise.all([this.claude.fresh(), this.serverOf(native)?.fresh()]);
    return harnessList(claude, native, server);
  }

  /** monadd stops: the vendor's program that is being asked ends first. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.claude.idle();
  }

  private serverOf({ models, localServer: baseURL }: NativeSetup): Kept | undefined {
    if (baseURL === undefined || models.length === 0) {
      return undefined;
    }
    if (this.server?.baseURL !== baseURL) {
      const kept = new Kept(async () =>
        (await this.options.isListening(baseURL))
          ? { state: "ready" }
          : {
              state: "unreachable",
              hint: "The model server on the computer does not answer. Start it there.",
              detail: `nothing listens at ${baseURL}, the base URL in providers.json`,
            },
      );
      this.server = { baseURL, kept };
    }
    return this.server.kept;
  }
}
