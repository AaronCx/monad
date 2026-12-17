import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

/**
 * Header checks both of monadd's listeners make before anything else (decision record 0014). They keep out a
 * web page in a browser on this machine: a page can make the browser send a request to 127.0.0.1, or to a name
 * it rebinds there, but it cannot leave out Origin and Sec-Fetch-Site, and after a rebinding the Host is the
 * page's own name. No client of monad sends either header.
 *
 * What is read is rawHeaders, the request as sent: node keeps the first of two Host headers and Bun the last,
 * so a request with two is refused rather than judged by one of them.
 */

/**
 * Cuts every request that asks to switch protocols (Upgrade, a WebSocket for instance) or for a tunnel
 * (CONNECT). node:http hands those to the "upgrade" and "connect" events instead of the request handler, so
 * without this none of a listener's checks would run on them, and with no listener Bun holds the socket open
 * until the client leaves. Neither listener speaks anything but plain HTTP. Bun 1.3.10 does not deliver bytes
 * written to such a socket (measured), so it is closed without an answer, which says no more than "no".
 */
export function cutProtocolSwitches(server: Server): void {
  const cut = (_req: IncomingMessage, socket: Duplex): void => {
    socket.destroy();
  };
  server.on("upgrade", cut);
  server.on("connect", cut);
}

/** How many times a header appears in the request as sent. */
export function headerCount(rawHeaders: string[], name: string): number {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === name) {
      count += 1;
    }
  }
  return count;
}

/** The value of a header sent exactly once; undefined when it is absent or repeated. */
export function singleHeader(rawHeaders: string[], name: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === name) {
      if (value !== undefined) {
        return undefined;
      }
      value = rawHeaders[i + 1] ?? "";
    }
  }
  return value;
}

/** True when the request carries what a browser adds and other clients do not. */
export function fromBrowser(rawHeaders: string[]): boolean {
  return headerCount(rawHeaders, "origin") > 0 || headerCount(rawHeaders, "sec-fetch-site") > 0;
}

export interface RequestRefusal {
  status: 403 | 421;
  error: string;
}

/**
 * Why the master listener refuses a request before its token is read, or undefined. Host must be exactly
 * 127.0.0.1, localhost or [::1] with the port it listens on.
 */
export function loopbackRequestRefusal(rawHeaders: string[], port: number): RequestRefusal | undefined {
  const host = singleHeader(rawHeaders, "host")?.toLowerCase();
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (host === undefined || !allowed.includes(host)) {
    return { status: 421, error: "this listener answers only to 127.0.0.1, localhost or [::1] with its port" };
  }
  if (fromBrowser(rawHeaders)) {
    return { status: 403, error: "requests from a web browser are refused" };
  }
  return undefined;
}
