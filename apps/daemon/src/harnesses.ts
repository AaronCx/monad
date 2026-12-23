import { type HarnessLook, HARNESSES } from "@aaroncx/backends";
import { addressMark, type NativeSetup, nativeSetup, type ProviderPlace, providerPlace } from "@aaroncx/backends/native";
import type { Receiver } from "@aaroncx/engine";
import { type HarnessEntry, type MachineBackend, type ModelProvider, NATIVE_PROVIDERS, parseBackendId } from "@aaroncx/protocol";

/**
 * The list of harnesses (decision record 0016): what a session can run on, how each stands and why. A phone gets it in
 * GET /app/v1/machine without the details, and `monad harness` in GET /v1/harness with them.
 */

/** The computer that this monadd runs on: its name for people, and the secret of its marks (addressMark). */
export interface Computer {
  machine: string;
  secret: string;
}

/**
 * Who gets a chat, as a phone reads it and a person agrees to it (decision record 0017). The company is named only where
 * requests go to its own address: a gateway can stand behind its name.
 */
function providerOf(place: ProviderPlace, { machine, secret }: Computer): ModelProvider {
  const { id, company, here, paid, keyed } = place;
  const who =
    company ??
    (id === "openai-compatible"
      ? `The model server that is set up in monad's settings on ${machine}`
      : NATIVE_PROVIDERS.some((known) => known === id)
        ? `The server that is set up on ${machine} under the name ${id}`
        : `The server ${id}, on ${here ? machine : "another computer"},`);
  const gets = `gets this whole chat${company !== undefined && id === "openrouter" ? " and passes it on to whoever runs the model" : ""}`;
  const price = paid
    ? `You pay by use${keyed ? `, with the API key on ${machine}` : ""}. The whole chat is sent again with every message, often several times for one.`
    : "No price is known for it.";
  const ask = `${who} ${gets}: your messages, the answers, and what the tools read and wrote, files included. ${price}`;
  return { id, name: company ?? id, here, paid, ask, mark: addressMark(place, secret) };
}

/**
 * Who gets a chat on this model of monad's own loop now, for the engine (SessionManagerOptions.receiverOf), in the words of
 * the list. Undefined for anything else, and where the settings give its provider no address. An id with an address of its
 * own is nobody's to choose (decision record 0011).
 */
export function receiverOf(backend: string, env: Record<string, string | undefined>, computer: Computer): Receiver | undefined {
  const spec = parseBackendId(backend);
  const place = spec?.kind === "native" && spec.baseURL === undefined ? providerPlace(spec.provider, env) : undefined;
  if (!place) {
    return undefined;
  }
  const { mark, ask } = providerOf(place, computer);
  return { mark, ask };
}

/**
 * The list, from what was seen. Claude is always first, and monad's own loop is in it without a model too. `seen` says
 * how a server on this computer stands.
 */
export function harnessList(
  claude: HarnessLook,
  native: NativeSetup,
  computer: Computer,
  seen: (server: ProviderPlace) => HarnessLook = () => ({ state: "unknown" }),
): HarnessEntry[] {
  const { id, name } = HARNESSES["claude-acp"];
  const loop: MachineBackend["harness"] = { ...HARNESSES.native };
  const places = new Map((native.providers ?? []).map((place) => [place.id, place]));
  const provider = (name: string) => {
    const place = places.get(name);
    return place && { provider: providerOf(place, computer) };
  };
  const list: HarnessEntry[] = [{ id: "claude-acp", name: "Claude", harness: { id, name }, ...claude }];
  for (const { id, model, holdsLittle } of native.models) {
    const place = places.get(providerName(id));
    const look = place?.here ? seen(place) : { state: "ready" as const };
    const models = [{ id: model, name: model, ...(holdsLittle ? { description: "Holds little text. Good for short tasks." } : {}) }];
    list.push({ id, name: model, harness: loop, ...provider(providerName(id)), models, ...look });
  }
  // No session can name the ids from here on, so a start on one is refused like one on a backend that does not exist.
  for (const { provider: name, wrong } of native.unready ?? []) {
    list.push({ id: `native:${name}`, name, harness: loop, state: "not_installed", ...provider(name), ...wrong });
  }
  if (native.wrong) {
    list.push({ id: "native", name: HARNESSES.native.name, harness: loop, state: "not_installed", ...native.wrong });
  }
  return list;
}

/**
 * What the list would have of these ids, where providers.json does not name their models: a session can run on one all the
 * same, as one that was started at the computer. No server is asked whether it is there. One that cannot run is left out.
 */
export function unlisted(ids: string[], env: Record<string, string | undefined>, computer: Computer): HarnessEntry[] {
  return harnessList({ state: "unknown" }, nativeSetup(env, ids), computer).filter(({ id }) => ids.includes(id));
}

/** The provider in the id of a model of monad's own loop. */
function providerName(id: string): string {
  const spec = parseBackendId(id);
  return spec?.kind === "native" ? spec.provider : "";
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
  /** The servers on this computer, by their address: two names can be one server. */
  private readonly servers = new Map<string, Kept>();

  constructor(private readonly options: HarnessesOptions) {
    this.claude = new Kept(() => options.lookAtClaude(this.stopping.signal));
  }

  /** The list as far as it is known now, in the words for this computer. */
  list(computer: Computer): HarnessEntry[] {
    const native = this.options.native();
    const seen = new Map([...this.serversOf(native)].map(([baseURL, kept]) => [baseURL, kept.now()]));
    return harnessList(this.claude.now(), native, computer, (server) => lookAt(server, seen));
  }

  /** The list after a new look at everything. */
  async look(computer: Computer): Promise<HarnessEntry[]> {
    const native = this.options.native();
    const looks = [...this.serversOf(native)].map(async ([baseURL, kept]) => [baseURL, await kept.fresh()] as const);
    const [claude, ...servers] = await Promise.all([this.claude.fresh(), ...looks]);
    const seen = new Map(servers);
    return harnessList(claude, native, computer, (server) => lookAt(server, seen));
  }

  /** monadd stops: the vendor's program that is being asked ends first. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.claude.idle();
  }

  /** What was seen of each server on this computer that has a model for a session. Any other is forgotten. */
  private serversOf({ models, providers = [] }: NativeSetup): Map<string, Kept> {
    const used = new Set(models.map(({ id }) => providerName(id)));
    const here = new Set(providers.flatMap(({ id, here, baseURL }) => (here && used.has(id) ? [baseURL] : [])));
    for (const baseURL of this.servers.keys()) {
      if (!here.has(baseURL)) {
        this.servers.delete(baseURL);
      }
    }
    for (const baseURL of here) {
      if (!this.servers.has(baseURL)) {
        this.servers.set(baseURL, new Kept(async () => ({ state: (await this.options.isListening(baseURL)) ? "ready" : "unreachable" })));
      }
    }
    return this.servers;
  }
}

/** How a server on this computer stands, with what to do about it under the name that it has in the settings. */
function lookAt({ id, baseURL, builtIn }: ProviderPlace, seen: Map<string, HarnessLook>): HarnessLook {
  const look = seen.get(baseURL) ?? { state: "unknown" };
  const [which, whose] = id === "openai-compatible" ? ["model server", ""] : [`server ${id}`, ` of ${id}`];
  const where = builtIn ? "where Ollama is unless providers.json has another address for it" : `the base URL${whose} in providers.json`;
  return look.state !== "unreachable"
    ? look
    : {
        state: "unreachable",
        hint: `The ${which} on the computer does not answer. Start it there.`,
        detail: `nothing listens at ${baseURL}, ${where}`,
      };
}
