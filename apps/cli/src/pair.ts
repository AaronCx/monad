import { type OpenPairingResponse, type PairingStatus, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import type { PairingControl, Refusal } from "./app-control.ts";
import { encodeQr } from "./qr.ts";
import { drawQr, fittingQuietZone, NARROW_QUIET_ZONE, qrWidth } from "./qr-terminal.ts";
import { displayText, localTime, nameKey } from "./render.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device pair` (decision record 0014): opens a pairing on the local monadd, shows the code and the
 * link, waits for a phone, and asks the person to type the six digits that phone shows. It never shows those
 * itself: someone who took the code first has keys of their own and so other digits, and the person, who
 * sees the digits on their own phone, is the lock. Once they fitted it shows four others, which the person types on
 * the phone: whoever changed the link on its way has a computer that shows none. Ctrl-C at any point cancels the pairing.
 */

export interface PairDeps {
  control: PairingControl;
  terminal: Terminal;
  /** How often the pairing's state is read. */
  pollMs?: number;
  now?: () => number;
}

export const PAIRED = 0;
export const PAIR_FAILED = 1;
export const PAIR_CANCELLED = 130;

const POLL_MS = 1_000;

/** Resolves true when `signal` aborted before `ms` passed. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A request that got no answer from monadd, as one that it refused. Of Bun's text only what happened, not its advice. */
function notReached(error: unknown): Refusal {
  const [what = ""] = (error instanceof Error ? error.message : String(error)).split(". ");
  return { ok: false, status: 0, code: "not_reached", error: what.replace(/\.$/, "") };
}

function clock(iso: string): string {
  return new Date(iso).toTimeString().slice(0, 5);
}

function quoted(name: string): string {
  return `"${displayText(name)}"`;
}

/**
 * What to do on a phone that asked for a pairing which is over. The two do not hear of each other's end, so nobody
 * knows here what the phone shows by now.
 */
const PHONE_NOTE = "Digits that the phone may still show no longer count, and it can read a new code right away.";

/** What is said of a pairing that ended without a device, and behind it what to do on the phone, if one had asked. */
function withPhoneNote(text: string, status: PairingStatus | undefined): string {
  return status?.phone && status.state !== "paired" ? `${text} ${PHONE_NOTE}` : text;
}

/** Why a pairing ended, in words, with what to do next. */
export function endedText(status: PairingStatus): string {
  return withPhoneNote(whyEnded(status), status);
}

function whyEnded(status: PairingStatus): string {
  switch (status.state) {
    case "expired":
      return "The code ran out: a pairing lasts five minutes. Run monad device pair for a new one.";
    case "failed":
      return `The pairing failed: ${status.reason ?? "monadd gave no reason"}. Run monad device pair for a new code.`;
    case "cancelled":
      return `The pairing was cancelled (${status.reason ?? "on this computer"}).`;
    default:
      return `The pairing is ${status.state}.`;
  }
}

/** monadd runs on after an update, until somebody stops it. */
const OLD_MONADD = "The running monadd cannot pair phones: it is older than this monad. Run monad daemon stop, then try again.";

/** What a refused POST /v1/app/pairing means for the person at the computer. With a relay a phone that is paired can well reach it. */
export function openRefusalText(refusal: Refusal, hasRelay: boolean): string {
  switch (refusal.code) {
    case "no_address":
      return [
        `${hasRelay ? "No phone pairs through a relay. To pair one, open" : "No phone can reach this computer yet. Open"} one of these ways, then run monad device pair again:`,
        "  monad device expose --home   for a phone in the same network as this computer, such as your Wi-Fi at home. It needs no account.",
        "  monad device expose          for a phone anywhere. It needs Tailscale, here and on the phone.",
      ].join("\n");
    case "home_unavailable":
      return `monadd did not open a pairing: ${refusal.error}. When that is put right, run monad device pair again. Or run monad device expose, which goes over Tailscale.`;
    case "app_port_unavailable":
      return `monadd cannot open its door for phones: ${refusal.error}.`;
    case "not_found":
      return OLD_MONADD;
    default:
      return `monadd did not open a pairing: ${refusal.error}.`;
  }
}

/** What a person has to know: how the code or the link gets on the phone, and of home addresses in the code which phone finds this computer with them and which app reads them. */
function aboutCode(home: ProofPairingLink["home"], toCopy: string | undefined, leftOut: string[] = []): string[] {
  if (home === undefined) {
    return ["Scan the code with the monad app, or copy the link into it. The phone then shows six digits."];
  }
  const hosts = home.hosts.join(" or ");
  const noRoom =
    leftOut.length === 0
      ? []
      : [
          `This computer has more addresses than the code has room for. Not in it: ${leftOut.join(", ")}. If the phone's network is one of these, end what made the others, such as Docker or a VPN, and run monad device pair again.`,
        ];
  return toCopy === undefined
    ? [
        "Scan the code with the camera in the monad app. The phone then shows six digits.",
        `The phone has to be in the same network as this computer, which is at ${hosts} there. If it finds nothing, see whether this computer's firewall lets monadd take connections.`,
        ...noRoom,
        "This code needs a monad app that can pair without Tailscale. An older one says that it is not a code of monad: update the app, or run monad device expose to pair over Tailscale.",
      ]
    : [
        "Scan the code with the monad app, or copy the link into it. The phone then shows six digits.",
        `With the code the phone also finds this computer in the network at home, at ${hosts}. For that it needs a monad app that can pair without Tailscale. An older one says that it is not a code of monad: copy the link into it instead.`,
        ...noRoom,
      ];
}

export async function pairDevice(deps: PairDeps): Promise<number> {
  const { control, terminal } = deps;
  const pollMs = deps.pollMs ?? POLL_MS;
  const now = deps.now ?? Date.now;
  const stop = new AbortController();
  const stopListening = terminal.onInterrupt(() => stop.abort());
  let statusOpen = false;
  const say = (text: string): void => {
    terminal.write(`${statusOpen ? "\n" : ""}${text}\n`);
    statusOpen = false;
  };
  /** One line rewritten in place on a terminal: the minutes left. */
  const status = (text: string): void => {
    if (terminal.interactive) {
      terminal.write(`\r\x1b[2K${text}`);
      statusOpen = true;
    } else {
      terminal.write(`${text}\n`);
    }
  };

  let opened: OpenPairingResponse | undefined;
  let phoneAsked = false;
  /**
   * Whether a refused read is the last one. One that monadd did not answer says nothing about the pairing, which lives on
   * meanwhile, and the phone can finish it.
   */
  const isOver = (refusal: Refusal, { expiresAt }: OpenPairingResponse): boolean =>
    refusal.code === "unknown_pairing" || now() >= Date.parse(expiresAt);
  /** What is said after the last one. Once a phone asked, its device can exist by now. */
  const gone = (refusal: Refusal): number => {
    const what =
      refusal.code === "unknown_pairing"
        ? "The pairing is gone from monadd: it was restarted, or another monad device pair replaced it."
        : `monadd stopped answering about the pairing: ${refusal.error}. The pairing's five minutes are over now.`;
    say(
      phoneAsked
        ? `${what} Look at monad device list first, because the phone may be paired already. If it is not there, digits that it may still show no longer count, and it can read a new code right away.`
        : what,
    );
    return PAIR_FAILED;
  };
  const cancel = async (): Promise<number> => {
    if (opened) {
      const answer = await control.cancel(opened.id).catch(notReached);
      if (!answer.ok && answer.code === "unknown_pairing") {
        gone(answer);
        return PAIR_CANCELLED;
      }
      say(
        answer.ok && answer.status.state === "cancelled"
          ? withPhoneNote("Cancelled: the code no longer works.", answer.status)
          : answer.ok
            ? endedText(answer.status)
            : answer.code === "not_reached"
              ? `Stopped. monadd did not say whether it cancelled the pairing: ${answer.error}. If not, it ends by itself at ${clock(opened.expiresAt)}, and monad device list shows whether the phone was paired before that.`
              : `Stopped. monadd did not cancel the pairing: ${answer.error}.`,
      );
    }
    return PAIR_CANCELLED;
  };
  /** The six fitted, and the answer with the four never came. No other has them, so nobody can finish this pairing. */
  const withoutTheFour = async (): Promise<number> => {
    say(
      "The digits fitted, but monadd's answer with the four digits for the phone was lost, and it gives them only once. Run monad device pair for a new code.",
    );
    await cancel();
    return PAIR_FAILED;
  };

  /** Reads the pairing until `done` holds for it, or until nothing more will be heard of it. Undefined after Ctrl-C. */
  const watch = async (
    pairing: OpenPairingResponse,
    done: (status: PairingStatus) => boolean,
    tick?: (status: PairingStatus) => void,
  ): Promise<PairingStatus | Refusal | undefined> => {
    let toldOfSilence = false;
    for (;;) {
      const answer = await control.pairing(pairing.id).catch(notReached);
      if (answer.ok) {
        tick?.(answer.status);
        if (done(answer.status)) {
          return answer.status;
        }
      } else if (isOver(answer, pairing)) {
        return answer;
      } else if (!toldOfSilence && !stop.signal.aborted) {
        toldOfSilence = true;
        say(
          `monadd does not answer about the pairing: ${answer.error}. The pairing may go on all the same, so this asks again until ${clock(pairing.expiresAt)}. Ctrl-C cancels it.`,
        );
      }
      if (await sleep(pollMs, stop.signal)) {
        return undefined;
      }
    }
  };

  try {
    // ---------------------------------------------------------------- open
    let answer = await control.openPairing();
    if (!answer.ok && answer.code === "pairing_open" && answer.pairing) {
      const other = answer.pairing;
      say(
        `Another pairing is open until ${clock(other.expiresAt)}${other.phone ? `, and the phone ${quoted(other.phone.name)} has asked for it` : ""}.`,
      );
      const reply = await terminal.ask("Cancel it and start a new one? [y/N] ", stop.signal);
      if (!isYes(reply)) {
        say("Left it open.");
        return reply === undefined ? PAIR_CANCELLED : PAIR_FAILED;
      }
      const cancelled = await control.cancel(other.id);
      if (!cancelled.ok && cancelled.code !== "unknown_pairing") {
        say(`monadd did not cancel it: ${cancelled.error}.`);
        return PAIR_FAILED;
      }
      answer = await control.openPairing();
    }
    if (!answer.ok) {
      const now = await control.ways();
      say(openRefusalText(answer, now.ok && now.ways.relay !== undefined));
      return PAIR_FAILED;
    }
    opened = answer.pairing;
    const link = parseProofPairingLink(opened.link);
    if (link === undefined) {
      // One from before the proof has this route too, but its link is one that every phone refuses.
      await control.cancel(opened.id).catch(notReached);
      say(OLD_MONADD);
      return PAIR_FAILED;
    }

    // ---------------------------------------------------------------- the code and the link
    // No phone takes a pasted link with home addresses in it, so that one is never shown as text.
    const toCopy = link.home ? opened.pasteLink : opened.link;
    const code = encodeQr(opened.link);
    const quietZone = fittingQuietZone(code, terminal.columns());
    if (quietZone === undefined) {
      const narrow = `This window is too narrow for the code (it needs ${qrWidth(code, NARROW_QUIET_ZONE)} columns)`;
      if (toCopy === undefined) {
        await control.cancel(opened.id).catch(notReached);
        say(`${narrow}. Make it wider, then run monad device pair again.`);
        return PAIR_FAILED;
      }
      say(`${narrow}; paste the link below into the monad app instead.`);
    } else {
      terminal.write(`${drawQr(code, quietZone).join("\n")}\n`);
    }
    say(toCopy === undefined ? "" : `\n${toCopy}\n`);
    const told = aboutCode(quietZone === undefined ? undefined : link.home, toCopy, opened.leftOut);
    say(told.join("\n"));
    const [columns, rows] = [terminal.columns() ?? 80, terminal.rows()];
    if (quietZone !== undefined && rows !== undefined) {
      // A long line takes more rows than one.
      const rowsOf = (...lines: string[]) => lines.reduce((sum, { length }) => sum + Math.ceil(length / columns), 0);
      const hint = (needed: number) => `The code does not fit into this window: it needs ${needed} rows, and there are ${rows}. Make the window taller${toCopy === undefined ? "" : ", or copy the link"}.`;
      // The code, a blank line on both sides of the link or one without it, and the line that counts the minutes.
      const needed = drawQr(code, quietZone).length + (toCopy === undefined ? 2 : 3) + rowsOf(...(toCopy === undefined ? [] : [toCopy]), ...told);
      if (rows < needed) {
        say(hint(needed + rowsOf(hint(needed)))); // The hint stands there too when the window has grown.
      }
    }

    // ---------------------------------------------------------------- wait for a phone
    let shownMinutes = -1;
    const asked = await watch(
      opened,
      (s) => s.state !== "open",
      (s) => {
        const minutes = Math.max(0, Math.ceil((Date.parse(s.expiresAt) - now()) / 60_000));
        if (s.state === "open" && minutes !== shownMinutes) {
          shownMinutes = minutes;
          status(`Waiting for the phone: ${minutes} minute${minutes === 1 ? "" : "s"} left. Ctrl-C cancels.`);
        }
      },
    );
    if (asked === undefined) {
      return await cancel();
    }
    if ("ok" in asked) {
      return gone(asked);
    }
    if (asked.state !== "requested" || !asked.phone) {
      say(endedText(asked));
      return PAIR_FAILED;
    }

    phoneAsked = true;

    // ---------------------------------------------------------------- the digits
    const kind = asked.phone.keyKind === "secure-enclave" ? "its key is in the Secure Enclave" : "its key is in software";
    say(`A phone asked to pair: ${quoted(asked.phone.name)} (${kind}).`);
    say("If that is not your phone, press Ctrl-C: someone else used the code first, and your phone says so.");
    let left = asked.digitsLeft;
    for (;;) {
      // While the person types, the pairing can run out or be cancelled elsewhere: then the question ends too.
      const ended = new AbortController();
      const watching = new AbortController();
      let ending: PairingStatus | Refusal | undefined;
      const watcher = (async () => {
        const signal = AbortSignal.any([stop.signal, watching.signal]);
        while (!(await sleep(pollMs, signal))) {
          const current = await control.pairing(opened.id).catch(notReached);
          if (current.ok ? current.status.state !== "requested" : isOver(current, opened)) {
            ending = current.ok ? current.status : current;
            ended.abort();
            return;
          }
        }
      })();
      const typed = await terminal.ask(
        "Type the six digits your phone shows: ",
        AbortSignal.any([stop.signal, ended.signal]),
      );
      watching.abort();
      await watcher;
      if (typed === undefined) {
        if (ending && "ok" in ending) {
          return gone(ending);
        }
        if (ending?.state === "confirmed") {
          return await withoutTheFour();
        }
        if (ending) {
          say(endedText(ending));
          return PAIR_FAILED;
        }
        return await cancel();
      }
      const digits = typed.replace(/[\s-]/g, "");
      if (!/^\d{6}$/.test(digits)) {
        say("That is not six digits. Type the six digits your phone shows, or press Ctrl-C to cancel.");
        continue;
      }
      let confirmed = await control.confirm(opened.id, digits).catch(notReached);
      if (!confirmed.ok && confirmed.code !== "unknown_pairing" && !confirmed.pairing) {
        // They may have come all the same, and sent again they could cost another try: the pairing says what they did.
        const since = await watch(opened, () => true);
        if (since === undefined) {
          return await cancel();
        }
        if ("ok" in since) {
          return gone(since);
        }
        if (since.state === "requested" && since.digitsLeft === left) {
          say(`monadd did not take the digits: ${confirmed.error}. Type them again.`);
          continue;
        }
        confirmed = { ...confirmed, code: since.digitsLeft < left ? "wrong_digits" : confirmed.code, pairing: since };
      }
      if (confirmed.ok) {
        // ---------------------------------------------------------------- the four digits, and the phone finishes
        say(`Confirmed. Now type these four digits on ${quoted(asked.phone.name)}:\n\n    ${confirmed.done}\n`);
        say("Then approve there with your fingerprint or your face. If the phone does not take them, Ctrl-C ends the pairing.");
        break;
      }
      if (!confirmed.pairing) {
        return gone(confirmed);
      }
      if (confirmed.code === "phone_not_ready") {
        // monadd cannot check digits yet, so none of the three tries is gone.
        say("The phone is not ready yet. Open monad on it.");
        continue;
      }
      left = confirmed.pairing.digitsLeft;
      if (confirmed.code === "wrong_digits" && left > 0) {
        say(`Those are not the digits your phone shows. ${left} ${left === 1 ? "try" : "tries"} left.`);
        continue;
      }
      if (confirmed.code === "wrong_digits") {
        say(withPhoneNote("The digits were wrong three times: this code is used up. Run monad device pair for a new one.", confirmed.pairing));
        // From a changed link both sides make other digits, so the right ones do not fit either.
        say("If you typed what the phone showed, the link was changed on its way there. Scan the next code from this screen.");
      } else if (confirmed.pairing.state === "confirmed") {
        return await withoutTheFour();
      } else {
        say(endedText(confirmed.pairing));
      }
      return PAIR_FAILED;
    }

    const collected = await watch(opened, (s) => s.state !== "confirmed");
    if (collected === undefined) {
      return await cancel();
    }
    if ("ok" in collected) {
      return gone(collected);
    }
    if (collected.state !== "paired") {
      say(
        collected.state === "expired"
          ? withPhoneNote("The phone did not finish before the code ran out. Run monad device pair for a new one.", collected)
          : endedText(collected),
      );
      return PAIR_FAILED;
    }
    say(
      `Paired: ${quoted(asked.phone.name)} can reach this computer now. monad device list shows it, and monad device revoke ${collected.deviceId ?? "<id>"} removes it.`,
    );
    // Whether it is the same phone, monadd cannot know. Paired anew it has new keys, and the old entry keeps working.
    const named = nameKey(asked.phone.name);
    const devices = await control.devices().catch(() => []);
    for (const older of devices.filter((d) => d.id !== collected.deviceId && nameKey(d.name) === named)) {
      say(
        `Another phone called ${quoted(older.name)} is on the list, paired ${localTime(older.pairedAt)}. If it is this one from before, take it off: monad device revoke ${older.id}`,
      );
    }
    return PAIRED;
  } finally {
    stopListening();
  }
}
