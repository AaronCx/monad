import { refuseProxy } from "@aaroncx/engine";
import { APICallError } from "ai";
import { z } from "zod";
import { isCloudName, isTooOld, listOf, type OllamaServer, shownBy, versionOf } from "./ollama.ts";
import { goesThroughProxy, knock, looksLikeKey, nativeProviderFetch, ollamaRoot } from "./provider.ts";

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
   * server has it in its list and cannot say more. "unasked": there are too many. Not there yet: the look ended first.
   */
  fits?: "yes" | "no-tools" | "no-chat" | "elsewhere" | "unshown" | "unasked";
  /** The most that it holds, in tokens, where the server says so. */
  context?: number;
}

export type ServerLook =
  /** `odd` counts the models whose names monad does not repeat. */
  | { is: "ollama"; models: ServerModel[]; odd?: number }
  | { is: "old"; version: string }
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
const MODEL_LIMIT = 200;
/** So many questions about models at a time. */
const AT_ONCE = 4;

/** Ollama's own grammar for a name without the port that it allows in a host: "[host/][namespace/]model[:tag]". */
const NAME = /^(?=.{1,200}$)(?:\w[\w.-]*\/){0,2}\w[\w.-]*(?::\w[\w.-]*)?$/;
/** A host that is a number, a single word, or in a network of somebody's own. */
const PRIVATE_HOST = /^(?:[\d.]+|[^.]+|.*\.(?:local|lan|home|internal|corp|localhost|arpa|ts\.net))$/i;
function isPlainName(name: string): boolean {
  const parts = name.split("/");
  return NAME.test(name) && !(parts.length === 3 && PRIVATE_HOST.test(parts[0] as string)) && !looksLikeKey(name, []);
}

/** Whether two names are one model to Ollama. */
export function isSameModel(one: string, other: string): boolean {
  const whole = (name: string) => {
    const short = name.toLowerCase().replace(/^registry\.ollama\.ai\//, "").replace(/^library\//, "");
    return /:[^/]*$/.test(short) ? short : `${short}:latest`;
  };
  return whole(one) === whole(other);
}

const Listed = z.object({ name: z.string(), digest: z.string().catch(""), remote_host: z.string().nullish().catch(undefined) });

/**
 * Makes the look at one server, which is asked again and again. It never throws. What a model can do is asked once, until its
 * digest is another one. A server that is slow this time keeps what it had.
 */
export function lookAtServer(
  baseURL: string,
  { limitMs = LIMIT_MS, fetch = nativeProviderFetch }: { limitMs?: number; fetch?: OllamaServer["fetch"] } = {},
): (stop: AbortSignal) => Promise<ServerLook> {
  const server: OllamaServer = { baseURL: ollamaRoot(baseURL), fetch };
  const shown = new Map<string, Pick<ServerModel, "fits" | "context">>();
  let last: ServerLook | undefined;

  async function askAbout(name: string, signal: AbortSignal): Promise<Pick<ServerModel, "fits" | "context">> {
    const model = await shownBy(server, name, signal).catch(() => undefined);
    if (!model) {
      return signal.aborted ? {} : { fits: "unshown" };
    }
    const { context, capabilities, isElsewhere } = model;
    // One that says nothing of what it can do is tried. Ollama does since 0.6.4.
    const can = (what: string) => capabilities?.includes(what) ?? true;
    const fits = isElsewhere ? "elsewhere" : !can("completion") ? "no-chat" : can("tools") ? "yes" : "no-tools";
    return { fits, ...(context === undefined ? {} : { context }) };
  }

  async function modelsOf(list: unknown[], signal: AbortSignal): Promise<ServerLook> {
    const listed = list.map((entry) => Listed.safeParse(entry).data);
    const known = new Map(listed.flatMap((entry) => (entry && isPlainName(entry.name) ? [[entry.name, entry] as const] : [])));
    const odd = listed.filter((entry) => !entry || !isPlainName(entry.name)).length;
    const models = [...known.values()].map((entry, index): ServerModel & { key: string } => {
      const { name, digest, remote_host } = entry;
      const key = `${digest} ${name}`;
      const fits = remote_host || isCloudName(name) ? "elsewhere" : index >= MODEL_LIMIT ? "unasked" : undefined;
      return { name, key, ...(fits === undefined ? shown.get(key) : { fits }) };
    });
    const keys = new Set(models.map(({ key }) => key));
    for (const key of shown.keys()) {
      if (!keys.has(key)) {
        shown.delete(key);
      }
    }
    const waiting = models.filter(({ fits }) => fits === undefined);
    const ask = async () => {
      for (let model = waiting.shift(); model && !signal.aborted; model = waiting.shift()) {
        const answer = await askAbout(model.name, signal);
        Object.assign(model, answer);
        if (answer.fits !== undefined && answer.fits !== "unshown") {
          shown.set(model.key, answer);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, ask));
    return { is: "ollama", models: models.map(({ key: _, ...model }) => model), ...(odd > 0 ? { odd } : {}) };
  }

  async function look(signal: AbortSignal): Promise<ServerLook> {
    try {
      refuseProxy(server.baseURL);
    } catch (error) {
      return (await knock(server.baseURL, signal)) === "open" ? { is: "barred", why: (error as Error).message } : { is: "off" };
    }
    if (!goesThroughProxy(server.baseURL) && (await knock(server.baseURL, signal)) !== "open") {
      return { is: "off" };
    }
    try {
      const version = await versionOf(server, signal);
      if (version === undefined) {
        return { is: "other" };
      }
      if (isTooOld(version)) {
        return { is: "old", version };
      }
    } catch (error) {
      const nobody = APICallError.isInstance(error) && error.statusCode === undefined; // Where a proxy kept it from knocking.
      return { is: signal.aborted ? "silent" : nobody ? "off" : "other" };
    }
    const list = await listOf(server, signal).catch(() => undefined);
    if (list) {
      return await modelsOf(list, signal);
    }
    return signal.aborted ? (last ?? { is: "silent" }) : { is: "other" };
  }

  return async (stop) => {
    const seen = await look(AbortSignal.any([stop, AbortSignal.timeout(limitMs)]));
    last = seen.is === "ollama" ? seen : undefined;
    return seen;
  };
}
