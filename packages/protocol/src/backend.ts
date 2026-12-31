import { z } from "zod";

/**
 * The providers of monad's own loop that monad knows by name, each with a variable for its key. The name "ollama" is known
 * too, by its address on this computer. Any other short name is one that the owner gave a server in providers.json (decision
 * record 0017).
 */
export const NATIVE_PROVIDERS = ["openai-compatible", "anthropic", "openai", "openrouter"] as const;
export type NativeProvider = (typeof NATIVE_PROVIDERS)[number];
export const NativeProviderSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

/** In an id. The second look finds the one blank that the first can overlook (letters.ts). */
const ModelInIdSchema = z.string().regex(/^[^\s\p{Cc}]{1,200}$/u).regex(/^\S+$/);

/**
 * A parsed id: `claude-acp`, `codex-acp`, `opencode-acp`, `claude-local:<provider>/<model>`, which is Claude Code on a model of that
 * server (decision record 0025), or `native:<provider>/<model>[@<base url>]`. The string is what is stored.
 */
export const BackendSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("claude-acp") }),
  z.object({ kind: z.literal("codex-acp") }),
  z.object({ kind: z.literal("opencode-acp") }),
  z.object({ kind: z.literal("claude-local"), provider: NativeProviderSchema, model: ModelInIdSchema }),
  z.object({
    kind: z.literal("native"),
    provider: NativeProviderSchema,
    model: ModelInIdSchema,
    /** openai-compatible only, and already past safeBaseUrl. */
    baseURL: z.string().optional(),
  }),
]);
export type BackendSpec = z.infer<typeof BackendSpecSchema>;

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * `raw` when it is an http(s) URL written exactly as the parser prints it, with no userinfo, query or
 * fragment; else undefined. The id is logged and served, so it must not carry a credential, and the URL
 * a client sees must be the one requests go to.
 */
export function safeBaseUrl(raw: string): string | undefined {
  const url = parseUrl(raw);
  const plain = url && /^https?:$/.test(url.protocol) && !url.username && !url.password;
  return plain && !/[?#]/.test(raw) && url.href === raw ? raw : undefined;
}

/** True for a safe base URL whose host is localhost, 127.0.0.0/8 or [::1]. */
export function isLoopbackUrl(url: string): boolean {
  const host = safeBaseUrl(url) === undefined ? "" : new URL(url).hostname;
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Whether a base URL leads to this computer: to a loopback address, or to one that stands for all of its own, which a
 * request takes for loopback. What monad says of a server and whether a proxy may get its requests both go by this. An
 * address that the computer has in a network does not count, because another computer can have it tomorrow.
 */
export function isHereUrl(url: string): boolean {
  return isLoopbackUrl(url) || (safeBaseUrl(url) !== undefined && ["0.0.0.0", "[::]"].includes(new URL(url).hostname));
}

/** The base URL part of an id starts at the first "@" followed by a scheme, in any case. */
const BASE_URL_START = /@(?=https?:\/\/)/i;

/** Pure, never throws; undefined for anything that is not a valid id. */
export function parseBackendId(id: string): BackendSpec | undefined {
  if (id === "claude-acp" || id === "codex-acp" || id === "opencode-acp") {
    return { kind: id };
  }
  const match = /^(native|claude-local):([^/]+)\/(.*)$/su.exec(id);
  if (!match) {
    return undefined;
  }
  const [, kind, provider, rest = ""] = match;
  const at = rest.search(BASE_URL_START);
  const baseURL = at === -1 ? undefined : rest.slice(at + 1);
  if (baseURL !== undefined && (kind !== "native" || provider !== "openai-compatible" || !safeBaseUrl(baseURL))) {
    return undefined;
  }
  const model = at === -1 ? rest : rest.slice(0, at);
  return BackendSpecSchema.safeParse({ kind, provider, model, baseURL }).data;
}

/** The model that an id names, with no other to choose beside it: of monad's own loop, and of Claude Code on a local model. */
export function modelInId(id: string): string | undefined {
  const spec = parseBackendId(id);
  return spec && "model" in spec ? spec.model : undefined;
}

/** The grammar, and the spelling to use when only the base URL's is wrong. */
function backendIdMessage(id: unknown): string {
  const raw = typeof id === "string" ? id.split(BASE_URL_START).slice(1).join("@") : "";
  const href = parseUrl(raw)?.href;
  const hint = href && href !== raw && safeBaseUrl(href) ? `; write the base URL as ${href}` : "";
  return `expected "claude-acp", "codex-acp", "opencode-acp", "claude-local:<provider>/<model>" or "native:<provider>/<model>[@<base url>]" (a base URL only for openai-compatible)${hint}`;
}

/** Strict: what a caller may ask for (session/new, CLI flags, createRecord). */
export const BackendIdSchema = z
  .string()
  .refine((id) => parseBackendId(id) !== undefined, { error: (issue) => backendIdMessage(issue.input) });
export type BackendId = z.infer<typeof BackendIdSchema>;

/** Lenient: a row a newer monad wrote still lists, attaches and replays; only starting it fails. */
export const StoredBackendIdSchema = z.string().min(1);
