import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

/**
 * MONAD_APP_TEST=1 lets the app listener take its loopback Host of the actual port, requests without
 * Tailscale's headers, and software keys, so tests and the simulator can pair without Tailscale or a Secure
 * Enclave (decision record 0014). Exactly "1" turns it on; any other value leaves it off.
 */
export const APP_TEST_ENV = "MONAD_APP_TEST";

export function appTestMode(env: Record<string, string | undefined> = process.env): boolean {
  return env[APP_TEST_ENV] === "1";
}

/** In test mode alone: the port of the door for the home network, so that a phone finds it there again after a restart. */
export const APP_TEST_HOME_PORT_ENV = "MONAD_APP_TEST_HOME_PORT";

/** 0 without one: any that is free. Undefined for what is no port. */
export function testHomePort(env: Record<string, string | undefined> = process.env): number | undefined {
  const value = env[APP_TEST_HOME_PORT_ENV] ?? "0";
  return /^\d{1,5}$/.test(value) && Number(value) <= 65_535 ? Number(value) : undefined;
}

/**
 * True when `stateDir` is the default state directory (~/.monad) however it is written: relative, through a
 * link, or in another case where the file system ignores case. monadd refuses test mode there, so a real
 * monadd with real devices never runs with the test mode's openings.
 */
export function isDefaultStateDir(
  stateDir: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  const spellings = (path: string): string[] => {
    const forms = [nodePath.resolve(path)];
    try {
      forms.push(realpathSync.native(path));
    } catch {
      // Not there yet: its resolved form is all there is.
    }
    return forms.map((form) => (platform === "win32" || platform === "darwin" ? form.toLowerCase() : form));
  };
  const theDefault = spellings(nodePath.join(home, ".monad"));
  return spellings(stateDir).some((form) => theDefault.includes(form));
}
