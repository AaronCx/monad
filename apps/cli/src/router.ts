import { isHomeAddress } from "@aaroncx/protocol";
import { isPublic } from "./relay-ask.ts";

/**
 * The router at home, as far as a relay on the Mac there needs it (relay-here.ts; decision record 0023, "The Mac at home as the
 * relay"): which address the internet has for the home, and where its port is opened by hand. macOS asks the router, by the
 * program dns-sd. It asks for the address alone, which changes nothing there. monad itself never talks to the router.
 */

/** What the address that the router has says of the way in from outside. */
export type Outer =
  /** It is the home's own. */
  | { kind: "public"; address: string }
  /** The provider shares one address among many homes, and nobody can open a port in that. */
  | { kind: "shared"; address: string }
  /** It is that of a home network, so most likely this router is behind another one at home. */
  | { kind: "second-router"; address: string }
  /** The router did not say one. Many do not, and some only after a change in their settings. */
  | { kind: "none" };

/** So long it has for its answer. dns-sd itself never ends. */
export const ROUTER_MS = 10_000;

/** 100.64.0.0/10 is for providers that share addresses (RFC 6598), and 192.0.0.0/29 for the same over IPv6 (RFC 7335). */
const SHARED = /^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.0\.0\.[0-7])$/;

/** What an address says by itself, whether the router said it or a person read it on the router's page. */
export function kindOf(address: string): Outer {
  if (SHARED.test(address)) {
    return { kind: "shared", address };
  }
  if (isHomeAddress(address) && !address.startsWith("127.") && !address.startsWith("169.254.")) {
    return { kind: "second-router", address };
  }
  return isPublic(address) ? { kind: "public", address } : { kind: "none" };
}

/**
 * What dns-sd printed so far. Each answer is a line with the time, the number of the network, the address, zeros for a port that
 * nobody asked for, and "Double NAT" where macOS itself sees that there are two routers. 0.0.0.0 is no answer yet: the next one
 * can have the address. Undefined while there is none.
 */
export function readAnswer(text: string): Outer | undefined {
  for (const line of text.split("\n")) {
    if (/Error code -?\d+/.test(line)) {
      return { kind: "none" };
    }
    const address = /^\s*[\d:.]+\s+-?\d+\s+(\d{1,3}(?:\.\d{1,3}){3})\s/.exec(line)?.[1];
    if (address === undefined || address === "0.0.0.0") {
      continue;
    }
    const outer = kindOf(address);
    return line.includes("Double NAT") && outer.kind !== "shared" ? { kind: "second-router", address } : outer;
  }
  return undefined;
}

/** Asks the router by `program`, and ends that as soon as there is an answer. */
export async function askRouter(program: string[], limitMs = ROUTER_MS): Promise<Outer> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn([...program, "-X"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  } catch {
    return { kind: "none" };
  }
  const timer = setTimeout(() => proc.kill(), limitMs);
  let said = "";
  try {
    const decoder = new TextDecoder();
    for await (const bytes of proc.stdout) {
      said += decoder.decode(bytes, { stream: true });
      // Only whole lines: an address of which the end is missing is another one.
      const answer = readAnswer(said.slice(0, said.lastIndexOf("\n") + 1));
      if (answer) {
        return answer;
      }
    }
    return { kind: "none" };
  } finally {
    clearTimeout(timer);
    proc.kill();
    await proc.exited;
  }
}

// ---------------------------------------------------------------- what the person does there

/** This Mac as its router knows it. */
export interface AtHome {
  address?: string;
  /** Such as "studio.local". */
  name?: string;
}

const atHome = ({ address, name }: AtHome): string => `this Mac${address === undefined ? "" : `, ${address}`}${name === undefined ? "" : ` (${address === undefined ? "" : "its name is "}${name})`}`;

/**
 * Where the port is opened in the routers that many have. What else they offer for it lets every program at home open ports, so
 * that is not in here.
 */
const WHERE = [
  ["eero", 'the eero app, "Reservations & port forwarding", then "Open a port"'],
  ["Google Wifi, Nest Wifi", 'the Google Home app, the Wi-Fi\'s "Port management", then "Add"'],
  ["FRITZ!Box", 'its page, "Internet", "Permit Access", "Port Sharing"'],
  ["AT&T's box (BGW320)", 'its page, "NAT/Gaming", "Custom Services"'],
  ["Starlink", "its own router opens no port, and its usual plans let nobody call in. A small server helps: monad relay install"],
  ["any other", 'your provider\'s app, or the router\'s own page, under "Port forwarding" or "Virtual server"'],
] as const;

/** The one port by hand. Where another router is in front of the one that was asked, which is `second`, it has to be open in both. */
export function openByHand(port: number, mac: AtHome, second?: string): string[] {
  const width = Math.max(...WHERE.map(([name]) => name.length)) + 2;
  const rule = (to: string): string[] => [
    `       from outside (external):  ${port}`,
    `       inside (internal):        ${port}`,
    "       protocol:                 TCP",
    `       to:                       ${to}`,
  ];
  const fixed = 'a fixed address at home ("Reservation" or "DHCP reservation"). Or it can get another one one day, and the port leads to nobody.';
  return [
    ...(second === undefined
      ? [
          "Now your router, the box at home that makes your internet, has to let your phones in. That is yours to do, in its app or on its page:",
          `  1. Give this Mac ${fixed}`,
          '  2. Open one port there ("Port forwarding"):',
          ...rule(atHome(mac)),
          "Where that is:",
        ]
      : [
          "Now both your routers have to let your phones in: the first, which is the box that makes your internet, and the second behind it, in whose network this Mac is. That is yours to do, in the app or on the page of each:",
          `  1. In the second, give this Mac ${fixed}`,
          '  2. In the second, open one port ("Port forwarding"):',
          ...rule(atHome(mac)),
          "  3. In the first, give the second router a fixed address too.",
          "  4. In the first, open the same port. It does not know this Mac:",
          ...rule(`your second router, ${second}`),
          "Where that is, in each:",
        ]),
    ...WHERE.map(([name, where]) => `  ${name.padEnd(width)}${where}`),
  ];
}

/** Of two routers that are known. */
export const openInBoth = (second: string, port: number): string =>
  `Your router has the address ${second} itself, so most likely there is another one in front of it. Port ${port} has to be open in both: in the first to ${second}, and in the second to this Mac.`;

/**
 * Why no port can be opened as it is, and what there is to do. Undefined where the home has an address of its own. `again` is the
 * command with all that the person named but the address, and `isTyped` says that the address is from the person and not from the
 * router.
 */
export function whyNoWayIn(outer: Outer, { port, again, isTyped = false }: { port: number; again: string; isTyped?: boolean }): string[] | undefined {
  const byAddress = `${again} --address <address>`;
  switch (outer.kind) {
    case "public":
      return undefined;
    case "shared":
      return [
        `${isTyped ? "You named" : "Your router has the address"} ${outer.address}, and that one is not your home's alone: your provider shares one address among many homes, as many mobile and satellite connections do. Nobody can open a port in that for you, so as it is no phone would find this Mac.`,
        `There are two ways. Ask your provider for an IPv4 address of your own, which some call a public or a static one and take money for, and then run: ${again}. Or take a small server, which needs nothing of this: monad relay install`,
      ];
    case "second-router":
      return [
        `${isTyped ? "You named" : "Your router has the address"} ${outer.address}, and that is one of a home network. ${isTyped ? "If your router's page shows it as its address in the internet, there are most likely" : "So most likely there are"} two routers at your home, one behind the other, such as the box of your provider and one that you bought. A port that is open in the second leads nowhere while the first does not pass it on.`,
        `One of two things helps. The simpler one: have the provider's box be no router any more, which its page calls "Bridge mode" or "IP Passthrough". Then run: ${again}`,
        `The other one: open port ${port} in both, in the first to ${outer.address}, and in the second to this Mac. The first one shows which address your home has in the internet. With that, run: ${byAddress}`,
        "If you have one router only, your provider shares one address among many homes, and then only an address of your own helps, or a small server: monad relay install",
      ];
    case "none":
      return [
        `Your router did not say within ${ROUTER_MS / 1000} seconds which address your home has in the internet. Many routers do not say it, and nothing has to be wrong.`,
        `Its app or its page shows it, as "WAN IP", "Internet IP" or "IPv4 address". With that, run: ${byAddress}`,
        "With some addresses no phone would find this Mac. Then this says so, and what helps.",
      ];
  }
}
