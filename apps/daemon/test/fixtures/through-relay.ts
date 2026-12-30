import { connect, type Socket } from "node:net";

/** A connection through the relay on that port of 127.0.0.1 to a computer, whom it is asked for as URLSession asks a proxy. */
export function throughRelay(relay: number, name: string): Promise<Socket> {
  const socket = connect(relay, "127.0.0.1");
  socket.write(`CONNECT ${name}:7333 HTTP/1.1\r\nHost: ${name}:7333\r\nProxy-Connection: keep-alive\r\n\r\n`);
  socket.on("error", () => {});
  return new Promise((resolve, reject) => {
    // Nothing comes behind the relay's answer before this side has spoken.
    socket.once("data", (bytes: Buffer) => {
      const [status = ""] = bytes.toString("latin1").split("\r\n");
      if (status === "HTTP/1.1 200 OK") {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`no answer: the relay says ${status}`));
      }
    });
    socket.once("close", () => reject(new Error("no answer: the relay ended the connection")));
  });
}
