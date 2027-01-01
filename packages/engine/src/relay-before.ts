import { closeSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { RelayAddressSchema } from "@aaroncx/protocol";
import { z } from "zod";
import { appConfigPath, ensureAppConfig, saveAppWay } from "./app-config.ts";
import { checkOwnFile, replaceOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/**
 * $MONAD_HOME/relay-before.json: the relay that monadd goes on calling beside the one in app.json, because phones that are out may know only
 * that one (decision record 0023, "When the relay moves"). A file of its own and no field of app.json, because an older monadd refuses an
 * app.json with a field that it does not know, and then no phone gets in. That one leaves this file alone and calls the present relay.
 */
export function relayBeforePath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "relay-before.json");
}

const RelayBeforeSchema = z.object({ relay: RelayAddressSchema, before: RelayAddressSchema });

/**
 * The relay from before, where the file was written for `relay`, the one in app.json. Otherwise somebody has named another one since, an
 * older monadd or a person in the file, and what was before that one is over: nothing that somebody ended comes back.
 */
export function readRelayBefore(relay: string | undefined, path = relayBeforePath()): string | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      checkOwnFile(fd, path, "monadd");
      const noted = RelayBeforeSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
      return noted.relay === relay && noted.before !== relay ? noted.before : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Names the relay in app.json, with null for none, and the one that is called beside it. Each step leaves something that is true: a file for a
 * relay that app.json does not name counts for nothing, so it is written first and removed last.
 */
export function saveAppRelays(relay: string | null, before: string | undefined, configPath = appConfigPath()): void {
  const path = join(dirname(configPath), "relay-before.json");
  // One that cannot be read throws here, before anything was changed.
  ensureAppConfig(configPath);
  if (relay !== null && before !== undefined) {
    replaceOwnFile(path, `${JSON.stringify({ relay, before })}\n`);
  }
  saveAppWay({ relay }, configPath);
  if (relay === null || before === undefined) {
    rmSync(path, { force: true });
  }
}
