import { RELAY_PORT, type RelayPlace, type RelayStanding, relayPlace, type WaysResponse } from "@aaroncx/protocol";
import type { PairingControl, Refusal } from "./app-control.ts";
import { noWayLeft } from "./expose.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device expose --relay` and `unexpose --relay` (decision record 0023, "The relay"): whether monadd keeps a line to a
 * relay, through which paired phones come from anywhere. The relay itself is `monad relay` (relay.ts), on another machine or on
 * this one.
 */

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

/** The line for `monad device list`, while somebody named a relay. */
export const relayLine = ({ relay }: WaysResponse): string[] => (relay ? [standing(relay)] : []);

/** A monadd that knows the door for the home network and no relay calls the request invalid. */
export const whyNot = ({ code, error }: Refusal): string =>
  code === "not_found" || code === "invalid_request" ? "The running monadd knows no relay: it is older than this monad. Run monad daemon stop, then try again." : `${error}.`;

/** What to type on the machine that is to be the relay. */
function command({ address, name }: RelayStanding): string {
  const { port } = relayPlace(address) as RelayPlace;
  return `monad relay --allow ${name}${port === RELAY_PORT ? "" : ` --port ${port}`}`;
}

export async function exposeRelay(
  { control, terminal, yes, address }: { control: PairingControl; terminal: Terminal; yes: boolean; address: string },
): Promise<number> {
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  if (now.ways.relay?.address !== address) {
    say(`This has monadd call the relay at ${address} and wait there for the phones that you paired. They reach this computer through it from anywhere, without Tailscale, if the app on them is one that knows relays. It opens no port here.`);
    say(
      "Whoever runs that relay, and whoever listens on the way to it, can see that this computer and a phone talk, when, how much, and the network addresses of both. Never what: the relay cannot read, change or answer anything, and only phones that you paired get in.",
    );
    say("If you lose a phone, monad device revoke on each computer shuts it out. To take it out of Tailscale does not close this way to it. To stop the relay does, for every phone that comes only through it.");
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
  const named = await control.setRelay(address);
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
  say(standing(relay));
  say(
    relay.state === "nobody_paired"
      ? "Next: monad device pair. No phone pairs through a relay, so for that monad device expose --home or monad device expose has to be on."
      : "monad device list says how it stands. A paired phone hears of it the next time that it reaches this computer. An app that knows no relays yet leaves it out.",
  );
  say("monad device unexpose --relay switches it off.");
  return 0;
}

export async function unexposeRelay({ control, terminal }: { control: PairingControl; terminal: Terminal }): Promise<number> {
  const ended = await control.setRelay(null);
  if (!ended.ok) {
    terminal.write(`${whyNot(ended)}\n`);
    return 1;
  }
  terminal.write("monadd calls no relay any more, and what came through one was cut. A relay that you run goes on until you stop it.\n");
  terminal.write(noWayLeft());
  return 0;
}
