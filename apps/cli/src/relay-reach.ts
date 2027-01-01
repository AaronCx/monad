import { isIPv6 } from "node:net";
import { type AppKeys, appKeysPath, ensureAppKeys, readAppKeys } from "@aaroncx/engine";
import { relayName, relayPlace, type RelayStanding } from "@aaroncx/protocol";
import type { PairingControl } from "./app-control.ts";
import { addressesOf, type Asked, askRelay, NOT_LET_IN, placeText } from "./relay-ask.ts";
import { endsLineTo, hostOf, type Saved, uninstalls } from "./relay-note.ts";
import { type RelayMove, relayLines, whoHeard, whyNot } from "./relay-way.ts";
import type { Ssh } from "./ssh.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * What is the same for every relay that this computer is to use, whether monad put it on a server by ssh (relay-install.ts) or it came
 * there by a start script in the order (relay-order.ts): where a phone could find it, what the person reads before, and how monadd comes to
 * call it (decision record 0023, "A server by one command").
 */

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

/** What becomes of the relay that monadd calls now, when it is to call another one. `isLeft` is what the person is told of its server. */
export const callsAnother = (before: string, isLeft: string[]): string[] => [
  `It calls the relay at ${before} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.`,
  ...isLeft,
];

/** Who gets through the open port, and who sees what. `port` is "port 443", or more than one. */
export const openToAll = (port: string): string[] => [
  `Everybody in the internet can knock at ${port} of the server. Only the computers that you name get a line there, and only phones that you paired get through to them.`,
  "Whoever runs the server, and whoever listens on the way to it, can see when you and this computer talk, how much, and both network addresses. Never what.",
];

export const openAtProvider = (port: string): string =>
  `look on the server's page there for "Firewall", "Networking" or "Security", and let TCP ${port} in, from everywhere (0.0.0.0/0, and ::/0 for IPv6).`;

/**
 * How a server that was left behind is ended: what runs there goes on by itself. `isNeeded` is false for one from before the one before, of
 * which nobody needs anything any more.
 */
export function endingOf(one: Saved, isNeeded = true): { now: string; after: string } {
  const host = hostOf(one);
  return one.server === undefined
    ? {
        now: `Your server at ${host} is not ended by that: it goes on, and costs what it costs. ${isNeeded ? `Once your phones know the new one, delete it at the provider. Then this computer forgets it with: ${uninstalls(one)}` : "Nothing calls its relay any more then, so delete it at the provider."}`,
        after: isNeeded
          ? `Your server at ${host} still runs. Once your phones have heard of this one, delete it at the provider. Then this computer forgets it with: ${uninstalls(one)}`
          : `Your server at ${host} still runs too, and nothing calls its relay any more. Delete it at the provider.`,
      }
    : {
        now: `What monad put on ${one.server} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. ${isNeeded ? "Once your phones know the new one" : "Nothing calls it any more then, so take it off"}: ${uninstalls(one)}`,
        after: isNeeded
          ? `What monad put on ${one.server} is still there, and a relay there is open to everybody. Once your phones have heard of this one, take it off: ${uninstalls(one)}`
          : `What monad put on ${one.server} is still there too, and nothing calls it any more. Take it off: ${uninstalls(one)}`,
      };
}

// ---------------------------------------------------------------- having monadd call it

const RESTART = {
  "at-sign-in": "monadd calls it again once you have signed in there.",
  "can-install": "nobody calls it until monadd runs again. monad daemon install has it start when you sign in.",
  "by-hand": "nobody calls it until monadd runs again: monad daemon start.",
};

/**
 * Only the phone can show that the way is open from everywhere. Each step is there because without it the try would say nothing. While monadd
 * calls the old relay too, the phone's own words would be the same for both, so then this computer says which one it was.
 */
const phoneSteps = (moves: boolean): string[] => [
  "Your phone is still to try. monad cannot see from here whether it gets to the server.",
  moves
    ? "  1. Open monad on the phone, wherever it is, and leave it open until monad device list says here that it has heard of the new relay."
    : "  1. At home, or with Tailscale on, open monad on the phone, open Settings, and leave it open until the line under this computer names the relay.",
  "  2. Switch off Wi-Fi on the phone, and Tailscale too if it is there.",
  moves
    ? "  3. Open monad again. monad device list now says that it came through the new one."
    : "  3. Open monad again. In Settings the line under this computer now says that it comes through the relay.",
  "If it does, it works over mobile data. A hotel or an office can still have a network that lets nothing of this through.",
];

/** A relay that answers this computer, and what is said of it that depends on how it came to its server. */
export interface Answering {
  /** Where phones are to find it, and where monadd calls it: host and port. */
  address: string;
  /** How it went at each address that the host leads to. One of them at least answers. */
  answers: Asked[];
  /** What monadd calls now: the present relay, and the one from before that. */
  before?: string;
  beforeThat?: string;
  /** What becomes of these. */
  move?: RelayMove;
  /** Notes where the relay is, for the commands that come later. */
  keep(): void;
  words: {
    /** That the relay runs. */
    runs: string[];
    /** Why one that does not let this computer in is another one. */
    refused: string;
    /** What monadd does when it gets no line there, if that is something else than what it did before. */
    back?: string;
    /** Behind a try that failed. */
    again: string;
    /** The command for the same relay by another name of its server, which has `<name>` in it. */
    byName: string;
    /** Of the servers that are left behind by this, if there are any. */
    left: string[];
    /** What to do for another computer, and what else there is to know. */
    next: string[];
  };
}

/** Why a relay that answers at the address is not shown to be the right one, or undefined. */
function whyNoLine(relay: RelayStanding | undefined, { address, words }: Answering): string | undefined {
  switch (relay?.state) {
    case "connected":
    // Nobody to call it for yet, and then monadd does not. That the relay knows this computer was asked without it.
    case "nobody_paired":
      return undefined;
    case "refused":
      return words.refused;
    case "here":
      return `monadd found a relay on this computer only, and none at ${address}.`;
    case "unreachable":
      return `monadd gets no line to the relay at ${address}: ${relay.error}.`;
    default:
      return `monadd has no answer yet from the relay at ${address}.`;
  }
}

/** Has monadd call it, sees that it has its line there, and says what there is to say. 0 where all that can be seen from here is right. */
export async function haveItCalled(deps: RelayDeps, relay: Answering): Promise<number> {
  const { terminal, control, home } = deps;
  const { address, answers, before, beforeThat, move, words } = relay;
  const { host, port } = relayPlace(address) as { host: string; port: number };
  const say = (text: string): void => terminal.write(`${text}\n`);
  let told = await control.setRelay(address, move?.beside);
  // The first try can be a moment too early, and the next one comes by itself.
  for (const until = performance.now() + (deps.askForMs ?? 15_000); told.ok && performance.now() < until; told = await control.ways()) {
    if (!["trying", "unreachable"].includes(told.ways.relay?.state ?? "")) {
      break;
    }
    await Bun.sleep(1_000);
  }
  if (!told.ok) {
    say(whyNot(told));
    return 1;
  }
  let why = whyNoLine(told.ways.relay, relay);
  const keys = keysOf(home);
  const answering = answers.filter((each) => each.why === undefined).map((each) => each.address);
  // Without a phone monadd calls nobody, so the relay is asked here whether it knows this computer.
  if (told.ways.relay?.state === "nobody_paired" && keys && (await askRelay(answering, port, { forMs: 0, keys })).every((each) => each.why === NOT_LET_IN)) {
    why = words.refused;
  }
  say("");
  if (why !== undefined) {
    say(why);
    if (before === address) {
      say("monadd goes on trying.");
    } else {
      // One that took a word about the relay beside it takes one about this too.
      const back = await (before === undefined || move?.beside === undefined
        ? control.setRelay(before ?? null)
        : control.setRelay(before, { before: beforeThat ?? null, calls: move.keeps === undefined ? [address] : [address, move.keeps] }));
      const again = beforeThat === undefined ? `the relay at ${before}` : `the relays at ${before} and ${beforeThat}`;
      say(!back.ok ? whyNot(back) : (words.back ?? (before === undefined ? "monadd calls no relay, as before." : `monadd calls ${again} again, as before.`)));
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
  relayLines(told.ways).forEach(say);
  if (/^[\d.]+$/.test(host)) {
    say(`${host} is a number and no name. Some mobile networks have trouble with that. With a name of your own that leads to it, run: ${words.byName}`);
  }
  say(`After a restart of ${deps.comesBack.here} ${RESTART[deps.comesBack.by]}`);
  say("");
  if (told.ways.relay?.state === "nobody_paired") {
    say("No phone is paired with this computer yet, and none pairs through a relay. Run monad device expose --home, then monad device pair, with the phone in the same network.");
  }
  const { relayBefore } = told.ways;
  say(phoneSteps(relayBefore !== undefined).join("\n"));
  say("");
  if (relayBefore) {
    say(
      `Until you end that, monadd calls the old relay at ${relayBefore.address} too, and whoever runs that one goes on seeing when a phone and this computer talk, and both network addresses. Do not end it before a phone came through the new one.`,
    );
    whoHeard(told.ways, await control.devices(), (old) => endsLineTo(home, old)).forEach(say);
  }
  [...words.left, ...words.next].forEach(say);
  return 0;
}
