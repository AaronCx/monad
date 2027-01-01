import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceOwnFile } from "@aaroncx/engine";
import { RelayAddressSchema, relayPlace } from "@aaroncx/protocol";
import { isSameHost, placeText } from "./relay-ask.ts";
import { isSshTarget, type Ssh } from "./ssh.ts";

/** $MONAD_HOME/relay.json: what `monad relay install` noted, for the commands that come later (decision record 0023, "A server by one command"). Nothing in it is a secret. */

/** A server of the person's with a relay on it, as far as an install put it there. */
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
  /** Where this computer's relay is. */
  saved?: Saved;
  /** Where it was before, until what runs there has ended. */
  before?: Saved;
  ordered?: Ordered;
}

const notePath = (home: string): string => join(home, "relay.json");

/** One of the two relays as the file has it, or undefined where it is not that. The file may have been edited, and `server` goes to ssh. */
function savedIn({ server, address, named }: Partial<Saved>): Saved | undefined {
  return (server === undefined || (typeof server === "string" && isSshTarget(server))) && RelayAddressSchema.safeParse(address).success
    ? { ...(server === undefined ? {} : { server }), address: address as string, ...(named === true ? { named } : {}) }
    : undefined;
}

function orderedIn({ host, ports }: Partial<Ordered>): Ordered | undefined {
  return typeof host === "string" && Array.isArray(ports) && ports.length > 0 && ports.every((port) => relayPlace(placeText(host, port)) !== undefined) ? { host, ports } : undefined;
}

export function readNote(home: string): Note {
  const path = notePath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let file: Partial<Saved> & { before?: Partial<Saved> | null; ordered?: Partial<Ordered> | null } = {};
  try {
    file = JSON.parse(text) ?? {};
  } catch {
    // Said below.
  }
  const { before, ordered, ...present } = file;
  const isThere = Object.keys(present).length > 0;
  const note: Note = { saved: isThere ? savedIn(present) : undefined, before: savedIn(before ?? {}), ordered: orderedIn(ordered ?? {}) };
  // Nothing in it is passed over: each part that is there has to be one, and something has to be there. There is no relay from before without a present one.
  if ((isThere || before !== undefined || ordered === undefined) && !note.saved || (before !== undefined && !note.before) || (ordered !== undefined && !note.ordered)) {
    throw new Error(`${path} is not what monad relay install wrote. Remove that file, and name the server in the command`);
  }
  return note;
}

/** Writes all of it anew. Where there is no present relay any more, the one from before has its place. Where nothing is left, the file goes. */
export function writeNote(home: string, { ordered, ...note }: Note): void {
  const [saved, before] = savedOnes(note);
  if (saved === undefined && ordered === undefined) {
    rmSync(notePath(home), { force: true });
  } else {
    replaceOwnFile(notePath(home), `${JSON.stringify({ ...saved, before, ordered }, null, 2)}\n`);
  }
}

/** The relays in the note, the present one first. */
export const savedOnes = ({ saved, before }: Note): Saved[] => [saved, before].filter((one) => one !== undefined);

/** Whether the two are of one server, of which monad knows by either what it knows by the other. */
const isSameNote = (one: Saved | undefined, other: Saved): boolean => one?.server === other.server && one?.address === other.address;

/** Those in the note that are not this one. */
export const othersThan = (note: Note, one: Saved | undefined): Saved[] => savedOnes(note).filter((other) => one === undefined || !isSameNote(one, other));

/** Takes one of the two out of the note. An order that is still open stays. */
export function forgetSaved(home: string, one: Saved): void {
  const note = readNote(home);
  const [saved, before] = othersThan(note, one);
  writeNote(home, { saved, before, ordered: note.ordered });
}

/** What install noted of the server that ssh goes to for its target. */
export async function savedOf(home: string, ssh: Ssh): Promise<Saved | undefined> {
  for (const one of savedOnes(readNote(home))) {
    // Without a server no name that ssh has for it is known here, only where it is.
    if (await (one.server === undefined ? isSameHost((await ssh.host()) ?? "", hostOf(one)) : ssh.isAlso(one.server))) {
      return one;
    }
  }
  return undefined;
}

export const hostOf = ({ address }: Saved): string => relayPlace(address)?.host ?? address;

/** What install noted of the relay at `address`, or undefined where it did not put it there. */
function savedAt(home: string, address: string): Saved | undefined {
  try {
    return savedOnes(readNote(home)).find((one) => one.address === address);
  } catch {
    // Said by the commands that need the note.
    return undefined;
  }
}

/** The command that ends a relay which install noted. Without ssh it only has this computer forget the server, which is ended at its provider. */
export const uninstalls = (one: Saved): string => `monad relay uninstall ${one.server ?? `${hostOf(one)} --gone`}`;

/** The command that ends the line to the relay at `address`, and that also takes the relay off its server where install put it there by ssh. */
export function endsLineTo(home: string, address: string): string {
  const one = savedAt(home, address);
  return one === undefined ? `monad device unexpose --relay ${address}` : uninstalls(one);
}

/** The command that makes the relay at `address` the present one again, while monadd still calls it beside another one. */
export function goesBackTo(home: string, address: string): string {
  const one = savedAt(home, address);
  return one === undefined ? `monad device expose --relay ${address}` : `monad relay install ${one.server ?? `--address ${hostOf(one)}`}`;
}
