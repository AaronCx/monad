import { appConfigPath, ensureAppConfig, monadStateDir, writeAppConfig } from "@aaroncx/engine";
import { type DeviceSummary, MachineNameSchema, type WaysResponse } from "@aaroncx/protocol";
import { daemonPairingControl, type PairingControl } from "./app-control.ts";
import { ensureDaemon } from "./daemon.ts";
import { exposeDoor, parseExposeFlags, tailscaleForExpose, unexposeDoor } from "./expose.ts";
import { exposeHome, homeLine, unexposeHome } from "./home-door.ts";
import { pairDevice } from "./pair.ts";
import { isOnThisMac } from "./relay-note.ts";
import { exposeRelay, relayLines, unexposeRelay, whoHeard } from "./relay-way.ts";
import { displayText, localTime, nameKey } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad device`: pair a phone, list and revoke paired ones, and publish monad's door for phones in the
 * Tailscale network (decision record 0014), open it in the home network, or lead a relay to it (0023).
 */

export function deviceUsage(): string {
  return [
    "Usage: monad device <command>",
    "",
    "  pair [--name <text>]        pair a phone: it scans a code (or takes the link), then you type",
    "                              here the six digits it shows, and on the phone the four that",
    "                              come then. --name sets the name the phone shows for this",
    "                              computer (kept in app.json)",
    "  list                        the paired phones",
    "  revoke <name or id>         a phone's key stops working, and its connections end within seconds",
    "  expose [--yes] [--app-port N]",
    "                              publish monad's door for phones in your Tailscale network,",
    "                              with tailscale serve on port 7443 (asks first)",
    "  expose --home [--yes]       open monad's own door for phones in the home network, port",
    "                              7333: they pair and come without Tailscale (asks first)",
    "  expose --relay <host:port> [--yes]",
    "                              have monadd call a relay of yours (monad relay), through which",
    "                              paired phones come from anywhere, without Tailscale (asks first)",
    "  unexpose [--home | --relay [<host:port>]]",
    "                              undo one of them. While the relay moves monadd calls two, and",
    "                              with the address of one only that one ends",
  ].join("\n");
}

/** The devices as a table: name, key, paired, last seen, id. */
export function deviceTable(devices: readonly DeviceSummary[]): string[] {
  return aligned([
    ["NAME", "KEY", "PAIRED", "LAST SEEN", "ID"],
    ...devices.map((d) => [displayText(d.name), d.keyKind, localTime(d.pairedAt), localTime(d.lastSeenAt), d.id]),
  ]);
}

/** Rows with one width per column. */
export function aligned(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => Array.from(row[column] ?? "").length))) ?? [];
  return rows.map((row) =>
    row
      .map((cell, column) => (column === row.length - 1 ? cell : cell + " ".repeat((widths[column] ?? 0) - Array.from(cell).length)))
      .join("  "),
  );
}

/** What is wrong with a relay on this Mac its own command finds out. */
const moreOnThisMac = ({ relay }: WaysResponse, home: string): string[] => (relay?.state === "unreachable" && isOnThisMac(home, relay.address) ? ["monad relay status says more."] : []);

export async function listDevices(control: PairingControl, terminal: Terminal, home = monadStateDir()): Promise<number> {
  const devices = await control.devices();
  terminal.write(devices.length === 0 ? "No phone is paired. monad device pair pairs one.\n" : `${deviceTable(devices).join("\n")}\n`);
  // An older monadd knows no ways, and says so.
  const now = await control.ways();
  for (const line of now.ok ? [...homeLine(now.ways), ...relayLines(now.ways, home), ...moreOnThisMac(now.ways, home), ...(await whoHeard(now.ways, devices, home))] : []) {
    terminal.write(`${line}\n`);
  }
  return 0;
}

/** The devices `target` can mean: one id exactly, or every device with that name, or the ids it begins. */
export function matchDevices(devices: readonly DeviceSummary[], target: string): DeviceSummary[] {
  const exact = devices.filter((d) => d.id === target);
  if (exact.length > 0) {
    return exact;
  }
  const key = nameKey(target);
  const named = key === undefined ? [] : devices.filter((d) => nameKey(d.name) === key);
  if (named.length > 0) {
    return named;
  }
  return target.length >= 8 ? devices.filter((d) => d.id.startsWith(target.toLowerCase())) : [];
}

export async function revokeDevice(control: PairingControl, terminal: Terminal, target: string): Promise<number> {
  const devices = await control.devices();
  const matches = matchDevices(devices, target);
  let device: DeviceSummary | undefined;
  if (matches.length === 0) {
    terminal.write(`No paired phone is called ${displayText(target)} or has that id. monad device list shows them.\n`);
    return 1;
  }
  if (matches.length === 1) {
    device = matches[0];
  } else {
    terminal.write(`${matches.length} paired phones fit ${displayText(target)}:\n`);
    const table = deviceTable(matches);
    terminal.write(`     ${table[0]}\n`);
    matches.forEach((_, i) => {
      terminal.write(`  ${String(i + 1).padStart(2)} ${table[i + 1]}\n`);
    });
    if (!terminal.interactive) {
      terminal.write("Give the id of the one to revoke: monad device revoke <id>.\n");
      return 1;
    }
    const answer = await terminal.ask(`Which one? 1 to ${matches.length}, or Enter for none: `);
    const index = Number(answer?.trim()) - 1;
    device = answer?.trim() ? matches[index] : undefined;
    if (!device || !Number.isInteger(index)) {
      terminal.write("Nothing was revoked.\n");
      return 1;
    }
  }
  const chosen = device as DeviceSummary;
  const revoked = await control.revoke(chosen.id);
  if (!revoked.ok) {
    terminal.write(
      revoked.code === "unknown_device"
        ? `${displayText(chosen.name)} is no longer paired.\n`
        : `monadd did not revoke ${displayText(chosen.name)}: ${revoked.error}.\n`,
    );
    return 1;
  }
  terminal.write(
    `Revoked ${displayText(revoked.device.name)} (${revoked.device.id}): its key no longer works, and its connections end within seconds.\n`,
  );
  terminal.write(
    "If the phone is lost, revoke it on each of your computers, and remove it from your Tailscale network: that shuts it out of all of them at once, but for those with a way of monad's own (monad device expose --home or --relay). To stop a relay shuts out every phone that comes through it.\n",
  );
  return 0;
}

/** --name for pair: the name the phone shows for this computer, kept in app.json. */
function setMachineName(raw: string): string {
  const parsed = MachineNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("--name needs 1 to 64 characters, no control, text-direction or invisible characters");
  }
  const path = appConfigPath();
  const config = ensureAppConfig(path);
  writeAppConfig({ ...config, name: parsed.data }, path);
  return parsed.data;
}

function parsePairFlags(argv: string[]): { name?: string } {
  const flags: { name?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--name") {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error("--name needs a name");
      }
      flags.name = value;
    } else {
      throw new Error(`unknown flag ${arg} for monad device pair`);
    }
  }
  return flags;
}

export async function cmdDevice(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const terminal = processTerminal();
  switch (sub) {
    case "pair": {
      const flags = parsePairFlags(rest);
      if (!terminal.interactive) {
        throw new Error(
          "monad device pair needs a terminal on stdin and stdout: the person at this computer types the digits the phone shows",
        );
      }
      if (flags.name !== undefined) {
        terminal.write(`This computer shows as ${displayText(setMachineName(flags.name))} on the phone.\n`);
      }
      return await pairDevice({ control: daemonPairingControl(await ensureDaemon()), terminal });
    }
    case "list":
      if (rest.length > 0) {
        throw new Error("monad device list takes no arguments");
      }
      return await listDevices(daemonPairingControl(await ensureDaemon()), terminal);
    case "revoke": {
      const [target, ...extra] = rest;
      if (target === undefined || target.startsWith("-") || extra.length > 0) {
        throw new Error("monad device revoke needs one name or id (see monad device list)");
      }
      return await revokeDevice(daemonPairingControl(await ensureDaemon()), terminal, target);
    }
    case "expose": {
      const { home, relay, ...flags } = parseExposeFlags(rest);
      if (home) {
        return await exposeHome({ control: daemonPairingControl(await ensureDaemon()), terminal, yes: flags.yes });
      }
      if (relay !== undefined) {
        return await exposeRelay({ control: daemonPairingControl(await ensureDaemon()), terminal, yes: flags.yes, address: relay });
      }
      return await exposeDoor({ ...tailscaleForExpose(), terminal, ...flags });
    }
    case "unexpose":
      if (rest.length === 1 && rest[0] === "--home") {
        return await unexposeHome({ control: daemonPairingControl(await ensureDaemon()), terminal });
      }
      if (rest[0] === "--relay" && (rest.length === 1 || (rest.length === 2 && rest[1] !== "--home"))) {
        // Read as `expose` reads it, so that both take the same address for one relay.
        const address = rest.length === 1 ? undefined : parseExposeFlags(rest).relay;
        return await unexposeRelay({ control: daemonPairingControl(await ensureDaemon()), terminal, address });
      }
      if (rest.length > 0) {
        throw new Error("monad device unexpose takes no arguments but --home or --relay, one at a time, and behind --relay the address of one");
      }
      return await unexposeDoor({ ...tailscaleForExpose(), terminal });
    case undefined:
    case "--help":
    case "-h":
    case "help":
      terminal.write(`${deviceUsage()}\n`);
      return sub === undefined ? 1 : 0;
    default:
      throw new Error(`unknown device command ${sub}\n\n${deviceUsage()}`);
  }
}
