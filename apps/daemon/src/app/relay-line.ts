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
  relayName,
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
   * This computer's line to its other relay, while it has two. A relay keeps one line for a computer, the last that came, so two addresses
   * of one and the same relay would have the two lines push each other out for ever.
   */
  other?: () => RelayLine | undefined;
  /** Whether a relay on this computer with the port of both is this one's, where neither line stands and so nobody can be asked. Of the two only one says yes. */
  ownsHere?: () => boolean;
  /** Whether the relay is known to run on this computer, because somebody installed it here as a job (relay-here.ts). Nobody has to guess then. */
  isHere?: () => boolean;
  /** Whether this address is known to be a server's, so that the job here with the same port is another one. */
  isServers?: () => boolean;
  /** The host by which phones know that job or are to know it, where it has the same port and is not the one of this line, as far as anybody knows. */
  jobAt?: () => string | undefined;
  /** For tests: the addresses that a name leads to, and the times. */
  addressesOf?: (host: string) => Promise<string[]>;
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

/** Where a line stands: the address that it leads to, and when that is over. */
export interface Stand {
  address: string;
  over: Promise<void>;
}

/** Why a line ended, and for how long it stood if it did. */
interface Ended {
  end: LineState;
  stoodMs?: number;
}

/** One connection that is to be a line. */
interface Held {
  /** Whether the relay let it in. */
  stood: Promise<boolean>;
  over: Promise<Ended>;
  cut(): void;
}

export interface RelayLine {
  readonly place: RelayPlace;
  /** How it stands: of a try that failed until the next one stands. */
  readonly state: LineState;
  /** While a line of its own stands. Without one it can be `connected` all the same, where the other line leads to the same relay. */
  readonly stand: Stand | undefined;
  /** Whether its relay is known to run on this computer. */
  isHere(): boolean;
  /** Whether its relay is known to be a server's. */
  isServers(): boolean;
  /**
   * Tries at once where it waits for the next time, and lets go of a relay that is another one than its own by now. Resolves when the line stands, or
   * when that failed.
   */
  tryNow(): Promise<void>;
  /** No line any more, and no new connection. Those that are joined end with the door that they lead to, or shortly after it. */
  close(): void;
}

/** None where the name cannot be looked up. */
async function lookedUp(host: string): Promise<string[]> {
  return isIP(host) ? [host] : await lookup(host, { all: true }).then((all) => all.map(({ address }) => address), () => []);
}

export function openRelayLine(options: RelayLineOptions): RelayLine {
  const { place, signPrivateKey, doorPort, onChange = () => {}, other = () => undefined, ownsHere = () => true, isHere = () => false, isServers = () => false, jobAt = () => undefined } = options;
  const { addressesOf = lookedUp, firstWaitMs = FIRST_WAIT_MS, longestWaitMs = LONGEST_WAIT_MS, sayMs = RELAY_SAY_MS, signMs = RELAY_SIGN_MS, goneMs = RELAY_GONE_MS } = options;
  const signKey = publicKeyOf(signPrivateKey);
  /** The connections of phones, and those that ended a moment ago. */
  const joined = new Set<Socket>();
  /** What is or was to be a line, or asked about one: more than one only while the relay's address is tried beside a line to this computer. */
  const talks = new Set<Socket>();
  let state: LineState = { state: "trying" };
  let stand: Stand | undefined;
  let closed = false;
  /**
   * What is known of the relay on this computer. A person can lead the name of his home to a server, or the other way round. Then phones find another
   * relay at the same address, and a line that stands at the one from before would keep them out for as long as that runs.
   */
  const whose = (): "mine" | "another's" | undefined => (isHere() ? "mine" : isServers() ? "another's" : undefined);
  /** The same when the try began that runs, and whether that is over or about another relay by now. */
  let held = whose();
  const isOff = (): boolean => closed || whose() !== held;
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

  /** A connection to this relay's port at `host`, which ends with everything else here. */
  function talkTo(host: string): Socket {
    const socket = connect(place.port, host);
    talks.add(socket);
    return socket.once("close", () => talks.delete(socket));
  }

  /** One line to `host`, for as long as it lasts. */
  function hold(host: string): Held {
    const socket = talkTo(host);
    const stood = Promise.withResolvers<boolean>();
    const over = new Promise<Ended>((resolve) => {
      let end = unreachable("the connection ended");
      const cut = (why: LineState): void => {
        end = why;
        socket.destroy();
      };
      let since: number | undefined;
      let mine: Stand | undefined;
      const ended = Promise.withResolvers<void>();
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
        mine = { address: socket.remoteAddress ?? host, over: ended.promise };
        stand = mine;
        stood.resolve(true);
        stands({ state: host === place.host ? "connected" : "here" });
      };
      socket.on("error", (error: NodeJS.ErrnoException) => {
        end = unreachable(error.syscall === "getaddrinfo" ? "its name cannot be looked up" : `it takes no connection (${error.code ?? "unknown error"})`);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        clearInterval(signs);
        // The next one can stand already, where the address answers behind a line to this computer.
        stand = stand === mine ? undefined : stand;
        ended.resolve();
        stood.resolve(false);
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
    return { stood: stood.promise, over, cut: () => socket.destroy() };
  }

  /** Whether the one of the two lines is known to be for the job here, and the other one for a server. */
  const areTwo = (there: RelayLine | undefined): boolean => (isHere() ? there?.isServers() === true : isServers() && there?.isHere() === true);

  /**
   * The other line, when it stands at the relay to which this one's address leads, and how this one stands by that. It is not `isSure` where nobody said
   * whether the two are one.
   */
  async function shared(): Promise<{ state: "connected" | "here"; over: Promise<void>; isSure: boolean } | undefined> {
    const there = other();
    const stand = there?.stand;
    if (!stand || there.place.port !== place.port) {
      return undefined;
    }
    const mine = await addressesOf(place.host);
    // One that was found on this computer stands at no address of its relay's. Two names of that one still lead to the same address.
    const theirs = stand.address === HERE ? await addressesOf(there.place.host) : [];
    const state = mine.includes(stand.address) ? "connected" : mine.some((address) => theirs.includes(address)) ? "here" : undefined;
    if (state === undefined || isHere() === there.isHere()) {
      return state && { state, over: stand.over, isSure: true };
    }
    // The name of the home can lead to a server while the relay that is installed here is told by it. Then there are two, and this one's says that
    // nobody has a line there. One that is away for a moment says nothing at all, which is no sign that the two are one.
    const isFound = await isFoundAt(isHere() ? HERE : place.host);
    return isFound === false || (isFound === undefined && areTwo(there)) ? undefined : { state, over: stand.over, isSure: isFound === true };
  }

  /**
   * Whether who asks for this computer at the relay there, as a phone does, finds it. Undefined where nobody answers, or not with one of the two: a relay
   * lets somebody go without a word too, as where this computer's line is dead and it does not know that yet. For a line that was closed nobody is asked.
   */
  function isFoundAt(host: string): Promise<boolean | undefined> {
    if (closed) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const socket = talkTo(host);
      const timer = setTimeout(() => socket.destroy(), sayMs);
      let said = "";
      socket.on("error", () => {});
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(said.startsWith(FOUND) ? true : said.startsWith(NOBODY) ? false : undefined);
      });
      socket.on("data", (bytes: Buffer) => {
        said += bytes.toString("latin1");
        if (said.length >= NOBODY.length) {
          socket.destroy();
        }
      });
      socket.write(`CONNECT ${relayName(signKey)}:1 HTTP/1.1\r\n\r\n`);
    });
  }

  /**
   * Whether this address leads to another place than the home whose Mac has the job with this port. Only numbers of IPv4 say so: of those a home has one,
   * and of IPv6 each computer in it has its own.
   */
  async function isElsewhere(): Promise<boolean> {
    const job = jobAt();
    if (job === undefined) {
      return false;
    }
    const numbersOf = async (host: string): Promise<string[]> => (await addressesOf(host)).filter((address) => isIP(address) === 4);
    const [mine, its] = [await numbersOf(place.host), await numbersOf(job)];
    return mine.length > 0 && its.length > 0 && !mine.some((address) => its.includes(address));
  }

  /**
   * Whether a relay on this computer can be the one that was named. Where the other line has the same port it can just as well be that one's, as while the
   * relay moves from here to a server. This line would push that one out then, and would pass for one to a server where nobody is.
   */
  async function mayBeHere(): Promise<boolean> {
    if (place.host === HERE || other()?.isHere() || isServers() || (await isElsewhere())) {
      return false;
    }
    if (other()?.place.port !== place.port) {
      return true;
    }
    if (isHere()) {
      // Where the other line leads to the relay here too, by another address, one of the two is enough. One that only guessed has to let go.
      const stand = other()?.stand;
      return stand === undefined || stand.address === HERE || areTwo(other()) || (await isFoundAt(HERE)) === false;
    }
    if (!other()?.stand) {
      if (!ownsHere()) {
        return false;
      }
      // Both begin at monadd's start, and the other one can find its relay in a moment.
      if (other()?.state.state === "trying") {
        await other()?.tryNow();
      }
    }
    const stand = other()?.stand;
    return stand === undefined || (stand.address !== HERE && (await isFoundAt(HERE)) === false);
  }

  /**
   * The line to a relay on this computer. That nobody was at the address can be the router's doing, and just as well a server's that was away for a moment.
   * So the address is tried all the while, and who answers there has the line.
   */
  async function holdHere(): Promise<Ended> {
    const here = hold(HERE);
    let isOver = false;
    void here.over.then(() => {
      isOver = true;
    });
    if (!(await here.stood)) {
      return await here.over;
    }
    while (!isOver) {
      await pause(longestWaitMs, here.over);
      if (isOver || isOff()) {
        break;
      }
      const there = hold(place.host);
      if (await there.stood) {
        here.cut();
        return await there.over;
      }
      // For whoever asked for this try: it stands as it did.
      outcome.resolve();
    }
    return await here.over;
  }

  /** A line to the address, or to this computer where nobody is at the address and the relay can be here. */
  async function holdAny(): Promise<Ended> {
    const there = await hold(place.host).over;
    if (there.stoodMs !== undefined || isOff() || !(await mayBeHere()) || isOff()) {
      return there;
    }
    const here = await holdHere();
    // What a relay here says counts for more than that nobody was at the address. That nobody is here either is no news.
    return says(here) ? here : there;
  }

  /**
   * A line to the relay that is known to run here. Its address is that of the home, which leads back in at few routers, and to somebody else once the
   * provider changed it. So it is called only where nobody is here, as when the relay has gone to another computer. And not where it leads to the server
   * of the other line, because there this one would take the place of that.
   */
  async function holdJob(): Promise<Ended> {
    const here = (await mayBeHere()) && !isOff() ? await hold(HERE).over : undefined;
    if (isOff() || (here !== undefined && says(here))) {
      return here ?? { end: state };
    }
    const server = other();
    if (here !== undefined && areTwo(server) && server?.place.port === place.port) {
      // A name server that says nothing would keep this line from the relay here, which can be back by now.
      const timer = Promise.withResolvers<undefined>();
      const ends = setTimeout(timer.resolve, sayMs);
      const found = await Promise.race([Promise.all([addressesOf(place.host), addressesOf(server.place.host)]), timer.promise]);
      clearTimeout(ends);
      if (isOff() || found === undefined || found[0].some((address) => found[1].includes(address))) {
        return here;
      }
    }
    const there = await hold(place.host).over;
    return here === undefined || says(there) ? there : here;
  }

  /** Waits for so long, or until something is over, or for somebody who asks for the next try at once. */
  async function pause(ms: number | undefined, until?: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      wake = resolve;
      timer = ms === undefined ? undefined : setTimeout(resolve, ms);
      void until?.then(() => resolve());
    });
    clearTimeout(timer);
    begins();
  }

  async function keep(): Promise<void> {
    let wait = firstWaitMs;
    while (!closed) {
      const there = await shared();
      if (there && !closed) {
        // Who asks for this computer at the one address asks the same relay as at the other.
        stands({ state: there.state });
        // Where that is not sure, the other relay can have been away for a moment only. So it is asked again.
        await pause(there.isSure ? undefined : wait, there.over);
        wait = there.isSure ? wait : Math.min(wait * 2, longestWaitMs);
        continue;
      }
      if (closed) {
        return;
      }
      held = whose();
      const last = held === "mine" ? await holdJob() : await holdAny();
      if (closed) {
        return;
      }
      if (isOff()) {
        // That says nothing of the relay that it is about now.
        wait = firstWaitMs;
        continue;
      }
      stands(last.end);
      if (last.stoodMs !== undefined && last.stoodMs >= longestWaitMs) {
        wait = firstWaitMs;
      }
      await pause(wait);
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
    place,
    get state() {
      return state;
    },
    get stand() {
      return stand;
    },
    isHere,
    isServers,
    tryNow() {
      if (isOff() && talks.size > 0) {
        outcome.resolve();
        outcome = Promise.withResolvers<void>();
        state = { state: "trying" };
        for (const talk of talks) {
          talk.destroy();
        }
      }
      wake?.();
      begins();
      return outcome.promise;
    },
    close() {
      closed = true;
      wake?.();
      for (const talk of talks) {
        talk.destroy();
      }
      outcome.resolve();
      setTimeout(() => {
        for (const phone of joined) {
          phone.destroy();
        }
      }, LAST_READ_MS).unref();
    },
  };
}

/** Whether a relay of monad's was there. */
const says = ({ stoodMs, end }: Ended): boolean => stoodMs !== undefined || end.state === "refused";
const unreachable = (error: string): LineState => ({ state: "unreachable", error });
const NO_RELAY = unreachable("what answers there is no relay of monad's");
/** What a relay answers to a phone whose computer came, and to one whose computer has no line there. */
const [FOUND, NOBODY] = ["HTTP/1.1 200 ", "HTTP/1.1 502 "] as const;
