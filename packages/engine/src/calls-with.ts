import { createSocket } from "node:dgram";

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
