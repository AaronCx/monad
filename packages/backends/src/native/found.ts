import { refuseProxy } from "@aaroncx/engine";
import { z } from "zod";
import { BusyServerError, isBroken, isCloudName, isRefused, isNow, isSilence, isTooOld, listOf, type OllamaServer, saysItIsOllama, shownBy, versionOf, wasOther } from "./ollama.ts";
import { goesThroughProxy, isDirect, knock, looksLikeKey, nativeProviderFetch, ollamaRoot } from "./provider.ts";
import { isKnownKind, isLoadingError, type Known, type Listing, listedBy, listedByAny, type ServerKind, unlessStopped } from "./servers.ts";

/**
 * What a server of the owner's has, seen by asking it (decision record 0017, "Servers that are found"). It is asked for its
 * lists only. Nothing of a chat goes there, and whatever comes back is a stranger's text until it is checked here.
 */

/** A model that a server has. */
export interface ServerModel {
  /** As the server writes it. It has no address, no path and no sign that a terminal would obey. */
  name: string;
  /**
   * Whether monad can work with it: it takes no tools, it is for no chat at all, or another company runs it. "unshown": the
   * server has it in its list and cannot say more. Absent while the server has not said it: a later look knows.
   */
  fits?: "yes" | "no-tools" | "no-chat" | "elsewhere" | "unshown";
  /** The most that it holds, in tokens, where the server says so: of an Ollama at all, of any other as it is loaded. */
  context?: number;
  /** The most that it can be loaded with, of an LM Studio that has not loaded it. */
  most?: number;
  /** Whether it can be shown pictures, where the server says so. */
  seesPictures?: boolean;
}

export type ServerLook =
  /**
   * `odd` counts the models whose names monad does not repeat, and `more` those that nobody looked at. `loading`: it says
   * what it has as soon as that is loaded.
   */
  | { is: "ollama" | ServerKind; models: ServerModel[]; odd?: number; more?: number; loading?: true; /** One of its models answers only to its own name. */ router?: true }
  /** Of an Ollama where `kind` is absent. */
  | { is: "old"; version: string; kind?: ServerKind }
  /** It wants a key, and monad sends none to a place that nobody named. */
  | { is: "locked"; kind: ServerKind }
  /** Another program answers there. */
  | { is: "other" }
  /** It takes a connection and says nothing in time. */
  | { is: "silent" }
  /** Nobody takes a connection. */
  | { is: "off" }
  /** Somebody would, but monad may not ask: `why` is for the computer alone. */
  | { is: "barred"; why: string };

/** For the whole look, so that whoever waits for it knows how long. */
const LIMIT_MS = 2000;
/** Of a longer list the first ones count, which are the newest of an Ollama. Nobody reads more, and each costs a question. */
const MODEL_LIMIT = 200;
/** So many questions about models at a time. */
const AT_ONCE = 4;

/** Ollama's own grammar for a name without the port that it allows in a host: "[host/][namespace/]model[:tag]". */
const NAME = /^(?=.{1,200}$)(?:\w[\w.-]*\/){0,2}\w[\w.-]*(?::\w[\w.-]*)?$/;
const OWN_NETWORK = String.raw`.*\.(?:local|lan|home|box|internal|corp|localhost|arpa|ts\.net)`;
/** A host that is a number, a single word, or in a network of somebody's own. */
const PRIVATE_HOST = new RegExp(String.raw`^(?:[\d.]+|[^.]+|${OWN_NETWORK})$`, "i");
/** What is an address in any other place of a name too. One word with a number behind it is not: "qwen3:8" is a model. */
const ADDRESS = new RegExp(String.raw`^(?:\d+(?:\.\d+){3}|localhost|${OWN_NETWORK})$`, "i");
function isPlainName(name: string, kind: "ollama" | ServerKind = "ollama"): boolean {
  if (kind === "lm-studio") {
    return isPlainName(name.replace("@", ":")); // It writes one of the files of a model so.
  }
  const parts = name.split("/");
  const [namespace = ""] = parts.slice(-2, -1);
  return (
    NAME.test(name) &&
    !(parts.length === 3 && PRIVATE_HOST.test(parts[0] as string)) &&
    !namespace.includes(".") && // Ollama allows none there.
    !name.split(/[/:]/).some((part) => ADDRESS.test(part)) &&
    !looksLikeKey(name, [])
  );
}

/** The list of any other server than an Ollama, with nothing in it that is not for everybody. */
function modelsIn({ is, held, loading, router }: Extract<Listing, { held: unknown }>): ServerLook {
  const models = new Map<string, ServerModel>();
  let odd = 0;
  for (const { name, fits, context, most, isLoaded, seesPictures } of held.slice(0, MODEL_LIMIT)) {
    if (isPlainName(name, is) && !models.has(name)) {
      const holds = context === undefined ? {} : { context, ...(most === undefined || isLoaded ? {} : { most }) };
      const said = { ...holds, ...(seesPictures === undefined ? {} : { seesPictures }) };
      models.set(name, { name, ...(fits && { fits }), ...(fits === "no-chat" || fits === "elsewhere" ? {} : said) });
    } else {
      odd += 1; // One that has the name of another could not be chosen.
    }
  }
  const more = held.length - MODEL_LIMIT;
  return { is, models: [...models.values()], ...(odd > 0 ? { odd } : {}), ...(more > 0 ? { more } : {}), ...(loading && { loading }), ...(router && { router }) };
}

const Listed = z.object({ name: z.string(), digest: z.string().catch(""), remote_host: z.string().nullish().catch(undefined) });

type Listed = z.infer<typeof Listed>;
const keyOf = ({ digest, name }: Listed) => `${digest} ${name}`;
type Said = Pick<ServerModel, "fits" | "context" | "seesPictures">;

/**
 * Makes the look at one server, which is asked again and again. It never throws. What a model can do is asked once, until its
 * digest is another one. A server that is slow this one time keeps what it had, which is then the very object of the look before, and
 * the questions about its models go on when the look is over, so that the next one has what it says.
 *
 * `only` is for an address that nobody named, where any program can be: whoever answers there is asked for what this one
 * kind has, and for nothing else.
 */
export function lookAtServer(
  baseURL: string,
  { limitMs = LIMIT_MS, fetch = nativeProviderFetch, only }: { limitMs?: number; fetch?: OllamaServer["fetch"]; only?: ServerKind } = {},
): (stop: AbortSignal) => Promise<ServerLook> {
  const server: OllamaServer = { baseURL: ollamaRoot(baseURL), fetch, isDirect: isDirect(baseURL) };
  const said = new Map<string, Said>();
  /** The models of the last list that nobody asks about yet, and those that somebody does. */
  let waiting: Listed[] = [];
  const asking = new Set<string>();
  const workers = new Set<Promise<void>>();
  let last: ServerLook | undefined;
  const known: Known = new Map();

  /** Undefined where nobody answers. */
  async function askAbout(name: string, stop: AbortSignal): Promise<Said | undefined> {
    let model: Awaited<ReturnType<typeof shownBy>>;
    try {
      model = await shownBy(server, name, stop);
    } catch (error) {
      if (stop.aborted || isSilence(error) || isBroken(error)) {
        return undefined;
      }
    }
    if (!model) {
      return { fits: "unshown" };
    }
    const { context, capabilities, isElsewhere } = model;
    // One that says nothing of what it can do is tried. Ollama does since 0.6.4.
    const can = (what: string) => capabilities?.includes(what) ?? true;
    const fits = isElsewhere ? "elsewhere" : !can("completion") ? "no-chat" : can("tools") ? "yes" : "no-tools";
    return { fits, ...(context === undefined ? {} : { context }), ...(capabilities && { seesPictures: can("vision") }) };
  }

  async function work(stop: AbortSignal): Promise<void> {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const key = keyOf(next);
      asking.add(key);
      const answer = await askAbout(next.name, stop);
      asking.delete(key);
      if (answer) {
        said.set(key, answer);
      }
    }
  }

  async function modelsOf(list: unknown[], stop: AbortSignal, signal: AbortSignal): Promise<ServerLook> {
    const found = new Map<string, Listed>();
    let odd = 0;
    let at = 0;
    for (; at < list.length && found.size < MODEL_LIMIT; at += 1) {
      const { data } = Listed.safeParse(list[at]);
      if (data && isPlainName(data.name)) {
        found.set(data.name, data);
      } else {
        odd += 1;
      }
    }
    const more = list.length - at;
    const models = [...found.values()];
    const keys = new Set(models.map(keyOf));
    for (const key of said.keys()) {
      if (!keys.has(key)) {
        said.delete(key);
      }
    }
    const isElsewhere = ({ name, remote_host }: Listed) => Boolean(remote_host) || isCloudName(name);
    // One that could not be shown is asked about again.
    const isOpen = (model: Listed) => (said.get(keyOf(model))?.fits ?? "unshown") === "unshown" && !asking.has(keyOf(model));
    waiting = models.filter((model) => !isElsewhere(model) && isOpen(model));
    while (waiting.length > 0 && workers.size < AT_ONCE) {
      const worker = work(stop).finally(() => workers.delete(worker));
      workers.add(worker);
    }
    const { promise: late, resolve } = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => resolve(), { once: true });
    await Promise.race([Promise.all(workers), signal.aborted ? undefined : late]);
    return {
      is: "ollama",
      models: models.map((model) => ({ name: model.name, ...(isElsewhere(model) ? { fits: "elsewhere" as const } : said.get(keyOf(model))) })),
      ...(odd > 0 ? { odd } : {}),
      ...(more > 0 ? { more } : {}),
    };
  }

  /** What came when the look for it was over. The next one that hears nothing in time has it, once. */
  let late: Listing | undefined;

  /** Under a name of the owner's whatever is unclear is a server as any other. */
  function saidBy(listing: Listing | undefined): ServerLook {
    if (listing && "held" in listing) {
      return modelsIn(listing);
    }
    if (listing?.is === "old" && (only || listing.cuts)) {
      const { kind, version } = listing;
      return { is: "old", kind, version };
    }
    return only && listing ? listing : { is: "other" };
  }

  /** What there is where no Ollama answers. */
  async function lookAtOthers(stop: AbortSignal, signal: AbortSignal): Promise<ServerLook> {
    const before = late;
    late = undefined;
    const asked = only ? listedBy(only, server, stop, known) : listedByAny(server, stop, known);
    try {
      return saidBy(await unlessStopped(asked, signal));
    } catch (error) {
      if (signal.aborted) {
        const keep = (said: Listing | undefined) => {
          late = said;
        };
        void asked.then(keep, () => {});
      }
      if (before) {
        last = saidBy(before); // So this look is the one that it counts for.
        return last;
      }
      if (last) {
        return last;
      }
      if (signal.aborted || error instanceof BusyServerError) {
        return only || isKnownKind(server) ? { is: "silent" } : { is: "other" };
      }
      // It took a connection a moment ago. One that then closes it speaks another language, such as https alone.
      return only && isRefused((error as { cause?: unknown }).cause) ? { is: "off" } : { is: "other" };
    }
  }

  async function look(stop: AbortSignal, signal: AbortSignal): Promise<ServerLook> {
    try {
      refuseProxy(server.baseURL);
    } catch (error) {
      return (await knock(server.baseURL, signal)) === "open" ? { is: "barred", why: (error as Error).message } : { is: "off" };
    }
    if (!goesThroughProxy(server.baseURL) && (await knock(server.baseURL, signal)) !== "open") {
      return { is: "off" };
    }
    if (only) {
      return await lookAtOthers(stop, signal);
    }
    let version: string | undefined;
    try {
      version = await versionOf(server, signal);
      if (version !== undefined && isTooOld(version) && !(await saysItIsOllama(server, signal))) {
        version = undefined; // Another program with some of its pages.
      }
    } catch (error) {
      if (!signal.aborted && !isSilence(error)) {
        return isLoadingError(error as object) ? await lookAtOthers(stop, signal) : { is: "other" };
      }
      const isTaken = server.isDirect && (signal.aborted || error instanceof BusyServerError);
      if (!isTaken) {
        return { is: "off" };
      }
      // Those that monad knows always answer. Another one can do one thing at a time.
      return wasOther(server) ? (last ?? { is: isKnownKind(server) ? "silent" : "other" }) : { is: "silent" };
    }
    isNow(server, version === undefined ? "other" : "ollama");
    if (version === undefined) {
      return await lookAtOthers(stop, signal);
    }
    if (isTooOld(version)) {
      return { is: "old", version };
    }
    let list: unknown[] | undefined;
    try {
      list = await listOf(server, signal);
    } catch (error) {
      if (signal.aborted || isSilence(error)) {
        return last ?? { is: "silent" };
      }
    }
    return list ? await modelsOf(list, stop, signal) : { is: "other" };
  }

  return async (stop) => {
    const seen = await look(stop, AbortSignal.any([stop, AbortSignal.timeout(limitMs)]));
    // What it had counts for one look that hears nothing, and no longer: another program can be there by now.
    last = "models" in seen && seen !== last ? seen : undefined;
    return seen;
  };
}
