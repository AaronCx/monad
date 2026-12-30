import { fromBrowser, headerCount, singleHeader } from "@aaroncx/engine";
import { type AppErrorCode, TAILSCALE_FUNNEL_HEADER, TAILSCALE_LOGIN_HEADER } from "@aaroncx/protocol";

/**
 * The filters every request to the app listener meets before its route is even looked up (decision record
 * 0014). They are filters, never the proof: any program on this computer can write these headers. The proof
 * is the signature of the phone's request key and, where a route asks for it, of its approval key.
 */

export interface ScreenOptions {
  /** The public address from app.json, https://<host>:<port>. While there is none, no proof can be made or checked. */
  address: string | undefined;
  /** MONAD_APP_TEST=1: the loopback Host of the actual port is allowed, and so are missing Tailscale headers. */
  testMode: boolean;
  /** The port the app listener is bound to. */
  port: number;
  /** The request came through the door for the home network and not through `tailscale serve` (decision record 0023). */
  direct?: boolean;
}

export type Screened = { ok: true; login: string | undefined } | { ok: false; code: AppErrorCode };

/** A login as Tailscale writes it: no control character, and not absurdly long. */
const LOGIN = /^[^\p{Cc}]{1,256}$/u;

/**
 * What a phone calls this computer in the network that both are in: an IPv4 address, a name in ".local", or one word. A
 * name with any other dot in it is somebody's in the public DNS, who can lead a web page here with it. Only that is kept
 * out: for a name in ".local", or one word, somebody in the same network can answer. Against him stand the certificate and
 * the proof.
 */
const DIRECT_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9_-]+(?:\.local)?)(?::\d{1,5})?$/;

/** Whether the Host is one under which this computer serves phones on this way. Without an address there is none. */
function hostFits(host: string, { address, testMode, port, direct }: ScreenOptions): boolean {
  if (address === undefined) {
    return false;
  }
  // Exactly the host and port of the saved address: `tailscale serve` passes the phone's Host through unchanged.
  return direct ? DIRECT_HOST.test(host) : host === new URL(address).host || (testMode && host === `127.0.0.1:${port}`);
}

export function screenAppRequest(rawHeaders: string[], options: ScreenOptions): Screened {
  const host = singleHeader(rawHeaders, "host")?.toLowerCase();
  if (host === undefined || !hostFits(host, options)) {
    return { ok: false, code: "host_refused" };
  }
  if (fromBrowser(rawHeaders)) {
    return { ok: false, code: "browser_refused" };
  }
  // Serve marks what came through Funnel, from the public internet, and strips any copy a client sent.
  if (headerCount(rawHeaders, TAILSCALE_FUNNEL_HEADER) > 0) {
    return { ok: false, code: "funnel_refused" };
  }
  // No proxy of Tailscale's stands before that door, so a login there is whatever its sender wrote.
  if (options.direct) {
    return { ok: true, login: undefined };
  }
  // Serve adds the login of the tailnet user for every request from a tailnet device, and none for Funnel
  // or for tagged devices. Who the login must be is decided later: the one seen at pairing.
  const count = headerCount(rawHeaders, TAILSCALE_LOGIN_HEADER);
  const login = singleHeader(rawHeaders, TAILSCALE_LOGIN_HEADER);
  if (count > 1 || (count === 1 && !LOGIN.test(login ?? "")) || (count === 0 && !options.testMode)) {
    return { ok: false, code: "login_refused" };
  }
  return { ok: true, login };
}
