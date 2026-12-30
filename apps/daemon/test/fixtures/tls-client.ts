import { connect, type TLSSocket } from "node:tls";

/** Somebody at the door for the home network who takes any certificate: what came to him so far, and whether it is over. */
export interface TlsClient {
  socket: TLSSocket;
  /** Whether the handshake was finished. */
  secure: boolean;
  text: string;
  size: number;
  over: boolean;
}

export function tlsClient(port: number, first?: string | Uint8Array): TlsClient {
  const socket = connect({ port, host: "127.0.0.1", rejectUnauthorized: false });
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
