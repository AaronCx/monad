import {
  type MixedDestination,
  MixedDestinationFailed,
  type MixedDestinationResolver,
  MixedRouteUnavailable,
  MixedSessionError,
} from "@aaroncx/engine";
import { isLoopbackUrl, MixedNameSchema, MixedScopeSchema, type MixedUnavailable, parseBackendId } from "@aaroncx/protocol";
import { APICallError } from "ai";
import { z } from "zod";
import { UnfitServerError } from "./ollama.ts";
import {
  baseUrlOf,
  buildNativeModel,
  leftOutOptions,
  loadProvidersConfig,
  looksLikeKey,
  nativeProviderFetch,
  optionName,
  type ProvidersConfig,
  secretKeys,
} from "./provider.ts";

const TURN_TIMEOUT_MS = 120_000;
/** Of a model that providers.json gives no maxOutputTokens. */
const DEFAULT_OUTPUT_TOKENS = 2048;
const ANSWER_LIMIT = 24_000;
const RESPONSE_LIMIT = 1024 * 1024;
/**
 * Provider options that an ordinary session may use, but that bring another model, tools or an earlier conversation
 * into a call. The person confirmed one model, without tools, that sees the previewed text only.
 */
const BEYOND_PREVIEW = new Set([
  "models", "fallbacks", "contextwindowfallbacks", "contentpolicyfallbacks", "route", "preset",
  "mcpservers", "container", "plugins", "websearchoptions",
  "thread", "previousresponseid", "conversation",
]);
type Env = Record<string, string | undefined>;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const AliasSchema = z.union([
  z.string().max(512),
  z.strictObject({ backend: z.string().max(512), scope: MixedScopeSchema }),
]);

/** Named aliases and provider clients are fixed together for this daemon once it first runs a mixed turn. */
export function createMixedResolver(env: Env, request?: typeof fetch, timeoutMs = TURN_TIMEOUT_MS) {
  let destinations: Map<string, MixedDestination | MixedUnavailable> | undefined;
  function configured() {
    if (!destinations) {
      let config: ProvidersConfig;
      try {
        config = loadProvidersConfig(env);
      } catch (error) {
        // It quotes no value of the file. A phone gets a code only.
        throw new MixedSessionError(503, `mixed destination configuration is unavailable: ${(error as Error).message}`);
      }
      destinations = new Map();
      const aliases = z.record(z.string(), z.unknown()).safeParse(config.mixedModels ?? {});
      if (!aliases.success) destinations.set("", { reason: "mixedModels must map names to native models" });
      const keys = secretKeys(config, env);
      const secrets = keys.map((key) => JSON.stringify(key).slice(1, -1));
      const holdsKey = (item: unknown) => secrets.some((key) => JSON.stringify(item).includes(key));
      for (const [alias, value] of Object.entries(aliases.data ?? {})) {
        // Another alias may be available even if this one cannot be used.
        const known = MixedNameSchema.safeParse(alias).success;
        const name = known && !holdsKey(alias) && !looksLikeKey(alias, keys) ? alias : undefined;
        try {
          if (holdsKey([alias, value])) throw new Error("it holds a configured API key");
          if (!known) throw new Error("a name has 1 to 64 letters, digits, - and _, and starts with a letter or a digit");
          destinations.set(alias, buildDestination(alias, value, config, env, request, timeoutMs));
        } catch (error) {
          destinations.set(alias, { name, reason: (error as Error).message.slice(0, 1000) });
        }
      }
    }
    return destinations;
  }
  const resolve: MixedDestinationResolver = Object.assign((name: string) => {
    const target = configured().get(name);
    if (target && "reason" in target) {
      throw new MixedSessionError(503, `selected mixed destination is unavailable: ${target.reason}`);
    }
    return target;
  }, {
    list: () => [...configured().values()].flatMap((target) => "info" in target ? [{ ...target.info }] : []),
  });
  return Object.assign(resolve, {
    /** For the computer only: a reason can name the state directory or an endpoint. */
    unavailable: (): MixedUnavailable[] => [...configured().values()].filter((target) => "reason" in target),
  });
}

/** Throws why the alias cannot be used. */
function buildDestination(
  alias: string,
  value: unknown,
  config: ProvidersConfig,
  env: Env,
  request: typeof fetch | undefined,
  timeoutMs: number,
): MixedDestination {
  const entry = AliasSchema.safeParse(value).data;
  if (entry === undefined) {
    throw new Error("its value must be a native model id, or an object with a backend and a scope");
  }
  const id = typeof entry === "string" ? entry : entry.backend;
  const scope = typeof entry === "string" ? undefined : entry.scope;
  const spec = parseBackendId(id);
  if (spec?.kind !== "native") {
    throw new Error("it does not name a native model (native:<provider>/<model>)");
  }
  const secrets = secretKeys(config, env);
  if ([alias, spec.provider, spec.model].some((name) => looksLikeKey(name, secrets))) {
    throw new Error("it, or its model's name, looks like an API key");
  }
  const endpoint = spec.baseURL ?? baseUrlOf(spec.provider, config, env);
  if (endpoint?.startsWith("http:") && !isLoopbackUrl(endpoint)) {
    throw new Error("its endpoint needs https or a loopback address");
  }
  const { model, settings, look } = buildNativeModel(spec, config, env, {
    idBaseUrl: "loopback-or-configured",
    oneCall: true,
    fetch: boundedFetch(request ?? nativeProviderFetch, spec.provider !== "anthropic"),
  });
  if (model.specificationVersion !== "v4" || spec.model.includes("://") || /\p{Bidi_Control}/u.test(spec.model)) {
    throw new Error("its model's name cannot be shown safely");
  }
  const options = Object.values(settings.providerOptions).flatMap((set) => Object.keys(set));
  const beyond = options.find((name) => BEYOND_PREVIEW.has(optionName(name)));
  if (beyond !== undefined) {
    throw new Error(`its model's providerOptions have "${beyond}", which could bring in another model, tools or an earlier conversation`);
  }
  const configuredModel = config.models?.[`${spec.provider}/${spec.model}`];
  const leftOut = leftOutOptions(spec.provider, configuredModel?.providerOptions);
  if (leftOut !== undefined) throw new Error(leftOut);
  // Where it can be an Ollama: an older one would cut the text without a word. The time of the turn is limit enough for another.
  const lookFirst = spec.provider === "openai-compatible" ? undefined : look;
  return {
    info: {
      name: alias,
      backend: `native:${spec.provider}/${spec.model}`,
      model: spec.model,
      transport: endpoint && isLoopbackUrl(endpoint) ? "loopback" : "remote",
      ...(scope && { configuredScope: Object.freeze({ ...scope }) }),
    },
    prepare({ role, instruction, selectedContext }) {
      if (secrets.some((key) => instruction.includes(key) || selectedContext?.includes(key) || role.includes(key))) {
        throw new MixedSessionError(400, "mixed input contains a configured API key");
      }
      const content = JSON.stringify({ role, instruction, selectedContext });
      return async (cancel) => {
        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([cancel, timeout]);
        const inTime = () => {
          if (timeout.aborted) throw new MixedDestinationFailed(`no answer within ${timeoutMs / 1000} seconds`);
        };
        let now = settings;
        try {
          now = (await lookFirst?.(signal, request)) ?? settings;
        } catch (error) {
          inTime();
          // Whoever did not answer that has nothing of the text.
          const isAnswer = !APICallError.isInstance(error) || error.statusCode !== undefined;
          throw isAnswer ? failure(error) : new MixedDestinationFailed("the endpoint could not be reached");
        }
        const maxOutputTokens = Math.min(configuredModel?.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS, now.maxOutputTokens);
        // A single provider call avoids the native loop, tool resolution, retries, and SDK telemetry.
        let result: Awaited<ReturnType<typeof model.doGenerate>>;
        try {
          result = await model.doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: content }] }],
            maxOutputTokens,
            providerOptions: now.providerOptions,
            abortSignal: signal,
          });
        } catch (error) {
          // A router's body may name private machines or quote the prompt. Report only its status.
          if (scope && APICallError.isInstance(error) && error.statusCode === 503) throw new MixedRouteUnavailable();
          inTime();
          throw failure(error);
        }
        // An option that this model does not take is left out by the SDK, which says so only here. The log gets the name
        // or the SDK's sentence, nothing of the request.
        for (const warning of result.warnings) {
          const what = "feature" in warning ? `${warning.type} ${warning.feature}` : warning.message;
          console.error(`monad mixed: ${spec.provider}/${spec.model}: the provider's SDK warns: ${what}`);
        }
        cancel.throwIfAborted();
        inTime();
        const { unified } = result.finishReason;
        if (unified === "content-filter") {
          throw new MixedDestinationFailed("the provider or its model refused to answer");
        }
        if (
          (unified !== "stop" && unified !== "length") ||
          result.content.some(({ type }) => type !== "text" && type !== "reasoning")
        ) {
          throw new MixedDestinationFailed("the model did not answer with text alone");
        }
        const answer = result.content.filter((item) => item.type === "text").map(({ text }) => text).join("");
        if (!answer.trim()) {
          throw new MixedDestinationFailed(unified === "length"
            ? `the model used its limit of ${maxOutputTokens} output tokens before it wrote any text`
            : "the model answered without any text");
        }
        const oversized = new MixedDestinationFailed(`the answer is longer than ${ANSWER_LIMIT} characters`);
        if (answer.length > ANSWER_LIMIT) throw oversized;
        if (/[\uD800-\uDFFF]/u.test(answer)) {
          throw new MixedDestinationFailed("the answer has half a character in it");
        }
        let text = answer;
        for (const key of secrets) {
          text = text.replaceAll(key, "[redacted]");
          if (text.length > ANSWER_LIMIT) throw oversized;
        }
        // Both of the SDK's chat adapters fill missing counts with zero. Retain only counts the endpoint
        // actually supplied. Anthropic's normalized input total also includes cache tokens.
        const { usage } = result;
        const isChat = spec.provider !== "anthropic" && now.providerOptions.ollama === undefined;
        const inputTokens = tokenCount(isChat ? usage.raw?.prompt_tokens : usage.inputTokens.total);
        const outputTokens = tokenCount(isChat ? usage.raw?.completion_tokens : usage.outputTokens.total);
        return {
          stopReason: unified === "length" ? "max_tokens" : "end_turn",
          text,
          usage: inputTokens !== undefined || outputTokens !== undefined ? { inputTokens, outputTokens } : undefined,
        };
      };
    },
  };
}

const UNREADABLE = "the endpoint's answer could not be read";
/** A dropped connection: the endpoint may have read the request, and a server that nobody reached has not. */
const DROPPED = new Set(["ECONNRESET", "ConnectionClosed", "EPIPE"]);
const UNREACHED = new Set(["ConnectionRefused", "ECONNREFUSED", "FailedToOpenSocket", "ENOTFOUND"]);
/** The codes of a certificate that does not hold, as for a private gateway with one that it signed itself. */
const UNTRUSTED = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** What went wrong with a call, by its status or its code only: a message can name a machine or quote the prompt. */
function failure(error: unknown): MixedDestinationFailed {
  const chain: Error[] = [];
  for (let at = error; at instanceof Error && !chain.includes(at); at = at.cause) chain.push(at);
  const known = chain.find((at) => at instanceof MixedDestinationFailed);
  if (known) return known;
  const codes = chain.map((at) => (at as { code?: unknown }).code).filter((code) => typeof code === "string");
  const status = chain.find((at) => APICallError.isInstance(at))?.statusCode;
  const unfit = chain.find((at) => at instanceof UnfitServerError);
  const reason = () => {
    if (unfit) return `the endpoint ${unfit.message}`;
    if (status === 401 || status === 403) return `the endpoint refused the credentials (HTTP ${status})`;
    if (status !== undefined && status >= 300) return `the endpoint answered HTTP ${status}`;
    // Before the status of a success: the SDK gives that to an answer whose connection broke in the middle.
    if (codes.some((code) => DROPPED.has(code))) {
      return "the connection broke before the answer was complete; the endpoint may have the text";
    }
    if (status !== undefined) return UNREADABLE;
    if (codes.some((code) => UNREACHED.has(code))) return "the endpoint could not be reached";
    const untrusted = codes.find((code) => UNTRUSTED.has(code));
    if (untrusted) return `the endpoint's certificate is not trusted (${untrusted})`;
    if (codes.includes("UnexpectedRedirect")) return "the endpoint answered with a redirect, which monad never follows";
    if (chain.some(({ name }) => name === "AI_InvalidArgumentError")) {
      return "the provider does not take the providerOptions of this model";
    }
    const code = codes.find((name) => /^\w{1,64}$/.test(name));
    return `the call failed for a reason that monad does not know${code ? ` (${code})` : ""}`;
  };
  return new MixedDestinationFailed(reason());
}

/** Chat usage is optional. Bad telemetry must not fail SDK validation of an otherwise valid answer.
 * Leave the envelope and choices for the SDK to validate. Never coerce a missing count to zero. */
function chatBody(bytes: ArrayBuffer): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const chat: unknown = JSON.parse(text);
  if (!chat || typeof chat !== "object" || !("usage" in chat)) return text;
  const { usage } = chat;
  const input = usage && typeof usage === "object" && "prompt_tokens" in usage ? tokenCount(usage.prompt_tokens) : undefined;
  const output = usage && typeof usage === "object" && "completion_tokens" in usage ? tokenCount(usage.completion_tokens) : undefined;
  chat.usage = input === undefined && output === undefined ? undefined : { prompt_tokens: input, completion_tokens: output };
  return JSON.stringify(chat);
}

/** The SDK collects success and error bodies. Cap decoded bytes before handing it either one. */
function boundedFetch(fetch: typeof globalThis.fetch, chat: boolean): typeof globalThis.fetch {
  return (async (url, init) => {
    const response = await fetch(url, init);
    if (!response.body) return response;
    const reader = response.body.getReader();
    let bytes = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        bytes += chunk.value.byteLength;
        if (bytes > RESPONSE_LIMIT) {
          controller.error(new MixedDestinationFailed("the endpoint sent more than 1 MiB"));
          void reader.cancel().catch(() => {});
          return;
        }
        controller.enqueue(chunk.value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    const bounded = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    if (!chat || !bounded.ok) return bounded;
    const answer = await bounded.arrayBuffer();
    let text: string;
    try {
      text = chatBody(answer);
    } catch {
      throw new MixedDestinationFailed(UNREADABLE); // The parser's own message can quote the answer.
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(text, { status: response.status, statusText: response.statusText, headers });
  }) as typeof globalThis.fetch;
}
