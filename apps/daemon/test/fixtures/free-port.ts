import { createServer } from "node:net";

/**
 * A port where nobody listens now, nor will: not one that the system gave, since it gives that to the next one who asks for any. These
 * are below the ports that Linux, macOS and Windows give away.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const server = createServer();
    const isFree = await new Promise<boolean>((done) => {
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => done(true));
    });
    if (isFree) {
      await new Promise((closed) => server.close(closed));
      return port;
    }
  }
}
