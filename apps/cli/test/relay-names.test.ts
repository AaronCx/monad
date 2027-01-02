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
/** Where nobody is, for an old server that no command here gets to, and where only ssh gets to, through a VPN. */
const [GONE, VPN] = ["198.51.100.5", "100.64.1.1"];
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
    const deps = (terminal: FakeTerminal) => ({ ...one.deps(terminal), isPublic: (address: string) => address !== VPN });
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
      text: [`There is no relay at ${by}.`, `This computer has a note of another server by that name, which was at ${OLD}, and it stays. To end that one: monad relay uninstall root@${OLD}`, ""],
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

describe.skipIf(process.platform === "win32")("a name that leads to another server now, and the command that is printed for the old one", () => {
  const BY_NAME = `root@${NAME}`;
  const ENDS_OLD = `monad relay uninstall root@${OLD}`;
  const LATER = "unless the new relay is on it, because it only got another address, or another computer of yours uses it";

  test("has the number for ssh too, and by the name nothing of the new one ends", async () => {
    const s = person();
    const [one, two] = [s.server(), s.server()];
    expect((await one.install(BY_NAME)).code).toBe(0);
    const first = { server: BY_NAME, address: s.byName, at: [OLD] };
    await one.server.remove();
    expect((await two.install(`root@${NEW}`)).code).toBe(0);
    leadsTo = NEW;
    // As the end of that install advises it.
    const { code, text } = await two.install(`root@${NEW}`, { address: NAME });
    const second = { server: `root@${NEW}`, address: s.byName, named: true as const, at: [NEW] };
    expect({ code, note: s.note() }).toEqual({ code: 0, note: { ...second, before: first } });
    expect(plan(text)).toContain(`\nWhat monad put on root@${OLD} is not taken off by that: `);
    expect(text.split("Go on? [y/N] ")[1]).toContain(`Take it off: ${ENDS_OLD}\n`);

    const byNumber = { server: `root@${NEW}`, address: `[${NEW}]:${s.port}` };
    const ordered = { address: byNumber.address, named: true as const };
    const files = two.server.files();
    const states: Array<{ note: Note & Partial<Note["saved"]>; calls: string[]; phones: number; ends: string }> = [
      { note: { ...second, before: first }, calls: [s.byName], phones: 0, ends: `monad relay uninstall root@${NEW}` },
      // The name was led there first, and then the new one came by its number.
      { note: { ...byNumber, before: first }, calls: [byNumber.address], phones: 0, ends: `monad relay uninstall root@${NEW}` },
      // monadd calls both, and the name moves.
      { note: { ...byNumber, before: first }, calls: [byNumber.address, s.byName], phones: 1, ends: `monad relay uninstall root@${NEW}` },
      { note: { ...ordered, before: first }, calls: [ordered.address], phones: 0, ends: `delete its server at the provider, unless another computer of yours uses it, and then run: monad relay uninstall ${NEW} --gone` },
    ];
    for (const { note, calls, phones, ends } of states) {
      s.write(note);
      Object.assign(s.state, { calls, phones });
      const status = await two.run(relayStatus, undefined);
      expect(status.text).toContain(`: ${ENDS_OLD}\n`);
      const which = await two.run(uninstallRelay, undefined, []);
      expect(which.text).toContain(`\nTo end the old one, at ${s.byName}: ${ENDS_OLD}\nTo end the present one, at ${calls[0]}: ${ends}\n`);
      expect(`${status.text}${which.text}`).not.toContain(`uninstall ${BY_NAME}`);

      const named = await two.run(uninstallRelay, BY_NAME, [], { yes: true });
      expect({ ...named, note: s.note(), calls: s.state.calls, files: two.server.files() }).toEqual({
        code: 1,
        text: `${BY_NAME} leads to the server of the relay at ${calls[0]} now, and this computer's note has that as the name of another one. Nothing was changed.
To end the one there: ${ends}
To end the other one: ${ENDS_OLD}
`,
        note: JSON.parse(JSON.stringify(note)),
        calls,
        files,
      });
    }
  });

  test("so the way back to it has the number, and that leads there", async () => {
    const s = person([], 1);
    const [one, two] = [s.server(), s.server()];
    expect((await one.install(BY_NAME)).code).toBe(0);
    const port = ownPort();
    const now = `[${NEW}]:${port}`;
    leadsTo = NEW;
    const { text } = await two.install(`root@${NEW}`, { port });
    expect(s.state.calls).toEqual([now, s.byName]);
    expect(text).toContain(`To go back, run monad relay install root@${OLD} --address ${OLD}. `);
    expect((await one.install(`root@${OLD}`, { address: OLD })).code).toBe(0);
    expect({ calls: s.state.calls, note: s.note() }).toEqual({
      calls: [`${OLD}:${s.port}`, now],
      note: { server: `root@${OLD}`, address: `${OLD}:${s.port}`, named: true, before: { server: `root@${NEW}`, address: now } },
    });
    // The same without ssh. The name in its word for ssh is no good any more from then on, so the note has the number there too.
    const first = { server: BY_NAME, address: s.byName, at: [OLD] };
    s.write({ server: `root@${NEW}`, address: now, before: first });
    s.state.calls = [now, s.byName];
    expect((await one.order(OLD)).code).toBe(0);
    expect(s.note()).toEqual({ server: `root@${OLD}`, address: `${OLD}:${s.port}`, named: true, before: { server: `root@${NEW}`, address: now } });
  });

  test("and who is to delete a server at its provider reads the number of the old one", async () => {
    const s = person([], 1);
    const one = s.server();
    await one.starts();
    leadsTo = NEW;
    const first = { address: s.byName, named: true as const, at: [GONE] };
    s.write(first);
    s.state.calls = [s.byName];
    const ends = `monad relay uninstall ${GONE} --gone`;
    const alone = await one.run(relayStatus, undefined);
    expect(alone.text).toContain(`monad never signed in to your server at ${GONE}, `);

    const { code, text } = await one.order(NEW);
    const second = { address: `[${NEW}]:${s.port}`, named: true };
    expect({ code, note: s.note() }).toEqual({ code: 0, note: { ...second, before: first } });
    expect(plan(text)).toContain(`If your server at ${GONE} still runs, it costs what it costs. This computer calls its relay no more then, so delete it at the provider, ${LATER}. Then this computer forgets it with: ${ends}\n`);
    expect(text).not.toContain(`server at ${NAME}`);
    expect((await one.run(relayStatus, undefined)).text).toContain(
      `\nThere is a note here of the relay from before too, at ${s.byName} when that led to ${GONE}, and monadd does not call that one. If the server still runs, delete it at the provider, ${LATER}. Then this computer forgets it with: ${ends}\n`,
    );
    expect((await one.run(uninstallRelay, undefined, [])).text).toContain(`\nTo end the old one, at ${s.byName}: delete its server, ${GONE}, at the provider, ${LATER}, and then run: ${ends}\n`);

    // While monadd calls it too, the line by that name can be one to the new one.
    s.state.calls = [second.address, s.byName];
    expect((await one.run(relayStatus, undefined)).text).toContain(`\nEvery phone has heard of the new one, so delete the server of the old one, ${GONE}, at the provider, ${LATER}, and then this ends the line to it: ${ends}\n`);
  });

  test("where a word of the person's own for ssh leads to another number, that is another server", async () => {
    const s = person([], 1);
    const [one, two] = [s.server(), s.server()];
    one.server.set({ "as-typed": undefined, host: OLD });
    expect((await one.install("box")).code).toBe(0);
    const first = { server: "box", address: `${OLD}:${s.port}` };
    expect(s.note()).toEqual(first);
    await one.server.remove();
    two.server.set({ "as-typed": undefined, host: NEW });
    const none = await two.run(uninstallRelay, "box", []);
    expect({ code: none.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: first, calls: [first.address] });
    expect(none.text).toEndWith(`There is no relay at box.\nThis computer has a note of another server by that name, which was at ${OLD}, and it stays. To end that one: monad relay uninstall ${OLD}\n`);

    const { code, text } = await two.install("box");
    const second = { server: "box", address: `[${NEW}]:${s.port}` };
    expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: { ...second, before: first }, calls: [second.address, first.address] });
    expect(text).toContain(`\nWhat monad put on ${OLD} is not taken off by that: `);
    expect(text).not.toContain("will not any more");
    // By the word the new one ends, as the note has it, and before the yes stands which other one has it too.
    const off = await two.run(uninstallRelay, "box");
    expect({ code: off.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: first, calls: [first.address] });
    expect(plan(off.text)).toContain(`\nThis computer has a note of another server by that name, which was at ${OLD}, and it stays. To end that one: monad relay uninstall ${OLD}\n`);
  });

  test("a name that somebody gave stays where the server got another number, and ssh and the name both lead there", async () => {
    const s = person();
    const one = s.server();
    await one.starts();
    one.server.set({ "as-typed": undefined, host: NEW });
    leadsTo = NEW;
    const first = { server: "box", address: s.byName, named: true as const, at: [GONE] };
    s.write(first);
    s.state.calls = [s.byName];
    expect((await one.install("box")).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: { ...first, at: [NEW], before: first }, calls: [s.byName] });
    // Where the name leads elsewhere, it is none of this server's any more.
    leadsTo = OLD;
    s.write(first);
    expect((await one.install("box")).code).toBe(0);
    expect(s.note()).toEqual({ server: "box", address: `[${NEW}]:${s.port}`, before: first });
  });

  test("an order whose name was led to the right number since goes on by Enter, and the other number is said", async () => {
    const s = person();
    const one = s.server();
    await one.starts();
    leadsTo = NEW;
    s.write({ ordered: { host: NAME, ports: [s.port], at: [GONE] } });
    const terminal = new FakeTerminal({ answers: [""] });
    const code = await orderRelay({ ...one.deps(terminal), isPublic: () => true }, { ports: [s.port], allow: [], yes: false }, async () => 7);
    expect({ code, asked: terminal.questions, note: s.note() }).toEqual({
      code: 0,
      asked: [`You ordered a server, ${NAME}, whose relay monadd does not call yet. Go on with it? [Y/n] `],
      note: { address: s.byName, named: true, at: [NEW] },
    });
    expect(terminal.output).toContain(`\n${NAME} led to ${GONE} when this was noted. If a server of yours runs there, it goes on, and costs what it costs, until you delete it at the provider.\n`);
    expect(terminal.output).not.toContain("noted no more");
  });

  test("and who wants an order no more is told a command that finds it, also where an old relay has the same name", async () => {
    const s = person();
    const one = s.server();
    leadsTo = NEW;
    const saved = { server: `root@${GONE}`, address: s.byName, named: true as const, at: [GONE] };
    s.write({ ...saved, ordered: { host: NAME, ports: [s.port], at: [NEW] } });
    const terminal = new FakeTerminal({ answers: ["n", undefined] });
    expect(await orderRelay({ ...one.deps(terminal), isPublic: () => true }, { ports: [s.port], allow: [], yes: false }, async () => 7)).toBe(130);
    const target = /and then run: monad relay uninstall (\S+) --gone\n/.exec(terminal.output)?.[1];
    expect(target).toBe(NEW);
    expect((await one.run(uninstallRelay, target, ["y"], { gone: true })).code).toBe(0);
    expect(s.note()).toEqual(saved);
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

  test("where ssh goes another way than phones, the same name is not taken for a second server", async () => {
    // The word for ssh is one of the person's own, or the number in the VPN itself. Neither says where phones are led.
    for (const target of ["box", `root@${VPN}`]) {
      const s = person();
      const one = s.server();
      one.server.set({ "as-typed": undefined, host: VPN });
      expect((await one.install(target, { address: NAME })).code).toBe(0);
      const note = { server: target, address: s.byName, named: true as const };
      expect(s.note()).toEqual(note);
      const { code, text } = await one.order(NAME);
      expect({ target, code, note: s.note() }).toEqual({ target, code: 0, note });
      expect(plan(text)).toContain(`\n${PERHAPS}`);
      expect(text).not.toContain("never signed in");
      expect(text).not.toContain("Nothing is left behind");
      expect((await one.run(relayStatus, undefined)).text).not.toContain("from before");

      // Where an install with the name of another one for ssh made two of it, nobody says for sure that they are two.
      const twice = { address: s.byName, named: true as const, at: [OLD], before: note };
      s.write(twice);
      expect((await one.run(relayStatus, undefined)).text).toEndWith(`on ${target}, which had the same address. This takes it off its server, unless the new one is on that server too: monad relay uninstall ${target}\n`);
      const no = await one.run(uninstallRelay, target, ["n"]);
      expect({ code: no.code, note: s.note() }).toEqual({ code: 1, note: twice });
      expect(no.text).toContain(`\nmonad cannot tell whether that is the relay at ${s.byName} too, which monadd calls. If it is, no phone gets through that one then.\n`);
      s.write(note);
      const off = await one.run(uninstallRelay, target);
      expect({ code: off.code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: undefined, calls: [] });
      expect(plan(off.text)).toContain("monadd then calls no relay");
    }
  });

  test("a relay there that does not know this computer is no proof, and uninstall says it too where it finds none", async () => {
    const s = person();
    leadsTo = NEW;
    const word = { server: `root@${NAME}`, address: s.byName, named: true as const };
    const ordered = { address: s.byName, named: true as const };
    for (const [note, left] of [[word, undefined], [ordered, ordered]] as const) {
      s.write(note);
      s.state.calls = [s.byName];
      const { code, text } = await s.server().run(uninstallRelay, `root@${NAME}`);
      expect({ code, note: s.note(), calls: s.state.calls }).toEqual({ code: 0, note: left, calls: [] });
      expect(plan(text)).toContain(`\n${PERHAPS}`);
      expect(plan(text).includes(`\nThat one stays noted. To have this computer forget it: monad relay uninstall ${NAME} --gone\n`)).toBe(left !== undefined);
    }

    for (const [note, before] of [[word, undefined], [ordered, ordered]] as const) {
      const one = s.server();
      expect((await one.server.start(pastedScript([s.port], [`m-${"0".repeat(32)}`]))).code).toBe(0);
      s.write(note);
      const { text } = await one.install(`root@${NAME}`);
      expect(plan(text)).toContain("a relay of monad's already, also for one other computer.");
      expect(plan(text)).toContain(before ? `${ORDERED_BEFORE(NAME)}. ` : PERHAPS);
      expect(s.note()).toEqual({ server: `root@${NAME}`, address: s.byName, named: true, at: [NEW], ...(before && { before }) });
      await one.server.remove();
    }
  });

  test("with a word for ssh that leads to the present server now: nothing ends by it, and the old one can be forgotten", async () => {
    const s = person();
    const one = s.server();
    await one.starts();
    leadsTo = NEW;
    const [by, now] = [`root@${NAME}`, { server: `root@${NEW}`, address: `[${NEW}]:${s.port}` }];
    s.write({ ...now, before: { server: by, address: s.byName } });
    s.state.calls = [now.address];
    const files = one.server.files();
    expect((await one.run(relayStatus, undefined)).text).toEndWith(`This takes it off its server, unless the new one is on that server too: monad relay uninstall ${by}\n`);
    expect({ ...(await one.run(uninstallRelay, by, [], { yes: true })), calls: s.state.calls, files: one.server.files() }).toEqual({
      code: 1,
      text: `${by} leads to the server of the relay at ${now.address} now, and this computer's note has that as the name of another one. Nothing was changed.
To end the one there: monad relay uninstall root@${NEW}
Where the other one is monad does not know, and it can be the same server. To have this computer forget it: monad relay uninstall ${by} --gone
`,
      calls: [now.address],
      files,
    });
    expect((await one.run(uninstallRelay, by, ["y"], { gone: true })).code).toBe(0);
    expect({ note: s.note(), calls: s.state.calls }).toEqual({ note: now, calls: [now.address] });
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
