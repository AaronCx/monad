import type { OpenPairingResponse, PairingStatus } from "@aaroncx/protocol";
import type { PairingControl, Refusal } from "./app-control.ts";
import { encodeQr } from "./qr.ts";
import { drawQr, fittingQuietZone, NARROW_QUIET_ZONE, qrWidth } from "./qr-terminal.ts";
import { displayText } from "./render.ts";
import { isYes, type Terminal } from "./terminal.ts";

/**
 * `monad device pair` (decision record 0014): opens a pairing on the local monadd, shows the code and the
 * link, waits for a phone, and asks the person to type the six digits that phone shows. It never shows digits
 * itself: someone who took the code first has a key of their own and so other digits, and the person, who
 * sees the digits on their own phone, is the lock. Ctrl-C at any point cancels the pairing.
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

function clock(iso: string): string {
  return new Date(iso).toTimeString().slice(0, 5);
}

function quoted(name: string): string {
  return `"${displayText(name)}"`;
}

/** Why a pairing ended, in words, with what to do next. */
export function endedText(status: PairingStatus): string {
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

/** What a refused POST /v1/app/pairing means for the person at the computer. */
export function openRefusalText(refusal: Refusal): string {
  switch (refusal.code) {
    case "no_address":
      return "This computer has no address for phones yet. Run monad device expose first: it publishes monad's door for phones in your Tailscale network.";
    case "app_port_unavailable":
      return `monadd cannot open its door for phones: ${refusal.error}.`;
    case "not_found":
      return "The running monadd cannot pair phones: it is older than this monad. Run monad daemon stop, then try again.";
    default:
      return `monadd did not open a pairing: ${refusal.error}.`;
  }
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
  const cancel = async (): Promise<number> => {
    if (opened) {
      const answer = await control.cancel(opened.id);
      say(
        answer.ok && answer.status.state === "cancelled"
          ? "Cancelled: the code no longer works."
          : answer.ok
            ? endedText(answer.status)
            : `Stopped. monadd did not cancel the pairing: ${answer.error}.`,
      );
    }
    return PAIR_CANCELLED;
  };

  /** Reads the pairing until `done` holds for it. Undefined after Ctrl-C. */
  const watch = async (
    id: string,
    done: (status: PairingStatus) => boolean,
    tick?: (status: PairingStatus) => void,
  ): Promise<PairingStatus | Refusal | undefined> => {
    for (;;) {
      const answer = await control.pairing(id);
      if (!answer.ok) {
        return answer;
      }
      tick?.(answer.status);
      if (done(answer.status)) {
        return answer.status;
      }
      if (await sleep(pollMs, stop.signal)) {
        return undefined;
      }
    }
  };
  const gone = (refusal: Refusal): number => {
    say(
      refusal.code === "unknown_pairing"
        ? "The pairing is gone from monadd: it was restarted, or another monad device pair replaced it."
        : `monadd stopped answering about the pairing: ${refusal.error}.`,
    );
    return PAIR_FAILED;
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
      say(openRefusalText(answer));
      return PAIR_FAILED;
    }
    opened = answer.pairing;

    // ---------------------------------------------------------------- the code and the link
    const code = encodeQr(opened.link);
    const quietZone = fittingQuietZone(code, terminal.columns());
    if (quietZone === undefined) {
      say(
        `This window is too narrow for the code (it needs ${qrWidth(code, NARROW_QUIET_ZONE)} columns); paste the link below into the monad app instead.`,
      );
    } else {
      terminal.write(`${drawQr(code, quietZone).join("\n")}\n`);
    }
    say(`\n${opened.link}\n`);
    say("Scan the code with the monad app, or copy the link into it. The phone then shows six digits.");

    // ---------------------------------------------------------------- wait for a phone
    let shownMinutes = -1;
    const asked = await watch(
      opened.id,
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

    // ---------------------------------------------------------------- the digits
    const kind = asked.phone.keyKind === "secure-enclave" ? "its key is in the Secure Enclave" : "its key is in software";
    say(`A phone asked to pair: ${quoted(asked.phone.name)} (${kind}).`);
    say("If that is not your phone, press Ctrl-C: someone else used the code first, and your phone says so.");
    for (;;) {
      // While the person types, the pairing can run out or be cancelled elsewhere: then the question ends too.
      const ended = new AbortController();
      const watching = new AbortController();
      let endedStatus: PairingStatus | undefined;
      const watcher = (async () => {
        const signal = AbortSignal.any([stop.signal, watching.signal]);
        while (!(await sleep(pollMs, signal))) {
          const current = await control.pairing(opened.id).catch(() => undefined);
          if (current?.ok && current.status.state !== "requested") {
            endedStatus = current.status;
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
        if (endedStatus) {
          say(endedText(endedStatus));
          return PAIR_FAILED;
        }
        return await cancel();
      }
      const digits = typed.replace(/[\s-]/g, "");
      if (!/^\d{6}$/.test(digits)) {
        say("That is not six digits. Type the six digits your phone shows, or press Ctrl-C to cancel.");
        continue;
      }
      const confirmed = await control.confirm(opened.id, digits);
      if (confirmed.ok) {
        break;
      }
      if (confirmed.code === "phone_not_ready") {
        // monadd cannot check digits yet, so none of the three tries is gone.
        say("The phone is not ready yet. Open monad on it.");
        continue;
      }
      const left = confirmed.pairing?.digitsLeft ?? 0;
      if (confirmed.code === "wrong_digits" && left > 0) {
        say(`Those are not the digits your phone shows. ${left} ${left === 1 ? "try" : "tries"} left.`);
        continue;
      }
      if (confirmed.code === "wrong_digits") {
        say("The digits were wrong three times: this code is used up. Run monad device pair for a new one.");
      } else if (confirmed.pairing) {
        say(endedText(confirmed.pairing));
      } else {
        say(`monadd did not take the digits: ${confirmed.error}.`);
      }
      return PAIR_FAILED;
    }

    // ---------------------------------------------------------------- the phone finishes
    say(`Confirmed. Now finish on ${quoted(asked.phone.name)} with your fingerprint or your face.`);
    const collected = await watch(opened.id, (s) => s.state !== "confirmed");
    if (collected === undefined) {
      return await cancel();
    }
    if ("ok" in collected) {
      return gone(collected);
    }
    if (collected.state !== "paired") {
      say(
        collected.state === "expired"
          ? "The phone did not finish before the code ran out. Run monad device pair for a new one."
          : endedText(collected),
      );
      return PAIR_FAILED;
    }
    say(
      `Paired: ${quoted(asked.phone.name)} can reach this computer now. monad device list shows it, and monad device revoke ${collected.deviceId ?? "<id>"} removes it.`,
    );
    return PAIRED;
  } finally {
    stopListening();
  }
}
