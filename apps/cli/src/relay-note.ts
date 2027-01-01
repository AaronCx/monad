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

/** Those in the note that are none of these. */
export const othersThan = (note: Note, ...these: (Saved | undefined)[]): Saved[] => savedOnes(note).filter((one) => !these.some((each) => each?.server === one.server && each?.address === one.address));

/** The same, and the one at `address` is the first where it is among them. */
export const withFirst = (relays: Saved[], address: string | undefined): Saved[] => [...relays.filter((one) => one.address === address), ...relays.filter((one) => one.address !== address)];

/** A server that was ordered and whose relay never answered. One of those that are in the note with a relay, by another name, is none. */
export async function openOrder(note: Note): Promise<string | undefined> {
  const host = note.ordered?.host;
  return host === undefined || (await Promise.all(savedOnes(note).map((one) => isSameHost(hostOf(one), host)))).includes(true) ? undefined : host;
}

/** The open order, where that is of the server at `host`, by whatever name. To look names up can take a while, so who writes the note reads it behind this. */
export async function orderAt(home: string, host: string): Promise<string | undefined> {
  const { ordered } = readNote(home);
  return ordered !== undefined && (await isSameHost(host, ordered.host)) ? ordered.host : undefined;
}

/**
 * Notes where the relay is now. `known` is what the note had of that server until now. Of the others the one that monadd `keeps` beside it is the one
 * from before then, or else the last one. An order of another server that is still open stays.
 */
export async function noteRelay(home: string, saved: Saved, { known, keeps }: { known?: Saved; keeps?: string }): Promise<void> {
  const done = await orderAt(home, hostOf(saved));
  const note = readNote(home);
  writeNote(home, { saved, before: withFirst(othersThan(note, known, saved), keeps)[0], ordered: note.ordered?.host === done ? undefined : note.ordered });
}

/** Takes one of the two out of the note as that is now, or the order of the server at `order`. All else in it stays, whoever noted it. */
export function forget(home: string, { one, order }: { one?: Saved; order?: string }): void {
  const note = readNote(home);
  const [saved, before] = othersThan(note, one);
  writeNote(home, { saved, before, ordered: note.ordered?.host === order ? undefined : note.ordered });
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

/**
 * What phones are told of this server. Undefined where that leads to the present one by now, as a name does that was moved there: then the note has both
 * servers with it, and whoever calls it gets to the present one.
 */
export const addressOf = ({ saved }: Note, one: Saved | undefined): string | undefined =>
  one !== undefined && saved?.address === one.address && othersThan({ saved }, one).length > 0 ? undefined : one?.address;

export const hostOf = ({ address }: Saved): string => relayPlace(address)?.host ?? address;

/** What install noted of the relay at `address`, or undefined where it did not put it there. */
function savedAt(home: string, address: string): Saved | undefined {
  try {
    const note = readNote(home);
    // monadd can call the relay of an order already, where somebody ended the command before that was noted.
    return savedOnes(note).find((one) => one.address === address) ?? (note.ordered?.host === hostOf({ address }) ? { address } : undefined);
  } catch {
    // Said by the commands that need the note.
    return undefined;
  }
}

/**
 * The command that ends a relay that install noted. Where nobody can sign in, because the server is gone or came without ssh, it only has this computer
 * forget it.
 */
export const uninstalls = (one: Saved, isGone = false): string => `monad relay uninstall ${nameOf(one)}${isGone || one.server === undefined ? " --gone" : ""}`;

/** What a command takes for a server that install noted. Without a name for ssh that is its address, which goes with --gone. */
export const nameOf = (one: Saved): string => one.server ?? hostOf(one);

/** Behind every word to delete a server, because one that is deleted does not come back: the start script can have let in another computer too. */
export const UNLESS_USED = "unless another computer of yours uses it";
/** And where nobody answers at its address, which nobody can tell from a server that has another address by now. */
export const UNLESS_SAME = "unless the new relay is on it, because it only got another address, or another computer of yours uses it";

/**
 * What ends the line to the old relay at `address`, in words that end a sentence. Where install put it on its server by ssh, the command also takes it
 * off there. A server without ssh is ended at its provider first, where its relay answers. Of one that is `silent` nobody knows whether there is
 * something to end (stillToEnd), and one that is `gone` takes no ssh.
 */
export function endsOldLine(home: string, address: string, old: "answers" | "silent" | "gone"): string {
  const one = savedAt(home, address);
  return one && one.server === undefined && old === "answers"
    ? `delete the server of the old one at the provider, ${UNLESS_USED}, and then this ends the line to it: ${uninstalls(one)}`
    : `this ends the line to the old one: ${one === undefined ? `monad device unexpose --relay ${address}` : uninstalls(one, old === "gone")}`;
}

/** What is to do besides where the old relay at `address` does not answer and its server can still run. `isNeeded` while a phone has not heard of the new one. */
export function stillToEnd(home: string, address: string, isNeeded: boolean): string[] {
  const one = savedAt(home, address);
  const ifItRuns = "If the server of the old one still runs,";
  const once = "Once every phone has heard of the new one,";
  if (one === undefined || (one.server !== undefined && !isNeeded)) {
    return [];
  }
  return one.server !== undefined
    ? [`${ifItRuns} what monad put there is open to everybody. ${once} this takes it off and ends the line: ${uninstalls(one)}`]
    : [`${ifItRuns} it costs what it costs. ${isNeeded ? `${once} delete` : "Delete"} it at the provider, ${UNLESS_SAME}.${isNeeded ? ` Then run: ${uninstalls(one)}` : ""}`];
}

/** The command that makes the relay at `address` the present one again, while monadd still calls it beside another one. */
export function goesBackTo(home: string, address: string): string {
  const one = savedAt(home, address);
  return one === undefined ? `monad device expose --relay ${address}` : `monad relay install ${one.server ?? `--address ${hostOf(one)}`}`;
}
