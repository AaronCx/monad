import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys } from "@aaroncx/engine";
import { relayName } from "@aaroncx/protocol";
import type { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { placeText } from "../src/relay-ask.ts";
import { installRelay, type RelayFlags, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { type OrderFlags, orderRelay } from "../src/relay-order.ts";
import { pastedScript } from "../src/relay-paste.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, nothing, scripted } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { computer, endDaemons, TARGETS } from "./fixtures/relay-phones.ts";

/**
 * A server that was ordered (decision record 0023, "A server without ssh") while monadd calls a relay already ("When the relay moves"): it becomes
 * the new one beside the old one by the same rules as with ssh, and each of the two can have come either way. Against a real monadd in test mode,
 * with phones that know only the relay that they heard of, and made-up servers whose relays are real ones.
 */

setDefaultTimeout(60_000);

/** Three places that are this computer, and that nobody takes for one: what is ordered is told apart by its host. */
const [ONE, TWO, THREE] = ["127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;
const hasIPv6 = (await lookup("localhost", { all: true }).catch(() => [])).some(({ family }) => family === 6);
const [A] = TARGETS;
const MENU = "1, 2 or 3? ";
const ADDRESS = "The address, such as 203.0.113.5: ";
const GO_ON = "Go on? [y/N] ";
const GO_ON_WITH_IT = "Go on with it? [Y/n] ";
const STRANDED = "Away from home and without Tailscale, such a phone does not find this computer until it was at home or in Tailscale once.";

afterEach(endDaemons);
afterAll(cleanUp);

/** A computer with these phones and a monadd of its own, whose person orders servers and has some with ssh. */
async function atHome(...names: string[]) {
  const s = await computer(...names);
  const bought = (host: string) => {
    const one = around(s.control, { home: s.home });
    one.server.set({ host });
    const port = ownPort();
    /** The server starts for the first time. Its script lets in this computer, or the one with the other name. */
    const starts = async (name = s.name): Promise<void> => {
      expect((await one.server.start(pastedScript([port], [name]))).code).toBe(0);
    };
    const deps = (terminal: FakeTerminal) => ({ ...one.deps(terminal), isPublic: () => true });
    const order = async (answers: Typed[], flags: Partial<OrderFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      const code = await orderRelay({ ...deps(terminal), order: { forMs: 20_000, pauseMs: 20, wordMs: 60_000 } }, { ports: [port], allow: [], yes: false, ...flags }, async () => 7);
      return { code, text: terminal.output, asked: terminal.questions };
    };
    const run = async (command: typeof installRelay, answers: Typed[] = ["y"], flags: Partial<RelayFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await command(deps(terminal), { ...nothing, ...flags }), text: terminal.output };
    };
    /** By way of the whole conversation: an account, the script, and then the address of what was ordered. */
    const whole = async () =>
      await order([
        "2",
        "1",
        async () => {
          await starts();
          return host;
        },
      ]);
    return { ...one, host, port, address: placeText(host, port), starts, order, run, whole };
  };
  const path = join(s.home, "relay.json");
  return { ...s, bought, note: () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined) };
}

/** Has monad put the relay on a server by ssh, and phones are told that it is at the third place. */
async function atThird(one: ReturnType<Awaited<ReturnType<typeof computer>>["serverAt"]>): Promise<number> {
  one.server.set({ host: THREE });
  return await installRelay({ ...one.deps(new FakeTerminal()), isPublic: () => true }, { ...nothing, server: one.target, address: THREE, port: one.port, yes: true });
}

type Bought = ReturnType<Awaited<ReturnType<typeof atHome>>["bought"]>;
/** What the note has of a server that was ordered. */
const byOrder = ({ address }: Bought) => ({ address, named: true });

describe.skipIf(process.platform === "win32" || !hasIPv6)("the order of a server while a relay is called", () => {
  test("says before it costs anything that both will be called, and ends with two: the old one is on a server with ssh, and uninstall takes it off there", async () => {
    const s = await atHome("Pocket", "Pad");
    const a = s.serverAt(A);
    expect((await a.install()).code).toBe(0);
    for (const phone of s.phones) {
      await s.asks(phone, a.port);
    }
    const b = s.bought(TWO);
    const { code, text, asked } = await b.whole();
    // What he read before the order is still so, so nobody asks him a second time.
    expect({ code, asked, places: await s.places() }).toEqual({ code: 0, asked: [MENU, MENU, ADDRESS], places: [b.address, a.address] });
    expect(s.note()).toEqual({ ...byOrder(b), before: s.noted(a) });
    const [before = "", end = ""] = text.split("  1. Open an account at a provider");
    const says = `
monadd calls the relay at ${a.address} now, and goes on calling it beside this one until you end that, because a phone that is out may know only that one. A phone that comes through either of them hears of both, this one first. The app keeps only the first.
For as long as that lasts, whoever runs the old relay goes on seeing`;
    expect(before).toContain(says);
    expect(before).toContain(`also when nobody uses it. Once your phones know the new one: monad relay uninstall ${A}\n`);
    expect(text.split(says)).toHaveLength(2);
    expect(text).not.toContain("will not any more");
    expect(end).toContain(`\nThe line to the relay at ${b.address} stands.\nThe line to the old relay at ${a.address} stands too.\n`);
    expect(end).toContain("  1. Open monad on the phone, wherever it is. If it was open there already, leave it and open it again. monad device list says here when it has heard of the new relay.\n");
    expect(end).toContain(`To go back, run monad relay install ${A}. Then open monad on the phone once at home,`);
    expect(end).toContain("\nPocket has not heard of the new relay yet. It last came through the old one, on ");
    expect(end).toContain(`Once each of them has, this ends the line to the old one: monad relay uninstall ${A}\n`);

    const [pocket] = s.phones as [TestPhone];
    expect(await s.asks(pocket, a.port)).toEqual([b.port, a.port]);
    await s.asks(pocket, b.port);
    const status = await b.run(relayStatus, []);
    expect(status.code).toBe(0);
    expect(status.text).toContain(`\nThe line to the relay at ${b.address} stands.\nThe line to the old relay at ${a.address} stands too.\n`);
    expect(status.text).toMatch(/\nPocket has heard of the new relay, and last came through it on [^\n]+\nPad has not heard of the new relay yet\./);
    expect(status.text).toContain(`\nmonad never signed in to your server at ${TWO}, because its relay came there by the start script in the order.`);

    // To say which one is a must, and how each is ended.
    expect(await b.run(uninstallRelay, [])).toEqual({
      code: 1,
      text: `monad relay uninstall needs the server, because there are two. Nothing was changed.
To end the old one, at ${a.address}: monad relay uninstall ${A}
To end the present one, at ${b.address}: delete its server at the provider, unless another computer of yours uses it, and then run: monad relay uninstall ${TWO} --gone
monad relay status says whether a phone still needs the old one.
`,
    });
    const off = await a.run(uninstallRelay);
    expect({ code: off.code, places: await s.places(), note: s.note(), files: a.server.files() }).toEqual({ code: 0, places: [b.address, undefined], note: byOrder(b), files: [] });
    expect(off.text).toContain(`\nmonadd then calls only the relay at ${b.address}.\nPad has not heard of the relay at ${b.address} yet. ${STRANDED}\n`);
  });

  test("that was ordered too: the old one is ended at its provider and with --gone, each of the two can be, and nobody calls ssh", async () => {
    const s = await atHome("Pocket");
    const [pocket] = s.phones as [TestPhone];
    const [a, b] = [s.bought(ONE), s.bought(TWO)];
    expect((await a.whole()).code).toBe(0);
    await s.asks(pocket, a.port);
    const { code, text } = await b.whole();
    expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [b.address, a.address], note: { ...byOrder(b), before: byOrder(a) } });
    const [before = "", end = ""] = text.split("  1. Open an account at a provider");
    expect(before).toContain(`\nYour server at ${ONE} is not ended by that: it goes on, and costs what it costs. Once your phones know the new one, delete it at the provider, unless another computer of yours uses it. Then this computer forgets it with: monad relay uninstall ${ONE} --gone\n`);
    expect(end).toContain(`Once each of them has, delete the server of the old one at the provider, unless another computer of yours uses it, and then this ends the line to it: monad relay uninstall ${ONE} --gone\n`);
    // Once is enough, and there it says also when.
    expect(end.split(`monad relay uninstall ${ONE} --gone`)).toHaveLength(2);
    expect(end).toContain(`To go back, run monad relay install --address ${ONE}. Then open monad on the phone once at home,`);

    // That way back: the two change places, and neither line ends.
    const back = await a.order(["y"], { address: ONE });
    expect({ code: back.code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [a.address, b.address], note: { ...byOrder(a), before: byOrder(b) } });
    expect(back.text.split(GO_ON)[0]).toContain(`\nmonadd calls the relay at ${b.address} now, and goes on calling it beside this one until you end that,`);

    expect(await b.run(uninstallRelay, [], { gone: true })).toEqual({
      code: 1,
      text: `This computer has a note of two servers, so name the one that is gone. Nothing was changed.
For the one with the relay at ${a.address}: monad relay uninstall ${ONE} --gone
For the one from before, with the relay at ${b.address}: monad relay uninstall ${TWO} --gone
`,
    });
    // The old one first, and after one more order the new one.
    expect(await b.run(uninstallRelay, ["y"], { server: TWO, gone: true })).toEqual({
      code: 0,
      text: `This computer forgets ${TWO}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.
monadd then calls only the relay at ${a.address}.
${GO_ON}
monadd calls only the relay at ${a.address} now.
The line to the relay at ${a.address} stands.
`,
    });
    expect({ places: await s.places(), note: s.note() }).toEqual({ places: [a.address, undefined], note: byOrder(a) });
    expect((await b.order(["3", TWO, "y"])).code).toBe(0);
    await s.asks(pocket, a.port);
    const off = await b.run(uninstallRelay, ["y"], { server: TWO, gone: true });
    expect({ code: off.code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [a.address, undefined], note: byOrder(a) });
    expect(off.text).toContain(`\nmonadd then calls only the relay at ${a.address}, the one from before, which is the present one again.\nThe relay that Pocket has heard of last is another one than that at ${a.address}. ${STRANDED}\n`);
    expect({ a: a.sshCalls(), b: b.sshCalls() }).toEqual({ a: [], b: [] });
  });

  test("the other way round: a server with ssh beside the one that was ordered, which is then the old one", async () => {
    const s = await atHome("Pocket");
    const b = s.bought(TWO);
    expect((await b.whole()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, b.port);
    const a = s.serverAt(A);
    const { code, text } = await a.install();
    expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [a.address, b.address], note: { ...s.noted(a), before: byOrder(b) } });
    const [plan = "", end = ""] = text.split(GO_ON);
    expect(plan).toContain(`\nYour server at ${TWO} is not ended by that: it goes on, and costs what it costs. Once your phones know the new one, delete it at the provider, unless another computer of yours uses it. Then this computer forgets it with: monad relay uninstall ${TWO} --gone\n`);
    expect(end).toContain(`delete the server of the old one at the provider, unless another computer of yours uses it, and then this ends the line to it: monad relay uninstall ${TWO} --gone\n`);
    const off = await a.run(uninstallRelay);
    expect({ code: off.code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [b.address, undefined], note: byOrder(b) });
  });

  test("as the third one it takes the place of the oldest, and who has heard only of that is named before the order", async () => {
    const s = await atHome("Pocket", "Pad");
    const a = s.serverAt(A);
    expect(await atThird(a)).toBe(0);
    for (const phone of s.phones) {
      await s.asks(phone, a.port);
    }
    const [b, c] = [s.bought(ONE), s.bought(TWO)];
    expect((await b.whole()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    const oldest = placeText(THREE, a.port);
    expect(await s.places()).toEqual([b.address, oldest]);

    const { code, text } = await c.whole();
    expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [c.address, b.address], note: { ...byOrder(c), before: byOrder(b) } });
    const [before = "", end = ""] = text.split("  1. Open an account at a provider");
    expect(before).toContain(`\nmonadd calls the relay at ${b.address} now, and goes on calling it beside this one until you end that,`);
    expect(before).toContain(`
It calls the one from before that too, at ${oldest}, and will not any more. Pad has not heard of the relay at ${b.address} yet. ${STRANDED}
Your server at ${ONE} is not ended by that: it goes on, and costs what it costs. Once your phones know the new one, delete it at the provider, unless another computer of yours uses it. Then this computer forgets it with: monad relay uninstall ${ONE} --gone
What monad put on ${A} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. Nothing calls it any more then, so take it off: monad relay uninstall ${A}
`);
    expect(end).toContain(`\nWhat monad put on ${A} is still there too, and nothing calls it any more. Take it off: monad relay uninstall ${A}\n`);
    // Pad comes through neither of the two that are called now, and nobody is to wait for it.
    expect(end).toContain("  1. Open monad on the phone, wherever it is, and on Pad at home or with Tailscale on. If it was open there already,");
    expect(end).toContain("\nPad has not heard of the new relay yet, as far as monadd knows.\n");
    const hears = "\nA phone that knows one of the two hears of it the next time that somebody opens monad on it, wherever it is. One that knows neither does so only at home or with Tailscale on, and monadd does not know whether Pad has heard of either. Once every phone has heard of the new one, delete the server of the old one";
    expect(end).toContain(hears);
    // Of three servers by now each sentence says which one it is about.
    expect(end).toContain(`\nmonad never signed in to your server at ${TWO}, so it can look at nothing there and change nothing. To end the relay there one day, delete that server at the provider, and then run monad relay uninstall ${TWO} --gone here.\n`);
    expect(await s.list()).toContain(hears);
    expect((await c.run(relayStatus, [])).text).toContain(hears);
    expect(await s.asks(s.phones[0] as TestPhone, b.port)).toEqual([c.port, b.port]);
  });

  test("as the third one it takes the place of the present one where only the old one answers, which is the one that the phones come through", async () => {
    const s = await atHome("Pocket", "Pad");
    const a = s.serverAt(A);
    expect(await atThird(a)).toBe(0);
    for (const phone of s.phones) {
      await s.asks(phone, a.port);
    }
    const [b, c] = [s.bought(ONE), s.bought(TWO)];
    expect((await b.whole()).code).toBe(0);
    const [pocket, pad] = s.phones as [TestPhone, TestPhone];
    await s.asks(pocket, a.port);
    await b.server.remove();
    await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
    const old = placeText(THREE, a.port);
    const { code, text } = await c.whole();
    expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [c.address, old], note: { ...byOrder(c), before: { server: A, address: old, named: true } } });
    const [before = ""] = text.split("  1. Open an account at a provider");
    expect(before).toContain(`\nmonadd calls the relay at ${old} now, and goes on calling it beside this one until you end that,`);
    expect(before).toContain(`\nIt calls the one at ${b.address} too, which does not answer, and will not any more. The relay that Pocket has heard of last is another one than that at ${old}. ${STRANDED}\n`);
    expect(before).toContain(`Once your phones know the new one: monad relay uninstall ${A}\n`);
    // Who knows only the old one is not lost.
    expect(await s.asks(pad, a.port)).toEqual([c.port, a.port]);
  });

  test("whose server was deleted already: nobody is promised to be found through it, and --gone is all that is left", async () => {
    const s = await atHome("Pocket");
    const [a, b] = [s.bought(ONE), s.bought(TWO)];
    expect((await a.whole()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    await a.server.remove();
    await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
    const { code, text } = await b.whole();
    expect({ code, places: await s.places() }).toEqual({ code: 0, places: [b.address, a.address] });
    expect(text.split("  1. Open an account at a provider")[0]).toContain(
      `\nmonadd calls the relay at ${a.address} now, and that one does not answer. monadd goes on calling it beside this one until you end that, in case it comes back.`,
    );
    const unless = "unless the new relay is on it, because it only got another address, or another computer of yours uses it.";
    expect(text).toContain(`\nIf your server at ${ONE} still runs, it costs what it costs. Once your phones know the new one, delete it at the provider, ${unless} Then this computer forgets it with: monad relay uninstall ${ONE} --gone\n`);
    expect(text).toContain("  1. Open monad on the phone, at home or with Tailscale on. If it was open there already,");
    expect(text).toContain(`If the old one is gone for good, this ends the line to the old one: monad relay uninstall ${ONE} --gone
If the server of the old one still runs, it costs what it costs. Once every phone has heard of the new one, delete it at the provider, ${unless} Then run: monad relay uninstall ${ONE} --gone\n`);
    for (const wrong of ["wherever it is", "hears of both", "To go back", "delete the server of the old one", "it goes on, and", "goes on seeing"]) {
      expect({ wrong, said: text.includes(wrong) }).toEqual({ wrong, said: false });
    }
    // The line to it can have been ended by hand too, and then monadd says nothing of it.
    expect((await s.control.setRelay(b.address, { before: null, calls: [b.address, a.address] })).ok).toBe(true);
    const third = await s.bought(THREE).order(["n"], { address: THREE });
    expect(third.text).toContain(`\nIf your server at ${ONE} still runs, it costs what it costs. This computer calls its relay no more then, so delete it at the provider, ${unless}\n`);
    expect((await a.run(uninstallRelay, ["y"], { server: ONE, gone: true })).code).toBe(0);
    expect({ places: await s.places(), note: s.note() }).toEqual({ places: [b.address, undefined], note: byOrder(b) });
  });

  test("that is the same one at another address: nobody is told to delete it without that condition, and its old address can be forgotten", async () => {
    const s = await atHome("Pocket");
    const b = s.bought(TWO);
    await b.starts();
    const old = "127.0.0.1:1";
    writeFileSync(join(s.home, "relay.json"), JSON.stringify({ address: old, named: true }));
    expect((await s.control.setRelay(old)).ok).toBe(true);
    const { code, text } = await b.order(["y"], { address: TWO });
    expect({ code, places: await s.places() }).toEqual({ code: 0, places: [b.address, old] });
    await s.asks(s.phones[0] as TestPhone, b.port);
    const list = await s.list();
    expect(list).toEndWith(`
Every phone has heard of the new one, so this ends the line to the old one: monad relay uninstall ${ONE} --gone
If the server of the old one still runs, it costs what it costs. Delete it at the provider, unless the new relay is on it, because it only got another address, or another computer of yours uses it.
`);
    for (const line of `${text}${list}`.split("\n").filter((each) => /delete/i.test(each) && !each.includes("To end the relay"))) {
      expect(line).toContain("unless the new relay is on it, because it only got another address,");
    }
    expect((await b.run(uninstallRelay, ["y"], { server: ONE, gone: true })).code).toBe(0);
    expect({ places: await s.places(), note: s.note() }).toEqual({ places: [b.address, undefined], note: byOrder(b) });
  });
});

describe.skipIf(process.platform === "win32" || !hasIPv6)("between the question and the relay's first answer", () => {
  /** A relay by ssh that the phone has heard of, and a server that was ordered and has not started yet. */
  async function waiting() {
    const s = await atHome("Pocket");
    const a = s.serverAt(A);
    expect((await a.install()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    return { ...s, a, b: s.bought(TWO) };
  }

  test("what somebody ended stays ended: monadd is told nothing, and the same again goes on with the order", async () => {
    const { a, b, control, places, note, noted } = await waiting();
    let later: Promise<void> | undefined;
    const { code, text } = await b.order([
      "3",
      TWO,
      async () => {
        later = (async () => {
          await waitFor(() => note()?.ordered !== undefined, "the note of the order");
          expect((await control.setRelay(null)).ok).toBe(true);
          await b.starts();
        })();
        return "y";
      },
    ]);
    await later;
    expect({ code, places: await places(), note: note() }).toEqual({ code: 1, places: [undefined, undefined], note: { ...noted(a), ordered: { host: TWO, ports: [b.port] } } });
    expect(text).toEndWith(`\nA relay answers at port ${b.port}. Now monadd calls it.\nthe relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again.\n`);
    const again = await b.order([""]);
    expect({ code: again.code, asked: again.asked, places: await places() }).toEqual({ code: 0, asked: [`You ordered a server, ${TWO}, whose relay monadd does not call yet. ${GO_ON_WITH_IT}`], places: [b.address, undefined] });
    expect(note()).toEqual({ ...byOrder(b), before: noted(a) });
    // The line to the other one ended, and not what is on its server.
    expect(again.text).toContain(`\nWhat monad put on ${A} is still there, if that server is, and nothing calls it any more. Take it off: monad relay uninstall ${A}\n`);
  });

  test("what is something else once the address is there is read and asked anew", async () => {
    const { a, b, ways, places } = await waiting();
    const { code, text, asked } = await b.order([
      "2",
      "1",
      async () => {
        // It took hours, and the old server was switched off meanwhile.
        await a.server.remove();
        await waitFor(async () => (await ways()).relay?.state === "unreachable", "the end of the line");
        return TWO;
      },
      "n",
    ]);
    expect({ code, asked, places: await places() }).toEqual({ code: 1, asked: [MENU, MENU, ADDRESS, GO_ON], places: [a.address, undefined] });
    const [before = "", behind = ""] = text.split(ADDRESS);
    expect(before).toContain(`\nmonadd calls the relay at ${a.address} now, and goes on calling it beside this one until you end that,`);
    expect(behind).toStartWith(`\nmonadd calls the relay at ${a.address} now, and that one does not answer. `);
  });

  test("who goes on with an order reads first what becomes of the relay that came meanwhile, and then only a yes changes that", async () => {
    const { a, b, places, note } = await waiting();
    const both = { ...note(), ordered: { host: TWO, ports: [b.port] } };
    writeFileSync(join(a.home, "relay.json"), JSON.stringify(both));
    await b.starts();
    const question = "Go on with it? [y/N] ";
    const no = await b.order(["", undefined]);
    expect({ code: no.code, asked: no.asked, places: await places(), note: note() }).toEqual({ code: 130, asked: [question, MENU], places: [a.address, undefined], note: both });
    const { code, text, asked } = await b.order(["y"]);
    expect({ code, asked, places: await places() }).toEqual({ code: 0, asked: [question], places: [b.address, a.address] });
    expect(text.split(question)[0]).toContain(`You ordered a server, ${TWO}, whose relay monadd does not call yet.\nmonadd calls the relay at ${a.address} now, and goes on calling it beside this one until you end that,`);
  });

  /** Orders the server by its address, and at the last moment before it starts this happens. */
  async function meanwhile(b: Bought, note: () => { ordered?: unknown } | undefined, happens: () => Promise<unknown>, name?: string) {
    let later: Promise<void> | undefined;
    const { code, text } = await b.order([
      "3",
      async () => {
        later = (async () => {
          await waitFor(() => note()?.ordered !== undefined, "the note of the order");
          await happens();
          await b.starts(name);
        })();
        return b.host;
      },
      "y",
    ]);
    await later;
    return { code, text };
  }

  test("a relay that somebody named meanwhile stays, also where none was called or no phone is paired: monadd is told nothing, and the address is kept", async () => {
    for (const [names, before] of [[["Pocket"], undefined], [[], undefined], [[], "127.0.0.1:1"]] as const) {
      const s = await atHome(...names);
      const b = s.bought(TWO);
      if (before !== undefined) {
        expect((await s.control.setRelay(before)).ok).toBe(true);
      }
      const other = "127.0.0.1:2";
      const { code, text } = await meanwhile(b, s.note, () => s.control.setRelay(other, { before: null, calls: before === undefined ? [] : [before] }));
      expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 1, places: [other, undefined], note: { ordered: { host: TWO, ports: [b.port] } } });
      expect(text).toEndWith("\nthe relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again.\n");
    }
  });

  test("a phone that was paired meanwhile knows the relay of before: that stays beside the new one, and alone where the new one does not let this computer in", async () => {
    for (const letsIn of [true, false]) {
      const s = await atHome();
      const [a, b] = [s.serverAt(A), s.bought(TWO)];
      expect((await a.install()).code).toBe(0);
      const { code, text } = await meanwhile(b, s.note, () => s.pairs("Pocket"), letsIn ? undefined : newKey().name);
      expect({ letsIn, code, places: await s.places() }).toEqual({ letsIn, code: letsIn ? 0 : 1, places: letsIn ? [b.address, a.address] : [a.address, undefined] });
      expect(text.includes(`\nmonadd calls the relay at ${a.address} again, as before.\n`)).toBe(!letsIn);
    }
  });

  test("the first install by ssh leaves in the note what an order has put there while its question was open", async () => {
    const s = await atHome("Pocket");
    const [a, b] = [s.serverAt(A), s.bought(TWO)];
    const late = await a.install([
      async () => {
        expect((await b.whole()).code).toBe(0);
        return "y";
      },
    ]);
    // The relay runs on that server by now, and monadd was asked about none beside it.
    expect({ code: late.code, places: await s.places(), note: s.note() }).toEqual({ code: 1, places: [b.address, undefined], note: byOrder(b) });
    expect((await a.install()).code).toBe(0);
    expect({ places: await s.places(), note: s.note() }).toEqual({ places: [a.address, b.address], note: { ...s.noted(a), before: byOrder(b) } });
  });

  test("the end of the one relay that was called does not end another one that came while its question was open", async () => {
    for (const gone of [true, undefined] as const) {
      const { a, b, places, note, noted } = await waiting();
      const late = await a.run(
        uninstallRelay,
        [
          async () => {
            expect((await b.whole()).code).toBe(0);
            return "y";
          },
        ],
        { gone },
      );
      const both = { code: 1, places: [b.address, a.address], note: { ...byOrder(b), before: noted(a) } };
      expect({ code: late.code, places: await places(), note: note() }).toEqual(both);
      expect(late.text).toEndWith("\nthe relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again.\n");
      // And that does it, also where the relay was taken off its server already.
      const again = await a.run(uninstallRelay, ["y"], { gone });
      expect({ code: again.code, places: await places(), note: note() }).toEqual({ code: 0, places: [b.address, undefined], note: byOrder(b) });
    }
  });
});

describe.skipIf(process.platform === "win32" || !hasIPv6)("an order that is still open beside two relays", () => {
  /** Two that are called, one by ssh and one that was ordered, and a third server whose relay knows another computer than this one. */
  async function three() {
    const s = await atHome("Pocket");
    const a = s.serverAt(A);
    expect(await atThird(a)).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    const [b, c] = [s.bought(ONE), s.bought(TWO)];
    expect((await b.whole()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    await c.starts(newKey().name);
    const failed = await c.order(["3", TWO, "y"]);
    const old = placeText(THREE, a.port);
    return { ...s, a, b, c, old, failed, before: { server: A, address: old, named: true } };
  }

  test("came to nothing: both are called as before, and every command knows all three", async () => {
    const { a, b, c, old, failed, places, stand, note, before } = await three();
    const open = { host: TWO, ports: [c.port] };
    expect({ code: failed.code, places: await places(), note: note() }).toEqual({ code: 1, places: [b.address, old], note: { ...byOrder(b), before, ordered: open } });
    expect(failed.text).toContain(`\nIt calls the one from before that too, at ${old}, and will not any more. Every phone has heard of a later one.\n`);
    expect(failed.text).toContain(`\nmonadd calls the relays at ${b.address} and ${old} again, as before.\n`);

    // The old one was let go for the third, and is called anew.
    await stand();
    const status = await c.run(relayStatus, []);
    expect(status.code).toBe(0);
    expect(status.text).toContain(`\nThe line to the relay at ${b.address} stands.\nThe line to the old relay at ${old} stands too.\n`);
    expect(status.text).toEndWith(`\nThe relay of the server that you ordered, ${TWO}, answers, but it does not let this computer in: it is another one than yours, or its start script was made without the name of this computer. monad relay install goes on with it.\n`);
    expect((await c.run(uninstallRelay, [])).text).toEndWith(`\nThe server that you ordered, ${TWO}, is another one. To have this computer forget that one: monad relay uninstall ${TWO} --gone\n`);
    expect(await c.run(uninstallRelay, [], { gone: true })).toEqual({
      code: 1,
      text: `This computer has a note of three servers, so name the one that is gone. Nothing was changed.
For the one with the relay at ${b.address}: monad relay uninstall ${ONE} --gone
For the one from before, with the relay at ${old}: monad relay uninstall ${A} --gone
For the one that you ordered, whose relay monadd does not call yet: monad relay uninstall ${TWO} --gone
`,
    });
    // The end of each leaves the two others as they are.
    expect((await a.run(uninstallRelay)).code).toBe(0);
    expect({ places: await places(), note: note() }).toEqual({ places: [b.address, undefined], note: { ...byOrder(b), ordered: open } });
    expect((await c.run(uninstallRelay, ["y"], { server: TWO, gone: true })).code).toBe(0);
    expect({ places: await places(), note: note() }).toEqual({ places: [b.address, undefined], note: byOrder(b) });
  });

  test("stays open while one of the two that are in the note already changes places by its address, and a server that is in it nowhere says that it takes its place", async () => {
    const { b, c, old, places, note, before } = await three();
    const ordered = { host: TWO, ports: [c.port] };
    const no = await b.order(["n"], { address: "127.0.0.2" });
    expect({ code: no.code, note: note() }).toEqual({ code: 1, note: { ...byOrder(b), before, ordered } });
    expect(no.text.split(GO_ON)[0]).toContain(`\nThe server that you ordered before, ${TWO}, is noted no more then, because monad notes one order at a time. If a server runs there, it goes on, and costs what it costs, until you delete it at the provider.\n`);
    const back = await b.order(["y"], { address: THREE, ports: [ownPort()] });
    expect({ code: back.code, places: await places(), note: note() }).toEqual({ code: 0, places: [old, b.address], note: { ...before, before: byOrder(b), ordered } });
    expect(back.text).not.toContain(TWO);
    expect(back.text).toMatch(/ Ctrl-C loses nothing: monad relay install --address ::ffff:127\.0\.0\.1 --port \d+ looks for it again\.\n/);
  });

  test("stays open while another server becomes the relay by ssh", async () => {
    const s = await atHome("Pocket");
    const [a, b] = [s.serverAt(A), s.bought(TWO)];
    const ordered = { host: TWO, ports: [b.port] };
    writeFileSync(join(s.home, "relay.json"), JSON.stringify({ ordered }));
    expect((await a.install()).code).toBe(0);
    expect(s.note()).toEqual({ ...s.noted(a), ordered });
  });

  test("and that monadd calls already, because the command was ended before the note: the same again says so, and --gone ends its line alone", async () => {
    const s = await atHome("Pocket");
    const [a, b] = [s.serverAt(A), s.bought(TWO)];
    expect((await a.install()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    await b.starts();
    const ordered = { host: TWO, ports: [b.port] };
    const ended = async () => {
      writeFileSync(join(s.home, "relay.json"), JSON.stringify({ ...s.noted(a), ordered }));
      expect((await s.control.setRelay(b.address)).ok).toBe(true);
      await s.stand();
    };
    await ended();
    expect(await s.list()).toContain(`this ends the line to the old one: monad relay uninstall ${A}\n`);
    const again = await b.order([""]);
    expect({ code: again.code, asked: again.asked, places: await s.places(), note: s.note() }).toEqual({
      code: 0,
      asked: [`You ordered a server, ${TWO}, and the command was ended before all was done. ${GO_ON_WITH_IT}`],
      places: [b.address, a.address],
      note: { ...byOrder(b), before: s.noted(a) },
    });
    await ended();
    expect((await b.run(uninstallRelay, ["y"], { server: TWO, gone: true })).code).toBe(0);
    expect({ places: await s.places(), note: s.note() }).toEqual({ places: [a.address, undefined], note: s.noted(a) });
  });
});

describe.skipIf(process.platform === "win32")("what is not there any more, or not yet", () => {
  test("a monadd that can call only one relay is found out before a server is ordered", async () => {
    const { control, told } = scripted({ address: "198.51.100.7:443", state: "connected" }, { devices: 1 });
    const { deps, home } = around(control);
    ensureAppKeys(appKeysPath({ MONAD_HOME: home }));
    const sentence = "The running monadd can call one relay only, and a phone that is out would not find this computer any more: it is older than this monad. Run monad daemon stop, then try again.\nNothing was changed.\n";
    for (const [answers, flags] of [
      [["2"], {}],
      [["3", ONE], {}],
      [[], { address: ONE, yes: true }],
    ] as const) {
      const terminal = new FakeTerminal({ answers: [...answers] });
      expect(await orderRelay(deps(terminal), { ports: [ownPort()], allow: [], yes: false, ...flags }, async () => 7)).toBe(1);
      expect(terminal.output).toEndWith(sentence);
      expect(terminal.output).not.toContain("Open an account");
    }
    expect({ told, note: existsSync(join(home, "relay.json")) }).toEqual({ told: [], note: false });
  });

  test("status says which server it is that has more to say, where monadd calls another relay than the one that install noted last", async () => {
    const { control } = scripted({ address: "127.0.0.1:9", state: "connected" });
    const { deps, home } = around(control);
    ensureAppKeys(appKeysPath({ MONAD_HOME: home }));
    const [there, here] = [{ server: A, address: "198.51.100.7:443" }, { server: TARGETS[1], address: "127.0.0.1:9" }];
    for (const [note, says] of [
      [there, `What the server of the relay at 198.51.100.7:443 says itself: monad relay status ${A}`],
      [{ ...there, before: here }, `What the server itself says: monad relay status ${TARGETS[1]}`],
      [{ ...here, before: there }, `What the server itself says: monad relay status ${TARGETS[1]}`],
    ] as const) {
      writeFileSync(join(home, "relay.json"), JSON.stringify(note));
      const terminal = new FakeTerminal();
      await relayStatus(deps(terminal), nothing);
      expect(terminal.output.split("\n").filter((line) => line.startsWith("What the server"))).toEqual([says]);
    }
  });

  test("status names the server from before also when monadd calls it no more, because it can still cost something", async () => {
    const { control } = scripted({ address: "127.0.0.1:9", state: "connected" });
    const { deps, home } = around(control);
    relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: home })).signKey);
    for (const [before, ends] of [
      [{ address: "198.51.100.7:443", named: true }, "If the server still runs, delete it at the provider, unless the new relay is on it, because it only got another address, or another computer of yours uses it. Then this computer forgets it with: monad relay uninstall 198.51.100.7 --gone"],
      [{ server: A, address: "198.51.100.7:443" }, `This takes it off its server: monad relay uninstall ${A}`],
    ] as const) {
      writeFileSync(join(home, "relay.json"), JSON.stringify({ address: "127.0.0.1:9", named: true, before }));
      const terminal = new FakeTerminal();
      await relayStatus(deps(terminal), nothing);
      expect(terminal.output).toEndWith(`\nThere is a note here of the relay from before too, at 198.51.100.7:443, and monadd does not call that one. ${ends}\n`);
    }
  });
});
