import { dirname } from "node:path";
import { appConfigPath, readAppConfig, readRelayBefore, relayBeforePath, saveAppAddress, writeAppConfig } from "@aaroncx/engine";
import { APP_DEFAULT_PORT, type AppConfig, RELAY_PORT, relayPlace, TailnetAddressSchema } from "@aaroncx/protocol";
import { pidAlive, readDaemonInfo } from "./daemon.ts";
import {
  ADMIN_DNS_PAGE,
  findTailscale,
  funnelOn,
  type PortUse,
  parseStatus,
  portUse,
  runTailscale,
  SERVE_PORT,
  shown,
  type TailscaleState,
} from "./tailscale.ts";
import { type Asking, isYes } from "./terminal.ts";

/**
 * `monad device expose` and `unexpose` (decision record 0014): publish the app listener, which is on
 * 127.0.0.1, in the person's Tailscale network with `tailscale serve` over HTTPS on port 7443, which Funnel
 * cannot carry to the internet, and save that address in app.json; and undo it. The certificate this needs
 * puts the machine's name in public logs for good, so expose says so and asks first.
 */

export interface DoorDeps {
  /** The tailscale command line; undefined when none was found. */
  tailscale: string[] | undefined;
  terminal: Asking;
  /** $MONAD_HOME/app.json. */
  configPath: string;
  /** The app listener's port while a running monadd says it listens. */
  runningAppPort?: number;
  /** Fetches the address once; undefined when anything answered, otherwise why not. */
  probe?: (address: string) => Promise<string | undefined>;
  /** Asks also where Tailscale leads to the door already, for a person who has not typed this command (monad setup). */
  asksAlways?: true;
}

export interface ExposeFlags {
  yes: boolean;
  /** The door for the home network and not Tailscale's (home-door.ts). */
  home?: boolean;
  /** A relay, "<host>:<port>", and not Tailscale (relay-way.ts). */
  relay?: string;
  appPort?: number;
}

const PROBE_TIMEOUT_MS = 120_000;

export function parseExposeFlags(argv: string[]): ExposeFlags {
  const flags: ExposeFlags = { yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--home") {
      flags.home = true;
    } else if (arg === "--relay") {
      const value = (argv[++i] ?? "").toLowerCase();
      if (!relayPlace(value)) {
        throw new Error(`--relay needs the relay's host and port, such as relay.example.net:${RELAY_PORT} or 203.0.113.5:${RELAY_PORT}, and an IPv6 address in brackets`);
      }
      flags.relay = value;
    } else if (arg === "--app-port") {
      const value = argv[++i] ?? "";
      const port = Number(value);
      if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
        throw new Error("--app-port needs a port from 1 to 65535");
      }
      flags.appPort = port;
    } else {
      throw new Error(`unknown flag ${arg} for monad device expose`);
    }
  }
  if (flags.home && flags.relay !== undefined) {
    throw new Error("--home and --relay are two ways: name one at a time");
  }
  if ((flags.home || flags.relay !== undefined) && flags.appPort !== undefined) {
    throw new Error(`--app-port is for tailscale serve, and says nothing about ${flags.home ? "--home" : "--relay"}`);
  }
  return flags;
}

/** Any HTTP answer at all means the name resolves and the certificate is there. */
export async function probeAddress(address: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${address}/`, { redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.body?.cancel();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** What the command needs from this machine: tailscale, app.json, and the port of a running monadd's door. */
export function tailscaleForExpose(): Omit<DoorDeps, "terminal"> {
  const info = readDaemonInfo();
  return {
    tailscale: findTailscale(),
    configPath: appConfigPath(),
    ...(info?.appPort !== undefined && pidAlive(info.pid) ? { runningAppPort: info.appPort } : {}),
    probe: probeAddress,
  };
}

const NOT_FOUND =
  "tailscale was not found: not on PATH, not in the macOS app, not in Program Files. Install Tailscale, or set MONAD_TAILSCALE_BIN to its command line.";

async function tailscaleState(tailscale: string[]): Promise<TailscaleState | string> {
  const run = await runTailscale(tailscale, ["status", "--json"]);
  // tailscale status exits non-zero when it is logged out or stopped, and still prints the state.
  try {
    return parseStatus(run.stdout);
  } catch (error) {
    const said = run.stderr.trim().split("\n")[0];
    return `tailscale status failed${said ? `: ${said}` : ""} (${error instanceof Error ? error.message : String(error)}). Is Tailscale running?`;
  }
}

async function serveConfig(tailscale: string[]): Promise<unknown | string> {
  const run = await runTailscale(tailscale, ["serve", "status", "--json"]);
  if (run.code !== 0) {
    return `tailscale serve status failed: ${run.stderr.trim().split("\n")[0] || `exit ${run.code}`}`;
  }
  try {
    return run.stdout.trim() === "" ? {} : (JSON.parse(run.stdout) as unknown);
  } catch {
    return "tailscale serve status --json did not answer JSON";
  }
}

/** How the way through Tailscale stands: this computer's address there, and what Tailscale does with that port now. */
interface DoorLook {
  tailscale: string[];
  address: string;
  dnsName: string;
  use: Exclude<PortUse, { kind: "other" }>;
}

/** Asks Tailscale, and changes nothing. Where the door cannot be published, a sentence that says why. */
async function lookAtDoor(tailscale: string[] | undefined): Promise<DoorLook | string> {
  if (!tailscale) {
    return NOT_FOUND;
  }
  const state = await tailscaleState(tailscale);
  if (typeof state === "string") {
    return state;
  }
  if (state.backendState !== "Running") {
    return `Tailscale is not connected (its state is ${state.backendState}). Start it and log in, then run this again.`;
  }
  if (!state.dnsName) {
    return `This machine has no name in Tailscale's DNS. Switch MagicDNS on for the tailnet (${ADMIN_DNS_PAGE}), then run this again.`;
  }
  if (!state.https) {
    return `HTTPS certificates are off in this tailnet. Switch them on in Tailscale's admin console, on the DNS page under HTTPS Certificates (${ADMIN_DNS_PAGE}), then run this again.`;
  }
  const address = `https://${state.dnsName}:${SERVE_PORT}`;
  if (!TailnetAddressSchema.safeParse(address).success) {
    return `${address} cannot be monad's address for phones. They take only a name that ends in .ts.net and has no part that begins with xn--; give this machine such a one in Tailscale, then run this again.`;
  }
  const config = await serveConfig(tailscale);
  if (typeof config === "string") {
    return config;
  }
  if (funnelOn(config, SERVE_PORT)) {
    return `Funnel is on for port ${SERVE_PORT} of this machine, which would put monad's door on the internet. Turn Funnel off for that port first; tailscale funnel status shows it.`;
  }
  const use = portUse(config, SERVE_PORT);
  if (use.kind === "other") {
    return `tailscale serve uses port ${SERVE_PORT} for something else already (tailscale serve status shows it). monad leaves it alone.`;
  }
  return { tailscale, address, dnsName: state.dnsName, use };
}

/**
 * Whether Tailscale leads to monad's door at the address in app.json. That file alone says only that it once did: the person can be
 * signed out since, or have taken the entry away. The door has a port to compare with only while a phone is paired or pairs.
 */
export async function isLedHere({ tailscale, configPath, runningAppPort }: Omit<DoorDeps, "terminal">): Promise<boolean> {
  const config = readAppConfig(configPath);
  if (!isPublished(config)) {
    return false;
  }
  const look = await lookAtDoor(tailscale);
  return (
    typeof look !== "string" &&
    look.address === config?.address &&
    look.use.kind === "monad" &&
    (runningAppPort === undefined || look.use.target === targetOf(runningAppPort))
  );
}

const targetOf = (appPort: number): string => `http://127.0.0.1:${appPort}`;

export async function exposeDoor(deps: DoorDeps & ExposeFlags): Promise<number> {
  const { terminal } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const look = await lookAtDoor(deps.tailscale);
  if (typeof look === "string") {
    say(look);
    return 1;
  }
  const { tailscale, address, dnsName, use } = look;
  const target = targetOf(deps.appPort ?? deps.runningAppPort ?? APP_DEFAULT_PORT);
  if (use.kind === "monad" && use.target !== target) {
    const saved = readAppConfig(deps.configPath);
    say(
      !isPublished(saved)
        ? perhapsAnothers(saved, tailscale, SERVE_PORT, use.target)
        : `tailscale serve forwards port ${SERVE_PORT} to ${use.target}, not to ${target} where monad's door is. Run monad device unexpose first, or pass --app-port.`,
    );
    return 1;
  }

  if (use.kind === "free") {
    say(`This publishes monad's door for phones at ${address}.`);
    say(
      `Tailscale gets an HTTPS certificate for ${dnsName}, which puts this machine's name in the public certificate logs for good. Only devices in the same Tailscale network can connect to that address, and of those only phones you pair get in.`,
    );
    if (!deps.yes) {
      if (!terminal.interactive) {
        say("expose asks before it publishes anything: run it in a terminal, or pass --yes.");
        return 1;
      }
      if (!isYes(await terminal.ask("Publish it? [y/N] "))) {
        say("Nothing was published.");
        return 1;
      }
    }
    const args = ["serve", "--bg", `--https=${SERVE_PORT}`, target];
    say(`Running: ${shown(tailscale, args)}`);
    const run = await runTailscale(tailscale, args, true);
    if (run.code !== 0) {
      say(`tailscale serve failed (exit ${run.code}), so nothing was saved.`);
      if (process.platform === "linux") {
        say("On Linux, tailscale serve needs root, or once: sudo tailscale set --operator=$USER");
      }
      return 1;
    }
  } else {
    say(`tailscale serve already publishes port ${SERVE_PORT} to ${target}.`);
    if (deps.asksAlways) {
      say(`If monad uses that, phones will look for this computer at ${address}. Only devices in the same Tailscale network can connect to that address, and of those only phones you pair get in.`);
      if (!isYes(await terminal.ask("Use it? [y/N] "))) {
        say("Nothing was saved.");
        return 1;
      }
    }
  }

  saveAppAddress(address, deps.configPath);
  say(`Saved ${address} as this computer's address for phones.`);
  if (deps.probe) {
    say("Checking that it answers. The first time, Tailscale gets the certificate now, which can take a minute.");
    const failure = await deps.probe(address);
    say(
      failure === undefined
        ? `${address} answers.`
        : `It does not answer yet (${failure}). If Tailscale is still getting the certificate, give it a minute; monad device pair works once it answers.`,
    );
  }
  say("Next: monad device pair.");
  // Always, because nothing says here for certain whether a phone is paired: monadd may not run.
  say("A paired phone hears of this address the next time that it reaches this computer, at home for instance, and needs no new pairing then. To come this way it has to be in the same Tailscale network.");
  return 0;
}

const ending = (port: number): string[] => ["serve", `--https=${port}`, "off"];

/** Whether app.json says that monad's door is published. The address alone may stay for the ways that need no Tailscale. */
export const isPublished = (config: AppConfig | undefined): boolean => config?.address !== undefined && !config.withdrawn;

/** What is said when the last of all ways for phones was switched off, and nothing while there is another. Null is a home without an app.json. */
export function noWayLeft(config: AppConfig | null | undefined = readAppConfig()): string {
  return config?.address !== undefined || config?.home || config?.relay !== undefined
    ? ""
    : "Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n";
}

/** Of a forward to this machine while the door is not published: nothing here says that monad set it up. */
const perhapsAnothers = (config: AppConfig | undefined, tailscale: string[], port: number, target: string): string =>
  `${config?.withdrawn ? "monad no longer publishes its door through Tailscale" : "No address for phones is saved here"}, and tailscale serve forwards port ${port} to ${target}. monad leaves it alone, because it may be another program's. If it is monad's, this ends it: ${shown(tailscale, ending(port))}`;

export async function unexposeDoor(deps: DoorDeps): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const saved = readAppConfig(deps.configPath);
  const { home, relay } = saved ?? {};
  const code = await withdraw(deps, saved);
  // Whoever takes everything back with this has to hear what it leaves, however Tailscale's way stood and whatever became of it.
  if (home) {
    say("The door for the home network is still open. monad device unexpose --home closes it.");
  }
  if (relay !== undefined) {
    let [before, why]: Array<string | undefined> = [];
    try {
      before = readRelayBefore(relay, relayBeforePath({ MONAD_HOME: dirname(deps.configPath) }))?.before;
    } catch (error) {
      why = ` There is a note of another one from before, which cannot be read: ${error instanceof Error ? error.message : String(error)}.`;
    }
    say(`monadd still calls the relay${before === undefined ? ` at ${relay}` : `s at ${relay} and ${before}`}. monad device unexpose --relay ends that.${why ?? ""}`);
  }
  if (code === 0 && (home || relay !== undefined)) {
    say(
      home
        ? "monad device pair goes on to pair phones, in the network at home."
        : "To pair another phone, run monad device expose or monad device expose --home first.",
    );
  }
  return code;
}

/** Ends Tailscale's way, and that one alone. */
async function withdraw(deps: DoorDeps, saved: AppConfig | undefined): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const port = saved?.address === undefined ? SERVE_PORT : Number(new URL(saved.address).port);
  let removed = false;
  if (!deps.tailscale) {
    say(`${NOT_FOUND} Nothing was changed in Tailscale.`);
  } else {
    const config = await serveConfig(deps.tailscale);
    if (typeof config === "string") {
      say(`${config}. Nothing was changed.`);
      return 1;
    }
    const use = portUse(config, port);
    const args = ending(port);
    if (use.kind === "monad" && !isPublished(saved)) {
      say(perhapsAnothers(saved, deps.tailscale, port, use.target));
      return 1;
    }
    if (use.kind === "monad") {
      say(`Running: ${shown(deps.tailscale, args)}`);
      const run = await runTailscale(deps.tailscale, args, true);
      if (run.code !== 0) {
        say(`tailscale serve failed (exit ${run.code}); the address stays saved.`);
        return 1;
      }
      removed = true;
    } else if (use.kind === "other") {
      say(`tailscale serve uses port ${port} for something that is not monad's door; monad leaves it alone.`);
    } else {
      say(`tailscale serve does not publish port ${port}.`);
    }
  }
  if (saved?.address !== undefined && (saved.home || saved.relay !== undefined)) {
    // The phones go on naming it, whichever way they take. monadd keeps it with each of them, and an older one has it only from here.
    writeAppConfig({ ...saved, withdrawn: true }, deps.configPath);
    say("The address stays saved, because paired phones name it on every way.");
  } else if (saved?.address !== undefined) {
    const { address: _, withdrawn: __, ...rest } = saved;
    writeAppConfig(rest, deps.configPath);
    say("Removed the address: phones cannot reach monad here until monad device expose runs again.");
    say("Paired phones stay paired; monad device list shows them, and monad device revoke removes one.");
  } else if (!removed) {
    say("monad's door was not published through Tailscale.");
  }
  return 0;
}
