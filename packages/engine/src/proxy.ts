import { isLoopbackUrl } from "@aaroncx/protocol";

/**
 * Throws when Bun would hand a request to this machine to a proxy, in the clear. It reads these variables once,
 * when the process starts, and a request cannot opt out. Bun matches NO_PROXY more loosely than this does, and its
 * releases disagree about an empty lower-case variable: what any of them would send to the proxy is refused.
 */
export function refuseProxy(url: string, env: Record<string, string | undefined> = process.env): void {
  const { hostname, origin, protocol } = new URL(url);
  const list = env.no_proxy === undefined ? "NO_PROXY" : "no_proxy";
  const direct = (env[list] ?? "").split(",").map((host) => host.trim());
  // Of the origin: isLoopbackUrl is false for a URL not written as the parser prints it ("http://127.0.0.1:1").
  const proxied = protocol === "http:" && isLoopbackUrl(`${origin}/`) && (env.http_proxy || env.HTTP_PROXY);
  if (proxied && !direct.includes(hostname) && !direct.includes("*")) {
    throw new Error(
      `HTTP_PROXY is set, so a proxy would get the requests to ${url}, keys included; add ${hostname} to ${list} in the environment monad starts from`,
    );
  }
}
