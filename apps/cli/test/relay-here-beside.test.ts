import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayHerePath } from "@aaroncx/engine";
import { ownPort } from "../../daemon/test/helpers.ts";
import { installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { writeNote } from "../src/relay-note.ts";
import { ONE_ONLY } from "../src/relay-way.ts";
import { cleanUp } from "./fixtures/relay-around.ts";
import { inOrder } from "./fixtures/relay-here-around.ts";
import { atHomeWithMac, endRelays, HOME, NAME, name, SERVER } from "./fixtures/relay-home-around.ts";

/**
 * This Mac as the relay beside more than one server, and with a monadd from before the second relay (decision record 0023, "When the relay moves" and
 * "The Mac at home as the relay"). One address for both of them: relay-here-servers.test.ts.
 */

setDefaultTimeout(60_000);
afterEach(endRelays);
afterAll(cleanUp);

/** A server that was there before all of it. Nobody asks it here. */
const A = { address: "203.0.113.9:443", named: true } as const;
const ENDS = "monad relay uninstall --here";
const CLOSE = "Then close its port in your router too";

describe.skipIf(process.platform === "win32")("this Mac and two servers", () => {
  /** A server at the name of the person, where the Mac has the number of the home. */
  async function toServer(s: ReturnType<typeof atHomeWithMac>, answers = ["y"]) {
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    return await server.order(answers);
  }
  const byNumber = (s: ReturnType<typeof atHomeWithMac>): string => `${HOME}:${s.port}`;
  const B = (s: ReturnType<typeof atHomeWithMac>) => ({ address: s.byName, named: true, at: [SERVER] });

  test("is the old one between the two, and the first server is the one that goes", async () => {
    const s = atHomeWithMac({ calls: [A.address] });
    writeNote(s.home, { saved: A });
    expect((await s.here({ address: HOME })).code).toBe(0);
    const here = { here: true, address: byNumber(s) };
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: { ...here, before: A }, calls: [here.address, A.address] });

    const { code, text } = await toServer(s);
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...B(s), before: here }, calls: [s.byName, here.address] });
    inOrder(text, `monadd calls the relay at ${here.address} now, and goes on calling it beside this one`, `Once your phones know the new one, end it: ${ENDS}. ${CLOSE}.`, "Your server at 203.0.113.9 is not ended by that", "Go on?", "Your server at 203.0.113.9 still runs");

    const status = (await s.run(relayStatus, [])).text;
    inOrder(status, `The line to the relay at ${s.byName} stands.`, `: ${ENDS}`, "On this Mac the relay runs as the job");
    expect(status).not.toContain("monadd does not call it");
    const end = await s.run(uninstallRelay, ["y"], { here: true });
    expect({ code: end.code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 0, note: B(s), told: undefined, calls: [s.byName] });
  });

  test("is the one that goes where it was the old one, and every command still knows it", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    const here = { here: true, address: byNumber(s) } as const;
    writeNote(s.home, { saved: A, before: here });
    s.state.calls = [A.address, here.address];

    const { code, text } = await toServer(s);
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...B(s), before: A }, calls: [s.byName, A.address] });
    inOrder(text, "The relay on this Mac is not ended by that: it goes on, open to everybody. Nothing calls it any more then, so end it:", "Go on?", `The relay on this Mac still runs too, and nothing calls it any more. End it: ${ENDS}. ${CLOSE}.`);
    inOrder((await s.run(relayStatus, [])).text, "On this Mac the relay runs as the job", `monadd does not call it, so your phones do not come through it. monad relay install --here changes that, and ${ENDS} takes the relay away.`);

    // The way back, and then the way out.
    const back = await s.here();
    expect({ code: back.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...here, before: B(s) }, calls: [here.address, s.byName] });
    expect((await s.run(uninstallRelay, ["y"], { here: true })).code).toBe(0);
    expect({ note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ note: B(s), told: undefined, calls: [s.byName] });
  });

  test("is named too where no phone was told of it yet", async () => {
    const s = atHomeWithMac({ calls: [A.address] });
    writeNote(s.home, { saved: A });
    expect((await s.run(installRelay, [undefined], { here: true, port: s.port, yes: true })).code).toBe(1);
    expect(s.told()).toMatchObject({ next: byNumber(s) });
    const { code, text } = await toServer(s);
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...B(s), before: A }, calls: [s.byName, A.address] });
    inOrder(text, `it goes on, open to everybody. Nothing calls it, so end it: ${ENDS}. ${CLOSE}, if it is open there.`, "Go on?", `The relay on this Mac still runs too, and nothing calls it. End it: ${ENDS}`);
    expect((await s.run(relayStatus, [])).text).toContain(`Your phones are not told of port ${s.port} yet.`);
  });

  test("is known as the old one without the note too", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    rmSync(join(s.home, "relay.json"));
    const { code, text } = await toServer(s);
    expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [s.byName, byNumber(s)] });
    inOrder(text, `Once your phones know the new one, end it: ${ENDS}. ${CLOSE}.`, "Go on?");
    expect(text).not.toContain("is on another server");
    expect((await s.run(uninstallRelay, ["y"], { here: true })).code).toBe(0);
    expect({ calls: s.state.calls, told: s.told() }).toEqual({ calls: [s.byName], told: undefined });
  });

  test("counts a phone that came through the server at the same address for the server, and so the other way round", async () => {
    const s = atHomeWithMac({ calls: [A.address] });
    writeNote(s.home, { saved: A });
    expect((await toServer(s)).code).toBe(0);
    s.came[s.byName] = new Date(Date.now() - 60_000).toISOString();
    name.leadsTo = HOME;
    const tries = "Every phone has heard of the new one. Whether they get to it monadd cannot see from here, so try that first";
    const { code, text } = await s.here({ address: NAME });
    expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [s.byName, A.address] });
    for (const said of [text, (await s.run(relayStatus, [])).text]) {
      inOrder(said, "Pocket has heard of the new relay.\n", tries);
    }
    // Now one comes in by the port of this Mac, which shows that it is open.
    s.came[s.byName] = new Date(Date.now() + 1_000).toISOString();
    inOrder((await s.run(relayStatus, [])).text, "Pocket has heard of the new relay, and last came through it on", "Every phone has heard of the new one, so ");

    await Bun.sleep(1_100);
    name.leadsTo = SERVER;
    const server = s.serverAt();
    expect((await server.order()).code).toBe(0);
    inOrder((await s.run(relayStatus, [])).text, "Pocket has heard of the new relay.\n");
  });

  test("is said to be found no more as the old one where its address is right no more, and nobody is told to make it the present one for that", async () => {
    const AGAIN = "monad relay install --here";
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    expect((await toServer(s)).code).toBe(0);
    expect(s.state.calls).toEqual([s.byName, byNumber(s)]);
    s.said.outer = { kind: "public", address: "198.51.100.7" };
    const byNumberNow = (await s.run(relayStatus, [])).text;
    expect(byNumberNow).toContain(`Your home has another address than before: your router says 198.51.100.7, and phones know this relay as ${byNumber(s)}. So a phone that is out does not find this Mac by that. The present relay is another one, so that matters only to a phone that has not heard of that.\n`);
    expect(byNumberNow).not.toMatch(/finds nobody|has them told the new one/);

    // By a name, which leads to the server by now. The server is known by its number.
    name.leadsTo = HOME;
    const t = atHomeWithMac();
    await t.here({ address: NAME });
    const server = t.serverAt();
    await server.starts();
    expect((await server.order(["y"], { address: SERVER })).code).toBe(0);
    name.leadsTo = SERVER;
    const byName = (await t.run(relayStatus, [])).text;
    expect(byName).toContain(`Your home has the address ${HOME}, as your router says, and the name ${NAME} leads to ${SERVER}. So a phone that is out does not find this Mac by that. The present relay is another one,`);
    expect(byName).not.toMatch(/finds nobody|See what your router's page says/);

    // As the present one it has to be found, and a phone that knows only the old one is at that.
    t.said.outer = { kind: "none" };
    await t.here({ address: HOME });
    t.said.outer = { kind: "public", address: "198.51.100.7" };
    expect((await t.run(relayStatus, [])).text).toContain(`and your phones are told ${byNumber(t)}. So a phone that is out does not find this Mac by that. This has them told the new one: ${AGAIN}\n`);
  });

  test("is called by monadd also where only the note still knows it, and what ends it here ends that line", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    writeNote(s.home, { saved: A, before: { here: true, address: byNumber(s) } });
    s.state.calls = [A.address, byNumber(s)];
    rmSync(relayHerePath({ MONAD_HOME: s.home }));
    // He renews it, and goes away at the question for the port.
    expect((await s.run(installRelay, [undefined], { here: true, port: s.port, yes: true })).code).toBe(1);
    expect(s.told()).toEqual({ relay: byNumber(s), next: byNumber(s) });
    expect((await s.run(relayStatus, [])).text).not.toContain("monadd does not call it");
    const { code, text } = await s.run(uninstallRelay, ["y"], { here: true });
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: A, calls: [A.address] });
    expect(text).toContain(`monadd then calls only the relay at ${A.address}`);
  });

  test("has no address from a note that somebody else can have written, or monadd would call this computer in place of a server", async () => {
    const s = atHomeWithMac();
    const server = `[${SERVER}]:${s.port}`;
    s.state.calls = [server];
    const path = join(s.home, "relay.json");
    writeFileSync(path, JSON.stringify({ here: true, address: server }));
    chmodSync(path, 0o666);
    // The person goes away at the question for the port, as where he only looks what this is.
    const run = s.run(installRelay, [undefined], { here: true, port: s.port, yes: true });
    expect(await run.then(({ text }) => text, (error: Error) => error.message)).toBe(`${path} is writable by other users; run chmod 600 ${path}`);
    expect({ told: s.told(), job: s.mac.job() }).toEqual({ told: undefined, job: undefined });
    // To end what everybody can talk to, nothing in it is needed.
    writeNote(s.home, {});
    await s.here({ address: HOME });
    chmodSync(path, 0o666);
    const { code, text } = await s.run(uninstallRelay, ["y"], { here: true });
    expect({ code, job: s.mac.job(), calls: s.state.calls }).toEqual({ code: 0, job: undefined, calls: [server] });
    expect(text).toContain(`${path} is writable by other users`);
  });

  test("is not known by a file that somebody else can have written, and each command says so and what helps", async () => {
    const s = atHomeWithMac();
    await s.here({ address: HOME });
    const path = relayHerePath({ MONAD_HOME: s.home });
    const why = `${path} is writable by other users; run chmod 600 ${path}.`;
    chmodSync(path, 0o666);
    // The note of the relays has lost it too, as where a server came and went.
    writeNote(s.home, {});
    s.found.here = byNumber(s);
    const status = (await s.run(relayStatus, [])).text;
    inOrder(status, why, "monad relay install --here writes it anew", `it was found on this computer only, and not at ${byNumber(s)}. That can be the relay on this Mac.`, "On this Mac the relay runs as the job");
    expect(status).not.toMatch(/A router can be the reason|are not told of port|monadd does not call it/);

    const renewed = await s.here({ address: HOME });
    expect({ code: renewed.code, told: s.told()?.relay }).toEqual({ code: 0, told: byNumber(s) });
    expect(renewed.text).toContain(why);

    // Nobody knows now whose the address is that monadd calls, so its line is the person's to end.
    chmodSync(path, 0o666);
    writeNote(s.home, {});
    const { code, text } = await s.run(uninstallRelay, ["y"], { here: true });
    expect({ code, job: s.mac.job(), calls: s.state.calls }).toEqual({ code: 0, job: undefined, calls: [byNumber(s)] });
    inOrder(text, "The relay on this Mac has ended", why, `monadd goes on calling the relay at ${byNumber(s)}. If that was the one on this Mac, this ends the line to it: monad device unexpose --relay ${byNumber(s)}`);

    // Also such a file alone is taken away, or status would speak of it for good.
    writeFileSync(path, "{}");
    expect((await s.run(relayStatus, [])).text).toContain(`${path} is not what monad relay install --here wrote.`);
    expect({ code: (await s.run(uninstallRelay, ["y"], { here: true })).code, isThere: existsSync(path) }).toEqual({ code: 0, isThere: false });
  });

  test("has no line that is the person's to end where monad knows whose each one is", async () => {
    // Of a job that no phone was told of nothing is left, and the server at its port is in the note.
    for (const isKnown of [true, false]) {
      const s = atHomeWithMac();
      const server = `[${SERVER}]:${s.port}`;
      s.state.calls = [server];
      writeNote(s.home, { saved: { address: server, named: true } });
      await s.run(installRelay, [undefined], { here: true, port: s.port, yes: true, address: HOME });
      if (!isKnown) {
        rmSync(relayHerePath({ MONAD_HOME: s.home }));
      }
      const { code, text } = await s.run(uninstallRelay, ["y"], { here: true });
      expect({ isKnown, code, calls: s.state.calls }).toEqual({ isKnown, code: 0, calls: [server] });
      expect(text).not.toContain("monadd goes on calling");
    }
  });

  test("leaves the note once a server took its address and an older one stays beside that, and is still one that the phones were told of", async () => {
    const s = atHomeWithMac({ calls: [A.address] });
    writeNote(s.home, { saved: A });
    expect((await s.here({ address: NAME })).code).toBe(0);
    expect((await toServer(s)).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: { ...B(s), before: A }, calls: [s.byName, A.address] });
    const { text } = await s.run(relayStatus, []);
    inOrder(text, "On this Mac the relay runs as the job", "monadd does not call it, so your phones do not come through it.");
    expect(text).not.toMatch(/are not told of port|When it is open|Open one port/);
    const end = await s.run(uninstallRelay, ["y"], { here: true });
    expect({ code: end.code, note: s.note(), told: s.told(), calls: s.state.calls }).toEqual({ code: 0, note: { ...B(s), before: A }, told: undefined, calls: [s.byName, A.address] });
  });

  test("is known beside a server at the same port, which monadd never takes for it", async () => {
    // Told of by its number, and not told of yet: in both the name is the server's.
    for (const isTold of [true, false]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      await s.run(installRelay, [isTold ? "" : undefined], { here: true, port: s.port, yes: true, address: isTold ? HOME : NAME });
      const before = s.told();
      expect((await toServer(s)).code).toBe(0);
      expect(s.told()).toEqual({ ...before, servers: [{ address: s.byName }] });
    }
  });

  test("is told from every server at its port, in whatever order they came and by whatever address they are called", async () => {
    const isTold = (s: ReturnType<typeof atHomeWithMac>) => s.told()?.servers?.map(({ address }: { address: string }) => address);
    // A server took its address, and was named by its number after that.
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    expect((await toServer(s)).code).toBe(0);
    const number = `[${SERVER}]:${s.port}`;
    expect((await s.serverAt().order(["y"], { address: SERVER })).code).toBe(0);
    expect({ told: isTold(s), calls: s.state.calls }).toEqual({ told: [number, s.byName], calls: [number] });
    // So it is with a second one, and the first is known as before, for as long as anything here knows it.
    const other = `[2001:db8::9]:${s.port}`;
    writeNote(s.home, { saved: { address: other, named: true } });
    s.state.calls = [other];
    expect((await s.serverAt().order(["y"], { address: SERVER })).code).toBe(0);
    expect({ told: isTold(s), calls: s.state.calls }).toEqual({ told: [other, number, s.byName], calls: [number, other] });

    // And one that was there before this Mac, also where the person went away at the question for the port, or is at another port later.
    for (const answer of [undefined, ""]) {
      name.leadsTo = HOME;
      const t = atHomeWithMac();
      const first = `[2001:db8::9]:${t.port}`;
      writeNote(t.home, { saved: { address: first, named: true }, before: A });
      t.state.calls = [first, A.address];
      const { code } = await t.run(installRelay, [answer], { here: true, port: t.port, yes: true, address: HOME });
      const at = byNumber(t);
      expect({ code, told: t.told() }).toEqual({ code: answer === undefined ? 1 : 0, told: { ...(answer === undefined ? { next: at } : { relay: at, openedAt: expect.any(String) }), servers: [{ address: first }] } });
    }

    // And one that somebody ordered, where the command was ended before that was noted.
    const t = atHomeWithMac();
    const ordered = { host: "2001:db8::9", ports: [443, t.port] };
    writeNote(t.home, { ordered });
    t.state.calls = [`[2001:db8::9]:${t.port}`];
    expect((await t.here({ address: HOME })).code).toBe(0);
    expect(isTold(t)).toEqual([`[2001:db8::9]:${t.port}`]);
  });

  test("is the present one too where somebody asks how a server stands", async () => {
    const s = atHomeWithMac();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    server.server.set({ "as-typed": "" });
    const target = `me@${NAME}`;
    expect((await server.run(installRelay, ["y"], { server: target, port: ownPort() })).code).toBe(0);
    expect((await s.here({ address: HOME })).code).toBe(0);
    const { code, text } = await server.run(relayStatus, [], { server: target });
    expect({ code, isSaid: text.includes(`At ${target} (`) }).toEqual({ code: 0, isSaid: true });
    s.silent.is = (address) => address === byNumber(s);
    expect((await server.run(relayStatus, [], { server: target })).code).toBe(1);
  });

  test("is no server that somebody ordered by the name of his home", async () => {
    const s = atHomeWithMac();
    // The name did not lead to the server yet, and nobody answers at home.
    expect((await s.serverAt().order(["y"])).code).toBe(1);
    const ordered = { host: NAME, ports: [s.port], at: [HOME] };
    expect(s.note()).toEqual({ ordered });
    expect((await s.here({ address: NAME })).code).toBe(0);
    expect(s.note()).toEqual({ here: true, address: s.byName, at: [HOME], ordered });
    expect((await s.run(relayStatus, [])).text).toContain(`The relay of the server that you ordered, ${NAME}, `);
    // To forget it takes nothing from this Mac.
    const gone = await s.run(uninstallRelay, ["y"], { server: NAME, gone: true });
    expect({ code: gone.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { here: true, address: s.byName, at: [HOME] }, calls: [s.byName] });
  });

  test("is on no server, so no word about an old one leaves that open", async () => {
    // By the name of the home, and the note does not say where that led. By ssh, as an order, and an order that is silent at an address of its own.
    for (const old of ["ssh", "order", "silent"]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac();
      const before = old === "silent" ? A : { ...(old === "ssh" && { server: `me@${NAME}` }), address: s.byName, named: true as const };
      s.silent.is = (address) => address === A.address;
      writeNote(s.home, { saved: before });
      s.state.calls = [before.address];
      const server = s.serverAt();
      server.server.set({ "as-typed": "", host: SERVER });
      const { code, text } = await s.here({ address: NAME });
      expect({ old, code, note: s.note() }).toEqual({ old, code: 0, note: { here: true, address: s.byName, at: [HOME], before } });
      const status = (await s.run(relayStatus, [])).text;
      const which = (await s.run(uninstallRelay, [])).text;
      for (const said of [text, status, which]) {
        expect(said).toContain(old === "ssh" ? `monad relay uninstall me@${NAME}` : "at the provider, unless another computer of yours uses it");
        expect(said).not.toMatch(/the new relay is on it|the new one is on that server/);
      }
      if (old === "ssh") {
        name.leadsTo = SERVER;
        const off = (await server.run(uninstallRelay, ["n"], { server: `me@${NAME}` })).text;
        expect(off).toContain(`There is no relay at me@${NAME}.`);
        expect(off).not.toContain("monad cannot tell whether that is the relay at");
      }
    }
  });

  test("but another relay that monadd calls can be on the server of the old one, which only got another address, so that is said", async () => {
    // Nobody is there. The present one is asked from here, so it is on this computer.
    const X = `[${SERVER}]:${ownPort()}`;
    const onX = `at the provider, unless the relay at ${X} is on it, because it only got another address, or another computer of yours uses it`;
    // Somebody named that one by hand, which the note does not know. The old one is silent, and monadd calls this Mac beside the other one, or the old one.
    for (const isNoted of [true, false]) {
      const s = atHomeWithMac();
      await s.here({ address: HOME });
      const here = { here: true, address: byNumber(s) } as const;
      writeNote(s.home, { saved: here, before: A });
      s.state.calls = [X, isNoted ? here.address : A.address];
      s.silent.is = (address) => address === A.address;
      expect((await s.run(relayStatus, [])).text).toContain(onX);
      expect((await s.run(uninstallRelay, [])).text).toContain(`To end the old one, at ${A.address}: delete its server ${onX}, and then run: monad relay uninstall 203.0.113.9 --gone`);
      // With ssh its relay is taken off it, and where it was the note does not say.
      writeNote(s.home, { saved: here, before: { server: `me@${NAME}`, address: `${NAME}:443`, named: true } });
      s.state.calls = [X, here.address];
      expect((await s.run(relayStatus, [])).text).toContain(`This takes it off its server, unless the relay at ${X} is on that server too: monad relay uninstall me@${NAME}`);
    }
    // The note has one server twice, and monadd goes on calling it by the later address when this Mac becomes the relay.
    const s = atHomeWithMac({ calls: [X, A.address] });
    writeNote(s.home, { saved: { address: X, named: true }, before: A });
    s.silent.is = (address) => address === A.address;
    const { code, text } = await s.here({ address: HOME });
    expect({ code, calls: s.state.calls }).toEqual({ code: 0, calls: [byNumber(s), X] });
    inOrder(text, "If your server at 203.0.113.9 still runs", `so delete it ${onX}`, "Starting the relay.", `Delete it ${onX}`);
  });

  test("is said to run here once the server that took its address is gone", async () => {
    const s = atHomeWithMac();
    await s.here({ address: NAME });
    expect((await toServer(s)).code).toBe(0);
    expect((await s.run(uninstallRelay, ["y"], { server: SERVER, gone: true })).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: { here: true, address: s.byName, at: [HOME] }, calls: [] });
    const { code, text } = await s.run(relayStatus, []);
    expect(code).toBe(0);
    inOrder(text, "monadd calls no relay.", "On this Mac the relay runs as the job", "monadd does not call it");
    expect(text).not.toContain("From this computer");
    // With the number of the home it is the relay again, and the name is no server's any more: led home it is one way more to this Mac.
    expect(s.told()?.servers).toEqual([{ address: s.byName, since: expect.any(String) }]);
    expect((await s.here({ address: HOME })).code).toBe(0);
    expect({ relay: s.told()?.relay, servers: s.told()?.servers }).toEqual({ relay: byNumber(s), servers: undefined });
  });
});

describe.skipIf(process.platform === "win32")("a monadd that can call one relay only, with this Mac and a server", () => {
  test("leaves everything as it was while a phone is paired, in both directions", async () => {
    const s = atHomeWithMac({ isOlder: true });
    expect((await s.here({ address: HOME })).code).toBe(0);
    const before = () => JSON.stringify({ note: s.note(), told: s.told(), calls: s.state.calls });
    const first = before();
    name.leadsTo = SERVER;
    const server = s.serverAt();
    await server.starts();
    const away = await server.order();
    expect({ code: away.code, text: away.text.endsWith(`${ONE_ONLY}\nNothing was changed.\n`), now: before() }).toEqual({ code: 1, text: true, now: first });

    const other = atHomeWithMac({ calls: [A.address], isOlder: true });
    writeNote(other.home, { saved: A });
    const here = await other.here({ address: HOME });
    expect({ code: here.code, text: here.text.endsWith(`${ONE_ONLY}\nNothing was changed.\n`), note: other.note(), told: other.told(), job: other.mac.job(), calls: other.state.calls }).toEqual({
      code: 1,
      text: true,
      note: A,
      told: undefined,
      job: undefined,
      calls: [A.address],
    });
  });

  test("lets go of the one before where both have one address: it keeps a line that stands, and knows nothing of whose the address is", async () => {
    for (const isOlder of [true, false]) {
      name.leadsTo = HOME;
      const s = atHomeWithMac({ isOlder });
      await s.here({ address: NAME });
      name.leadsTo = SERVER;
      const server = s.serverAt();
      await server.starts();
      // What it takes: one with a word about another relay is none for it.
      const taken = () => s.words.splice(0).flatMap(({ relay, beside }) => (isOlder && beside ? [] : [relay]));
      taken();
      const there = await server.order();
      expect({ isOlder, code: there.code, calls: s.state.calls, taken: taken() }).toEqual({ isOlder, code: 0, calls: [s.byName], taken: isOlder ? [null, s.byName] : [s.byName] });
      name.leadsTo = HOME;
      const back = await s.here({ address: NAME });
      expect({ isOlder, code: back.code, calls: s.state.calls, taken: taken() }).toEqual({ isOlder, code: 0, calls: [s.byName], taken: isOlder ? [null, s.byName] : [s.byName] });
      // The same one again is no other one.
      await s.here({ address: NAME });
      expect(taken()).toEqual([s.byName]);
    }
  });

  test("goes from the one to the other where no phone is paired, and where both have one address", async () => {
    for (const [phones, address] of [
      [0, HOME],
      [0, NAME],
      [1, NAME],
    ] as const) {
      name.leadsTo = HOME;
      const s = atHomeWithMac({ isOlder: true, phones });
      expect((await s.here({ address })).code).toBe(0);
      name.leadsTo = SERVER;
      const server = s.serverAt();
      await server.starts();
      expect({ code: (await server.order()).code, calls: s.state.calls, note: s.note().address }).toEqual({ code: 0, calls: [s.byName], note: s.byName });
      name.leadsTo = HOME;
      const back = await s.here({ address });
      expect({ code: back.code, calls: s.state.calls, here: s.note().here, relay: s.told()?.relay }).toEqual({ code: 0, calls: [`${address}:${s.port}`], here: true, relay: `${address}:${s.port}` });
      expect((await s.run(uninstallRelay, ["y"], { here: true })).code).toBe(0);
      expect({ calls: s.state.calls, told: s.told(), note: existsSync(join(s.home, "relay.json")) && s.note().address }).toEqual({ calls: [], told: undefined, note: s.byName });
    }
  });
});
