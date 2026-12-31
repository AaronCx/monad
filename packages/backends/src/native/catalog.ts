import { parseBackendId } from "@aaroncx/protocol";
import { z } from "zod";
import { isCloudName, textOf, UNPACKED } from "./ollama.ts";
import { isOwnAddress, looksLikeKey, nativeProviderFetch, ollamaRoot } from "./provider.ts";
import { nameOf } from "./servers.ts";

/**
 * The models that a provider lists, for `monad model add` (decision record 0017). A key is tried here with a question that
 * costs nothing: no model is asked anything. Nothing that a provider writes is passed on but what is checked here, because
 * an error can have the key in it.
 */

export interface OfferedModel {
  id: string;
  /** The provider's own name for people. */
  label?: string;
  /** The most that it holds, and the longest answer that it gives, in tokens, where the list says so. */
  context?: number;
  output?: number;
  /** Whether it can be shown pictures, where the list says so. */
  seesPictures?: boolean;
}

export type Offer =
  /** `baseURL` is the address that its list was under. */
  | { is: "models"; baseURL: string; models: OfferedModel[] }
  /** The key is not accepted, or one is wanted. */
  | { is: "refused" }
  | { is: "off" }
  /** Something answers, and it gives no list. */
  | { is: "strange"; status?: number };

const LIMIT_MS = 15_000;
const SIZE_LIMIT = 16 * 1024 * 1024;

const Size = z.int().positive().optional().catch(undefined);
const Listed = z.object({
  id: z.string(),
  /** Each of these is one provider's: Anthropic's, OpenRouter's, vLLM's. */
  display_name: z.string().optional().catch(undefined),
  max_input_tokens: Size,
  max_tokens: Size,
  capabilities: z.object({ image_input: z.object({ supported: z.boolean() }) }).optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  context_length: Size,
  top_provider: z.object({ context_length: Size, max_completion_tokens: Size }).optional().catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  /** OpenRouter's and llama.cpp's. */
  architecture: z.object({ input_modalities: z.array(z.string()) }).optional().catch(undefined),
  max_model_len: Size,
  created: z.number().catch(0),
  owned_by: z.string().optional().catch(undefined),
});
type Listed = z.infer<typeof Listed>;

/** OpenAI's list has everything that it runs, and does not say which of these is for a chat. */
const NO_CHAT = /embedding|whisper|tts|dall-e|image|audio|realtime|transcribe|moderation|sora|babbage|davinci|instruct|search/;

function offered(
  provider: string,
  keys: string[],
  { id, display_name, max_input_tokens, max_tokens, capabilities, name, context_length, top_provider, architecture, max_model_len }: Listed,
): OfferedModel {
  const named = provider === "anthropic" ? display_name : name;
  const label = named === undefined || looksLikeKey(named, keys) ? undefined : named;
  // Whoever runs it now can hold less than the model could.
  const sizes = [max_input_tokens, context_length, top_provider?.context_length, max_model_len].filter((size) => size !== undefined);
  const output = provider === "anthropic" ? max_tokens : top_provider?.max_completion_tokens;
  const seesPictures = capabilities?.image_input.supported ?? architecture?.input_modalities.includes("image");
  return {
    id,
    ...(label === undefined ? {} : { label }),
    ...(sizes.length > 0 ? { context: Math.min(...sizes) } : {}),
    ...(output === undefined ? {} : { output }),
    ...(seesPictures === undefined ? {} : { seesPictures }),
  };
}

/** Asks for the list. With `key` this also tells whether the provider takes it. The address has to be one that may get it. */
export async function askForModels(
  provider: string,
  baseURL: string,
  key: string | undefined,
  fetch: typeof globalThis.fetch = nativeProviderFetch,
  limitMs = LIMIT_MS,
): Promise<Offer> {
  const signal = AbortSignal.timeout(limitMs);
  const keys = key === undefined ? [] : [key];
  const isCompany = isOwnAddress(provider, baseURL);
  const { headers: asItIs, init } = isCompany ? {} as Partial<typeof UNPACKED> : UNPACKED;
  const headers: Record<string, string> = {
    ...asItIs,
    ...(provider === "anthropic"
      ? { "anthropic-version": "2023-06-01", ...(key === undefined ? {} : { "x-api-key": key }) }
      : key === undefined ? {} : { authorization: `Bearer ${key}` }),
  };
  /** The answer's JSON, or why there is none. */
  async function get(url: string): Promise<{ json: unknown } | Exclude<Offer, { is: "models" }>> {
    try {
      const response = await fetch(url, { ...init, headers, signal });
      const text = await textOf(response, response.ok ? SIZE_LIMIT : 0);
      if (response.status === 401 || response.status === 403) {
        return { is: "refused" };
      }
      return response.ok ? { json: parsed(text ?? "") } : { is: "strange", status: response.status };
    } catch (error) {
      return (error as { code?: unknown }).code === "UnexpectedRedirect" ? { is: "strange" } : { is: "off" };
    }
  }

  if (provider === "openrouter" && isCompany) {
    const known = await get(`${baseURL}/key`); // Its list is for everybody, with any key or none.
    if ("is" in known) {
      return known;
    }
  }
  const isBare = new URL(baseURL).pathname === "/";
  let last: Offer = { is: "strange" };
  for (const base of isBare ? [`${baseURL}v1`, baseURL] : [baseURL]) {
    const answer = await get(`${base.replace(/\/$/, "")}/models${provider === "anthropic" ? "?limit=1000" : ""}`);
    if ("is" in answer) {
      last = answer.is === "strange" && answer.status === 404 ? { is: "strange" } : answer;
      if (last.is !== "strange") {
        return last;
      }
      continue;
    }
    const { data } = z.object({ data: z.array(z.unknown()) }).safeParse(answer.json);
    if (!data) {
      last = { is: "strange" };
      continue;
    }
    const listed = data.data.flatMap((entry) => Listed.safeParse(entry).data ?? []);
    // Two call a model by its path on that computer. It is known by the last part of that as well: to a llama.cpp under any name, and
    // to a vLLM through the look before each request, which wants its version.
    const isPath = ({ id, owned_by }: Listed) => !isCompany && nameOf(id) !== id && (owned_by === "llamacpp" || owned_by === "vllm");
    const isLookedAt = listed.some((entry) => isPath(entry) && entry.owned_by === "vllm") && "json" in (await get(new URL("version", ollamaRoot(`${base}/`)).href));
    for (const entry of listed.filter(isPath)) {
      entry.id = entry.owned_by === "llamacpp" || isLookedAt ? nameOf(entry.id) : entry.id;
    }
    const fits = listed.filter(({ id, supported_parameters }) => {
      const backend = parseBackendId(`native:${provider}/${id}`);
      const canBeNamed = backend?.kind === "native" && backend.baseURL === undefined && !looksLikeKey(id, keys);
      const isForThis = provider === "openai" ? !NO_CHAT.test(id) : provider !== "openrouter" || (supported_parameters?.includes("tools") && !id.endsWith(":batch"));
      return canBeNamed && isForThis && (isCompany || !isCloudName(id));
    });
    if (provider === "openai") {
      fits.sort((one, other) => other.created - one.created);
    }
    return { is: "models", baseURL: base, models: [...new Map(fits.map((entry) => [entry.id, offered(provider, keys, entry)])).values()] };
  }
  return last;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
