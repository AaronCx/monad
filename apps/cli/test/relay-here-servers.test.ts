import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { writeNote } from "../src/relay-note.ts";
import { cleanUp } from "./fixtures/relay-around.ts";
import { inOrder } from "./fixtures/relay-here-around.ts";
import { atHomeWithMac, endRelays, HOME, NAME, name, SERVER } from "./fixtures/relay-home-around.ts";

/**
 * This Mac as the relay and servers beside it (decision record 0023, "The Mac at home as the relay" and "Which server it is"), in the states that
 * neither has alone: a name that was led from the home to a server or back, at the same port and at another one, and more than two relays. With a
 * real monadd and a compiled monad: relay-here-moves.test.ts.
 */

setDefaultTimeout(60_000);
afterEach(endRelays);
afterAll(cleanUp);

const ENDS = "monad relay uninstall --here. Then close its port in your router too.";
const SAME = "Your phones find the new one at the same address, so ";

/** What the note has of this Mac by its name. */
const mac = (address: string) => ({ here: true, address, at: [HOME] });

/** A server of ssh by the name, with a relay at the port that the Mac's has too. */
async function beside(s: ReturnType<typeof atHomeWithMac>) {
  const [server, target] = [s.serverAt(), `me@${NAME}`];
  server.server.set({ "as-typed": "" });
  expect((await server.run(installRelay, ["y"], { server: target, port: s.port })).code).toBe(0);
  // It is there all the while. But a made-up server has its relay at both addresses of this computer, and the Mac's needs one of them.
  process.kill(Number(server.server.get("pid")), "SIGKILL");
  await waitFor(async () => (await askRelay([HOME], s.port, { forMs: 0 }))[0]?.why !== undefined, "the end of the server's relay");
  return { server, target };
}

describe.skipIf(process.platform === "win32")("one address that is led from this Mac to a server", () => {
  test("is the server's then, for monadd and for every command, and what ends the relay here ends no line to that", async () => {
    const s = atHomeWithMac();
    expect((await s.here({ address: NAME })).code).toBe(0);
    expect({ note: s.note(), relay: s.told()?.relay, calls: s.state.calls }).toEqual({ note: mac(s.byName), relay: s.byName, calls: [s.byName] });

    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    const { code, text } = await server.order();
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { address: s.byName, named: true, at: [SERVER], before: mac(s.byName) }, calls: [s.byName] });
    // monadd reads this and calls the address at the server from then on.
    expect(s.told()).toEqual({ servers: [{ address: s.byName, since: expect.any(String) }] });
    inOrder(text, `The relay on this Mac is not ended by that: it goes on, open to everybody. ${SAME}end it: ${ENDS}`, "Go on?", `The relay on this Mac still runs, and your phones find the new one at the same address. End it: ${ENDS}`);

    const status = await server.run(relayStatus, []);
    expect(status.code).toBe(0);
    inOrder(status.text, `The line to the relay at ${s.byName} stands.`, "On this Mac the relay runs as the job", "monadd does not call it, so your phones do not come through it.");
    expect(status.text).not.toContain("Your phones are not told of port");

    const end = await server.run(uninstallRelay, ["y"], { here: true });
    expect({ code: end.code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 0, note: { address: s.byName, named: true, at: [SERVER] }, told: undefined, calls: [s.byName] });
    expect(end.text).not.toContain("monadd then calls");
  });

  test("so it is with ssh, and the relay from before both stays beside it", async () => {
    const s = atHomeWithMac({ calls: ["old.example.net:443"] });
    expect((await s.here({ address: NAME })).code).toBe(0);
    expect(s.state.calls).toEqual([s.byName, "old.example.net:443"]);
    // Its job is there all the while. A made-up server has its relay at both addresses of this computer.
    s.stops();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    const target = `me@${NAME}`;
    server.server.set({ "as-typed": "" });
    const { code, text } = await server.run(installRelay, ["y"], { server: target, port: s.port });
    expect({ code, note: s.note(), calls: s.state.calls, told: s.told() }).toEqual({
      code: 0,
      note: { server: target, address: s.byName, at: [SERVER], before: mac(s.byName) },
      calls: [s.byName, "old.example.net:443"],
      told: { servers: [{ address: s.byName, since: expect.any(String) }] },
    });
    expect(text).toContain(`${SAME}end it: ${ENDS}`);
  });

  test("is asked for before, also where the address was typed in the conversation", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    const { code, asked } = await server.order(["3", NAME, ""], { address: undefined });
    expect({ code, asked: asked.at(-1), relay: s.told()?.relay, calls: s.state.calls }).toEqual({ code: 1, asked: "Go on? [y/N] ", relay: s.byName, calls: [s.byName] });
  });

  test("stays this Mac's where monadd gets no line to the server", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    const told = s.told();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    s.silent.is = () => s.told()?.relay === undefined;
    const { code, text } = await server.order();
    expect({ code, told: s.told(), calls: s.state.calls, here: s.note().here }).toEqual({ code: 1, told, calls: [s.byName], here: true });
    inOrder(text, `monadd gets no line to the relay at ${s.byName}`, "monadd calls the relay on this Mac again, as before.\n", "To try again, run:");
    expect(text).not.toContain("monadd goes on trying");
    // First whose the address is, and then the word to monadd, which looks at that.
    expect(s.then.slice(-2)).toEqual([undefined, s.byName]);
  });
});

describe.skipIf(process.platform === "win32")("who ends monad while it waits for the line", () => {
  /** What is done where a process ends. process.exit comes by no `finally`, and Ctrl-C, a closed window and SIGTERM all end monad by that. */
  const before = new Set(process.listeners("exit"));
  const ends = (): void => process.listeners("exit").forEach((undo) => before.has(undo) || undo(130));

  test("has the address with the one that had it, so that monadd goes back by itself", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    const told = s.told();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    const then: unknown[] = [];
    s.silent.is = () => {
      then.push(s.told());
      ends();
      then.push(s.told());
      return true;
    };
    await server.order();
    expect(then.slice(-4)).toEqual([{ servers: [{ address: s.byName, since: expect.any(String) }] }, told, told, told]);

    // Once the relay is noted there is nothing to give back.
    s.silent.is = () => false;
    expect((await server.order()).code).toBe(0);
    ends();
    expect(s.told()).toEqual({ servers: [{ address: s.byName, since: expect.any(String) }] });

    // And the other way round.
    name.leadsTo = HOME;
    then.length = 0;
    s.silent.is = () => {
      then.push(s.told()?.relay);
      ends();
      then.push(s.told()?.relay);
      return s.told()?.relay === undefined;
    };
    await s.here({ address: NAME });
    const at = then.indexOf(s.byName);
    expect({ isTold: at >= 0, behind: then[at + 1] }).toEqual({ isTold: true, behind: undefined });
  });
});

describe.skipIf(process.platform === "win32")("the name of this home", () => {
  test("says to ssh nothing of the relay that monadd calls by it", async () => {
    const s = atHomeWithMac();
    const { server, target } = await beside(s);
    // This computer has no note of that one any more.
    await server.run(uninstallRelay, ["y"], { server: target, gone: true });
    expect((await s.here({ address: NAME })).code).toBe(0);
    const { code, text } = await server.run(uninstallRelay, ["y"], { server: target });
    expect({ code, files: server.server.files(), calls: s.state.calls, here: s.note().here }).toEqual({ code: 0, files: [], calls: [s.byName], here: true });
    expect(text).not.toMatch(/monadd then calls|monadd still calls/);
  });
});

describe.skipIf(process.platform === "win32")("one address that is led from a server to this Mac", () => {
  async function onServer() {
    const s = atHomeWithMac();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    expect((await server.order()).code).toBe(0);
    name.leadsTo = HOME;
    return s;
  }

  test("is this Mac's then, and the server is the one that is left", async () => {
    const s = await onServer();
    const { code, text } = await s.here({ address: NAME });
    const server = { address: s.byName, named: true, at: [SERVER] };
    expect({ code, note: s.note(), relay: s.told()?.relay, calls: s.state.calls }).toEqual({ code: 0, note: { here: true, address: s.byName, at: [HOME], before: server }, relay: s.byName, calls: [s.byName] });
    expect(text).toContain("The line to the relay on this Mac stands.");
    const status = (await s.run(relayStatus, [])).text;
    inOrder(status, "The line to the relay on this Mac stands.", `There is a note here of the relay from before too, on ${SERVER}, which had the same address.`, `monad relay uninstall ${SERVER} --gone`);
    const gone = await s.run(uninstallRelay, ["y"], { server: SERVER, gone: true });
    expect({ code: gone.code, here: s.note().here, before: s.note().before, calls: s.state.calls }).toEqual({ code: 0, here: true, before: undefined, calls: [s.byName] });
  });

  test("and who takes the relay off that server ends no line to this Mac", async () => {
    const s = atHomeWithMac();
    name.leadsTo = SERVER;
    const { server } = await beside(s);
    name.leadsTo = HOME;
    expect((await s.here({ address: NAME })).code).toBe(0);
    const ends = `me@${SERVER}`;
    expect((await server.run(relayStatus, [])).text).toContain(`: monad relay uninstall ${ends}\n`);
    const { code, text } = await server.run(uninstallRelay, ["y"], { server: ends });
    expect({ code, here: s.note().here, before: s.note().before, calls: s.state.calls, relay: s.told()?.relay }).toEqual({ code: 0, here: true, before: undefined, calls: [s.byName], relay: s.byName });
    expect(text).not.toContain("monadd then calls");
  });

  test("stays the server's where monadd gets no line to this Mac", async () => {
    const s = await onServer();
    s.silent.is = () => s.told()?.relay !== undefined;
    const note = s.note();
    const { code, text } = await s.here({ address: NAME });
    expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, note, told: { next: s.byName, servers: [{ address: s.byName }] }, calls: [s.byName] });
    expect(text).toContain(`monadd calls the relay at ${s.byName} again, as before.\n`);
    expect(text).not.toContain("monadd goes on trying");
  });
});

const OUT = "monadd calls the relay at";
const LOST = "now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once";

describe.skipIf(process.platform === "win32")("a name that is led from the one to the other at another port", () => {
  test("is no way to this Mac any more, so nobody is told that it is one: the relay from before stays in its place", async () => {
    for (const calls of [[], ["old.example.net:443"]]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac({ calls });
      const next = ownPort();
      await s.here({ address: NAME });
      name.leadsTo = SERVER;
      const server = s.serverAt();
      await server.starts(next);
      const { code, text } = await server.order(["y"], { ports: [next] });
      const address = `${NAME}:${next}`;
      // A phone that knows the port from before asks for it at the server.
      expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [address, ...calls] });
      expect(s.note()).toEqual({ address, named: true, at: [SERVER], before: mac(s.byName) });
      inOrder(text, `${OUT} ${s.byName} ${LOST}`, ...calls.map((old) => `It goes on calling the old relay at ${old}`), `Nothing calls it any more then, so end it: ${ENDS}`, "Go on?", `The relay on this Mac still runs, and nothing calls it any more. End it: ${ENDS}`);
      expect(text).not.toContain("beside this one");
    }
  });

  test("and the other way round no phone finds the server by it", async () => {
    const s = atHomeWithMac();
    const at = ownPort();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts(at);
    expect((await server.order(["y"], { ports: [at] })).code).toBe(0);
    name.leadsTo = HOME;
    const { code, text } = await s.here({ address: NAME });
    expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [s.byName] });
    inOrder(text, `${OUT} ${NAME}:${at} ${LOST}`, "delete it at the provider");
  });

  test("but one that goes on to the home too is a way to both, as to a server that stands at home", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    const server = s.serverAt();
    server.server.set({ "as-typed": "" });
    const next = ownPort();
    const { code } = await server.run(installRelay, ["y"], { server: `me@${NAME}`, port: next });
    expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [`${NAME}:${next}`, s.byName] });
  });

  test("and so it is where the home got another number and its name went along, which the router says", async () => {
    for (const [outer, isCalled] of [
      [{ kind: "public", address: SERVER }, true],
      [{ kind: "none" }, false],
    ] as const) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      await s.here({ address: NAME });
      name.leadsTo = SERVER;
      s.said.outer = outer;
      const server = s.serverAt();
      server.server.set({ "as-typed": "" });
      const next = ownPort();
      const { code, text } = await server.run(installRelay, ["y"], { server: `me@${NAME}`, port: next });
      // Where the router says nothing, the name was led to that server, as far as anybody can see.
      expect({ outer, code, calls: s.state.calls }).toEqual({ outer, code: 0, calls: [`${NAME}:${next}`, ...(isCalled ? [s.byName] : [])] });
      expect(text.includes("goes on calling it beside this one")).toBe(isCalled);
    }
  });

  test("and one by its number beside this Mac is one of two, as between two servers", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    const server = s.serverAt();
    name.leadsTo = SERVER;
    await server.starts();
    const { code, text } = await server.order();
    expect({ code, calls: s.state.calls, note: s.note() }).toEqual({ code: 0, calls: [s.byName, `${HOME}:${s.port}`], note: { address: s.byName, named: true, at: [SERVER], before: { here: true, address: `${HOME}:${s.port}` } } });
    inOrder(text, `${OUT} ${HOME}:${s.port} now, and goes on calling it beside this one`, `Once your phones know the new one, end it: ${ENDS}`, "To go back, run monad relay install --here.");
    expect(text).not.toMatch(/whoever runs the old relay|server of the old one/i);
  });
});

describe.skipIf(process.platform === "win32")("a name that is still to be led from a server to this home", () => {
  /** A server that the phones know by its number, and then this Mac by the name, which leads to the server yet. */
  async function notYet(port?: number) {
    const s = atHomeWithMac();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts(port);
    const ports = [port ?? s.port];
    expect((await server.order(["y"], { address: SERVER, ports })).code).toBe(0);
    const before = `[${SERVER}]:${ports[0]}`;
    return { s, server, before, ports, here: await s.here({ address: NAME }) };
  }

  test("makes no one relay of the two: the router says that the home is elsewhere, so the line to the server stays", async () => {
    for (const port of [undefined, ownPort()]) {
      const { s, before, here } = await notYet(port);
      // Nothing in the note says that the name ever led here.
      expect({ code: here.code, calls: s.state.calls, note: s.note() }).toEqual({ code: 0, calls: [s.byName, before], note: { here: true, address: s.byName, before: { address: before, named: true } } });
      inOrder(here.text, "Until the name leads there no phone finds this Mac by it.", `monadd calls the relay at ${before} now, and goes on calling it beside this one`);
      expect(here.text).not.toContain("leads to the relay that your phones know as");
    }
  });

  test("and where the router does not say that, the note knows whose the number is to which the name leads", async () => {
    const { s, before } = await notYet();
    await s.run(uninstallRelay, ["y"], { here: true });
    s.said.outer = { kind: "none" };
    const { code, text } = await s.here({ address: NAME });
    expect({ code, calls: s.state.calls, note: s.note().at }).toEqual({ code: 0, calls: [s.byName, before], note: undefined });
    expect(text).toContain(`The name ${NAME} leads to ${SERVER}, where a server of yours is. If that one is not at your home, no phone finds this Mac by the name until it leads there.`);

    // A server can be at home too. Then the name goes on being that of this Mac, as it was noted before there was one.
    name.leadsTo = HOME;
    const own = atHomeWithMac();
    own.said.outer = { kind: "none" };
    await own.here({ address: NAME });
    const here = own.note();
    expect(here).toEqual({ here: true, address: own.byName, at: [HOME] });
    writeNote(own.home, { saved: here, before: { server: `me@${HOME}`, address: `${HOME}:${ownPort()}` } });
    const again = await own.here({ address: NAME });
    expect({ code: again.code, at: own.note().at }).toEqual({ code: 0, at: [HOME] });
    expect(again.text).not.toContain("where a server of yours is");
  });

  test("leaves the way back to that server open, by its number and by the name, before the name leads here and after that", async () => {
    for (const leadsTo of [SERVER, HOME]) {
      const { s, server, before, ports } = await notYet();
      name.leadsTo = leadsTo;
      const back = await server.order(["y"], { address: SERVER, ports });
      // A phone that heard of this Mac by the name can find it there once the name has come here.
      expect({ leadsTo, code: back.code, calls: s.state.calls }).toEqual({ leadsTo, code: 0, calls: [before, s.byName] });
      expect(back.text).not.toContain("is the address of the relay on this Mac");
      server.server.set({ "as-typed": "", host: SERVER });
      const look = await server.run(installRelay, [undefined], { server: "me@192.0.2.1", address: SERVER, port: s.port });
      expect(look.text).not.toContain("is the address of the relay on this Mac");
    }
    const { s, server } = await notYet();
    const byName = await server.order();
    expect({ code: byName.code, calls: s.state.calls, servers: s.told()?.servers }).toEqual({ code: 0, calls: [s.byName], servers: [{ address: s.byName, since: expect.any(String) }, { address: `[${SERVER}]:${s.port}` }] });
  });
});

describe.skipIf(process.platform === "win32")("the way back to this Mac", () => {
  async function ledAway(port = undefined as number | undefined) {
    name.leadsTo = HOME;
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts(port);
    expect((await server.order(["y"], port === undefined ? {} : { ports: [port] })).code).toBe(0);
    return s;
  }

  test("has the number of the home where its name is that of a server by now", async () => {
    for (const port of [undefined, ownPort()]) {
      const s = await ledAway(port);
      const before = s.state.calls[0] as string;
      const { code, text } = await s.here();
      expect({ code, calls: s.state.calls, relay: s.told()?.relay, note: s.note().address }).toEqual({ code: 0, calls: [`${HOME}:${s.port}`, before], relay: `${HOME}:${s.port}`, note: `${HOME}:${s.port}` });
      expect(text).toContain(`The name ${NAME} is that of a server by now, so your phones are told the number of your home.`);
    }
  });

  test("has it too where phones know that server by its number alone, and the line to it stays", async () => {
    for (const port of [undefined, ownPort()]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      await s.here({ address: NAME });
      const server = s.serverAt();
      await server.starts(port);
      expect((await server.order(["y"], { address: SERVER, ports: [port ?? s.port] })).code).toBe(0);
      const before = `[${SERVER}]:${port ?? s.port}`;
      expect(s.state.calls).toEqual([before, s.byName]);
      name.leadsTo = SERVER;
      const { code, text } = await s.here();
      expect({ code, calls: s.state.calls, note: s.note() }).toEqual({
        code: 0,
        calls: [`${HOME}:${s.port}`, before],
        note: { here: true, address: `${HOME}:${s.port}`, before: { address: before, named: true } },
      });
      expect(text).toContain(`The name ${NAME} is that of a server by now, so your phones are told the number of your home.`);
      expect(text).not.toContain("leads to the relay that your phones know as");
    }
  });

  test("and where the router does not say that, the person has to name it", async () => {
    const s = await ledAway();
    s.said.outer = { kind: "none" };
    const before = { note: s.note(), told: s.told(), calls: s.state.calls };
    const { code, text } = await s.here();
    expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, ...before });
    inOrder(text, `The name ${NAME} is that of a server by now, so no phone finds this Mac by it.`, "Your router did not say", `monad relay install --here --port ${s.port} --address <address>`, "Nothing was changed.");
  });

  test("keeps a name that was never here yet, and that the person named himself: it is still to be led to the home", async () => {
    for (const isDone of [false, true]) {
      // Phones know the server by its number, or by a name of its own.
      for (const named of [undefined, "localhost"]) {
        name.leadsTo = SERVER;
        const s = atHomeWithMac();
        const before = named === undefined ? `[${SERVER}]:${ownPort()}` : `${named}:${ownPort()}`;
        writeNote(s.home, { saved: { address: before, named: true, ...(named && { at: [SERVER] }) } });
        s.state.calls = [before];
        // He goes away at the question for the port, or says that it is open.
        const first = await s.run(installRelay, [isDone ? "" : undefined], { here: true, port: s.port, yes: true, address: NAME });
        expect({ isDone, code: first.code }).toEqual({ isDone, code: isDone ? 0 : 1 });
        const { code, text } = await s.here();
        expect({ isDone, named, code, calls: s.state.calls, relay: s.told()?.relay }).toEqual({ isDone, named, code: 0, calls: [s.byName, before], relay: s.byName });
        expect(text).toContain("Until the name leads there no phone finds this Mac by it.");
        expect(text).not.toContain("is that of a server by now");
      }
    }
  });

  test("keeps the name once that leads to the home again", async () => {
    const s = await ledAway();
    name.leadsTo = HOME;
    const { code, text } = await s.here();
    expect({ code, calls: s.state.calls, relay: s.told()?.relay }).toEqual({ code: 0, calls: [s.byName], relay: s.byName });
    expect(text).not.toContain("is that of a server");
  });
});

describe.skipIf(process.platform === "win32")("a name that still leads to this home", () => {
  const ITS = `${NAME} is the address of the relay on this Mac, and no server's. To renew that one: monad relay install --here\nIf you have led that name to a server, wait until this computer hears of it. That takes as long as whoever keeps the name says, often an hour.\nNothing was changed.\n`;

  test("is taken for no server, also where the home has another number since", async () => {
    for (const isNew of [false, true]) {
      const s = atHomeWithMac();
      await s.here({ address: NAME });
      if (isNew) {
        // The provider gave the home another one, and the name has gone with it.
        name.leadsTo = SERVER;
        s.said.outer = { kind: "public", address: SERVER };
      }
      const before = { note: s.note(), told: s.told(), calls: s.state.calls };
      const server = s.serverAt();
      const bought = await server.order();
      server.server.set({ "as-typed": "", host: SERVER });
      const bySsh = await server.run(installRelay, ["y"], { server: "me@192.0.2.1", address: NAME, port: s.port });
      for (const { code, text } of [bought, bySsh]) {
        expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, ...before });
        expect(text).toContain(ITS);
      }
      expect(server.server.files()).toEqual([]);
    }
  });

  test("is taken for no server also where the phones know this Mac by the number of the home", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    const before = { note: s.note(), told: s.told(), calls: s.state.calls };
    const server = s.serverAt();
    server.server.set({ "as-typed": "" });
    for (const { code, text } of [await server.order(), await server.run(installRelay, ["y"], { server: `me@${NAME}`, port: s.port })]) {
      expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, ...before });
      expect(text).toContain(ITS);
    }
    expect(server.server.files()).toEqual([]);
  });

  test("and where the router does not say where the home is, the person reads that it can be so before the yes", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    name.leadsTo = SERVER;
    s.said.outer = { kind: "none" };
    const server = s.serverAt();
    await server.starts();
    const { code, text } = await server.order();
    expect(code).toBe(0);
    inOrder(text, `${NAME} was the address of the relay on this Mac, and your router does not say whether it still leads to your home. If it does, no server is there, and the relay on this Mac would only lose its name.`, "Go on?");
  });

  test("is taken for no server either where the phones know the home by a number that it has no more", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    name.leadsTo = SERVER;
    s.said.outer = { kind: "public", address: SERVER };
    const before = { note: s.note(), told: s.told(), calls: s.state.calls };
    const server = s.serverAt();
    // The router leads back in, so the relay on this Mac answers at that number.
    await server.starts();
    const { code, text } = await server.order();
    expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, ...before });
    expect(text).toContain(ITS);
  });

  test("is asked of the router where it can be the home's, and a number is not", async () => {
    for (const [address, asked] of [
      [NAME, 1],
      [SERVER, 0],
    ] as const) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      await s.here({ address: HOME });
      s.said.asked = 0;
      // Where the router says nothing there is no doubt either: phones never knew this Mac by that name.
      s.said.outer = { kind: "none" };
      name.leadsTo = SERVER;
      const server = s.serverAt();
      await server.starts();
      const { code, text } = await server.order(["y"], { address });
      expect({ code, asked: s.said.asked }).toEqual({ code: 0, asked });
      expect(text).not.toContain("was the address of the relay on this Mac");
    }
  });

  test("and not where a server is known to be there already", async () => {
    for (const isSsh of [false, true]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      await s.here({ address: NAME });
      s.stops();
      name.leadsTo = SERVER;
      const server = s.serverAt();
      server.server.set({ "as-typed": "" });
      const install = () => (isSsh ? server.run(installRelay, ["y"], { server: `me@${NAME}`, port: s.port }) : server.order());
      if (!isSsh) {
        await server.starts();
      }
      expect((await install()).code).toBe(0);
      const [note, told] = [s.note(), s.told()];
      s.said.asked = 0;
      s.said.outer = { kind: "none" };
      const { code, text } = await install();
      expect({ code, asked: s.said.asked, note: s.note(), told: s.told() }).toEqual({ code: 0, asked: 0, note, told });
      expect(text).not.toContain("was the address of the relay on this Mac");
    }
  });
});
