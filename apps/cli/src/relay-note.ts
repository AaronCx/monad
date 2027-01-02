import { existsSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { type RelayHere, readRelayHere, readOwnFile, relayHereFile, relayHereNote, relayHerePath, replaceOwnFile, type ServerBeside } from "@aaroncx/engine";
import { RelayAddressSchema, relayPlace } from "@aaroncx/protocol";
import { addressesOf, placeText } from "./relay-ask.ts";
import { isSshTarget, type Ssh } from "./ssh.ts";

/** $MONAD_HOME/relay.json: what `monad relay install` noted, for the commands that come later (decision record 0023, "A server by one command"). Nothing in it is a secret. */

/** A relay of the person's, as far as an install put it where it is: on a server, or on this Mac. */
export interface Saved {
  /** Whom ssh calls. None where the relay came by a start script in the order of the server: monad never signed in there. */
  server?: string;
  /** There is no server: the relay runs on this Mac (relay-here.ts). */
  here?: true;
  /** What phones are told. */
  address: string;
  /** Somebody named the host in `address`, for instance because ssh goes another way. It stays until he names another one. */
  named?: true;
  /** Where a name in `address` led when the relay was seen there, as numbers, and ssh too where there is a `server`. An older note does not have it. */
  at?: string[];
}

/** A server that somebody ordered with monad's start script in it, and whose relay did not answer yet. */
export interface Ordered {
  host: string;
  /** Those that stand in its script, in that order. */
  ports: number[];
  /** Where a name in `host` led when this was noted. */
  at?: string[];
}

export interface Note {
  /** Where this computer's relay is. */
  saved?: Saved;
  /** Where it was before, until what runs there has ended. */
  before?: Saved;
  ordered?: Ordered;
}

const notePath = (home: string): string => join(home, "relay.json");

const areNumbers = (at: unknown): boolean => at === undefined || (Array.isArray(at) && at.length > 0 && at.every((each) => typeof each === "string" && isIP(each) !== 0));

/** One of the two relays as the file has it, or undefined where it is not that. The file may have been edited, and `server` goes to ssh. */
function savedIn({ server, here, address, named, at }: Partial<Saved>): Saved | undefined {
  return (server === undefined || (typeof server === "string" && isSshTarget(server) && here !== true)) && RelayAddressSchema.safeParse(address).success && areNumbers(at)
    ? { ...(server === undefined ? {} : { server }), ...(here === true ? { here } : {}), address: address as string, ...(named === true ? { named } : {}), ...(at && { at }) }
    : undefined;
}

function orderedIn({ host, ports, at }: Partial<Ordered>): Ordered | undefined {
  return typeof host === "string" && Array.isArray(ports) && ports.length > 0 && ports.every((port) => relayPlace(placeText(host, port)) !== undefined) && areNumbers(at)
    ? { host, ports, ...(at && { at }) }
    : undefined;
}

/** Throws where nobody can make anything of the file, and where somebody else can have written it: ssh calls who stands there, and it says where this Mac is. */
export function readNote(home: string): Note {
  const path = notePath(home);
  if (!existsSync(path)) {
    return {};
  }
  const text = readOwnFile(path, "monad");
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
    throw new Error(`${path} is not what monad relay install wrote. Remove that file, and name the server in the command, or pass --here for the relay on this Mac`);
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

/** All that is in the note, and the present relay has the first place also where there is none. */
export const allIn = ({ saved, before, ordered }: Note): (Saved | Ordered | undefined)[] => [saved, before, ordered];

/** Whether it is the relay on this Mac. No word of ssh and no command for a server is about that one. */
const isHere = (one: Saved | Ordered): boolean => "here" in one && one.here === true;

/** What the note has of the relay on this Mac. */
export const hereIn = (note: Note): Saved | undefined => savedOnes(note).find(isHere);

/** The relays in the note that are on a server. */
export const serversIn = (note: Note): Saved[] => savedOnes(note).filter((one) => !isHere(one));

/** Whether two notes are of the same thing. What is read anew is never the same object. Of this Mac there is one, whatever address its home has. */
const isEntry = (one: Saved | Ordered | undefined, other: Saved | Ordered | undefined): boolean =>
  one !== undefined &&
  other !== undefined &&
  (isHere(one) || isHere(other) ? isHere(one) && isHere(other) : serverOf(one) === serverOf(other) && addressIn(one) === addressIn(other) && one.at?.join() === other.at?.join());
const serverOf = (one: Saved | Ordered): string | undefined => ("host" in one ? undefined : one.server);
const addressIn = (one: Saved | Ordered): string => ("host" in one ? one.host : one.address);

/** Those in the note that are none of these. */
export const othersThan = (note: Note, ...these: (Saved | Ordered | undefined)[]): Saved[] => savedOnes(note).filter((one) => !these.some((each) => isEntry(each, one)));

/** The same, and the one at `address` is the first where it is among them. */
export const withFirst = (relays: Saved[], address: string | undefined): Saved[] => [...relays.filter((one) => one.address === address), ...relays.filter((one) => one.address !== address)];

// ---------------------------------------------------------------- which server it is

/** A host as it is written, and the numbers to which that led when somebody looked. */
export interface Place {
  host: string;
  at?: readonly string[];
}

/** What a note keeps of that. A number leads to itself. */
export const seenAt = (host: string, at: readonly string[]): { at?: string[] } => (isIP(host) === 0 && at.length > 0 ? { at: [...at] } : {});

const numbersOf = ({ host, at }: Place): readonly string[] | undefined => (isIP(host) !== 0 ? [host] : at?.length ? at : undefined);

/**
 * Whether two places are one server. Nothing else decides that: a name can lead to another server by now, so what counts is where it led when the
 * relay was seen there, and never where it leads today. Where a note does not have that, only the same name is the same server.
 */
export function isOnePlace(one: Place, other: Place): boolean {
  const [numbers, others] = [numbersOf(one), numbersOf(other)];
  return numbers && others ? numbers.some((each) => others.includes(each)) : one.host === other.host;
}

/** What phones are told, and where that led when the relay was seen there. */
const toldPlace = (one: Saved | Ordered): Place => ({ host: hostOf(one), at: one.at });

/** Whether the note says where its address led. */
export const isSeen = (one: Saved | Ordered): boolean => numbersOf(toldPlace(one)) !== undefined;

/** Where a server in the note is. Where its address is not seen it goes by what ssh calls it, because that is the person's word for the server itself. */
export function placeOf(one: Saved | Ordered): Place {
  const server = serverOf(one);
  return !isSeen(one) && server !== undefined ? { host: hostIn(server) } : toldPlace(one);
}

/** Whether the note says where it is, and not only what it is called. */
export const isPlaced = (one: Saved | Ordered): boolean => numbersOf(placeOf(one)) !== undefined;

/** Where nobody can say whether a server in the note is still the one that its name leads to. */
export const perhapsMoved = (one: Saved): string =>
  `monad cannot tell whether ${hostOf(one)} led to another server until now. If it did, that one goes on, and costs what it costs, until you end it at its provider.`;

/**
 * The numbers at which a server was when its relay was seen there, for ssh too. Undefined where the note does not say it: a number that somebody named for
 * a server of ssh can be another way to it than that of ssh.
 */
const wasAt = (one: Saved): readonly string[] | undefined => (one.at || one.server === undefined || !one.named ? numbersOf(toldPlace(one)) : undefined);

/** Whether an address in the note leads to none of the numbers any more to which it led. A name that cannot be looked up leads to none. */
export async function isLedAway(one: Saved | Ordered): Promise<boolean> {
  const { at } = one;
  return at !== undefined && !(await addressesOf(hostOf(one))).some((each) => at.includes(each));
}

/** The same of a server. A home that got another number is still that home. */
const hasMoved = async (one: Saved | Ordered): Promise<boolean> => !isHere(one) && (await isLedAway(one));

/**
 * What the note has of the server at an address that somebody gave. ssh is not asked where it goes. Where the note has that very address and does not say
 * where it led, this can be that server, and nobody is sure of it: ssh can go there another way than phones. Only where its word for ssh has a number
 * that is one for everybody does that say that it is another server.
 */
export function savedThere(note: Note, there: Place, isPublic: (address: string) => boolean): { saved?: Saved; isSure?: boolean } {
  const servers = serversIn(note);
  const sure = servers.find((one) => isOnePlace(placeOf(one), there));
  const isOther = (host: string): boolean => isIP(host) !== 0 && isPublic(host);
  const saved = sure ?? servers.find((one) => !isSeen(one) && hostOf(one) === there.host && !isOther(hostIn(one.server ?? "")));
  return { saved, isSure: sure !== undefined && isPlaced(sure) };
}

/** A server that was ordered and whose relay never answered. One of those that are in the note with a relay, by another name, is none. */
export function openOrder(note: Note): Ordered | undefined {
  const { ordered } = note;
  return ordered && serversIn(note).some((one) => isOnePlace(placeOf(one), placeOf(ordered))) ? undefined : ordered;
}

/** Whether the note has the server of this one by now as something else, for instance an order as the relay that came of it. */
export function isOtherNow(note: Note, one: Saved | Ordered): boolean {
  const all = [...serversIn(note), openOrder(note)].filter((each) => each !== undefined);
  const server = serverOf(one);
  const isIt = (each: Saved | Ordered): boolean => (server !== undefined && serverOf(each) !== undefined ? serverOf(each) === server : isOnePlace(placeOf(each), placeOf(one)));
  return !all.some((each) => isEntry(each, one)) && all.some(isIt);
}

/**
 * Notes where the relay is now, which answered at `at`. `known` is what the note had of that server until now. Of the others the one that monadd
 * `keeps` beside it is the one from before then, or else the last one. An order of another server that is still open stays, and this Mac is no server.
 */
export function noteRelay(home: string, saved: Saved, { at, known, keeps }: { at: readonly string[]; known?: Saved; keeps?: string }): void {
  const { ordered, ...note } = readNote(home);
  const isDone = ordered !== undefined && !isHere(saved) && isOnePlace(placeOf(ordered), { host: hostOf(saved), at });
  writeNote(home, { saved, before: withFirst(othersThan(note, known, saved), keeps)[0], ordered: isDone ? undefined : ordered });
}

/** Takes one out of the note as that is now. All else in it stays, whoever noted it. Where the server itself is gone, its order goes too, if it is surely the same. */
export function forget(home: string, one: Saved | Ordered, isGone = false): void {
  const { ordered, ...note } = readNote(home);
  const [saved, before] = othersThan(note, one);
  writeNote(home, { saved, before, ordered: isEntry(ordered, one) || (isGone && ordered && isPlaced(one) && isOnePlace(placeOf(one), placeOf(ordered))) ? undefined : ordered });
}

/** What install noted of the server that ssh goes to for its target. */
export async function savedOf(home: string, ssh: Ssh): Promise<Saved | undefined> {
  const relays = serversIn(readNote(home));
  const here = relays.length === 0 ? undefined : await ssh.way();
  if (here === undefined) {
    return relays.find((one) => one.server === ssh.target);
  }
  const now = { host: here.host, at: await addressesOf(here.host) };
  for (const one of relays) {
    const its = one.server === undefined ? undefined : await ssh.way(one.server);
    // What the note says counts first. Without it only the person's settings say where ssh goes for a name of theirs, and that as they are today.
    const place = its === undefined || wasAt(one) || its.host === hostOf(one) ? toldPlace(one) : its.host === here.host ? now : { host: its.host, at: await addressesOf(its.host) };
    if ((its === undefined || its.over === here.over) && isOnePlace(place, now)) {
      return one;
    }
  }
  return undefined;
}

/**
 * The name that somebody gave to the server behind this word for ssh, where it leads to the same place as ssh now. A server that got another number counts
 * for another one, and its phones still know it by that name.
 */
export async function namedFor(note: Note, { target }: Ssh, sshHost: string): Promise<string | undefined> {
  const named = savedOnes(note).filter((one) => one.named && one.server === target);
  const now = named.length === 0 ? [] : await addressesOf(sshHost);
  for (const one of named) {
    if ((await addressesOf(hostOf(one))).some((each) => now.includes(each))) {
      return hostOf(one);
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

export const hostOf = (one: Saved | Ordered): string => ("host" in one ? one.host : (relayPlace(one.address)?.host ?? one.address));

/** The host in what ssh takes for a server. */
export const hostIn = (server: string): string => server.slice(server.lastIndexOf("@") + 1);

/** A server in the note, in words that are true of it at this moment. */
export interface Called {
  /** What a command takes for it. */
  name: string;
  /** The number at which it was, where its address leads to another server by now, or to none. */
  was?: string;
  /** What a word to delete it leaves open where nobody answers there. */
  unless: string;
  /** The same of a word to take its relay off, behind a comma: one in use can be on that very server, where the note does not say where this one was. */
  unlessToo: string;
  /** The command that ends its relay. Where nobody can sign in, because the server is gone or came without ssh, it only has this computer forget it. */
  ends(isGone?: boolean): string;
}

/**
 * The same for one out of `all` in the note. `calls` are the relays that monadd calls, or will call once this is done, and undefined where it does not
 * answer. This Mac is on no server, so where that is the present one in the note, only another one that monadd calls can be on the server of this one.
 */
export async function called(one: Saved, all: ReturnType<typeof allIn>, calls: readonly string[] | undefined): Promise<Called> {
  const name = await nameOf(one, all);
  const present = isEntry(all[0], one) ? all[1] : all[0];
  const mac = present !== undefined && isHere(present) ? addressIn(present) : undefined;
  const other = calls?.find((address) => address !== mac && address !== one.address);
  const inUse = mac === undefined ? "the new relay" : other !== undefined ? `the relay at ${other}` : calls === undefined ? "a relay that monadd calls" : undefined;
  return {
    name,
    was: (await hasMoved(one)) ? one.at?.[0] : undefined,
    unless: inUse === undefined ? UNLESS_USED : `unless ${inUse} is on it, because it only got another address, or another computer of yours uses it`,
    unlessToo: inUse === undefined || isSeen(one) ? "" : `, unless ${mac === undefined ? "the new one" : inUse} is on that server too`,
    ends: (isGone = false) => (isHere(one) ? "monad relay uninstall --here" : `monad relay uninstall ${name}${isGone || one.server === undefined ? " --gone" : ""}`),
  };
}

/**
 * What a command takes for a server out of `all` in the note. Without a name for ssh that is its address, which goes with --gone. Where its name leads to
 * another server by now, or another one in the note has it too, it is the number at which this one was. A word that only ssh knows and that two have gets
 * to the present one, so that one keeps it.
 */
export async function nameOf(one: Saved | Ordered, all: ReturnType<typeof allIn>): Promise<string> {
  if (isHere(one)) {
    return "this Mac";
  }
  const [server, [number]] = [serverOf(one), numbersOf(toldPlace(one)) ?? []];
  const others = all.filter((other) => other !== undefined && !isHere(other) && !isEntry(other, one)) as (Saved | Ordered)[];
  if (number === undefined) {
    return server ?? hostOf(one);
  }
  if (server === undefined) {
    return others.some((other) => hostOf(other) === hostOf(one)) || (await hasMoved(one)) ? number : hostOf(one);
  }
  const isOfTwo = !isEntry(all[0], one) && others.some((other) => serverOf(other) === server);
  return isOfTwo || (hostIn(server).toLowerCase() === hostOf(one) && (await hasMoved(one))) ? byNumber(server, number) : server;
}

const byNumber = (server: string, number: string): string => `${server.slice(0, server.lastIndexOf("@") + 1)}${number}`;

/** What the note has of another server than `saved` by the same name as `target`, which led to that one before, and the number at which it was. */
export async function namesake(note: Note, target: string, saved: Saved | undefined): Promise<{ number: string; ends: string } | undefined> {
  const one = othersThan(note, saved).find((each) => !isHere(each) && (each.server === target ? wasAt(each) : each.at && hostOf(each) === hostIn(target)));
  const number = one && wasAt(one)?.[0];
  return number === undefined ? undefined : { number, ends: one?.server === target ? `monad relay uninstall ${byNumber(target, number)}` : (await called(one as Saved, allIn(note), [])).ends() };
}

/** Behind every word to delete a server, because one that is deleted does not come back: the start script can have let in another computer too. */
export const UNLESS_USED = "unless another computer of yours uses it";

/**
 * Where somebody is to delete a server. By its name he would find the one to which that leads now, so then the number is there too. `runs` where its
 * relay answers, so that it is no other one.
 */
export const atProvider = ({ was, unless }: Called, runs: boolean): string => `${was === undefined ? "" : `, ${was},`} at the provider, ${runs && was === undefined ? UNLESS_USED : unless}`;

/** How a relay in the note is ended, behind a colon. `calls` as in `called`. */
export async function howToEnd(note: Note, one: Saved, runs: boolean, calls: readonly string[] | undefined): Promise<string> {
  const words = await called(one, allIn(note), calls);
  return `${one.server === undefined && !isHere(one) ? `delete its server${atProvider(words, runs)}, and then run: ` : ""}${words.ends()}`;
}

/**
 * Where the note has `target` as the word for another server than the one `there`, to which ssh gets with it now: a name that was led from the one to
 * the other. Nobody can know which of the two is meant then, so nothing is to be ended. Undefined where it is not so.
 */
export async function whichOfTwo(home: string, target: string, there: Saved | undefined, calls: readonly string[] | undefined): Promise<string | undefined> {
  const note = readNote(home);
  if (there === undefined || there.server === target || !savedOnes(note).some((one) => one.server === target)) {
    return undefined;
  }
  const other = await namesake(note, target, there);
  return `${target} leads to the server of the relay at ${there.address} now, and this computer's note has that as the name of another one. Nothing was changed.
To end the one there: ${await howToEnd(note, there, true, calls)}
${
  other === undefined
    ? `Where the other one is monad does not know, and it can be the same server. To have this computer forget it: monad relay uninstall ${target} --gone`
    : `To end the other one: ${other.ends}`
}`;
}

/** The old relay that monadd calls beside the present one, for the words about how it ends. Without `server` no install noted it. */
export interface OldRelay {
  address: string;
  server?: Called & { one: Saved };
}

/** `calls` are the two that monadd calls. */
export async function oldRelay(home: string, address: string, calls: readonly string[]): Promise<OldRelay> {
  try {
    const note = readNote(home);
    // What runs on this Mac is known without the note. And monadd can call the relay of an order already, where somebody ended the command before that was noted.
    const one: Saved | undefined = isOnThisMac(home, address)
      ? { here: true, address }
      : (savedOnes(note).find((each) => each.address === address) ?? (note.ordered?.host === hostOf({ address }) ? { address } : undefined));
    return { address, server: one && { ...(await called(one, allIn(note), calls)), one } };
  } catch {
    // Said by the commands that need the note.
    return { address };
  }
}

/**
 * What ends the line to the old relay, in words that end a sentence. Where install put it on its server by ssh, the command also takes it off there. A
 * server without ssh is ended at its provider first, where its relay answers. Of one that is `silent` nobody knows whether there is something to end
 * (stillToEnd), and one that is `gone` takes no ssh.
 */
export function endsOldLine({ address, server }: OldRelay, old: "answers" | "silent" | "gone"): string {
  if (server && isHere(server.one)) {
    return `this ends the relay on this Mac and the line to it: ${server.ends()}`;
  }
  return server && server.one.server === undefined && old === "answers"
    ? `delete the server of the old one${atProvider(server, true)}, and then this ends the line to it: ${server.ends()}`
    : `this ends the line to the old one: ${server?.ends(old === "gone") ?? `monad device unexpose --relay ${address}`}`;
}

/** What is to do besides where the old relay does not answer and its server can still run. `isNeeded` while a phone has not heard of the new one. */
export function stillToEnd({ server }: OldRelay, isNeeded: boolean): string[] {
  const ifItRuns = "If the server of the old one still runs,";
  const once = "Once every phone has heard of the new one,";
  // That of this Mac costs nothing, and who listens here is known: monad relay status says it.
  if (server === undefined || isHere(server.one) || (server.one.server !== undefined && !isNeeded)) {
    return [];
  }
  return server.one.server !== undefined
    ? [`${ifItRuns} what monad put there is open to everybody. ${once} this takes it off and ends the line: ${server.ends()}`]
    : [`${ifItRuns} it costs what it costs. ${isNeeded ? `${once} delete` : "Delete"} it${atProvider(server, false)}.${isNeeded ? ` Then run: ${server.ends()}` : ""}`];
}

/** The command that makes the old relay the present one again. An address that leads to another server by now would have phones told of that one. */
export function goesBackTo({ address, server }: OldRelay): string {
  if (server === undefined) {
    return `monad device expose --relay ${address}`;
  }
  if (isHere(server.one)) {
    return "monad relay install --here";
  }
  return `monad relay install ${server.one.server === undefined ? `--address ${server.name}` : `${server.name}${server.was === undefined ? "" : ` --address ${server.was}`}`}`;
}

/**
 * What phones are told of the relay on this Mac, by the file of its own (relay-here.json), or else by the note: that is of a relay of which they were
 * told. None where they were told nothing yet, or where its address is that of a server by now.
 */
export function addressHere({ relay, servers = [] }: RelayHere, note: Note): string | undefined {
  const noted = addressOf(note, hereIn(note));
  return relay ?? (servers.some(({ address }) => address === noted) ? undefined : noted);
}

/** What was the address of the relay on this Mac until a server took it, the last one of these. */
export const addressTaken = ({ servers = [] }: RelayHere): string | undefined => servers.find(({ since }) => since !== undefined)?.address;

/**
 * The servers that monadd is to know of beside the relay on this Mac, for relay-here.json. While one of them is silent nothing else tells it from the
 * relay here, which has the same port. So these are all that the note has and the one at `address`, which is to be called now. Of those from before only
 * such stay that monadd `calls`, or that have what was the address of this Mac, for as long as this has no other one. `jobPort` is that of its job, as
 * far as that is known.
 */
export function serversBeside(here: RelayHere, note: Note, { calls, jobPort, address }: { calls: readonly string[]; jobPort?: number; address?: string }): ServerBeside[] | undefined {
  const portOf = (at = ""): number | undefined => relayPlace(at)?.port;
  const ports = [jobPort, ...[here.relay, here.next, addressTaken(here)].map(portOf)].filter((port) => port !== undefined);
  const { ordered } = note;
  // monadd can call the relay of an order already, where somebody ended the command before that was noted.
  const called = (ordered?.ports ?? []).map((port) => placeText(ordered?.host ?? "", port)).filter((at) => calls.includes(at));
  const noted = [...(address === undefined ? [] : [address]), ...serversIn(note).map((one) => one.address), ...called];
  const before = here.servers ?? [];
  const stay = before.filter((one) => (one.since !== undefined && here.relay === undefined) || noted.includes(one.address) || calls.includes(one.address));
  const more = new Set(noted.filter((at) => ports.includes(portOf(at) as number) && !stay.some((one) => one.address === at)));
  const all = [...[...more].map((at) => ({ address: at })), ...stay].filter((one) => one.address !== here.relay);
  return all.length === 0 ? undefined : all;
}

/**
 * Since when an address is that of the relay that has it now, where it went from this Mac to a server or back. monadd notes by the address alone when a
 * phone came through a relay, and a phone that came through the one shows nothing of the other.
 */
export function hasItSince(home: string, address: string): string {
  const { relay, openedAt, servers = [] } = relayHereNote(relayHerePath({ MONAD_HOME: home }));
  return (address === relay ? openedAt : servers.find((server) => server.address === address)?.since) ?? "";
}

/** Why what is noted of the relay on this Mac does not count. Nothing where it does, or where nothing is noted. */
export const hereIsRefused = (home: string): string | undefined => relayHereFile(relayHerePath({ MONAD_HOME: home })).refused;

/** Whether the relay at `address` is the one that runs on this Mac as a job of its own. */
export const isOnThisMac = (home: string, address: string): boolean => readRelayHere(relayHerePath({ MONAD_HOME: home })) === address;
