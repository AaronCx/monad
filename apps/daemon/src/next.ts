import { resolve } from "node:path";
import { BACKEND_CMD_ENV, type HarnessLook, type OpencodeReceiver, opencodeProviderName } from "@aaroncx/backends";
import { aiOf, COMPANY_MARK, isPicked, modelProvider, type NextAi, type NextAis, type Projects, type Receiver, type RunOptions, type SessionStore } from "@aaroncx/engine";
import { type BackendState, type ModelProvider, type NextControlResponse, type NextEntry, type NextOffer, parseBackendId, type SessionRecord } from "@aaroncx/protocol";
import { COMPANIES, type Computer, type Harnesses, inOwnLoop, type ListedHarness, MAY_GO_ELSEWHERE } from "./harnesses.ts";

/**
 * What stands behind the list of the AIs that go on where another one reached its limit (SessionStore.next): which chats it is for, who
 * gets a chat on each of them as the computer is set up now, and whether one could go on with it at this moment. And the list as the
 * computer and a phone read it.
 */

export interface NextListOptions {
  store: SessionStore;
  projects: Pick<Projects, "writable">;
  /** Asked each time: monadd has its harnesses only after the manager, which needs this. */
  harnesses: () => Pick<Harnesses, "list" | "look" | "lookBefore" | "seen" | "hasModel" | "whatClaudeSaid">;
  /** Who gets a chat on a model of monad's own loop, or in Claude Code on one (providerNow in harnesses.ts). */
  provider: (backend: string) => ModelProvider | undefined;
  /** The same for the models of opencode (OpencodeLooks.receivers). */
  opencode: () => OpencodeReceiver[] | undefined;
  /** What may have Claude Code talk to another address than Anthropic's own (otherAddress of the backends). For this computer alone. */
  otherAddress: () => string | undefined;
  /** keysOut of the backends. */
  clean: (text: string) => string;
  computer: () => Computer;
  /** The file with the list, for the command line of this computer. */
  dbPath: string;
}

/**
 * At the end of the mark of one that is paid by use. Whoever agreed to a plan, or to "No price is known for it", did not agree to pay, and
 * the same server at the same address can get a key later. It is put there for the list alone: the engine holds the other marks of monad's own
 * models against what each chat agreed to, and that is about who gets it.
 */
const PAID = ", paid by use";
const receiving = ({ mark, ask, paid }: Receiver & { paid: boolean }): Receiver => ({ mark: paid ? `${mark}${PAID}` : mark, ask });

/** Who gets a chat with a program of a company's own. Nobody can see from outside whether an account there has a plan or a key. */
const onPlan = (company: string, plan: string): Receiver => ({
  mark: COMPANY_MARK,
  ask: `${company} gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. It counts toward your ${plan} plan. With an API key, or with paid extra usage, you pay by use.`,
});
const ON_PLAN = new Map([
  ["claude-acp", onPlan(COMPANIES["claude-acp"], "Claude")],
  ["codex-acp", onPlan(COMPANIES["codex-acp"], "ChatGPT")],
]);
const CLAUDE = "claude-acp";
const OPENCODE = "opencode-acp";
/** Whether it is a program of a vendor's, and no model of monad's own. */
const isVendor = (backend: string) => backend === OPENCODE || ON_PLAN.has(backend);

/** How a vendor's program stands, in a few words. */
const VENDOR_WORDS: Record<BackendState, string | undefined> = {
  ready: undefined,
  not_signed_in: "is not signed in",
  not_installed: "is not set up here",
  unreachable: "does not start",
  unknown: "does not answer",
};
/** The same of a model of monad's own, or of Claude Code on one. */
const OWN_WORDS: Record<BackendState, string | undefined> = {
  ready: undefined,
  not_signed_in: "is not signed in",
  not_installed: "cannot be used now",
  unreachable: "does not answer",
  unknown: "has not answered yet",
};

/** Why one cannot go on, and where the list of harnesses has a longer sentence for it, that. */
interface Obstacle {
  why: string;
  hint?: string;
}

/** The same of Claude, and at length for the person at the computer alone. */
interface NotAnthropic extends Obstacle {
  detail: string;
}

const NOT_SAID = "Claude Code has not said that it is signed in with Anthropic itself. How it stands shows: monad harness";

/**
 * Why nobody can say that Anthropic gets a chat with Claude, or undefined where Claude Code itself said so and nothing leads it elsewhere
 * since. `setting` is what does (otherAddress), and `said` the last look that had an answer (Harnesses.whatClaudeSaid): only its word counts
 * for who is signed in, and where there is none nobody takes that for Anthropic.
 */
function notAnthropic(setting: string | undefined, said: HarnessLook | undefined): NotAnthropic | undefined {
  if (setting !== undefined) {
    return { why: MAY_GO_ELSEWHERE, detail: setting };
  }
  if (said === undefined) {
    return {
      why: "did not say whether it is signed in with Anthropic itself",
      hint: "It is not known yet whether Claude Code is signed in with Anthropic itself. monad asks it again before a chat goes there.",
      detail: NOT_SAID,
    };
  }
  if (said.version === undefined) {
    return { why: MAY_GO_ELSEWHERE, detail: `${BACKEND_CMD_ENV} has another program in the place of Claude Code, and monad does not know whom that one talks to.` };
  }
  if (said.state !== "ready") {
    return { why: "is not signed in", detail: NOT_SAID };
  }
  return said.elsewhere
    ? { why: MAY_GO_ELSEWHERE, detail: "Claude Code does not say that it is signed in with Anthropic itself. It can be another company that has Claude's models, or a gateway." }
    : undefined;
}

/** What is known at one moment, read once for everything that is said of it. */
interface Known {
  /** Empty for whoever asks only who gets a chat. */
  harnesses: ListedHarness[];
  /** The backends of which a look that was for them alone heard nothing (Harnesses.lookBefore). */
  silent: string[];
  /** Whether the server of a model has it (Harnesses.hasModel). */
  hasModel: (backend: string) => boolean | undefined;
  list: NextAi[];
  /** The models of opencode by their names. Undefined before the first look at it has ended. */
  opencode: Map<string, OpencodeReceiver> | undefined;
  /** Why it is not certain that Anthropic gets a chat with Claude. Nobody can agree to Claude then. */
  notAnthropic: NotAnthropic | undefined;
}

/**
 * What counts as used of monad's own models (HarnessesOptions.used): what the chats run on, and who is on the list. So each of these
 * keeps its entry, with the reason, while its server is away.
 */
export function inUse(store: SessionStore): ReturnType<SessionStore["providersInUse"]> {
  const { backends, providers } = store.providersInUse();
  const onList = store.next.list().map(({ backend }) => inOwnLoop(backend));
  return { backends: [...new Set([...backends, ...onList.filter((backend) => backend.startsWith("native:"))])], providers };
}

export class NextList implements NextAis {
  /** The engine hands it on alone, so it needs nothing of this object. */
  readonly clean: NextAis["clean"];

  constructor(private readonly options: NextListOptions) {
    this.clean = options.clean;
  }

  /**
   * A chat of a person in a folder that the computer registered, in a copy of one, or in none. Not in a folder that was only picked on a
   * phone, no review and no fix, nothing that belongs to a pull request, and no part of another session: a stranger's words can be in
   * those, or somebody waits there for what this very AI says.
   */
  allows(record: SessionRecord): boolean {
    const { store, projects } = this.options;
    const isOwn = record.mode === "interactive" && record.pr === undefined && record.parentId === undefined;
    return isOwn && !isPicked(store.writing.origin(record.id)?.kind) && projects.writable(record).writable;
  }

  /**
   * Of opencode this is what its last look saw. Of a model that was not in that, it is what the person agreed to: monadd may not have
   * looked yet, and somebody can have signed in since. Of Claude it goes by the settings alone, for the same reason. So ask `whyNotNow`
   * too, which looks first and then holds the mark against that of the list.
   */
  receiverOf(ai: RunOptions): Receiver | undefined {
    if (ai.backend === CLAUDE) {
      return this.options.otherAddress() === undefined ? ON_PLAN.get(CLAUDE) : undefined;
    }
    return this.receiver(ai, this.known([], []));
  }

  async whyNotNow(ai: RunOptions, { hasPicture }: { hasPicture: boolean }): Promise<string | undefined> {
    const { computer } = this.options;
    const harnesses = this.options.harnesses();
    const silent = await this.silent([ai.backend]);
    const known = this.known(harnesses.seen(computer()), silent);
    const obstacle = this.obstacle(ai, known);
    return obstacle || !hasPicture || this.seesPictures(ai, known) ? obstacle?.why : "cannot see the picture";
  }

  // ------------------------------------------------------------ the list, to read

  /**
   * The list and who can be on it. With `look` after a new look at everything: somebody can have signed in just now. That one waits for
   * every server, and for those of the list it is the look that they get before a chat goes there.
   */
  async read({ look }: { look: boolean }): Promise<NextControlResponse> {
    const { store, computer, dbPath } = this.options;
    const harnesses = this.options.harnesses();
    const own = store.next.list().flatMap(({ backend }) => (isVendor(backend) ? [] : [backend]));
    const [silent] = look ? await Promise.all([this.silent(own), harnesses.look(computer(), { isPatient: true })]) : [[]];
    const known = this.known(harnesses.seen(computer()), silent);
    const claudeDetail = known.notAnthropic?.detail;
    return {
      entries: known.list.map((agreed) => ({ ...this.entry(agreed, this.obstacle(agreed, known)), mark: agreed.mark, agreedAt: agreed.agreedAt })),
      offers: this.offers(known),
      database: resolve(dbPath),
      ...(claudeDetail === undefined ? {} : { claudeDetail }),
    };
  }

  /**
   * The list as a phone gets it, without what was written down beside the agreement, who else could be on it, and the files. At once, from
   * what was seen last, and where that is old a new look begins for whoever asks next, as with the list of harnesses.
   */
  forPhone(): NextEntry[] {
    const known = this.known(this.options.harnesses().list(this.options.computer()), []);
    return known.list.map((agreed) => this.entry(agreed, this.obstacle(agreed, known)));
  }

  /**
   * These of the list stay, in this order. False where one is not on it or is named twice, and then nothing changed. Throws
   * NextListChangedError where the list is not `was` any more, if that is there.
   */
  keep(ids: string[], was?: string[]): boolean {
    return this.options.store.next.keep(ids, was);
  }

  /** One of the list, or that could be, and how it stands. What is said of its price goes with the sentence, also while it is away. */
  private entry({ backend, model, effort, name, ask, mark }: RunOptions & Receiver & { name: string }, obstacle: Obstacle | undefined): NextEntry {
    return {
      id: aiOf(backend, model),
      backend,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      name,
      ask,
      paid: mark.endsWith(PAID),
      here: this.options.provider(backend)?.here ?? false,
      ready: obstacle === undefined,
      ...(obstacle && { hint: obstacle.hint ?? `${name} ${obstacle.why}.` }),
    };
  }

  /**
   * Everybody who can be put on the list now, in the order of the list of harnesses. What somebody agreed to before is in nobody's way
   * here: whoever reads this is about to agree anew.
   */
  private offers(known: Known): NextOffer[] {
    const all = known.harnesses.flatMap(({ id: backend, name, models, provider }): Array<RunOptions & { name: string }> => {
      if (backend === OPENCODE) {
        return [...(known.opencode?.keys() ?? [])].map((model) => ({ backend, model, name }));
      }
      // An entry of monad's own loop without a model only says what is wrong.
      return ON_PLAN.has(backend) || (models && provider) ? [{ backend, name }] : [];
    });
    return all.flatMap((ai) => {
      const receiver = this.receiver(ai, known);
      const agreed = agreedTo(ai, known);
      const listed = agreed !== undefined && agreed.mark === receiver?.mark && agreed.ask === receiver.ask;
      return receiver ? [{ ...this.entry({ ...ai, ...receiver }, this.inTheWay(ai, known)), mark: receiver.mark, listed }] : [];
    });
  }

  // ------------------------------------------------------------ one of them

  /** Those of these of which a look that begins now hears nothing. */
  private async silent(backends: string[]): Promise<string[]> {
    const harnesses = this.options.harnesses();
    const heard = await Promise.all(backends.map((backend) => harnesses.lookBefore(backend)));
    return backends.filter((_, at) => !heard[at]);
  }

  private known(harnesses: ListedHarness[], silent: string[]): Known {
    const { store, opencode, otherAddress } = this.options;
    const models = opencode();
    return {
      harnesses,
      silent,
      hasModel: (backend) => this.options.harnesses().hasModel(backend),
      list: store.next.list(),
      opencode: models && new Map(models.map((model) => [model.id, model])),
      notAnthropic: notAnthropic(otherAddress(), this.options.harnesses().whatClaudeSaid()),
    };
  }

  private receiver(ai: RunOptions, known: Known): Receiver | undefined {
    const { backend, model } = ai;
    if (backend === OPENCODE) {
      const found = known.opencode?.get(model ?? "");
      const agreed = agreedTo(ai, known);
      return found ? receiving(found) : agreed && { mark: agreed.mark, ask: agreed.ask };
    }
    if (backend === CLAUDE && known.notAnthropic !== undefined) {
      return undefined;
    }
    const provider = this.options.provider(backend);
    return ON_PLAN.get(backend) ?? (provider && receiving(provider));
  }

  /** Why it does not go on: what is in the way, or that it is not the one any more that somebody agreed to. */
  private obstacle(ai: RunOptions, known: Known): Obstacle | undefined {
    const agreed = agreedTo(ai, known);
    const isAgreed = agreed === undefined || agreed.mark === this.receiver(ai, known)?.mark;
    return this.inTheWay(ai, known) ?? (isAgreed ? undefined : { why: "is set up in another way than you agreed to" });
  }

  /** What is in the way of this one, whatever somebody agreed to. */
  private inTheWay(ai: RunOptions, known: Known): Obstacle | undefined {
    const { backend } = ai;
    if (known.silent.includes(backend)) {
      return { why: "does not answer" };
    }
    return (isVendor(backend) ? ofVendor(ai, known) : ofOwn(backend, known)) ?? (backend === CLAUDE ? known.notAnthropic : undefined);
  }

  /** Where nobody knows it, the model would get a sentence in the picture's place, which is no answer to a message with one. */
  private seesPictures({ backend, model }: RunOptions, known: Known): boolean {
    return (backend === OPENCODE ? known.opencode?.get(model ?? "") : inList(backend, known))?.seesPictures === true;
  }
}

const inList = (backend: string, { harnesses }: Known) => harnesses.find(({ id }) => id === backend);

/** What the list has for this one, with this very model. */
const agreedTo = ({ backend, model }: RunOptions, { list }: Known) => list.find((each) => each.backend === backend && each.model === model);

/** What is in the way of a vendor's program. */
function ofVendor({ backend, model = "" }: RunOptions, known: Known): Obstacle | undefined {
  const { state, hint } = inList(backend, known) ?? { state: "not_installed" as const };
  // A session begins with Claude Code also where it did not say this time whether it is signed in. What it said before counts (notAnthropic).
  const why = backend === CLAUDE && state === "unknown" ? undefined : VENDOR_WORDS[state];
  if (why !== undefined) {
    return { why, ...(hint === undefined ? {} : { hint }) };
  }
  if (backend !== OPENCODE || known.opencode?.has(model)) {
    return undefined;
  }
  const provider = modelProvider(model);
  const isSignedIn = [...(known.opencode?.keys() ?? [])].some((id) => modelProvider(id) === provider);
  return { why: isSignedIn ? "does not have the model that you chose" : `is not signed in with ${opencodeProviderName(provider)}` };
}

/**
 * What is in the way of a model of monad's own loop, or of Claude Code on one. Of such a model that is away only monad's loop has an entry.
 * Where that has none either, its provider can have one, which says why, unless the server does answer: then that entry is about the other
 * models there.
 */
function ofOwn(backend: string, known: Known): Obstacle | undefined {
  const spec = parseBackendId(backend);
  const provider = spec && "provider" in spec ? spec.provider : "";
  const own = inList(backend, known) ?? inList(inOwnLoop(backend), known);
  const has = own ? undefined : known.hasModel(backend);
  // The last one is of settings that nobody can read.
  const said = own ?? (has === false ? undefined : (inList(`native:${provider}`, known) ?? inList("native", known)));
  if (!said) {
    return { why: has ? "cannot be used now" : "is not there any more" };
  }
  if (said.state === "ready" && said.id !== backend) {
    return { why: "does not run in Claude Code now" };
  }
  const { state, hint } = said;
  const why = state === "unknown" && hint !== undefined ? "is not ready yet" : OWN_WORDS[state];
  return why === undefined ? undefined : { why, ...(hint === undefined ? {} : { hint }) };
}
