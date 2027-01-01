import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import type { LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys, readAppKeys } from "@aaroncx/engine";
import { relayName } from "@aaroncx/protocol";
import { bootDaemon, ownPort, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { parseRelayServerFlags } from "../src/relay-command.ts";
import { allowComputer, installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { type OrderFlags, orderRelay, withoutTerminal } from "../src/relay-order.ts";
import { pastedScript } from "../src/relay-paste.ts";
import { atTerminal } from "./fixtures/at-terminal.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, newHome, nothing, scripted, TARGET } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";

/**
 * `monad relay install` without a server (decision record 0023, "A server without ssh"): the conversation that leads through the order of
 * one, with a made-up terminal, a server that is made up as far as its start script goes (relay-paste.test.ts) and a real relay on it. Then
 * the other commands for a server that monad never signed in to.
 */

setDefaultTimeout(60_000);

afterAll(cleanUp);

/** A name that the person gave the server, which is this computer here. Every other name is looked up as ever, so this can stay for other files. */
const OWN_NAME = "relay.mine.example";
const { lookup } = dns;
mock.module("node:dns/promises", () => ({ ...dns, lookup: async (host: string, options: LookupAllOptions) => (host === OWN_NAME ? [{ address: "127.0.0.1", family: 4 }] : await lookup(host, options)) }));

const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");
const MENU = "1, 2 or 3? ";
const ADDRESS = "The address, such as 203.0.113.5: ";
const GO_ON = "Go on? [y/N] ";

/** A computer whose monadd is scripted, and a provider at whom one server can be ordered. */
function atHome(monadd = scripted(), more: Parameters<typeof around>[1] = {}) {
  const all = around(monadd.control, more);
  const ports = [ownPort(), ownPort()];
  const name = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: all.home })).signKey);
  const signedIn: string[] = [];
  const order = async (answers: Typed[], flags: Partial<OrderFlags> = {}, { interactive = true } = {}) => {
    const terminal = new FakeTerminal({ answers, interactive });
    const code = await orderRelay(all.deps(terminal), { ports, allow: [], yes: false, ...flags }, async (server) => {
      signedIn.push(server);
      return 7;
    });
    return { code, text: terminal.output, asked: terminal.questions };
  };
  const say = async (command: typeof allowComputer, answers: Typed[], flags = {}) => {
    const terminal = new FakeTerminal({ answers });
    return { code: await command(all.deps(terminal), { ...nothing, ...flags }), text: terminal.output };
  };
  const path = join(all.home, "relay.json");
  const note = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
  /** The server starts for the first time, with this in the field of its form. */
  const starts = async (script: string | undefined): Promise<void> => {
    expect((await all.server.start(script ?? "")).code).toBe(0);
  };
  return { ...all, ...monadd, ports, port: ports[0] as number, name, order, say, note, starts, signedIn };
}

/** In this order, and none of them missing. */
function inOrder(text: string, ...parts: string[]): void {
  let at = 0;
  for (const part of parts) {
    const next = text.indexOf(part, at);
    expect({ part, found: next >= 0 }).toEqual({ part, found: true });
    at = next + part.length;
  }
}

describe.skipIf(process.platform === "win32")("the order of a server", () => {
  test("leads from no server to a phone that gets through: account, form, script, order, address, relay", async () => {
    const { order, starts, copied, told, note, port, ports, name } = atHome();
    const { code, text, asked } = await order([
      "2",
      "1",
      async () => {
        expect({ told, note: note() }).toEqual({ told: [], note: undefined });
        await starts(copied.here);
        return "127.0.0.1";
      },
    ]);
    expect({ code, asked, told, note: note() }).toEqual({ code: 0, asked: [MENU, MENU, ADDRESS], told: [`127.0.0.1:${port}`], note: { address: `127.0.0.1:${port}`, named: true } });
    expect(copied).toEqual({ here: pastedScript(ports, [name]) });
    inOrder(
      text,
      "  1  I have a server, and sign in to it with ssh\n",
      "  2  I want to order one. That needs no ssh, and monad says each step\n",
      "recommends nobody. Its README has a table",
      "On this computer monadd will call the server and wait there for your phones.",
      `Everybody in the internet can knock at port ${ports[0]} or ${ports[1]} of the server.`,
      "  1. Open an account at a provider",
      '"User data", "Startup script" or "Cloud-init"',
      "  2. Fill in the form, and do not order yet. Choose Ubuntu, the smallest size, and a place near to you.",
      "  3. If the form wants a password or an SSH key, give it one and keep it. monad needs neither",
      "  4. Paste the script into that field. This comes before the order: most servers run it at their first start and never later.",
      "  5. Order the server",
      "There is no secret in it",
      "It is in the clipboard of this computer.",
      'it begins with #!/bin/sh and ends with "# The end of monad\'s start script."',
      `Looking for the relay at 127.0.0.1, port ${ports[0]}, or ${ports[1]} where something else has that.`,
      `A relay answers at port ${port}. Now monadd calls it.`,
      `The relay runs, and this computer reaches it at 127.0.0.1:${port}.`,
      "Your phone is still to try.",
      "  3. Open monad again.",
      "For another computer of yours whose name stood in the start script too, run there: monad relay install --address 127.0.0.1\n",
      "monad never signed in to your server at 127.0.0.1, so it can look at nothing there and change nothing. To end the relay there one day, delete that server at the provider, and then run monad relay uninstall 127.0.0.1 --gone here.",
      "monad relay status root@127.0.0.1.\n",
    );
  });

  test("the script goes another way where the first one did not help, and nothing is said to have arrived that cannot be seen", async () => {
    const { order, copied, ports, name, note } = atHome();
    const { code, text } = await order(["2", "2", "script", "3", "script", "1", "", "what?", "10.0.0.5", "intern", undefined]);
    const script = pastedScript(ports, [name]);
    expect({ code, copied, note: note() }).toEqual({ code: 130, copied: { here: script, there: script }, note: undefined });
    inOrder(
      text,
      "It went to your terminal, and whether that took it cannot be seen from here.",
      "monad relay install --paste > start-script.txt",
      `\n${script}\n`,
      "It is in the clipboard of this computer.",
      "That is no address of a server. It looks like 203.0.113.5. For the start script once more type script.",
      "10.0.0.5 works in one network only",
      "That is no address of a server.",
      "Stopped. Nothing was changed. To go on, run monad relay install again.",
    );
  });

  test("a computer without a clipboard does not offer one, and one that fails is said", async () => {
    const { deps, ports } = atHome();
    const ask = async (answers: Typed[], copyHere?: () => Promise<boolean>) => {
      const terminal = new FakeTerminal({ answers });
      await orderRelay({ ...deps(terminal), copyHere }, { ports, allow: [], yes: false }, async () => 7);
      return { text: terminal.output, asked: terminal.questions };
    };
    const none = await ask(["2", "1", undefined]);
    expect({ asked: none.asked, offered: none.text.includes("On this computer. monad puts") }).toEqual({ asked: [MENU, "2 or 3? ", "2 or 3? "], offered: false });
    expect((await ask(["2", "1", undefined], async () => false)).text).toContain("The clipboard of this computer did not take it. Type script below for another way.\n");
  });

  test("with ssh it goes the way of ssh, and asks again for what is no server", async () => {
    const { order, signedIn, told } = atHome();
    const { code, text } = await order(["ssh", "1", "-oX=y", "ssh root@203.0.113.5"]);
    expect({ code, signedIn, told }).toEqual({ code: 7, signedIn: ["root@203.0.113.5"], told: [] });
    expect(text).toContain("That is no name of a user and a server as ssh takes it.\n");
  });

  test("with ssh the other computers that were named are let in too, and not forgotten on the way there", async () => {
    const { say, server, name, note } = atHome();
    server.set({ host: "127.0.0.1" });
    const [other, port] = [newKey().name, ownPort()];
    const { code } = await say(installRelay, ["1", "root@127.0.0.1", "y"], parseRelayServerFlags("install", ["--allow", other, "--port", String(port)]));
    expect({ code, note: note() }).toEqual({ code: 0, note: { server: "root@127.0.0.1", address: `127.0.0.1:${port}` } });
    expect(readFileSync(server.unit, "utf8")).toContain(` --port ${port} --allow ${name} --allow ${other}\n`);
  });

  test("where nobody can be asked it changes nothing, and says what to run", async () => {
    const { order, told, note } = atHome();
    expect(await order([], {}, { interactive: false })).toEqual({ code: 1, text: withoutTerminal({}), asked: [] });
    expect({ told, note: note() }).toEqual({ told: [], note: undefined });
    for (const words of ["monad relay install root@<address> --yes", "monad relay install --paste >", "monad relay install --address <address> --yes"]) {
      expect(withoutTerminal({})).toContain(words);
    }
  });

  test("what it says to run has the computers and the port with it that it was started with", async () => {
    const { order, name, port, starts, note, told } = atHome();
    const other = newKey().name;
    const flags = { allow: [other], port, ports: [port] };
    const command = `monad relay install --port ${port} --allow ${other}`;
    const { text, code } = await order(["2", "3", "script", "2", undefined], flags);
    expect(code).toBe(130);
    inOrder(
      text,
      `take the script from a file: ${command} --paste > start-script.txt\n`,
      `when you press Ctrl-C and run ${command} again, take 3 there.`,
      `copy it there: ${command} --paste > start-script.txt.`,
      `Stopped. Nothing was changed. To go on, run ${command} again.\n`,
    );
    const nobody = await order([], flags, { interactive: false });
    expect(nobody.text).toContain(`\n  monad relay install root@<address> --port ${port} --allow ${other} --yes\n`);
    expect(nobody.text).toContain(`\n  ${command} --paste > start-script.sh `);
    expect(nobody.text).toContain(`\n  monad relay install --address <address> --port ${port} --yes `);
    // One computer more is offered with the port that was named.
    expect((await order(["2", "3", undefined], { port, ports: [port] })).text).toContain(`press Ctrl-C and run monad relay install --port ${port} --allow <name>, with the name`);

    // Who starts the server and goes on as it says finds the relay, at the port that only this script has.
    await starts(pastedScript([port], [name, other]));
    const then = await order(["3", "127.0.0.1"], flags);
    expect({ code: then.code, told, note: note() }).toEqual({ code: 0, told: [`127.0.0.1:${port}`], note: { address: `127.0.0.1:${port}`, named: true } });
    expect(then.text).toContain(`With a name of your own that leads to it, run: monad relay install --address <name> --port ${port}\n`);
    expect(then.text).toContain(`run there: monad relay install --address 127.0.0.1 --port ${port}\n`);

    // From then on this computer knows the port, and another one does not.
    const later = await order(["y"], { address: "127.0.0.1", ports: [ownPort(), ownPort()] });
    expect({ code: later.code, told: told.at(-1) }).toEqual({ code: 0, told: `127.0.0.1:${port}` });
    expect(later.text).toContain(`run there: monad relay install --address 127.0.0.1 --port ${port}\n`);
  });

  test("Ctrl-C at any question changes nothing, and says how to go on", async () => {
    for (const before of [[], ["1"], ["2"], ["2", "3"], ["3"]]) {
      const { order, told, note } = atHome();
      const { code, text } = await order([...before, undefined]);
      expect({ before, code, told, note: note(), end: text.endsWith("Stopped. Nothing was changed. To go on, run monad relay install again.\n") }).toEqual({ before, code: 130, told: [], note: undefined, end: true });
    }
  });

  test("no relay in ten minutes: what to look at, the most likely first, and the address is kept for the next run", async () => {
    const { order, starts, told, note, ports, name } = atHome();
    const none = await order(["3", "127.0.0.1"]);
    expect({ code: none.code, told, note: note() }).toEqual({ code: 1, told: [], note: { ordered: { host: "127.0.0.1", ports } } });
    inOrder(
      none.text,
      `  127.0.0.1:${ports[0]}: it takes no connection (ECONNREFUSED)\n  127.0.0.1:${ports[1]}: it takes no connection (ECONNREFUSED)\n`,
      "What to look at, the most likely first:\n  1. The script. It has to be in the form before the order, because most servers run it at their first start and never later.",
      "  2. A firewall of the provider's: ",
      `let TCP ports ${ports.join(" and ")} in`,
      "The server can have one of its own too, which some providers put into their Ubuntu. monad opens only ufw. Where there is another one, the log below says so, with what to run.\n",
      "  3. The address. Compare 127.0.0.1",
      "  4. The system. The script is for Ubuntu 20.04 and later and for Debian 10 and later",
      "/var/log/cloud-init-output.log",
      '"Console"',
      // Not every provider has cloud-init run it.
      'Where that file has nothing of monad\'s, look into the system\'s log: journalctl -b --no-pager | grep -A 20 "this server is to be a relay"\n',
      "monadd was not told of this server, so nothing has changed for your phones.\nTo wait again, or when something has changed: monad relay install --address 127.0.0.1\n",
    );

    // Status says that there is something to go on with, and the same command does.
    await starts(pastedScript(ports, [name]));
    const goOn = "You ordered a server, 127.0.0.1, whose relay monadd does not call yet. Go on with it? [Y/n] ";
    const then = await order([""]);
    expect({ code: then.code, asked: then.asked, note: note() }).toEqual({ code: 0, asked: [goOn], note: { address: `127.0.0.1:${ports[0]}`, named: true } });
  });

  test("an order that somebody does not go on with stays in the note, because its server costs something: he reads how to end it, and the questions begin anew", async () => {
    const { order, note, say, ports } = atHome();
    await order(["3", "127.0.0.1"]);
    expect((await say(relayStatus, [])).text).toEndWith("monad relay install makes a server of yours one.\nThe relay of the server that you ordered, 127.0.0.1, does not answer yet. monad relay install goes on with it.\n");
    const { code, asked, text } = await order(["n", undefined]);
    expect({ code, asked: asked.slice(1), note: note() }).toEqual({ code: 130, asked: [MENU], note: { ordered: { host: "127.0.0.1", ports } } });
    expect(text).toContain("\nIt stays noted, and a server that runs there costs what it costs. If you want it no more, delete it at the provider, unless another computer of yours uses it, and then run: monad relay uninstall 127.0.0.1 --gone\n");
    expect(text).toEndWith("Stopped. Nothing was changed. To go on, run monad relay install again.\n");
    expect((await say(uninstallRelay, ["y"], { gone: true })).code).toBe(0);
    expect(note()).toBeUndefined();
  });

  test("another server takes the place of an order that is open, and not without a yes: before it is ordered, or once its address is there", async () => {
    const takes = "The server that you ordered before, 198.51.100.9, is noted no more then, because monad notes one order at a time. If a server runs there, it goes on, and costs what it costs, until you delete it at the provider.\n";
    // Whoever orders it has read that before he opened the provider's page. Whoever has it already reads it behind its address, and is asked there.
    for (const [answers, yes] of [[["n", "2", "1"], []], [["n", "3"], ["y"]]] as const) {
      const { order, home, starts, note, port, ports, name } = atHome();
      await starts(pastedScript(ports, [name]));
      const ordered = { host: "198.51.100.9", ports: [443] };
      writeFileSync(join(home, "relay.json"), JSON.stringify({ ordered }));
      // Until an address is there it has its place.
      expect((await order([...answers, undefined])).code).toBe(130);
      expect(note()).toEqual({ ordered });
      if (yes.length > 0) {
        const no = await order([...answers, "127.0.0.1", "n"]);
        expect({ code: no.code, note: note(), end: no.text.endsWith("Nothing was changed.\n") }).toEqual({ code: 1, note: { ordered }, end: true });
      }
      const { code, text } = await order([...answers, "127.0.0.1", ...yes]);
      expect({ code, note: note(), said: text.split(takes).length }).toEqual({ code: 0, note: { address: `127.0.0.1:${port}`, named: true }, said: 2 });
      inOrder(text, takes, answers[1] === "2" ? "  1. Open an account at a provider" : "Looking for the relay at 127.0.0.1");
    }
  });

  test("it waits for a server that is still starting, with a word now and then", async () => {
    const { deps, starts, ports, name, told } = atHome();
    const terminal = new FakeTerminal();
    const waits = orderRelay({ ...deps(terminal), order: { forMs: 60_000, pauseMs: 20, wordMs: 100 } }, { ports, allow: [], yes: true, address: "127.0.0.1" }, async () => 7);
    // The server starts once the word has come: a fast machine has the relay up before the first one is due.
    while (!terminal.output.includes("\nNothing yet, after ")) {
      await Bun.sleep(5);
    }
    await starts(pastedScript(ports, [name]));
    expect({ code: await waits, told }).toEqual({ code: 0, told: [`127.0.0.1:${ports[0]}`] });
    expect(terminal.output).toContain("and this waits 1 minute at most. Ctrl-C loses nothing");
    expect(terminal.output).toMatch(/\nNothing yet, after \d+ minutes?\.\n/);
  });

  test("the relay is found at the second port where something else has the first one on the server", async () => {
    const { order, server, starts, ports, name, told } = atHome();
    server.set({ tcp: `  0: 00000000:${(ports[0] as number).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0\n` });
    await starts(pastedScript(ports, [name]));
    expect({ code: (await order(["3", "127.0.0.1"])).code, told }).toEqual({ code: 0, told: [`127.0.0.1:${ports[1]}`] });
  });

  test.each(["refused", "nobody_paired"] as const)("a relay that does not know this computer is not taken for its own (%s)", async (state) => {
    const monadd = scripted(undefined, { stands: { state } });
    const { order, starts, ports, name, told, note } = atHome(monadd);
    await starts(pastedScript(ports, [newKey().name]));
    const { code, text } = await order(["3", "127.0.0.1"]);
    expect({ code, told, note: note() }).toEqual({ code: 1, told: [`127.0.0.1:${ports[0]}`, null], note: { ordered: { host: "127.0.0.1", ports } } });
    expect(text).toEndWith(`A relay of monad's answers at 127.0.0.1:${ports[0]}, but it does not let this computer in. Either that is another one than yours, or the start script of that server was made without the name of this computer: ${name}.
monadd calls no relay, as before.
To try again, run: monad relay install --address 127.0.0.1
`);
  });

  test("two computers in one script: each finds the relay by its address, and is asked before monadd is told", async () => {
    const [one, two] = [atHome(), atHome()];
    const { text } = await one.order(["2", "1", undefined], { allow: [two.name] });
    expect(text).not.toContain("For another one of yours too, press Ctrl-C");
    await one.starts(one.copied.here);
    const flags = { address: "127.0.0.1", ports: one.ports };
    const no = await two.order([""], flags);
    expect({ code: no.code, asked: no.asked, told: two.told, note: two.note() }).toEqual({ code: 1, asked: [GO_ON], told: [], note: undefined });
    inOrder(no.text, "This has your phones and this computer meet at the server 127.0.0.1", "On this computer monadd will call the server", "Whoever runs the server", GO_ON, "Nothing was changed.");
    expect((await two.order([], flags, { interactive: false })).text).toEndWith("monad relay install asks before it changes anything: run it in a terminal, or pass --yes.\n");
    expect({ one: (await one.order(["y"], flags)).code, two: (await two.order([], { ...flags, yes: true }, { interactive: false })).code }).toEqual({ one: 0, two: 0 });
  });

  test("an address that no phone finds is refused, also where it was typed behind --address", async () => {
    const { order, told, note } = atHome();
    for (const [address, words] of [
      ["10.0.0.5", "10.0.0.5 works in one network only, such as the one at home or Tailscale's, and a phone that is out finds nobody there. Name the public address that the provider shows.\n"],
      ["nobody.invalid", "The name nobody.invalid cannot be looked up, so no phone would find the server by it. Name the public address that the provider shows.\n"],
      ["server", '"server" is no address at which a phone finds a server.\n'],
    ]) {
      expect(await order([], { address, yes: true })).toEqual({ code: 1, text: words as string, asked: [] });
    }
    expect({ told, note: note() }).toEqual({ told: [], note: undefined });
  });

  // With a phone that could know that one it is another matter: relay-order-moves.test.ts.
  test("a relay from before: once the address says that it is another server, the person reads what becomes of it, and is asked", async () => {
    for (const [saved, now, after] of [
      [{ address: "198.51.100.7:443", named: true }, "Your server at 198.51.100.7 is not ended by that: it goes on, and costs what it costs. This computer calls its relay no more then, so delete it at the provider, unless another computer of yours uses it. Then this computer forgets it with: monad relay uninstall 198.51.100.7 --gone\n", "Your server at 198.51.100.7 still runs, and this computer calls its relay no more. Delete it at the provider, unless another computer of yours uses it. Then this computer forgets it with: monad relay uninstall 198.51.100.7 --gone\n"],
      [{ server: TARGET, address: "198.51.100.7:443" }, `Nothing calls it any more then, so take it off: monad relay uninstall ${TARGET}\n`, `What monad put on ${TARGET} is still there, and nothing calls it any more. Take it off: monad relay uninstall ${TARGET}\n`],
    ] as const) {
      const { order, starts, ports, name, home, note, told } = atHome(scripted({ address: "198.51.100.7:443", state: "connected" }));
      await starts(pastedScript(ports, [name]));
      writeFileSync(join(home, "relay.json"), JSON.stringify(saved));
      const no = await order(["3", "127.0.0.1", ""]);
      expect({ code: no.code, end: no.text.endsWith(`${GO_ON}\nNothing was changed.\n`), told, note: note() }).toEqual({ code: 1, end: true, told: [], note: saved });
      const { code, text } = await order(["3", "127.0.0.1", "y"]);
      // What is left behind stays in the note until somebody ends it, whoever put it there.
      expect({ code, note: note() }).toEqual({ code: 0, note: { address: `127.0.0.1:${ports[0]}`, named: true, before: saved } });
      inOrder(text, "They have one already, at 198.51.100.7:443. How that stands: monad relay status. To renew what runs there takes ssh, so 1. With 2 or 3 you can take another server, and monad says first what becomes of what you have now.\n", "The address of the server", "It calls the relay at 198.51.100.7:443 now, and will not any more.", now, GO_ON, "Looking for the relay", after);

      // Who orders a new one reads it before that costs something, and is not asked a second time.
      const next = atHome(scripted({ address: "198.51.100.7:443", state: "connected" }));
      writeFileSync(join(next.home, "relay.json"), JSON.stringify(saved));
      await next.starts(pastedScript(next.ports, [next.name]));
      const ordered = await next.order(["2", "1", "127.0.0.1"]);
      expect({ code: ordered.code, asked: ordered.asked }).toEqual({ code: 0, asked: [MENU, MENU, ADDRESS] });
      inOrder(ordered.text, "It calls the relay at 198.51.100.7:443 now, and will not any more.", now, "  1. Open an account at a provider", "Looking for the relay", after);
      expect(ordered.text.split("will not any more")).toHaveLength(2);
    }
  });

  test("the address of the relay that works already: nothing is said to end, and nothing to be renewed", async () => {
    const { order, starts, ports, port, name, note, told } = atHome();
    await starts(pastedScript(ports, [name]));
    expect((await order(["3", "127.0.0.1"])).code).toBe(0);
    for (const answers of [["3", "127.0.0.1"], ["2", "3", "127.0.0.1"]]) {
      const { code, text, asked } = await order(answers);
      expect({ code, asks: asked.includes(GO_ON), told: told.at(-1), note: note() }).toEqual({ code: 0, asks: false, told: `127.0.0.1:${port}`, note: { address: `127.0.0.1:${port}`, named: true } });
      expect(text).not.toContain("This renews it");
      // For whoever said that he orders a new server, this takes back what he read of the one before.
      const [, behind = ""] = text.split(/The address[^\n]*: \n/);
      expect(behind).toStartWith("127.0.0.1 is the server whose relay monadd calls already.\nNothing is left behind by this, so keep that server.\nLooking for the relay");
      expect(behind.replace(/^.*To end the relay there one day, delete.*$/m, "")).not.toMatch(/is not ended|still runs|will not any more/);
      expect({ answers, early: text.slice(0, text.indexOf("The address")).includes("will not any more") }).toEqual({ answers, early: answers[0] === "2" });
    }
  });
});

describe.skipIf(process.platform === "win32")("a name of one's own for the server that is there, as the end of install advises it", () => {
  const GONE = /delete|not taken off|take it off|is not ended|still runs|will not any more/;

  test("is the same server: nobody is told to delete it, and nothing is said to be left behind", async () => {
    const { order, starts, ports, port, name, note, told } = atHome();
    await starts(pastedScript(ports, [name]));
    expect((await order(["3", "127.0.0.1"])).code).toBe(0);
    const { code, text } = await order(["y"], { address: OWN_NAME });
    expect({ code, told, note: note() }).toEqual({ code: 0, told: [`127.0.0.1:${port}`, `${OWN_NAME}:${port}`], note: { address: `${OWN_NAME}:${port}`, named: true, at: ["127.0.0.1"] } });
    const [plan = "", end = ""] = text.split(GO_ON);
    expect(plan).not.toMatch(GONE);
    expect(plan).toContain(`\n${OWN_NAME} leads to the server that your phones know as 127.0.0.1:${port}. A phone that knows it by that goes on finding this computer there, and hears of the new name then.\nNothing is left behind by this, so keep that server.\n`);
    // What is said there of the server's end is how to end all of it one day.
    expect(end.replace(/^.*To end the relay there one day, delete.*$/m, "")).not.toMatch(GONE);
  });

  test("by ssh too, also where ssh goes another way: at one port of one address there is one relay", async () => {
    const { say, server, port, note, told } = atHome();
    server.set({ host: "198.51.100.7" });
    expect((await say(installRelay, ["y"], { server: TARGET, port, address: "127.0.0.1" })).code).toBe(0);
    const { code, text } = await say(installRelay, ["y"], { server: TARGET, address: OWN_NAME });
    expect({ code, told, note: note() }).toEqual({ code: 0, told: [`127.0.0.1:${port}`, `${OWN_NAME}:${port}`], note: { server: TARGET, address: `${OWN_NAME}:${port}`, named: true } });
    expect(text).toContain(`\n${OWN_NAME} leads to the server that your phones know as 127.0.0.1:${port}. A phone that knows it by that goes on finding this computer there, and hears of the new name then.\n`);
    expect(text).not.toContain("will not any more");
  });

  test("keeps the way by ssh for a server that monad signed in to", async () => {
    const { order, say, server, ports, port, note, told } = atHome();
    server.set({ host: "127.0.0.1" });
    const there = "root@127.0.0.1";
    expect((await say(installRelay, ["y"], { server: there, port })).code).toBe(0);
    const { code, text } = await order(["y"], { address: OWN_NAME, ports });
    expect({ code, told: told.at(-1), note: note() }).toEqual({ code: 0, told: `${OWN_NAME}:${port}`, note: { server: there, address: `${OWN_NAME}:${port}`, named: true, at: ["127.0.0.1"] } });
    expect(text).not.toMatch(GONE);
    expect(text).not.toContain("start script");
    expect(text).not.toContain("never signed in");
    expect(text).toContain(`\nAll other commands go to that server by ssh, such as monad relay status ${there}.\n`);

    // Where nobody answers, the script of an order is not what to look at, and the server is none to delete.
    const closed = ownPort();
    const none = await order(["y"], { address: OWN_NAME, port: closed, ports: [closed] });
    expect(none.code).toBe(1);
    expect(none.text).toEndWith(`monad signed in to that server before, so it can say more: monad relay status ${there}
monadd goes on trying.
To wait again, or when something has changed: monad relay install --address ${OWN_NAME} --port ${closed}
`);
  });
});

describe.skipIf(process.platform === "win32")("against monadd, as somebody types it", () => {
  let home: string;
  let daemon: TestDaemon;

  beforeAll(async () => {
    home = newHome();
    daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  });

  afterAll(async () => {
    if (daemon && daemon.proc.exitCode === null) {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
    }
  });

  const command = (...args: string[]) => [process.execPath, CLI_MAIN, "relay", "install", ...args];
  const env = () => {
    const { TMUX: _, ...rest } = process.env;
    return { ...rest, MONAD_HOME: home, MONAD_APP_TEST: "1", MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_SSH_BIN: "/usr/bin/false" };
  };
  const monad = async (...args: string[]) => {
    const run = Bun.spawn(command(...args), { cwd: home, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { code, out, err };
  };
  const nameHere = () => relayName(readAppKeys(appKeysPath({ MONAD_HOME: home }))?.signKey ?? "");

  test("--paste prints the script alone, for a pipe or a file, and what there is to say beside it", async () => {
    const other = newKey().name;
    // The first one makes this computer's keys, and the next ones need no monadd for it.
    const { code, out, err } = await monad("--paste");
    expect({ code, same: out === pastedScript([443, 7334], [nameHere()]) }).toEqual({ code: 0, same: true });
    inOrder(err, "This is the start script for a new server", "before you order", "There is no secret in it", "monad relay install --address <address>\n");
    const more = await monad("--paste", "--port", "8443", "--allow", other, "--allow", nameHere());
    expect({ code: more.code, same: more.out === pastedScript([8443], [nameHere(), other]), next: more.err.endsWith("monad relay install --address <address> --port 8443\n") }).toEqual({ code: 0, same: true, next: true });
  });

  test("without a terminal and without a server it says what to run", async () => {
    expect(await monad()).toEqual({ code: 1, out: withoutTerminal({}), err: "" });
    expect(await monad("--port", "8443")).toEqual({ code: 1, out: withoutTerminal({ port: 8443 }), err: "" });
  });

  test("Ctrl-C while it waits loses nothing: the same again goes on with the address, and finds the relay", async () => {
    const port = ownPort();
    const question = "The address of the server, as the provider shows it, such as 203.0.113.5: ";
    const at = { cwd: home, env: env() };
    const stopped = await atTerminal(command("--port", String(port)), at, [MENU, "3\r"], [question, "127.0.0.1\r"], ["monad relay install goes on with this address.", "\x03"]);
    expect({ code: stopped.code, end: stopped.screen.endsWith("\nStopped. To go on, run the same again.\n") }).toEqual({ code: 130, end: true });
    expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual({ ordered: { host: "127.0.0.1", ports: [port] } });

    const { server } = around(scripted().control);
    expect((await server.start((await monad("--paste", "--port", String(port))).out)).code).toBe(0);
    const then = await atTerminal(command(), at, ["Go on with it? [Y/n] ", "\r"]);
    expect({ code: then.code, runs: then.screen.includes(`The relay runs, and this computer reaches it at 127.0.0.1:${port}.\n`) }).toEqual({ code: 0, runs: true });
    expect(then.screen).toContain(`run there: monad relay install --address 127.0.0.1 --port ${port}\n`);
    expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual({ address: `127.0.0.1:${port}`, named: true });
  });

  test("Ctrl-C on the way by ssh says how to take back what is on the server, which the command itself did not name", async () => {
    const { server } = around(scripted().control);
    // The relay runs there, and from here nobody finds it, which is asked for a while.
    server.set({ host: "127.0.0.1", closed: "" });
    const at = { cwd: home, env: { ...env(), MONAD_SSH_BIN: server.ssh.join(" ") } };
    const { code, screen } = await atTerminal(command("--port", String(ownPort())), at, [MENU, "1\r"], ["such as root@203.0.113.5: ", "root@127.0.0.1\r"], [GO_ON, "y\r"], ["Asking the relay from this computer.", "\x03"]);
    expect(screen).toEndWith("\nStopped. To go on, run the same again. To have nothing left of it on the server, run monad relay uninstall root@127.0.0.1.\n");
    expect(code).toBe(130);
  });
});

describe.skipIf(process.platform === "win32")("a server that monad never signed in to", () => {
  async function ordered() {
    const all = atHome();
    await all.starts(pastedScript(all.ports, [all.name]));
    expect((await all.order(["3", "127.0.0.1"])).code).toBe(0);
    all.server.calls();
    return all;
  }
  const NEVER = "monad never signed in to your server at 127.0.0.1, because its relay came there by the start script in the order.";
  const said = async (run: Promise<unknown>): Promise<string | undefined> => await run.then(() => undefined, (reason: Error) => reason.message);

  test("allow, uninstall and status say what to do without ssh, and call none", async () => {
    const { say, told, note, server, name, port } = await ordered();
    const other = newKey().name;
    expect(await said(say(allowComputer, [], { name: other }))).toBe(
      `${NEVER} So it can let nobody in there. If you can sign in there with ssh: monad relay allow ${other} root@127.0.0.1. Without ssh the name has to be in the start script: monad relay install --allow ${other} leads through the order of another server that knows both computers, and once your phones know that one, you delete this one at the provider`,
    );
    expect(await said(say(uninstallRelay, []))).toBe(
      `${NEVER} So it can take nothing off there. Delete that server at the provider, which ends the relay and what the server costs, and then run: monad relay uninstall 127.0.0.1 --gone. If you can sign in there with ssh and want to keep the server: monad relay uninstall root@127.0.0.1`,
    );
    expect(await say(relayStatus, [])).toEqual({
      code: 0,
      text: `This computer's name at a relay: ${name}
The line to the relay at 127.0.0.1:${port} stands.
From this computer a relay of monad's answers at 127.0.0.1:${port}.
${NEVER} So this is all that can be seen from here. If you can sign in there with ssh, it says more: monad relay status root@127.0.0.1
`,
    });
    expect({ told: told.length, note: note(), ssh: server.get("ssh-calls") }).toEqual({ told: 1, note: { address: `127.0.0.1:${port}`, named: true }, ssh: "" });
  });

  test.each([{}, { server: "127.0.0.1" }, { server: "root@127.0.0.1" }])("once it is deleted, uninstall --gone ends the line to it, without ssh (%j)", async (flags) => {
    const { say, told, note, server } = await ordered();
    const { code, text } = await say(uninstallRelay, ["y"], { ...flags, gone: true });
    expect({ code, told: told.at(-1), note: note(), ssh: server.get("ssh-calls") }).toEqual({ code: 0, told: null, note: undefined, ssh: "" });
    expect(text).toContain("monadd calls no relay any more.\n");
  });

  test("beside an order that is still open, uninstall says which server it is about, and --gone ends no relay that nobody named", async () => {
    const forgets = "monad relay uninstall 127.0.0.1 --gone";
    for (const [saved, name] of [[{ address: "198.51.100.7:443", named: true }, "198.51.100.7"], [{ server: TARGET, address: "198.51.100.7:443" }, TARGET]] as const) {
      const { order, say, home, told, note } = atHome(scripted({ address: "198.51.100.7:443", state: "connected" }));
      writeFileSync(join(home, "relay.json"), JSON.stringify(saved));
      await order(["3", "127.0.0.1", "y"]);
      const both = note();
      expect(both).toMatchObject({ ...saved, ordered: { host: "127.0.0.1" } });
      expect(await say(uninstallRelay, [], { gone: true })).toEqual({
        code: 1,
        text: `This computer has a note of two servers, so name the one that is gone. Nothing was changed.
For the one with the relay at 198.51.100.7:443: monad relay uninstall ${name} --gone
For the one that you ordered, whose relay monadd does not call yet: ${forgets}
`,
      });
      if (name === TARGET) {
        const { code, text } = await say(uninstallRelay, [""], {});
        expect({ code, says: text.includes(`\nThis is not about the server that you ordered, 127.0.0.1. To have this computer forget that one: ${forgets}\n`) }).toEqual({ code: 1, says: true });
      } else {
        expect(await said(say(uninstallRelay, []))).toEndWith(`monad relay uninstall root@198.51.100.7. The server that you ordered, 127.0.0.1, is another one. To have this computer forget that one: ${forgets}`);
      }
      expect({ told, note: note() }).toEqual({ told: [], note: both });
      expect((await say(uninstallRelay, ["y"], { server: "127.0.0.1", gone: true })).code).toBe(0);
      expect({ told, note: note() }).toEqual({ told: [], note: saved });
    }
  });

  test("status asks the relay of an order by itself, and says also where that does not let this computer in", async () => {
    for (const [has, words] of [
      [true, "answers now. monad relay install goes on with it."],
      [false, "answers, but it does not let this computer in: it is another one than yours, or its start script was made without the name of this computer. monad relay install goes on with it."],
    ] as const) {
      const { order, say, starts, ports, name } = atHome(scripted(undefined, { stands: { state: has ? "connected" : "refused" } }));
      await order(["3", "127.0.0.1"]);
      await starts(pastedScript(ports, [has ? name : newKey().name]));
      const { code, text } = await say(relayStatus, []);
      // That monadd calls none yet is what the code says.
      expect({ code, end: text.trim().split("\n").at(-1) }).toEqual({ code: 1, end: `The relay of the server that you ordered, 127.0.0.1, ${words}` });
    }
  });

  test("where the relay answers no more, status and install say where to look without ssh, and not to delete a server that worked", async () => {
    const { order, say, server, port, control } = await ordered();
    process.kill(Number(server.get("pid")), "SIGKILL");
    await waitFor(async () => (await askRelay(["127.0.0.1"], port, { forMs: 0 }))[0]?.why !== undefined, "the relay's end");
    const look =
      'It answered before. The server\'s page at the provider shows whether the server runs, and whether a firewall is in front of it. Its "Console" leads into the server, where systemctl status monad-relay says how the relay is. If that cannot be mended, monad relay install leads through the order of another one.\n';
    const status = await say(relayStatus, []);
    expect({ code: status.code, end: status.text.endsWith(`${look}If you can sign in there with ssh, it says more: monad relay status root@127.0.0.1\n`) }).toEqual({ code: 1, end: true });
    const again = await order(["3", "127.0.0.1"]);
    expect({ code: again.code, script: again.text.includes("The script. It") }).toEqual({ code: 1, script: false });
    expect(again.text).toEndWith(`${look}monadd goes on trying.\nTo wait again, or when something has changed: monad relay install --address 127.0.0.1\n`);

    // Where monadd calls another one by now, its silence says nothing of this server.
    await control.setRelay(`127.0.0.1:${ownPort()}`);
    expect((await say(relayStatus, [])).text).not.toContain("It answered before.");
  });

  test("an order that never answered is forgotten by it too, and the relay from before stays", async () => {
    const { order, say, told, note, home } = atHome();
    const saved = { address: "198.51.100.7:443", named: true };
    writeFileSync(join(home, "relay.json"), JSON.stringify(saved));
    await order(["3", "127.0.0.1"]);
    expect(note()).toMatchObject({ ...saved, ordered: { host: "127.0.0.1" } });
    expect((await say(uninstallRelay, ["y"], { server: "127.0.0.1", gone: true })).code).toBe(0);
    expect({ told, note: note() }).toEqual({ told: [], note: saved });
  });

  test("who has ssh to it after all has all commands there, and its relay is taken as monad's own", async () => {
    const { say, server, name, port, note, told } = await ordered();
    server.set({ host: "127.0.0.1" });
    const there = { server: "root@127.0.0.1" };
    expect(await say(relayStatus, [], there)).toMatchObject({ code: 0, text: expect.stringContaining(`the service monad-relay is active, on port ${port}, for:\n  ${name}  (this computer)\n`) });
    const other = newKey().name;
    expect((await say(allowComputer, ["y"], { ...there, name: other })).text).toContain(`monad device expose --relay 127.0.0.1:${port}\n`);
    // An update stays at the port that the phones know, and from then on the server has a name for ssh.
    const update = await say(installRelay, ["y"], there);
    expect({ code: update.code, note: note(), told }).toEqual({ code: 0, note: { ...there, address: `127.0.0.1:${port}`, named: true }, told: [`127.0.0.1:${port}`, `127.0.0.1:${port}`] });
    expect(readFileSync(server.unit, "utf8")).toContain(` --allow ${name} --allow ${other}\n`);
    expect({ code: (await say(uninstallRelay, ["y"], { all: true })).code, files: server.files(), note: note(), told: told.at(-1) }).toEqual({ code: 0, files: [], note: undefined, told: null });
  });

  test("before its relay is taken off by ssh, the person reads that a start script which runs at each start would bring it back", async () => {
    const { say, server } = await ordered();
    server.set({ host: "127.0.0.1" });
    const words = "If the provider runs the start script at each start of the server, and not only at the first, take it out of the server's settings there first. Or the relay is back after the next restart.\n";
    expect((await say(uninstallRelay, [""], { server: "root@127.0.0.1" })).text).toContain(words);
  });
});

describe("the words of the command", () => {
  test("--paste and --allow go with what they are for, and with nothing else", () => {
    const name = newKey().name;
    expect(parseRelayServerFlags("install", ["--paste", "--port", "8443", "--allow", name])).toEqual({ ...nothing, paste: true, port: 8443, allow: [name] });
    expect(parseRelayServerFlags("install", ["--allow", name, "--allow", name])).toMatchObject({ allow: [name, name] });
    expect(parseRelayServerFlags("install", ["--address", "203.0.113.5"])).toEqual({ ...nothing, address: "203.0.113.5" });
    for (const argv of [["--paste", TARGET], ["--paste", "--address", "203.0.113.5"], ["--paste", "--yes"]]) {
      expect(() => parseRelayServerFlags("install", argv)).toThrow("--paste prints a start script for a server that is still to be ordered, and does nothing else.");
    }
    expect(parseRelayServerFlags("install", [TARGET, "--allow", name, "--address", "203.0.113.5"])).toEqual({ ...nothing, server: TARGET, allow: [name], address: "203.0.113.5" });
    expect(() => parseRelayServerFlags("install", ["--allow", name, "--address", "203.0.113.5"])).toThrow("A relay that runs learns one by monad relay allow <name>");
    for (const argv of [["--allow"], ["--allow", "me"], ["--allow", "$(id)"]]) {
      expect(() => parseRelayServerFlags("install", argv)).toThrow("--allow needs the name of a computer, as monad relay status prints it there");
    }
    expect(() => parseRelayServerFlags("uninstall", ["--paste"])).toThrow("unknown flag --paste");
  });
});
