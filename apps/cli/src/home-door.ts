import { readAppConfig } from "@aaroncx/engine";
import { HOME_DOOR_PORT, type Way, type WaysResponse } from "@aaroncx/protocol";
import type { PairingControl, Refusal } from "./app-control.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device expose --home` and `unexpose --home` (decision record 0023): monadd's own door for phones in the network of a
 * house, without Tailscale. monadd opens and closes it, because nobody else can tell whether its port is free.
 */

/** "192.168.50.20 and studio.local, port 7333". */
function places({ hosts, port }: Extract<Way, { kind: "home" }>): string {
  const last = hosts.at(-1) as string;
  return `${hosts.length > 1 ? `${hosts.slice(0, -1).join(", ")} and ${last}` : last}, port ${port}`;
}

/** How a door stands that the person switched on. */
function standing({ ways, closed }: WaysResponse): string {
  if (closed?.code === "nobody_paired") {
    return "The door for the home network opens as soon as a phone is paired.";
  }
  if (closed) {
    return `The door for the home network cannot open: ${closed.error}. monadd tries again every 30 seconds.`;
  }
  const open = ways.find((way) => way.kind === "home");
  return open
    ? `The door for the home network is open: ${places(open)}.`
    : "The door for the home network is open, but this computer is in no private network now.";
}

/** The line for `monad device list`. Undefined while nobody switched that door on, and from a monadd that has none. */
export async function homeLine(control: PairingControl): Promise<string | undefined> {
  const answer = await control.ways();
  return answer.ok && answer.ways.home ? standing(answer.ways) : undefined;
}

const whyNot = ({ code, error }: Refusal): string =>
  code === "not_found" ? "The running monadd has no door for the home network: it is older than this monad. Run monad daemon stop, then try again." : `${error}.`;

export async function exposeHome({ control, terminal, yes }: { control: PairingControl; terminal: Terminal; yes: boolean }): Promise<number> {
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  if (!now.ways.home) {
    say(`This opens monad's door on port ${HOME_DOOR_PORT} in every private network that this computer joins, also in a cafe.`);
    say(
      "Others there can see that something answers, and can know this computer again by it. They learn nothing of what you and monad say, and only phones that you paired get in.",
    );
    say("If you lose a phone, monad device revoke on each computer shuts it out. To take it out of Tailscale does not close this door to it.");
    if (!yes) {
      if (!terminal.interactive) {
        say("expose --home asks before it opens anything: run it in a terminal, or pass --yes.");
        return 1;
      }
      if (!isYes(await terminal.ask("Open it? [y/N] "))) {
        say("Nothing was opened.");
        return 1;
      }
    }
  }
  const opened = await control.setHome(true);
  if (!opened.ok) {
    say(whyNot(opened));
    return 1;
  }
  const { ways } = opened;
  say(standing(ways));
  if (ways.closed?.code === "cannot_open") {
    return 1;
  }
  if (ways.closed) {
    say("Next: monad device pair.");
  } else {
    say("A paired phone hears of it the next time that it reaches this computer. If it does not get through then, see whether this computer's firewall lets monadd take connections.");
  }
  say("monad device unexpose --home closes it.");
  return 0;
}

export async function unexposeHome({ control, terminal }: { control: PairingControl; terminal: Terminal }): Promise<number> {
  const closed = await control.setHome(false);
  if (!closed.ok) {
    terminal.write(`${whyNot(closed)}\n`);
    return 1;
  }
  terminal.write("The door for the home network is closed, and what came through it was cut.\n");
  if (readAppConfig()?.address === undefined) {
    terminal.write("Phones cannot reach monad here until monad device expose runs. They stay paired.\n");
  }
  return 0;
}
