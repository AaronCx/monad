import type { KeyObject } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { createServer, type TLSSocket } from "node:tls";
import { firstOfMost, withOwnPort } from "@aaroncx/engine";
import { DEVICE_HEADER, HOME_LINK_HOSTS_MAX, isHomeAddress } from "@aaroncx/protocol";
import { ownCertificate } from "./certificate.ts";
import { ANSWER_STALLED_MS, LAST_READ_MS } from "./http.ts";

/**
 * The door for the home network (decision record 0023): a TLS 1.3 listener with the certificate of the computer's own
 * sign key, which only passes bytes on, to an app server on 127.0.0.1 that has every check of record 0014. Anybody in the
 * network can knock here, so monadd's HTTP server hears of nobody whose first request does not name a device or a
 * pairing that this computer knows. That is a knock and no proof: the proof is checked behind it, as on every way.
 */

/** Where a phone in the same network finds this computer: at its addresses there, and at `name`, for which it has to ask everybody. None without such an address. */
export function homeHosts(name: string | undefined, interfaces = networkInterfaces()): string[] {
  const addresses = Object.values(interfaces).flatMap((list) => list ?? []);
  const here = addresses.filter(({ internal, address }) => !internal && isHomeAddress(address)).map(({ address }) => address);
  return name === undefined || here.length === 0 ? here : [...here, name];
}

/**
 * Of those, the addresses for a pairing's code, which has room for three. With more of them the one goes first with which this
 * computer calls others, and 172.16.0.0/12 last: most of what is there is a network of its own programs, such as Docker's or WSL's.
 */
export async function hostsForCode(hosts: readonly string[], calls = callsWith): Promise<{ hosts: string[]; leftOut: string[] }> {
  const addresses = [...new Set(hosts.filter(isHomeAddress))];
  if (addresses.length > HOME_LINK_HOSTS_MAX) {
    const own = await calls();
    const place = (address: string) => (address === own ? 0 : address.startsWith("172.") ? 2 : 1);
    addresses.sort((a, b) => place(a) - place(b));
  }
  return { hosts: addresses.slice(0, HOME_LINK_HOSTS_MAX), leftOut: addresses.slice(HOME_LINK_HOSTS_MAX) };
}

/** The address with which this computer would call the internet, if it can. Nothing is sent for it, and 192.0.2.1 is nobody's (RFC 5737). */
export function callsWith(to = "192.0.2.1"): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const socket = createSocket("udp4");
  const timer = setTimeout(resolve, 1_000);
  socket.on("error", () => resolve(undefined));
  socket.connect(9, to, () => resolve(socket.address().address));
  return promise.finally(() => {
    clearTimeout(timer);
    socket.close();
  });
}

/** So many may wait here of whom nobody knows yet who they are. */
export const WAITING_MOST = 64;
/** So many connections may name the same id: more than a phone ever uses at a time, and one id alone cannot use up those of the computer. */
export const JOINED_MOST = 64;
/** The first request's head must be here by then, counted from when somebody connected, and be no larger. */
export const HEAD_TIMEOUT_MS = 10_000;
export const HEAD_MAX_BYTES = 16 * 1024;

/** What everybody hears whom this computer does not know, whatever he asked. */
const STRANGER = "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
const HEAD_END = "\r\n\r\n";
const DEVICE_LINE = new RegExp(`^${DEVICE_HEADER}: ([0-9a-f-]{36})\\r$`, "im");

export interface DirectDoorOptions {
  /** The computer's sign key. */
  signPrivateKey: KeyObject;
  /** The port on 127.0.0.1 of the app server behind this door. */
  appPort: number;
  /** Whether a request may name this id: a device's, a revoked one too, or a pairing's. */
  knows: (id: string) => boolean;
  /** For tests: the times, and what address a connection comes from. */
  headTimeoutMs?: number;
  /**
   * A connection on which nothing moves for so long ends. The app server waits as long for a phone that takes nothing of
   * its answer, and a stream has a sign of life every 15 seconds.
   */
  quietMs?: number;
  addressOf?: (socket: Socket) => string | undefined;
}

export interface DirectDoor {
  /** What everybody sees who connects, in PEM. */
  readonly certificate: string;
  /** Resolves with the port. */
  listen(port: number, host: string): Promise<number>;
  /**
   * Lets nobody in any more. Who is through is cut by the end of the app server, whose last answers may still be on their
   * way here, or shortly after it.
   */
  close(): void;
}

export function createDirectDoor(options: DirectDoorOptions): DirectDoor {
  const { signPrivateKey, appPort, knows, headTimeoutMs = HEAD_TIMEOUT_MS, quietMs = ANSWER_STALLED_MS } = options;
  const addressOf = options.addressOf ?? (({ remoteAddress }) => remoteAddress);
  const open = new Set<TLSSocket>();
  /** Those of whom nobody knows yet who they are, the oldest first, and where each comes from. */
  const waiting = new Map<TLSSocket, string>();
  /** Those who got through, the one on whose connection nothing moved for the longest time first, and the id that each named. */
  const through = new Map<TLSSocket, string>();

  /** Above the limit the oldest goes of the address that has the most here: a flood pushes out only its own. */
  function makeRoom(): void {
    const oldest = waiting.size > WAITING_MOST ? firstOfMost(waiting) : undefined;
    if (oldest) {
      waiting.delete(oldest);
      oldest.destroy();
    }
  }

  /** Above the limit of an id its quietest goes: a phone that left the network leaves connections behind that nobody ends. */
  function makeRoomFor(id: string): void {
    const same = [...through].filter(([, other]) => other === id);
    const [quietest] = same[0] ?? [];
    if (quietest && same.length >= JOINED_MOST) {
      through.delete(quietest);
      quietest.destroy();
    }
  }

  function receive(phone: TLSSocket): void {
    phone.on("error", () => {});
    const address = addressOf(phone);
    if (!isHomeAddress(address)) {
      phone.destroy();
      return;
    }
    open.add(phone);
    waiting.set(phone, address);
    // Bun ends no connection of its own accord whose other side never begins with TLS (1.3.14, handshakeTimeout too).
    const timer = setTimeout(() => phone.destroy(), headTimeoutMs);
    phone.on("close", () => {
      clearTimeout(timer);
      waiting.delete(phone);
      through.delete(phone);
      open.delete(phone);
    });
    let head: Buffer = Buffer.alloc(0);
    const read = (bytes: Buffer): void => {
      head = Buffer.concat([head, bytes]);
      const end = head.indexOf(HEAD_END);
      // Bun lets TLS 1.2 in whatever the server is told, and says which one it is only now.
      if (phone.getProtocol() !== "TLSv1.3" || (end === -1 ? head.length : end) > HEAD_MAX_BYTES) {
        phone.destroy();
        return;
      }
      if (end === -1) {
        return;
      }
      phone.off("data", read);
      const id = DEVICE_LINE.exec(head.toString("latin1", 0, end + HEAD_END.length))?.[1];
      let known = false;
      try {
        known = id !== undefined && knows(id);
      } catch {
        // The database cannot say it now, and nobody would catch this here.
        phone.destroy();
        return;
      }
      if (id === undefined || !known) {
        phone.end(STRANGER);
        return;
      }
      makeRoomFor(id);
      through.set(phone, id);
      clearTimeout(timer);
      waiting.delete(phone);
      const app = connect(appPort, "127.0.0.1");
      app.write(head);
      join(phone, app, quietMs, () => {
        if (through.delete(phone)) {
          through.set(phone, id);
        }
      });
    };
    phone.on("data", read);
    makeRoom();
  }

  const certificate = ownCertificate(signPrivateKey);
  const server = createServer({
    key: signPrivateKey.export({ format: "pem", type: "pkcs8" }),
    cert: certificate,
    minVersion: "TLSv1.3",
  });
  // Before the handshake. In Bun it is the TLS socket already, whose "data" is what the phone wrote.
  server.on("connection", (socket) => receive(socket as TLSSocket));

  return {
    certificate,
    listen(port, host) {
      return withOwnPort(() => new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve((server.address() as { port: number }).port);
        });
      }));
    },
    close() {
      server.close();
      for (const phone of waiting.keys()) {
        phone.destroy();
      }
      // Bun does not always say that the app server's side is gone where a phone reads nothing (1.3.14).
      setTimeout(() => {
        for (const phone of open) {
          phone.destroy();
        }
      }, LAST_READ_MS).unref();
    },
  };
}

/** Carries bytes both ways until one side ends, or until nothing moved for `quietMs`. Calls `moved` when something did. */
function join(phone: TLSSocket, app: Socket, quietMs: number, moved: () => void): void {
  app.on("error", () => {});
  phone.on("close", () => app.destroy());
  // Not at once: the end of the last answer may still be on its way to the phone. One that takes nothing of it is quiet.
  app.on("close", () => phone.end());
  for (const [from, to] of [[phone, app], [app, phone]] as const) {
    from.setTimeout(quietMs, () => from.destroy());
    from.on("data", moved);
    from.pipe(to);
  }
}
