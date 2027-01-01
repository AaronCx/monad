import { afterAll, afterEach, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import type { LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys } from "@aaroncx/engine";
import { relayName } from "@aaroncx/protocol";
import type { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { installRelay, type RelayFlags, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { isOnePlace, type Note } from "../src/relay-note.ts";
import { type OrderFlags, orderRelay } from "../src/relay-order.ts";
import { pastedScript } from "../src/relay-paste.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, newHome, nothing, scriptedTwo } from "./fixtures/relay-around.ts";
import { computer, endDaemons, TARGETS } from "./fixtures/relay-phones.ts";

/**
 * A name that led to one server and leads to another one now (decision record 0023, "Which server it is"): what the note of this computer says of
 * both, and that no command takes one for the other. Both servers are this computer here, the old one at 127.0.0.1 and the new one at ::1, and a
 * relay listens at both. So the old one is taken away before the new one has its port.
 */

setDefaultTimeout(60_000);

afterAll(cleanUp);

const NAME = "relay.moves.example";
const [OLD, NEW] = ["127.0.0.1", "::1"];
let leadsTo = OLD;
/** Every other name is looked up as ever, so this can stay for other files. */
const { lookup } = dns;
mock.module("node:dns/promises", () => ({
  ...dns,
  lookup: async (host: string, options: LookupAllOptions) => (host === NAME ? [{ address: leadsTo, family: leadsTo === NEW ? 6 : 4 }] : await lookup(host, options)),
}));

const PERHAPS = `monad cannot tell whether ${NAME} led to another server until now. If it did, that one goes on, and costs what it costs, until you end it at its provider.\n`;
const ORDERED_BEFORE = (server: string) => `If your server at ${server} still runs, it costs what it costs`;

/** One computer, whose name for its relay leads to the old server, and two servers at one port. */
function person(calls: string[] = [], phones = 0) {
  leadsTo = OLD;
  const monadd = scriptedTwo(calls, { phones });
  const home = newHome("monad-relay-names-");
  const key = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: home })).signKey);
  const port = ownPort();
  const path = join(home, "relay.json");
  const note = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
  const write = (next: Note & Partial<Note["saved"]>) => writeFileSync(path, JSON.stringify(next));
  const server = () => {
    const one = around(monadd.control, { home });
    one.server.set({ "as-typed": "" });
    const deps = (terminal: FakeTerminal) => ({ ...one.deps(terminal), isPublic: () => true });
    const run = async (command: typeof installRelay, target: string | undefined, answers: Typed[] = ["y"], flags: Partial<RelayFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await command(deps(terminal), { ...nothing, server: target, ...flags }), text: terminal.output };
    };
    const install = (target: string, flags: Partial<RelayFlags> = {}) => run(installRelay, target, ["y"], { port, ...flags });
    const order = async (address: string, answers: Typed[] = ["y"], flags: Partial<OrderFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await orderRelay(deps(terminal), { ports: [port], allow: [], yes: false, address, ...flags }, async () => 7), text: terminal.output };
    };
    const starts = async () => expect((await one.server.start(pastedScript([port], [key]))).code).toBe(0);
    return { ...one, run, install, order, starts };
  };
  return { ...monadd, home, port, note, write, server, byName: `${NAME}:${port}` };
}

const plan = (text: string): string => text.split("Go on? [y/N] ")[0] as string;

test("two places are one server where their numbers say so, and by the word alone only where a number is missing", () => {
  const [old, now, before] = [{ host: NAME, at: [OLD] }, { host: NAME, at: [NEW, "203.0.113.5"] }, { host: NAME }];
  expect([isOnePlace(old, now), isOnePlace(old, { host: OLD }), isOnePlace(now, { host: "other.example.net", at: ["203.0.113.5"] })]).toEqual([false, true, true]);
  expect([isOnePlace(before, now), isOnePlace(before, { host: NEW }), isOnePlace({ host: NEW }, { host: OLD })]).toEqual([true, false, false]);
});

describe.skipIf(process.platform === "win32")("a name that leads to another server now", () => {
  test("from one that was ordered to one of ssh: the command for the old one ends nothing of the new one, and the name alone is not enough", async () => {
    const s = person();
    const [one, two] = [s.server(), s.server()];
    await one.starts();
    expect((await one.order(NAME)).code).toBe(0);
    const first = { address: s.byName, named: true, at: [OLD] };
    expect(s.note()).toEqual(first);

    await one.server.remove();
    leadsTo = NEW;
    const moved = await two.install(`root@${NEW}`, { address: NAME });
    const second = { server: `root@${NEW}`, address: s.byName, named: true, at: [NEW] };
    expect({ code: moved.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...second, before: first }, calls: [s.byName] });
    expect(plan(moved.text)).toContain(ORDERED_BEFORE(OLD));
    const ends = `monad relay uninstall ${OLD} --gone`;
    expect(plan(moved.text)).toContain(`Then this computer forgets it with: ${ends}\n`);
    expect((await two.run(relayStatus, undefined)).text).toEndWith(`on ${OLD}, which had the same address. If the server still runs, delete it at the provider, unless the new relay is on it, because it only got another address, or another computer of yours uses it. Then this computer forgets it with: ${ends}\n`);

    const both = await two.run(uninstallRelay, NAME, [], { gone: true });
    expect({ ...both, note: s.note() }).toEqual({
      code: 1,
      text: `This computer has a note of more than one server at ${NAME}, so name the one that is gone. Nothing was changed.
For the one with the relay at ${s.byName}: monad relay uninstall root@${NEW} --gone
For the one from before, with the relay at ${s.byName}: ${ends}
`,
      note: { ...second, before: first },
    });
    const gone = await two.run(uninstallRelay, OLD, ["y"], { gone: true });
    expect({ code: gone.code, monadd: gone.text.includes("monadd"), note: s.note(), calls: s.state.calls }).toEqual({ code: 0, monadd: false, note: second, calls: [s.byName] });
  });

  test("from one of ssh to one that was ordered: it is not taken for the old one, by its name and by its number", async () => {
    for (const by of [NAME, NEW]) {
      for (const isNotedBefore of [false, true]) {
        const s = person();
        const [one, two] = [s.server(), s.server()];
        const old = `root@${OLD}`;
        expect((await one.install(old, { address: NAME })).code).toBe(0);
        // A monad from before the numbers were kept did not write them.
        const { at: _, ...word } = s.note();
        const first = isNotedBefore ? word : s.note();
        s.write(first);
        await one.server.remove();
        leadsTo = NEW;
        await two.starts();
        const { code, text } = await two.order(by);
        const address = by === NAME ? s.byName : `[${NEW}]:${s.port}`;
        const second = { address, named: true, ...(by === NAME ? { at: [NEW] } : {}) };
        expect({ by, code, note: s.note() }).toEqual({ by, code: 0, note: { ...second, before: first } });
        expect(plan(text)).toContain(`What monad put on ${old} is not taken off by that: `);
        expect(text).not.toContain("Nothing is left behind");
        expect(text).toContain("monad never signed in to");
        expect(text).not.toContain(`monad relay status ${old}`);

        // By the name the new one has the line, and by its number it has one of its own beside that of the name.
        const off = await two.run(uninstallRelay, old, ["y"], { gone: true });
        expect({ by, code: off.code, note: s.note(), calls: s.state.calls }).toEqual({ by, code: 0, note: second, calls: [address] });
      }
    }
  });

  test("from one of ssh to another by the same word for ssh: each has its own, and the old one is called by its number", async () => {
    const s = person();
    const [one, two] = [s.server(), s.server()];
    const by = `root@${NAME}`;
    expect((await one.install(by)).code).toBe(0);
    const first = { server: by, address: s.byName, at: [OLD] };
    expect(s.note()).toEqual(first);
    await one.server.remove();
    leadsTo = NEW;
    // Nothing is there yet, so nothing is taken off, and the note is not of that one.
    const none = await two.run(uninstallRelay, by, []);
    expect({ code: none.code, text: none.text.split("\n").slice(-3), note: s.note() }).toEqual({
      code: 0,
      text: [`There is no relay at ${by}.`, `This computer's note is of another server by that name, which was at ${OLD}, and it stays. To end that one: monad relay uninstall root@${OLD}`, ""],
      note: first,
    });
    const moved = await two.install(by);
    const second = { server: by, address: s.byName, at: [NEW] };
    expect({ code: moved.code, note: s.note() }).toEqual({ code: 0, note: { ...second, before: first } });
    expect(moved.text).toContain(`\nWhat monad put on root@${OLD} is still there, if that server is, and your phones find the new one at the same address. Take it off: monad relay uninstall root@${OLD}\n`);
    expect((await two.run(relayStatus, undefined)).text).toEndWith(`on root@${OLD}, which had the same address. This takes it off its server: monad relay uninstall root@${OLD}\n`);

    // That command signs in there and not at the new one, and takes the right one out of the note, or says how that goes where nobody can sign in.
    await two.server.remove();
    const both = { ...second, before: first };
    const three = s.server();
    three.server.set({ "ssh-fails": "" });
    const no = await three.run(uninstallRelay, `root@${OLD}`, []);
    expect({ code: no.code, note: s.note() }).toEqual({ code: 1, note: both });
    expect(no.text).toEndWith(`If that server is gone for good: monad relay uninstall root@${OLD} --gone has this computer forget it.\n`);
    three.server.set({ "ssh-fails": undefined });
    await three.starts();
    for (const gone of [true, undefined] as const) {
      s.write(both);
      const { code, text } = await three.run(uninstallRelay, `root@${OLD}`, ["y"], { gone });
      expect({ gone, code, monadd: text.includes("monadd"), note: s.note(), calls: s.state.calls }).toEqual({ gone, code: 0, monadd: false, note: second, calls: [s.byName] });
    }
    expect((await three.run(relayStatus, `root@${OLD}`)).text).toContain(`At root@${OLD} `);
  });

  test("the same server by its number and by its name is one, before and after", async () => {
    const s = person();
    const one = s.server();
    expect((await one.install(`root@${OLD}`)).code).toBe(0);
    expect((await one.install(`root@${NAME}`)).code).toBe(0);
    const note = { server: `root@${NAME}`, address: s.byName, at: [OLD] };
    expect(s.note()).toEqual(note);
    // By now the name leads elsewhere, and the number still leads there.
    leadsTo = NEW;
    expect((await one.run(uninstallRelay, `root@${OLD}`)).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: undefined, calls: [] });
  });

  test("so it is where a name of the person's own for ssh leads to the new one too", async () => {
    const s = person();
    const [one, two] = [s.server(), s.server()];
    one.server.set({ "as-typed": undefined, host: OLD });
    expect((await one.install("box", { address: NAME })).code).toBe(0);
    const first = { server: "box", address: s.byName, named: true, at: [OLD] };
    expect(s.note()).toEqual(first);
    await one.server.remove();
    leadsTo = NEW;
    two.server.set({ "as-typed": undefined, host: NEW });
    const { code, text } = await two.install("box", { address: NAME });
    expect({ code, note: s.note() }).toEqual({ code: 0, note: { ...first, at: [NEW], before: first } });
    expect(text).toContain(`Take it off: monad relay uninstall ${OLD}\n`);
  });

  test("no server leaves the note without a word, where there were two already", async () => {
    // Both were ordered, and the name leads from the older one to the present one. Then to the present one with ssh.
    const s = person();
    const one = s.server();
    await one.starts();
    leadsTo = NEW;
    const present = { address: `[${NEW}]:${s.port}`, named: true as const };
    const before = { address: s.byName, named: true as const, at: [OLD] };
    for (const bySsh of [false, true]) {
      s.write({ ...present, before });
      s.state.calls = [present.address];
      const { code, text } = bySsh ? await one.install(`root@${NEW}`, { address: NAME }) : await one.order(NAME);
      const next = { ...(bySsh ? { server: `root@${NEW}` } : {}), address: s.byName, named: true, at: [NEW] };
      expect({ bySsh, code, note: s.note() }).toEqual({ bySsh, code: 0, note: { ...next, before } });
      expect(plan(text)).toContain(ORDERED_BEFORE(OLD));
      expect(text).not.toContain("Nothing is left behind");
      // At the end too, with what there is to do.
      expect(text.split("Go on? [y/N] ")[1]).toContain(`monad relay uninstall ${OLD} --gone`);
    }
  });

  test("an order that is open is no part of the old server, also where the name of that one leads to it now", async () => {
    const s = person();
    const one = s.server();
    leadsTo = NEW;
    const ordered = { host: NEW, ports: [443] };
    for (const at of [[OLD], undefined]) {
      s.write({ server: "root@198.51.100.9", address: s.byName, named: true, ...(at ? { at } : {}), ordered });
      const { code } = await one.run(uninstallRelay, "root@198.51.100.9", ["y"], { gone: true });
      expect({ code, note: s.note() }).toEqual({ code: 0, note: { ordered } });
    }
    // Where the numbers say that it is the one that is gone, its order is gone with it.
    s.write({ server: "root@198.51.100.9", address: s.byName, named: true, at: [NEW], ordered });
    expect((await one.run(uninstallRelay, "root@198.51.100.9", ["y"], { gone: true })).code).toBe(0);
    expect(s.note()).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("a note that does not say where a name led", () => {
  test("is read as before, and where nobody can know it, that is said and nothing is forgotten", async () => {
    const s = person();
    const one = s.server();
    await one.starts();
    s.write({ address: s.byName, named: true });
    s.state.calls = [s.byName];
    const { code, text } = await one.order(NAME);
    expect({ code, note: s.note() }).toEqual({ code: 0, note: { address: s.byName, named: true, at: [OLD] } });
    expect(text).toContain(`\n${PERHAPS}`);
    expect(text).not.toContain("Nothing is left behind");
    // From then on it is known.
    expect((await one.order(NAME)).text).not.toContain("monad cannot tell");
  });

  test("with ssh, the relay that is there says that it is the one, and where none is there nobody knows it", async () => {
    const s = person();
    const [one, two] = [s.server(), s.server()];
    expect((await one.install(`root@${OLD}`, { address: NAME })).code).toBe(0);
    const word = { server: `root@${NAME}`, address: s.byName, named: true as const };
    s.write(word);
    expect((await one.install(`root@${NAME}`)).text).not.toContain("monad cannot tell");
    await one.server.remove();
    leadsTo = NEW;
    s.write(word);
    expect(plan((await two.install(`root@${NAME}`)).text)).toContain(PERHAPS);

    // One that was ordered stays in the note then: nobody but the person can end it.
    const three = s.server();
    await two.server.remove();
    const ordered = { address: s.byName, named: true as const };
    s.write(ordered);
    const { text } = await three.install(`root@${NAME}`);
    expect(s.note()).toEqual({ server: `root@${NAME}`, address: s.byName, named: true, at: [NEW], before: ordered });
    expect(plan(text)).toContain(`${ORDERED_BEFORE(NAME)}. This computer calls its relay no more then, so delete it at the provider, unless the new relay is on it, because it only got another address, or another computer of yours uses it. Then this computer forgets it with: monad relay uninstall ${NAME} --gone\n`);
    expect((await three.run(uninstallRelay, NAME, ["y"], { gone: true })).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: { server: `root@${NAME}`, address: s.byName, named: true, at: [NEW] }, calls: [s.byName] });
  });

  test("keeps an order of the same name when the server is forgotten, and says so", async () => {
    const s = person();
    const ordered = { host: NAME, ports: [443], at: [NEW] };
    s.write({ address: s.byName, named: true, ordered });
    const { code, text } = await s.server().run(uninstallRelay, NAME, ["y"], { gone: true });
    expect({ code, note: s.note() }).toEqual({ code: 0, note: { ordered } });
    expect(text).toContain(`\nThe server that you ordered, ${NAME}, stays noted. To have this computer forget that one: monad relay uninstall ${NAME} --gone\n`);
  });

  test("and one whose numbers are none is not what install wrote", async () => {
    const s = person();
    for (const at of [[], ["nowhere"], "127.0.0.1", [7]]) {
      writeFileSync(join(s.home, "relay.json"), JSON.stringify({ address: s.byName, at }));
      const said = await s.server().run(relayStatus, undefined).then(() => "", String);
      expect(said).toContain("is not what monad relay install wrote");
    }
  });
});

describe.skipIf(process.platform === "win32")("two servers at one address, and then a third one", () => {
  afterEach(endDaemons);

  test("the end has how each of them is ended, also of the one that leaves the note", async () => {
    const s = await computer("Pocket");
    const [a, b, c] = [s.serverAt(TARGETS[0]), s.serverAt(TARGETS[1]), s.serverAt(TARGETS[2])];
    expect((await a.install()).code).toBe(0);
    await s.asks(s.phones[0] as TestPhone, a.port);
    await a.server.remove();
    await waitFor(async () => (await s.ways()).relay?.state === "unreachable", "the end of the line");
    expect((await b.install(["y"], { port: a.port })).code).toBe(0);
    const atOne = { ...s.noted(b), address: a.address };
    expect(s.note()).toEqual({ ...atOne, before: s.noted(a) });

    const { code, text } = await c.install();
    expect({ code, places: await s.places(), note: s.note() }).toEqual({ code: 0, places: [c.address, a.address], note: { ...s.noted(c), before: atOne } });
    const [before = "", end = ""] = text.split("Go on? [y/N] ");
    expect(before).toContain(`\nWhat monad put on ${b.target} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. Once your phones know the new one: monad relay uninstall ${b.target}\n`);
    // Only one of the two can have the line of that address.
    expect(before).toContain(`\nWhat monad put on ${a.target} is not taken off by that: if that server still runs, a relay there stays open to everybody, also when nobody uses it. Nothing calls it any more then, so take it off: monad relay uninstall ${a.target}\n`);
    expect(end).toContain(`this ends the line to the old one: monad relay uninstall ${b.target}\n`);
    expect(end).toContain(`\nWhat monad put on ${a.target} is still there too, if that server is, and nothing calls it any more. Take it off: monad relay uninstall ${a.target}\n`);
  });
});
