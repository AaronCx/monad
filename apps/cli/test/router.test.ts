import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "../src/daemon.ts";
import { askRouter, kindOf, openByHand, readAnswer, whyNoWayIn } from "../src/router.ts";
import { cleanUp, newHome } from "./fixtures/relay-around.ts";

/**
 * What the router at home says of its address, and what follows from that for a person who wants no server (decision record 0023,
 * "The Mac at home as the relay"). No router is asked here: a made-up dns-sd prints what Apple's prints.
 */

afterAll(cleanUp);

const HEAD = `DATE: ---Fri 01 Jan 2027---
17:14:00.123  ...STARTING...
Timestamp     if   External Address     Protocol        Internal Port   External Port   TTL   \n`;
/** A line as dns-sd prints it: "%-4d %-20s %-15d %-15d %-15d %-6d%s". */
const line = (address: string, more = ""): string => `17:14:00.456  ${"0".padEnd(4)} ${address.padEnd(20)} ${"0".padEnd(15)} ${"0".padEnd(15)} ${"0".padEnd(15)} ${"0".padEnd(6)}${more}\n`;

describe("the answer of the router", () => {
  test("tells an address of the home's own from one that no phone finds", () => {
    const kinds = {
      public: ["203.0.113.5", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1"],
      shared: ["100.64.0.1", "100.72.3.4", "100.127.255.254", "192.0.0.2"],
      "second-router": ["10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.50.20"],
    };
    for (const [kind, addresses] of Object.entries(kinds)) {
      for (const address of addresses) {
        expect(readAnswer(HEAD + line(address)) as unknown).toEqual({ kind, address });
      }
    }
    // macOS says it by itself where it sees it, and a shared address is that all the same.
    expect(readAnswer(HEAD + line("203.0.113.5", " Double NAT"))).toEqual({ kind: "second-router", address: "203.0.113.5" });
    expect(readAnswer(HEAD + line("100.72.3.4", " Double NAT"))).toEqual({ kind: "shared", address: "100.72.3.4" });
  });

  test("is none where there is an error or an address of nobody, and not there yet while it is zero", () => {
    expect(readAnswer(HEAD)).toBeUndefined();
    expect(readAnswer(HEAD + line("0.0.0.0"))).toBeUndefined();
    expect(readAnswer(HEAD + line("0.0.0.0") + line("203.0.113.5"))).toEqual({ kind: "public", address: "203.0.113.5" });
    expect(readAnswer(`${HEAD}17:14:00.456  Error code -65564\n`)).toEqual({ kind: "none" });
    for (const nobody of ["169.254.3.4", "127.0.0.1", "240.0.0.1"]) {
      expect(readAnswer(HEAD + line(nobody))).toEqual({ kind: "none" });
    }
  });
});

describe("asking for it", () => {
  /** A dns-sd that prints these, each after a moment, and then never ends, as Apple's does not. */
  function dnsSd(...texts: string[]) {
    const dir = newHome("monad-router-");
    const program = join(dir, "dns-sd.ts");
    writeFileSync(
      program,
      `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "asked"))}, JSON.stringify([process.pid, ...process.argv.slice(2)]));
for (const text of ${JSON.stringify(texts)}) { process.stdout.write(text); await Bun.sleep(50); }
setInterval(() => {}, 1000);`,
    );
    return { program: [process.execPath, program], asked: () => JSON.parse(readFileSync(join(dir, "asked"), "utf8")) as [number, ...string[]] };
  }

  test("asks for the address alone, and ends the program with the answer", async () => {
    // Cut in the middle of the address, which would be another one.
    const whole = HEAD + line("203.0.113.57");
    const { program, asked } = dnsSd(whole.slice(0, whole.indexOf(".57") + 2), whole.slice(whole.indexOf(".57") + 2));
    expect(await askRouter(program)).toEqual({ kind: "public", address: "203.0.113.57" });
    const [pid, ...args] = asked();
    expect({ args, alive: pidAlive(pid) }).toEqual({ args: ["-X"], alive: false });
  });

  test("gives up after its time, and where there is no such program", async () => {
    const { program, asked } = dnsSd(HEAD, line("0.0.0.0"));
    // Long enough for a slow machine to start it.
    expect(await askRouter(program, 4_000)).toEqual({ kind: "none" });
    expect(pidAlive(asked()[0])).toBe(false);
    const nowhere = join(newHome("monad-router-"), "dns-sd");
    expect(existsSync(nowhere)).toBe(false);
    expect(await askRouter([nowhere])).toEqual({ kind: "none" });
  }, 20_000);
});

describe("what the person is told", () => {
  test("the one port, to this Mac, and where that is", () => {
    const text = openByHand(7334, { address: "192.168.50.20", name: "studio.local" }).join("\n");
    for (const part of ["external):  7334", "internal):        7334", "TCP", "this Mac, 192.168.50.20 (its name is studio.local)", "eero", "Nest Wifi", "FRITZ!Box", "BGW320", "any other"]) {
      expect(text).toContain(part);
    }
    expect(openByHand(7334, { name: "studio.local" }).join("\n")).toContain("to:                       this Mac (studio.local)");
    // No port can be opened in its own router, so its row says what helps in place of a page.
    expect(text).toMatch(/Starlink .*opens no port.*let nobody call in.*monad relay install/);
    // Both let every program at home open ports.
    expect(text).not.toMatch(/UPnP|independent/i);
    expect(text).not.toContain("second");
  });

  test("the same port in both where there are two routers, of which only the second one knows this Mac", () => {
    const lines = openByHand(7334, { address: "192.168.50.20", name: "studio.local" }, "192.168.178.40");
    expect(lines.filter((line) => /^ {7}to:|external/.test(line)).map((line) => line.trim().replace(/ {2,}/, " "))).toEqual([
      "from outside (external): 7334",
      "to: this Mac, 192.168.50.20 (its name is studio.local)",
      "from outside (external): 7334",
      "to: your second router, 192.168.178.40",
    ]);
    expect(lines.filter((line) => /^ {2}\d\./.test(line)).map((line) => /in the (\w+)/i.exec(line)?.[1])).toEqual(["second", "second", "first", "first"]);
  });

  test("why there is no way in, each with what helps and the server as another way", () => {
    const named = { port: 8443, again: "monad relay install --here --port 8443" };
    expect(whyNoWayIn({ kind: "public", address: "203.0.113.5" }, named)).toBeUndefined();
    const texts = [
      whyNoWayIn({ kind: "shared", address: "100.72.3.4" }, named),
      whyNoWayIn({ kind: "second-router", address: "192.168.50.20" }, named),
      whyNoWayIn({ kind: "none" }, named),
    ].map((lines) => lines?.join("\n") ?? "");
    expect(texts[0]).toContain("your provider shares one address among many homes");
    expect(texts[1]).toContain("open port 8443 in both, in the first to 192.168.50.20");
    // What the person named goes along, or the next run would be about another port.
    expect(texts[2]).toContain("monad relay install --here --port 8443 --address <address>");
    expect(texts.join("\n")).not.toMatch(/--here(?! --port 8443)|run this again/);
    expect(texts.filter((text) => /monad relay install(?:$|\n)/.test(text))).toHaveLength(2);
    expect(texts.join("\n")).not.toMatch(/UPnP|independent/i);
  });

  test("the same of an address that the person read on the router's page", () => {
    const named = { port: 7334, again: "monad relay install --here", isTyped: true };
    for (const [address, start] of [
      ["100.72.3.4", "You named 100.72.3.4, and that one is not your home's alone"],
      ["192.168.178.40", "You named 192.168.178.40, and that is one of a home network. If your router's page shows it as its address in the internet, there are most likely two routers"],
    ] as const) {
      const text = whyNoWayIn(kindOf(address), named)?.join("\n");
      expect(text?.startsWith(start)).toBe(true);
      expect(text).not.toContain("Your router has the address");
    }
  });
});
