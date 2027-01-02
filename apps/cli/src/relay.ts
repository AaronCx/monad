import { randomBytes } from "node:crypto";
import { type AddressInfo, createServer, isIPv6, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { firstOfMost, joinSockets } from "@aaroncx/engine/sockets";
import { isPublicKey, proofFits } from "@aaroncx/protocol/keys";
import {
  RELAY_GONE_MS,
  RELAY_JOINED_MOST,
  RELAY_NAME,
  RELAY_PORT,
  RELAY_QUIET_MS,
  RELAY_SAY_MS,
  RELAY_SIGN_MS,
  relayName,
  relayProofText,
} from "@aaroncx/protocol/relay";

/**
 * `monad relay` (decision record 0023, "The relay"): a pipe for bytes that anybody can run, on a small server or at home
 * behind one opened port of the router. The computers named with --allow keep a line to it, a phone asks for one of them, and
 * the relay joins the two connections. What passes is TLS between those two, which the relay cannot read. It dials nowhere, writes
 * nothing to a disk, says no address of anybody, and needs neither monadd nor a state directory nor a sign-in.
 *
 * It also goes to a server by itself (relay-alone.ts), so it imports nothing that has a package behind it.
 */

/** So many may be here that have not said yet what they are. */
export const RELAY_WAITING_MOST = 64;
/** What somebody says before he is joined is no longer than this. */
export const RELAY_SAID_MAX_BYTES = 16 * 1024;
/**
 * So many phones of one address may ask for a computer within RELAY_ASKED_MS. Of more it hears nothing: it is told of a new one before it
 * can know that another one ended, so one address alone could take all its places there, and have it open connections without end.
 */
export const RELAY_ASKED_MOST = 16;
const RELAY_ASKED_MS = 1_000;

const JOINED = "HTTP/1.1 200 OK\r\n\r\n";
/** For a name that is not allowed here and for a computer that is not here alike. */
const NOBODY = "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
const CONNECT = /^CONNECT (m-[0-9a-f]{32}):\d{1,5} HTTP\/1\.1$/;

export interface RelayOptions {
  /** The names of the computers that may have a line here. */
  allow: readonly string[];
  /** Hears when a computer comes and goes. */
  log?: (line: string) => void;
  /** For tests: the times, and what address a connection comes from. */
  sayMs?: number;
  signMs?: number;
  goneMs?: number;
  quietMs?: number;
  askedMs?: number;
  addressOf?: (socket: Socket) => string | undefined;
}

export interface Relay {
  /** Resolves with the port, the same on each of `hosts`. */
  listen(port: number, hosts: readonly string[]): Promise<number>;
  /** Lets nobody in any more, and cuts everybody. */
  close(): void;
}

/**
 * Every address of this machine. IPv6 has a listener of its own, and none where the machine has no such address. With MONAD_APP_TEST=1
 * it is reached from this machine only, as monadd's doors are then.
 */
export function relayHosts(interfaces = networkInterfaces(), test = process.env.MONAD_APP_TEST === "1"): string[] {
  const has6 = Object.values(interfaces).some((list) => list?.some(({ family }) => family === "IPv6"));
  return [test ? "127.0.0.1" : "0.0.0.0", ...(has6 ? [test ? "::1" : "::"] : [])];
}

/** Whom an address stands for: itself, or for one of IPv6 the network of it, because one house or phone has all addresses in that. */
function senderOf(address = ""): string {
  if (!isIPv6(address)) {
    return address;
  }
  const [front = [], back = []] = address.split("::").map((part) => part.split(":").filter(Boolean));
  return [...front, ...Array<string>(8 - front.length - back.length).fill("0"), ...back].slice(0, 4).join(":");
}

/** Somebody who connected, until he is a computer's line or one of two that are joined. */
interface Caller {
  socket: Socket;
  /** Where he comes from. */
  sender: string;
  /** What he said and nobody took yet. */
  said: Buffer;
  /** He is what he said now: his time does not run any more, and nobody listens to him here. Hands over the rest of what he said. */
  settle(): Buffer;
}

/** The next line, as soon as it is whole. */
function* nextLine(caller: Caller): Generator<undefined, string> {
  for (;;) {
    const at = caller.said.indexOf("\n");
    if (at !== -1) {
      const line = caller.said.toString("latin1", 0, at).replace(/\r$/, "");
      caller.said = caller.said.subarray(at + 1);
      return line;
    }
    yield;
  }
}

const newNumber = (): string => randomBytes(16).toString("base64url");

export function createRelay(options: RelayOptions): Relay {
  const { sayMs = RELAY_SAY_MS, signMs = RELAY_SIGN_MS, goneMs = RELAY_GONE_MS, quietMs = RELAY_QUIET_MS, askedMs = RELAY_ASKED_MS } = options;
  const log = options.log ?? (() => {});
  const addressOf = options.addressOf ?? (({ remoteAddress }) => remoteAddress);
  const allowed = new Set(options.allow);
  const servers: Server[] = [];
  const open = new Set<Socket>();
  /** Those that have not said yet what they are, the oldest first, and where each comes from. */
  const waiting = new Map<Socket, string>();
  /** The line of each computer that is here. */
  const lines = new Map<string, Socket>();
  /** The phones' connections to each computer, the one on which nothing moved for the longest time first, and where each comes from. */
  const phones = new Map([...allowed].map((name) => [name, new Map<Socket, string>()]));
  /** The phones that wait for their computer, by the number that it heard. */
  const asked = new Map<string, (computer: Caller) => void>();
  /** The numbers of the last `askedMs`, and for each the computer's name and where the phone comes from. */
  const lately = new Map<string, string>();

  /** For one that just came: above `most` one goes, of the address that has the most here. */
  function makeRoom(here: Map<Socket, string>, most: number): void {
    const goes = here.size > most ? firstOfMost(here) : undefined;
    if (goes) {
      here.delete(goes);
      goes.destroy();
    }
  }

  /** Goes on with each thing that the caller says. Whoever says something else than one of the three hears nothing. */
  function* talk(caller: Caller): Generator<undefined, void> {
    const { socket } = caller;
    const first = yield* nextLine(caller);
    const name = CONNECT.exec(first)?.[1];
    const phone = first.startsWith("DIAL ") ? asked.get(first.slice(5)) : undefined;
    if (first === "LINE") {
      const number = newNumber();
      socket.write(`${number}\n`);
      const [key = "", proof = ""] = (yield* nextLine(caller)).split(" ");
      const computer = isPublicKey(key) ? relayName(key) : "";
      if (allowed.has(computer) && proofFits(key, relayProofText(number), proof)) {
        keepLine(computer, caller);
      } else {
        socket.end("no\n");
      }
    } else if (name !== undefined) {
      while ((yield* nextLine(caller)) !== "") {
        // What a phone's system says besides counts for nothing.
      }
      askComputer(name, caller);
    } else if (phone) {
      phone(caller);
    } else {
      socket.destroy();
    }
  }

  /** Whoever has the key of a computer has its line from now on. The one before may be dead, which nobody can tell yet. */
  function keepLine(name: string, { socket, settle }: Caller): void {
    settle();
    const before = lines.get(name);
    lines.set(name, socket);
    before?.destroy();
    if (!before) {
      log(`${name} is here.`);
    }
    // Not the socket's own time limit: that begins anew with each thing that the relay says too, also to nobody.
    const gone = setTimeout(() => socket.destroy(), goneMs);
    const signs = setInterval(() => socket.write("\n"), signMs);
    socket.on("data", () => gone.refresh());
    socket.on("close", () => {
      clearTimeout(gone);
      clearInterval(signs);
      if (lines.get(name) === socket) {
        lines.delete(name);
        log(`${name} is gone.`);
      }
    });
    socket.write("ok\n");
  }

  /** The computer hears a number, and has the rest of the phone's time to come with it. */
  function askComputer(name: string, phone: Caller): void {
    const { socket, sender, settle } = phone;
    const line = lines.get(name);
    const here = phones.get(name);
    if (!line || !here) {
      socket.end(NOBODY);
      return;
    }
    const both = `${name} ${sender}`;
    if ([...lately.values()].filter((one) => one === both).length >= RELAY_ASKED_MOST) {
      socket.destroy();
      return;
    }
    waiting.delete(socket);
    here.set(socket, sender);
    const number = newNumber();
    lately.set(number, both);
    setTimeout(() => lately.delete(number), askedMs);
    asked.set(number, (computer) => {
      asked.delete(number);
      socket.write(JOINED);
      socket.write(computer.settle());
      computer.socket.write(settle());
      joinSockets(socket, computer.socket, quietMs, () => {
        if (here.delete(socket)) {
          here.set(socket, sender);
        }
      });
    });
    socket.on("close", () => {
      asked.delete(number);
      here.delete(socket);
    });
    makeRoom(here, RELAY_JOINED_MOST);
    line.write(`${number}\n`);
  }

  function receive(socket: Socket): void {
    const timer = setTimeout(() => socket.destroy(), sayMs);
    const caller: Caller = {
      socket,
      sender: senderOf(addressOf(socket)),
      said: Buffer.alloc(0),
      settle() {
        clearTimeout(timer);
        waiting.delete(socket);
        socket.off("data", hear);
        return caller.said;
      },
    };
    const talking = talk(caller);
    let heard = 0;
    const hear = (bytes: Buffer): void => {
      heard += bytes.length;
      caller.said = Buffer.concat([caller.said, bytes]);
      if (heard > RELAY_SAID_MAX_BYTES) {
        socket.destroy();
      } else {
        talking.next();
      }
    };
    socket.on("error", () => {});
    socket.on("close", () => {
      caller.settle();
      open.delete(socket);
    });
    socket.on("data", hear);
    open.add(socket);
    waiting.set(socket, caller.sender);
    makeRoom(waiting, RELAY_WAITING_MOST);
  }

  return {
    async listen(port, hosts) {
      let at = port;
      for (const host of hosts) {
        const server = createServer(receive);
        servers.push(server);
        at = await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen({ port: at, host, ipv6Only: true }, () => {
            server.off("error", reject);
            resolve((server.address() as AddressInfo).port);
          });
        });
      }
      return at;
    },
    close() {
      for (const server of servers) {
        server.close();
      }
      for (const socket of open) {
        socket.destroy();
      }
    },
  };
}

export function parseRelayFlags(argv: string[]): { allow: string[]; port: number } {
  const flags = { allow: [] as string[], port: RELAY_PORT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1] ?? "";
    if (arg === "--allow") {
      if (!RELAY_NAME.test(value)) {
        throw new Error("--allow needs the name of a computer, as monad device expose --relay prints it there: m- and 32 letters and digits");
      }
      flags.allow.push(value);
    } else if (arg === "--port") {
      // 0 takes a free one, as with monadd.
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) {
        throw new Error("--port needs a port from 1 to 65535");
      }
      flags.port = Number(value);
    } else {
      throw new Error(`unknown flag ${arg} for monad relay`);
    }
    i += 1;
  }
  if (flags.allow.length === 0) {
    throw new Error("monad relay needs --allow with the name of each computer that may use it. monad device expose --relay prints it there");
  }
  return flags;
}

/** Runs until somebody ends it. `log` gets what it says where nobody sits in front of it (relay-job.ts). */
export async function cmdRelay(argv: string[], log?: (line: string) => void): Promise<number> {
  const { allow, port } = parseRelayFlags(argv);
  const say = log ?? console.log;
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  process.once("SIGINT", end).once("SIGTERM", end);
  const relay = createRelay({ allow, log: say });
  const at = await relay.listen(port, relayHosts()).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "EADDRINUSE" ? `port ${port} is in use by another program` : `port ${port} cannot be used (${error.code ?? error.message})`);
  });
  say(`The relay listens on port ${at}, for ${allow.join(", ")}.${log === undefined ? " Ctrl-C ends it." : ""}`);
  await ended;
  relay.close();
  say("The relay ended.");
  return 0;
}
