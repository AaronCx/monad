import type { HereProvider } from "@aaroncx/engine";
import type { APICallError } from "ai";
import { z } from "zod";
import { elsewhere, isSilence, locked, missing, type OllamaServer, onlyToTalk, parsed, question, UnfitServerError } from "./ollama.ts";

/**
 * The model servers beside Ollama that monad knows (decision record 0017, "Other model servers"): how each is told from any
 * other program, which models it has, how much they hold and whether they can use tools. All of it is asked with GET for lists.
 * Only a model that is chosen for a chat is loaded, right before that chat.
 */

export type ServerKind = "lm-studio" | "llama-cpp" | "vllm";
/** What each is called. */
export const SERVER_NAMES: Record<ServerKind | "ollama", string> = { ollama: "Ollama", "lm-studio": "LM Studio", "llama-cpp": "llama.cpp", vllm: "vLLM" };

/**
 * Where each listens that nobody told otherwise, on this computer alone, under a name of its own. llama-server has 9931 since
 * October 2026, and 8080 before that and in its containers. The variables are for tests, which must not ask the servers of
 * whoever runs them: one that has a port for its Ollama gets none of these without a word.
 */
const PORTS = {
  "lm-studio": { kind: "lm-studio", port: 1234, variable: "MONAD_LM_STUDIO_PORT" },
  "llama-cpp": { kind: "llama-cpp", port: 9931, variable: "MONAD_LLAMA_CPP_PORT" },
  "llama-cpp-2": { kind: "llama-cpp", port: 8080, variable: "MONAD_LLAMA_CPP_2_PORT" },
  vllm: { kind: "vllm", port: 8000, variable: "MONAD_VLLM_PORT" },
} as const satisfies Record<Exclude<HereProvider, "ollama">, { kind: ServerKind; port: number; variable: string }>;
export type FoundHere = keyof typeof PORTS;
export const FOUND_HERE = Object.keys(PORTS) as FoundHere[];
export const isFoundHere = (provider: string): provider is FoundHere => Object.hasOwn(PORTS, provider);
export const kindHere = (provider: FoundHere): ServerKind => PORTS[provider].kind;
export function addressHere(provider: FoundHere, env: Record<string, string | undefined>): string | undefined {
  const { port, variable } = PORTS[provider];
  const own = portOf(env[variable]);
  return own === undefined && env.MONAD_OLLAMA_PORT !== undefined ? undefined : `http://127.0.0.1:${own ?? port}/v1`;
}
export const portOf = (typed = ""): number | undefined => (/^\d+$/.test(typed) && Number(typed) < 65_536 ? Number(typed) : undefined);

/** A model as its server has it. Its id can be a path of that computer, so nothing but `name` goes any further. */
export interface Held {
  id: string;
  /** What monad calls it. */
  name: string;
  /** The other names that the server takes for it. */
  also: string[];
  /** Absent where nobody can know it before it is loaded. */
  fits?: "yes" | "no-tools" | "no-chat" | "elsewhere";
  /** What it holds: as it is loaded, or as it would be. */
  context?: number;
  /** The most that it can be loaded with, where its server says so. */
  most?: number;
  /** Whether it can be shown pictures. Absent where the server does not say it, or not yet. */
  seesPictures?: boolean;
  isLoaded: boolean;
}

export type Listing =
  | { is: ServerKind; held: Held[]; /** It loads the one model that it has. */ loading?: true; /** It loads any of them when it is asked. */ router?: true }
  /** It would leave a part of a chat out, or does not say enough to be asked. */
  | { is: "old"; kind: ServerKind; /** Empty where it says none that can be repeated. */ version: string; /** Whether it leaves a part of a chat out. */ cuts: boolean }
  | { is: "locked"; kind: ServerKind };

/** What a request asks for that nobody loaded yet, as with an Ollama: more takes much memory, and a session is soon full with less. */
export const USUAL_SIZE = 32_768;
/** A large model from a slow disk takes minutes. */
const LOAD_LIMIT_MS = 10 * 60_000;
const LOAD_POLL_MS = 500;
/** So many models of a router are asked what they can do. It has few loaded at a time. */
const ASKED_AT_ONCE = 8;

/** The status of an answer and what is in it: an error's as well. Throws where nobody answers. */
async function ask(server: OllamaServer, path: string, signal: AbortSignal, limitMs?: number): Promise<{ status: number; json: unknown; by?: string }> {
  try {
    return { status: 200, json: parsed(await question(server, path, undefined, signal, limitMs)) };
  } catch (error) {
    if (signal.aborted || isSilence(error)) {
      throw error;
    }
    const { statusCode = 0, responseBody, responseHeaders } = error as Partial<APICallError>;
    return { status: statusCode, json: parsed(responseBody), by: responseHeaders?.server };
  }
}

/** The last part of a path, and any other name as it is: a server can call a model by its file. */
export function nameOf(id: string): string {
  const isPath = /^(?:[/\\~]|\.{1,2}[/\\]|[a-z]:[\\/])/i.test(id);
  return isPath ? (id.split(/[/\\]/).findLast((part) => part !== "") ?? "") : id;
}

/**
 * The name with all that Ollama adds to a shorter one, in small letters: two that are one model to it are one text here. A
 * path is its last part, which is what monad calls such a model.
 */
export function wholeName(name: string): string {
  const short = nameOf(name).toLowerCase().replace(/^registry\.ollama\.ai\//, "").replace(/^library\//, "");
  return short.lastIndexOf(":") > short.lastIndexOf("/") ? short : `${short}:latest`;
}

const Size = z.int().positive().optional().catch(undefined);

const LmModel = z.object({
  type: z.string(),
  key: z.string(),
  loaded_instances: z.array(z.object({ id: z.string(), config: z.object({ context_length: z.int().positive() }) })),
  max_context_length: Size,
  format: z.string().nullish().catch(undefined),
  size_bytes: z.number().catch(0),
  capabilities: z.object({ trained_for_tool_use: z.boolean().optional(), vision: z.boolean().optional() }).optional().catch(undefined),
});

/**
 * LM Studio says who it is where its own programs ask it. Its documented list then says all that monad needs. A model of a
 * chat has a file on that computer: one without is run by somebody else.
 */
async function lmStudio(server: OllamaServer, signal: AbortSignal): Promise<Listing | undefined> {
  const greeting = await ask(server, "/lmstudio-greeting", signal);
  if (!z.object({ lmstudio: z.literal(true) }).safeParse(greeting.json).success) {
    return undefined;
  }
  const { status, json } = await ask(server, "/api/v1/models", signal);
  if (status === 401 || status === 403) {
    return { is: "locked", kind: "lm-studio" };
  }
  const list = z.object({ models: z.array(z.unknown()) }).safeParse(json).data?.models;
  if (!list) {
    return { is: "old", kind: "lm-studio", version: "", cuts: true }; // Every one does, and only its list says how much fits.
  }
  return { is: "lm-studio", held: list.flatMap((entry) => LmModel.safeParse(entry).data ?? []).map(heldByLmStudio) };
}

function heldByLmStudio({ type, key, loaded_instances: loaded, max_context_length: max, format, size_bytes, capabilities }: z.infer<typeof LmModel>): Held {
  const base = { id: key, name: key, also: loaded.map(({ id }) => id), isLoaded: loaded.length > 0 };
  if (type !== "llm") {
    return { ...base, fits: "no-chat" };
  }
  if (!format || size_bytes <= 0) {
    return { ...base, fits: "elsewhere" };
  }
  // The key of a model leads to one of those that are loaded, and nobody says to which.
  const context = loaded.length > 0 ? Math.min(...loaded.map(({ config }) => config.context_length)) : Math.min(max ?? USUAL_SIZE, USUAL_SIZE);
  return { ...base, fits: capabilities?.trained_for_tool_use === false ? "no-tools" : "yes", context, most: max, seesPictures: capabilities?.vision };
}

/** A build as llama.cpp names one: its number, and what of the source it is. Nothing else in this place is repeated anywhere. */
const BUILD = /^b\d{1,9}(?:-[\da-f]{1,40}$|(?=-|$))/;
const Props = z.object({
  /** One of 2024 says none. */
  build_info: z.string().transform((text) => BUILD.exec(text)?.[0] ?? "").optional(),
  role: z.string().optional(),
  default_generation_settings: z.object({ n_ctx: z.int().nonnegative() }),
  chat_template_caps: z.object({ supports_tools: z.boolean().optional() }).optional().catch(undefined),
  modalities: z.object({ vision: z.boolean() }).optional().catch(undefined),
});
const Gguf = z.object({
  id: z.string(),
  owned_by: z.literal("llamacpp"),
  aliases: z.array(z.string()).catch([]),
  status: z.object({ value: z.string() }).optional().catch(undefined),
  context_length: Size,
  architecture: z.object({ output_modalities: z.array(z.string()) }).optional().catch(undefined),
});
type Gguf = z.infer<typeof Gguf>;

const LlamaError = z.object({ error: z.object({ message: z.string(), type: z.string() }) });
/** What it says of itself in an answer that is an error, and only with its name in the header. */
const llamaError = ({ by, json }: { by?: string; json: unknown }) => (by === "llama.cpp" ? LlamaError.safeParse(json).data?.error : undefined);
/** Whether an error is what a llama.cpp says to every question while it loads. */
export const isLoadingError = ({ statusCode = 0, responseBody, responseHeaders }: Partial<APICallError>) =>
  isLoading({ status: statusCode, json: parsed(responseBody), by: responseHeaders?.server });
const isLoading = (answer: Awaited<ReturnType<typeof ask>>) => answer.status === 503 && llamaError(answer)?.type === "unavailable_error";

/** The first build that refuses a chat that is too long unless its person says otherwise. One before it leaves the beginning out. */
const OLDEST_LLAMA = 6206;
/** Whether a llama.cpp of this build leaves a part of a chat out. One that somebody built can have any number, and says 0 or 1. */
function cutsChats(version: string | undefined): boolean {
  const build = Number(/^b(\d+)/.exec(version ?? "")?.[1] ?? 0);
  return version === undefined || (build > 1 && build < OLDEST_LLAMA);
}

/**
 * llama-server has its version, its size and what the chat template of its model can do on one page, and says in its list that
 * it is a llama.cpp. `known` is what models of a router said while they were loaded.
 */
async function llamaCpp(server: OllamaServer, signal: AbortSignal, known: Known): Promise<Listing | undefined> {
  const page = await ask(server, "/props", signal);
  if (isLoading(page)) {
    return { is: "llama-cpp", held: [], loading: true };
  }
  if (page.status === 401 && llamaError(page)) {
    return { is: "locked", kind: "llama-cpp" };
  }
  const { data: props } = Props.safeParse(page.json);
  if (page.status !== 200 || !props) {
    return undefined;
  }
  const answer = await ask(server, "/v1/models", signal);
  if (isLoading(answer)) {
    return { is: "llama-cpp", held: [], loading: true };
  }
  const { data: list } = z.object({ data: z.array(Gguf) }).safeParse(answer.json);
  const isRouter = props.role === "router";
  if (!list || (list.data.length === 0 && !isRouter)) {
    return undefined;
  }
  if (!isRouter) {
    if (!props.chat_template_caps) {
      const { build_info: version } = props;
      return { is: "old", kind: "llama-cpp", version: version ?? "", cuts: cutsChats(version) };
    }
    return { is: "llama-cpp", held: list.data.slice(0, 1).map((model) => ({ ...namesOf(model), ...(isSilent(model) ? NO_CHAT : saidBy(props)), isLoaded: true })) };
  }
  // One that is still being fetched is none yet.
  const models = list.data.filter(({ status }) => status?.value !== "downloading" && status?.value !== "incomplete");
  const loaded = models.filter(({ status }) => status?.value === "loaded" || status?.value === "sleeping");
  await Promise.all(
    loaded.slice(0, ASKED_AT_ONCE).map(async ({ id }) => {
      const { data } = Props.safeParse((await ask(server, `/props?model=${encodeURIComponent(id)}&autoload=false`, signal)).json);
      if (data) {
        known.set(id, saidBy(data));
      }
    }),
  );
  return {
    is: "llama-cpp",
    router: true,
    held: models.map((model) => {
      const said = known.get(model.id) ?? { fits: "yes" as const, context: model.context_length };
      return { ...namesOf(model), ...(isSilent(model) ? NO_CHAT : said), isLoaded: loaded.includes(model) };
    }),
  };
}

/** One for voices or pictures. */
const isSilent = ({ architecture }: Gguf) => architecture?.output_modalities.includes("text") === false;
const NO_CHAT = { fits: "no-chat" as const };
const namesOf = ({ id, aliases }: Gguf) => ({ id, also: aliases, name: /\.gguf$/i.test(id) ? nameOf(`/${id}`) : nameOf(id) });
const saidBy = ({ chat_template_caps, modalities, default_generation_settings: { n_ctx } }: z.infer<typeof Props>) => ({
  fits: chat_template_caps?.supports_tools === false ? ("no-tools" as const) : ("yes" as const),
  seesPictures: modalities?.vision,
  ...(n_ctx > 0 ? { context: n_ctx } : {}),
});

const VllmModel = z.object({ id: z.string(), owned_by: z.literal("vllm"), max_model_len: Size, parent: z.string().nullish().catch(undefined) });
/**
 * vLLM says in its list who has the models and how much they hold, and nowhere whether they can use tools. An adapter that it has
 * beside its model says no size, and names that model as its parent: it holds what that one holds.
 */
async function vllm(server: OllamaServer, signal: AbortSignal): Promise<Listing | undefined> {
  const { data: list } = z.object({ object: z.literal("list"), data: z.array(VllmModel) }).safeParse((await ask(server, "/v1/models", signal)).json);
  const sizes = new Map(list?.data.flatMap(({ id, max_model_len: size }) => (size === undefined ? [] : [[id, size] as const])));
  const [usual] = sizes.values();
  if (!list || usual === undefined || !z.object({ version: z.string() }).safeParse((await ask(server, "/version", signal)).json).success) {
    return undefined;
  }
  const sizeOf = ({ id, parent }: z.infer<typeof VllmModel>) => sizes.get(id) ?? sizes.get(parent ?? "") ?? usual;
  return { is: "vllm", held: list.data.map((model) => ({ id: model.id, name: nameOf(model.id), also: [], fits: "yes", context: sizeOf(model), isLoaded: true })) };
}

export type Known = Map<string, Pick<Held, "fits" | "context" | "seesPictures">>;

/** What a server has that is of this kind, or undefined where another program answers. Throws where nobody does in time. */
export async function listedBy(kind: ServerKind, server: OllamaServer, signal: AbortSignal, known: Known = new Map()): Promise<Listing | undefined> {
  return kind === "lm-studio" ? await lmStudio(server, signal) : kind === "llama-cpp" ? await llamaCpp(server, signal, known) : await vllm(server, signal);
}

/** The kind that each address was last, which is asked for first. */
export const kinds = new Map<string, ServerKind>();

/** Whether one of these was the last who answered there. */
export const isKnownKind = ({ baseURL }: OllamaServer) => kinds.has(baseURL);

/**
 * The same for a server that somebody gave a name: which of them it is, if it is one. The one that it was is asked for first,
 * and then all the others at once, since each question can take a while. Throws where nobody says it, and somebody did not answer.
 */
export async function listedByAny(server: OllamaServer, signal: AbortSignal, known?: Known): Promise<Listing | undefined> {
  const last = kinds.get(server.baseURL);
  const listing = last && (await listedBy(last, server, signal, known));
  if (listing) {
    return listing;
  }
  const rest = (["lm-studio", "llama-cpp", "vllm"] as const).filter((kind) => kind !== last);
  const answers = await Promise.allSettled(rest.map(async (kind) => ({ kind, listing: await listedBy(kind, server, signal, known) })));
  for (const answer of answers) {
    if (answer.status === "fulfilled" && answer.value.listing) {
      kinds.set(server.baseURL, answer.value.kind);
      return answer.value.listing;
    }
  }
  for (const [at, answer] of answers.entries()) {
    if (answer.status === "rejected" && !(await isNone(rest[at] as ServerKind, server, signal))) {
      throw answer.reason;
    }
  }
  kinds.delete(server.baseURL);
  return undefined;
}

/**
 * Whether one that did not answer the question about this kind is none that would cut a chat. A gateway can take long for a page that
 * it asks others for. A vLLM never cuts. A llama.cpp has its name in every answer, and behind a proxy with a name of its own still
 * its own words for a page that it does not have.
 */
async function isNone(kind: ServerKind, server: OllamaServer, signal: AbortSignal): Promise<boolean> {
  if (kind !== "llama-cpp") {
    return kind === "vllm";
  }
  const { status, by, json } = await ask(server, "/lmstudio-greeting", signal);
  return status !== 200 && by !== "llama.cpp" && !z.object({ error: z.object({ type: z.literal("not_found_error") }) }).safeParse(json).success;
}

/** What a chat goes to. */
export interface Ready {
  kind: ServerKind;
  /** What the server calls the model. */
  id: string;
  /** The names under which it can answer. Any other is another model, that nobody chose. */
  answers: string[];
  size?: number;
  onlyTalks: boolean;
  /** Undefined where the server does not say it. */
  seesPictures?: boolean;
}

export interface Wanted {
  model: string;
  /** The one that has to be there; absent for a server of the owner's under any name. */
  only?: ServerKind;
  /** Whether providers.json names the model: then a server with one model alone may call it otherwise. */
  isInFile: boolean;
  /** The size for a model that nobody loaded yet. */
  size?: number;
  /** Whether the session works on files, for which a model that only talks is no use. */
  isForFiles?: boolean;
}

/** What is said where another program answers in the place of one that has to be there. */
const stranger = (kind: ServerKind) =>
  new UnfitServerError(
    `does not answer like ${SERVER_NAMES[kind]} does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.`,
  );

/**
 * The chats of this monad at one server, in the order in which they came. LM Studio keeps one model that a chat brought in, and takes
 * it out in the middle of an answer when another chat needs another model. So whoever has a model loaded there is alone.
 */
class Room {
  private readonly inside = new Set<object>();
  private alone: object | undefined;
  private waiting: { chat: object; isAlone: boolean; enter: () => void }[] = [];

  /** Waits until `chat` can be there. It gives up the place that it had. */
  async enter(chat: object, signal: AbortSignal, isAlone = false): Promise<void> {
    signal.throwIfAborted();
    this.leave(chat);
    const { promise, resolve } = Promise.withResolvers<void>();
    const stop = () => {
      this.leave(chat);
      resolve();
    };
    signal.addEventListener("abort", stop, { once: true });
    this.waiting.push({ chat, isAlone, enter: resolve });
    this.next();
    await promise;
    signal.removeEventListener("abort", stop);
    signal.throwIfAborted();
  }

  /** The chat that was alone lets others in, and stays. */
  share(): void {
    this.alone = undefined;
    this.next();
  }

  leave(chat: object): void {
    this.inside.delete(chat);
    this.alone = this.alone === chat ? undefined : this.alone;
    this.waiting = this.waiting.filter((each) => each.chat !== chat);
    this.next();
  }

  private next(): void {
    for (let [first] = this.waiting; first && !this.alone && !(first.isAlone && this.inside.size > 0); [first] = this.waiting) {
      this.waiting.shift();
      this.inside.add(first.chat);
      this.alone = first.isAlone ? first.chat : undefined;
      first.enter();
    }
  }
}
const rooms = new Map<string, Room>();

/**
 * Looks at a server right before a chat goes there, and loads the model where that has to be. Throws what is wrong with it.
 * Undefined where it is none that monad knows, and `only` says nothing: such a one is asked as any other server. The model stays
 * until `leave`: no other chat of this monad has another one loaded in its place.
 */
export async function lookForChat(wanted: Wanted, server: OllamaServer, signal: AbortSignal): Promise<{ ready: Ready; leave: () => void } | undefined> {
  const room = rooms.get(server.baseURL) ?? new Room();
  rooms.set(server.baseURL, room);
  const chat = {};
  const leave = () => room.leave(chat);
  await room.enter(chat, signal);
  let loading: Promise<Held> | undefined;
  try {
    let found = await foundFor(wanted, server, signal);
    if (found?.is === "lm-studio" && !found.held.isLoaded) {
      await room.enter(chat, signal, true);
      found = await foundFor(wanted, server, signal); // Somebody may have loaded it while this one waited.
      if (found) {
        // A stop ends the wait and not the load: LM Studio loads on, and refuses every other load until it is done.
        loading = loaded(found, server, new AbortController().signal, wanted);
        found = { ...found, held: await unlessStopped(loading, signal) };
      }
      room.share();
    } else if (found && !found.held.isLoaded) {
      found = { ...found, held: await loaded(found, server, signal, wanted) }; // A router lets each answer end first.
    }
    if (!found) {
      leave();
      return undefined;
    }
    const { is: kind, held: { id, also, fits, context, seesPictures } } = found;
    if (wanted.isForFiles && fits === "no-tools") {
      throw onlyToTalk();
    }
    return { ready: { kind, id, answers: [id, ...also], size: context, onlyTalks: fits === "no-tools", seesPictures }, leave };
  } catch (error) {
    void Promise.resolve(loading).then(leave, leave);
    throw error;
  }
}

interface FoundModel {
  is: ServerKind;
  held: Held;
}

/** The model as its server has it now. Throws why it is none for this chat. */
async function foundFor({ model, only, isInFile, isForFiles }: Wanted, server: OllamaServer, signal: AbortSignal): Promise<FoundModel | undefined> {
  const list = () => (only ? listedBy(only, server, signal) : listedByAny(server, signal));
  let listing = await list();
  for (const start = Date.now(); listing && "loading" in listing && listing.loading; listing = await list()) {
    if (Date.now() - start > LOAD_LIMIT_MS) {
      throw new UnfitServerError("still loads its model. Try again later or choose another model.");
    }
    await rest(LOAD_POLL_MS, signal);
  }
  if (!listing) {
    if (only) {
      throw stranger(only);
    }
    return undefined;
  }
  if (listing.is === "locked") {
    if (only) {
      throw new UnfitServerError("wants a key. Give it a name of its own on the computer, with: monad model add <name> --url <address>");
    }
    if (listing.kind === "lm-studio") {
      // A gateway can shut the list alone, and a chat would be cut.
      throw locked();
    }
    return undefined;
  }
  if (listing.is === "old") {
    if (only || listing.cuts) {
      const { kind, version } = listing;
      throw new UnfitServerError(`is too old for monad${version === "" ? "" : `: it is ${version}`}. Update ${SERVER_NAMES[kind]} there, or choose another model.`);
    }
    return undefined;
  }
  const { is, held, router } = listing;
  const isAlone = is === "llama-cpp" && !router;
  const found =
    held.find(({ id, also }) => id === model || also.includes(model)) ??
    held.find(({ name }) => name === nameOf(model)) ??
    held.find(({ name }) => wholeName(name) === wholeName(model)) ?? // As the list takes it for the same.
    (isAlone && isInFile ? held[0] : undefined);
  if (!found) {
    throw isAlone
      ? new UnfitServerError("runs another model now. Choose that one, or start it with this one again.")
      : isInFile
        ? new UnfitServerError("does not have a model of this name. Fetch it there, correct the name in providers.json on the computer, or choose another model.")
        : missing();
  }
  if (found.fits === "elsewhere") {
    throw elsewhere();
  }
  if (found.fits === "no-chat") {
    throw new UnfitServerError("says that this model is not for a chat. Choose another model.");
  }
  if (isForFiles && found.fits === "no-tools") {
    throw onlyToTalk(); // Before it is loaded for nothing.
  }
  return { is, held: found };
}

/** The model when it is loaded, which it may be already. */
async function loaded({ is, held }: FoundModel, server: OllamaServer, signal: AbortSignal, { size }: Wanted): Promise<Held> {
  return held.isLoaded ? held : is === "lm-studio" ? await loadedByLmStudio(held, server, signal, size) : await loadedByRouter(held, server, signal);
}

/** What `work` gives, or the reason of a stop at once. The work itself goes on. */
export async function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** A stop ends it. */
async function rest(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => resolve(), { once: true });
  await promise;
  clearTimeout(timer);
  signal.throwIfAborted();
}

/**
 * Has LM Studio load a model with a size that is enough for a session, by a chat of one word: only so does LM Studio unload it by
 * itself again, and the one that a chat brought in before. Where it does not fit into the memory, or somebody loads it at the
 * same time, the size is what LM Studio takes by itself.
 */
async function loadedByLmStudio({ id, most }: Held, server: OllamaServer, signal: AbortSignal, wanted = USUAL_SIZE): Promise<Held> {
  let refusal: unknown;
  const load = async (path: string, body: object) => {
    try {
      await question(server, path, { model: id, ...body }, signal, LOAD_LIMIT_MS);
    } catch (error) {
      if (signal.aborted || isSilence(error)) {
        throw error;
      }
      refusal ??= error;
    }
  };
  await load("/api/v1/chat", { input: "Hi", context_length: Math.min(wanted, most ?? wanted), max_output_tokens: 1, store: false });
  if (/just-in-time/i.test(String((refusal as Error | undefined)?.message))) {
    throw new UnfitServerError("does not load models by itself, as it is set up there. Load this one in LM Studio, or switch Just in Time Model Loading on in its server settings.");
  }
  if (refusal) {
    await load("/v1/chat/completions", { messages: [{ role: "user", content: "Hi" }], max_tokens: 1 });
  }
  const listing = await lmStudio(server, signal);
  const now = listing?.is === "lm-studio" ? listing.held.find((held) => held.id === id) : undefined;
  if (!now?.isLoaded) {
    throw refusal ?? missing();
  }
  return now;
}

/** Has a router load a model: its page of a model waits for that. */
async function loadedByRouter(held: Held, server: OllamaServer, signal: AbortSignal): Promise<Held> {
  const answer = await ask(server, `/props?model=${encodeURIComponent(held.id)}`, signal, LOAD_LIMIT_MS);
  const { data } = Props.safeParse(answer.json);
  if (data) {
    return { ...held, ...saidBy(data), isLoaded: true };
  }
  const message = llamaError(answer)?.message ?? LlamaError.safeParse(answer.json).data?.error.message;
  throw message === "model is not loaded"
    ? new UnfitServerError("does not load models by itself, as it was started there. Load this one there, or choose another model.")
    : new Error(message ?? "llama.cpp did not load the model");
}
