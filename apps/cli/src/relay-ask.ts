import { lookup } from "node:dns/promises";
import { BlockList, connect, isIP, isIPv6 } from "node:net";
import type { AppKeys } from "@aaroncx/engine";
import { signProof } from "@aaroncx/protocol";
import { RELAY_NUMBER, relayProofText } from "@aaroncx/protocol/relay";

/** Whether a relay is where a phone could find it, and whether this computer reaches it there (decision record 0023, "A server by one command"). */

/** Addresses that mean something only in one network, or nobody: a phone in another one finds nobody there. Tailscale's are in 100.64.0.0/10 and fc00::/7. */
const NOT_PUBLIC = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const) {
  NOT_PUBLIC.addSubnet(network, bits);
}
for (const [network, bits] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, bits, "ipv6");
}

/** Whether `address`, an IP address, can be the same place from everywhere. */
export function isPublic(address: string): boolean {
  return isIP(address) !== 0 && !NOT_PUBLIC.check(address, isIPv6(address) ? "ipv6" : "ipv4");
}

/** The addresses of a host, which can be one itself. Empty where its name cannot be looked up. */
export async function addressesOf(host: string): Promise<string[]> {
  if (isIP(host) !== 0) {
    return [host];
  }
  try {
    return [...new Set((await lookup(host, { all: true })).map(({ address }) => address))];
  } catch {
    return [];
  }
}

/** Whether two hosts lead to one place, as a number and a name that somebody gave it do. */
export async function isSameHost(one: string, other: string): Promise<boolean> {
  if (one === other) {
    return true;
  }
  const addresses = await addressesOf(one);
  return (await addressesOf(other)).some((each) => addresses.includes(each));
}

/** Such as "203.0.113.5:443" and "[2001:db8::5]:443": what monadd and a phone take. */
export const placeText = (host: string, port: number): string => `${isIPv6(host) ? `[${host}]` : host}:${port}`;

/** Why a relay of monad's that answers is none for this computer. */
export const NOT_LET_IN = "it does not let this computer in";

/**
 * Asks a relay at one address: what begins like a computer's line gets a number, which nobody but monad's relay says. Nothing comes of
 * it there. With this computer's keys it also asks whether that one would get its line, and has it for a moment then, so this is only for
 * when monadd has none. Undefined where it answers, and otherwise why not.
 */
function askOnce(address: string, port: number, timeoutMs: number, keys: AppKeys | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connect(port, address);
    let said = "";
    let hasProved = false;
    const end = (why: string | undefined): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(why);
    };
    const timer = setTimeout(() => end("nobody answers"), timeoutMs);
    socket.on("connect", () => socket.write("LINE\n"));
    socket.on("data", (bytes: Buffer) => {
      said += bytes.toString("latin1");
      if (said.length <= 100 && !said.includes("\n")) {
        return;
      }
      const line = said.slice(0, -1);
      if (hasProved) {
        end(line === "ok" ? undefined : NOT_LET_IN);
      } else if (!RELAY_NUMBER.test(line)) {
        end("something else than monad's relay answers");
      } else if (keys === undefined) {
        end(undefined);
      } else {
        hasProved = true;
        said = "";
        socket.write(`${keys.signKey} ${signProof(keys.signPrivateKey, relayProofText(line))}\n`);
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => end(`it takes no connection (${error.code ?? "unknown error"})`));
    socket.on("close", () => end("something else than monad's relay answers"));
  });
}

/** How it went at one address: `why` is there where no relay of monad's answers. */
export interface Asked {
  address: string;
  why?: string;
}

/** How it went at each address. A relay that just started, or a firewall that was just opened, can need a moment, so it is asked again for that long. */
export async function askRelay(
  addresses: readonly string[],
  port: number,
  { forMs = 20_000, eachMs = 5_000, keys }: { forMs?: number; eachMs?: number; keys?: AppKeys } = {},
): Promise<Asked[]> {
  const until = performance.now() + forMs;
  return await Promise.all(
    addresses.map(async (address) => {
      for (;;) {
        const why = await askOnce(address, port, eachMs, keys);
        if (why === undefined) {
          return { address };
        }
        if (performance.now() >= until) {
          return { address, why };
        }
        await Bun.sleep(1_000);
      }
    }),
  );
}
