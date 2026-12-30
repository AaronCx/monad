import {
  askForModels,
  changeProviders,
  FOUND_HERE,
  GET_A_MODEL,
  isCompany,
  isFoundHere,
  isOpenToRead,
  isProviderName,
  loadProvidersConfig,
  lookAtServer,
  looksLikeKey,
  type Offer,
  type OfferedModel,
  OLDEST_OLLAMA,
  type ProviderPlace,
  PROVIDER_KEY_VARIABLES,
  providerPlace,
  providersPath,
  refuseKey,
  removeMember,
  SERVER_NAMES,
  type ServerKind,
  type ServerLook,
  type ServerModel,
  setMember,
} from "@aaroncx/backends/native";
import { isHereUrl, NATIVE_PROVIDERS, safeBaseUrl } from "@aaroncx/protocol";
import { displayText } from "./render.ts";
import { isYes, processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad model`: a provider in providers.json without an editor (decision record 0017, "monad model"). It works in this
 * process and needs no monadd, which reads the file for each request anyway. A key is asked for and never shown: not on
 * the screen, not in an error, and it is no argument, which the shell would keep.
 */

export function modelUsage(): string {
  return [
    "Usage: monad model <command>",
    "",
    "  add anthropic|openai|openrouter  asks for your API key, without showing it, and lets you choose",
    "                                   the models. Again later: other models, or another key",
    "  add <name> --url <address>       a model server of yours on this computer or another one, under",
    "                                   a short name that you choose. What an Ollama, LM Studio,",
    "                                   llama.cpp or vLLM has is then in monad's list by itself; of any",
    "                                   other server you choose models",
    "  remove <name>                    takes a provider, its key and its models out again",
    "  remove <name>/<model>            takes one model out",
    "",
    "On this computer Ollama, LM Studio, llama.cpp's server and vLLM need none of this: monad finds them",
    "where they are by themselves. monad harness shows what there is, and what is wrong.",
  ].join("\n");
}

export interface ModelOptions {
  terminal: Terminal;
  env: Record<string, string | undefined>;
  /** For tests: in place of the requests for a list, and of the look at a server. */
  fetch?: typeof globalThis.fetch;
  look?: (baseURL: string, only?: ServerKind) => Promise<ServerLook>;
}

/** Ctrl-C at a question. */
class Interrupted extends Error {}

const UNCHANGED = "Nothing was changed.";
const START_WITH = "Start it there with one for a chat.";
const KEY_ASKED = "A key is asked for, and is never part of a command.";
/** Many hold more, and a chat that grows that far makes every step dear. */
const LONGEST_CONTEXT = 200_000;
const LONGEST_ANSWER = 32_000;
/** For the look at a server, which here has a person waiting for the whole of it. */
const LOOK_LIMIT_MS = 15_000;
/** What a server is, in a sentence. */
const kindOf = (is: ServerKind | "ollama") => (is === "ollama" ? "an Ollama" : SERVER_NAMES[is]);
/** So many models are shown at a time. */
const SHOWN = 30;

/** The settings of a model, where its provider says how much it holds and whether it sees pictures. */
function settingsOf({ context, output, seesPictures }: OfferedModel): { contextWindow?: number; maxOutputTokens?: number; seesPictures?: boolean } {
  const contextWindow = context && Math.min(context, LONGEST_CONTEXT);
  const longest = output && Math.min(output, LONGEST_ANSWER, Math.floor((contextWindow ?? LONGEST_CONTEXT) / 4));
  return { ...(contextWindow && { contextWindow }), ...(longest && { maxOutputTokens: longest }), ...(seesPictures === undefined ? {} : { seesPictures }) };
}

/** The address of a server as monad writes it; people leave out "http://" and the slash at the end. */
function addressOf(typed: string): string {
  const whole = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  const address = safeBaseUrl(URL.parse(whole)?.href ?? "");
  if (address === undefined || looksLikeKey(typed, [])) {
    throw new Error(`that is no address that monad can use. It is like http://my-pc:11434, without a login and without a "?". ${KEY_ASKED}`);
  }
  return address;
}
/** The address of a server that is known: all but an Ollama have their models under /v1, and people leave that out. */
const whole = (baseURL: string, is: ServerKind | "ollama" = "ollama") => (is === "ollama" ? baseURL : `${baseURL.replace(/\/(?:v1\/?)?$/, "")}/v1`);
const isSameAddress = (one: string, other: string) => {
  const [first, second] = [one, other].map((address) => address.replace(/\/(?:v1\/?)?$/, ""));
  return first === second;
};

function parseAdd(argv: string[]): { name: string; url?: string } {
  const [name, flag, url, ...more] = argv;
  if (name === undefined) {
    throw new Error("monad model add needs a name: anthropic, openai, openrouter, or one that you give a server of yours");
  }
  if (!isProviderName(name)) {
    throw new Error(`that is no name for a provider. A name has 1 to 32 small letters, digits and -. ${KEY_ASKED}`);
  }
  if ((flag !== undefined && flag !== "--url") || more.length > 0) {
    throw new Error(`monad model add takes one name, and --url with an address for a server of yours. ${KEY_ASKED}`);
  }
  if (flag === "--url" && url === undefined) {
    throw new Error("--url needs an address, like http://my-pc:11434");
  }
  return { name, ...(url === undefined ? {} : { url: addressOf(url) }) };
}

class Adding {
  private readonly config: ReturnType<typeof loadProvidersConfig>;
  private readonly place: ProviderPlace | undefined;

  constructor(
    private readonly name: string,
    private readonly url: string | undefined,
    private readonly options: ModelOptions,
  ) {
    const { env } = options;
    this.config = loadProvidersConfig(env); // Says what is wrong with the file before anything is asked.
    this.place = providerPlace(name, env);
    const isTaken = name === "ollama" || NATIVE_PROVIDERS.some((known) => known === name) || (isFoundHere(name) && !this.config.providers?.[name]?.baseURL);
    if (url !== undefined && isTaken) {
      throw new Error(`${name} is a name that monad knows, for something else. Give your server another one, such as pc`);
    }
    if (url === undefined && !this.place) {
      throw new Error("monad knows no server with this name. Give its address: monad model add <name> --url http://my-pc:11434");
    }
    if (url !== undefined && this.place && !isSameAddress(url, this.place.baseURL)) {
      throw new Error(`${name} has another address already, and chats agreed to that one. Take another name, or first run: monad model remove ${name}`);
    }
    const ollama = providerPlace("ollama", env);
    if (url !== undefined && ollama?.builtIn && isHereUrl(url) && new URL(url).port === new URL(ollama.baseURL).port) {
      throw new Error("That is the Ollama on this computer. monad finds it by itself, under the name ollama.");
    }
  }

  async run(): Promise<number> {
    if (isCompany(this.name)) {
      return await this.company(this.name, this.place as ProviderPlace);
    }
    return await this.server(this.place?.baseURL ?? (this.url as string));
  }

  private get kept(): string | undefined {
    return this.config.providers?.[this.name]?.apiKey;
  }

  /** The models of this provider that the file names. */
  private get named(): string[] {
    const under = `${this.name}/`;
    return Object.keys(this.config.models ?? {}).flatMap((id) => (id.startsWith(under) ? [id.slice(under.length)] : []));
  }

  private say(text: string): void {
    this.options.terminal.write(`${text}\n`);
  }

  private async company(name: string, { company, baseURL }: ProviderPlace): Promise<number> {
    const who = company ?? `the server that providers.json names ${name}`;
    if (isOpenToRead(baseURL)) {
      throw this.unreadable(who);
    }
    if (company === undefined) {
      this.say(`providers.json has another address for ${name}: ${baseURL}. The key goes there.`);
    }
    const key = await this.askKey(company ?? name, this.kept === undefined ? undefined : "keeps the one that is there");
    if (key === undefined && this.kept === undefined) {
      this.say(`No key. ${UNCHANGED}`);
      return 1;
    }
    const offer = await this.askFor(who, baseURL, key ?? this.kept);
    if (offer.is !== "models") {
      throw this.refusal(offer, who, key === undefined);
    }
    return await this.finish({ who: company ?? name, offer, key });
  }

  /** Asks for the list of models, and says so: it can take a while. */
  private async askFor(who: string, baseURL: string, key: string | undefined): Promise<Offer> {
    this.say(`Asking ${who}.`);
    return this.heard(await this.options.terminal.quietly(askForModels(this.name, baseURL, key, this.options.fetch)));
  }

  /** What there is at an address. */
  private async look(baseURL: string): Promise<ServerLook> {
    this.say(`Asking ${this.name}.`);
    const look = this.options.look ?? ((at, only) => lookAtServer(at, { limitMs: LOOK_LIMIT_MS, only })(new AbortController().signal));
    return this.heard(await this.options.terminal.quietly(look(baseURL, this.place?.kind)));
  }

  /** The name under which monad finds a server of this kind at this address by itself. */
  private foundAs(baseURL: string, is: ServerKind | "ollama"): string | undefined {
    const isIt = (name: string) => {
      const { builtIn, kind, baseURL: at } = providerPlace(name, this.options.env) ?? {};
      return builtIn && kind === is && at !== undefined && new URL(at).port === new URL(baseURL).port;
    };
    return isHereUrl(baseURL) ? FOUND_HERE.find(isIt) : undefined;
  }

  private async server(baseURL: string): Promise<number> {
    const { name, place } = this;
    const address = place === undefined ? { baseURL } : undefined;
    const look: ServerLook = name === "openai-compatible" || place?.keyed ? { is: "other" } : await this.look(baseURL);
    switch (look.is) {
      case "barred":
        throw new Error(`${look.why}. ${UNCHANGED}`);
      case "off":
      case "silent":
        return await this.absent(address);
      case "locked":
        throw new Error(`${name} wants a key. Give it a name of its own: monad model add <name> --url ${baseURL}`);
      case "old": {
        this.write(address && { baseURL: whole(baseURL, look.kind) }, undefined, []);
        const { kind, version } = look;
        const old = kind ? `The ${SERVER_NAMES[kind]} there${version === "" ? "" : ` is ${version}, which`} is too old for monad.` : `The Ollama there is version ${version}, and monad needs ${OLDEST_OLLAMA} or later.`;
        this.say(`${old} Update it there; then its models are in monad's list by themselves.`);
        this.warnOfNetwork(baseURL);
        return 0;
      }
      case "other":
        break;
      default: {
        const found = address && this.foundAs(baseURL, look.is);
        if (found) {
          throw new Error(`That is the ${SERVER_NAMES[look.is]} on this computer. monad finds it by itself, under the name ${found}.`);
        }
        this.write(address && { baseURL: whole(baseURL, look.is) }, undefined, []);
        this.served(look, isHereUrl(baseURL));
        this.warnOfNetwork(baseURL);
        return 0;
      }
    }
    if (place?.kind) {
      throw new Error(`another program answers in the place of ${SERVER_NAMES[place.kind]} on this computer. If that is a server of yours, give it a name of its own: monad model add <name> --url <address>`);
    }
    if (name === "ollama") {
      throw new Error(`another program answers in the place of Ollama${place?.builtIn ? " on this computer" : ""}. Stop it there, and start Ollama`);
    }
    // Some lists are for everybody, and then a chat needs a key all the same.
    let key = this.kept !== undefined ? await this.askKey(name, "keeps the one that is there") : baseURL.startsWith("https:") ? await this.askKey(name, "for none") : undefined;
    let offer = await this.askFor(name, baseURL, key ?? this.kept);
    if (offer.is === "refused" && key === undefined && this.kept === undefined) {
      if (isOpenToRead(baseURL)) {
        throw this.unreadable(name);
      }
      key = await this.askKey(name);
      if (key === undefined) {
        this.say(`No key. ${UNCHANGED}`);
        return 1;
      }
      offer = await this.askFor(name, baseURL, key);
    }
    if (offer.is === "off") {
      return await this.absent(address);
    }
    if (offer.is !== "models") {
      throw offer.is === "strange" && offer.status === undefined
        ? new Error(`what answers there is no model server that monad knows, and it gives no list of models. The address of such a server often ends in /v1. ${UNCHANGED}`)
        : this.refusal(offer, name, key === undefined);
    }
    return await this.finish({ who: name, offer, key });
  }

  /** What a server has that says it by itself: there is nothing to choose. */
  private served({ is, models: seen, loading }: Extract<ServerLook, { models: unknown }>, here: boolean): void {
    if (loading) {
      this.say(`${this.name} still loads its model. That comes into monad's list as soon as it is loaded.`);
      return;
    }
    const onlyTalks = ({ fits }: ServerModel) => fits === "no-tools";
    const models = seen.filter((model) => model.fits === "yes" || onlyTalks(model));
    const open = seen.filter(({ fits }) => fits === undefined).length;
    const unsaid = `${this.name} has not said yet what ${open} of its models can do. They come into monad's list as soon as it has.`;
    if (models.length === 0) {
      const get = { ollama: `On ${here ? "this" : "that"} computer ${GET_A_MODEL}`, "lm-studio": "Get one for a chat there in LM Studio.", "llama-cpp": START_WITH, vllm: START_WITH }[is];
      this.say(open > 0 ? unsaid : `${this.name} has no model yet that monad can work with. ${get}`);
      return;
    }
    this.say(`${this.name} is ${kindOf(is)}, and its models are in monad's list. ${is === "ollama" ? "One that is fetched or removed there comes or goes by itself." : "What comes or goes there comes or goes in the list by itself."}`);
    const shown = models.slice(0, SHOWN);
    const more = models.length - SHOWN;
    this.say([...shown.map((model) => `  ${displayText(model.name)}${onlyTalks(model) ? " (only talks)" : ""}`), ...(more > 0 ? [`  and ${more} more`] : [])].join("\n"));
    if (shown.some(onlyTalks)) {
      this.say("One that only talks cannot read files or run commands.");
    }
    const first = (models.find((model) => !onlyTalks(model)) ?? models[0]) as ServerModel;
    this.say(`Try one: monad run --backend native:${this.name}/${displayText(first.name)}`);
    if (open > 0) {
      this.say(unsaid);
    }
  }

  private async absent(address: { baseURL: string } | undefined): Promise<number> {
    const { name } = this;
    if (this.place?.builtIn) {
      const { kind } = this.place;
      const start = kind === undefined ? "Install Ollama on this computer, or start it" : kind === "lm-studio" ? "Start LM Studio on this computer, and its server on the page Developer" : `Start ${SERVER_NAMES[kind]} on this computer`;
      throw new Error(`${name} does not answer. ${start}. Nothing has to be set up in monad for it.`);
    }
    if (!address) {
      throw new Error(`${name} does not answer. It may be off or asleep. ${UNCHANGED}`);
    }
    if (!isYes(await this.ask(`${name} does not answer there. It may be off or asleep. Write its address down all the same? (y/N) `))) {
      this.say(UNCHANGED);
      return 1;
    }
    this.write(address, undefined, []);
    this.say(`Written down. If it is an Ollama, LM Studio, llama.cpp or vLLM, its models are in monad's list as soon as it answers. For any other server, run this again then: monad model add ${name}`);
    this.warnOfNetwork(address.baseURL);
    return 0;
  }

  /** The choice, and all that is written, in one step at the end. */
  private async finish({ who, offer, key }: { who: string; offer: Extract<Offer, { is: "models" }>; key?: string }): Promise<number> {
    const chosen = await this.choose(who, offer.models, key !== undefined);
    const known = isCompany(this.name);
    if (chosen.length === 0 && (this.named.length === 0 || key === undefined)) {
      this.say(`No model was chosen. ${UNCHANGED}`);
      return 1;
    }
    const paid = key !== undefined && !known ? isYes(await this.ask("Do you pay for what is used there? (y/N) ")) : undefined;
    // One that was off when its address was written down has it as it was typed, and its models can be under /v1.
    this.write(offer.baseURL === this.place?.baseURL ? undefined : { baseURL: offer.baseURL }, { key, paid }, chosen);
    this.report(who, offer.baseURL, chosen);
    return 0;
  }

  private report(who: string, baseURL: string, chosen: OfferedModel[]): void {
    const { name } = this;
    const { env } = this.options;
    const place = providerPlace(name, env);
    const ids = chosen.map(({ id }) => `native:${name}/${displayText(id)}`);
    this.say(`Written to ${providersPath(env)}, which only you can read.${ids.length > 0 ? " A running monadd and your paired phones have it at once:" : ""}`);
    for (const id of ids) {
      this.say(`  ${id}`);
    }
    if (chosen.some((model) => model.context === undefined) && !isCompany(name)) {
      this.say(`The list does not say how much text each holds. monad takes 32,768 tokens. If that is wrong, its "contextWindow" in providers.json has to be the size that the server was started with.`);
    }
    const variable = Object.hasOwn(PROVIDER_KEY_VARIABLES, name) ? PROVIDER_KEY_VARIABLES[name as keyof typeof PROVIDER_KEY_VARIABLES] : undefined;
    if (variable && env[variable]) {
      this.say(`${variable} is set in this terminal. A monadd that was started with it uses that key and not the one in the file.`);
    }
    if (place?.paid) {
      this.say(`You pay ${who} for each request, those of your phone too, and the whole chat is sent again with each. monad counts no money. Set a spending limit in your account there.`);
    }
    this.warnOfNetwork(baseURL);
    if (ids[0]) {
      this.say(`Try it: monad run --backend ${ids[0]}`);
    }
  }

  private warnOfNetwork(baseURL: string): void {
    if (isOpenToRead(baseURL)) {
      this.say(`Nothing hides what goes from this computer to ${this.name}: whoever is in the same network could read it. In a private network such as Tailscale's nobody can.`);
    }
  }

  /** By number, from a list that a part of a name makes shorter. */
  private async choose(who: string, models: OfferedModel[], canSkip: boolean): Promise<OfferedModel[]> {
    if (models.length === 0) {
      throw new Error(`${who} lists no model that monad can work with. ${UNCHANGED}`);
    }
    const named = new Set(this.named);
    this.say(`${who} has ${models.length} ${models.length === 1 ? "model" : "models"}.`);
    let shown = models;
    for (let list = true; ; ) {
      if (list) {
        this.show(shown, named);
      }
      const answer = (await this.ask(`Numbers of the models to add, like 1 3, or a part of a name${canSkip && named.size > 0 ? " (Enter for none)" : ""}: `)).trim();
      if (answer === "") {
        return [];
      }
      if (!/^\d+(?:[\s,]+\d+)*,?$/.test(answer)) {
        const part = answer.toLowerCase();
        const found = models.filter(({ id, label = "" }) => `${id}\n${label}`.toLowerCase().includes(part));
        list = found.length > 0;
        shown = list ? found : shown;
        if (!list) {
          this.say("No model has that in its name.");
        }
        continue;
      }
      const numbers = answer.match(/\d+/g)?.map(Number) ?? [];
      const wrong = numbers.find((number) => number < 1 || number > Math.min(shown.length, SHOWN));
      if (wrong === undefined) {
        return [...new Set(numbers)].map((number) => shown[number - 1] as OfferedModel);
      }
      this.say(`There is no number ${wrong} in this list.`);
      list = false;
    }
  }

  private show(models: OfferedModel[], named: Set<string>): void {
    const rows = models.slice(0, SHOWN).map(({ id, label, context }, index) => {
      const size = context === undefined ? "" : `${context.toLocaleString("en-US")} tokens`;
      const words = [label === id ? "" : displayText((label ?? "").slice(0, 60)), size, named.has(id) ? "set up" : ""].filter((word) => word !== "");
      return `${String(index + 1).padStart(4)}  ${displayText(id)}${words.length > 0 ? `  (${words.join(", ")})` : ""}`;
    });
    this.say(rows.join("\n"));
    if (models.length > SHOWN) {
      this.say(`${SHOWN} of ${models.length} are shown. Type a part of a name to see others.`);
    }
  }

  /** Undefined after Enter alone, where `enter` says what that does, and where there is no key to keep. */
  private async askKey(who: string, enter?: string): Promise<string | undefined> {
    const question = `API key for ${who}, which is not shown as you type or paste it${enter === undefined ? "" : ` (Enter ${enter})`}: `;
    const key = (this.heard(await this.options.terminal.askHidden(question))).trim();
    if (key === "") {
      return undefined;
    }
    if (!/^[\x21-\x7e]+$/.test(key)) {
      throw new Error(`that is no API key: one has no spaces and only plain letters, digits and signs. ${UNCHANGED}`);
    }
    refuseKey(this.name, key, this.place?.baseURL ?? (this.url as string));
    return key;
  }

  private async ask(question: string): Promise<string> {
    return this.heard(await this.options.terminal.ask(question));
  }

  private heard<T>(answer: T | undefined): T {
    if (answer === undefined) {
      throw new Interrupted();
    }
    return answer;
  }

  private unreadable(who: string): Error {
    return new Error(`${who} wants a key, and over http others could read it. Give an address that begins with https. ${UNCHANGED}`);
  }

  private refusal(offer: Exclude<Offer, { is: "models" }>, who: string, isOldKey: boolean): Error {
    switch (offer.is) {
      case "refused":
        return new Error(`${who} does not accept ${isOldKey ? "the key that is there" : "this key"}. ${UNCHANGED}`);
      case "off":
        return new Error(`${who} does not answer. ${UNCHANGED} Try again later.`);
      case "strange":
        return new Error(`${who} did not give its list of models${offer.status === undefined ? "" : ` (HTTP ${offer.status})`}. ${UNCHANGED} Try again later.`);
    }
  }

  /** Each of these alone, so that whatever else the entry has stays. */
  private write(address: { baseURL: string } | undefined, credentials: { key?: string; paid?: boolean } | undefined, chosen: OfferedModel[]): void {
    const { name } = this;
    const { key, paid } = credentials ?? {};
    const fields = { ...address, ...(key === undefined ? {} : { apiKey: key }), ...(paid === undefined ? {} : { paid }) };
    if (Object.keys(fields).length === 0 && chosen.length === 0) {
      return;
    }
    changeProviders(this.options.env, (before, { providers = {}, models = {} }) => {
      // The key was asked for, and tried, at the address that the file had then.
      if (providers[name]?.baseURL !== this.config.providers?.[name]?.baseURL) {
        throw new Error(`somebody changed the address of ${name} in providers.json meanwhile. Nothing was written. Run this again`);
      }
      let text = before;
      if (Object.keys(fields).length > 0 && !Object.hasOwn(providers, name)) {
        text = setMember(text, ["providers", name], fields);
      } else {
        for (const [field, value] of Object.entries(fields)) {
          text = setMember(text, ["providers", name, field], value);
        }
      }
      for (const model of chosen) {
        const id = `${name}/${model.id}`;
        if (!Object.hasOwn(models, id)) {
          text = setMember(text, ["models", id], settingsOf(model));
        } else if (model.seesPictures !== undefined && models[id]?.seesPictures === undefined) {
          text = setMember(text, ["models", id, "seesPictures"], model.seesPictures); // One from before monad asked for it.
        }
      }
      return text;
    });
  }
}

async function remove(argv: string[], { terminal, env }: ModelOptions): Promise<number> {
  const [target, ...more] = argv;
  if (target === undefined || more.length > 0) {
    throw new Error("monad model remove needs a name, or <name>/<model>, and nothing else");
  }
  const [, name = "", model] = /^([^/]*)(?:\/(.*))?$/s.exec(target) ?? [];
  if (!isProviderName(name)) {
    throw new Error("that is no name for a provider. monad harness shows those that are set up");
  }
  const { providers = {}, models = {} } = loadProvidersConfig(env);
  const under = Object.keys(models).filter((id) => (model === undefined ? id.startsWith(`${name}/`) : id === target));
  const entry = model === undefined && Object.hasOwn(providers, name) ? providers[name] : undefined;
  if (under.length === 0 && !entry) {
    throw new Error(
      model === undefined
        ? "providers.json has nothing under this name. monad harness shows what is set up"
        : "providers.json does not name this model. One that an Ollama has goes with: ollama rm <model>, on the computer that it is on",
    );
  }
  const parts = [
    entry?.apiKey === undefined ? undefined : "its API key",
    model !== undefined || under.length === 0 ? undefined : under.length === 1 ? "its model" : `its ${under.length} models`,
  ].filter((part) => part !== undefined);
  const what = model === undefined ? [name, ...parts].join(", ").replace(/, ([^,]*)$/, " and $1") : `the model ${displayText(target)}`;
  const place = providerPlace(name, env);
  if (model !== undefined && place && !place.keyed && !isCompany(name) && name !== "openai-compatible") {
    const isFound = name === "ollama" || place.kind !== undefined;
    const stays = isFound ? `The model stays in monad's list as long as ${name} has it` : `If ${name} is a server whose models monad finds by itself, the model stays in monad's list as long as it is there`;
    const rm = `ollama rm ${displayText(model)}, on the computer that it is on.`;
    const away = name === "ollama" ? ` To take the model away: ${rm}` : place.kind ? "" : ` From an Ollama it goes with: ${rm}`;
    terminal.write(`${stays}, and only its settings go.${away}\n`);
  }
  const answer = await terminal.ask(`Take ${what} out of providers.json? (y/N) `);
  if (answer === undefined) {
    throw new Interrupted();
  }
  if (!isYes(answer)) {
    terminal.write(`${UNCHANGED}\n`);
    return 1;
  }
  changeProviders(env, (before) => {
    const without = under.reduce((text, id) => removeMember(text, ["models", id]), before);
    return model === undefined ? removeMember(without, ["providers", name]) : without;
  });
  // Without its provider a chat can go nowhere. It needs no line for its model.
  terminal.write(`Done. A chat that is on it ${entry ? "stays, and goes on when you choose another model for it" : "goes on"}.\n`);
  return 0;
}

export async function runModel(argv: string[], options: ModelOptions): Promise<number> {
  const [sub, ...rest] = argv;
  const isHelp = (word: string | undefined) => word === "--help" || word === "-h";
  // A server can be named "help", but then an address follows.
  if (sub === undefined || sub === "help" || argv.some(isHelp) || (rest.length === 1 && rest[0] === "help")) {
    options.terminal.write(`${modelUsage()}\n`);
    return 0;
  }
  if (sub !== "add" && sub !== "remove") {
    throw new Error("monad model knows add and remove. What is set up is shown by monad harness");
  }
  if (!options.terminal.interactive) {
    throw new Error(`monad model ${sub} needs a terminal, since it asks you. ${KEY_ASKED}`);
  }
  try {
    if (sub === "remove") {
      return await remove(rest, options);
    }
    const { name, url } = parseAdd(rest);
    return await new Adding(name, url, options).run();
  } catch (error) {
    if (error instanceof Interrupted) {
      options.terminal.write(`${UNCHANGED}\n`);
      return 130;
    }
    throw error;
  }
}

export const cmdModel = async (argv: string[]): Promise<number> => await runModel(argv, { terminal: processTerminal(), env: process.env });
