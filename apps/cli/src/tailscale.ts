import { existsSync } from "node:fs";
import { win32 } from "node:path";

/**
 * The tailscale program, as `monad device expose` and `unexpose` use it: found, asked for this machine's DNS
 * name and what `tailscale serve` publishes, and run. monad changes nothing in Tailscale but the one serve
 * entry those two commands name, and only when the person runs them.
 */

/** Overrides the tailscale command line (tests point it at a fake). */
export const TAILSCALE_BIN_ENV = "MONAD_TAILSCALE_BIN";
/** The port `tailscale serve` publishes monad's door on: one that Funnel cannot use (443, 8443, 10000). */
export const SERVE_PORT = 7443;
export const ADMIN_DNS_PAGE = "https://login.tailscale.com/admin/dns";

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") {
    return env[name];
  }
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export interface FindOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  which?: (name: string, options: { PATH: string }) => string | null;
}

/**
 * The tailscale command line: MONAD_TAILSCALE_BIN (one path when it names a file, otherwise split on white
 * space like MONAD_GH_BIN), then `tailscale` on PATH, then where the installers put it: the macOS app's own
 * binary, which is the command line too, and Program Files on Windows. Undefined when there is none.
 */
export function findTailscale(options: FindOptions = {}): string[] | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const which = options.which ?? Bun.which;
  const override = env[TAILSCALE_BIN_ENV]?.trim();
  if (override) {
    return exists(override) ? [override] : override.split(/\s+/);
  }
  const onPath = which("tailscale", { PATH: envValue(env, "PATH", platform) ?? "" });
  if (onPath) {
    return [onPath];
  }
  const installed =
    platform === "darwin"
      ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
      : platform === "win32"
        ? win32.join(envValue(env, "ProgramFiles", platform) ?? "C:\\Program Files", "Tailscale", "tailscale.exe")
        : undefined;
  return installed !== undefined && exists(installed) ? [installed] : undefined;
}

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs tailscale with `args`. `inherit` hands it the terminal, so the person sees what it says and asks. */
export async function runTailscale(command: string[], args: string[], inherit = false): Promise<Run> {
  const proc = Bun.spawn([...command, ...args], {
    stdin: inherit ? "inherit" : "ignore",
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, code] = await Promise.all([
    inherit ? "" : new Response(proc.stdout as ReadableStream).text(),
    inherit ? "" : new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** The command as it is shown to the person. */
export function shown(command: string[], args: string[]): string {
  return [...command, ...args].map((word) => (/^[\w@%+:,./=-]+$/.test(word) ? word : `'${word}'`)).join(" ");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface TailscaleState {
  /** "Running" when connected and logged in. */
  backendState: string;
  /** This machine's MagicDNS name, lowercase, without the final dot; undefined when it has none. */
  dnsName?: string;
  /** Whether the tailnet hands out HTTPS certificates for this machine's name. */
  https: boolean;
}

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** What `tailscale status --json` says that expose needs. Throws when it is not that command's answer. */
export function parseStatus(text: string): TailscaleState {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("tailscale status --json did not answer JSON");
  }
  const top = record(json);
  if (!top || typeof top.BackendState !== "string") {
    throw new Error("tailscale status --json has no BackendState; this tailscale is not one monad knows");
  }
  const raw = record(top.Self)?.DNSName;
  const name = typeof raw === "string" ? raw.replace(/\.$/, "").toLowerCase() : "";
  const dnsName = HOST_NAME.test(name) ? name : undefined;
  const certDomains = Array.isArray(top.CertDomains) ? top.CertDomains : [];
  const https = dnsName !== undefined && certDomains.some((d) => typeof d === "string" && d.toLowerCase() === dnsName);
  return { backendState: top.BackendState, ...(dnsName ? { dnsName } : {}), https };
}

/** How `tailscale serve` uses a port now. */
export type PortUse =
  | { kind: "free" }
  /** One handler at "/" that forwards to a port on 127.0.0.1: what expose sets up. */
  | { kind: "monad"; target: string }
  | { kind: "other" };

/** Every serve configuration in `tailscale serve status --json`: the background one and each foreground one. */
function configs(config: unknown): Record<string, unknown>[] {
  const top = record(config) ?? {};
  const foreground = Object.values(record(top.Foreground) ?? {})
    .map(record)
    .filter((c) => c !== undefined);
  return [top, ...foreground];
}

/** Whether Funnel is on for `port` of this machine in any serve configuration. */
export function funnelOn(config: unknown, port: number): boolean {
  return configs(config).some((c) =>
    Object.entries(record(c.AllowFunnel) ?? {}).some(([hostPort, on]) => on === true && hostPort.endsWith(`:${port}`)),
  );
}

export function portUse(config: unknown, port: number): PortUse {
  const found: PortUse[] = [];
  for (const c of configs(config)) {
    const tcp = record(record(c.TCP)?.[String(port)]);
    const web = Object.entries(record(c.Web) ?? {}).filter(([hostPort]) => hostPort.endsWith(`:${port}`));
    if (!tcp && web.length === 0) {
      continue;
    }
    const handlers = web.length === 1 ? record(record(web[0]?.[1])?.Handlers) : undefined;
    const root = record(handlers?.["/"]);
    const proxy = root?.Proxy;
    const ours =
      tcp?.HTTPS === true &&
      tcp.TCPForward === undefined &&
      handlers !== undefined &&
      Object.keys(handlers).length === 1 &&
      typeof proxy === "string" &&
      /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(proxy);
    found.push(ours ? { kind: "monad", target: proxy } : { kind: "other" });
  }
  if (found.length === 0) {
    return { kind: "free" };
  }
  return found.length === 1 ? (found[0] as PortUse) : { kind: "other" };
}
