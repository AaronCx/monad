import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceOwnFile } from "@aaroncx/engine";
import { RelayAddressSchema, relayPlace } from "@aaroncx/protocol";
import { addressesOf, placeText } from "./relay-ask.ts";
import { isSshTarget, type Ssh } from "./ssh.ts";

/** What `monad relay install` notes for the commands that come later (decision record 0023, "A server by one command"). Nothing in it is a secret. */

/** The relay that monadd calls, as far as an install put it there. */
export interface Saved {
  /** Whom ssh calls. None where the relay came by a start script in the order of the server: monad never signed in there. */
  server?: string;
  /** What phones are told. */
  address: string;
  /** Somebody named the host in `address`, for instance because ssh goes another way. It stays until he names another one. */
  named?: true;
}

/** A server that somebody ordered with monad's start script in it, and whose relay did not answer yet. */
export interface Ordered {
  host: string;
  /** Those that stand in its script, in that order. */
  ports: number[];
}

export interface Note {
  saved?: Saved;
  ordered?: Ordered;
}

const notePath = (home: string): string => join(home, "relay.json");

// The file may have been edited, and `server` goes to ssh.
const isSaved = ({ server, address }: Partial<Saved>): boolean => (server === undefined || (typeof server === "string" && isSshTarget(server))) && RelayAddressSchema.safeParse(address).success;
const isOrdered = ({ host, ports }: Partial<Ordered>): boolean =>
  typeof host === "string" && Array.isArray(ports) && ports.length > 0 && ports.every((port) => relayPlace(placeText(host, port)) !== undefined);

export function readNote(home: string): Note {
  const path = notePath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let note: Note = {};
  try {
    const { ordered, ...saved } = (JSON.parse(text) ?? {}) as Partial<Saved> & { ordered?: Ordered };
    note = { ...(Object.keys(saved).length > 0 ? { saved: saved as Saved } : {}), ...(ordered ? { ordered } : {}) };
  } catch {
    // Said below.
  }
  const { saved, ordered } = note;
  if ((!saved && !ordered) || (saved && !isSaved(saved)) || (ordered && !isOrdered(ordered))) {
    throw new Error(`${path} is not what monad relay install wrote. Remove that file, and name the server in the command`);
  }
  return note;
}

/** Writes all of it anew. Where nothing is left of it, the file goes. */
export function writeNote(home: string, { saved, ordered }: Note): void {
  if (saved === undefined && ordered === undefined) {
    rmSync(notePath(home), { force: true });
  } else {
    replaceOwnFile(notePath(home), `${JSON.stringify({ ...saved, ordered }, null, 2)}\n`);
  }
}

/** What install noted of the server that ssh goes to for its target. */
export async function savedOf(home: string, ssh: Ssh): Promise<Saved | undefined> {
  const { saved } = readNote(home);
  if (saved === undefined) {
    return undefined;
  }
  if (saved.server !== undefined) {
    return (await ssh.isAlso(saved.server)) ? saved : undefined;
  }
  // No name that ssh has for it is known here, only where it is.
  const [there = "", here = ""] = [await ssh.host(), relayPlace(saved.address)?.host];
  const addresses = await addressesOf(here);
  return there === here || (await addressesOf(there)).some((each) => addresses.includes(each)) ? saved : undefined;
}
