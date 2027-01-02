import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRelayHere, relayHereNote, relayHerePath } from "@aaroncx/engine";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { pidAlive } from "../src/daemon.ts";
import { parseRelayServerFlags } from "../src/relay-command.ts";
import { allowComputer, installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { RELAY_JOB, thisMac } from "../src/relay-mac.ts";
import { readNote, writeNote } from "../src/relay-note.ts";
import type { RelayDeps } from "../src/relay-reach.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, newHome, nothing, scripted, TARGET } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { ALL, alone, GO_ON, IS_OPEN, HOME_IS, inOrder, isMac, listensAt, made, macWith, NOT_BACK, OWN_NAME, withThisMac } from "./fixtures/relay-here-around.ts";
import { computer } from "./fixtures/relay-phones.ts";

/**
 * `monad relay install --here` (decision record 0023, "The Mac at home as the relay"): this Mac is the relay, and no server. Here is
 * what the person reads and answers, with a monad that was compiled here, a made-up launchd and a made-up router
 * (fixtures/relay-here-around.ts). The job itself is in relay-mac.test.ts.
 */

setDefaultTimeout(120_000);
withThisMac();

/** What is there of a relay of which no phone was told. */
const JOB_ALONE = ALL.slice(0, 4);

describe.if(isMac)("this Mac as the relay", () => {
  test("from the yes to a phone that comes through: the job, the door at home, the one port by hand, and the proof", async () => {
    const { home, control, phones, asks, ways, list } = await computer("Pocket");
    const { run, port, address, left, note, pid, mac, answers } = macWith(control, home);
    const isOpen = async () => {
      // The relay is there by now. But no phone hears of it while its port can be closed.
      expect({ answers: await answers(), ways: await ways(), left: left() }).toEqual({ answers: true, ways: { home: false, ways: [] }, left: JOB_ALONE });
      return "";
    };
    const terminal = new FakeTerminal({ answers: ["y", isOpen] });
    const running = run(installRelay, [], { here: true, port }, terminal);
    await waitFor(() => terminal.output.includes("This waits now until a phone comes through"), "the end of the install", 60_000);
    // Until it comes, it is not said that it would.
    expect(terminal.output).not.toMatch(/came through|port is open\./);
    await asks(phones[0] as (typeof phones)[0], port);
    const { code, text, asked } = await running;
    expect({ code, asked, left: left(), note: note() }).toEqual({ code: 0, asked: [GO_ON, IS_OPEN], left: ALL, note: { here: true, address } });
    expect(await ways()).toMatchObject({ home: true, relay: { address, state: "here" } });
    expect({ isCalledHere: readRelayHere(relayHerePath({ MONAD_HOME: home })), names: mac.job()?.names.length, pid: await mac.runs() }).toEqual({
      isCalledHere: address,
      names: 1,
      pid: { pid: pid() as number, since: expect.any(Date) as never, isOlder: false },
    });
    inOrder(
      text,
      "monad asks your router which address your home has in the internet. That changes nothing there, and takes 10 seconds at most.",
      "This makes this Mac the relay",
      "It needs no server, and costs nothing.",
      `have launchd run the relay as the job ${RELAY_JOB}`,
      "keep it in Apple's sandbox",
      `let everybody knock at port ${port} of this Mac: from this moment on who is in your home network, and the whole internet once your router lets the port in`,
      "switch on monad's door for the home network too, on port 7333",
      "To take it back: monad relay uninstall --here",
      `Your phones are told the address of your home, ${address}`,
      "A stranger who knocks can keep your phones out",
      "It works while this Mac runs and is awake and you are signed in.",
      GO_ON,
      `The relay runs on this Mac, at port ${port}.`,
      "Now your router, the box at home that makes your internet, has to let your phones in.",
      `from outside (external):  ${port}`,
      "this Mac, 192.168.50.20 (its name is studio.local)",
      IS_OPEN,
      "The door for the home network is open",
      "The line to the relay on this Mac stands.",
      "After a restart, also one for an update of macOS, the relay is back once you have signed in at the screen of this Mac.",
      "Your phone is still to try. monad cannot see from here whether your router and your provider let it in.",
      "  2. Switch off Wi-Fi on the phone, and Tailscale too if it is there.",
      "it works over mobile data",
      "This waits now until a phone comes through the relay",
      "Pocket came through the relay on ",
    );
    expect(text).not.toMatch(/server itself|this computer only|No phone has come|UPnP|device expose --relay/);
    // Not as a fault: that it is found here is how it has to be.
    expect(await list()).toContain(`The line to the relay on this Mac stands. Your phones are told that it is at ${address}.\n`);

    const status = await run(relayStatus);
    expect(status.code).toBe(0);
    inOrder(
      status.text,
      `On this Mac the relay runs as the job ${RELAY_JOB}, at port ${port}, since `,
      `(pid ${pid()}), for:\n  m-`,
      "  (this computer)\n",
      "Your home has the address ::1, as your router says",
      "Pocket came through it last, on ",
    );
    // A phone has shown it, so it is no question any more.
    expect(status.text).not.toMatch(/makes a server of yours one|never signed in|not at|can show|Press Enter|Open one port/);

    // And what a phone has shown needs no proof a second time.
    const again = await run(installRelay, ["y"], { here: true });
    expect({ code: again.code, asked: again.asked, ways: (await ways()).relay?.state }).toEqual({ code: 0, asked: [GO_ON], ways: "here" });
    inOrder(again.text, "This Mac is the relay already. This renews it.", GO_ON, `Port ${port} has to stay open in your router, to this Mac, which is at 192.168.50.20 now.`);
    expect(again.text).not.toMatch(/Your phone is still to try|This waits|No phone has come|Open one port|After a restart|finds nobody/);

    const gone = await run(uninstallRelay, ["y"]);
    expect({ code: gone.code, left: left(), pid: pid(), ways: await ways() }).toEqual({ code: 0, left: [], pid: undefined, ways: { home: true, ways: [expect.objectContaining({ kind: "home" }) as never] } });
    inOrder(gone.text, "This ends the relay on this Mac and takes its files away", "monadd then calls no relay", `If port ${port} is open in your router, close it there`, "The door for the home network stays as it is.");
  });

  test("Ctrl-C ends the waiting and nothing else, and then it is said what to look at", async () => {
    const { home, control, ways } = await computer("Pocket");
    const { run, port, pid, address, said, install } = macWith(control, home);
    said.firewall = "on";
    const terminal = new FakeTerminal({ answers: ["y", ""] });
    const running = run(installRelay, [], { here: true, port }, terminal);
    await waitFor(() => terminal.output.includes("This waits now until a phone comes through"), "the end of the install", 60_000);
    terminal.pressCtrlC();
    const { code, text } = await running;
    expect({ code, runs: pidAlive(pid() as number), state: (await ways()).relay?.state }).toEqual({ code: 0, runs: true, state: "here" });
    inOrder(text, `This Mac's own firewall is on, so macOS can keep everybody from the relay until you allow it. It may ask at the screen when somebody knocks for the first time: take "Allow". Or do it now, in System Settings, Network, Firewall, Options: add ${made.monad} there`, IS_OPEN, "No phone has come through the relay yet.", "If the phone finds nobody, look at these, the most likely first:", `  1. The port in the router: ${port} outside and inside, TCP, to this Mac, 192.168.50.20.`, `Your phones are told ${address}`, "  3. A second router", "  4. This Mac.", "  5. Your provider.");
    expect(text.split("own firewall is on")).toHaveLength(2);
    // Without a terminal nobody waits, and the same is said.
    const again = await install({ port: undefined });
    expect({ code: again.code, waits: again.text.includes("This waits") }).toEqual({ code: 0, waits: false });
    expect(again.text).toContain("If the phone finds nobody, look at these");
    // That the port is open was said before, so the steps are not shown again.
    expect(again.text).toContain(`Port ${port} has to stay open in your router, to this Mac, which is at 192.168.50.20 now.`);
    expect(again.text).not.toMatch(/Open one port|--yes counts/);
  });

  test("until the person says that the port is open no phone is told of the relay, and every run and status show how to open it", async () => {
    const { run, port, told, address, left, pid, mac, install, answers, jobs, launchctl } = alone();
    const later = await run(installRelay, ["y", undefined], { here: true, port, address: OWN_NAME, allow: [newKey().name] });
    expect({ code: later.code, told, left: left(), answers: await answers() }).toEqual({ code: 1, told: [], left: JOB_ALONE, answers: true });
    const named = `monad relay install --here --port ${port} --allow ${mac.job()?.names[1]} --address ${OWN_NAME}`;
    inOrder(later.text, IS_OPEN, "Your phones were not told of the relay. The relay goes on running on this Mac, open to everybody.", `To go on from here, run: ${named}`, "To take it away: monad relay uninstall --here");

    const status = await run(relayStatus);
    expect(status.code).toBe(1);
    inOrder(
      status.text,
      "monadd calls no relay.",
      `On this Mac the relay runs as the job ${RELAY_JOB}, at port ${port}, since `,
      `  ${mac.job()?.names[0]}  (this computer)\n  ${mac.job()?.names[1]}\n`,
      `Your phones are not told of port ${port} yet.\n`,
      `from outside (external):  ${port}`,
      "When it is open, run: monad relay install --here",
      "To take the relay away: monad relay uninstall --here",
    );
    expect(status.text).not.toMatch(/nobody can make anything|came through|phone without Wi-Fi/);
    // Nothing can be said to another computer either, but how this goes on.
    const other = await run(allowComputer, [], { name: newKey().name, here: true });
    expect({ code: other.code, names: mac.job()?.names.length }).toEqual({ code: 1, names: 2 });
    expect(other.text).toContain("Your phones are not told of the relay on this Mac yet. First go on with that: monad relay install --here\nNothing was changed.");

    const then = await run(installRelay, ["y", ""], { here: true });
    const byName = `${OWN_NAME}:${port}`;
    expect({ code: then.code, asked: then.asked, told, left: left() }).toEqual({ code: 0, asked: [GO_ON, IS_OPEN], told: [byName], left: ALL });
    inOrder(then.text, `The relay runs on this Mac already, and your phones are not told of it. This renews it, and has them told ${byName} once you say that the port is open.`, "Open one port", IS_OPEN);
    expect((await run(uninstallRelay, ["y"], { here: true })).code).toBe(0);

    // What runs is ended also where nobody was told of it.
    await run(installRelay, ["y", undefined], { here: true, port, allow: [newKey().name] });
    const gone = await run(uninstallRelay, ["y"], { here: true });
    expect(gone.text).toContain("It is there for one other computer too, which loses it.");
    expect({ code: gone.code, pid: pid(), left: left(), told }).toEqual({ code: 0, pid: undefined, left: [], told: [byName, null] });
    // The job is gone without monad, and there is only the note of an address that nobody was told.
    await run(installRelay, ["y", undefined], { here: true, port });
    process.kill(pid() as number, "SIGKILL");
    rmSync(join(jobs, `${RELAY_JOB}.plist`));
    rmSync(join(launchctl, `${RELAY_JOB}.pid`));
    expect({ code: (await run(uninstallRelay, ["y"], { here: true })).code, left: left() }).toEqual({ code: 0, left: [] });
    // A script cannot press Enter, so it says both with one word.
    const byScript = await install();
    expect({ code: byScript.code, told: told.at(-1) }).toEqual({ code: 0, told: address });
    inOrder(byScript.text, "Open one port", "Here is no terminal, so --yes counts as your word that the port is open.");
  });

  test("Ctrl-C at the question for the port loses nothing: the plain command goes on with the address and the other computers", async () => {
    const { name } = newKey();
    for (const outer of [HOME_IS, { kind: "none" }] as const) {
      const { run, port, told } = alone(outer);
      expect((await run(installRelay, ["y", undefined], { here: true, port, address: OWN_NAME, allow: [name] })).code).toBe(1);
      const then = await run(installRelay, ["y", ""], { here: true });
      expect({ outer, code: then.code, told }).toEqual({ outer, code: 0, told: [`${OWN_NAME}:${port}`] });
      // Of that computer nothing was said before, because there was no address to say.
      expect(then.text).toContain(`On the computer ${name}, run: monad device expose --relay ${OWN_NAME}:${port}\n`);
      // And only once: with the address that it has now everything was said.
      expect((await run(installRelay, ["y"], { here: true })).text).not.toContain("On the computer");
    }
  });

  test("only Enter or a yes says that the port is open: who types no has not opened it", async () => {
    for (const [typed, isOpen] of [["no", false], ["n", false], ["what port?", false], ["", true], ["y", true], [" YES ", true]] as const) {
      const { run, port, told, address } = alone();
      const { code, text } = await run(installRelay, ["y", typed], { here: true, port });
      expect({ typed, code, told }).toEqual({ typed, code: isOpen ? 0 : 1, told: isOpen ? [address] : [] });
      expect(text.includes("Your phones were not told of the relay.")).toBe(!isOpen);
    }
  });

  test("an install that breaks off behind the yes says that the relay runs, and how it goes on and away", async () => {
    const { deps, mac, home, port, run, told, control } = alone();
    const broken = async (setRelay: () => Promise<unknown>, isGone = false) => {
      const terminal = new FakeTerminal({ answers: ["y"] });
      // Ctrl-C does not reach what starts the relay, or nobody would know what is there.
      let [isGuarded, wasGuarded] = [false, false];
      terminal.toTheEnd = async (work) => {
        isGuarded = true;
        const done = await work();
        isGuarded = false;
        return done;
      };
      const put: typeof mac.put = async (wanted) => {
        wasGuarded = isGuarded;
        return await mac.put(wanted);
      };
      terminal.ask = async (question) => {
        terminal.write(`${question}\n`);
        return question === GO_ON ? "y" : "";
      };
      let asked = 0;
      const ways = async () => (isGone && asked++ > 0 ? await Promise.reject(new Error("Unable to connect")) : await control.ways());
      const code = await installRelay({ ...deps(terminal), mac: { ...mac, put }, isPublic: () => true, control: { ...control, setHome: async () => await control.ways(), setRelay: setRelay as never, ways } }, { ...nothing, here: true, port, address: "127.0.0.1" });
      expect({ code, wasGuarded, told }).toEqual({ code: 1, wasGuarded: true, told: [] });
      inOrder(terminal.output, "is a number from your provider", "The relay goes on running on this Mac, open to everybody.", `To go on from here, run: monad relay install --here --port ${port} --address 127.0.0.1`, "To take it away: monad relay uninstall --here");
      const status = (await run(relayStatus)).text;
      // Nobody told them anything.
      expect(status).not.toMatch(/phones are told|finds nobody|phone without Wi-Fi/);
      return { said: terminal.output, status, note: relayHereNote(relayHerePath({ MONAD_HOME: home })) };
    };
    const [refused, next] = [await broken(async () => ({ ok: false, status: 500, code: "internal", error: "monadd is ending" })), `127.0.0.1:${port}`];
    expect(refused).toEqual({ said: expect.stringContaining("monadd is ending.\n") as never, status: expect.stringContaining(`\nYour phones are not told of port ${port} yet.\n`) as never, note: { next } });
    // The next run says again what nobody has read to the end.
    expect((await broken(async () => await Promise.reject(new Error("Unable to connect")))).said).toContain("Unable to connect.\n");
    // Where monadd ended just then, nobody here knows whether it still took the word. What it says later counts.
    const { status, note } = await broken(async () => await Promise.reject(new Error("Unable to connect")), true);
    expect(note).toEqual({ relay: next, openedAt: expect.any(String) as never });
    expect(status).toEndWith("  (this computer)\nmonadd does not call it, so your phones do not come through it. monad relay install --here changes that, and monad relay uninstall --here takes the relay away.\n");
  });

  test("another port is taken only once it is open, and until then the relay goes on at the one that the phones know", async () => {
    const { install, run, port, address, told, mac, answers, deps, control, note } = alone();
    await install();
    const next = ownPort();
    const all = async () => ({ port: mac.job()?.port, old: await answers(port), next: await answers(next), told: [...told], note: note() });
    const before = { port, old: true, next: false, told: [address], note: { here: true, address } };
    let seen: unknown;
    const says = (answer: string | undefined) => async () => {
      seen = await all();
      return answer;
    };
    const later = await run(installRelay, ["y", says(undefined)], { here: true, port: next });
    expect({ code: later.code, seen, now: await all() }).toEqual({ code: 1, seen: before, now: before });
    inOrder(
      later.text,
      `This Mac is the relay already, at port ${port}. It goes on there until you say that port ${next} is open in your router, and then it moves to that one.`,
      GO_ON,
      `from outside (external):  ${next}`,
      `Leave port ${port} open until the relay has moved.`,
      IS_OPEN,
      `Nothing was changed: the relay goes on at port ${port}. To go on from here, run: monad relay install --here --port ${next}\n`,
    );
    expect(later.text).not.toMatch(/Starting the relay|nobody listens/);

    // Nobody opens one that the relay could not have.
    const taken = ownPort();
    await listensAt(taken, "hello");
    const no = await run(installRelay, ["y"], { here: true, port: taken });
    expect({ code: no.code, asked: no.asked, now: await all() }).toEqual({ code: 1, asked: [GO_ON], now: before });
    expect(no.text).toEndWith(`Another program on this Mac uses port ${taken}. Name a free one with --port.\nNothing was changed.\n`);

    // monadd does not take it, so the phones are told the old one further on. There the relay is again then.
    const terminal = new FakeTerminal({ answers: ["y", ""] });
    const refuses = { ...control, setHome: async () => await control.ways(), setRelay: async () => ({ ok: false, status: 500, code: "internal", error: "monadd is ending" }) as never };
    expect(await installRelay({ ...deps(terminal), mac, isPublic: () => true, control: refuses }, { ...nothing, here: true, port: next })).toBe(1);
    expect(await all()).toEqual(before);
    inOrder(terminal.output, `The relay runs on this Mac, at port ${next}.`, "monadd is ending.", `The relay on this Mac is back at port ${port}, where your phones look for it.`);

    const { code, text } = await run(installRelay, ["y", says("")], { here: true, port: next });
    expect({ code, seen, now: await all() }).toEqual({ code: 0, seen: before, now: { port: next, old: false, next: true, told: [address, `[::1]:${next}`], note: { here: true, address: `[::1]:${next}` } } });
    inOrder(text, IS_OPEN, `The relay runs on this Mac, at port ${next}.`, `If port ${port} is open in your router, close it: nobody listens behind it any more.`);
  });

  test("where no phone was told of it, another port is taken at once, and the old one is to be closed too", async () => {
    const { run, port, told, mac } = alone();
    await run(installRelay, ["y", undefined], { here: true, port });
    const next = ownPort();
    const { code, text } = await run(installRelay, ["y", async () => (mac.job()?.port === next ? "" : undefined)], { here: true, port: next });
    expect({ code, told }).toEqual({ code: 0, told: [`[::1]:${next}`] });
    inOrder(text, "The relay runs on this Mac already, and your phones are not told of it.", `The relay runs on this Mac, at port ${next}.`, IS_OPEN, `If port ${port} is open in your router, close it: nobody listens behind it any more.`);
  });

  test("says what the router's address means before it asks anything, and changes nothing where no phone could come", async () => {
    for (const [outer, said] of [
      [{ kind: "shared", address: "100.72.3.4" }, "your provider shares one address among many homes"],
      [{ kind: "second-router", address: "192.168.50.20" }, "most likely there are two routers at your home"],
      [{ kind: "none" }, "Your router did not say within 10 seconds"],
    ] as const) {
      const { run, port, left, told } = alone(outer);
      const { code, text, asked } = await run(installRelay, [], { here: true, port });
      expect({ code, asked, left: left(), told }).toEqual({ code: 1, asked: [], left: [], told: [] });
      inOrder(text, said, "Nothing was changed.");
    }
    // With an address that the person read at the router it goes on, and two routers need the port twice.
    const { run, port, left } = alone({ kind: "second-router", address: "192.168.50.20" });
    const { code, text } = await run(installRelay, ["n"], { here: true, port, address: "::1" });
    expect({ code, left: left() }).toEqual({ code: 1, left: [] });
    inOrder(text, `Port ${port} has to be open in both: in the first to 192.168.50.20, and in the second to this Mac.`, GO_ON, "Nothing was changed.");
    const local = alone();
    const wrong = await local.run(installRelay, [], { here: true, port: local.port, address: "192.168.50.20" });
    expect({ code: wrong.code, left: local.left() }).toEqual({ code: 1, left: [] });
    expect(wrong.text).toContain("192.168.50.20 works in one network only");
    // Where the router says nothing, this can be what its page shows. So it is no mistake, and the way on is another one.
    const silent = alone({ kind: "none" });
    for (const [typed, said] of [
      ["100.72.3.4", "Ask your provider for an IPv4 address of your own"],
      ["192.168.178.40", 'The simpler one: have the provider\'s box be no router any more, which its page calls "Bridge mode" or "IP Passthrough".'],
    ] as const) {
      const { code, text } = await silent.run(installRelay, [], { here: true, port: silent.port, allow: [newKey().name], address: typed });
      expect({ code, left: silent.left() }).toEqual({ code: 1, left: [] });
      inOrder(text, `You named ${typed}, and that`, said, `run: monad relay install --here --port ${silent.port} --allow m-`, "a small server", "Nothing was changed.");
      expect(text).not.toContain("your router's page shows as the one in the internet");
    }
    const unknown = await local.run(installRelay, [], { here: true, port: local.port, address: NOT_BACK });
    expect({ code: unknown.code, left: local.left() }).toEqual({ code: 1, left: [] });
    expect(unknown.text).toContain(`The name ${NOT_BACK} cannot be looked up, so no phone would find this Mac by it.`);
  });

  test("run again it keeps who is there, renews a monad that was replaced, and tells monadd the home's new address and not the old one beside it", async () => {
    const { home, control, ways, phones, asks, note } = await computer("Pocket");
    const { run, install, port, address, said, mac, pid } = macWith(control, home);
    const [one, other] = [newKey().name, newKey().name];
    expect((await install({ allow: [one] })).code).toBe(0);
    await asks(phones[0] as (typeof phones)[0], port);
    const own = mac.job()?.names[0] as string;
    expect(mac.job()?.names).toEqual([own, one]);

    // A new build in the place of the old one: what runs is the old one until it is started anew.
    const aside = join(made.root, "monad-before");
    renameSync(made.monad, aside);
    Bun.spawnSync(["/bin/cp", aside, made.monad]);
    rmSync(aside);
    expect((await run(relayStatus)).text).toContain("monad was renewed since then, and the relay is still the one from before. monad relay install --here renews it too.");

    said.outer = { kind: "public", address: "127.0.0.1" };
    const status = await run(relayStatus);
    expect(status.text).toContain(`Your home has another address than before: your router says 127.0.0.1, and your phones are told ${address}. So a phone that is out finds nobody. This has them told the new one: monad relay install --here\nThen run on each other computer that uses it: monad device expose --relay 127.0.0.1:${port}\n`);
    // Of an address that is not the home's any more that is no question.
    expect(status.text).not.toMatch(/nobody answers at|a relay answers at|phone without Wi-Fi/);
    const first = pid();
    const { code, text, asked } = await run(installRelay, ["y"], { here: true, allow: [other] });
    expect({ code, asked, names: mac.job()?.names, port: mac.job()?.port, isNew: pid() !== first }).toEqual({ code: 0, asked: [GO_ON], names: [own, one, other], port, isNew: true });
    inOrder(
      text,
      "This Mac is the relay already. This renews it.",
      `give a line at the relay to ${other} too`,
      // Both addresses lead to this relay or to nobody, so there is none that monadd would go on calling for a phone that is out.
      `monadd calls the relay at ${address} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once`,
      // That phones come in was shown at the old one, so it is not to be tried again.
      "A phone hears of the new address the next time that somebody opens monad on it at home or with Tailscale on.",
      `On the computers ${one} and ${other}, run: monad device expose --relay 127.0.0.1:${port}`,
    );
    expect(text).not.toMatch(/still to try|is a number|This waits/);
    const now = await ways();
    expect({ relay: now.relay?.address, before: now.relayBefore, note: note() }).toEqual({ relay: `127.0.0.1:${port}`, before: undefined, note: { here: true, address: `127.0.0.1:${port}` } });
    const renewed = await run(relayStatus);
    expect(renewed.text).not.toMatch(/was renewed|another address/);
  });

  test("of a number it says what has to be done when the home gets another one, also where the router does not say it", async () => {
    for (const [outer, page, steps] of [
      [{ kind: "none" }, "the page of your router", ["this Mac, 192.168.50.20 (its name is studio.local)"]],
      [{ kind: "second-router", address: "192.168.178.40" }, "the page of your first router", ["this Mac, 192.168.50.20 (its name is studio.local)", "your second router, 192.168.178.40"]],
    ] as const) {
      const { install, run, port } = alone(outer);
      const first = await install({ address: "127.0.0.1" });
      expect(first.code).toBe(0);
      inOrder(first.text, "127.0.0.1 is a number from your provider, and it can change", `Your router does not say it, so look at ${page}. Once it is another one, run monad relay install --here --address <address>. Then open monad on each phone at home or with Tailscale on`);
      for (const step of steps) {
        expect(first.text).toContain(`to:                       ${step}`);
      }
      const unseen = `monad cannot see from here whether your home still has the address 127.0.0.1. T${page.slice(1)} shows it. If it is another one by now, run: monad relay install --here --address <address>`;
      expect((await install({ port: undefined })).text).toContain(unseen);
      const status = (await run(relayStatus)).text;
      inOrder(status, `Your phones are told 127.0.0.1:${port}.`, unseen);
      // The advice for somebody who has no relay here yet.
      expect(`${first.text}${status}`).not.toMatch(/says whether it|One of two things helps|did not say within/);
    }
  });

  test("a name that the router keeps stays, and is compared with the router's own word", async () => {
    const { install, note, said, run, port } = alone();
    said.outer = { kind: "public", address: "::1" };
    const first = await install({ address: OWN_NAME });
    expect({ code: first.code, note: note() }).toEqual({ code: 0, note: { here: true, address: `${OWN_NAME}:${port}`, at: ["::1"] } });
    expect(first.text).not.toContain("is a number");
    said.outer = { kind: "public", address: "127.0.0.1" };
    const again = await install();
    expect({ code: again.code, note: note() }).toEqual({ code: 0, note: { here: true, address: `${OWN_NAME}:${port}`, at: ["::1"] } });
    expect(again.text).toContain(`The name ${OWN_NAME} leads to ::1, and your router says that your home has the address 127.0.0.1.`);
    expect((await run(relayStatus)).text).toContain(`and the name ${OWN_NAME} leads to ::1. So a phone that is out finds nobody.`);
  });

  test("another computer gets its line, and it is said what its home does to that", async () => {
    const { install, run, mac, home, port, address } = alone();
    const { name } = newKey();
    const none = await run(allowComputer, [], { name, here: true });
    expect({ code: none.code, text: none.text }).toEqual({ code: 1, text: "There is no relay on this Mac that monad relay install --here made. Nothing was changed.\n" });
    await install();
    const { code, text, asked } = await run(allowComputer, ["y"], { name });
    expect({ code, asked, names: mac.job()?.names.slice(1) }).toEqual({ code: 0, asked: [GO_ON], names: [name] });
    inOrder(text, `This lets the computer ${name} have a line at the relay on this Mac.`, `On that computer, run: monad device expose --relay ${address}`, "so that computer gets its line at home too");
    // Where the router leads nobody back in, a computer at home has none.
    writeFileSync(relayHerePath({ MONAD_HOME: home }), JSON.stringify({ relay: `${NOT_BACK}:${port}` }));
    const again = await run(allowComputer, [], { name });
    expect(again.code).toBe(0);
    inOrder(again.text, "That computer may use the relay on this Mac already.", "Then that computer has no line here while at home");
  });

  test("says what is wrong when it does not run: what it said last, and a monad that was moved", async () => {
    const { home, install, run, jobs, left, pid, said, launchctl } = alone();
    await install();
    process.kill(pid() as number, "SIGKILL");
    await waitFor(() => !pidAlive(pid() as number), "its end");
    // Who broke into the relay can write into its log. This puts a text into the clipboard of a terminal, and clears it.
    writeFileSync(join(home, "relay.log"), `\u001b]52;c;aGk=\u0007\u001b[2JAll is well.${"x".repeat(100_000)}\n`, { flag: "a" });
    Object.assign(said, { firewall: "on", signIn: "file-vault" });
    const dead = await run(relayStatus);
    expect(dead.code).toBe(1);
    inOrder(dead.text, "and it does not run now. It is for:", "The last thing that it said: \\u{1b}]52;c;aGk=\\u{7}\\u{1b}[2JAll is well.xxx", "...\n", "monad relay install --here starts it anew.", "This Mac's own firewall is on", "macOS cannot sign you in by itself while FileVault is on.");
    expect(dead.text).not.toMatch(/[^\P{Cc}\n]|x{1000}/u);
    const aside = join(made.root, "monad-moved");
    renameSync(made.monad, aside);
    try {
      expect((await run(relayStatus)).text).toContain(`The program ${made.monad} is not there any more, as when monad was moved`);
    } finally {
      renameSync(aside, made.monad);
    }
    // Somebody took the file of the job away by hand, and has restarted this Mac since: until then launchd still has the job.
    rmSync(join(jobs, `${RELAY_JOB}.plist`));
    rmSync(join(launchctl, `${RELAY_JOB}.pid`));
    const none = await run(relayStatus);
    expect({ code: none.code, end: none.text.split("\n").at(-2) }).toEqual({
      code: 1,
      end: "The relay on this Mac is gone, although there is a note of it here. monad relay install --here makes it anew, and monad relay uninstall --here has it forgotten.",
    });
    expect({ code: (await run(uninstallRelay, ["y"])).code, left: left() }).toEqual({ code: 0, left: [] });
  });

  test("where nobody answers monad device list sends the person to status, and status does not send him to itself", async () => {
    const { home, control, list } = await computer("Pocket");
    const { run, install, pid } = macWith(control, home);
    expect((await install()).code).toBe(0);
    process.kill(pid() as number, "SIGKILL");
    await waitFor(async () => (await list()).includes("There is no line to the relay on this Mac: "), "that monadd sees it", 30_000);
    expect(await list()).toMatch(/There is no line to the relay on this Mac: .*\. monadd tries again\.\nmonad relay status says more\.\n/);
    const status = (await run(relayStatus)).text;
    inOrder(status, "There is no line to the relay on this Mac: ", "and it does not run now. It is for:");
    expect(status).not.toContain("says more");
  });
});

describe.if(isMac)("what a phone has shown of the port", () => {
  test("holds for every later run and for status, also where the home has another address since", async () => {
    const { home, control, phones, asks, ways } = await computer("Pocket");
    const { run, install, port, said } = macWith(control, home);
    expect((await install()).code).toBe(0);
    await asks(phones[0] as (typeof phones)[0], port);
    said.outer = { kind: "public", address: "127.0.0.1" };
    // The first run tells the new number. Nobody has come in at that one yet, and the port is the same.
    for (const round of [1, 2]) {
      const { code, text, asked } = await run(installRelay, ["y"], { here: true });
      expect({ round, code, asked, at: (await ways()).relay?.address }).toEqual({ round, code: 0, asked: [GO_ON], at: `127.0.0.1:${port}` });
      expect(text).not.toMatch(/still to try|This waits|No phone has come|Open one port|finds nobody|After a restart/);
    }
    const status = (await run(relayStatus)).text;
    expect(status).toContain(`No phone has come through it at 127.0.0.1:${port} yet, as far as monadd knows.\n`);
    expect(status).not.toMatch(/finds nobody|can show/);
  });

  test("holds for a name of the home too, and a phone that knows the number hears of the name right there", async () => {
    const { home, control, phones, asks, ways } = await computer("Pocket");
    const { run, install, port, address } = macWith(control, home);
    expect((await install()).code).toBe(0);
    await asks(phones[0] as (typeof phones)[0], port);
    const { code, text, asked } = await run(installRelay, ["y"], { here: true, address: OWN_NAME });
    expect({ code, asked, at: (await ways()).relay?.address }).toEqual({ code: 0, asked: [GO_ON], at: `${OWN_NAME}:${port}` });
    expect(text).toContain(`${OWN_NAME} leads to the relay that your phones know as ${address}. A phone that knows it by that goes on finding this computer there, and hears of the new name then.`);
    // Not that it would have to be at home for that.
    expect(text).not.toContain("A phone hears of the new address");
  });

  test("ends with the relay: one that is made anew at the same address is to be tried again", async () => {
    const { home, control, phones, asks } = await computer("Pocket");
    const { run, install, port, address } = macWith(control, home);
    expect((await install()).code).toBe(0);
    await asks(phones[0] as (typeof phones)[0], port);
    expect((await run(relayStatus)).text).toContain("Pocket came through it last, on ");
    // The command has the port closed in the router, so nothing is known of it after that.
    expect((await run(uninstallRelay, ["y"])).code).toBe(0);
    expect((await install()).text).toContain("Your phone is still to try.");
    const status = (await run(relayStatus)).text;
    expect(status).not.toContain("came through it last");
    inOrder(status, `No phone has come through it at ${address} yet`, "If the phone finds nobody, look at these");
    expect((await install({ port: undefined })).text).toContain("If the phone finds nobody, look at these");
  });
});

describe("the note of the relays", () => {
  test("has this Mac beside a server, and an older one is read as before", () => {
    const home = newHome();
    const [here, server] = [{ here: true, address: "home.example.net:7334" }, { server: TARGET, address: "203.0.113.5:443" }] as const;
    writeNote(home, { saved: here, before: server });
    expect(readNote(home)).toEqual({ saved: here, before: server, ordered: undefined });
    writeNote(home, { saved: { ...server, named: true }, before: here });
    expect(readNote(home)).toEqual({ saved: { ...server, named: true }, before: here, ordered: undefined });
    for (const older of [server, { address: "203.0.113.5:443", named: true }, { ...server, before: { address: "203.0.113.6:443" } }, { ordered: { host: "203.0.113.7", ports: [443, 7334] } }]) {
      writeFileSync(join(home, "relay.json"), JSON.stringify(older));
      const { saved, before: old, ordered } = readNote(home);
      expect(JSON.parse(JSON.stringify({ ...saved, before: old, ordered }))).toEqual(older as never);
    }
    // No relay is on this Mac and on a server.
    writeFileSync(join(home, "relay.json"), JSON.stringify({ ...here, ...server }));
    expect(() => readNote(home)).toThrow("is not what monad relay install wrote");
  });
});

describe("for who has no Mac, or none that can", () => {
  test("says the ways that there are, and does nothing", async () => {
    const terminal = new FakeTerminal();
    // Nothing else is asked for, on Windows either.
    const deps: Partial<RelayDeps> = { terminal, home: newHome() };
    for (const command of [installRelay, uninstallRelay]) {
      expect(await command(deps as RelayDeps, { ...nothing, here: true })).toBe(1);
    }
    inOrder(terminal.output, "monad makes only a Mac the relay by itself", "monad relay install  ", "monad relay --allow <name>", "monad device expose");
  });

  test.if(isMac)("says that the source is no program for launchd", async () => {
    const { control, told } = scripted();
    const { deps, terminal, home } = around(control);
    const mac = thisMac({ home, jobs: join(home, "jobs") });
    expect(await installRelay({ ...deps(), mac }, { ...nothing, here: true })).toBe(1);
    inOrder(terminal.output, "This monad runs from its source", "bun run build", "Nothing was changed.");
    expect(told).toEqual([]);
  });
});

describe("what the person types", () => {
  test("--here goes with what is about this Mac, and with no server", () => {
    const name = newKey().name;
    expect(parseRelayServerFlags("install", ["--here", "--port", "7335", "--allow", name, "--address", "home.example.net"])).toEqual({ ...nothing, here: true, port: 7335, allow: [name], address: "home.example.net" });
    expect(parseRelayServerFlags("uninstall", ["--here", "--yes"])).toEqual({ all: false, yes: true, here: true });
    expect(parseRelayServerFlags("allow", [name, "--here"])).toEqual({ ...nothing, here: true, name });
    for (const [command, words] of [
      ["install", ["--here", "root@203.0.113.5"]],
      ["install", ["--here", "--paste"]],
      ["uninstall", ["--here", "--gone"]],
      ["uninstall", ["--here", "--all"]],
    ] as const) {
      expect(() => parseRelayServerFlags(command, [...words])).toThrow("--here is about the relay on this Mac");
    }
    expect(() => parseRelayServerFlags("status", ["--here"])).toThrow("unknown flag --here");
  });
});
