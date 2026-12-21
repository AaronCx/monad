import { type MixedDestination, type MixedDestinationResolver, MixedRouteUnavailable, MixedSessionError } from "@aaroncx/engine";
import { isLoopbackUrl, MixedNameSchema, MixedScopeSchema, type MixedUnavailable, parseBackendId } from "@aaroncx/protocol";
import { APICallError } from "ai";
import { z } from "zod";
import {
  buildNativeModel,
  configuredKeys,
  loadProvidersConfig,
  nativeProviderFetch,
  optionName,
  type ProvidersConfig,
} from "./provider.ts";

const TURN_TIMEOUT_MS = 120_000;
const ANSWER_LIMIT = 24_000;
const RESPONSE_LIMIT = 1024 * 1024;
/**
 * Provider options that an ordinary session may use, but that bring another model, tools or an earlier conversation
 * into a call. The person confirmed one model, without tools, that sees the previewed text only.
 */
const BEYOND_PREVIEW = new Set(["models", "fallbacks", "mcpservers", "container", "plugins", "websearchoptions", "thread"]);
type Env = Record<string, string | undefined>;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const AliasSchema = z.union([
  z.string().max(512),
  z.strictObject({ backend: z.string().max(512), scope: MixedScopeSchema }),
]);

/** Named aliases and provider clients are fixed together for this daemon once it first runs a mixed turn. */
export function createMixedResolver(env: Env, request?: typeof fetch) {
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
      const secrets = configuredKeys(config, env).map((key) => JSON.stringify(key).slice(1, -1));
      const holdsKey = (item: unknown) => secrets.some((key) => JSON.stringify(item).includes(key));
      for (const [alias, value] of Object.entries(aliases.data ?? {})) {
        // Another alias may be available even if this one cannot be used.
        const known = MixedNameSchema.safeParse(alias).success;
        const name = known && !holdsKey(alias) ? alias : undefined;
        try {
          if (holdsKey([alias, value])) throw new Error("it holds a configured API key");
          if (!known) throw new Error("a name has 1 to 64 letters, digits, - and _, and starts with a letter or a digit");
          destinations.set(alias, buildDestination(alias, value, config, env, request));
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
  const endpoint = spec.baseURL ?? config.providers?.[spec.provider]?.baseURL;
  if (endpoint?.startsWith("http:") && !isLoopbackUrl(endpoint)) {
    throw new Error("its endpoint needs https or a loopback address");
  }
  const { model, settings, secrets } = buildNativeModel(spec, config, env, {
    idBaseUrl: "loopback-or-configured",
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
        const signal = AbortSignal.any([cancel, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
        // A single provider call avoids the native loop, tool resolution, retries, and SDK telemetry.
        let result: Awaited<ReturnType<typeof model.doGenerate>>;
        try {
          result = await model.doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: content }] }],
            maxOutputTokens: Math.min(settings.maxOutputTokens, 2048),
            providerOptions: settings.providerOptions,
            abortSignal: signal,
          });
        } catch (error) {
          // A router's body may name private machines or quote the prompt. Report only its status.
          if (scope && APICallError.isInstance(error) && error.statusCode === 503) throw new MixedRouteUnavailable();
          throw error;
        }
        signal.throwIfAborted();
        const { unified } = result.finishReason;
        if (
          (unified !== "stop" && unified !== "length") ||
          result.content.some(({ type }) => type !== "text" && type !== "reasoning")
        ) {
          throw new Error("mixed model did not return a text answer");
        }
        const answer = result.content.filter((item) => item.type === "text").map(({ text }) => text).join("");
        if (!answer.trim() || answer.length > ANSWER_LIMIT || /[\uD800-\uDFFF]/u.test(answer)) {
          throw new Error("mixed model returned an empty or oversized answer");
        }
        let text = answer;
        for (const key of secrets) {
          text = text.replaceAll(key, "[redacted]");
          if (text.length > ANSWER_LIMIT) throw new Error("mixed model returned an oversized redacted answer");
        }
        // Both chat adapters fill missing counts with zero. Retain only counts the endpoint
        // actually supplied. Anthropic's normalized input total also includes cache tokens.
        const { usage } = result;
        const inputTokens = tokenCount(spec.provider === "anthropic" ? usage.inputTokens.total : usage.raw?.prompt_tokens);
        const outputTokens = tokenCount(spec.provider === "anthropic" ? usage.outputTokens.total : usage.raw?.completion_tokens);
        return {
          stopReason: unified === "length" ? "max_tokens" : "end_turn",
          text,
          usage: inputTokens !== undefined || outputTokens !== undefined ? { inputTokens, outputTokens } : undefined,
        };
      };
    },
  };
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
          controller.error(new Error("mixed provider response exceeded its size limit"));
          void reader.cancel().catch(() => {});
          return;
        }
        controller.enqueue(chunk.value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    const bounded = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    if (!chat || !bounded.ok) return bounded;
    const text = chatBody(await bounded.arrayBuffer());
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(text, { status: response.status, statusText: response.statusText, headers });
  }) as typeof globalThis.fetch;
}
