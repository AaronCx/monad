import { appConfigPath, ensureAppConfig, writeAppConfig } from "@aaroncx/engine";
import { cleanDisplayName, type DeviceSummary, MachineNameSchema } from "@aaroncx/protocol";
import { daemonPairingControl, type PairingControl } from "./app-control.ts";
import { ensureDaemon } from "./daemon.ts";
import { exposeDoor, parseExposeFlags, tailscaleForExpose, unexposeDoor } from "./expose.ts";
import { pairDevice } from "./pair.ts";
import { displayText } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad device`: pair a phone, list and revoke paired ones, and publish monad's door for phones in the
 * Tailscale network (decision record 0014).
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
    "  unexpose                    undo expose",
  ].join("\n");
}

export function localTime(iso: string | undefined): string {
  if (iso === undefined) {
    return "never";
  }
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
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

export async function listDevices(control: PairingControl, terminal: Terminal): Promise<number> {
  const devices = await control.devices();
  if (devices.length === 0) {
    terminal.write("No phone is paired. monad device pair pairs one.\n");
    return 0;
  }
  terminal.write(`${deviceTable(devices).join("\n")}\n`);
  return 0;
}

/** Folds a name as a person would compare it: cleaned like the phone's own, then without case. */
function nameKey(name: string): string | undefined {
  return cleanDisplayName(name, 1000)?.toLowerCase();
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
  terminal.write("If the phone is lost, remove it from your Tailscale network too: that shuts it out of every machine at once.\n");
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
    case "expose":
      return await exposeDoor({ ...tailscaleForExpose(), terminal, ...parseExposeFlags(rest) });
    case "unexpose":
      if (rest.length > 0) {
        throw new Error("monad device unexpose takes no arguments");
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
