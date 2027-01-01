import { launchd } from "./launchd.ts";
import { isUsualStateDir, type Starter } from "./starter.ts";
import { SYSTEMD_PROGRAMS_ENV, systemd } from "./systemd.ts";
import { WINDOWS_PROGRAMS_ENV, windowsTask } from "./windows-task.ts";

const OF_SYSTEM: Partial<Record<NodeJS.Platform, Starter>> = { darwin: launchd, linux: systemd, win32: windowsTask };

/** Who starts monadd by itself on this computer. Undefined where monad knows nobody for that. Made-up programs of a test say whose they are. */
export function starterHere(): Starter | undefined {
  const made = [[SYSTEMD_PROGRAMS_ENV, systemd], [WINDOWS_PROGRAMS_ENV, windowsTask]] as const;
  return made.find(([name]) => process.env[name]?.trim())?.[1] ?? OF_SYSTEM[process.platform];
}

/** The same, where it has the monadd of this state directory. */
export function starterInUse(): Starter | undefined {
  const starter = isUsualStateDir() ? starterHere() : undefined;
  return starter?.has() ? starter : undefined;
}
