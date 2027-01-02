import { claudeLocalUnavailable, CODEX_HINTS, CODEX_UNKNOWN, type GatedLook, type Harness, type HarnessLook, HARNESSES, OPENCODE_HINTS, OPENCODE_UNKNOWN } from "@aaroncx/backends";
import {
  addressMark,
  type Found,
  GET_A_MODEL,
  goesThroughProxy,
  isCloudName,
  LEAST_FOR_CLAUDE,
  nameOf,
  type NativeSetup,
  nativeSetup,
  OLDEST_OLLAMA,
  type ProviderPlace,
  providerPlace,
  SERVER_NAMES,
  type ServerKind,
  type ServerLook,
  type SizeForClaude,
  wholeName,
} from "@aaroncx/backends/native";
import { BackendSetupError, modesToStart, type Receiver } from "@aaroncx/engine";
import { type BackendReceiver, type HarnessEntry, type MachineBackend, type ModelProvider, NATIVE_PROVIDERS, parseBackendId } from "@aaroncx/protocol";
import { SharedReadings } from "./shared-readings.ts";

/**
 * The list of harnesses (decision record 0016): what a session can run on, how each stands and why. A phone gets it in
 * GET /app/v1/machine without the details, and `monad harness` in GET /v1/harness with them.
 */

/** Of a chat in Claude Code on a local model beside who gets it, since people know the program by its plan. */
const IN_CLAUDE_CODE = "Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used.";

/** The computer that this monadd runs on: its name for people, and the secret of its marks (addressMark). */
export interface Computer {
  machine: string;
  secret: string;
}

/**
 * Who gets a chat, as a phone reads it and a person agrees to it (decision record 0017). The company is named only where
 * requests go to its own address: a gateway can stand behind its name.
 */
function providerOf(place: ProviderPlace, { machine, secret }: Computer, inClaudeCode = false): ModelProvider {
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
  const ask = `${who} ${gets}: your messages, the answers, and what the tools read and wrote, files included. ${price}${inClaudeCode ? ` ${IN_CLAUDE_CODE}` : ""}`;
  return { id, name: company ?? id, here, paid, ask, mark: addressMark(place, secret) };
}

/**
 * Who gets a chat on this model of monad's own loop now, or in Claude Code on it, in the words of the list. Undefined for anything else,
 * and where the settings give its provider no address. An id with an address of its own is nobody's to choose (decision record 0011).
 */
export function providerNow(backend: string, env: Record<string, string | undefined>, computer: Computer): ModelProvider | undefined {
  const spec = parseBackendId(backend);
  const isLocal = spec?.kind === "claude-local";
  const place = isLocal || (spec?.kind === "native" && spec.baseURL === undefined) ? providerPlace(spec.provider, env) : undefined;
  return place && providerOf(place, computer, isLocal);
}

/** The same for the engine (SessionManagerOptions.receiverOf). */
export function receiverOf(backend: string, env: Record<string, string | undefined>, computer: Computer): Receiver | undefined {
  const provider = providerNow(backend, env, computer);
  return provider && { mark: provider.mark, ask: provider.ask };
}

/** The companies whose programs these are. Codex always talks to its own, and Claude Code where nothing leads it elsewhere. */
export const COMPANIES = { "claude-acp": "Anthropic", "codex-acp": "OpenAI" } as const;
/** What is said of Claude Code where something on this computer may have somebody else answer in Claude's place. */
export const MAY_GO_ELSEWHERE = `may talk to another address than ${COMPANIES["claude-acp"]}'s`;

const GETS = "gets this message and all that the session reads.";
const companyGets = (company: string): BackendReceiver => ({ name: company, ask: `${company} ${GETS}` });

/**
 * Who gets a message to a session with Claude Code. Not known before it said who is signed in there, nor of a program that
 * somebody put in its place, which has no version here: that one can talk to anybody. The company's name needs an answer of the last
 * look. That something may lead it elsewhere is said without one too (Harnesses.listed).
 */
function receiverOfClaude({ state, version, elsewhere }: HarnessLook, machine: string): BackendReceiver | undefined {
  if (version === undefined || (state !== "ready" && !(state === "unknown" && elsewhere))) {
    return undefined;
  }
  return elsewhere ? { ask: `Claude Code on ${machine} ${MAY_GO_ELSEWHERE}. Whoever answers there ${GETS}` } : companyGets(COMPANIES["claude-acp"]);
}

/**
 * Who gets a message to a model of a server that monad found on this computer by itself, once that has answered as what it is. Its
 * `provider` says more, and goes by the name that monad has for it. Who listens at an address of somebody's own choice monad does not know,
 * nor whether a vLLM passes on what it gets.
 */
function receiverOfFound({ builtIn, here }: ProviderPlace, look: ServerLook | undefined, machine: string): BackendReceiver | undefined {
  return builtIn && here && look && "models" in look && look.is !== "vllm" ? { ask: `${SERVER_NAMES[look.is]} on ${machine} ${GETS}` } : undefined;
}

/** An entry that a phone can get too. Its `detail` is for the computer alone. */
export type ListedHarness = MachineBackend & Pick<HarnessEntry, "detail">;

/**
 * The harnesses that monad starts behind a gate of its own, in the order of the list, with what is said of one that hangs and
 * before the first look.
 */
const GATED = {
  "codex-acp": { hangs: CODEX_HINTS.unreachable, unknown: CODEX_UNKNOWN },
  "opencode-acp": { hangs: OPENCODE_HINTS.unreachable, unknown: OPENCODE_UNKNOWN },
} as const;
export type GatedKind = keyof typeof GATED;
const GATED_KINDS = Object.keys(GATED) as GatedKind[];
const isGatedKind = (id: string): id is GatedKind => Object.hasOwn(GATED, id);

/**
 * The entry of such a one, in the states that a list has: one that monad does not start here is as good as not set up. With
 * opencode the chosen model decides who gets a message, and its description says it.
 */
function gatedEntry(kind: GatedKind, look: GatedLook): ListedHarness {
  const { id, name, readsUnasked, seesPictures }: Harness = HARNESSES[kind];
  const receiver = kind === "codex-acp" && look.state === "ready" ? companyGets(COMPANIES[kind]) : undefined;
  return { id: kind, name, harness: { id, name }, receiver, modes: modesToStart(kind), readsUnasked, seesPictures, ...look, state: look.state === "not_available" ? "not_installed" : look.state };
}

const gatedEntries = (looks: Partial<Record<GatedKind, GatedLook>>): ListedHarness[] =>
  GATED_KINDS.flatMap((kind) => {
    const look = looks[kind];
    return look === undefined ? [] : [gatedEntry(kind, look)];
  });

const LOCAL = "claude-local:";
/** The same model in monad's own loop. */
export const inOwnLoop = (backend: string): string => (backend.startsWith(LOCAL) ? `native:${backend.slice(LOCAL.length)}` : backend);

/** The entry of Claude Code on a local model, from that of the same model in monad's own loop (decision record 0025). */
function localEntry({ id, name, models, state, receiver, seesPictures }: ListedHarness, place: ProviderPlace, computer: Computer, version: string | undefined): ListedHarness {
  const own = HARNESSES["claude-local"];
  const backend = `${LOCAL}${id.slice("native:".length)}`;
  return {
    id: backend,
    name,
    harness: { id: own.id, name: own.name },
    receiver,
    provider: providerOf(place, computer, true),
    models: models?.map((model) => ({ id: model.id, name: model.name, description: "Runs in Claude Code, in the place of Claude.", efforts: [] })),
    modes: modesToStart(backend),
    readsUnasked: own.readsUnasked,
    seesPictures,
    state,
    ...(version === undefined ? {} : { version }),
  };
}

/**
 * The list, from what was seen. Claude is always first, Codex and opencode right after it where they are available (`gated`),
 * and monad's own loop is in it without a model too. Behind its models are those with which Claude Code can run. `seen` says how a
 * server on this computer stands.
 */
export function harnessList(
  claude: HarnessLook,
  native: NativeSetup,
  computer: Computer,
  seen: (server: ProviderPlace) => HarnessLook = () => ({ state: "unknown" }),
  gated: Partial<Record<GatedKind, GatedLook>> = {},
): ListedHarness[] {
  const { id, name, readsUnasked, seesPictures } = HARNESSES["claude-acp"];
  const loop: MachineBackend["harness"] = { id: HARNESSES.native.id, name: HARNESSES.native.name };
  const places = new Map((native.providers ?? []).map((place) => [place.id, place]));
  const provider = (name: string) => {
    const place = places.get(name);
    return place && { provider: providerOf(place, computer) };
  };
  const asked = new Map((native.servers ?? []).map(({ provider, look }) => [provider, look]));
  const { elsewhere: _elsewhere, ...look } = claude;
  const receiver = receiverOfClaude(claude, computer.machine);
  const first: ListedHarness = { id: "claude-acp", name: "Claude", harness: { id, name }, receiver, modes: modesToStart("claude-acp"), readsUnasked, seesPictures, ...look };
  const list: ListedHarness[] = [first, ...gatedEntries(gated)];
  const local: ListedHarness[] = [];
  const isLocalHere = claudeLocalUnavailable() === undefined && claude.state !== "not_installed";
  for (const { id, model, holdsLittle, onlyTalks, forClaude, seesPictures } of native.models) {
    const place = places.get(providerName(id));
    const look = !place
      ? { state: "ready" as const }
      : place.company === undefined && isCloudName(model)
        ? unfit(place, model, REASONS.elsewhere.one) // An Ollama passes it on, whether monad looks at it or not.
        : asked.has(place.id)
          ? standing(place, asked.get(place.id), model)
          : place.here
            ? seen(place)
            : { state: "ready" as const };
    const marks = [...(onlyTalks ? [ONLY_TALKS] : []), ...(holdsLittle ? ["Holds little text. Good for short tasks."] : [])];
    const name = nameOf(model); // The file can name a model by its path.
    const models = [{ id: model, name, ...(marks.length > 0 ? { description: marks.join(" ") } : {}) }];
    // The loop gives one that only talks no tools, so it reads and changes nothing.
    const holds = { modes: modesToStart(id, !onlyTalks), readsUnasked: HARNESSES.native.readsUnasked && !onlyTalks, seesPictures };
    const receiver = place && look.state === "ready" ? receiverOfFound(place, asked.get(place.id), computer.machine) : undefined;
    const entry: ListedHarness = { id, name, harness: loop, receiver, ...provider(providerName(id)), models, ...holds, ...look };
    list.push(entry);
    if (isLocalHere && place && forClaude && forClaude.size >= LEAST_FOR_CLAUDE) {
      local.push(localEntry(entry, place, computer, claude.version));
    }
  }
  list.push(...local);
  // No session can name the ids from here on, so a start on one is refused like one on a backend that does not exist.
  for (const { provider: name, wrong } of native.unready ?? []) {
    list.push({ id: `native:${name}`, name, harness: loop, state: "not_installed", ...provider(name), ...wrong });
  }
  for (const [id, look] of asked) {
    const place = places.get(id);
    const listed = native.models.filter((model) => providerName(model.id) === id).map(({ model }) => model);
    const isListed = listed.length > 0 || native.unready?.some((other) => other.provider === id);
    const wrong = place && (unsaid(place, look) ?? (isListed ? leftOut(place, look, listed) : withoutModel(place, look)));
    if (wrong) {
      list.push({ id: `native:${id}`, name: id, harness: loop, ...provider(id), ...wrong });
    }
  }
  if (native.wrong) {
    list.push({ id: "native", name: HARNESSES.native.name, harness: loop, state: "not_installed", ...native.wrong });
  }
  return list;
}

/** Of a model whose server says that it has no tools. */
const ONLY_TALKS = "Only talks. It cannot read files or run commands.";

/**
 * What the list would have of these ids, where providers.json does not name their models: a session can run on one all the
 * same, as one that was started at the computer. No server is asked whether it is there. One that cannot run is left out.
 */
export function unlisted(ids: string[], env: Record<string, string | undefined>, computer: Computer): ListedHarness[] {
  const list = harnessList({ state: "unknown" }, nativeSetup(env, ids.map(inOwnLoop)), computer);
  return ids.flatMap((id) => {
    const entry = list.find((each) => each.id === inOwnLoop(id));
    const place = id.startsWith(LOCAL) ? providerPlace(providerName(id), env) : undefined;
    return entry === undefined ? [] : place ? [localEntry(entry, place, computer, undefined)] : id === entry.id ? [entry] : [];
  });
}

/** The provider in the id of a model of monad's own loop, or of Claude Code on one. */
function providerName(id: string): string {
  const spec = parseBackendId(id);
  return spec && "provider" in spec ? spec.provider : "";
}

/**
 * How long a look at a vendor's program counts. What is wrong is often being put right while somebody waits for it. One that
 * gave no clear answer can hang each time it is asked, and a session may be started with it all the same.
 */
const LOOK_COUNTS_MS = 5 * 60_000;
const WRONG_COUNTS_MS = 30_000;
const lookCounts = ({ state }: GatedLook) => (state !== "ready" && state !== "unknown" ? WRONG_COUNTS_MS : LOOK_COUNTS_MS);
/**
 * A server and its models come and go while somebody is at it. Where a look ended before it had them all, the next one is due,
 * and so it is where nobody was found on this computer: who reads "Start it there" does that, and asks for the list again.
 * Elsewhere, and where somebody takes the connection and says nothing, a look takes time, and not each list shall wait for it.
 */
const SERVER_COUNTS_MS = 15_000;
const NOBODY_COUNTS_MS = 3000;
/** On a port where monad looks by itself another program is a stranger, who shall not hear from monad all the time. */
const STRANGER_COUNTS_MS = 60_000;
function modelsCount(look: ServerLook, { here, kind }: ProviderPlace): number {
  if ("models" in look) {
    return look.loading || look.models.some(({ fits }) => fits === undefined) ? 0 : SERVER_COUNTS_MS;
  }
  switch (look.is) {
    case "off":
      return here ? 0 : NOBODY_COUNTS_MS;
    case "silent":
      return kind ? SERVER_COUNTS_MS : NOBODY_COUNTS_MS;
    case "other":
      return kind ? STRANGER_COUNTS_MS : SERVER_COUNTS_MS;
    default:
      return SERVER_COUNTS_MS;
  }
}
/** Whether the last look found no model server on such a port. Whoever is there then keeps nobody waiting. */
const isStranger = ({ kind }: ProviderPlace, seen: ServerLook | undefined) =>
  kind !== undefined && (seen === undefined || seen.is === "other" || seen.is === "silent" || seen.is === "off");

/** What was last seen of a program or a server. */
class Kept<T> {
  seen: T | undefined;
  private until = 0;
  private readonly looks = new SharedReadings<{ seen: T; isNew: boolean }>();

  constructor(
    private readonly look: () => Promise<T>,
    private readonly counts: (seen: T) => number,
  ) {}

  get isDue(): boolean {
    return Date.now() >= this.until;
  }

  /** At once, and where that is old, a new look begins for whoever asks next. Undefined before the first has ended. */
  now(): T | undefined {
    if (this.isDue) {
      void this.fresh();
    }
    return this.seen;
  }

  /** After a look that ends from now on; one that is under way is not begun twice. */
  async fresh(): Promise<T> {
    return (await this.nextLook()).seen;
  }

  private nextLook(): Promise<{ seen: T; isNew: boolean }> {
    return this.looks.get("", async () => {
      const before = this.seen;
      const seen = await this.look();
      this.seen = seen;
      this.until = Date.now() + this.counts(seen);
      return { seen, isNew: seen !== before };
    });
  }

  /** After a look that begins from now on: one that is under way may have asked too early. */
  anew(): Promise<T> {
    this.looks.outdate();
    return this.fresh();
  }

  /** Whether such a look heard anything. One at a server gives the very answer of the look before, once, where it did not (lookAtServer). */
  async hears(): Promise<boolean> {
    this.looks.outdate();
    return (await this.nextLook()).isNew;
  }

  /** The end of a look that is under way. */
  idle(): Promise<void> {
    return this.looks.idle();
  }
}

const UNKNOWN: HarnessLook = { state: "unknown" };

export interface GatedOptions {
  /** The same as `lookAtClaude` for this one (codexLooks, opencodeLooks). With `again` it goes by nothing that a look saw before. */
  look: (signal: AbortSignal, again: boolean) => Promise<GatedLook>;
  /** Whether it is available on this kind of computer. Where it is not, no phone hears of it: nobody can change that. */
  isHere: boolean;
}

export interface HarnessesOptions {
  /** Looks whether Claude Code could run a session now. Never throws, and ends its program when the signal aborts. */
  lookAtClaude: (signal: AbortSignal) => Promise<HarnessLook>;
  /** What may have Claude Code talk to another address than its company's own (otherAddress of the backends), read each time. No phone gets it. */
  otherAddress: () => string | undefined;
  /** Codex and opencode. */
  gated: Record<GatedKind, GatedOptions>;
  /** What providers.json sets up, and with `found` what servers have, read each time, so a change shows at once. */
  native: (found: Found) => NativeSetup;
  isListening: (baseURL: string) => Promise<boolean>;
  /**
   * Makes the look at a server that monad may ask for its models (lookAtServer), or at `only` one kind. It never throws. Where it hears
   * nothing in time it can give what it gave before, once: the very same object.
   */
  lookAtServer: (baseURL: string, only?: ServerKind) => (stop: AbortSignal) => Promise<ServerLook>;
  /** What the sessions that are not closed run on and agreed to (SessionStore.providersInUse). */
  used: Found["used"];
}

/** Keeps what was seen of each harness, so that no phone's request waits for a vendor's program or a server. */
export class Harnesses {
  private readonly stopping = new AbortController();
  private readonly claude: Kept<HarnessLook>;
  private claudeSaid: HarnessLook | undefined;
  private readonly gated: Record<GatedKind, Kept<GatedLook>>;
  /** The next look at these starts them. */
  private readonly again = new Set<GatedKind>();
  /** The servers on this computer that are only knocked at, by their address: two names can be one server. */
  private readonly servers = new Map<string, Kept<HarnessLook>>();
  /** Those that are asked for their models, by what has to be there and the address. */
  private readonly asked = new Map<string, Kept<ServerLook>>();

  constructor(private readonly options: HarnessesOptions) {
    this.claude = new Kept(async () => {
      const look = await options.lookAtClaude(this.stopping.signal);
      if (look.state === "ready" || look.state === "not_signed_in") {
        this.claudeSaid = look;
      }
      return look;
    }, lookCounts);
    const kept = (kind: GatedKind) => new Kept(() => options.gated[kind].look(this.stopping.signal, this.again.delete(kind)), lookCounts);
    this.gated = { "codex-acp": kept("codex-acp"), "opencode-acp": kept("opencode-acp") };
  }

  /** After a look that begins from now on and starts this one, whatever another look saw before. */
  private tryIt(kind: GatedKind): Promise<GatedLook> {
    this.again.add(kind);
    return this.gated[kind].anew();
  }

  /**
   * The last look at Claude Code that had an answer to who is signed in there, however old it is: one that had none, as on a busy computer,
   * takes nothing back of what was said before. Undefined where none ever had one.
   */
  whatClaudeSaid(): HarnessLook | undefined {
    return this.claudeSaid;
  }

  /** A session with this one did not start. Where the next one would not either, the list says so in a moment. */
  sessionFailed(kind: GatedKind): void {
    if (!this.stopping.signal.aborted) {
      void this.tryIt(kind);
    }
  }

  /** A session of this one learned that what it offers is not what its last look saw. */
  offersOther(kind: GatedKind): void {
    if (!this.stopping.signal.aborted) {
      void this.gated[kind].anew();
    }
  }

  /** The list as far as it is known now, in the words for this computer. */
  list(computer: Computer): ListedHarness[] {
    return this.listed(this.native((server) => server.now()), computer);
  }

  /** The same, and no look begins for whoever asks next: for somebody who has just looked. */
  seen(computer: Computer): ListedHarness[] {
    return this.listed(this.native((server) => server.seen), computer, (kept) => kept.seen);
  }

  /**
   * The list for the computer's own person, after a new look at everything: Codex and opencode are always in it, with the reason, and
   * without their models and what a list of them says. `isPatient` waits for a port where nobody was the last time as for any other server.
   */
  async look(computer: Computer, { isPatient = false }: { isPatient?: boolean } = {}): Promise<HarnessEntry[]> {
    // Somebody can have signed in just now, or wants to know why no session starts.
    const gated = GATED_KINDS.map(async (kind): Promise<HarnessEntry> => {
      const { models: _models, hint, ...seen } = await this.tryIt(kind);
      return { ...gatedEntry(kind, seen), ...(hint === undefined || seen.state === "ready" ? {} : { hint }), state: seen.state };
    });
    const asked: Promise<unknown>[] = [this.claude.fresh(), ...gated];
    const strangers: Promise<unknown>[] = [];
    const native = this.native((server, place) => {
      (isStranger(place, server.seen) ? strangers : asked).push(server.fresh());
      return server.seen;
    });
    await Promise.all([...asked, ...[...this.serversOf(native).values()].map((kept) => kept.fresh()), atMost(isPatient ? SERVER_LOOK_BEFORE_MS : CATCH_UP_MS, Promise.all(strangers))]);
    const [claude, ...rest] = this.listed(this.native((server) => server.seen), computer).filter(({ id }) => !isGatedKind(id)) as [ListedHarness, ...ListedHarness[]];
    return [claude, ...(await Promise.all(gated)), ...rest];
  }

  /**
   * Waits for a look at each server where one is due. A model that was fetched a minute ago is then in the list that a phone
   * asks for now, and so is a server that was started a moment ago. One that is asleep keeps nobody longer than any other.
   */
  async catchUp(): Promise<void> {
    const looks: Promise<unknown>[] = [];
    const strangers: Promise<unknown>[] = [];
    const lookWhereDue = (server: Kept<ServerLook> | Kept<HarnessLook>, among: Promise<unknown>[]) => {
      if (server.isDue) {
        among.push(server.fresh());
      }
    };
    const native = this.native((server, place) => {
      lookWhereDue(server, isStranger(place, server.seen) ? strangers : looks);
      return server.seen;
    });
    this.serversOf(native).forEach((server) => lookWhereDue(server, looks));
    await Promise.all([atMost(CATCH_UP_MS, Promise.all(looks)), atMost(STRANGER_MS, Promise.all(strangers))]);
  }

  /**
   * Waits for a look at the server of a model that somebody names and that the list does not have: it can be there since a
   * moment ago, or monadd has just started. The same for Codex and opencode, which start only where they are ready: somebody can
   * have signed in, or out, since the last look. Whoever calls judges everything after that.
   */
  async lookFor(backend: string): Promise<void> {
    if (isGatedKind(backend)) {
      if (this.options.gated[backend].isHere) {
        await this.standsNow(backend);
      }
      return;
    }
    let looking: Promise<unknown> = Promise.resolve();
    this.native((server, { id }) => {
      if (id === providerName(backend)) {
        looking = server.anew();
      }
      return server.seen;
    });
    await atMost(LOOK_FOR_MS, looking);
  }

  /**
   * Waits for a look that begins now at what a session on this backend needs, whatever that is, and says whether it heard anything in
   * time. It is for one that is to go on with a chat: whoever is not there shall not be tried, and no phone's list waits for this, so a server
   * may take longer. What a list keeps of a server that is slow this one time is no answer here. A company is not asked, since only a
   * request with a key could do that. Any other server that wants a key, or whose models are those of the file, is knocked at, which sends nothing:
   * it can be a computer that sleeps. Where a proxy is between, only a request could tell.
   */
  async lookBefore(backend: string): Promise<boolean> {
    if (backend === "claude-acp") {
      return await atMost(GATED_LOOK_FOR_MS, this.claude.anew());
    }
    if (isGatedKind(backend)) {
      await this.lookFor(backend); // What it says of one that hangs is in the list then.
      return true;
    }
    const name = providerName(backend);
    const looks: Promise<boolean>[] = [];
    const native = this.native((server, { id }) => {
      if (id === name) {
        looks.push(server.hears());
      }
      return server.seen;
    });
    const place = native.providers?.find(({ id }) => id === name);
    const knockedAt = this.serversOf(native).get(place?.baseURL ?? "");
    if (knockedAt) {
      looks.push(knockedAt.hears());
    } else if (looks.length === 0 && place && place.company === undefined && !goesThroughProxy(place.baseURL)) {
      looks.push(this.options.isListening(place.baseURL));
    }
    const heard = Promise.all(looks);
    return (await atMost(SERVER_LOOK_BEFORE_MS, heard)) && !(await heard).includes(false);
  }

  /**
   * Whether the server of this model of monad's own loop, or of Claude Code on one, has it, by what it said last. The list does not say it
   * of a model that it has not. Undefined where the server did not: it gave no list, or one that was cut.
   */
  hasModel(backend: string): boolean | undefined {
    const spec = parseBackendId(inOwnLoop(backend));
    const look = this.native((server) => server.seen).servers?.find(({ provider }) => provider === providerName(backend))?.look;
    if (spec?.kind !== "native" || !look || !("models" in look) || look.loading) {
      return undefined;
    }
    const isThere = look.models.some(({ name }) => wholeName(name) === wholeName(spec.model));
    return isThere || (look.more ? undefined : false);
  }

  /**
   * What Claude Code is told of this local model, after a look at its server that begins now. Throws where it cannot run on it, with why:
   * between the list and a start, or between two messages, a server can be off or have loaded its model with less.
   */
  async forClaude(backend: string, computer: Computer): Promise<SizeForClaude> {
    await this.lookFor(backend);
    const native = this.native((server) => server.seen);
    const id = inOwnLoop(backend);
    const { forClaude: found } = native.models.find((model) => model.id === id) ?? {};
    const list = this.listed(native, computer);
    const { state, hint, detail } = list.find((entry) => entry.id === id) ?? list.find((entry) => entry.id === `native:${providerName(backend)}`) ?? {};
    if (state !== "ready" && hint !== undefined) {
      throw new BackendSetupError(detail ?? hint, hint);
    }
    if (found && found.size >= LEAST_FOR_CLAUDE) {
      return found;
    }
    const least = LEAST_FOR_CLAUDE.toLocaleString("en-US");
    const why = found
      ? `This model holds ${found.size.toLocaleString("en-US")} tokens as it runs now, and Claude Code needs at least ${least}. Give it more on its server, or start a new chat with another model.`
      : `Claude Code cannot run on this model. It takes one with tools that holds at least ${least} tokens, on an Ollama, LM Studio, llama.cpp or vLLM that wants no key.`;
    throw new BackendSetupError(why, why);
  }

  /** How one of the gated stands after a look that begins now. */
  private async standsNow(kind: GatedKind): Promise<GatedLook> {
    const kept = this.gated[kind];
    if (!(await atMost(GATED_LOOK_FOR_MS, kept.anew()))) {
      kept.seen = { state: "unreachable", hint: GATED[kind].hangs }; // Until the look ends. What was seen before is no answer.
    }
    return kept.seen ?? GATED[kind].unknown;
  }

  /**
   * Why no session begins at the computer with this backend now, for its own person; undefined where one can. Only Codex and opencode
   * are looked at, by the rule of a phone's start: anything else says it as it starts, in the session's log.
   */
  async whyNotReady(backend: string): Promise<string | undefined> {
    if (!isGatedKind(backend)) {
      return undefined;
    }
    const { state, detail, hint } = await this.standsNow(backend);
    if (state === "ready") {
      return undefined;
    }
    // Of one that is not available the reason is a whole sentence, which names it.
    return state === "not_available" || detail === undefined ? (detail ?? hint) : `${HARNESSES[backend].name}: ${detail}`;
  }

  /** monadd stops: a vendor's program that is being asked ends first. A question to a server is let go. */
  async close(): Promise<void> {
    this.stopping.abort();
    await Promise.all([this.claude.idle(), ...GATED_KINDS.map((kind) => this.gated[kind].idle())]);
  }

  /** `of` gives what is known of one, and can begin a look for whoever asks next. */
  private listed(native: NativeSetup, computer: Computer, of: <T>(kept: Kept<T>) => T | undefined = (kept) => kept.now()): ListedHarness[] {
    const seen = new Map([...this.serversOf(native)].map(([baseURL, kept]) => [baseURL, of(kept) ?? UNKNOWN]));
    const here = GATED_KINDS.filter((kind) => this.options.gated[kind].isHere);
    const gated = Object.fromEntries(here.map((kind) => [kind, of(this.gated[kind]) ?? GATED[kind].unknown]));
    const claude = of(this.claude) ?? UNKNOWN;
    // A look without an answer does not turn "may talk to another address" into nothing either, which would read as if that were over.
    const isLedElsewhere = this.options.otherAddress() !== undefined || (claude.state === "unknown" && this.claudeSaid?.elsewhere === true);
    const list = harnessList(isLedElsewhere ? { ...claude, elsewhere: true } : claude, native, computer, (server) => lookAt(server, seen), gated);
    // How it stands is advice and can be old. That its company gets a message is none: somebody can have signed in elsewhere since.
    return list.map((entry) => (entry.id === "claude-acp" && entry.receiver?.name !== undefined && this.claude.isDue ? { ...entry, receiver: undefined } : entry));
  }

  /** What there is for monad's own loop, with what `seen` gives of each server that is asked. Any other is forgotten. */
  private native(seen: (server: Kept<ServerLook>, place: ProviderPlace) => ServerLook | undefined): NativeSetup {
    const { used, lookAtServer } = this.options;
    const now = new Set<string>();
    const native = this.options.native({
      used,
      look: (place) => {
        const { baseURL, kind } = place;
        const key = `${kind ?? ""} ${baseURL}`;
        now.add(key);
        let server = this.asked.get(key);
        if (!server) {
          const look = lookAtServer(baseURL, kind);
          server = new Kept(() => look(this.stopping.signal), (seen) => modelsCount(seen, place));
          this.asked.set(key, server);
        }
        return seen(server, place);
      },
    });
    for (const key of this.asked.keys()) {
      if (!now.has(key)) {
        this.asked.delete(key);
      }
    }
    return native;
  }

  /** What was seen of each server on this computer that has a model for a session, and is not asked for its models. Any other is forgotten. */
  private serversOf({ models, servers = [], providers = [] }: NativeSetup): Map<string, Kept<HarnessLook>> {
    const used = new Set(models.map(({ id }) => providerName(id)));
    const asked = new Set(servers.map(({ provider }) => provider));
    const here = new Set(providers.flatMap(({ id, here, baseURL }) => (here && used.has(id) && !asked.has(id) ? [baseURL] : [])));
    for (const baseURL of this.servers.keys()) {
      if (!here.has(baseURL)) {
        this.servers.delete(baseURL);
      }
    }
    for (const baseURL of here) {
      if (!this.servers.has(baseURL)) {
        const look = async (): Promise<HarnessLook> => ({ state: (await this.options.isListening(baseURL)) ? "ready" : "unreachable" });
        this.servers.set(baseURL, new Kept(look, ({ state }) => (state === "ready" ? SERVER_COUNTS_MS : 0)));
      }
    }
    return this.servers;
  }
}

/** How long the list may keep a phone waiting, and a request that names a model. */
const CATCH_UP_MS = 500;
/** For a port where nobody was the last time. A server that was started there a moment ago answers in less. */
const STRANGER_MS = 100;
const LOOK_FOR_MS = 2000;
/** More than a look at a server takes until it gives up (lookAtServer), and than a knock at a computer that sleeps. */
const SERVER_LOOK_BEFORE_MS = 6000;
/** A start of a session takes some seconds too, and a look at Codex or opencode three at most, but where it hangs. */
const GATED_LOOK_FOR_MS = 20_000;
/** Whether it was done by then. */
async function atMost(ms: number, done: Promise<unknown>): Promise<boolean> {
  const { promise: late, resolve } = Promise.withResolvers<false>();
  const timer = setTimeout(() => resolve(false), ms);
  const isDone = await Promise.race([done.then(() => true), late]);
  clearTimeout(timer);
  return isDone;
}

/** Where the address of a server is written, for the person at the computer. */
const whereIs = ({ id, builtIn, kind }: ProviderPlace) =>
  builtIn
    ? `where ${SERVER_NAMES[kind ?? "ollama"]} is unless providers.json has another address for it`
    : `the base URL${id === "openai-compatible" ? "" : ` of ${id}`} in providers.json`;

/** How a server on this computer stands, with what to do about it under the name that it has in the settings. */
function lookAt(place: ProviderPlace, seen: Map<string, HarnessLook>): HarnessLook {
  const { id, baseURL } = place;
  const look = seen.get(baseURL) ?? { state: "unknown" };
  return look.state !== "unreachable"
    ? look
    : {
        state: "unreachable",
        hint: `The ${id === "openai-compatible" ? "model server" : `server ${id}`} on the computer does not answer. Start it there.`,
        detail: `nothing listens at ${baseURL}, ${whereIs(place)}`,
      };
}

const NEEDS = { state: "not_installed" as const };

/**
 * How a server stands that monad asks for its models (decision record 0017, "Servers that are found"), and with `model` how
 * that one does. A program under any other name than Ollama's is as good as any: then the file says what it has.
 */
function standing(place: ProviderPlace, look: ServerLook | undefined, model?: string): HarnessLook {
  const { id, baseURL, here, kind } = place;
  if (look && "models" in look) {
    return served(place, look, model);
  }
  switch (look?.is) {
    case undefined:
      return { state: "unknown" };
    case "off":
      return {
        state: "unreachable",
        hint: here ? `The server ${id} on the computer does not answer. Start it there.` : `${id} does not answer. It may be off or asleep.`,
        detail: `nothing listens at ${baseURL}, ${whereIs(place)}`,
      };
    case "silent":
      return {
        state: "unreachable",
        hint: `${id} takes the connection but does not answer. It may be busy with another chat.`,
        detail: `there is no answer in time at ${baseURL}, ${whereIs(place)}`,
      };
    case "old":
      return {
        ...NEEDS,
        hint: `${id} is too old for monad. Update ${look.kind ? `${SERVER_NAMES[look.kind]} there` : `Ollama there to ${OLDEST_OLLAMA} or later`}.`,
        detail: {
          ollama: `the Ollama at ${baseURL} is version ${look.version}, and monad needs ${OLDEST_OLLAMA} or later`,
          "lm-studio": `the LM Studio at ${baseURL} gives no list of its models, as it does since version 0.4.0`,
          "llama-cpp": `the llama.cpp at ${baseURL}${look.version === "" ? "" : ` is ${look.version}, which`} does not say what its model can do`,
          vllm: undefined,
        }[look.kind ?? "ollama"],
      };
    case "locked":
      return {
        ...NEEDS,
        hint: `${id} wants a key. On the computer run: monad harness`,
        detail: `the ${SERVER_NAMES[look.kind]} at ${baseURL} wants a key, and monad sends none to a place that nobody named. Give it a name of its own: monad model add <name> --url ${baseURL}`,
      };
    case "barred":
      return { ...NEEDS, hint: `monad cannot ask ${id} for its models. On the computer run: monad harness`, detail: look.why };
    case "other":
      return id !== "ollama" && !kind
        ? { state: "ready" }
        : {
            state: "unreachable",
            hint: `Another program answers in the place of ${id}. Check it on the computer.`,
            detail: `what answers at ${baseURL} is no ${SERVER_NAMES[kind ?? "ollama"]}; that is ${whereIs(place)}`,
          };
  }
}

/** The same of one that gave its models. */
function served(place: ProviderPlace, look: Extract<ServerLook, { models: unknown }>, model?: string): HarnessLook {
  const { id, baseURL } = place;
  if (look.loading) {
    return {
      state: "unknown",
      hint: `${id} still loads its model. Open the list again in a moment.`,
      detail: `the ${SERVER_NAMES[look.is]} at ${baseURL} still loads its model`,
    };
  }
  if (model === undefined) {
    return { state: "ready" };
  }
  const named = wholeName(model);
  // A llama.cpp with one model answers with that one, whatever name the file has for it. A router does not.
  const isAlone = look.is === "llama-cpp" && !look.router && look.models.length === 1;
  const found = look.models.find(({ name }) => isAlone || wholeName(name) === named);
  if (!found && !look.more) {
    return {
      ...NEEDS,
      hint: `${id} does not have this model. On the computer run: monad harness`,
      detail: `the ${SERVER_NAMES[look.is]} at ${baseURL} has no ${model}${look.is === "ollama" ? `; get it there with: ollama pull ${model}` : ""}`,
    };
  }
  const { fits = "yes" } = found ?? {};
  return fits === "yes" || fits === "no-tools" ? { state: "ready" } : unfit(place, model, REASONS[fits].one);
}

const unfit = ({ id, baseURL }: ProviderPlace, model: string, why: string): HarnessLook => ({
  ...NEEDS,
  hint: `This model of ${id} ${why}, so monad cannot work with it.`,
  detail: `${model} at ${baseURL} ${why}`,
});

/** Why a model of a server is not offered, of one and of more. */
const REASONS = {
  "no-chat": { one: "is not for a chat", more: "are not for a chat" },
  elsewhere: { one: "runs at another company", more: "run at another company" },
  unshown: { one: "is broken there", more: "are broken there" },
} as const;

/** A server that has not said yet what all of its models can do. The next list knows more, so nothing is said of the others. */
function unsaid({ id, baseURL }: ProviderPlace, look: ServerLook | undefined): HarnessLook | undefined {
  const names = look && "models" in look ? look.models.filter(({ fits }) => fits === undefined).map(({ name }) => name) : [];
  return names.length === 0
    ? undefined
    : {
        state: "unknown",
        hint: `${id} has not said yet what ${names.length} of its models can do. Open the list again in a moment.`,
        detail: `the Ollama at ${baseURL} has not said yet what these models can do: ${names.join(", ")}. Run this again in a moment`,
      };
}

/** The entry of a server that has no model in the list: why that is so, and what helps. */
function withoutModel(place: ProviderPlace, look: ServerLook | undefined): HarnessLook | undefined {
  const { id, baseURL, here } = place;
  if (look === undefined) {
    return undefined; // The first look says it in a moment.
  }
  if (look.is === "other" && id !== "ollama" && !place.kind) {
    return { ...NEEDS, hint: `monad finds no models of ${id} by itself. On the computer run: monad model add ${id}`, detail: `what answers at ${baseURL} is no server that monad knows; choose its models with: monad model add ${id}` };
  }
  if (!("models" in look) || look.loading) {
    return standing(place, look);
  }
  const { detail = `the ${SERVER_NAMES[look.is]} at ${baseURL} has no model ${look.models.length === 0 ? "yet" : "for a chat"}` } = leftOut(place, look, []) ?? {};
  if (look.is !== "ollama") {
    const get = look.is === "lm-studio" ? "Get one for a chat there in LM Studio" : "Start it there with one for a chat";
    return { ...NEEDS, hint: `${id} has no model that monad can work with. ${get}.`, detail };
  }
  return {
    ...NEEDS,
    hint: `${id} has no model that monad can work with. On ${here ? "the" : "that"} computer ${GET_A_MODEL}`,
    detail: `${detail}. Get one there that monad can work with: ollama pull qwen3:8b`,
  };
}

/** What a server has beside the models in the list, counted: nobody can choose these, and nobody shall look for them. */
function leftOut(place: ProviderPlace, look: ServerLook | undefined, listed: string[]): HarnessLook | undefined {
  if (!look || !("models" in look)) {
    return undefined;
  }
  const { id, baseURL } = place;
  const inList = new Set(listed.map(wholeName));
  const others = look.models.filter(({ name }) => !inList.has(wholeName(name)));
  const groups = [
    ...(["elsewhere", "unshown"] as const).map((why) => ({
      ...REASONS[why],
      names: others.filter(({ fits }) => fits === why).map(({ name }) => name),
    })),
  ].map(({ names, ...reason }) => ({ ...reason, names, count: names.length }));
  const all = [
    ...groups,
    { one: "is beyond the first 200", more: "are beyond the first 200", names: [], count: look.more ?? 0 },
    { one: "has a name that monad does not repeat", more: "have names that monad does not repeat", names: [], count: look.odd ?? 0 },
  ].filter(({ count }) => count > 0);
  if (all.length === 0) {
    return undefined;
  }
  const total = all.reduce((sum, { count }) => sum + count, 0);
  const said = all.map(({ count, one, more }) => `${count} ${count === 1 ? one : more}`);
  const names = all.map(({ count, one, more, names }) => `${names.length > 0 ? names.join(", ") : count} ${count === 1 ? one : more}`);
  return {
    ...NEEDS,
    hint: `monad leaves out ${total} ${total === 1 ? "model" : "models"} of ${id}: ${said.join(", ")}.`,
    detail: `at ${baseURL}: ${names.join("; ")}`,
  };
}
