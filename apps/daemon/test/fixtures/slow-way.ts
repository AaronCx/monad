import { connect, createServer, type AddressInfo, type Server } from "node:net";

/** A long way to that port of 127.0.0.1: all that is said there and each end arrive `ms` later, in both directions. */
export async function slowWay(to: number, ms: number): Promise<{ port: number; server: Server }> {
  const server = createServer((here) => {
    const there = connect(to, "127.0.0.1");
    for (const [from, other] of [[here, there], [there, here]] as const) {
      from.on("error", () => {});
      from.on("data", (bytes: Buffer) => setTimeout(() => other.write(bytes), ms));
      from.on("close", () => setTimeout(() => other.end(), ms));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server };
}
