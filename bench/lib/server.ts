/** The model server under every harness: where it may be, and what it is. */
import { existsSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { BENCH_DIR } from "./suites.ts";

export const BUDGET_PATH = join(BENCH_DIR, "budget.json");

const ours = new BlockList();
ours.addSubnet("127.0.0.0", 8, "ipv4");
ours.addSubnet("10.0.0.0", 8, "ipv4");
ours.addSubnet("172.16.0.0", 12, "ipv4");
ours.addSubnet("192.168.0.0", 16, "ipv4");
// Tailscale's range.
ours.addSubnet("100.64.0.0", 10, "ipv4");
ours.addAddress("::1", "ipv6");
// Private IPv6, which includes Tailscale's.
ours.addSubnet("fc00::", 7, "ipv6");

const LOOPBACK_NAMES = ["localhost", "host.docker.internal"];

/**
 * The model server's base URL, if it is one that cannot send a bill. Other names
 * are refused even when they point to a private address, because what a name
 * points to can change.
 */
export function checkEndpoint(input: string, budgetPath: string = BUDGET_PATH, name = "--endpoint"): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`${name} must be a URL, such as http://127.0.0.1:8081/v1`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name} must be http or https`);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be a plain base URL, without a user, a query or a fragment`);
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/v1")) throw new Error(`${name} must end in /v1`);

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const version = isIP(host);
  const allowed = version ? ours.check(host, version === 6 ? "ipv6" : "ipv4") : LOOPBACK_NAMES.includes(host);
  if (!allowed) {
    const rule = "only a loopback, private or tailnet address, or host.docker.internal, is free to use";
    throw new Error(
      existsSync(budgetPath)
        ? `${rule}. bench/budget.json is there, but this runner cannot count money yet, so it could not keep to it`
        : `${rule}. A paid endpoint needs bench/budget.json, which a person has to write`,
    );
  }
  // The proxy runs on this machine, where Docker's name for it does not resolve.
  if (host === "host.docker.internal") url.hostname = "127.0.0.1";
  return url;
}

export interface ServerInfo {
  /** "llama-server", or "openai-compatible" when the server does not say what it is. */
  kind: string;
  build: string | null;
  /** The window of one slot, in tokens. */
  context_window: number | null;
  slots: number | null;
  /** In general terms. The address stays out of every file. */
  where: "this machine" | "another machine on the private network" | "a machine the server command chose";
}

/** Where the model server is now: its base URL, ending in /v1, and the key it wants, if any. */
export interface Upstream {
  url: URL;
  /** Sent only to the server, in a header. Never in a file, a log or a command line. */
  key?: string;
}

export const authorization = (key: string | undefined): Record<string, string> =>
  key ? { authorization: `Bearer ${key}` } : {};

const get = async (url: string, key: string | undefined): Promise<any> => {
  const answer = await fetch(url, { headers: authorization(key), signal: AbortSignal.timeout(10_000), redirect: "manual" });
  if (!answer.ok) throw new Error(`status ${answer.status}`);
  return answer.json();
};

/** llama-server's own description, or undefined from a server that has none. */
async function readProps(url: string, key: string | undefined): Promise<any> {
  const answer = await fetch(url, { headers: authorization(key), signal: AbortSignal.timeout(10_000), redirect: "manual" });
  if (answer.status >= 500 && answer.status !== 501) throw new Error(`the server answered /props with status ${answer.status}`);
  return answer.ok ? answer.json().catch(() => undefined) : undefined;
}

/** Whether the server is up and has finished loading its model. */
export async function serverAnswers({ url, key }: Upstream): Promise<boolean> {
  return get(`${url.href}/models`, key).then(
    () => true,
    () => false,
  );
}

/** Long enough for a server that is still letting go of a long prompt it was cut off from. */
const COMPLETION_TIMEOUT_MS = 120_000;

const UNFINISHED = "the model server accepts a request and does not finish it";

/**
 * Lets the model generate one token, and says why when it cannot. The lists a
 * server gives out say nothing about this: llama-server answers /models and
 * /props as usual while every computation fails. This is the plain completion
 * endpoint, because the chat one can also fail on what the model wrote.
 */
export async function completionProblem(
  { url, key }: Upstream,
  model: string,
  signal?: AbortSignal,
  timeoutMs = COMPLETION_TIMEOUT_MS,
): Promise<string | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const answer = await fetch(`${url.href}/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authorization(key) },
      body: JSON.stringify({ model, prompt: "Hello", max_tokens: 1 }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "manual",
    });
    await answer.arrayBuffer();
    // A server without this endpoint still shows that it is up.
    return answer.status >= 500 ? `the model server fails on every request (status ${answer.status})` : undefined;
  } catch {
    return timeout.aborted ? UNFINISHED : "the model server does not answer";
  }
}

/**
 * Whether a problem found right after a trial shows that the server was failing at
 * the end of it. llama-server drops a request when its client goes. Another server
 * may go on with it and only be busy, and then every trial that ended in a timeout
 * would look like an outage, most of them failures.
 */
export const wasFailing = (problem: string | undefined, kind: string): boolean =>
  problem !== undefined && (problem !== UNFINISHED || kind === "llama-server");

/**
 * Asks the server what it is, and checks that it serves the model the rows will
 * name. An answer that does not come is an error, never "another kind of server".
 * A server that a server command manages may move, so where it is is not told.
 */
export async function inspectServer({ url, key }: Upstream, model: string, managed = false): Promise<ServerInfo> {
  const models = (await get(`${url.href}/models`, key)) as { data?: { id: string }[] };
  const ids = (models.data ?? []).map((entry) => entry.id);
  if (!ids.includes(model)) throw new Error(`the server does not list ${model}; it has ${ids.join(", ") || "no model"}`);
  const local = LOOPBACK_NAMES.includes(url.hostname) || /^127\.|^\[::1\]$/.test(url.hostname);
  const where = managed ? "a machine the server command chose" : local ? "this machine" : "another machine on the private network";
  const props = await readProps(url.href.replace(/\/v1$/, "/props"), key);
  if (typeof props?.build_info !== "string") {
    return { kind: "openai-compatible", build: null, context_window: null, slots: null, where };
  }
  return {
    kind: "llama-server",
    build: props.build_info,
    context_window: props.default_generation_settings?.n_ctx ?? null,
    slots: props.total_slots ?? null,
    where,
  };
}
