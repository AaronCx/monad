import { hostname } from "node:os";
import { MachineNameSchema } from "@aaroncx/protocol";

/** A name in a Mac's settings: the one under General, About, or the one in its network. Undefined when it does not say one within two seconds. */
function inSettings(which: "ComputerName" | "LocalHostName" = "ComputerName"): string | undefined {
  try {
    const { success, stdout } = Bun.spawnSync(["/usr/sbin/scutil", "--get", which], { stdin: "ignore", stderr: "ignore", timeout: 2_000 });
    return success ? stdout.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a phone calls this computer where nobody gave it a name for phones: on a Mac the one from its settings, and elsewhere, or where
 * a phone would not take that one, the host name. Without the ".local" that a network in a house puts behind it.
 */
export function computerName({ host = hostname(), platform = process.platform, settings = inSettings } = {}): string {
  const own = platform === "darwin" ? MachineNameSchema.safeParse(settings() ?? "").data : undefined;
  const name = own ?? host;
  return name.replace(/\.local$/i, "") || name;
}

/**
 * What this computer answers to in a network without a server for names, as "studio.local": on a Mac what its settings say, and
 * elsewhere the first part of the host name. Undefined when that cannot be one.
 */
export function localName({ host = hostname(), platform = process.platform, settings = () => inSettings("LocalHostName") } = {}): string | undefined {
  const own = platform === "darwin" ? settings()?.trim() : undefined;
  const label = (own || host).split(".", 1)[0]?.toLowerCase() ?? "";
  return /^[a-z0-9-]{1,63}$/.test(label) ? `${label}.local` : undefined;
}
