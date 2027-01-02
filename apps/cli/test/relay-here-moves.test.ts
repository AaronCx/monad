import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayHerePath } from "@aaroncx/engine";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { RELAY_JOB } from "../src/relay-mac.ts";
import { type OrderFlags, orderRelay } from "../src/relay-order.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { newHome, scripted, TARGET } from "./fixtures/relay-around.ts";
import { GO_ON, IS_OPEN, inOrder, isMac, macWith, withThisMac } from "./fixtures/relay-here-around.ts";
import { atHome } from "./fixtures/relay-order-around.ts";
import { computer } from "./fixtures/relay-phones.ts";

/**
 * The relay on this Mac beside those on servers (decision record 0023, "The Mac at home as the relay" and "When the relay moves"): from the one to
 * the other and back, and what becomes of the one that is left. The made-up Mac is that of relay-here.test.ts, and so are the addresses:
 * ::1 is the home's, and 127.0.0.1 that of the servers.
 */

setDefaultTimeout(120_000);
withThisMac();

describe.if(isMac)("a move between a server and this Mac", () => {
  test("moves from a server to this Mac and back as from one server to another: both are called until a person ends the old one", async () => {
    const { home, control, phones, asks, places, serverAt, note, noted, stand, ways, list } = await computer("Pocket");
    const server = serverAt("me@a.example.net");
    expect((await server.install()).code).toBe(0);
    await stand();
    const phone = phones[0] as (typeof phones)[0];
    await asks(phone, server.port);
    const { run, port, address, left, pid } = macWith(control, home);

    const isOpen = async () => {
      // A phone that is out could not come through a port that is still closed. So until then it hears of the server alone.
      expect(await asks(phone, server.port)).toEqual([server.port]);
      return "";
    };
    const here = await run(installRelay, [isOpen], { here: true, port, yes: true });
    expect({ code: here.code, places: await places(), note: note() }).toEqual({ code: 0, places: [address, server.address], note: { here: true, address, before: noted(server) } });
    inOrder(here.text, "What monad put on me@a.example.net is not taken off by that", "Once your phones know the new one: monad relay uninstall me@a.example.net");
    // How to go back stands with the steps for the phone, and once is enough.
    expect(here.text.split("the app keeps one relay only, and has given up the old one by then. To go back, run monad relay install me@a.example.net.")).toHaveLength(2);
    expect(await list()).toContain("If one does not get through: the app keeps one relay only");
    // The phone knows only the server yet, and hears there of this Mac.
    expect(await asks(phone, server.port)).toEqual([port, server.port]);

    const back = await server.install();
    expect({ code: back.code, places: await places(), note: note() }).toEqual({ code: 0, places: [server.address, address], note: { ...noted(server), before: { here: true, address } } });
    inOrder(back.text, "The relay on this Mac is not ended by that: it goes on, open to everybody.", "Once your phones know the new one, end it: monad relay uninstall --here. Then close its port in your router too.");
    // That one is no server that somebody gets after him, and nobody but the person runs it.
    expect(back.text).not.toMatch(/give that server back|whoever runs|Whoever answers there/);
    expect(back.text).toContain(`Until you end that, monadd calls the old relay at ${address} too.\n`);
    await waitFor(async () => (await ways()).relayBefore?.state === "here", "the line to the relay on this Mac");
    const both = await run(relayStatus, [], {});
    expect(both.text).toContain(`On this Mac the relay runs as the job ${RELAY_JOB}, at port ${port}, since `);
    expect(both.text).not.toContain("monadd does not call it");

    await asks(phone, server.port);
    const gone = await run(uninstallRelay, [], { here: true, yes: true });
    expect({ code: gone.code, places: await places(), left: left(), note: note(), pid: pid() }).toEqual({ code: 0, places: [server.address, undefined], left: ["relay.json"], note: noted(server), pid: undefined });
  });
});

describe.if(isMac)("a move to this Mac that did not work", () => {
  test("says nothing of the port: back from the server the steps are there again, until a phone has come through here", async () => {
    const { home, control, phones, asks, places, serverAt, stand } = await computer("Pocket");
    const server = serverAt("me@a.example.net");
    expect((await server.install()).code).toBe(0);
    await stand();
    const phone = phones[0] as (typeof phones)[0];
    await asks(phone, server.port);
    const { run, port, address, install } = macWith(control, home);
    expect((await install()).code).toBe(0);
    // No phone got in there, so the person goes back, as the steps say.
    expect((await server.install()).code).toBe(0);

    const again = await run(installRelay, ["y", undefined], { here: true });
    expect({ code: again.code, asked: again.asked, places: await places() }).toEqual({ code: 1, asked: [GO_ON, IS_OPEN], places: [server.address, address] });
    inOrder(again.text, "A relay runs on this Mac already, and it is not the first that your phones are told of. This renews it, and has them told of it first.", GO_ON, "Open one port", IS_OPEN, "For your phones nothing has changed. The relay goes on running on this Mac");
    expect(again.text).not.toMatch(/is the relay already|has to stay open/);

    // One that came through here has shown that the port is open, whichever of the two is called first.
    await asks(phone, port);
    const then = await run(installRelay, ["y"], { here: true });
    expect({ code: then.code, asked: then.asked, places: await places() }).toEqual({ code: 0, asked: [GO_ON], places: [address, server.address] });
    expect(then.text).not.toMatch(/is the relay already|Open one port|This waits/);
  });
});

describe.if(isMac)("who takes a server after all", () => {
  test("hears that the relay on this Mac goes on, also where no phone was ever told of that one", async () => {
    const monadd = scripted(undefined, { stands: { state: "connected" } });
    const { run, server, port, answers } = macWith({ ...monadd.control, setHome: async () => await monadd.control.ways() } as typeof monadd.control, newHome());
    const ends = "end it: monad relay uninstall --here. Then close its port in your router too, if it is open there.";
    const now = `The relay on this Mac is not ended by that: it goes on, open to everybody. Nothing calls it, so ${ends}`;
    // The port did not open, or he does not want it to.
    await run(installRelay, ["y", undefined], { here: true, port });
    expect((await run(installRelay, ["2", undefined])).text).toContain(now);
    server.set({ host: "127.0.0.1" });
    const place = { server: TARGET, address: "127.0.0.1", port: ownPort() };
    for (const round of ["new", "renewed"]) {
      const { code, text } = await run(installRelay, ["y"], place);
      expect({ round, code, here: await answers() }).toEqual({ round, code: 0, here: true });
      inOrder(text, now, GO_ON, `The relay on this Mac still runs, and nothing calls it. E${ends.slice(1)}`);
    }
    expect((await run(uninstallRelay, ["y"], { here: true })).code).toBe(0);
    expect((await run(installRelay, ["y"], place)).text).not.toContain("on this Mac");
  });
});

describe.skipIf(process.platform === "win32")("on a Mac, which can be the relay itself", () => {
  const onMac = async (all: ReturnType<typeof atHome>, answers: Typed[], flags: Partial<OrderFlags> = {}) => {
    const terminal = new FakeTerminal({ answers });
    const code = await orderRelay(all.deps(terminal), { ports: all.ports, allow: [], yes: false, ...flags }, async () => 7, async () => 8);
    return { code, text: terminal.output, asked: terminal.questions };
  };

  test("says what is better and worse about that than a server, and leads there", async () => {
    const all = atHome();
    const { code, text, asked } = await onMac(all, ["4"]);
    expect({ code, asked, told: all.told, note: all.note() }).toEqual({ code: 8, asked: ["1, 2, 3 or 4? "], told: [], note: undefined });
    inOrder(
      text,
      "  1  I have a server",
      "  4  I want no server. This Mac is to be that place itself\n",
      "A server is the better place",
      "With 4 you pay nothing.",
      "your phones are told the address of your home",
      "the router, the box at home that makes your internet, has to let them in at one port",
      "only while this Mac runs and somebody is signed in",
    );
    expect((await onMac(all, ["1", TARGET])).code).toBe(7);
  });

  test("knows that the present relay is this Mac, and takes its address for no server's", async () => {
    const all = atHome(scripted({ address: "127.0.0.1:7999", state: "here" }));
    writeFileSync(join(all.home, "relay.json"), JSON.stringify({ here: true, address: "127.0.0.1:7999" }));
    writeFileSync(relayHerePath({ MONAD_HOME: all.home }), JSON.stringify({ relay: "127.0.0.1:7999" }));
    expect((await onMac(all, ["4"])).text).toContain("They have one already, at 127.0.0.1:7999. How that stands: monad relay status. That is this Mac, and 4 renews it. With 1, 2 or 3 you can take a server in its place, and monad says first");
    const { code, text } = await onMac(all, [], { address: "127.0.0.1" });
    expect({ code, told: all.told, note: all.note() }).toEqual({ code: 1, told: [], note: { here: true, address: "127.0.0.1:7999" } });
    expect(text).toContain("127.0.0.1 is the address of the relay on this Mac, and no server's. To renew that one: monad relay install --here\nNothing was changed.\n");
  });
});
