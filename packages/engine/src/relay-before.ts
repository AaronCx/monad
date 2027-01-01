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

const RelayBeforeSchema = z
  .object({
    /** The one in app.json for which this counts. */
    relay: RelayAddressSchema,
    before: RelayAddressSchema,
    /** The one of the two that monadd found on this computer and not at its address, where that is known. */
    here: RelayAddressSchema.optional(),
  })
  .refine(({ relay, before }) => relay !== before);
export type RelayBefore = z.infer<typeof RelayBeforeSchema>;

/** One for each relay that app.json can name at this moment: two only while that is being written. */
const FileSchema = z.array(RelayBeforeSchema);

function readFile(path: string): RelayBefore[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  try {
    checkOwnFile(fd, path, "monadd");
    try {
      return FileSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
    } catch {
      throw new Error(`${path} is not what monadd wrote`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The relay from before, where the file was written for `relay`, the one in app.json. Otherwise somebody has named another one since, an
 * older monadd or a person in the file, and what was before that one is over: nothing that somebody ended comes back. Throws where nobody can make
 * anything of the file, or another user could have written it: then there was a relay, and nobody can say which.
 */
export function readRelayBefore(relay: string | undefined, path = relayBeforePath()): RelayBefore | undefined {
  return readFile(path).find((noted) => noted.relay === relay);
}

/**
 * Names the relay in app.json, with null for none, and the one that is called beside it, with `here` where one of the two is on this computer. Each
 * step leaves something that is true: while app.json is written this file has what counts before it and what counts behind it.
 */
export function saveAppRelays(relay: string | null, { before, here }: { before?: string; here?: string } = {}, configPath = appConfigPath()): void {
  const path = join(dirname(configPath), "relay-before.json");
  // One that cannot be read throws here, before anything was changed.
  const { relay: present } = ensureAppConfig(configPath);
  const write = (notes: RelayBefore[]): void => replaceOwnFile(path, `${JSON.stringify(notes)}\n`);
  if (relay === null || before === undefined) {
    saveAppWay({ relay }, configPath);
    rmSync(path, { force: true });
    return;
  }
  const next = { relay, before, ...(here === relay || here === before ? { here } : {}) };
  write([next, ...(relay === present ? [] : notedFor(present, path))]);
  saveAppWay({ relay }, configPath);
  write([next]);
}

/** What the file has for the relay that app.json still names. A file that nobody can read has nothing that could be kept. */
function notedFor(relay: string | undefined, path: string): RelayBefore[] {
  try {
    return readFile(path).filter((noted) => noted.relay === relay);
  } catch {
    return [];
  }
}
