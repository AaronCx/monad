import type { X509Certificate } from "node:crypto";
import type { Socket } from "node:net";
import { connect, type TLSSocket } from "node:tls";

/** A door of monad's own: its port on 127.0.0.1, or a connection that leads there already. */
type Place = number | Socket;

const to = (place: Place) => (typeof place === "number" ? { port: place, host: "127.0.0.1" } : { socket: place });

/**
 * The certificate that a door of monad's own shows. Nobody vouches for it, so this connection ends as
 * every other one with such a certificate, before anything is written. Who knows the key can compare it, and then take
 * this certificate and no other one: `connectTrusting`.
 */
export function shownCertificate(place: Place): Promise<X509Certificate> {
  return new Promise((resolve, reject) => {
    const socket = connect(to(place));
    let shown: X509Certificate | undefined;
    let failure = new Error("no answer: the connection ended before one came");
    // Comes behind the handshake and before the check, where "secureConnect" comes behind the check.
    socket.once("secure", () => {
      shown = socket.getPeerX509Certificate();
    });
    socket.on("error", (error: Error) => {
      failure = error;
    });
    socket.once("close", () => (shown ? resolve(shown) : reject(failure)));
  });
}

/** A connection that goes on only with this certificate, in PEM. Its name is the one that every monadd has in it. */
export function connectTrusting(place: Place, certificate: string): TLSSocket {
  return connect({ ...to(place), ca: certificate, servername: "monad" });
}

/** Somebody at a door of monad's own of whom it knows nothing: what came to him so far, and whether it is over. */
export interface TlsClient {
  socket: TLSSocket;
  /** Whether the handshake was finished. */
  secure: boolean;
  text: string;
  size: number;
  over: boolean;
}

export function tlsClient(place: Place, certificate: string, first?: string | Uint8Array): TlsClient {
  const socket = connectTrusting(place, certificate);
  const client: TlsClient = { socket, secure: false, text: "", size: 0, over: false };
  socket.once("secureConnect", () => {
    client.secure = true;
    if (first !== undefined) {
      socket.write(first);
    }
  });
  socket.on("data", (bytes: Buffer) => {
    client.size += bytes.length;
    client.text = (client.text + bytes.toString("latin1")).slice(-4096);
  });
  socket.on("error", () => {});
  socket.once("close", () => {
    client.over = true;
  });
  return client;
}
