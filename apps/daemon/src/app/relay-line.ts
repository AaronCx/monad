import type { KeyObject } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect, isIP, type Socket } from "node:net";
import { joinSockets } from "@aaroncx/engine";
import {
  publicKeyOf,
  RELAY_GONE_MS,
  RELAY_JOINED_MOST,
  RELAY_NUMBER,
  RELAY_QUIET_MS,
  RELAY_SAY_MS,
  RELAY_SIGN_MS,
  type RelayPlace,
  type RelayStanding,
  relayProofText,
  signProof,
} from "@aaroncx/protocol";
import { LAST_READ_MS } from "./http.ts";

/**
 * The computer's side of a relay (decision record 0023, "The relay"): one line to it, which monadd opens and keeps, and for
 * each phone that asks there one more connection, joined to a door of monadd's own on 127.0.0.1. Nothing here decides who gets
 * in: what comes through is a stranger's until that door knows better. The limits are for the line itself, which is plain: anybody on
 * the way to the relay can speak on it.
 */

/** A relay may be on this computer, where its outer address often leads nowhere: many routers do not take a connection back in that came from inside. */
const HERE = "127.0.0.1";
/** Between two tries, from the first on. Each time twice as long, up to the last. */
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
/** So much without a line's end is none of a relay's. */
const LINE_MAX = 256;
/**
 * And so much between two signs of life: a relay has a few bytes to say for each phone. Without an end to it nobody else would get
 * a word in at monadd, because Bun 1.3.14 goes on reading one connection for as long as it finds all that it can take at once there.
 */
const SAID_MOST = 1024 * 1024;
/**
 * Connections of phones at a time. The relay keeps to RELAY_JOINED_MOST and knows best which one goes; that it ended one can be
 * heard here after the number of the next. So this is for a relay that keeps to nothing, and for whoever speaks in its place on the way.
 */
const JOINED_MOST = 2 * RELAY_JOINED_MOST;
/** So long the place of one that ended stays taken. The system keeps something of each for a while, and has only so many ports. */
const PLACE_MS = 1_000;

export interface RelayLineOptions {
  place: RelayPlace;
  /** The computer's sign key. */
  signPrivateKey: KeyObject;
  /** The port on 127.0.0.1 of the door that the phones' connections lead to. */
  doorPort: number;
  /** Hears each time that it stands otherwise. */
  onChange?: (now: LineState) => void;
  /**
   * Where this computer's line to its other relay stands, while it has two. A relay keeps one line for a computer, the last that came, so
   * two addresses of one and the same relay would have the two lines push each other out for ever.
   */
  other?: () => Stand | undefined;
  /** A relay on this computer that the other line has found is that one's, and not this one's too. */
  yieldsHere?: () => boolean;
  /** For tests: the times. */
  firstWaitMs?: number;
  longestWaitMs?: number;
  sayMs?: number;
  signMs?: number;
  goneMs?: number;
}

export interface LineState {
  state: Exclude<RelayStanding["state"], "nobody_paired">;
  /** Why it is `unreachable`. */
  error?: string;
}

/** Where a line stands: the address that it leads to and the port, and when that is over. */
export interface Stand {
  address: string;
  port: number;
  over: Promise<void>;
}

export interface RelayLine {
  /** How it stands: of a try that failed until the next one stands. */
  readonly state: LineState;
  /** While a line of its own stands. Without one it can be `connected` all the same, where the other line leads to the same relay. */
  readonly stand: Stand | undefined;
  /** Tries at once where it waits for the next time. Resolves when the line stands, or when that failed. */
  tryNow(): Promise<void>;
  /** No line any more, and no new connection. Those that are joined end with the door that they lead to, or shortly after it. */
  close(): void;
}

export function openRelayLine(options: RelayLineOptions): RelayLine {
  const { place, signPrivateKey, doorPort, onChange = () => {}, other = () => undefined, yieldsHere = () => false } = options;
  const { firstWaitMs = FIRST_WAIT_MS, longestWaitMs = LONGEST_WAIT_MS, sayMs = RELAY_SAY_MS, signMs = RELAY_SIGN_MS, goneMs = RELAY_GONE_MS } = options;
  const signKey = publicKeyOf(signPrivateKey);
  /** The connections of phones, and those that ended a moment ago. */
  const joined = new Set<Socket>();
  let state: LineState = { state: "trying" };
  let line: Socket | undefined;
  let stand: Stand | undefined;
  let closed = false;
  /** Ends the wait for the next try, while there is one. */
  let wake: (() => void) | undefined;
  /** Of the try that runs, or of the last one. */
  let outcome = Promise.withResolvers<void>();

  function stands(now: LineState): void {
    state = now;
    outcome.resolve();
    onChange(now);
  }

  /** A phone asked for this computer: one more connection to the same relay, joined to the door. */
  function bring(number: string, relay: string): void {
    if (joined.size >= JOINED_MOST) {
      // None goes for it: an end takes its time, and numbers can come faster than that.
      return;
    }
    const [out, door] = [connect(place.port, relay), connect(doorPort, HERE)];
    out.write(`DIAL ${number}\n`);
    joined.add(out);
    out.on("close", () => setTimeout(() => joined.delete(out), PLACE_MS).unref());
    joinSockets(out, door, RELAY_QUIET_MS, () => {});
  }

  /** One line to `host`, for as long as it lasts. Resolves with why it ended, and for how long it stood if it did. */
  function hold(host: string): Promise<{ end: LineState; stoodMs?: number }> {
    return new Promise((resolve) => {
      const socket = connect(place.port, host);
      line = socket;
      let end = unreachable("the connection ended");
      const cut = (why: LineState): void => {
        end = why;
        socket.destroy();
      };
      let since: number | undefined;
      const over = Promise.withResolvers<void>();
      let [rest, heard] = ["", 0];
      let timer = setTimeout(() => cut(unreachable("it does not answer")), sayMs);
      let signs: ReturnType<typeof setInterval> | undefined;
      /** What the next thing that it says has to be. */
      let take = (number: string): void => {
        if (!RELAY_NUMBER.test(number)) {
          cut(NO_RELAY);
          return;
        }
        take = begin;
        socket.write(`${signKey} ${signProof(signPrivateKey, relayProofText(number))}\n`);
      };
      const begin = (answer: string): void => {
        if (answer !== "ok") {
          cut(answer === "no" ? { state: "refused" } : NO_RELAY);
          return;
        }
        since = performance.now();
        // Not the socket's own time limit: that begins anew with each thing said from here too.
        clearTimeout(timer);
        timer = setTimeout(() => cut(unreachable("nothing came from it any more")), goneMs);
        signs = setInterval(() => {
          heard = 0;
          socket.write("\n");
        }, signMs);
        take = (text) => {
          timer.refresh();
          if (RELAY_NUMBER.test(text)) {
            // To where this line leads: a name can have more than one address.
            bring(text, socket.remoteAddress ?? host);
          }
        };
        stand = { address: socket.remoteAddress ?? host, port: place.port, over: over.promise };
        stands({ state: host === place.host ? "connected" : "here" });
      };
      socket.on("error", (error: NodeJS.ErrnoException) => {
        end = unreachable(error.syscall === "getaddrinfo" ? "its name cannot be looked up" : `it takes no connection (${error.code ?? "unknown error"})`);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        clearInterval(signs);
        stand = undefined;
        over.resolve();
        resolve({ end, ...(since === undefined ? {} : { stoodMs: performance.now() - since }) });
      });
      socket.on("data", (bytes: Buffer) => {
        heard += bytes.length;
        if (heard > SAID_MOST) {
          cut(NO_RELAY);
          return;
        }
        const said = (rest + bytes.toString("latin1")).split("\n");
        rest = said.pop() ?? "";
        for (const text of said) {
          if (!socket.destroyed) {
            take(text);
          }
        }
        if (rest.length > LINE_MAX) {
          cut(NO_RELAY);
        }
      });
      socket.write("LINE\n");
    });
  }

  /** The other line, when it stands at the relay to which this one's address leads. */
  async function shared(): Promise<Stand | undefined> {
    const there = other();
    if (there?.port !== place.port) {
      return undefined;
    }
    const addresses = isIP(place.host) ? [place.host] : await lookup(place.host, { all: true }).then((all) => all.map(({ address }) => address), () => []);
    return addresses.includes(there.address) ? there : undefined;
  }

  /** Waits for what `until` brings about, or for somebody who asks for the next try at once. */
  async function pause(until: (next: () => void) => void): Promise<void> {
    await new Promise<void>((resolve) => {
      wake = resolve;
      until(resolve);
    });
    begins();
  }

  async function keep(): Promise<void> {
    let wait = firstWaitMs;
    while (!closed) {
      const there = await shared();
      if (there && !closed) {
        // Who asks for this computer at the one address asks the same relay as at the other.
        stands({ state: "connected" });
        await pause((next) => void there.over.then(next));
        continue;
      }
      if (closed) {
        return;
      }
      let last = await hold(place.host);
      const mayBeHere = place.host !== HERE && !(yieldsHere() && other()?.address === HERE && other()?.port === place.port);
      if (last.stoodMs === undefined && !closed && mayBeHere) {
        const here = await hold(HERE);
        // What a relay here says counts for more than that nobody was at the address. That nobody is here either is no news.
        last = here.stoodMs !== undefined || here.end.state === "refused" ? here : last;
      }
      if (closed) {
        return;
      }
      stands(last.end);
      if (last.stoodMs !== undefined && last.stoodMs >= longestWaitMs) {
        wait = firstWaitMs;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await pause((next) => {
        timer = setTimeout(next, wait);
      });
      clearTimeout(timer);
      wait = Math.min(wait * 2, longestWaitMs);
    }
  }

  /** From here on `outcome` is that of the next try. */
  function begins(): void {
    if (wake) {
      wake = undefined;
      outcome = Promise.withResolvers<void>();
    }
  }

  void keep();

  return {
    get state() {
      return state;
    },
    get stand() {
      return stand;
    },
    tryNow() {
      wake?.();
      begins();
      return outcome.promise;
    },
    close() {
      closed = true;
      wake?.();
      line?.destroy();
      outcome.resolve();
      setTimeout(() => {
        for (const phone of joined) {
          phone.destroy();
        }
      }, LAST_READ_MS).unref();
    },
  };
}

const unreachable = (error: string): LineState => ({ state: "unreachable", error });
const NO_RELAY = unreachable("what answers there is no relay of monad's");
