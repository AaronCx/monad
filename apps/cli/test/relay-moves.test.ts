import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { lookup } from "node:dns/promises";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appConfigPath } from "@aaroncx/engine";
import type { DeviceSummary } from "@aaroncx/protocol";
import type { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import type { PairingControl } from "../src/app-control.ts";
import { unexposeDoor } from "../src/expose.ts";
import { createRelay } from "../src/relay.ts";
import { installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { exposeRelay, unexposeRelay } from "../src/relay-way.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, nothing, scripted } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { computer, endDaemons, TARGETS } from "./fixtures/relay-phones.ts";

/**
 * The relay moves from one server to another (decision record 0023, "When the relay moves"), as the person meets it: what `monad relay install`,
 * `uninstall` and `status` and `monad device list`, `expose --relay` and `unexpose --relay` say and do while monadd calls two. Against a real
 * monadd in test mode, with phones that know only the relay that they heard of, and made-up servers whose relays are real ones.
 */

setDefaultTimeout(60_000);

/** Whether this computer has the other address of its own, at which nobody listens here. */
const hasIPv6 = (await lookup("localhost", { all: true }).catch(() => [])).some(({ family }) => family === 6);
const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");
const [A, B, C] = TARGETS;
const STRANDED = "Away from home and without Tailscale, such a phone does not find this computer until it was at home or in Tailscale once.";
const ONLY_NEAR = "For as long as that is so, your phones reach this computer only at home or through Tailscale, where that is set up.";
const SEES =
  "For as long as that lasts, whoever runs the old relay goes on seeing when a phone and this computer talk, how much, and the network addresses of both. End it when you give that server back: whoever has its address next sees the same, and can keep your phones from getting through the new one too. He can read nothing and change nothing.";
/** Nobody answers there any more: where the line stood, and where it never did. */
const GONE = "(?:the connection ended|it takes no connection \\(ECONN[A-Z]+\\))";

let relays: Array<{ close(): void }> = [];

afterEach(async () => {
  await endDaemons();
  for (const relay of relays) {
    relay.close();
  }
  relays = [];
});
afterAll(cleanUp);

/** The same, with its relay on a server and another one that it moved to. Every phone knows the first, and those with a number below `heard` the second too. */
async function moved(heard: number, ...names: string[]) {
  const s = await computer(...names);
  const [a, b] = [s.serverAt(A), s.serverAt(B)];
  expect((await a.install()).code).toBe(0);
  for (const phone of s.phones) {
    await s.asks(phone, a.port);
  }
  const { code, text } = await b.install();
  expect(code).toBe(0);
  for (const phone of s.phones.slice(0, heard)) {
    await s.asks(phone, a.port);
  }
  return { ...s, a, b, text };
}

describe.skipIf(process.platform === "win32")("another server", () => {
  test("is called beside the one from before, a phone that knows only that one hears of both, and uninstall of that ends it", async () => {
    const { a, b, text, phones, places, asks, note, noted, list, home } = await moved(0, "Pocket", "Pad");
    const [plan = "", end = ""] = text.split("Go on? [y/N] ");
    expect(plan).toContain(`
monadd calls the relay at ${a.address} now, and goes on calling it beside this one until you end that, because a phone that is out may know only that one. A phone that comes through either of them hears of both, this one first. The app keeps only the first.
${SEES}
What monad put on ${A} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. Once your phones know the new one: monad relay uninstall ${A}
`);
    expect(plan).not.toContain("will not any more");
    expect(end).toContain(`
The line to the relay at ${b.address} stands.
The line to the old relay at ${a.address} stands too.
`);
    // An app that is open and connected asks for nothing of its own. And it has given up the old relay by the time that it finds the new one closed.
    expect(end).toContain("  1. Open monad on the phone, wherever it is. If it was open there already, leave it and open it again. monad device list says here when it has heard of the new relay.\n");
    expect(end).toContain("  3. Open monad again. monad device list now says that it came through the new one.\n");
    expect(end).toContain(
      `\nIf it does not: the app keeps one relay only, and has given up the old one by then. To go back, run monad relay install ${A}. Then open monad on the phone once at home, or with Tailscale on, so that it hears of that.\n`,
    );
    expect(end).toContain(`
Until you end that, monadd calls the old relay at ${a.address} too, and whoever runs that one goes on seeing when a phone and this computer talk, and both network addresses.
Pocket has not heard of the new relay yet. It last came through the old one, on `);
    expect(end).toContain(`\nA phone hears of it the next time that somebody opens monad on it, wherever it is. Once each of them has, this ends the line to the old one: monad relay uninstall ${A}\n`);
    expect({ places: await places(), note: note() }).toEqual({ places: [b.address, a.address], note: { ...noted(b), before: noted(a) } });

    const [pocket, pad] = phones as [TestPhone, TestPhone];
    expect(await asks(pocket, a.port)).toEqual([b.port, a.port]);
    expect(await asks(pocket, b.port)).toEqual([b.port, a.port]);
    const lines = (await list()).trim().split("\n").slice(3);
    expect(lines).toEqual([
      `The line to the relay at ${b.address} stands.`,
      `The line to the old relay at ${a.address} stands too.`,
      expect.stringMatching(/^Pocket has heard of the new relay, and last came through it on \d{4}-\d\d-\d\d \d\d:\d\d\.$/),
      expect.stringMatching(/^Pad has not heard of the new relay yet\. It last came through the old one, on \d{4}-\d\d-\d\d \d\d:\d\d\.$/),
      `A phone hears of it the next time that somebody opens monad on it, wherever it is. Once each of them has, this ends the line to the old one: monad relay uninstall ${A}`,
    ]);

    // Whoever ends it too early reads whom that hits.
    const no = await a.run(uninstallRelay, ["n"]);
    expect(no.text).toContain(`\nmonadd then calls only the relay at ${b.address}.\nPad has not heard of the relay at ${b.address} yet. ${STRANDED}\nGo on? [y/N] \nNothing was changed.\n`);
    expect({ code: no.code, places: await places() }).toEqual({ code: 1, places: [b.address, a.address] });
    await asks(pad, a.port);
    expect(await list()).toEndWith(`\nEvery phone has heard of the new one, so this ends the line to the old one: monad relay uninstall ${A}\n`);
    const yes = await a.run(uninstallRelay);
    expect({ code: yes.code, end: yes.text.split("Go on? [y/N] ")[1], lost: yes.text.includes("Away from home") }).toEqual({ code: 0, end: `\nmonadd calls only the relay at ${b.address} now.\nThe line to the relay at ${b.address} stands.\n`, lost: false });
    expect({ places: await places(), files: a.server.files(), note: note(), file: existsSync(join(home, "relay-before.json")) }).toEqual({ places: [b.address, undefined], files: [], note: noted(b), file: false });
    expect(await asks(pad, b.port)).toEqual([b.port]);
  });

  test("taken off again leaves the one from before, which is the place again, after a word about it", async () => {
    const { a, b, places, stand, asks, phones, note, noted } = await moved(1, "Pocket", "Pad");
    const { code, text } = await b.run(uninstallRelay);
    expect(code).toBe(0);
    expect(text).toContain(`
monadd then calls only the relay at ${a.address}, the one from before, which is the present one again.
The relay that Pocket has heard of last is another one than that at ${a.address}. ${STRANDED}
`);
    expect(text).toEndWith(`\nmonadd calls only the relay at ${a.address} now.\nThe line to the relay at ${a.address} stands.\n`);
    expect({ places: await places(), note: note(), files: b.server.files() }).toEqual({ places: [a.address, undefined], note: noted(a), files: [] });
    await stand();
    expect(await asks(phones[1] as TestPhone, a.port)).toEqual([a.port]);
  });

  test("and back to the one from before: the two change places, and neither line ends", async () => {
    const { a, b, places, note, noted, list } = await moved(1, "Pocket");
    // The phone has heard of it and did not come through it yet. When the old one can end is said once, and not with another condition beside that.
    const ready = (await b.install()).text;
    expect(ready).toContain(`\nPocket has heard of the new relay.\nEvery phone has heard of the new one, so this ends the line to the old one: monad relay uninstall ${A}\n`);
    expect(ready).not.toContain("Do not end it before");
    const { code, text } = await a.install();
    expect({ code, places: await places(), note: note() }).toEqual({ code: 0, places: [a.address, b.address], note: { ...noted(a), before: noted(b) } });
    expect(text).toContain(`\nmonadd calls the relay at ${b.address} now, and goes on calling it beside this one until you end that,`);
    expect(await list()).toContain("\nPocket has not heard of the new relay yet.\n");
    // Once more on the present one: nothing is new, and nothing is asked of the old one.
    const again = await a.install();
    expect({ code: again.code, places: await places(), note: note() }).toEqual({ code: 0, places: [a.address, b.address], note: { ...noted(a), before: noted(b) } });
    expect(again.text.split("Go on? [y/N] ")[0]).not.toContain(b.address);
  });

  test("at another port of the same server is no second place: only the new port is called, and the one from before that stays", async () => {
    const { a, b, places, note, noted } = await moved(1, "Pocket");
    const next = ownPort();
    const { code, text } = await b.install(["y"], { port: next });
    expect(code).toBe(0);
    expect(text).toContain(
      `\nmonadd calls the relay at ${b.address} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.\nIt goes on calling the old relay at ${a.address}, so a phone that has heard of no later one finds it there.\n`,
    );
    expect({ places: await places(), note: note() }).toEqual({ places: [`127.0.0.1:${next}`, a.address], note: { ...noted(b), address: `127.0.0.1:${next}`, before: noted(a) } });
    // The port after that is closed from here, so monadd is told nothing.
    b.server.set({ closed: "" });
    const shut = await b.install(["y"], { port: ownPort() });
    expect({ code: shut.code, places: await places() }).toEqual({ code: 1, places: [`127.0.0.1:${next}`, a.address] });
    expect(shut.text).toContain(` So no phone gets through that one until monadd reaches it there. The old relay at ${a.address} is called as before.\n`);
    b.server.set({ closed: undefined });
    expect((await b.install(["y"], { port: next })).code).toBe(0);
    // By another name at the same port it is the same one, and a phone finds it there as before.
    b.server.set({ host: "::1" });
    const terminal = new FakeTerminal({ answers: ["n"] });
    expect(await installRelay({ ...b.deps(terminal), isPublic: () => true }, { ...nothing, server: B, address: "::1" })).toBe(1);
    expect(terminal.output).toContain(`\n::1 leads to the server that your phones know as 127.0.0.1:${next}. A phone that knows it by that goes on finding this computer there, and hears of the new name then.\n`);
  });

  test("by another name while nobody answers at the one that phones know, as where the server got another address: nobody is promised to be found there", async () => {
    const s = await computer("Pocket");
    const b = s.serverAt(B);
    expect((await b.install()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, b.port);
    process.kill(Number(b.server.get("pid")));
    await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
    b.server.set({ host: "::1" });
    const terminal = new FakeTerminal({ answers: ["n"] });
    expect(await installRelay({ ...b.deps(terminal), isPublic: () => true }, { ...nothing, server: B, address: "::1" })).toBe(1);
    expect(terminal.output).toContain(`\nmonadd calls the relay at ${b.address} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.\n`);
    expect(terminal.output).not.toContain("your phones know as");
  });

  test("that got the address of the one before, as where a name was led to it: the end of the old server leaves the line alone that goes to the new one", async () => {
    for (const gone of [undefined, true] as const) {
      const s = await computer("Pocket");
      const [a, b] = [s.serverAt(A), s.serverAt(B)];
      expect((await a.install()).code).toBe(0);
      await s.asks(s.phones[0] as TestPhone, a.port);
      // Here both are this computer, so the old relay has to go before the new one has its place.
      process.kill(Number(a.server.get("pid")));
      await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
      // ssh still gets to the old server, at an address of its own.
      a.server.set({ host: "::1" });
      const { code, text } = await b.install(["y"], { port: a.port });
      const both = { ...s.noted(b), address: a.address, before: s.noted(a) };
      expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [a.address, undefined], note: both });
      // No phone needs the old one: each finds the new one by what it knows already.
      const [plan = "", end = ""] = text.split("Go on? [y/N] ");
      expect(plan).toContain(`if that server still runs, a relay there stays open to everybody, also when nobody uses it. Your phones find the new one at the same address, so take it off: monad relay uninstall ${A}\n`);
      expect(end).toContain(`\nWhat monad put on ${A} is still there, if that server is, and your phones find the new one at the same address. Take it off: monad relay uninstall ${A}\n`);
      const status = await b.run(relayStatus, [], { server: undefined });
      expect(status.text).toEndWith(`\nThere is a note here of the relay from before too, on ${A}, which had the same address. This takes it off its server: monad relay uninstall ${A}\n`);

      // And back to the old server at an address of its own: what monadd calls now is the other one, which it goes on calling then.
      const back = await a.install(["n"], { port: ownPort() });
      expect(back.text).toContain(`\nmonadd calls the relay at ${a.address} now, and goes on calling it beside this one until you end that,`);

      const off = await a.run(uninstallRelay, ["y"], { gone });
      expect({ gone, code: off.code, monadd: off.text.includes("monadd"), places: await s.places(), note: s.note() }).toEqual({ gone, code: 0, monadd: false, places: [a.address, undefined], note: { ...s.noted(b), address: a.address } });
      await s.stand();
      expect((await b.run(uninstallRelay)).code).toBe(0);
      expect(await s.places()).toEqual([undefined, undefined]);
    }
  });

  test("that is gone, or answers nobody: uninstall says so, and with --gone this computer forgets it and calls the other one alone", async () => {
    const { a, b, places, note, noted } = await moved(1, "Pocket");
    a.server.set({ "ssh-fails": "" });
    const { code, text } = await a.run(uninstallRelay, []);
    expect({ code, places: await places() }).toEqual({ code: 1, places: [b.address, a.address] });
    expect(text).toEndWith(`If that server is gone for good: monad relay uninstall ${A} --gone has this computer forget it.\n`);
    expect(await a.run(uninstallRelay, ["y"], { gone: true })).toEqual({
      code: 0,
      text: `This computer forgets ${A}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.
monadd then calls only the relay at ${b.address}.
Go on? [y/N] 
monadd calls only the relay at ${b.address} now.
The line to the relay at ${b.address} stands.
`,
    });
    expect({ places: await places(), note: note() }).toEqual({ places: [b.address, undefined], note: noted(b) });
  });

  test("is forgotten alone by --gone, and what another command noted while that asked stays: a new server, and one that was ordered", async () => {
    const { a, b, serverAt, control, places, note, noted, home } = await moved(1, "Pocket");
    const c = serverAt(C);
    expect((await control.setRelay(b.address, { before: null, calls: [b.address, a.address] })).ok).toBe(true);
    const ordered = { host: "::1", ports: [443] };
    const { code } = await a.run(
      uninstallRelay,
      [
        async () => {
          expect((await c.install()).code).toBe(0);
          writeFileSync(join(home, "relay.json"), JSON.stringify({ ...note(), ordered }));
          return "y";
        },
      ],
      { gone: true },
    );
    expect({ code, places: await places(), note: note() }).toEqual({ code: 0, places: [c.address, b.address], note: { ...noted(c), before: noted(b), ordered } });
  });

  test("while the one before does not answer any more: a phone that is out is not promised to be found, neither before the yes nor in the steps nor in the list", async () => {
    const s = await computer("Pocket");
    const [a, b] = [s.serverAt(A), s.serverAt(B)];
    expect((await a.install()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    await a.server.remove();
    await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
    const { code, text } = await b.install();
    expect(code).toBe(0);
    const [plan = "", end = ""] = text.split("Go on? [y/N] ");
    expect(plan).toContain(
      `\nmonadd calls the relay at ${a.address} now, and that one does not answer. monadd goes on calling it beside this one until you end that, in case it comes back. Until it does, a phone that is out and knows only that one does not find this computer, until it is at home or in Tailscale once. There it hears of this one.\n`,
    );
    expect(plan).toContain("\nFor as long as that lasts, whoever answers there sees when a phone and this computer talk, how much, and the network addresses of both. End it when you give that server back:");
    expect(plan).toContain(`\nWhat monad put on ${A} is not taken off by that: if that server still runs, a relay there stays open to everybody, also when nobody uses it. Once your phones know the new one: monad relay uninstall ${A}\n`);
    expect(end).toContain("  1. Open monad on the phone, at home or with Tailscale on. If it was open there already, leave it and open it again.");
    expect(end).toContain(`\nUntil you end that, monadd calls the old relay at ${a.address} too, in case it comes back. Whoever answers there then sees when a phone and this computer talk, and both network addresses.\n`);
    // The one command signs in there, and the other is for a server at which nobody can.
    const list = `The old one does not answer, so a phone hears of the new one only at home or with Tailscale on, the next time that somebody opens monad on it. If the old one is gone for good, this ends the line to the old one: monad relay uninstall ${A} --gone
If the server of the old one still runs, what monad put there is open to everybody. Once every phone has heard of the new one, this takes it off and ends the line: monad relay uninstall ${A}\n`;
    expect(end).toContain(`\n${list}`);
    expect(await s.list()).toEndWith(`\n${list}`);
    for (const wrong of ["wherever it is", "hears of both", "To go back", "goes on running", "goes on seeing"]) {
      expect({ wrong, said: text.includes(wrong) }).toEqual({ wrong, said: false });
    }
  });

  test("ends while the one that stays does not answer: that is said before the yes, and behind it how that one stands", async () => {
    // Once the new one is taken off, and once the old one, and each time nobody is at the other one.
    for (const ends of ["new", "old"] as const) {
      const { a, b, places, ways } = await moved(1, "Pocket");
      const [off, stays] = ends === "new" ? [b, a] : [a, b];
      await stays.server.remove();
      await waitFor(async () => [(await ways()).relay, (await ways()).relayBefore].find((relay) => relay?.address === stays.address)?.state === "unreachable", "the end of the line that is to stay");
      const { code, text } = await off.run(uninstallRelay);
      expect({ code, places: await places() }).toEqual({ code: 0, places: [stays.address, undefined] });
      const [before = "", after = ""] = text.split("Go on? [y/N] ");
      expect(before).toMatch(new RegExp(`\nThere is no line to the relay at ${stays.address}: ${GONE}\\. monadd tries again\\. ${ONLY_NEAR.replaceAll(".", "\\.")}\n`));
      expect(after).toMatch(new RegExp(`\nmonadd calls only the relay at ${stays.address} now\\.\nThere is no line to the relay at ${stays.address}: ${GONE}\\. monadd tries again\\.\n$`));
    }
  });

  test("that is gone after every phone has heard of it: the list does not send the person to end the only line that stands", async () => {
    const { a, b, list, ways } = await moved(1, "Pocket");
    await b.server.remove();
    await waitFor(async () => (await ways()).relay?.state === "unreachable", "the end of the new line");
    const text = await list();
    expect(text).toEndWith(
      `\nThe line to the old relay at ${a.address} stands.\nPocket has heard of the new relay.\nOnly the old relay answers now, so leave the line to it as it is. It can end once the new one answers again.\n`,
    );
    expect(text).not.toContain("uninstall");
    // Neither does.
    await a.server.remove();
    await waitFor(async () => (await ways()).relayBefore?.state === "unreachable", "the end of the old line");
    expect(await list()).toEndWith(`\nNeither of the two answers now, so no phone comes through one. If the old one is gone for good, this ends the line to the old one: monad relay uninstall ${A} --gone\n`);
  });
});

describe.skipIf(process.platform === "win32")("a third server while the old one is kept", () => {
  test("says which phones have heard only of the oldest, changes nothing on a no, and takes that one's place on a yes", async () => {
    const { a, b, serverAt, places, note, noted, phones, asks } = await moved(1, "Pocket", "Pad", "Book");
    const c = serverAt(C);
    const no = await c.install(["n"]);
    expect({ code: no.code, places: await places(), files: c.server.files() }).toEqual({ code: 1, places: [b.address, a.address], files: [] });
    expect(no.text).toContain(`\nmonadd calls the relay at ${b.address} now, and goes on calling it beside this one until you end that,`);
    expect(no.text).toContain(`\nIt calls the one from before that too, at ${a.address}, and will not any more. Pad and Book have not heard of the relay at ${b.address} yet. ${STRANDED}\n`);
    expect(no.text).toContain(`also when nobody uses it. Nothing calls it any more then, so take it off: monad relay uninstall ${A}\n`);
    const yes = await c.install();
    expect({ code: yes.code, places: await places(), note: note() }).toEqual({ code: 0, places: [c.address, b.address], note: { ...noted(c), before: noted(b) } });
    expect(yes.text).toContain(`\nWhat monad put on ${A} is still there too, and nothing calls it any more. Take it off: monad relay uninstall ${A}\n`);
    expect(await asks(phones[0] as TestPhone, b.port)).toEqual([c.port, b.port]);
    // And as it says, which changes nothing at monadd.
    const off = await a.run(uninstallRelay);
    expect({ code: off.code, files: a.server.files(), monadd: off.text.includes("monadd"), places: await places() }).toEqual({ code: 0, files: [], monadd: false, places: [c.address, b.address] });
  });

  test("names nobody where every phone has heard of a later one, and when it does not work both are called as before", async () => {
    const { a, b, serverAt, places, note, noted } = await moved(2, "Pocket", "Pad");
    const c = serverAt(C);
    // Another relay stands at its address, which does not know this computer.
    c.server.set({ closed: "" });
    const another = createRelay({ allow: [newKey().name] });
    relays.push(another);
    await another.listen(c.port, ["127.0.0.1"]);
    const { code, text } = await c.install();
    expect({ code, places: await places(), note: note() }).toEqual({ code: 1, places: [b.address, a.address], note: { ...noted(b), before: noted(a) } });
    expect(text).toContain(`\nIt calls the one from before that too, at ${a.address}, and will not any more. Every phone has heard of a later one.\n`);
    expect(text).toContain(`\nmonadd calls the relays at ${b.address} and ${a.address} again, as before.\n`);
  });
});

describe.skipIf(process.platform === "win32")("monad relay status", () => {
  test("says how both lines stand and who has heard, and an old relay that does not answer is no failure", async () => {
    const { a, b, name, ways } = await moved(1, "Pocket");
    const end = `so this ends the line to the old one: monad relay uninstall ${A}\nWhat the server itself says: monad relay status ${B}\n`;
    const status = () => b.run(relayStatus, [], { server: undefined });
    expect(await status()).toEqual({
      code: 0,
      text: `This computer's name at a relay: ${name}
The line to the relay at ${b.address} stands.
The line to the old relay at ${a.address} stands too.
From this computer a relay of monad's answers at ${b.address}.
Pocket has heard of the new relay.
Every phone has heard of the new one, ${end}`,
    });
    // The server is switched off.
    await a.server.remove();
    await waitFor(async () => (await ways()).relayBefore?.state === "unreachable", "the end of the old line");
    const { code, text } = await status();
    expect(code).toBe(0);
    expect(text).toContain(`\nThe line to the relay at ${b.address} stands.\nThe old relay at ${a.address} does not answer. monadd goes on calling it, for phones that know only that one.\n`);
    expect(text).toEndWith(end);
  });
});

describe("a relay that was put in by hand", () => {
  /** monad's own relay on this computer, which lets this computer in. */
  async function byHand(name: string): Promise<{ port: number; address: string }> {
    const relay = createRelay({ allow: [name] });
    relays.push(relay);
    const port = await relay.listen(0, ["127.0.0.1"]);
    return { port, address: `127.0.0.1:${port}` };
  }

  async function exposed(...names: string[]) {
    return await exposedAt(({ address }) => address, ...names);
  }

  /** The same with the first one named at another address of its port. */
  async function exposedAt(named: (first: { port: number; address: string }) => string, ...names: string[]) {
    const s = await computer(...names);
    const [own, second, third] = [await byHand(s.name), await byHand(s.name), await byHand(s.name)];
    const first = { ...own, address: named(own) };
    const expose = async ({ address }: { address: string }, answers: Typed[] = ["y"]) => {
      const terminal = new FakeTerminal({ answers });
      const code = await exposeRelay({ control: s.control, terminal, yes: false, address, home: s.home });
      return { code, text: terminal.output, questions: terminal.questions.length };
    };
    const unexpose = async (relay?: { address: string }) => {
      const terminal = new FakeTerminal();
      const before = process.env.MONAD_HOME;
      process.env.MONAD_HOME = s.home;
      try {
        return { code: await unexposeRelay({ control: s.control, terminal, address: relay?.address }), text: terminal.output };
      } finally {
        process.env.MONAD_HOME = before ?? "";
        if (before === undefined) {
          Reflect.deleteProperty(process.env, "MONAD_HOME");
        }
      }
    };
    expect((await expose(first)).code).toBe(0);
    for (const phone of s.phones) {
      await s.asks(phone, first.port);
    }
    return { ...s, first, second, third, expose, unexpose };
  }

  test("is called beside the next one too, and each of the two can be ended by its address", async () => {
    const { first, second, places, expose, unexpose, asks, phones } = await exposed("Pocket");
    const { code, text } = await expose(second);
    expect({ code, places: await places() }).toEqual({ code: 0, places: [second.address, first.address] });
    expect(text).toContain(`\nmonadd calls the relay at ${first.address} now, and goes on calling it beside this one until you end that,`);
    expect(text).toContain(`\n${SEES}\n`);
    expect(text).toContain("\nYour phone is still to try. monad cannot see from here whether it gets to the new relay.\n  1. Open monad on the phone, wherever it is.");
    expect(text).toContain(`\nIf it does not: the app keeps one relay only, and has given up the old one by then. To go back, run monad device expose --relay ${first.address}. `);
    expect(text).toContain("\nPocket has not heard of the new relay yet. It last came through the old one, on ");
    expect(text).toEndWith(`Once each of them has, this ends the line to the old one: monad device unexpose --relay ${first.address}\nmonad device unexpose --relay ends both lines.\n`);
    // The same again asks nobody, and changes nothing.
    expect(await expose(second, [])).toMatchObject({ code: 0, questions: 0 });
    expect(await places()).toEqual([second.address, first.address]);

    expect(await unexpose({ address: "relay.example.net:7334" })).toEqual({ code: 1, text: `monadd calls no relay at relay.example.net:7334. It calls ${second.address} and ${first.address}. Nothing was changed.\n` });
    expect(await unexpose(first)).toEqual({
      code: 0,
      text: `monadd calls only the relay at ${second.address} now.
The line to the relay at ${second.address} stands.
What came through the one at ${first.address} was cut. If you run that one, it goes on until you stop it.
Pocket has not heard of the relay at ${second.address} yet. ${STRANDED}
`,
    });
    expect(await places()).toEqual([second.address, undefined]);
    await expose(first);
    await asks(phones[0] as TestPhone, first.port);
    await unexpose(second);
    expect(await places()).toEqual([first.address, undefined]);
  });

  test("ends with the other one where nobody names one, and that is said", async () => {
    const { first, second, places, expose, unexpose, home } = await exposed("Pocket");
    await expose(second);
    const without = async (): Promise<string> => {
      const terminal = new FakeTerminal();
      expect(await unexposeDoor({ tailscale: undefined, terminal, configPath: appConfigPath({ MONAD_HOME: home }) })).toBe(0);
      return terminal.output;
    };
    expect(await without()).toContain(`\nmonadd still calls the relays at ${second.address} and ${first.address}. monad device unexpose --relay ends that.\n`);
    writeFileSync(join(home, "relay-before.json"), "", { mode: 0o600 });
    expect(await without()).toContain(
      `\nmonadd still calls the relay at ${second.address}. monad device unexpose --relay ends that. There is a note of another one from before, which cannot be read: ${join(home, "relay-before.json")} is not what monadd wrote.\n`,
    );
    const { code, text } = await unexpose();
    expect({ code, places: await places() }).toEqual({ code: 0, places: [undefined, undefined] });
    expect(text).toStartWith(`monadd calls no relay any more, neither ${second.address} nor ${first.address}, and what came through them was cut. A relay that you run goes on until you stop it.\n`);
  });

  test("is the first of which a phone hears for as long as the next one does not answer", async () => {
    const { first, asks, expose, list, phones, name } = await exposed("Pocket");
    const port = ownPort();
    expect((await expose({ address: `127.0.0.1:${port}` })).code).toBe(0);
    expect(await asks(phones[0] as TestPhone, first.port)).toEqual([first.port, port]);
    expect(await list()).toEndWith("\nOnly the old relay answers now, so leave the line to it as it is. A phone hears of the new one once that answers too.\n");
    const late = createRelay({ allow: [name] });
    relays.push(late);
    await late.listen(port, ["127.0.0.1"]);
    await expose({ address: `127.0.0.1:${port}` }, []);
    expect(await asks(phones[0] as TestPhone, first.port)).toEqual([port, first.port]);
  });

  test("a third one says before the yes who has heard only of the oldest", async () => {
    const { first, second, third, places, expose } = await exposed("Pocket");
    await expose(second);
    const late = `\nIt calls the one from before that too, at ${first.address}, and will not any more. Pocket has not heard of the relay at ${second.address} yet. ${STRANDED}\n`;
    const no = await expose(third, ["n"]);
    expect({ code: no.code, says: no.text.includes(late), places: await places() }).toEqual({ code: 1, says: true, places: [second.address, first.address] });
    expect((await expose(third)).code).toBe(0);
    expect(await places()).toEqual([third.address, second.address]);
  });

  test("is not called again by a command that was still open when somebody ended it", async () => {
    const { second, places, expose, unexpose } = await exposed("Pocket");
    const { code, text } = await expose(second, [
      async () => {
        expect((await unexpose()).code).toBe(0);
        return "y";
      },
    ]);
    expect({ code, places: await places() }).toEqual({ code: 1, places: [undefined, undefined] });
    expect(text).toEndWith("\nthe relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again.\n");
  });

  test("and a phone that has not asked since monadd notes what each heard: nothing is claimed of it", async () => {
    const s = await computer("Pocket");
    const [first, second] = [await byHand(s.name), await byHand(s.name)];
    const terminal = new FakeTerminal({ answers: ["y", "y"] });
    for (const { address } of [first, second]) {
      expect(await exposeRelay({ control: s.control, terminal, yes: false, address, home: s.home })).toBe(0);
    }
    expect(terminal.output).toContain("\nPocket has not heard of the new relay yet, as far as monadd knows.\n");
    expect(terminal.output).toContain("  1. Open monad on the phone, at home or with Tailscale on. If it was open there already,");
    const end = new FakeTerminal();
    expect(await unexposeRelay({ control: s.control, terminal: end, address: second.address })).toBe(0);
    expect(end.output).toEndWith(`\nmonadd does not know whether Pocket has heard of the relay at ${first.address}. If not: ${STRANDED}\n`);
  });

  test("ends although the other one does not answer: that is said, with the way back", async () => {
    const { first, expose, unexpose, places } = await exposed("Pocket");
    const address = `127.0.0.1:${ownPort()}`;
    await expose({ address });
    const { code, text } = await unexpose(first);
    expect({ code, places: await places() }).toEqual({ code: 0, places: [address, undefined] });
    expect(text).toContain(`\nThere is no line to the relay at ${address}: it takes no connection (ECONNREFUSED). monadd tries again.\n${ONLY_NEAR} monad device expose --relay ${first.address} has monadd call the other one again.\n`);
  });

  /** What a relay on this computer is called whose router does not lead back in: nobody listens there. */
  const [NEAR, NEARER] = ["[::1]", "[0:0:0:0:0:0:0:1]"] as const;

  test.skipIf(!hasIPv6)("on this computer, after one elsewhere: that a phone gets to it is not known, so the list asks for a try and says the way back", async () => {
    const { first, second, expose, asks, list, phones } = await exposed("Pocket");
    const { code, text } = await expose({ address: `${NEAR}:${second.port}` });
    expect(code).toBe(0);
    expect(text).toContain(`from here it was found on this computer only, and not at ${NEAR}:${second.port}.`);
    const pocket = phones[0] as TestPhone;
    expect(await asks(pocket, first.port)).toEqual([second.port, first.port]);
    const ends = `this ends the line to the old one: monad device unexpose --relay ${first.address}\n`;
    expect(await list()).toEndWith(
      `\nEvery phone has heard of the new one. Whether they get to it monadd cannot see from here, so try that first, with Wi-Fi and Tailscale off. Once one came through it, ${ends}If one does not get through: the app keeps one relay only, and has given up the old one by then. To go back, run monad device expose --relay ${first.address}. Then open monad on the phone once at home, or with Tailscale on, so that it hears of that.\n`,
    );
    await asks(pocket, second.port);
    expect(await list()).toEndWith(`\nEvery phone has heard of the new one, so ${ends}`);
  });

  test.skipIf(!hasIPv6)("on this computer, and a new one at the same port that does not answer: the list says what the person knows and monadd does not", async () => {
    const { first, expose, unexpose, list } = await exposedAt(({ port }) => `${NEAR}:${port}`, "Pocket");
    const next = { address: `${NEARER}:${first.port}` };
    expect((await expose(next)).code).toBe(0);
    const text = await list();
    expect(text).toContain(`\nThere is no line to the relay at ${next.address}: `);
    expect(text).toEndWith(
      `\nOnly the old relay answers now. monadd found it on this computer, at the port that both have. If that is the new one, this ends the line to the old one: monad device unexpose --relay ${first.address}\nIf it is not, leave the line to it as it is. A phone hears of the new one once that answers too.\n`,
    );
    expect((await unexpose(first)).text).toContain(`\nThe line to the relay stands, but from here it was found on this computer only, and not at ${next.address}.`);
  });

  test("as somebody types it: the list, and the end of one of the two", async () => {
    const { home, first, second, expose, places } = await exposed("Pocket");
    await expose(second);
    const monad = async (...args: string[]) => {
      const env = { ...process.env, MONAD_HOME: home, MONAD_APP_TEST: "1", MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_TAILSCALE_BIN: `${process.execPath} --version` };
      const run = Bun.spawn([process.execPath, CLI_MAIN, "device", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      return { code, out, err };
    };
    expect((await monad("list")).out).toEndWith(`this ends the line to the old one: monad device unexpose --relay ${first.address}\n`);
    expect(await monad("unexpose", "--relay", "nowhere")).toMatchObject({ code: 1, err: expect.stringContaining("--relay needs the relay's host and port") });
    expect(await monad("unexpose", "--relay", first.address)).toMatchObject({ code: 0, out: expect.stringContaining(`monadd calls only the relay at ${second.address} now.\n`) });
    expect(await places()).toEqual([second.address, undefined]);
  });
});

describe("a monadd that can call only one relay", () => {
  test("is not told of another one while a phone may know the first, and nothing is done on the server", async () => {
    const told: unknown[] = [];
    const ways = { ok: true, ways: { home: false, ways: [], relay: { address: "old.example.net:7334", state: "connected" } } } as const;
    const device: DeviceSummary = { id: crypto.randomUUID(), name: "Pocket", keyKind: "secure-enclave", pairedAt: new Date().toISOString() };
    const control = { ways: async () => ways, devices: async () => [device], setRelay: async (...args: unknown[]) => void told.push(args) } as unknown as PairingControl;
    const sentence = "The running monadd can call one relay only, and a phone that is out would not find this computer any more: it is older than this monad. Run monad daemon stop, then try again.\n";
    const terminal = new FakeTerminal();
    expect({ code: await exposeRelay({ control, terminal, yes: true, address: "new.example.net:7334" }), text: terminal.output }).toEqual({ code: 1, text: sentence });
    if (process.platform !== "win32") {
      const { server, deps, terminal } = around(control);
      expect(await installRelay(deps(), { ...nothing, yes: true, server: B, address: "127.0.0.1" })).toBe(1);
      expect({ end: terminal.output.endsWith(`${sentence}Nothing was changed.\n`), files: server.files(), calls: server.calls() }).toEqual({ end: true, files: [], calls: [] });
    }
    expect(told).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("takes no word about the relays that it called at the question, and is told without", async () => {
    const { control, told } = scripted();
    const asked: unknown[] = [];
    const older: PairingControl = {
      ...control,
      setRelay: async (relay, beside) => {
        asked.push([relay, beside]);
        return beside === undefined ? await control.setRelay(relay) : { ok: false, status: 400, code: "invalid_request", error: "expected another body" };
      },
    };
    const { deps } = around(older);
    const port = ownPort();
    const address = `127.0.0.1:${port}`;
    const flags = { ...nothing, yes: true, server: B };
    expect(await installRelay(deps(), { ...flags, address: "127.0.0.1", port })).toBe(0);
    expect(await uninstallRelay(deps(), flags)).toBe(0);
    expect({ told, asked }).toEqual({
      told: [address, null],
      asked: [
        [address, { calls: [] }],
        [address, undefined],
        [null, { calls: [address] }],
        [null, undefined],
      ],
    });
  });
});
