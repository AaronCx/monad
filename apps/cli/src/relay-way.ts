import { monadStateDir } from "@aaroncx/engine";
import { type DeviceSummary, RELAY_PORT, type RelayPlace, type RelayStanding, relayPlace, type WaysResponse } from "@aaroncx/protocol";
import type { Beside, PairingControl, Refusal } from "./app-control.ts";
import { noWayLeft } from "./expose.ts";
import { endsOldLine, goesBackTo, hasItSince, hereIsRefused, isOnThisMac, type OldRelay, oldRelay, stillToEnd } from "./relay-note.ts";
import { displayText, localTime } from "./render.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device expose --relay` and `unexpose --relay` (decision record 0023, "The relay"): whether monadd keeps a line to a
 * relay, through which paired phones come from anywhere, and what is said while it keeps one to the relay from before too ("When the relay
 * moves"). The relay itself is `monad relay` (relay.ts), on another machine or on this one.
 */

export const stands = (relay: RelayStanding | undefined): boolean => relay?.state === "connected" || relay?.state === "here";
/** Nobody there lets this computer in. One that monadd has not tried yet is not silent. */
export const isSilent = (relay: RelayStanding | undefined): boolean => relay?.state === "unreachable" || relay?.state === "refused";

/** The same of the one that runs on this Mac as a job of its own. That monadd calls it here and nowhere else is as it should be. */
function standingHere({ address, state, error }: RelayStanding): string {
  const told = `Your phones are told that it is at ${address}`;
  switch (state) {
    case "nobody_paired":
      return `monadd calls the relay on this Mac as soon as a phone is paired. ${told}.`;
    case "trying":
      return `monadd calls the relay on this Mac, and has no answer yet. ${told}.`;
    case "connected":
    case "here":
      return `The line to the relay on this Mac stands. ${told}.`;
    case "refused":
      return "The relay on this Mac does not let this computer in. Run monad relay install --here again, which gives it a line there.";
    case "unreachable":
      return `There is no line to the relay on this Mac: ${error}. monadd tries again.`;
  }
}

/** How a relay stands that the person named. */
function standing(relay: RelayStanding, home: string): string {
  const { address, name, state, error } = relay;
  if (isOnThisMac(home, address)) {
    return standingHere(relay);
  }
  switch (state) {
    case "nobody_paired":
      return `monadd calls the relay at ${address} as soon as a phone is paired.`;
    case "trying":
      return `monadd calls the relay at ${address}, and has no answer yet.`;
    case "connected":
      return `The line to the relay at ${address} stands.`;
    case "here":
      return `The line to the relay stands, but from here it was found on this computer only, and not at ${address}. ${hereIsRefused(home) === undefined ? "A router can be the reason" : "That can be the relay on this Mac"}. Whether a phone finds it there shows on a phone without Wi-Fi.`;
    case "refused":
      return `The relay at ${address} does not let this computer in. Where monad relay install made it, run monad relay allow ${name} on the computer where you ran that. One that you started by hand needs --allow ${name}. monadd tries again.`;
    case "unreachable":
      return `There is no line to the relay at ${address}: ${error}. monadd tries again.`;
  }
}

/** The same of the relay from before. That one is to go, so that it does not answer is no failure, and no reason is named. */
function oldStanding({ address, state }: RelayStanding, isSecond: boolean): string {
  switch (state) {
    case "nobody_paired":
      return `It calls the old relay too then, at ${address}.`;
    case "trying":
      return `monadd calls the old relay at ${address} too, and has no answer yet.`;
    case "connected":
    case "here":
      return `The line to the old relay at ${address} stands${isSecond ? " too" : ""}.`;
    case "refused":
    case "unreachable":
      return `The old relay at ${address} does not answer. monadd goes on calling it, for phones that know only that one.`;
  }
}

/** A line for each relay that somebody named, the present one first. `home` is $MONAD_HOME. */
export const relayLines = ({ relay, relayBefore }: WaysResponse, home = monadStateDir()): string[] => [...(relay ? [standing(relay, home)] : []), ...(relayBefore ? [oldStanding(relayBefore, stands(relay))] : [])];

// ---------------------------------------------------------------- while the relay moves

const names = (devices: readonly DeviceSummary[]): string => {
  const all = devices.map(({ name }) => displayText(name));
  return [...all.slice(0, -2), all.slice(-2).join(" and ")].join(", ");
};
const have = (devices: readonly DeviceSummary[]): string => (devices.length === 1 ? "has" : "have");

/** The phones whose last answer did not have the relay at `address` in front, as far as monadd knows. An app that keeps one relay knows another one then, or none. */
const unaware = (devices: readonly DeviceSummary[], address: string): DeviceSummary[] => devices.filter(({ relays }) => !relays?.some((relay) => relay.address === address && relay.heard));

/** Those of which monadd has noted nothing that helps here: they have not asked since it began to, or heard last of a relay that it calls no more, and find nobody there. */
const unnoted = (devices: readonly DeviceSummary[]): DeviceSummary[] => devices.filter(({ relays }) => !relays?.some(({ heard }) => heard));

const STRANDED = "Away from home and without Tailscale, such a phone does not find this computer until it was at home or in Tailscale once.";
const ONLY_NEAR = "For as long as that is so, your phones reach this computer only at home or through Tailscale, where that is set up.";

/** Whom it hits that of the two relays only the one at `stays` is called from now on. Nothing where every phone knows that one. */
export function whoLoses({ relay }: Pick<WaysResponse, "relay">, devices: readonly DeviceSummary[], stays: string): string[] {
  const lost = unaware(devices, stays);
  const unknown = unnoted(lost);
  const others = lost.filter((device) => !unknown.includes(device));
  const why =
    stays === relay?.address ? `${names(others)} ${have(others)} not heard of the relay at ${stays} yet.` : `The relay that ${names(others)} ${have(others)} heard of last is another one than that at ${stays}.`;
  return [
    ...(others.length === 0 ? [] : [`${why} ${STRANDED}`]),
    ...(unknown.length === 0 ? [] : [`monadd does not know whether ${names(unknown)} ${have(unknown)} heard of the relay at ${stays}. If not: ${STRANDED}`]),
  ];
}

/** That the one of the two that stays does not answer, for who is about to end the other one. Nothing where it stands, or where nobody is there for whom it would be called. */
export function whatStays({ relay, relayBefore }: WaysResponse, stays: string, home = monadStateDir()): string[] {
  const left = [relay, relayBefore].find((one) => one?.address === stays);
  return left && left.state !== "nobody_paired" && !stands(left) ? [`${standing(left, home)} ${ONLY_NEAR}`] : [];
}

/** What a person does when a phone does not get through the new one. At home it would only hear of that first once more. */
const givenUp = (old: OldRelay): string =>
  `the app keeps one relay only, and has given up the old one by then. To go back, run ${goesBackTo(old)}. Then open monad on the phone once at home, or with Tailscale on, so that it hears of that.`;

/**
 * Which phones have heard of the present relay, and when and how the line to the old one ends. Nothing while monadd calls only one. Right behind
 * the steps for the phone (`hasSteps`) what to do when one does not get through was just said.
 */
export async function whoHeard({ relay, relayBefore }: WaysResponse, devices: readonly DeviceSummary[], home: string, hasSteps = false): Promise<string[]> {
  if (!relay || !relayBefore) {
    return [];
  }
  const through = ({ relays }: DeviceSummary, address: string): string | undefined => {
    const at = relays?.find((one) => one.address === address)?.cameAt;
    return at !== undefined && at >= hasItSince(home, address) ? at : undefined;
  };
  const lines = devices.map((device) => {
    const [came, cameBefore] = [through(device, relay.address), through(device, relayBefore.address)];
    const name = displayText(device.name);
    return unaware([device], relay.address).length === 0
      ? `${name} has heard of the new relay${came === undefined ? "" : `, and last came through it on ${localTime(came)}`}.`
      : `${name} has not heard of the new relay yet${unnoted([device]).length > 0 ? ", as far as monadd knows" : ""}${cameBefore === undefined ? "" : `. It last came through the old one, on ${localTime(cameBefore)}`}.`;
  });
  const old = await oldRelay(home, relayBefore.address, callsOf({ relay, relayBefore }));
  const isTried = devices.some((device) => through(device, relay.address) !== undefined);
  return [...lines, ...howItEnds({ relay, relayBefore }, devices, old, { isTried, hasSteps, isOnMac: isOnThisMac(home, relayBefore.address) })];
}

/** `isTried`: a phone came through the new one. `isOnMac`: the old one runs on this Mac as a job of its own. */
function howItEnds(
  { relay, relayBefore }: { relay: RelayStanding; relayBefore: RelayStanding },
  devices: readonly DeviceSummary[],
  old: OldRelay,
  { isTried, hasSteps, isOnMac }: { isTried: boolean; hasSteps: boolean; isOnMac: boolean },
): string[] {
  const isLate = unaware(devices, relay.address).length > 0;
  const ends = endsOldLine(old, stands(relayBefore) ? "answers" : "silent");
  const endsGone = `If the old one is gone for good, ${endsOldLine(old, "gone")}`;
  const still = stands(relayBefore) ? [] : stillToEnd(old, isLate);
  if (devices.length === 0) {
    return [`No phone is paired that could need the old one, so ${ends}`, ...still];
  }
  if (!stands(relay)) {
    // Until then monadd names the old one first, and an app that keeps one relay keeps that.
    const later = isLate ? "A phone hears of the new one once that answers too." : "It can end once the new one answers again.";
    if (!stands(relayBefore)) {
      return [`Neither of the two answers now, so no phone comes through one. ${endsGone}`, ...(isLate ? still : [])];
    }
    return relayBefore.state === "here" && !isOnMac && relayPlace(relay.address)?.port === relayPlace(relayBefore.address)?.port
      ? [`Only the old relay answers now. monadd found it on this computer, at the port that both have. If that is the new one, ${ends}`, `If it is not, leave the line to it as it is. ${later}`]
      : [`Only the old relay answers now, so leave the line to it as it is. ${later}`];
  }
  const isProven = relay.state === "connected" || isTried;
  const tries = "with Wi-Fi and Tailscale off";
  const unknown = unnoted(devices);
  const tried = isProven ? "" : `, and one came through it ${tries}`;
  if (isLate && isSilent(relayBefore)) {
    return [`The old one does not answer, so a phone hears of the new one only at home or with Tailscale on, the next time that somebody opens monad on it. ${endsGone}`, ...still];
  }
  return [
    isLate
      ? unknown.length === 0
        ? `A phone hears of it the next time that somebody opens monad on it, wherever it is. Once each of them has${tried}, ${ends}`
        : `A phone that knows one of the two hears of it the next time that somebody opens monad on it, wherever it is. One that knows neither does so only at home or with Tailscale on, and monadd does not know whether ${names(unknown)} ${have(unknown)} heard of either. Once every phone has heard of the new one${tried}, ${ends}`
      : isProven
        ? `Every phone has heard of the new one, so ${ends}`
        : `Every phone has heard of the new one. Whether they get to it monadd cannot see from here, so try that first, ${tries}. Once one came through it, ${ends}`,
    ...(isProven || hasSteps || isSilent(relayBefore) ? [] : [`If one does not get through: ${givenUp(old)}`]),
    ...still,
  ];
}

/**
 * Only the phone can show that the way is open from everywhere. Each step is there because without it the try would say nothing. While monadd
 * calls the old relay too, the phone's own words would be the same for both, so then this computer says which one it was. An app that is open and
 * connected asks for the relay only when it is opened again, so that is a step there.
 */
export async function phoneSteps({ relay, relayBefore }: WaysResponse, devices: readonly DeviceSummary[], home: string): Promise<string[]> {
  const again = "If it was open there already, leave it and open it again";
  const [near, unknown] = ["at home or with Tailscale on", unnoted(devices)];
  const where = isSilent(relayBefore) || (unknown.length > 0 && unknown.length === devices.length) ? near : `wherever it is${unknown.length === 0 ? "" : `, and on ${names(unknown)} ${near}`}`;
  const isHere = relay !== undefined && isOnThisMac(home, relay.address);
  return [
    `Your phone is still to try. monad cannot see from here whether ${isHere ? "your router and your provider let it in" : `it gets to the ${relayBefore ? "new relay" : "server"}`}.`,
    relayBefore
      ? `  1. Open monad on the phone, ${where}. ${again}. monad device list says here when it has heard of the new relay.`
      : "  1. At home, or with Tailscale on, open monad on the phone, open Settings, and leave it open until the line under this computer names the relay.",
    "  2. Switch off Wi-Fi on the phone, and Tailscale too if it is there.",
    relayBefore
      ? "  3. Open monad again. monad device list now says that it came through the new one."
      : "  3. Open monad again. In Settings the line under this computer now says that it comes through the relay.",
    "If it does, it works over mobile data. A hotel or an office can still have a network that lets nothing of this through.",
    ...(relayBefore && !isSilent(relayBefore) ? [`If it does not: ${givenUp(await oldRelay(home, relayBefore.address, callsOf({ relay, relayBefore })))}`] : []),
  ];
}

/** The relays that monadd calls, the present one first. */
export const callsOf = ({ relay, relayBefore }: Pick<WaysResponse, "relay" | "relayBefore">): string[] => [relay?.address, relayBefore?.address].filter((address) => address !== undefined);

/** What becomes of the relays that monadd calls now when it is told of another one. */
export interface RelayMove {
  /** The one that it goes on calling beside it, and the other one that it called until now. */
  keeps?: string;
  drops?: string;
  /** What to tell it for that (setRelay). */
  beside: Beside;
  /** The running monadd can call only one. */
  isOlder: boolean;
}

/** `isSame` says of an address whether it is that of the same relay, at another port or by another name: that one has no place beside itself. */
export function relayMove({ relay, relayBefore }: WaysResponse, devices: readonly DeviceSummary[], address: string, isSame: (other: string) => boolean = () => false): RelayMove {
  const others = callsOf({ relay, relayBefore }).filter((other) => other !== address && !isSame(other));
  const isOlder = relay !== undefined && devices.some(({ relays }) => relays === undefined);
  // Of two the present one stays, unless only the other one answers and a phone heard last of that: it would be lost then, and comes through that one now.
  // One of which monadd has noted nothing is no reason: nobody knows whether the old one helps it, and every other phone would lose its way for that.
  const byNeed = others.length > 1 && isSilent(relay) && stands(relayBefore) && devices.some((device) => unaware([device], relayBefore?.address ?? "").length === 0) ? others.toReversed() : others;
  // Without a phone nobody knows the one from before, and monadd does not keep it then. One can be paired until monadd hears of this, and then it does.
  const [keeps, drops] = devices.length === 0 ? [] : byNeed;
  return { keeps, drops, isOlder, beside: { ...(devices.length === 0 ? {} : { before: keeps ?? null }), calls: callsOf({ relay, relayBefore }) } };
}

const CALLS_ONE = "The running monadd can call one relay only, and a phone that is out would not find this computer any more: it is older than this monad. Run monad daemon stop, then try again";
export const ONE_ONLY = `${CALLS_ONE}.`;

/**
 * Tells monadd which relay to call, or none, and which ones it called when the person was asked. A monadd that can call only one calls that word
 * invalid and is told without it. It cannot compare then, so that is done here right before: nothing is told where it calls another relay by now, or
 * where a phone was paired since that knows the one that would go. Where one was paired already, the command ended before (`isOlder`).
 */
export async function setRelay(control: PairingControl, relay: string | null, beside: Beside): ReturnType<PairingControl["setRelay"]> {
  const told = await control.setRelay(relay, beside);
  if (told.ok || told.code !== "invalid_request") {
    return told;
  }
  const now = await control.ways();
  if (!now.ok) {
    return now;
  }
  const calls = callsOf(now.ways);
  if (calls.join() !== beside.calls.join()) {
    return { ok: false, status: 409, code: "relay_changed", error: "the relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again" };
  }
  const isReplaced = relay !== null && calls.length > 0 && !calls.includes(relay) && beside.before === undefined;
  return isReplaced && (await control.devices()).length > 0 ? { ok: false, status: 409, code: "relay_still_needed", error: CALLS_ONE } : await control.setRelay(relay);
}

/** What the person reads of it before the yes. `home` is $MONAD_HOME. */
export function moveText({ relay, relayBefore }: WaysResponse, { keeps, drops }: RelayMove, devices: readonly DeviceSummary[], home: string): string[] {
  if (keeps === undefined) {
    return [];
  }
  const isDead = isSilent([relay, relayBefore].find((one) => one?.address === keeps));
  const drop = (at: string): string => {
    const lost = whoLoses({ relay }, devices, keeps).join(" ");
    return at === relay?.address
      ? `It calls the one at ${at} too, which does not answer, and will not any more. ${lost || "Every phone has heard last of the one that stays."}`
      : `It calls the one from before that too, at ${at}, and will not any more. ${lost || "Every phone has heard of a later one."}`;
  };
  return [
    isDead
      ? `monadd calls the relay at ${keeps} now, and that one does not answer. monadd goes on calling it beside this one until you end that, in case it comes back. Until it does, a phone that is out and knows only that one does not find this computer, until it is at home or in Tailscale once. There it hears of this one.`
      : `monadd calls the relay at ${keeps} now, and goes on calling it beside this one until you end that, because a phone that is out may know only that one. A phone that comes through either of them hears of both, this one first. The app keeps only the first.`,
    // On this Mac it is the person's own, and nobody gets its address after him.
    ...(isOnThisMac(home, keeps)
      ? []
      : [`For as long as that lasts, ${isDead ? "whoever answers there sees" : "whoever runs the old relay goes on seeing"} when a phone and this computer talk, how much, and the network addresses of both. End it when you give that server back: whoever has its address next sees the same, and can keep your phones from getting through the new one too. He can read nothing and change nothing.`]),
    ...(drops === undefined ? [] : [drop(drops)]),
  ];
}

/** A monadd that knows the door for the home network and no relay calls the request invalid. */
export const whyNot = ({ code, error }: Refusal): string =>
  code === "not_found" || code === "invalid_request" ? "The running monadd knows no relay: it is older than this monad. Run monad daemon stop, then try again." : `${error}.`;

/** What to type on the machine that is to be the relay. */
function command({ address, name }: RelayStanding): string {
  const { port } = relayPlace(address) as RelayPlace;
  return `monad relay --allow ${name}${port === RELAY_PORT ? "" : ` --port ${port}`}`;
}

export async function exposeRelay(
  { control, terminal, yes, address, home = monadStateDir() }: { control: PairingControl; terminal: Terminal; yes: boolean; address: string; home?: string },
): Promise<number> {
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const isNew = now.ways.relay?.address !== address;
  const devices = now.ways.relay && isNew ? await control.devices() : [];
  const move = relayMove(now.ways, devices, address);
  if (isNew) {
    if (move.isOlder) {
      say(ONE_ONLY);
      return 1;
    }
    say(`This has monadd call the relay at ${address} and wait there for the phones that you paired. They reach this computer through it from anywhere, without Tailscale, if the app on them is one that knows relays. It opens no port here.`);
    say(
      "Whoever runs that relay, and whoever listens on the way to it, can see that this computer and a phone talk, when, how much, and the network addresses of both. Never what: the relay cannot read, change or answer anything, and only phones that you paired get in.",
    );
    say("If you lose a phone, monad device revoke on each computer shuts it out. To take it out of Tailscale does not close this way to it. To stop the relay does, for every phone that comes only through it.");
    moveText(now.ways, move, devices, home).forEach(say);
    if (!yes) {
      if (!terminal.interactive) {
        say("expose --relay asks before it calls anybody: run it in a terminal, or pass --yes.");
        return 1;
      }
      if (!isYes(await terminal.ask("Use it? [y/N] "))) {
        say("Nothing was changed.");
        return 1;
      }
    }
  }
  const named = await setRelay(control, address, move.beside);
  if (!named.ok) {
    say(whyNot(named));
    return 1;
  }
  const relay = named.ways.relay as RelayStanding;
  if (relay.name === undefined) {
    say(standing(relay, home));
    return 1;
  }
  // Where the line stands, somebody has done that already.
  if (relay.state !== "connected" && !isOnThisMac(home, address)) {
    say(
      `If monad relay install made the relay there, it runs already and only has to know this computer. Run monad relay allow ${relay.name} on the computer where you ran that, if you did not yet.`,
    );
    say("If there is no relay yet, run on the machine that is to be one:");
    say(`\n  ${command(relay)}\n`);
    say(
      `That is a small server, or a computer at home if your router leads its port ${relayPlace(address)?.port} there. Some providers give a home no public address of its own, and then it has to be a server.`,
    );
  }
  relayLines(named.ways, home).forEach(say);
  say(
    relay.state === "nobody_paired"
      ? "Next: monad device pair. No phone pairs through a relay, so for that monad device expose --home or monad device expose has to be on."
      : `monad device list says how it stands. ${named.ways.relayBefore ? "" : "A paired phone hears of it the next time that it reaches this computer. "}An app that knows no relays yet leaves it out.`,
  );
  if (named.ways.relayBefore) {
    const paired = await control.devices();
    const steps = stands(relay) ? ["", ...(await phoneSteps(named.ways, paired, home)), ""] : [];
    [...steps, ...(await whoHeard(named.ways, paired, home, steps.length > 0))].forEach(say);
  }
  say(`monad device unexpose --relay ${named.ways.relayBefore ? "ends both lines" : "switches it off"}.`);
  return 0;
}

/** Has monadd call only the relay at `stays` of the two that it called when it said `ways`. Says so, and how that one stands, or why not. Undefined where it did not. */
export async function callOnly({ control, terminal, home }: { control: PairingControl; terminal: Terminal; home?: string }, ways: WaysResponse, stays: string): Promise<WaysResponse | undefined> {
  const ended = await control.setRelay(stays, { before: null, calls: callsOf(ways) });
  if (!ended.ok) {
    terminal.write(`${whyNot(ended)}\n`);
    return undefined;
  }
  terminal.write([`monadd calls only the relay at ${stays} now.`, ...relayLines(ended.ways, home), ""].join("\n"));
  return ended.ways;
}

/** Ends the line to the relay at `address`, or to every one. */
export async function unexposeRelay({ control, terminal, address }: { control: PairingControl; terminal: Terminal; address?: string }): Promise<number> {
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const calls = callsOf(now.ways);
  if (address !== undefined && !calls.includes(address)) {
    say(`monadd calls no relay at ${address}.${calls.length === 0 ? "" : ` It calls ${calls.join(" and ")}.`} Nothing was changed.`);
    return 1;
  }
  const stays = address === undefined ? undefined : calls.find((each) => each !== address);
  if (stays !== undefined) {
    const lost = whoLoses(now.ways, await control.devices(), stays);
    const then = await callOnly({ control, terminal }, now.ways, stays);
    if (!then) {
      return 1;
    }
    if (whatStays(then, stays).length > 0) {
      say(`${ONLY_NEAR} monad device expose --relay ${address} has monadd call the other one again.`);
    }
    say(`What came through the one at ${address} was cut. If you run that one, it goes on until you stop it.`);
    lost.forEach(say);
    return 0;
  }
  const ended = await setRelay(control, null, { calls });
  if (!ended.ok) {
    say(whyNot(ended));
    return 1;
  }
  say(
    calls.length > 1
      ? `monadd calls no relay any more, neither ${calls.join(" nor ")}, and what came through them was cut. A relay that you run goes on until you stop it.`
      : "monadd calls no relay any more, and what came through one was cut. A relay that you run goes on until you stop it.",
  );
  terminal.write(noWayLeft());
  return 0;
}
