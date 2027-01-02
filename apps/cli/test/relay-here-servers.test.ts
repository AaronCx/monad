import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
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
  /** What the note has of this Mac. */
  const mac = (address: string) => ({ here: true, address, at: [HOME] });

  test("is the server's then, for monadd and for every command, and what ends the relay here ends no line to that", async () => {
    const s = atHomeWithMac();
    expect((await s.here({ address: NAME })).code).toBe(0);
    expect({ note: s.note(), relay: s.told().relay, calls: s.state.calls }).toEqual({ note: mac(s.byName), relay: s.byName, calls: [s.byName] });

    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    const { code, text } = await server.order();
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { address: s.byName, named: true, at: [SERVER], before: mac(s.byName) }, calls: [s.byName] });
    // monadd reads this and calls the address at the server from then on.
    expect(s.told()).toEqual({ next: s.byName });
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
      told: { next: s.byName },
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
    expect({ code, asked: asked.at(-1), relay: s.told().relay, calls: s.state.calls }).toEqual({ code: 1, asked: "Go on? [y/N] ", relay: s.byName, calls: [s.byName] });
  });

  test("stays this Mac's where monadd gets no line to the server", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    const told = s.told();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    s.silent.is = () => s.told().relay === undefined;
    const { code, text } = await server.order();
    expect({ code, told: s.told(), calls: s.state.calls, here: s.note().here }).toEqual({ code: 1, told, calls: [s.byName], here: true });
    inOrder(text, `monadd gets no line to the relay at ${s.byName}`, "monadd calls the relay on this Mac again, as before.\n", "To try again, run:");
    expect(text).not.toContain("monadd goes on trying");
    // First whose the address is, and then the word to monadd, which looks at that.
    expect(s.then.slice(-2)).toEqual([undefined, s.byName]);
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
    expect({ code, note: s.note(), relay: s.told().relay, calls: s.state.calls }).toEqual({ code: 0, note: { here: true, address: s.byName, at: [HOME], before: server }, relay: s.byName, calls: [s.byName] });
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
    expect({ code, here: s.note().here, before: s.note().before, calls: s.state.calls, relay: s.told().relay }).toEqual({ code: 0, here: true, before: undefined, calls: [s.byName], relay: s.byName });
    expect(text).not.toContain("monadd then calls");
  });

  test("stays the server's where monadd gets no line to this Mac", async () => {
    const s = await onServer();
    s.silent.is = () => s.told()?.relay !== undefined;
    const note = s.note();
    const { code, text } = await s.here({ address: NAME });
    expect({ code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 1, note, told: { next: s.byName }, calls: [s.byName] });
    expect(text).toContain(`monadd calls the relay at ${s.byName} again, as before.\n`);
    expect(text).not.toContain("monadd goes on trying");
  });
});
