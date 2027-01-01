import { monadStateDir } from "@aaroncx/engine";
import { type DeviceSummary, RELAY_PORT, type RelayPlace, type RelayStanding, relayPlace, type WaysResponse } from "@aaroncx/protocol";
import type { Beside, PairingControl, Refusal } from "./app-control.ts";
import { noWayLeft } from "./expose.ts";
import { endsLineTo } from "./relay-note.ts";
import { displayText, localTime } from "./render.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device expose --relay` and `unexpose --relay` (decision record 0023, "The relay"): whether monadd keeps a line to a
 * relay, through which paired phones come from anywhere, and what is said while it keeps one to the relay from before too ("When the relay
 * moves"). The relay itself is `monad relay` (relay.ts), on another machine or on this one.
 */

const stands = (relay: RelayStanding | undefined): boolean => relay?.state === "connected" || relay?.state === "here";

/** How a relay stands that the person named. */
function standing({ address, name, state, error }: RelayStanding): string {
  switch (state) {
    case "nobody_paired":
      return `monadd calls the relay at ${address} as soon as a phone is paired.`;
    case "trying":
      return `monadd calls the relay at ${address}, and has no answer yet.`;
    case "connected":
      return `The line to the relay at ${address} stands.`;
    case "here":
      return `The line to the relay stands, but from here it was found on this computer only, and not at ${address}. A router can be the reason. Whether a phone finds it there shows on a phone without Wi-Fi.`;
    case "refused":
      return `The relay at ${address} does not let this computer in. Where monad relay install made it, run monad relay allow ${name} on the computer where you ran that. One that you started by hand needs --allow ${name}. monadd tries again.`;
    case "unreachable":
      return `There is no line to the relay at ${address}: ${error}. monadd tries again.`;
  }
}

/** The same of the relay from before. That one is to go, so that it does not answer is no failure, and no reason is named. */
function oldStanding({ address, state }: RelayStanding): string {
  switch (state) {
    case "nobody_paired":
      return `It calls the old relay too then, at ${address}.`;
    case "trying":
      return `monadd calls the old relay at ${address} too, and has no answer yet.`;
    case "connected":
    case "here":
      return `The line to the old relay at ${address} stands too.`;
    case "refused":
    case "unreachable":
      return `The old relay at ${address} does not answer. monadd goes on calling it, for phones that know only that one.`;
  }
}

/** A line for each relay that somebody named, the present one first. */
export const relayLines = ({ relay, relayBefore }: WaysResponse): string[] => [...(relay ? [standing(relay)] : []), ...(relayBefore ? [oldStanding(relayBefore)] : [])];

// ---------------------------------------------------------------- while the relay moves

const names = (devices: readonly DeviceSummary[]): string => {
  const all = devices.map(({ name }) => displayText(name));
  return [...all.slice(0, -2), all.slice(-2).join(" and ")].join(", ");
};
const have = (devices: readonly DeviceSummary[]): string => (devices.length === 1 ? "has" : "have");

/** The phones whose last answer did not have the relay at `address` in front, as far as monadd knows. An app that keeps one relay knows another one then, or none. */
const unaware = (devices: readonly DeviceSummary[], address: string): DeviceSummary[] => devices.filter(({ relays }) => !relays?.some((relay) => relay.address === address && relay.heard));

/** Those of which monadd has noted nothing that helps here: they have not asked since it began to, or heard last of a relay that it calls no more. */
const unnoted = (devices: readonly DeviceSummary[]): DeviceSummary[] => devices.filter(({ relays }) => !relays?.some(({ heard }) => heard));

const STRANDED = "Away from home and without Tailscale, such a phone does not find this computer until it was at home or in Tailscale once.";
const ONLY_NEAR = "For as long as that is so, your phones reach this computer only at home or through Tailscale, where that is set up.";

/** Whom it hits that of the two relays only the one at `stays` is called from now on. Nothing where every phone knows that one. */
export function whoLoses({ relay }: WaysResponse, devices: readonly DeviceSummary[], stays: string): string[] {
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
export function whatStays({ relay, relayBefore }: WaysResponse, stays: string): string[] {
  const left = [relay, relayBefore].find((one) => one?.address === stays);
  return left && left.state !== "nobody_paired" && !stands(left) ? [`${standing(left)} ${ONLY_NEAR}`] : [];
}

/** Which phones have heard of the present relay, and how the line to the old one ends. Nothing while monadd calls only one. */
export function whoHeard({ relay, relayBefore }: WaysResponse, devices: readonly DeviceSummary[], ends: (address: string) => string): string[] {
  if (!relay || !relayBefore) {
    return [];
  }
  const through = ({ relays }: DeviceSummary, address: string): string | undefined => relays?.find((one) => one.address === address)?.cameAt;
  const lines = devices.map((device) => {
    const [came, cameBefore] = [through(device, relay.address), through(device, relayBefore.address)];
    return unaware([device], relay.address).length > 0
      ? `${displayText(device.name)} has not heard of the new relay yet${unnoted([device]).length > 0 ? ", as far as monadd knows" : ""}${cameBefore === undefined ? "" : `. It last came through the old one, on ${localTime(cameBefore)}`}.`
      : `${displayText(device.name)} has heard of the new relay${came === undefined ? "" : `, and last came through it on ${localTime(came)}`}.`;
  });
  const end = `this ends the line to the old one: ${ends(relayBefore.address)}`;
  // Until then monadd names the old one first, and an app that keeps one relay keeps that.
  const when = relay.state === "connected" || relay.state === "here" ? "" : "the line to it stands and ";
  return [
    ...lines,
    unaware(devices, relay.address).length > 0
      ? `A phone hears of it as soon as ${when}it reaches this computer, on any way. Once each of them has, ${end}`
      : `${devices.length === 0 ? "No phone is paired that could need the old one" : "Every phone has heard of the new one"}, so ${end}`,
  ];
}

/** The relays that monadd calls, the present one first. */
export const callsOf = ({ relay, relayBefore }: Pick<WaysResponse, "relay" | "relayBefore">): string[] => [relay?.address, relayBefore?.address].filter((address) => address !== undefined);

/** What becomes of the relays that monadd calls now when it is told of another one. */
export interface RelayMove {
  /** The one that it goes on calling beside it, and the one that it called beside that until now. */
  keeps?: string;
  drops?: string;
  /** What to tell it for that (PairingControl.setRelay). */
  beside?: Beside;
  /** The running monadd can call only one. */
  isOlder: boolean;
}

/** `isSame` says of an address whether it is that of the same relay, at another port or by another name: that one has no place beside itself. */
export function relayMove({ relay, relayBefore }: WaysResponse, devices: readonly DeviceSummary[], address: string, isSame: (other: string) => boolean = () => false): RelayMove {
  const others = callsOf({ relay, relayBefore }).filter((other) => other !== address && !isSame(other));
  const isOlder = relay !== undefined && devices.some(({ relays }) => relays === undefined);
  // Without a phone nobody knows the one from before, and monadd does not keep it then.
  const [keeps, drops] = devices.length === 0 ? [] : others;
  return { keeps, drops, isOlder, ...(isOlder || devices.length === 0 || relay === undefined ? {} : { beside: { before: keeps ?? null, calls: callsOf({ relay, relayBefore }) } }) };
}

export const ONE_ONLY =
  "The running monadd can call one relay only, and a phone that is out would not find this computer any more: it is older than this monad. Run monad daemon stop, then try again.";

/** What the person reads of it before the yes. */
export function moveText({ keeps, drops }: RelayMove, devices: readonly DeviceSummary[]): string[] {
  if (keeps === undefined) {
    return [];
  }
  const late = unaware(devices, keeps);
  return [
    `monadd calls the relay at ${keeps} now, and goes on calling it beside this one until you end that, because a phone that is out may know only that one. A phone that comes through either of them hears of both, this one first.`,
    "For as long as that lasts, whoever runs the old relay goes on seeing when a phone and this computer talk, how much, and the network addresses of both.",
    ...(drops === undefined
      ? []
      : [
          `It calls the one from before that too, at ${drops}, and will not any more. ${late.length === 0 ? "Every phone has heard of a later one." : `${names(late)} ${have(late)} not heard of a later one yet. ${STRANDED}`}`,
        ]),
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
    moveText(move, devices).forEach(say);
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
  const named = await control.setRelay(address, move.beside);
  if (!named.ok) {
    say(whyNot(named));
    return 1;
  }
  const relay = named.ways.relay as RelayStanding;
  if (relay.name === undefined) {
    say(standing(relay));
    return 1;
  }
  // Where the line stands, somebody has done that already.
  if (relay.state !== "connected") {
    say(
      `If monad relay install made the relay there, it runs already and only has to know this computer. Run monad relay allow ${relay.name} on the computer where you ran that, if you did not yet.`,
    );
    say("If there is no relay yet, run on the machine that is to be one:");
    say(`\n  ${command(relay)}\n`);
    say(
      `That is a small server, or a computer at home if your router leads its port ${relayPlace(address)?.port} there. Some providers give a home no public address of its own, and then it has to be a server.`,
    );
  }
  relayLines(named.ways).forEach(say);
  say(
    relay.state === "nobody_paired"
      ? "Next: monad device pair. No phone pairs through a relay, so for that monad device expose --home or monad device expose has to be on."
      : "monad device list says how it stands. A paired phone hears of it the next time that it reaches this computer. An app that knows no relays yet leaves it out.",
  );
  if (named.ways.relayBefore) {
    whoHeard(named.ways, await control.devices(), (old) => endsLineTo(home, old)).forEach(say);
  }
  say(`monad device unexpose --relay ${named.ways.relayBefore ? "ends both lines" : "switches it off"}.`);
  return 0;
}

/** Has monadd call only the relay at `stays` of the two that it called when it said `ways`. Says so, and how that one stands, or why not. Undefined where it did not. */
export async function callOnly({ control, terminal }: { control: PairingControl; terminal: Terminal }, ways: WaysResponse, stays: string): Promise<WaysResponse | undefined> {
  const ended = await control.setRelay(stays, { before: null, calls: callsOf(ways) });
  if (!ended.ok) {
    terminal.write(`${whyNot(ended)}\n`);
    return undefined;
  }
  terminal.write([`monadd calls only the relay at ${stays} now.`, ...relayLines(ended.ways), ""].join("\n"));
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
  const ended = await control.setRelay(null);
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
