import { hostname } from "node:os";
import { MachineNameSchema } from "@aaroncx/protocol";

/** The name in a Mac's settings, under General, About. Undefined when it does not say one within two seconds. */
function inSettings(): string | undefined {
  try {
    const { success, stdout } = Bun.spawnSync(["/usr/sbin/scutil", "--get", "ComputerName"], { stdin: "ignore", stderr: "ignore", timeout: 2_000 });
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
