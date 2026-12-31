import { createHmac } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { type AnthropicLanguageModelOptions, createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI, type OpenAILanguageModelChatOptions, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { withoutIgnorable } from "@aaroncx/checks";
import { checkOwnFile, COMPANY_MARK, type HereProvider, hereMark, monadStateDir, refuseProxy, replaceOwnFile } from "@aaroncx/engine";
import {
  type BackendSpec,
  isHereUrl,
  isLoopbackUrl,
  NATIVE_PROVIDERS,
  type NativeProvider,
  NativeProviderSchema,
  parseBackendId,
  safeBaseUrl,
} from "@aaroncx/protocol";
import { type SizeForClaude, sizeForClaude } from "./claude-size.ts";
import { ChatCount } from "./lm-studio.ts";
import { BusyServerError, elsewhere, isBroken, isCloudName, isSilence, lookAtOllama, ollamaModel, onlyToTalk, UnfitServerError, wasOther } from "./ollama.ts";
import type { ServerLook, ServerModel } from "./found.ts";
import { addressHere, FOUND_HERE, isFoundHere, isKnownKind, isLoadingError, kindHere, lookForChat, portOf, type Ready, SERVER_NAMES, type ServerKind, wholeName } from "./servers.ts";
import { keepThinking, type Thinking } from "./thinking.ts";
import { APICallError, type LanguageModel, RetryError, StreamProviderError, type streamText } from "ai";
import { z } from "zod";
import { PROVIDER_KEY_VARIABLES } from "./tools/shell.ts";

type Env = Record<string, string | undefined>;
export type NativeSpec = Extract<BackendSpec, { kind: "native" }>;

/** The companies that monad knows by name, each with its own address. Any other provider needs one, or is found (servers.ts). */
const COMPANIES = {
  anthropic: { name: "Anthropic", baseURL: "https://api.anthropic.com/v1", contextWindow: 200_000 },
  openai: { name: "OpenAI", baseURL: "https://api.openai.com/v1", contextWindow: 128_000 },
  // It has models of every size. Most that take tools hold more, and one that holds less says so when it is full.
  openrouter: { name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", contextWindow: 128_000 },
};
type Company = keyof typeof COMPANIES;
/** Whatever the owner typed as a name can be one that every object has, like "constructor". */
export const isCompany = (provider: string): provider is Company => Object.hasOwn(COMPANIES, provider);
/** The one name of a server that speaks Ollama's own interface. Like those of servers.ts it has an address without the file. */
const OLLAMA = "ollama";
const DEFAULT_CONTEXT_WINDOW = 32_768;
/** Where nobody says otherwise. */
const LONGEST_ANSWER = 8192;
/** Below this many tokens a chat with a few files in it is soon full. */
const LITTLE_TEXT = 16_384;

/** A name that can stand in the file. One with a key in it cannot. */
export const isProviderName = (name: string) => NativeProviderSchema.safeParse(name).success && !looksLikeKey(name, []);
/** An address without a path, as that of an Ollama, can be written without the slash at its end. */
const withItsSlash = (url: string) => safeBaseUrl(url) ?? safeBaseUrl(`${url}/`) ?? url;
const ProviderEntry = z.strictObject({
  apiKey: z.string().min(1).optional(),
  baseURL: z.string().transform(withItsSlash).refine((url) => safeBaseUrl(url) !== undefined).optional(),
  /** Whether it is paid by use, where that is not what its key says (ProviderPlace.paid). It is only shown. */
  paid: z.boolean().optional(),
});
/** An option's name without case, "_" and "-": the SDKs write maxTokens, the wire max_tokens, and some servers read "Model". */
export const optionName = (name: string) => name.replace(/[_-]/g, "").toLowerCase();
/**
 * What monad writes into a request itself. openai-compatible spreads the options over the body, so one of these would
 * send other text, or ask another model, than the session or the preview shows.
 */
const OWN_FIELDS = new Set([
  "model", "messages", "input", "prompt", "system", "instructions", "tools", "toolchoice", "functions", "functioncall",
  "stream", "streamoptions", "maxtokens", "maxcompletiontokens", "maxoutputtokens",
]);
const isOwnField = (name: PropertyKey) => typeof name === "string" && OWN_FIELDS.has(optionName(name));
/**
 * The options that the SDK of a provider takes. It leaves out any other without a word, so one under its wire name
 * (inference_geo) or for a gateway behind that provider does nothing. The type check keeps the lists whole.
 */
const SDK_OPTIONS = {
  openai: {
    logitBias: true, logprobs: true, parallelToolCalls: true, user: true, reasoningEffort: true,
    maxCompletionTokens: true, store: true, metadata: true, prediction: true, serviceTier: true,
    strictJsonSchema: true, textVerbosity: true, promptCacheKey: true, promptCacheOptions: true,
    promptCacheRetention: true, safetyIdentifier: true, systemMessageMode: true, forceReasoning: true,
  } satisfies Record<keyof OpenAILanguageModelChatOptions, true>,
  /** The Responses interface, which OpenAI's own address gets from the loop. */
  responses: {
    conversation: true, include: true, includeWebSearchSources: true, instructions: true, logprobs: true,
    maxToolCalls: true, metadata: true, parallelToolCalls: true, previousResponseId: true, promptCacheKey: true,
    promptCacheOptions: true, promptCacheRetention: true, reasoningEffort: true, reasoningEffortUpdate: true,
    reasoningMode: true, reasoningContext: true, reasoningSummary: true, safetyIdentifier: true, serviceTier: true,
    store: true, passThroughUnsupportedFiles: true, strictJsonSchema: true, textVerbosity: true, textFormat: true,
    truncation: true, user: true, systemMessageMode: true, forceReasoning: true, contextManagement: true,
    compactionTrigger: true, allowedTools: true,
  } satisfies Record<keyof OpenAILanguageModelResponsesOptions, true>,
  anthropic: {
    thread: true, sendReasoning: true, includePings: true, midConversationSystemMessages: true,
    structuredOutputMode: true, thinking: true, disableParallelToolUse: true, cacheControl: true, metadata: true,
    mcpServers: true, container: true, toolStreaming: true, effort: true, taskBudget: true, speed: true,
    serviceTier: true, inferenceGeo: true, fallbacks: true, anthropicBeta: true, safeguards: true, compaction: true,
    contextManagement: true,
  } satisfies Record<keyof AnthropicLanguageModelOptions, true>,
};
/** Left out at OpenAI too: a conversation that it keeps would come before the chat, which every request has whole. */
const KEPT_THERE = { conversation: undefined, previousResponseId: undefined };
const ModelEntry = z.strictObject({
  contextWindow: z.int().positive().optional(),
  maxOutputTokens: z.int().positive().optional(),
  /** Whether it can be shown pictures. The word of a server that says it by itself counts before this. */
  seesPictures: z.boolean().optional(),
  /**
   * Whether its server goes on from an answer that was begun for the model (decision record 0011, "After a cut answer"). Only for a
   * server of the owner's that speaks OpenAI's older interface, and there it counts before what monad knows of a llama.cpp.
   */
  continuesAnswers: z.boolean().optional(),
  /** Passed to the provider as they are; openai-compatible puts them in the request body. */
  providerOptions: z.record(z.string(), z.json()).superRefine((options, ctx) => {
    for (const name of Object.keys(options).filter(isOwnField)) {
      const why = optionName(name).startsWith("max") ? "use the model's maxOutputTokens" : "monad sets this itself";
      ctx.addIssue({ code: "custom", path: [name], params: { why } });
    }
  }).optional(),
});
/** What a request to Ollama has for the size of the text and the length of the answer. Another server can have a use for them. */
const OLLAMA_SIZES: Record<string, string> = { numctx: "use the model's contextWindow", numpredict: "use the model's maxOutputTokens" };
const LoopEntry = z.strictObject({
  maxSteps: z.int().min(1).max(1000).optional(),
  wallClockMs: z.int().min(1000).max(2 ** 31 - 1).optional(), // The most a timer takes.
});
/** Strict, so a misspelled setting is an error and not a silent default. */
const ProvidersFileSchema = z.strictObject({
  providers: z.record(z.string(), ProviderEntry).superRefine((providers, ctx) => {
    for (const name of Object.keys(providers).filter((each) => !isProviderName(each))) {
      const why = "a provider's name has 1 to 32 small letters, digits and -, and no key in it";
      ctx.addIssue({ code: "custom", path: [name], params: { why } });
    }
  }).optional(),
  /** By "<provider>/<model>". */
  models: z.record(z.string(), ModelEntry).superRefine((models, ctx) => {
    for (const [id, { providerOptions = {} }] of Object.entries(models).filter(([id]) => id.startsWith(`${OLLAMA}/`))) {
      for (const name of Object.keys(providerOptions).filter((each) => Object.hasOwn(OLLAMA_SIZES, optionName(each)))) {
        ctx.addIssue({ code: "custom", path: [id, "providerOptions", name], params: { why: OLLAMA_SIZES[optionName(name)] } });
      }
    }
  }).optional(),
  loop: LoopEntry.optional(),
  /** Judged alias by alias in mixed.ts: a mistake there never stops an ordinary session. */
  mixedModels: z.unknown().optional(),
});
export type ProvidersConfig = z.infer<typeof ProvidersFileSchema>;
/** The names an error may quote. Any other was typed by the user, who may have put a key there. */
const SETTINGS = [ProvidersFileSchema, ProviderEntry, ModelEntry, LoopEntry].flatMap(({ shape }) => Object.keys(shape));
const QUOTABLE = new Set<PropertyKey>([...NATIVE_PROVIDERS, OLLAMA, ...SETTINGS]);

export const providersPath = (env: Env) => join(monadStateDir(env), "providers.json");

/**
 * providers.json, or nothing when there is none. It decides where requests and keys go, so one that another
 * user could have written is refused, and so is one with a key that another user can read. What is judged is
 * the open file. No error quotes the content.
 */
export const loadProvidersConfig = (env: Env, fstat?: typeof fstatSync): ProvidersConfig => readProviders(env, fstat).config;

function readProviders(env: Env, fstat: typeof fstatSync = fstatSync): { config: ProvidersConfig; text: string } {
  const path = providersPath(env);
  if (!existsSync(path)) {
    return { config: {}, text: "{}\n" };
  }
  const fd = openSync(path, "r");
  try {
    const mode = checkOwnFile(fd, path, "monad native", fstat);
    const posix = process.platform !== "win32"; // win32 has no mode bits: the user profile is the boundary.
    const text = readFileSync(fd, "utf8");
    const config = parseProviders(text, path);
    if (posix && (mode & 0o077) !== 0 && Object.values(config.providers ?? {}).some((entry) => entry?.apiKey)) {
      throw new Error(`${path} holds API keys and is readable by other users; run chmod 600 ${path}`);
    }
    return { config, text };
  } finally {
    closeSync(fd);
  }
}

function parseProviders(text: string, path: string): ProvidersConfig {
  const { data, error } = ProvidersFileSchema.safeParse(parseJson(text, path));
  if (error) {
    const quotable = (name: PropertyKey) =>
      QUOTABLE.has(name) || isOwnField(name) || (typeof name === "string" && Object.hasOwn(OLLAMA_SIZES, optionName(name)));
    const where = (at: PropertyKey[]) => at.map((name) => (quotable(name) ? name : "<name>")).join(".");
    const why = (issue: (typeof error.issues)[number]) => (issue.code === "custom" && issue.params?.why) || issue.code;
    const issues = error.issues.map((issue) => `${where(issue.path) || "the top level"} (${why(issue)})`);
    throw new Error(`${path} has settings monad does not understand: ${issues.join(", ")}`);
  }
  return data;
}

/**
 * Puts another text in the place of providers.json, in one step and for this user alone. `change` gets the text and the
 * settings of this very moment, since somebody can have an editor open, and is to leave alone what it does not mean
 * (json-edit.ts). Throws, and the old file stays, where that is one that monad does not read, or the new text would be.
 */
export function changeProviders(env: Env, change: (text: string, config: ProvidersConfig) => string): void {
  const path = providersPath(env);
  mkdirSync(monadStateDir(env), { recursive: true, mode: 0o700 });
  // Somebody can keep the file elsewhere, with a link here. The link stays.
  const isLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
  if (isLink && !existsSync(path)) {
    throw new Error(`${path} is a link to a file that is not there`);
  }
  oneAtATime(`${path}.lock`, () => {
    const { text, config } = readProviders(env);
    const changed = change(text, config);
    parseProviders(changed, path);
    replaceOwnFile(isLink ? realpathSync(path) : path, changed);
  });
}

/** Each change takes milliseconds, so a lock of this age was left by a program that is gone. */
const LOCK_COUNTS_MS = 2000;

/** Two commands at the same moment would both begin with the text that is there, and the later one would undo the other. */
function oneAtATime(lock: string, work: () => void): void {
  const start = Date.now();
  const madeAt = () => {
    try {
      return Math.min(statSync(lock).mtimeMs, start);
    } catch {
      return start; // It is gone by now.
    }
  };
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const isOld = Date.now() - madeAt() > LOCK_COUNTS_MS;
      // Windows says EPERM of a file that is just being removed, and of a folder that nobody may write in.
      if (code !== "EEXIST" && (code !== "EPERM" || process.platform !== "win32" || isOld)) {
        throw error;
      }
      if (isOld) {
        rmSync(lock, { force: true });
      } else {
        Bun.sleepSync(5);
      }
    }
  }
  try {
    work();
  } finally {
    try {
      rmSync(lock, { force: true });
    } catch {
      // Windows refuses it while another program has the file open. The work is done, and the lock does not count for long.
    }
  }
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`); // The parser's own message can quote a key.
  }
}

/**
 * Says so when a provider would not send all of a model's options. It quotes no name of the file. A mixed turn and a
 * gateway get OpenAI's older interface, which takes others than `responses`.
 */
export function leftOutOptions(
  provider: NativeSpec["provider"],
  options: Record<string, unknown> = {},
  responses = false,
): string | undefined {
  if (provider !== "anthropic" && provider !== "openai") return undefined; // The options go into the request as they are.
  const takes = Object.keys(SDK_OPTIONS[responses ? "responses" : provider]).filter((name) => !isOwnField(name) && !(name in KEPT_THERE));
  const left = Object.keys(options).filter((name) => !takes.includes(name)).length;
  return left === 0
    ? undefined
    : `the ${provider} provider leaves out ${left} of its model's providerOptions: it takes only ${takes.join(", ")}`;
}

/** What the owner should know of providers.json when monadd starts: a phone's list of models gives no reason. */
export function providersNotes(env: Env): string[] {
  let config: ProvidersConfig;
  try {
    config = loadProvidersConfig(env);
  } catch (error) {
    return [`${(error as Error).message}. Until it is corrected no native session starts, and a phone is offered no native model.`];
  }
  const notes = Object.entries(config.models ?? {}).flatMap(([id, { providerOptions }]) => {
    const provider = NativeProviderSchema.safeParse(id.split("/", 1)[0]).data;
    const responses = provider === "openai" && isOwnAddress(provider, baseUrlOf(provider, config, env));
    return (provider && leftOutOptions(provider, providerOptions, responses)) ?? [];
  });
  return [...new Set(notes)].map((note) => `${providersPath(env)}: ${note}`);
}

/** Why nothing runs: a sentence for a phone, and for the person at the computer the words with the path. */
interface Wrong {
  hint: string;
  detail: string;
}

/** What stands behind the name of a provider as providers.json and the environment are now (decision record 0017). */
export interface ProviderPlace {
  id: string;
  /** The company, where requests go to its own address. A gateway behind its name is not the company. */
  company?: string;
  /** Where its requests go. For this computer alone, never for a phone. */
  baseURL: string;
  /** Whether that is the address that a model server has by itself, which needs nothing in the file. */
  builtIn?: true;
  /** Which one has to answer there, where that is no Ollama: any other program is a stranger on its port. */
  kind?: ServerKind;
  /** Whether that is on this computer (isHereUrl). */
  here: boolean;
  /** Whether each request costs money: one with a real key, or a company at its own address, unless the entry says otherwise. */
  paid: boolean;
  /** Whether a real key goes there. A word like "ollama" is none. */
  keyed: boolean;
}

/** What monad's own loop can run on this computer, for the list of harnesses (decision record 0016). */
export interface NativeSetup {
  /** The models that providers.json names and a session can run on. Of one whose size it does not say nothing is known here. */
  models: Array<{
    id: string;
    model: string;
    holdsLittle?: true;
    onlyTalks?: true;
    /** Where its server says what it holds. */
    forClaude?: SizeForClaude;
    /** Absent where nobody says it. */
    seesPictures?: boolean;
  }>;
  /** The providers of those that none can run on: the key and the address are the provider's, so all have one reason. */
  unready?: Array<{ provider: string; wrong: Wrong }>;
  /** The servers that were asked for their models, but for one that nobody uses and that is not there; `look` is what came. */
  servers?: Array<{ provider: string; look: ServerLook | undefined }>;
  /** Of all of these, those that have an address. */
  providers?: ProviderPlace[];
  /** What is wrong with the file: it names no model, or one by a key or in no way that monad knows, or it cannot be used. */
  wrong?: Wrong;
}

/** What is known beside providers.json, and makes the list of models without it (decision record 0017). */
export interface Found {
  /** What was last seen of a server that monad may ask for its models; undefined until a first look has ended. */
  look: (server: ProviderPlace) => ServerLook | undefined;
  /** What the sessions that are not closed run on, and the providers that they agreed to. */
  used: () => { backends: string[]; providers: string[] };
}

/**
 * What a key looks like in the name of a model, at its start or behind anything but a letter or a digit. Names of models
 * begin with some of these too (sk-telecom, SK-hynix-7b, xai-org, pplx-70b-online), so behind the prefix there has to be
 * a piece that is no word: 12 letters and digits mixed, or 20 letters. The login of an address counts as well.
 */
const KEYS = [
  /(?:^|[^a-z\d])(?:c?sk-|sk_live_|gsk_|xai-|hf_|ghp_|github_pat_|nvapi-|pplx-)[\w-]*?(?:(?=[a-z]*\d)[a-z\d]{12}|[a-z\d]{20})/i,
  /(?:^|[^A-Za-z\d])(?:AIza[\w-]{30}|eyJ[\w-]+\.[\w-]+\.)/,
  /key=.|api[-_]?key:.|bearer[\s:]+.|:\/\/[^/\s]*@/i,
];
/** A configured key that is shorter is in many a name, and none of a vendor. */
const SHORTEST_KEY = 8;

/** Whether what somebody typed as a name has a key in it: one that is `configured`, or what looks like one. */
export function looksLikeKey(typed: string, configured: string[]): boolean {
  const name = decoded(decoded(typed));
  const long = configured.filter((key) => key.length >= SHORTEST_KEY);
  return KEYS.some((key) => key.test(name)) || long.some((key) => typed.includes(key) || name.includes(key));
}

/** What percent encoding stands for, and no character that nobody sees. */
function decoded(text: string): string {
  const plain = text.replace(/(?:%[\da-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString());
  return withoutIgnorable(plain);
}

/**
 * The native backends a phone may start a session with (decision record 0014): each model that providers.json
 * names, by an id without a base URL, so the requests go where the file says. A phone never names an address. A
 * session's own start says whether one can run: it needs a base URL or a key, here or in the environment.
 *
 * Whatever is typed in the place of a name can be a key, an address or a path. So of a model that cannot run only its
 * provider is said, and its name only to the person at the computer. One that can run keeps its name, a path too, since
 * some servers call a model by its file, but not one that looks like a key: that is counted, like a name that is none.
 *
 * `more` are ids that count as if the file named their models. With `found` the models that a server has are there without
 * the file. One that the file names too is there once, as the file names it.
 */
export function nativeSetup(env: Env, more: string[] = [], found?: Found): NativeSetup {
  const path = providersPath(env);
  const look = "On the computer run: monad harness";
  let config: ProvidersConfig;
  try {
    config = loadProvidersConfig(env);
  } catch (error) {
    return { models: [], wrong: { hint: `monad cannot read its providers.json. ${look}`, detail: (error as Error).message } };
  }
  const named = [...new Set([...Object.keys(config.models ?? {}), ...more.map((id) => id.replace(/^native:/, ""))])];
  const configured = secretKeys(config, env);
  const { servers, barred } = found ? foundServers(config, env, found) : { servers: [], barred: [] };
  const inFile = new Set(named.map(oneName));
  const seenAt = new Map(servers.map(({ place, look }) => [place.id, look]));
  /** What each is, by a server's own word. */
  const said = new Map<string, ServerModel>(
    servers.flatMap(({ place, look }) => (look && "models" in look ? look.models.map((model) => [oneName(`${place.id}/${model.name}`), model] as const) : [])),
  );
  /** The one model of a llama.cpp answers for whatever name the file has. */
  const alone = new Map(servers.flatMap(({ place, look }) => (look?.is === "llama-cpp" && !look.router && look.models.length === 1 ? [[place.id, look.models[0] as ServerModel] as const] : [])));
  const names = [
    ...named,
    ...servers.flatMap(({ place, has }) =>
      has
        .map((model) => `${place.id}/${model}`)
        .filter((name) => !inFile.has(oneName(name)) && parseBackendId(`native:${name}`) && !looksLikeKey(name, configured)),
    ),
  ];
  const models: NativeSetup["models"] = [];
  const cannotRun = new Map<string, { names: string[]; why: string }>();
  const places = new Map<string, ProviderPlace | undefined>(servers.map(({ place }) => [place.id, place]));
  let [unknown, keys] = [0, 0];
  for (const name of names) {
    const id = `native:${name}`;
    const spec = parseBackendId(id);
    if (spec?.kind !== "native" || spec.baseURL !== undefined) {
      unknown += 1;
    } else if ([spec.provider, spec.model].some((typed) => looksLikeKey(typed, configured))) {
      keys += 1;
    } else {
      places.set(spec.provider, placeOf(spec.provider, config, env));
      try {
        buildNativeModel(spec, config, env, { idBaseUrl: "loopback-or-configured" });
        const own = config.models?.[name] ?? {};
        const { contextWindow = DEFAULT_CONTEXT_WINDOW } = own;
        const seen = said.get(oneName(name)) ?? alone.get(spec.provider);
        const { context = contextWindow, fits, seesPictures = own.seesPictures } = seen ?? {};
        const holdsLittle = Math.min(contextWindow, context) < LITTLE_TEXT;
        const server = seenAt.get(spec.provider);
        const forClaude = seen && server && !("loading" in server && server.loading) ? sizeForClaude(server.is, seen, own) : undefined;
        const can = { ...(fits === "no-tools" ? { onlyTalks: true as const } : {}), ...(seesPictures === undefined ? {} : { seesPictures }) };
        models.push({ id, model: spec.model, ...(holdsLittle ? { holdsLittle } : {}), ...can, ...(forClaude && { forClaude }) });
      } catch (error) {
        const { names: others = [], why = (error as Error).message } = cannotRun.get(spec.provider) ?? {};
        cannotRun.set(spec.provider, { names: [...others, name], why });
      }
    }
  }
  const unready = [...cannotRun].map(([provider, { names, why }]) => ({
    provider,
    wrong: {
      hint: `${names.length === 1 ? `A model of ${provider} is` : `${names.length} models of ${provider} are`} not set up for monad. ${look}`,
      detail: `${names.join(", ")} cannot run: ${why}`,
    },
  }));
  const form =
    '"<provider>/<model>", without an address. The provider is anthropic, openai, openrouter, ollama, lm-studio, llama-cpp or vllm, or the name of an entry with a "baseURL" under "providers", in small letters, digits and -';
  const under = `of the names under "models" in ${path}`;
  const [looks, it] = keys === 1 ? ["looks", "it"] : ["look", "them"];
  const details = [
    ...(unknown > 0 ? [`${unknown} ${under} cannot be used. A name is ${form}`] : []),
    ...(keys > 0
      ? [`${keys} ${under} ${looks} like an API key, so monad neither offers nor prints ${it}. A key goes under "providers", as "apiKey"`]
      : []),
  ];
  const wrong =
    names.length === 0 && servers.length === 0
      ? {
          hint: "No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic",
          detail: [
            "no model was found for monad's own loop. Start Ollama, LM Studio, llama.cpp's server or vLLM on this computer, or run: monad model add anthropic, openai or openrouter, or for a server of yours: monad model add <name> --url <address>",
            ...barred,
          ].join(". "),
        }
      : details.length > 0
        ? { hint: `providers.json names a model in a way that monad does not know. ${look}`, detail: details.join(". ") }
        : undefined;
  const providers = [...places.values()].filter((place) => place !== undefined);
  return {
    models,
    ...(unready.length > 0 ? { unready } : {}),
    ...(servers.length > 0 ? { servers: servers.map(({ place, look }) => ({ provider: place.id, look })) } : {}),
    ...(providers.length > 0 ? { providers } : {}),
    ...(wrong ? { wrong } : {}),
  };
}

/** One text for all the names "<provider>/<model>" of one model of a server. */
function oneName(name: string): string {
  const [provider = "", model = ""] = name.split(/\/(.*)/s);
  return `${provider}/${wholeName(model)}`;
}

/**
 * The servers that monad asks for their models: those that it looks for on this computer, and every one that the file names and
 * that wants no key. No company, and not `openai-compatible`, whose models are those of the file. With each what it has for the list. While
 * it does not say what it has, that is what the sessions run on, so that none of them loses its entry without a reason.
 */
function foundServers(config: ProvidersConfig, env: Env, { look, used }: Found) {
  const { backends, providers } = used();
  const ids = [...new Set([OLLAMA, ...FOUND_HERE, ...Object.keys(config.providers ?? {})])].filter((id) => !isCompany(id) && id !== "openai-compatible");
  const places = ids.flatMap((id) => placeOf(id, config, env) ?? []);
  const portsInFile = new Set(places.filter(({ builtIn, here }) => here && !builtIn).map(({ baseURL }) => new URL(baseURL).port));
  /** Why nobody is asked where any program can be. For the person at the computer alone. */
  const barred: string[] = [];
  const servers = places.filter(({ keyed }) => !keyed).flatMap((place) => {
    const { id, kind } = place;
    const prefix = `native:${id}/`;
    const inUse = backends.filter((backend) => backend.startsWith(prefix)).map((backend) => backend.slice(prefix.length));
    // Nobody is told of a server that is not on a computer where nobody asked for one.
    const isKnown =
      Object.hasOwn(config.providers ?? {}, id) ||
      Object.keys(config.models ?? {}).some((name) => name.startsWith(`${id}/`)) ||
      inUse.length > 0 ||
      providers.includes(id);
    if (kind && !isKnown && portsInFile.has(new URL(place.baseURL).port)) {
      return []; // The owner has a name for the one on this port, and its models are under that.
    }
    const seen = look(place);
    // Only a name that says what is there has to be that. What else answers under another name has the models of the file.
    const isAway = !seen || (!("models" in seen) && !(seen.is === "other" && id !== OLLAMA && !kind)) || ("loading" in seen && seen.loading);
    const has = isAway
      ? inUse
      : "models" in seen
        ? seen.models.filter(({ fits }) => fits === "yes" || fits === "no-tools").map(({ name }) => name)
        : [];
    // On a port of any developer's a proxy is no sign of a model server.
    const isThere = seen !== undefined && ("models" in seen || seen.is === "old" || seen.is === "locked" || (seen.is === "barred" && !kind));
    if (kind && seen?.is === "barred") {
      barred.push(`A program listens where ${SERVER_NAMES[kind]} is by itself, and monad could not ask it what it is: ${seen.why}`);
    }
    return isKnown || isThere || seen === undefined ? [{ place, look: seen, has }] : [];
  });
  return { servers, barred };
}

/** A server on this computer takes or refuses a connection at once; Windows tries for 2 s before it says so. */
const CONNECT_LIMIT_MS = 5000;
const SILENCE = new Error("no answer");

/**
 * What becomes of a connection to a base URL, which is closed at once. Nothing is sent: no key and no question for a model,
 * and no proxy of the environment comes between, as with a request.
 */
export async function knock(baseURL: string, signal?: AbortSignal): Promise<"open" | "shut" | "silent"> {
  const { hostname, port, protocol } = new URL(baseURL);
  // A server can be on one of the two addresses of localhost alone.
  const hosts = hostname === "localhost" ? ["127.0.0.1", "::1"] : [hostname.replace(/^\[|\]$/g, "")];
  const tries = hosts.map(
    (host) =>
      new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host, port: Number(port) || (protocol === "https:" ? 443 : 80) });
        const limit = setTimeout(() => socket.destroy(SILENCE), CONNECT_LIMIT_MS);
        signal?.addEventListener("abort", () => socket.destroy(), { once: true });
        socket.once("connect", () => {
          resolve();
          socket.destroy();
        });
        socket.once("error", reject);
        socket.once("close", () => {
          clearTimeout(limit);
          reject(new Error("closed"));
        });
      }),
  );
  return await Promise.any(tries).then(
    () => "open",
    ({ errors }: AggregateError) => (errors.includes(SILENCE) ? "silent" : "shut"),
  );
}

/** Whether a program listens at a base URL on this computer. */
export const isListening = async (baseURL: string): Promise<boolean> => (await knock(baseURL)) === "open";

/** Whether the environment has a proxy for such an address. One that it is to pass by counts all the same. */
export function goesThroughProxy(baseURL: string): boolean {
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY } = process.env;
  return Boolean(baseURL.startsWith("https:") ? https_proxy || HTTPS_PROXY : http_proxy || HTTP_PROXY);
}

/** Whether whoever takes a connection to it is the server itself. A proxy gets no request for this computer (refuseProxy). */
export const isDirect = (baseURL: string) => isHereUrl(baseURL) || !goesThroughProxy(baseURL);

/**
 * Ends the wait for a computer that is asleep, which neither takes a connection nor refuses one. Any other trouble is for
 * the request to say. Behind a proxy the way past it can be shut, and there the proxy says what it cannot reach.
 */
async function refuseSilence(baseURL: string, signal: AbortSignal): Promise<void> {
  if (!goesThroughProxy(baseURL) && (await knock(baseURL, signal)) === "silent") {
    const message = `no connection within ${CONNECT_LIMIT_MS / 1000} s`;
    throw new APICallError({ message, url: baseURL, requestBodyValues: {} });
  }
}

const entryOf = (provider: string, { providers = {} }: ProvidersConfig) =>
  Object.hasOwn(providers, provider) ? providers[provider] : undefined;

/**
 * Where an Ollama listens that nobody told otherwise, on this computer alone. MONAD_OLLAMA_PORT is for tests, which must not
 * ask the one of whoever runs them.
 */
const ollamaAddress = ({ MONAD_OLLAMA_PORT: port }: Env) => `http://127.0.0.1:${portOf(port) ?? 11434}/`;

/** The address that an Ollama's own interface is under. People write it with the end that its other interface has. */
export const ollamaRoot = (baseURL: string) => baseURL.replace(/\/v1\/?$/, "/");

/** Where a provider's key goes; undefined for a name that monad does not know and that has no address in the file. */
export function baseUrlOf(provider: string, config: ProvidersConfig, env: Env): string | undefined {
  const configured = entryOf(provider, config)?.baseURL;
  if (provider === OLLAMA) {
    return configured === undefined ? ollamaAddress(env) : ollamaRoot(configured);
  }
  return configured ?? (isCompany(provider) ? COMPANIES[provider].baseURL : foundAt(provider, config, env));
}

/** Where monad looks for a server by itself. A name with a key in the file has no such address: no key goes to a stranger. */
const foundAt = (provider: string, config: ProvidersConfig, env: Env): string | undefined =>
  isFoundHere(provider) && entryOf(provider, config)?.baseURL === undefined && entryOf(provider, config)?.apiKey === undefined
    ? addressHere(provider, env)
    : undefined;

/**
 * What stands behind the name of a provider at this moment. Undefined where it has no address, or the file cannot be used.
 * Read in one go, so that all of it is of one file.
 */
export function providerPlace(id: string, env: Env): ProviderPlace | undefined {
  try {
    return placeOf(id, loadProvidersConfig(env), env);
  } catch {
    return undefined;
  }
}

/**
 * Stands for the server of a provider without saying where it is (decision record 0017): the same one with or without a
 * slash at its end, and another one with another protocol, host, port or path. There are few addresses in a home, so
 * whoever sees a plain hash could try them all: `secret` is this monadd's own. A company's own address is public, and so are
 * those that model servers have by themselves. Their marks are fixed: they stay the same with another secret, and the engine can tell
 * them from every address of the settings.
 */
export function addressMark({ id, company, builtIn, baseURL }: Pick<ProviderPlace, "id" | "company" | "builtIn" | "baseURL">, secret: string): string {
  if (company !== undefined || builtIn) {
    return builtIn ? hereMark(id as HereProvider) : COMPANY_MARK;
  }
  return createHmac("sha256", secret).update(`provider:${withoutSlash(baseURL)}`).digest("hex").slice(0, 16);
}

const withoutSlash = (baseURL: string) => baseURL.replace(/\/$/, "");

function placeOf(id: string, config: ProvidersConfig, env: Env): ProviderPlace | undefined {
  const baseURL = baseUrlOf(id, config, env);
  if (baseURL === undefined) {
    return undefined;
  }
  const kind = isFoundHere(id) && foundAt(id, config, env) !== undefined ? kindHere(id) : undefined;
  const builtIn = kind !== undefined || (id === OLLAMA && baseURL === ollamaAddress(env));
  const company = isCompany(id) && isOwnAddress(id, baseURL) ? COMPANIES[id].name : undefined;
  const [key] = keysOf(id, config, env);
  const keyed = key !== undefined && !isPlaceholder(key);
  const paid = entryOf(id, config)?.paid ?? (keyed || company !== undefined);
  return { id, ...(company === undefined ? {} : { company }), baseURL, ...(builtIn ? { builtIn } : {}), ...(kind ? { kind } : {}), here: isHereUrl(baseURL), paid, keyed };
}

/** Whether requests go to the company itself. A gateway behind its name may know nothing of what is new there. */
export const isOwnAddress = (provider: string, baseURL: string | undefined) =>
  isCompany(provider) && baseURL !== undefined && withoutSlash(baseURL) === COMPANIES[provider].baseURL;

/** A provider's configured keys, the one to use first: the environment wins over the file. */
function keysOf(provider: string, config: ProvidersConfig, env: Env): string[] {
  const variable = Object.hasOwn(PROVIDER_KEY_VARIABLES, provider) ? PROVIDER_KEY_VARIABLES[provider as NativeProvider] : undefined;
  const keys = [variable && env[variable], entryOf(provider, config)?.apiKey];
  return keys.map((key) => key?.trim() ?? "").filter((key) => key !== "");
}

/** Those that monad knows, whose key can be in the environment alone, and every other one in the file. */
const providersOf = ({ providers = {} }: ProvidersConfig) => [...new Set([...NATIVE_PROVIDERS, ...Object.keys(providers)])];

/** Every key configured for any provider: what must never be logged or reach a tool. */
export const configuredKeys = (config: ProvidersConfig, env: Env): string[] =>
  providersOf(config).flatMap((name) => keysOf(name, config, env));

/**
 * A server on this computer that wants no key is often given an ordinary word for one ("ollama", "EMPTY",
 * "not-needed"): letters in one case, under 16 with their separators. Anything else is a key.
 */
const isPlaceholder = (key: string) =>
  key.length < 16 && !key.startsWith("sk-") && key.split(/[-_ ]/).every((word) => /^(\p{Lu}?\p{Ll}*|\p{Lu}+)$/u.test(word));

/**
 * The configured keys that no text of a mixed turn may hold. A placeholder protects nothing, and as a secret it would
 * block or black out ordinary text; a key that goes to another machine is never taken for one, whatever it looks like.
 */
export const secretKeys = (config: ProvidersConfig, env: Env): string[] =>
  providersOf(config).flatMap((name) => {
    const address = baseUrlOf(name, config, env);
    const local = address === undefined || isLoopbackUrl(address);
    return keysOf(name, config, env).filter((key) => !(local && isPlaceholder(key)));
  });

/**
 * Why monadd may not use the base URL an id names, or undefined when it may. Any client can send an id, and
 * none may pick the host that gets the user's code.
 */
export function idBaseUrlRefusal(spec: NativeSpec, env: Env, config = loadProvidersConfig(env)): string | undefined {
  const configured = config.providers?.["openai-compatible"]?.baseURL;
  return spec.baseURL === undefined || isLoopbackUrl(spec.baseURL) || spec.baseURL === configured
    ? undefined
    : `monadd sends native requests only to a loopback base URL or to providers["openai-compatible"].baseURL in ${providersPath(env)}`;
}

export interface NativeModel {
  model: Exclude<LanguageModel, string>;
  /** What keepThinking knows, at a company's own address. Beside the model, because a wrapper around that would lose it. */
  thinking: Thinking | undefined;
  settings: {
    contextWindow: number;
    maxOutputTokens: number;
    /** The same if an Ollama were asked for all that the model holds, where that is more. */
    whole?: { size: number; contextWindow: number; maxOutputTokens: number };
    providerOptions: NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;
    /** Its server says that it has no tools. */
    onlyTalks?: boolean;
    /** Whether it gets the pictures of the chat. Undefined where nobody says it, and then it gets none. */
    seesPictures?: boolean;
    /** Whether its server is known to go on from an answer that was begun for the model. */
    continuesAnswers?: boolean;
  };
  /**
   * What has to be so before a chat goes to a server of the owner's, asked before each turn. It has nothing of the chat and
   * goes past the model's `fetch`. Gives the settings that then hold, and throws why the server gets no chat. `model` asks the
   * same again before every further request of the turn.
   */
  look?: (signal: AbortSignal, how?: Looking) => Promise<NativeModel["settings"]>;
  /** Which of the servers that monad knows the last look found; undefined before one, and of any other. */
  server?: () => ServerKind | typeof OLLAMA | undefined;
  /** Whether the server's chat template may take no two calls at once (callsApart in history.ts). */
  oneCallEach: boolean;
  baseURL: string;
}

export interface Looking {
  fetch?: typeof globalThis.fetch;
  /** Whether the session works on files, for which a model that only talks is no use. */
  isForFiles?: boolean;
}

/**
 * Bun gives up on a silent server after 300 s; the loop has its own limits. No key follows a redirect. Every call
 * has a connection of its own: on one kept from an earlier call, Bun 1.3.10 sends the POST again by itself when it
 * drops before the answer is whole, and the text would go to the model twice without a word.
 */
export const nativeProviderFetch = ((url: string, init?: RequestInit) =>
  fetch(url, { ...init, redirect: "error", timeout: false, keepalive: false } as RequestInit)) as typeof fetch;

/** Without it Claude is paid the whole chat in full at every step. */
const CACHE = { type: "ephemeral" };
/** What a company's own address gets unless the owner's providerOptions say otherwise (decision record 0011). */
const OWN_OPTIONS: Record<Company, (model: string) => Record<string, unknown>> = {
  /** Every request has the whole chat, so nothing has to stay at OpenAI for the next one. */
  openai: () => ({ store: false }),
  anthropic: () => ({ cacheControl: CACHE }),
  /** The models of the others keep what they have read without a mark, or cannot. */
  openrouter: (model) => (model.startsWith("anthropic/") ? { cache_control: CACHE } : {}),
};

/** Throws where monad never sends this key, or no key at all. */
export function refuseKey(provider: string, apiKey: string, baseURL: string): void {
  if (/^sk-ant-oat|^eyJ[\w-]*\.[\w-]*\.[\w-]*$/.test(apiKey)) {
    throw new Error(
      "this looks like a Claude or ChatGPT subscription token; the native loop takes API keys only. Subscriptions are reached through the vendor's own agent (monad run without --backend).",
    );
  }
  if (isOpenToRead(baseURL)) {
    throw new Error(
      `refusing to send the native:${provider} API key over plain http to ${baseURL}; use https or a loopback address`,
    );
  }
}

/**
 * What a key found at an address the last time: a server that monad knows, or a gateway, which has none of the pages that monad asks
 * for and answered a chat to its end. Each question to a gateway takes a while, so it is asked no more until a chat fails there.
 */
export const behindKeys = new Map<string, "known" | "gateway">();
/** Whether an answer with this status is about the moment, and not about the page. */
const isNotNow = (status: number) => [408, 425, 429].includes(status) || status > 501;

/** Whether what goes there leaves this computer with nothing that hides it. */
export const isOpenToRead = (baseURL: string) => baseURL.startsWith("http:") && !isLoopbackUrl(baseURL);

/**
 * The model an id names. A key goes only to the base URL it is configured for, and never in the clear. `oneCall` is for
 * a mixed turn, which has no tools and nothing before or after it: it asks as a gateway is asked. `usualSize` is what an Ollama and
 * an LM Studio are asked for where the file says nothing, and never more than the model holds. `counts` keeps what an LM Studio has
 * counted, by its address and key, for whoever makes the model anew for each request of a chat. `fetchCount` is for its questions that only
 * count a text, which `fetch` gets where it is absent.
 */
export function buildNativeModel(
  spec: NativeSpec,
  config: ProvidersConfig,
  env: Env,
  options: { idBaseUrl: "any" | "loopback-or-configured"; fetch?: typeof fetch; fetchCount?: typeof fetch; oneCall?: boolean; usualSize?: number; counts?: Map<string, ChatCount> },
): NativeModel {
  const { provider } = spec;
  const path = providersPath(env);
  /** Whose own interface it speaks. All others speak the one that is OpenAI's older one, whoever they are. */
  const dialect = provider === "anthropic" || provider === "openai" || provider === OLLAMA ? provider : "local";
  /** The one that has to be at the address, where monad looks for it by itself. */
  const kind = isFoundHere(provider) && foundAt(provider, config, env) !== undefined ? kindHere(provider) : undefined;
  /** A server of the owner's under a name that says nothing of it: it can be any that monad knows. */
  const isUnknown = !isCompany(provider) && provider !== OLLAMA && provider !== "openai-compatible";
  const configured = baseUrlOf(provider, config, env);
  const baseURL = spec.baseURL ?? configured;
  const apiKey = baseURL === configured ? keysOf(provider, config, env)[0] : undefined;
  const refusal = options.idBaseUrl === "any" ? undefined : idBaseUrlRefusal(spec, env, config);
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  if (baseURL === undefined) {
    const set = `set providers["${provider}"].baseURL in ${path}`;
    throw new Error(
      `native:${provider} needs a base URL: ${
        provider === "openai-compatible"
          ? `append @http://host:port/v1 to the backend id or ${set}`
          : `${set}. Only anthropic, openai, openrouter, ollama, lm-studio, llama-cpp and vllm have one of their own`
      }`,
    );
  }
  refuseProxy(baseURL);
  if (apiKey === undefined && isCompany(provider)) {
    throw new Error(
      `native:${provider} needs an API key: set ${PROVIDER_KEY_VARIABLES[provider]} in the environment monadd was started from, or run: monad model add ${provider}. The native loop never uses a Claude or ChatGPT subscription.`,
    );
  }
  if (apiKey !== undefined) {
    refuseKey(provider, apiKey, baseURL);
  }
  // Both are always passed, so the SDK reads neither from the environment.
  const common = { apiKey, baseURL, fetch: options.fetch ?? nativeProviderFetch };
  const asCompany = !options.oneCall && isOwnAddress(provider, baseURL);
  const own = asCompany && isCompany(provider) ? OWN_OPTIONS[provider](spec.model) : undefined;
  const asOllama = (id: string) => ollamaModel(id, { ...common, baseURL: ollamaRoot(baseURL) });
  // includeUsage: without it Ollama reports no usage at all.
  const asOthers = (baseURL: string) => createOpenAICompatible({ ...common, baseURL, name: "local", includeUsage: true }).chatModel;
  const models = {
    local: () => asOthers(baseURL),
    anthropic: () => createAnthropic(common).languageModel,
    openai: () => (asCompany ? createOpenAI(common).responses : createOpenAI(common).chat),
    ollama: () => asOllama,
  };
  const usual = isCompany(provider) ? COMPANIES[provider].contextWindow : DEFAULT_CONTEXT_WINDOW;
  const entry = config.models?.[`${provider}/${spec.model}`] ?? {};
  const { contextWindow = usual, ...set } = entry;
  const usualModel = models[dialect]()(spec.model);
  const isOpen = apiKey === undefined || isPlaceholder(apiKey);
  const { usualSize = DEFAULT_CONTEXT_WINDOW } = options;
  const settings = dialect === OLLAMA ? ollamaSettings(entry, usualSize) : {
    contextWindow,
    maxOutputTokens: set.maxOutputTokens ?? Math.min(LONGEST_ANSWER, Math.floor(contextWindow / 2)),
    seesPictures: set.seesPictures,
    continuesAnswers: dialect === "local" && !asCompany ? set.continuesAnswers : undefined,
    providerOptions: { [dialect]: { ...own, ...set.providerOptions, ...(asCompany && provider === "openai" && KEPT_THERE) } },
  };
  // An Ollama passes such a model on whichever interface asks. Under a name that is not looked at, the tag alone says so.
  const isElsewhere = !isOwnAddress(provider, baseURL) && isCloudName(spec.model);
  /** Whether it can be one that monad knows. */
  const isAsked = dialect === OLLAMA || isUnknown;
  const root = ollamaRoot(baseURL);
  /** Another key can see other pages there. */
  const place = `${apiKey} ${root}`;
  const count = options.counts?.get(place) ?? new ChatCount({ ...common, baseURL: root, fetch: options.fetchCount ?? common.fetch });
  options.counts?.set(place, count);
  /** One look. `expected` is what the turn began with: another program in its place gets nothing of the chat. */
  const see = async (signal: AbortSignal, { fetch = nativeProviderFetch, isForFiles }: Looking, expected?: Known): Promise<Seen> => {
    if (isElsewhere) {
      throw elsewhere();
    }
    /** Whether each question had an answer that counts. */
    let isSure = true;
    const asked = async (...request: Parameters<typeof fetch>) => {
      const answer = await fetch(...request);
      isSure &&= !isNotNow(answer.status);
      return answer;
    };
    const server = { ...common, baseURL: root, fetch: asked as typeof fetch, isDirect: isDirect(baseURL) };
    if (dialect !== OLLAMA && !isHereUrl(baseURL) && (isOpen || isKnownKind(server))) {
      await refuseSilence(baseURL, signal);
      signal.throwIfAborted();
    }
    const asAnyOther: Seen = { is: "other", model: usualModel, settings, leave: () => {} };
    if (!isAsked) {
      return asAnyOther;
    }
    // A gateway before a server may let the chat through alone. So what it does not say behind a key is no reason to send it none.
    const isKeyed = !isOpen && expected === undefined;
    const after = (isAnswered: boolean) => {
      const now = behindKeys.get(place); // Another chat can have found out more since this one began.
      if (isAnswered && !now) {
        behindKeys.set(place, "gateway");
      } else if (!isAnswered && now === "gateway") {
        behindKeys.delete(place);
      }
    };
    const asGateway: Seen = { ...asAnyOther, after };
    if (isKeyed && behindKeys.get(place) === "gateway" && !isKnownKind(server)) {
      return asGateway;
    }
    const known = (seen: Seen): Seen => {
      if (!isOpen) {
        behindKeys.set(place, "known");
      }
      return seen;
    };
    const asOneOfThese = async (only = kind): Promise<Seen | undefined> => {
      const isInFile = Object.hasOwn(config.models ?? {}, `${provider}/${spec.model}`);
      const found = await lookForChat({ model: spec.model, only, isInFile, size: entry.contextWindow ?? options.usualSize, isForFiles }, server, signal);
      return found && { is: found.ready.kind, model: asOthers(`${root.replace(/\/$/, "")}/v1`)(spec.model), settings: serverSettings(entry, found.ready), ...found };
    };
    if (kind || (isUnknown && (expected ? expected !== OLLAMA : isKnownKind(server)))) {
      const now = await asOneOfThese(expected === OLLAMA ? undefined : expected);
      if (now) {
        return known(now);
      }
    }
    const orAnyOther = (error: unknown) => {
      if (!isKeyed || signal.aborted || !isSilence(error)) {
        throw error;
      }
      isSure = false;
      return undefined;
    };
    const shown = await lookAtOllama(spec.model, server, signal, { isNamedSo: !isKeyed && (dialect === OLLAMA || expected === OLLAMA), isKeyed }).catch((error) => {
      const isNone = isKeyed ? !(error instanceof UnfitServerError) && !isSilence(error) : dialect !== OLLAMA && isLoadingError(error);
      return isNone && !signal.aborted ? ("other" as const) : orAnyOther(error);
    });
    if (shown === "silent") {
      throw new BusyServerError();
    }
    if (shown === undefined || typeof shown === "string") {
      const now = shown === "other" && isUnknown ? await asOneOfThese().catch(orAnyOther) : undefined;
      if (now) {
        return known(now);
      }
      isSure &&= shown === "other"; // "busy": it said nothing to the first question, and was asked no other.
      if (isKeyed && !isSure && behindKeys.get(place) === "known") {
        throw new BusyServerError(); // It can still be there, and a chat that gets through to it alone could be cut.
      }
      if (!isKeyed || !isSure || !wasOther(server)) { // An Ollama without this model is still an Ollama.
        return { ...asAnyOther, after: () => {} };
      }
      behindKeys.delete(place);
      return asGateway;
    }
    const onlyTalks = shown.capabilities?.includes("tools") === false;
    if (isForFiles && onlyTalks) {
      throw onlyToTalk();
    }
    const seesPictures = shown.capabilities?.includes("vision") ?? entry.seesPictures;
    return known({ is: OLLAMA, model: asOllama(spec.model), settings: { ...ollamaSettings(entry, usualSize, shown.context), onlyTalks, seesPictures }, leave: () => {} });
  };
  const { look, model, server } = lookedAt(usualModel, see, count);
  return {
    ...(asCompany ? keepThinking(usualModel) : { model: isAsked ? model : usualModel, thinking: undefined }),
    settings,
    // A known one on this computer takes a connection or refuses it at once, and has nothing else to be asked. For one call
    // its own limit is short enough.
    ...(isElsewhere || isAsked || (isOpen && !(options.oneCall || isHereUrl(baseURL))) ? { look, server } : {}),
    oneCallEach: dialect === "local" || dialect === OLLAMA,
    baseURL,
  };
}

type Model = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Known = ServerKind | typeof OLLAMA;
/** What a look found. */
interface Seen {
  /** "other": none that monad knows, or one that it does not ask. */
  is: Known | "other";
  /** What speaks to it. */
  model: Model;
  settings: NativeModel["settings"];
  ready?: Ready;
  /** The request is over. Until then the server keeps the model that it was loaded for. */
  leave: () => void;
  /** For one that was asked and is none that monad knows: whether it answered a chat to its end. */
  after?: (isAnswered: boolean) => void;
}

/**
 * The look before a turn, and a model that looks again before every other request of it: each further step, and each that the SDK
 * sends once more. A turn can take an hour, and by then any program can have the port. One that monad does not know is looked at again
 * only after a request that failed: a server that starts again can be another one, or say now what it is.
 */
function lookedAt(
  usual: Model,
  see: (signal: AbortSignal, how: Looking, expected?: Known) => Promise<Seen>,
  count: ChatCount,
): Required<Pick<NativeModel, "model" | "look" | "server">> {
  let began: { seen: Seen; how: Looking; /** For the request right behind it. */ isNew: boolean } | undefined;
  let hasFailed = false;
  const look = async (signal: AbortSignal, how: Looking = {}) => {
    const seen = await see(signal, how);
    seen.leave();
    began = { seen, how, isNew: true };
    hasFailed = false;
    return seen.settings;
  };
  /** For each request. `leave` has to be called when that is over. */
  const before = async (asked: Parameters<Model["doStream"]>[0]) => {
    const signal = asked.abortSignal ?? new AbortController().signal;
    if (began?.seen.after && hasFailed) {
      const { how } = began;
      await patiently(() => look(signal, how));
      if (began.seen.is !== "other") {
        throw new UnfitServerError("answers again only now. Send your message again."); // The turn began without its size.
      }
    }
    if (!began || began.seen.is === "other") {
      return { asked, seen: began?.seen, model: began?.seen.model ?? usual, leave: () => {} };
    }
    const { how, seen: first, isNew } = began;
    began.isNew = false;
    // LM Studio may have unloaded the model since, or loaded another one for another chat.
    const seen = isNew && first.is !== "lm-studio" ? first : await patiently(() => see(signal, how, first.is as Known));
    const { leave, ready } = seen;
    try {
      if (ready?.id !== first.ready?.id || seen.settings.onlyTalks !== first.settings.onlyTalks) {
        throw new UnfitServerError("has another model now than when this answer began. Send your message again, or choose another model.");
      }
      if (ready?.kind !== "lm-studio" || ready.size === undefined) {
        return { asked, seen, model: seen.model, leave };
      }
      const { longest, read } = await count.roomFor(asked, { id: ready.id, size: ready.size }, signal);
      return { asked: { ...asked, maxOutputTokens: longest }, seen, model: seen.model, leave, read };
    } catch (error) {
      leave();
      throw error;
    }
  };
  return {
    look,
    server: () => (began && began.seen.is !== "other" ? began.seen.is : undefined),
    model: {
      specificationVersion: "v4",
      provider: usual.provider,
      modelId: usual.modelId,
      supportedUrls: usual.supportedUrls,
      async doStream(options) {
        const { asked, seen, model, leave, read } = await before(options);
        asked.abortSignal?.addEventListener("abort", leave, { once: true });
        let isAnswered = false;
        const over = () => {
          leave();
          hasFailed = !isAnswered;
          seen?.after?.(isAnswered);
        };
        try {
          const { stream, ...rest } = await model.doStream(asked);
          const whole = () => {
            isAnswered = true;
          };
          return { ...rest, stream: ended(stream.pipeThrough(checked(seen?.ready, read, whole)), over) };
        } catch (error) {
          over();
          throw error;
        }
      },
      async doGenerate(options) {
        const { asked, seen, model, leave, read } = await before(options);
        try {
          const answer = await model.doGenerate(asked);
          const wrong = whatIsWrong({ modelId: answer.response?.modelId, tokens: answer.usage.inputTokens.total }, seen?.ready, read);
          if (wrong) {
            throw wrong;
          }
          return answer;
        } finally {
          leave();
        }
      },
    },
  };
}

/** A server that is busy for a moment is no reason to lose what the turn has done. */
async function patiently<Value>(look: () => Promise<Value>): Promise<Value> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await look();
    } catch (error) {
      if (!(error instanceof BusyServerError) || tries === 3) {
        throw error;
      }
    }
  }
}

/** The same stream, which says when it is over in whichever way. */
function ended<Part>(stream: ReadableStream<Part>, over: () => void): ReadableStream<Part> {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(out) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          out.enqueue(value);
          return;
        }
        out.close();
      } catch (error) {
        out.error(error);
      }
      over();
    },
    async cancel(reason) {
      over();
      await reader.cancel(reason);
    },
  });
}

type StreamPart = Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/**
 * What an answer says of itself that must not be: LM Studio and llama.cpp answer for a model that they do not have now with one that
 * they have, and LM Studio answers a chat that it has cut.
 */
function whatIsWrong({ modelId, tokens }: { modelId?: string; tokens?: number }, ready?: Ready, read?: (tokens: number) => void): Error | undefined {
  if (modelId !== undefined && ready?.answers.includes(modelId) === false) {
    return new UnfitServerError("answered with another model than the one of this chat. Load that one there again, or choose another model.");
  }
  try {
    if (tokens) {
      read?.(tokens); // The SDK can give 0 where nobody counted.
    }
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

/**
 * The parts of an answer up to one that says that it is not to this chat, and that as an error. `whole` hears of an answer that says
 * why it ends: a web page for everything gives an empty one that does not.
 */
function checked(ready: Ready | undefined, read: ((tokens: number) => void) | undefined, whole: () => void): TransformStream<StreamPart, StreamPart> {
  const none = { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined };
  return new TransformStream({
    transform(part, out) {
      const says = part.type === "response-metadata" ? { modelId: part.modelId } : part.type === "finish" ? { tokens: part.usage.inputTokens.total } : {};
      const error = whatIsWrong(says, ready, read);
      if (!error) {
        if (part.type === "finish" && part.finishReason.raw !== undefined) {
          whole();
        }
        out.enqueue(part);
        return;
      }
      out.enqueue({ type: "error", error });
      out.enqueue({ type: "finish", finishReason: { unified: "error", raw: undefined }, usage: { inputTokens: none, outputTokens: { total: undefined, text: undefined, reasoning: undefined } } });
      out.terminate();
    },
  });
}

/**
 * What an Ollama is asked for, and what the loop goes by. The size is the file's, or the usual one, and never more than the
 * model's `maximum`: Ollama would lower it to that without a word. The loop is told nine tenths of it, because its count is
 * an estimate and Ollama refuses a chat that is over. A quarter is the longest answer, so that whole files fit beside it
 * into a small one. The person's own number for that counts up to half of the size.
 */
function ollamaSettings(entry: z.infer<typeof ModelEntry>, usualSize: number, maximum?: number): NativeModel["settings"] {
  const { contextWindow = usualSize, maxOutputTokens, providerOptions } = entry;
  const size = Math.min(contextWindow, maximum ?? contextWindow);
  const shares = (size: number) => ({ contextWindow: Math.floor(size * 0.9), maxOutputTokens: Math.min(maxOutputTokens ?? Math.floor(size / 4), Math.floor(size / 2)) });
  return {
    ...shares(size),
    ...(maximum !== undefined && maximum > size ? { whole: { size: maximum, ...shares(maximum) } } : {}),
    providerOptions: { [OLLAMA]: { ...providerOptions, num_ctx: size } },
  };
}

/**
 * The same for the other servers that monad knows, by the size that each says. The request has the model's own name there,
 * which can be a path. With n_keep a llama.cpp that shifts its text takes the end of a long answer away and never the chat.
 */
function serverSettings({ contextWindow, maxOutputTokens, seesPictures: inFile, continuesAnswers, providerOptions }: z.infer<typeof ModelEntry>, ready: Ready): NativeModel["settings"] {
  const { kind, id, onlyTalks, seesPictures = inFile, size: held = contextWindow ?? DEFAULT_CONTEXT_WINDOW } = ready;
  const size = Math.min(contextWindow ?? held, held);
  return {
    contextWindow: Math.floor(size * 0.9),
    maxOutputTokens: Math.min(maxOutputTokens ?? Math.min(LONGEST_ANSWER, Math.floor(size / 4)), Math.floor(size / 2)),
    providerOptions: { local: { ...providerOptions, model: id, ...(kind === "llama-cpp" ? { n_keep: -1 } : {}) } },
    onlyTalks,
    seesPictures,
    continuesAnswers: continuesAnswers ?? kind === "llama-cpp",
  };
}

/** Where a code can be in an error, and where its words begin. A server may quote what it was sent in any other place. */
const CODE = String.raw`"\w*(?:type|code)":\s*"[^"]*`;
const WORDS = String.raw`(?:^|"(?:message|error|detail)":\s*")`;
/** How providers name an empty account or a spending limit that is reached: codes, and words where there is no code. */
const NO_MONEY = new RegExp(
  `${CODE}(?:billing_error|billing_hard_limit|insufficient_quota|credit_balance|spend_limit|usage_limit_exceeded)|` +
    `${WORDS}(?:your credit balance|billing hard limit|insufficient credits|you have reached your (?:specified )?(?:workspace )?API usage limits|budget limit)`,
  "im",
);
/** How they and the model servers name a chat that is longer than the model takes. The last line has LM Studio's words. */
const LENGTH = [
  "prompt is too long|exceed context limit|exceeds the (?:available )?context|maximum context length",
  "(?:fit in|greater than the|reached|loaded with) context length",
].join("|");
/** LM Studio passes on what the program under it said, as JSON in its own words: before an answer, and in the middle of one. */
const IN_LM_STUDIO = String.raw`Engine protocol predict (?:request returned \d+: \{\\*"error\\*":|stream returned an error: )\{\\*"code\\*":\d+,\\*"message\\*":\\*"`;
const TOO_LONG = new RegExp(
  `${CODE}(?:context_length_exceeded|exceed_context_size|request_too_large)|${WORDS}(?:${IN_LM_STUDIO})?[^"\n\r\u2028\u2029]*?(?:${LENGTH})`,
  "im",
);
/** All chats of a llama.cpp share its room. One alone ends with a shorter answer there, and only several with this. */
const CROWDED = new RegExp(`${WORDS}(?:${IN_LM_STUDIO})?Context size has been exceeded`, "im");
/** How vLLM says that nobody told it, as it was started, how this model writes a call. */
const NO_PARSER = /requires --enable-auto-tool-choice/i;
/** Where such words name the room for the answer too: a short chat gets them when that room is as large as the window. */
const WITH_ANSWER = /(in|for) the (completion|output)|max_(completion_|output_)?tokens/i;
/**
 * The SDK's words for an answer that just ends, as when a server is killed, a llama.cpp's own when it is told to stop, and LM Studio's
 * when somebody takes the model away.
 */
const ENDED_EARLY = new RegExp(
  `${WORDS}(?:Response stream ended without a finish reason|(?:${IN_LM_STUDIO})?server is shutting down|Model unloaded by user|Model (?:is unloaded|does not exist)\\.)`,
  "im",
);
/** How they begin to say that a model does not load: mostly the memory is too small for it. */
const NO_LOAD = "model failed to load|failed to load model|model name=\\S+ failed to load|model requires more system memory|timed out waiting for llama runner";
const NOT_LOADED = new RegExp(`${WORDS}(?:${NO_LOAD})`, "im");
/** The same, and that the program that runs it ended, which a picture can do to it as well. */
const NOT_RUN = new RegExp(`${WORDS}(?:${NO_LOAD}|model runner has|llama runner|an error was encountered while running the model)`, "im");
/**
 * How Ollama says that the model wrote a call that is no JSON, and what that was. It ends the answer in its middle, or is a 500 where the
 * model said nothing before it.
 */
const UNREADABLE = new RegExp(`${WORDS}error parsing tool call`, "im");
/** OpenAI's code for a chat that its rules forbid. Whoever sends one again and again can lose the account. */
const FORBIDDEN = new RegExp(`${CODE}invalid_prompt`, "i");
/** OpenAI's codes for a picture (image_parse_error, invalid_image), and how OpenRouter says that nobody has the model and sees. */
const NAMES_PICTURE = new RegExp(`${CODE}image|support image input`, "i");

const ADDRESS = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>]+/gi;
/** Words that name a place without a scheme: numbers of an address, a host, a port, a path. It may take others for one. */
const PLACE = new RegExp(
  [
    /\b\d{1,3}(?:\.\d{1,3}){3}\b|::[\da-f]|[\da-f]::|(?:\b[\da-f]{1,4}:){4}/,
    /\b[a-z][\w.-]{0,62}:\d{2,5}\b|\bport\W{1,3}\d{2,5}\b|getaddrinfo|ENOTFOUND|EAI_AGAIN|no such host|resolve host|\bhost=/,
    /(?:\b[a-z][a-z\d-]{0,62}\.){2}[a-z]|[a-z\d]\.(?:[a-z]{2}|com|net|org|dev|app|cloud|local|lan|home|internal|corp|test|example)\b/,
    /(?<![\w.<>/-])~?\/(?!v1\/)[\w.]|<\/[\w.-]+\/|\b[a-z]:[\\/]|\\\\\w/,
  ].map(({ source }) => source).join("|"),
  "i",
);

const causeOf = (error: unknown) => (RetryError.isInstance(error) ? error.lastError : error);
/** What the provider behind OpenRouter answered itself, as JSON or in words, is one string there. */
const RAW = /"raw":\s*"((?:[^"\\]|\\.)*)"/g;
/**
 * All that a failure says. An error in the middle of an answer has a body too: the SDK reads it from there. A string
 * keeps the quotes in it escaped, so that no code in what a server quotes counts. Only `RAW` is read like an answer.
 */
const toldBy = (cause: unknown) => {
  const { responseBody, data } = Object(cause) as Partial<APICallError>;
  const said = cause instanceof Error ? [JSON.stringify({ message: cause.message, data }), responseBody] : [JSON.stringify(cause)];
  return said.join("\n").replace(RAW, (_, answer: string) => `\n${answer.replace(/\\(.)/g, "$1")}\n`);
};

/** Whether a model call failed because the chat is longer than the model takes. */
export function isTooLong(error: unknown): boolean {
  const cause = causeOf(error);
  return (Object(cause) as Partial<APICallError>).statusCode === 413 || (TOO_LONG.test(toldBy(cause)) && !isUnreadable(cause));
}

/** Whether a model call ended because the model wrote a call that nobody can read. The next answer to the same request is mostly well. */
export const isUnreadable = (error: unknown): boolean => UNREADABLE.test(toldBy(causeOf(error)));

/** What the person reads of it. */
export const UNREADABLE_CALL = "The model wrote a tool call that cannot be read.";

/** So many answers in a row may break off for that. Where the server says it before an answer, the client itself asks up to twice more each time. */
export const UNREADABLE_TRIES = 2;

/** Whether the server refused a request with a 4xx, whatever for. */
export function isRefused(error: unknown): boolean {
  const { statusCode = 0 } = Object(causeOf(error)) as Partial<APICallError>;
  return statusCode >= 400 && statusCode < 500;
}

/** "sure": the server says that it is for the request. "maybe": it says only that it failed, which it also does when it is in trouble. */
export type Refusal = "sure" | "maybe";

/**
 * Whether a server can have refused a request for what is in it, so that it may take another one of the same chat. The key and what that
 * may do, the money, the moment and a model that is not there are other reasons, and so is all that is no answer of the server's. A local
 * server says 500 of a picture that it cannot read. A company that does is in trouble, unless it names the picture.
 */
export function refusalOf(error: unknown, isCompany: boolean): Refusal | undefined {
  if (isTooLong(error)) {
    return "sure";
  }
  const cause = causeOf(error);
  const said = toldBy(cause);
  // One that comes in the answer itself, behind a success, may have no number.
  const isInAnswer = StreamProviderError.isInstance(cause) || !(cause instanceof Error);
  const status = (Object(cause) as Partial<APICallError>).statusCode ?? (isInAnswer ? 500 : 0);
  const isOther = [NO_MONEY, CROWDED, ENDED_EARLY, NOT_LOADED, FORBIDDEN, UNREADABLE].some((words) => words.test(said));
  if (status < 400 || [401, 402, 403].includes(status) || isNotNow(status) || isOther) {
    return undefined;
  }
  if (NAMES_PICTURE.test(said) || (status < 500 && status !== 404)) {
    return "sure";
  }
  return status === 404 || isCompany ? undefined : "maybe";
}

const wordsOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : `the provider reported: ${JSON.stringify(cause)}`;

/**
 * What a failed turn says. Never a request body, a header, an address or a path: a phone reads it. The caller scrubs it.
 * Where a sentence of monad's stands for the provider's words, those are in providerErrorDetail.
 */
export function providerErrorText(error: unknown, backend: string): string {
  const cause = causeOf(error);
  const { provider: name, model } = parseBackendId(backend) as NativeSpec;
  const { statusCode: status } = Object(cause) as Partial<APICallError>;
  if (APICallError.isInstance(cause) && status === undefined) {
    return `${name} does not answer. It may be off or asleep. Try again later or choose another model.`;
  }
  if (cause instanceof UnfitServerError) {
    return `${name} ${cause.message}`;
  }
  // The SDK gives an answer that breaks before its first words the status of a success, and a cause.
  if (isBroken(cause) || isBroken(Object(cause).cause) || ENDED_EARLY.test(toldBy(cause))) {
    return `${name} stopped in the middle of its answer. Try again later or choose another model.`;
  }
  // Before all others: it can quote what the model wrote.
  if (isUnreadable(cause)) {
    return `${UNREADABLE_CALL} Send the message again, or choose another model.`;
  }
  if (status === 402 || NO_MONEY.test(toldBy(cause))) {
    return `${name} says that there is no money left on this key, or that a spending limit is reached. Add money or raise the limit there, or choose another model.`;
  }
  if (status === 401) {
    return `${name} does not accept the API key, or wants one and has none (HTTP 401). Check it on the computer that monad runs on.`;
  }
  if (status === 403) {
    return `${name} does not allow this request with this API key (HTTP 403). monad's log on the computer has its words.`;
  }
  if (isTooLong(error)) {
    return WITH_ANSWER.test(toldBy(cause))
      ? "This chat and the room that monad keeps for an answer do not fit this model together. Choose a model with more room, or check contextWindow and maxOutputTokens in providers.json on the computer."
      : "This chat no longer fits this model. Choose a model with more room.";
  }
  if (CROWDED.test(toldBy(cause))) {
    return `${name} has no room left for all the chats that it has at once. Try again in a moment or choose another model.`;
  }
  if (NO_PARSER.test(toldBy(cause))) {
    return `${name} was started without tools for this model. Start vLLM there with --enable-auto-tool-choice and a --tool-call-parser, or choose another model.`;
  }
  if (NOT_RUN.test(toldBy(cause))) {
    return `${name} could not run this model. It may need more memory than there is. Try again later or choose another model.`;
  }
  const words = wordsOf(cause).replace(ADDRESS, "[address]");
  // A model can be named like a host or a path, and the phone has its name. Ollama puts its public library before it.
  const rest = words.replaceAll("registry.ollama.ai/", "");
  if (PLACE.test(/[.:/]/.test(model) ? rest.replaceAll(model, "") : rest)) {
    return `A request to ${name} failed${status === undefined ? "" : ` (HTTP ${status})`}. monad's log on the computer has the words.`;
  }
  return words;
}

/** The words of a failure and the server's address, for monadd's log: a turn's text can leave out both. The caller scrubs it. */
export function providerErrorDetail(error: unknown, baseURL: string): string {
  const cause = causeOf(error);
  const { statusCode: status, url } = Object(cause) as Partial<APICallError>;
  // OpenAI's words about a key that it refuses have the beginning and the end of it.
  const words = status === 401 ? "the API key was refused" : wordsOf(cause);
  const how = status === undefined ? (url === undefined ? "" : "no answer, ") : `HTTP ${status}, `;
  return `${words} (${how}${url ?? baseURL})`;
}
