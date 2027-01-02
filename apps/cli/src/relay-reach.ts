import { isIP, isIPv6 } from "node:net";
import { type AppKeys, appConfigPath, appKeysPath, ensureAppKeys, readAppConfig, readAppKeys, relayHereNote, relayHerePath, saveRelayHere } from "@aaroncx/engine";
import { type DeviceSummary, relayName, relayPlace, type RelayStanding, type WaysResponse } from "@aaroncx/protocol";
import type { PairingControl } from "./app-control.ts";
import { noWayLeft } from "./expose.ts";
import { addressesOf, type Asked, askRelay, isSameHost, NOT_LET_IN, placeText } from "./relay-ask.ts";
import type { ThisMac } from "./relay-mac.ts";
import { addressTaken, type Called, called, hereIn, hostOf, isLedAway, isOnePlace, isOnThisMac, othersThan, placeOf, readNote, type Saved, savedOnes, serversBeside, serversIn, UNLESS_USED, withFirst } from "./relay-note.ts";
import { callOnly, callsOf, isSilent, moveText, ONE_ONLY, phoneSteps, type RelayMove, relayLines, relayMove, setRelay, stands, whatStays, whoHeard, whoLoses, whyNot } from "./relay-way.ts";
import { type Outer, ROUTER_MS } from "./router.ts";
import type { Ssh } from "./ssh.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * What is the same for every relay that this computer is to use, whether monad put it on a server by ssh (relay-install.ts) or it came
 * there by a start script in the order (relay-order.ts): where a phone could find it, what the person reads before, and how monadd comes to
 * call it (decision record 0023, "A server by one command").
 */

/** What there is to say of a number. `byName` is the command for the same relay by a name of its server. */
export const aNumber = (address: string, byName: string): string =>
  `${relayPlace(address)?.host} is a number and no name. Some mobile networks have trouble with that. With a name of your own that leads to it, run: ${byName}`;

/** What the commands need. Tests stand in for all of it. */
export interface RelayDeps {
  terminal: Terminal;
  control: PairingControl;
  ssh(target: string): Ssh;
  /** Whether a phone that is out could find this address. */
  isPublic(address: string): boolean;
  /** $MONAD_HOME. */
  home: string;
  /** What starts monadd again when this computer starts again (comesBackHere). */
  comesBack: { by: "at-sign-in" | "can-install" | "by-hand"; here: "this Mac" | "this computer" };
  /** So long a relay that does not answer is asked again. */
  askForMs?: number;
  /** So long a server that was just ordered has until its relay answers, so long is between two tries, and so long until a word of that. */
  order?: { forMs: number; pauseMs: number; wordMs: number };
  /** So long is between two looks whether a phone came through the relay on this Mac, and so long until the person hears what can be in its way. */
  phone?: { pauseMs: number; wordMs: number };
  /** What a Mac is asked that is to be the relay itself (relay-here.ts). Missing where this is none. */
  mac?: ThisMac;
  /** Puts a text into the clipboard of this computer. Missing where nothing here can. */
  copyHere?: (text: string) => Promise<boolean>;
  /** Has the terminal put a text into the clipboard of the device that shows it. Whether it did nobody hears. */
  copyThere(text: string): Promise<void>;
}

export const USUAL_PORT = 443;
const QUESTION = "Go on? [y/N] ";

/** A name that means something to ssh alone, or to one network, is none for a phone. A host by itself, as in "203.0.113.5:443" without the port. */
export const isHost = (host: string): boolean => relayPlace(placeText(host, USUAL_PORT)) !== undefined && /[.:]/.test(host);

/** Where a phone is to find the server, or what is wrong with that. `instead` is what to do then. */
export async function publicPlace(host: string, isPublic: RelayDeps["isPublic"], instead: string): Promise<{ addresses: string[] } | { why: string }> {
  const addresses = await addressesOf(host);
  if (addresses.length === 0) {
    return { why: `The name ${host} cannot be looked up, so no phone would find the server by it. ${instead}` };
  }
  if (host.endsWith(".ts.net") || !addresses.every((address) => isPublic(address))) {
    return { why: `${host} works in one network only, such as the one at home or Tailscale's, and a phone that is out finds nobody there. ${instead}` };
  }
  return { addresses };
}

/** Yes, or no with words that say why. */
export async function agreed({ terminal }: RelayDeps, yes: boolean, command: string): Promise<boolean> {
  if (yes) {
    return true;
  }
  if (!terminal.interactive) {
    terminal.write(`monad relay ${command} asks before it changes anything: run it in a terminal, or pass --yes.\n`);
    return false;
  }
  if (isYes(await terminal.ask(QUESTION))) {
    return true;
  }
  terminal.write("Nothing was changed.\n");
  return false;
}

export const keysOf = (home: string): AppKeys | undefined => readAppKeys(appKeysPath({ MONAD_HOME: home }));

/** This computer's name at a relay. Its keys are made here where no phone is paired: monadd makes them only with the first pairing. */
export async function ownName({ control, home }: Pick<RelayDeps, "control" | "home">): Promise<string> {
  const path = appKeysPath({ MONAD_HOME: home });
  const keys = keysOf(home) ?? ((await control.devices()).length === 0 ? ensureAppKeys(path) : undefined);
  if (!keys) {
    throw new Error(`${path}, which holds this computer's keys, is missing: put it back, or pair every phone again`);
  }
  return relayName(keys.signKey);
}

// ---------------------------------------------------------------- what the person reads before

export const MONADD_CALLS = "On this computer monadd will call the server and wait there for your phones. No port is opened here.";

/** Who gets through the open port, and who sees what. `port` is "port 443", or more than one. */
export const openToAll = (port: string): string[] => [
  `Everybody in the internet can knock at ${port} of the server. Only the computers that you name get a line there, and only phones that you paired get through to them.`,
  "Whoever runs the server, and whoever listens on the way to it, can see when you and this computer talk, how much, and both network addresses. Never what.",
];

export const openAtProvider = (port: string): string =>
  `look on the server's page there for "Firewall", "Networking" or "Security", and let TCP ${port} in, from everywhere (0.0.0.0/0, and ::/0 for IPv6).`;

/** What is said before the router is asked. */
export const ASKS_ROUTER = `monad asks your router which address your home has in the internet. That changes nothing there, and takes ${ROUTER_MS / 1000} seconds at most.`;

/** Asks it. Undefined where this is no Mac, and so no relay of it is here. */
async function askOuter({ terminal, mac }: Pick<RelayDeps, "terminal" | "mac">): Promise<Outer | undefined> {
  if (mac === undefined) {
    return undefined;
  }
  terminal.write(`${ASKS_ROUTER}\n`);
  return await mac.outer();
}

/**
 * Whether an address that somebody gave for a server is that of this home, where the relay on this Mac is. A name that was led to a server just now
 * goes on leading to the home for a while, and the relay here would be taken for the server's then. `no` is why nothing can be done. A home can get
 * another number, and then only the router knows whether a name leads there, as long as no server was seen at that. Where the router does not say so, and
 * phones know this Mac by that very name, there is a `doubt`. `outer` is what the router said, where it was asked.
 */
export async function isThisHome(deps: RelayDeps, host: string, addresses: readonly string[]): Promise<{ no?: string; doubt?: string; outer?: Outer }> {
  const { home } = deps;
  const noteHere = relayHereNote(relayHerePath({ MONAD_HOME: home }));
  const [note, told] = [readNote(home), noteHere.relay ?? noteHere.next ?? addressTaken(noteHere)];
  const one = hereIn(note);
  const its = one ? { host: hostOf(one), at: one.at } : told === undefined ? undefined : { host: hostOf({ address: told }) };
  const isName = isIP(host) === 0;
  if (its === undefined) {
    return {};
  }
  let isIt = (its.at !== undefined || isIP(its.host) !== 0) && isOnePlace(its, { host, at: addresses });
  const isServers = serversIn(note).some((each) => isOnePlace(placeOf(each), { host, at: addresses }));
  const outer = !isIt && !isServers && isName ? await askOuter(deps) : undefined;
  if (outer?.kind === "public") {
    isIt = addresses.includes(outer.address);
  } else if (outer && its.host === host) {
    return {
      outer,
      doubt: `${host} was the address of the relay on this Mac, and your router does not say whether it still leads to your home. If it does, no server is there, and the relay on this Mac would only lose its name.`,
    };
  }
  const waits = isName ? "\nIf you have led that name to a server, wait until this computer hears of it. That takes as long as whoever keeps the name says, often an hour." : "";
  return isIt ? { no: `${host} is the address of the relay on this Mac, and no server's. To renew that one: monad relay install --here${waits}\nNothing was changed.` } : { outer };
}

/**
 * Whether a name by which phones know this Mac led to the home, and does so no more. A home that got another number takes its name along. Where the note
 * does not say that the name was here, it can be one that is still to come.
 */
async function isLedFromHome(deps: Pick<RelayDeps, "terminal" | "mac">, one: Saved, said?: Outer): Promise<boolean> {
  if (!(await isLedAway(one))) {
    return false;
  }
  const outer = said ?? (await askOuter(deps));
  return outer?.kind !== "public" || !(await addressesOf(hostOf(one))).includes(outer.address);
}

// ---------------------------------------------------------------- what becomes of the relays of now

/** What monadd calls now, and what becomes of that once it is told of this relay. */
export interface Moving {
  /** What it called when the person read this, and the phones that were paired with it then. */
  ways: WaysResponse;
  devices: DeviceSummary[];
  move: RelayMove;
  /** This one is the present one, at the same port and only by another name: a phone that knows the other name still gets there. */
  isRenamed: boolean;
  /** It is the one on this Mac, and no server. */
  isHere: boolean;
  /** $MONAD_HOME. */
  home: string;
  /** Each other relay that monadd calls and that no install noted here. */
  byHand: string[];
  /** The other relays that install made, first the one that phones may still need. What runs there goes on until somebody ends it. */
  left: Left[];
}

/** With the words that are true of it once this relay is noted. */
interface Left extends Called {
  address: string;
  server?: string;
  /** It is the one on this Mac. */
  here?: true;
  /** monadd has its line to it, so it runs. One whose address leads to another server by now is not known to. */
  runs: boolean;
  /** Its address leads to this relay, and the note does not say whether it did so before. So the two can be one server. */
  isPerhapsIt: boolean;
}

/**
 * Finds that out. `next` is what is to be noted of this relay, with the address where monadd is to call it, or nothing where the server is still to be
 * ordered. `isSame` says of another address that it is this relay too, as far as the way to the server shows it, and `isRenamed` that the present one
 * is, at this port. `saved` is what the note has of this server, and `outer` what the router said, where it was asked already.
 */
export async function movingTo(
  deps: Pick<RelayDeps, "terminal" | "control" | "home" | "mac">,
  ways: WaysResponse,
  next: Saved | undefined,
  { isSame, isRenamed = false, saved, outer }: { isSame: (other: string) => boolean; isRenamed?: boolean; saved?: Saved; outer?: Outer },
): Promise<Moving> {
  const { control, home, mac } = deps;
  const address = next?.address;
  const [note, here, calls] = [readNote(home), relayPlace(address ?? ""), callsOf(ways)];
  const isHere = next?.here === true;
  // The name of this home can lead to a server, also because it is only to be led here. So where this Mac is only the numbers of the home say.
  const atHome = isHere && here ? [...(isIP(here.host) !== 0 ? [here.host] : (next.at ?? [])), ...(outer?.kind === "public" ? [outer.address] : [])] : undefined;
  const leadsToIt = async (there: string, host: string): Promise<boolean> =>
    atHome === undefined ? await isSameHost(there, host) : (await addressesOf(there)).some((each) => atHome.includes(each));
  // At one port of one place there is one relay, whatever it is called.
  const byName: string[] = [];
  // And where the name of this home was led to the server, or the other way round, a phone that knows it with another port finds nobody at that.
  const ledAway: string[] = [];
  for (const each of calls) {
    const there = relayPlace(each);
    if (here && there && each !== address && (await leadsToIt(there.host, here.host))) {
      const one = savedOnes(note).find((noted) => noted.address === each);
      const isMac = one?.here === true || isOnThisMac(home, each);
      if (isMac && !isHere && !(one && (await isLedFromHome(deps, one, outer)))) {
        // This Mac and a server are two, and phones can find this one by that name, now or once it is led here.
        continue;
      }
      if (there.port === here.port) {
        byName.push(each);
      } else if (one && isMac !== isHere && (await isLedAway(one))) {
        ledAway.push(each);
      }
    }
  }
  const isIt = (other: string): boolean => other === address || byName.includes(other) || isSame(other);
  const devices = ways.relay === undefined ? [] : await control.devices();
  const move = relayMove(ways, devices, address ?? "", (other) => isIt(other) || ledAway.includes(other));
  const others = othersThan(note, saved);
  // For a relay that is the present one already nothing of this is new, but for one whose address it takes.
  const noted = note.saved && others.includes(note.saved) ? others : others.filter((one) => one.address === address);
  // The note has the one on this Mac only once phones were told of it, and no more once two others came after it. Everybody can talk to it all the while.
  const isApart = !isHere && hereIn(note) === undefined && (await mac?.hasJob()) === true;
  const told = relayHereNote(relayHerePath({ MONAD_HOME: home })).relay ?? "";
  const left = withFirst([...noted, ...(isApart ? [{ here: true, address: told } as const] : [])], move.keeps);
  const then = [next, left[0], note.ordered];
  const standsAt = (place: string): boolean => stands([ways.relay, ways.relayBefore].find((relay) => relay?.address === place));
  return {
    ways,
    devices,
    move,
    isRenamed: isRenamed || byName.includes(ways.relay?.address ?? ""),
    isHere,
    home,
    byHand: calls.filter((each) => !isIt(each) && !isOnThisMac(home, each) && !savedOnes(note).some((one) => one.address === each)),
    left: await Promise.all(
      left.map(async (one, index) => {
        const words = await called(one, then);
        return {
          ...words,
          address: one.address,
          server: one.server,
          here: one.here,
          runs: standsAt(one.address) && words.was === undefined && !isIt(one.address) && !left.slice(0, index).some((newer) => newer.address === one.address),
          isPerhapsIt: words.isPerhapsPresent && isIt(one.address),
        };
      }),
    ),
  };
}

/** Says it where the running monadd would call a relay no more that a phone may still need. */
export function isTooOld({ terminal }: Pick<RelayDeps, "terminal">, { move }: Moving): boolean {
  const isIt = move.isOlder && move.keeps !== undefined;
  if (isIt) {
    terminal.write(`${ONE_ONLY}\nNothing was changed.\n`);
  }
  return isIt;
}

/** What the person reads of it before the yes, or before he orders a server. */
export function whatChanges(moving: Moving, address?: string): string[] {
  const { ways, devices, move, isRenamed, isHere, home, byHand } = moving;
  const before = ways.relay?.address;
  const changes = (): string[] => {
    if (before === undefined || before === address) {
      return [];
    }
    // Where it is none of the two, it is this relay itself at another place.
    if (before === move.keeps || before === move.drops) {
      return moveText(ways, move, devices, home);
    }
    if (isRenamed) {
      return [`${relayPlace(address ?? "")?.host} leads to the ${isHere ? "relay" : "server"} that your phones know as ${before}. A phone that knows it by that goes on finding this computer there, and hears of the new name then.`];
    }
    if (devices.length === 0) {
      return [`monadd calls the relay at ${before} now, and will not any more. No phone is paired that could know that one.`];
    }
    return [
      `monadd calls the relay at ${before} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.`,
      ...(move.keeps === undefined ? [] : [`It goes on calling the old relay at ${move.keeps}, so a phone that has heard of no later one finds it there${isSilent(ways.relayBefore) ? " once that one answers again" : ""}.`]),
    ];
  };
  return [...changes(), ...byHand.map((each) => `If the relay at ${each} is on another server, it goes on running there until you stop it.`), ...endings(moving, address).map(({ now }) => now)];
}

/**
 * How each relay that is left behind by the one at `next` is ended, in words for before and for after: what runs there goes on by itself. Only of one
 * whose relay answers now it is known that it runs. Those for after are for one that monadd calls no more: of the other whoHeard says when it can end.
 */
function endings({ ways, move, left }: Moving, next?: string): { address: string; now: string; after: string }[] {
  return left.map((one, index) => {
    const { address, server, here, name, runs } = one;
    const ends = one.ends();
    const too = index === 0 ? "" : " too";
    // The note has one place for a relay from before, so a phone can need only the first, and that only where monadd goes on calling it.
    const isNeeded = index === 0 && address === move.keeps;
    const isSame = address === next;
    if (here) {
      const isCalled = callsOf(ways).includes(address);
      const close = `Then close its port in your router too${isCalled ? "" : ", if it is open there"}.`;
      return {
        address,
        now: `The relay on this Mac is not ended by that: it goes on, open to everybody. ${isNeeded ? "Once your phones know the new one," : isSame ? "Your phones find the new one at the same address, so" : isCalled ? "Nothing calls it any more then, so" : "Nothing calls it, so"} end it: ${ends}. ${close}`,
        after: `The relay on this Mac still runs${too}, and ${isSame ? "your phones find the new one at the same address" : `nothing calls it${isCalled ? " any more" : ""}`}. End it: ${ends}. ${close}`,
      };
    }
    if (server !== undefined) {
      const takes = `${one.isPerhapsIt ? ", unless the new one is on that server too" : ""}: ${ends}`;
      return {
        address,
        now: `What monad put on ${name} is not taken off by that: ${runs ? "a relay there goes on running and stays" : "if that server still runs, a relay there stays"} open to everybody, also when nobody uses it. ${isNeeded ? `Once your phones know the new one: ${ends}` : `${isSame ? "Your phones find the new one at the same address" : "Nothing calls it any more then"}, so take it off${takes}`}`,
        after: `What monad put on ${name} is still there${too}${runs ? "" : ", if that server is"}, and ${isSame ? "your phones find the new one at the same address" : "nothing calls it any more"}. Take it off${takes}`,
      };
    }
    const unless = `at the provider, ${runs ? UNLESS_USED : one.unless}.${index === 0 ? ` Then this computer forgets it with: ${ends}` : ""}`;
    const maybe = `If your server at ${name} still runs, it costs what it costs`;
    return {
      address,
      now: `${runs ? `Your server at ${name} is not ended by that: it goes on, and costs what it costs` : maybe}. ${isNeeded ? "Once your phones know the new one," : "This computer calls its relay no more then, so"} delete it ${unless}`,
      after: `${runs ? `Your server at ${name} still runs${too}` : maybe}, and this computer calls its relay no more. Delete it ${unless}`,
    };
  });
}

// ---------------------------------------------------------------- having monadd call it

const RESTART = {
  "at-sign-in": "monadd calls it again once you have signed in there.",
  "can-install": "nobody calls it until monadd runs again. monad daemon install has it start when you sign in.",
  "by-hand": "nobody calls it until monadd runs again: monad daemon start.",
};

/** A relay that answers this computer, and what is said of it that depends on how it came to its server. */
export interface Answering {
  /** Where phones are to find it, and where monadd calls it: host and port. */
  address: string;
  /** How it went at each address that the host leads to. One of them at least answers. */
  answers: Asked[];
  /** What monadd called when the person was asked, and what becomes of that. */
  moving: Moving;
  /** A phone has come through it already. So how to try it, and what a restart does, were read then. */
  isTried?: boolean;
  /** Notes where the relay is, for the commands that come later. */
  keep(): void;
  /**
   * Where monadd called another one at this very address until now: notes again that the address is that one's. This Mac and a server can have one,
   * because a name can be led from the one to the other.
   */
  givesBack?(): void;
  words: {
    /** That the relay runs. */
    runs: string[];
    /** Why one that does not let this computer in is another one. */
    refused: string;
    /** What monadd does when it gets no line there, if that is something else than what it did before. */
    back?: string;
    /** Behind a try that failed. */
    again: string;
    /** What there is to say where its address is a number and no name, and that was not said before. */
    number?: string;
    /** What is there again after a restart, where that is more than monadd. */
    restart?: string[];
    /** What the person has to do before a phone is tried. */
    before?: string[];
    /** What to do for another computer, and what else there is to know. */
    next: string[];
  };
}

/** Why a relay that answers at the address is not shown to be the right one, or undefined. */
function whyNoLine(relay: RelayStanding | undefined, { address, words }: Answering, home: string): string | undefined {
  switch (relay?.state) {
    case "connected":
    // Nobody to call it for yet, and then monadd does not. That the relay knows this computer was asked without it.
    case "nobody_paired":
      return undefined;
    case "refused":
      return words.refused;
    case "here":
      return isOnThisMac(home, address) ? undefined : `monadd found a relay on this computer only, and none at ${address}.`;
    case "unreachable":
      return `monadd gets no line to the relay at ${address}: ${relay.error}.`;
    default:
      return `monadd has no answer yet from the relay at ${address}.`;
  }
}

/**
 * Has monadd know that a server is at the address, where the relay on this Mac has the same port: monadd looks for a relay that does not answer on this
 * computer too. Where that one had the address, this returns what gives it back. It stays in the note of the relays until somebody ends it.
 */
function notesServer({ home, mac }: RelayDeps, address: string, calls: readonly string[]): (() => void) | undefined {
  const path = relayHerePath({ MONAD_HOME: home });
  const here = relayHereNote(path);
  const isTaken = here.relay === address;
  const others = (here.servers ?? []).filter((one) => one.address !== address);
  const then = isTaken ? { servers: [{ address, since: new Date().toISOString() }, ...others] } : here;
  const servers = serversBeside(then, readNote(home), { calls, jobPort: mac?.job()?.port, address });
  if (servers?.some((one) => one.address === address)) {
    saveRelayHere({ ...then, servers }, path);
  }
  return isTaken ? () => saveRelayHere(here, path) : undefined;
}

/** Has monadd call it, sees that it has its line there, and says what there is to say. 0 where all that can be seen from here is right. */
export async function haveItCalled(deps: RelayDeps, relay: Answering): Promise<number> {
  const givesBack = relay.moving.isHere ? relay.givesBack : notesServer(deps, relay.address, callsOf(relay.moving.ways));
  if (givesBack === undefined) {
    return await callIt(deps, relay);
  }
  let isNoted = false;
  const keep = (): void => {
    relay.keep();
    isNoted = true;
  };
  const undo = (): void => {
    if (!isNoted) {
      givesBack();
    }
  };
  // Ctrl-C, or a window that is closed while this waits for the line, ends monad by process.exit, and by that no `finally` comes.
  process.once("exit", undo);
  try {
    return await callIt(deps, { ...relay, keep, givesBack });
  } finally {
    process.off("exit", undo);
    undo();
  }
}

async function callIt(deps: RelayDeps, relay: Answering): Promise<number> {
  const { terminal, control, home } = deps;
  const { address, answers, isTried, words } = relay;
  const { ways, move } = relay.moving;
  const [before, beforeThat] = [ways.relay?.address, ways.relayBefore?.address];
  const { host, port } = relayPlace(address) as { host: string; port: number };
  const say = (text: string): void => terminal.write(`${text}\n`);
  const refused = (no: Parameters<typeof whyNot>[0]): number => {
    say(whyNot(no));
    if (relay.moving.isHere) {
      // By now everybody can talk to that one.
      say(words.again);
    }
    return 1;
  };
  let { beside } = move;
  if (relay.givesBack && move.isOlder) {
    // That one does not read whose the address is, and keeps a line that stands. So it lets go of the relay from before first.
    const ended = await setRelay(control, null, beside);
    if (!ended.ok) {
      return refused(ended);
    }
    beside = { calls: [] };
  }
  const first = await setRelay(control, address, beside);
  if (!first.ok) {
    return refused(first);
  }
  let told: Awaited<ReturnType<PairingControl["ways"]>> = first;
  // The first try can be a moment too early, and the next one comes by itself.
  for (const until = performance.now() + (deps.askForMs ?? 15_000); told.ok && performance.now() < until; told = await control.ways()) {
    if (!["trying", "unreachable"].includes(told.ways.relay?.state ?? "")) {
      break;
    }
    await Bun.sleep(1_000);
  }
  if (!told.ok) {
    return refused(told);
  }
  let why = whyNoLine(told.ways.relay, relay, home);
  const keys = keysOf(home);
  const answering = answers.filter((each) => each.why === undefined).map((each) => each.address);
  // Without a phone monadd calls nobody, so the relay is asked here whether it knows this computer.
  if (told.ways.relay?.state === "nobody_paired" && keys && (await askRelay(answering, port, { forMs: 0, keys })).every((each) => each.why === NOT_LET_IN)) {
    why = words.refused;
  }
  say("");
  if (why !== undefined) {
    say(why);
    relay.givesBack?.();
    if (before === address && !relay.givesBack) {
      say("monadd goes on trying.");
    } else {
      // As it said then: where a phone was paired since the question, it kept the one from before too.
      const calls = callsOf(first.ways);
      const back = await (before === undefined ? setRelay(control, null, { calls }) : setRelay(control, before, { before: beforeThat ?? null, calls }));
      const where = (one = ""): string => (isOnThisMac(home, one) ? "on this Mac" : `at ${one}`);
      const isOneHere = [before, beforeThat].some((one) => where(one) === "on this Mac");
      const again = beforeThat === undefined ? `the relay ${where(before)}` : isOneHere ? `the relay ${where(before)} and the one ${where(beforeThat)}` : `the relays at ${before} and ${beforeThat}`;
      const asBefore = before === undefined ? "monadd calls no relay, as before." : `monadd calls ${again} again, as before.`;
      say(back.ok ? (words.back ?? asBefore) : whyNot(back));
    }
    say(words.again);
    return 1;
  }
  for (const line of words.runs) {
    say(line);
  }
  for (const { address: at, why } of answers.filter((each) => each.why !== undefined)) {
    say(
      `But not at ${at}, which the name leads to as well: ${why}. If this computer has no ${isIPv6(at) ? "IPv6" : "IPv4"}, that says nothing of the server. If it has, a phone can find that address closed too.`,
    );
  }
  relay.keep();
  relayLines(told.ways, home).forEach(say);
  if (words.number !== undefined && /^[\d.]+$/.test(host)) {
    say(words.number);
  }
  if (!isTried) {
    [`After a restart of ${deps.comesBack.here} ${RESTART[deps.comesBack.by]}`, ...(words.restart ?? [])].forEach(say);
    say("");
  }
  if (told.ways.relay?.state === "nobody_paired") {
    const pairs = told.ways.home ? "Run monad device pair" : "Run monad device expose --home, then monad device pair";
    say(`No phone is paired with this computer yet, and none pairs through a relay. ${pairs}, with the phone in the same network.`);
  }
  if (words.before) {
    say(`${words.before.join("\n")}${isTried ? "" : "\n"}`);
  }
  const { relayBefore } = told.ways;
  const paired = relayBefore ? await control.devices() : [];
  if (!isTried) {
    say(`${(await phoneSteps(told.ways, paired, home)).join("\n")}\n`);
  }
  if (relayBefore) {
    const sees = isSilent(relayBefore) ? ", in case it comes back. Whoever answers there then sees" : ", and whoever runs that one goes on seeing";
    say(`Until you end that, monadd calls the old relay at ${relayBefore.address} too${isOnThisMac(home, relayBefore.address) ? "" : `${sees} when a phone and this computer talk, and both network addresses`}.`);
    (await whoHeard(told.ways, paired, home, !isTried)).forEach(say);
  }
  // How the one that monadd goes on calling is ended, and when, was just said. Another one in the note can have the same address.
  const left = endings(relay.moving, address);
  const isSaid = left.findIndex((one) => one.address === relayBefore?.address);
  const others = left.filter((_, index) => index !== isSaid);
  [...others.map(({ after }) => after), ...words.next].forEach(say);
  return 0;
}

// ---------------------------------------------------------------- having monadd call it no more

const CALLS_NONE_THEN = "monadd then calls no relay, and your phones reach this computer only at home or through Tailscale, where that is set up.";

/** Has monadd call no relay in place of the one that it called when the person was asked, and says so, or why not. */
async function callNone({ terminal, control, home }: RelayDeps, calls: string[]): Promise<boolean> {
  const ended = await setRelay(control, null, { calls });
  if (!ended.ok) {
    terminal.write(`${whyNot(ended)}\n`);
    return false;
  }
  terminal.write("monadd calls no relay any more.\n");
  terminal.write(noWayLeft(readAppConfig(appConfigPath({ MONAD_HOME: home })) ?? null));
  return true;
}

/** What is true once monadd no longer calls the relay that `isTheOne` names, in words for the person before the yes, and what makes it so. */
export async function endOf(deps: RelayDeps, ways: WaysResponse, isTheOne: (address: string) => boolean): Promise<{ text: string[]; run(): Promise<boolean> } | undefined> {
  const { home } = deps;
  const calls = callsOf(ways);
  if (!calls.some(isTheOne)) {
    return undefined;
  }
  const stays = calls.find((address) => !isTheOne(address));
  if (stays === undefined) {
    return { text: [CALLS_NONE_THEN], run: () => callNone(deps, calls) };
  }
  const isOld = stays === ways.relay?.address;
  return {
    text: [`monadd then calls only the relay at ${stays}${isOld ? "" : ", the one from before, which is the present one again"}.`, ...whatStays(ways, stays, home), ...whoLoses(ways, await deps.control.devices(), stays)],
    run: async () => (await callOnly(deps, ways, stays)) !== undefined,
  };
}
