import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appConfigPath, appKeysPath, ensureAppKeys, readAppKeys, writeAppConfig } from "@aaroncx/engine";
import { relayName } from "@aaroncx/protocol";
import { ownPort } from "../../daemon/test/helpers.ts";
import { allowComputer, installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { serverScript } from "../src/relay-server.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, newHome, nothing, scripted, TARGET } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";

/**
 * What comes behind `monad relay install` (relay-install.test.ts): another run of it, `allow`, `status` and `uninstall`, for a relay that
 * is there. In a file of its own, because a file goes into Bun's cache from 50 KB on, and with both in one of 53 KB every run but the first
 * ended before any test with "relayText is not defined", the macro of relay-server.ts (Bun 1.3.14). Without the cache it did not.
 */

setDefaultTimeout(60_000);

afterAll(cleanUp);

describe.skipIf(process.platform === "win32")("a relay that is there", () => {
  async function installed(computers = 1) {
    const { control, told } = scripted();
    const all = around(control);
    const port = ownPort();
    const keys = ensureAppKeys(appKeysPath({ MONAD_HOME: all.home }));
    const others = Array.from({ length: computers - 1 }, () => newKey().name);
    for (const other of others) {
      expect((await all.server.run(serverScript(), ["install", String(port), other])).code).toBe(0);
    }
    expect(await installRelay(all.deps(new FakeTerminal({ answers: ["y"] })), { ...nothing, server: TARGET, address: "127.0.0.1", port })).toBe(0);
    all.server.calls();
    const say = async (command: typeof allowComputer, answers: Typed[], flags = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await command(all.deps(terminal), { ...nothing, ...flags }), text: terminal.output };
    };
    return { ...all, control, told, port, name: relayName(keys.signKey), others, say };
  }

  test("allow lets one more computer in, by the server that install used, and says what to run there", async () => {
    const { server, port, name, say } = await installed();
    const other = newKey().name;
    const next = `On that computer, run: monad device expose --relay 127.0.0.1:${port}\n`;
    const no = await say(allowComputer, [""], { name: other });
    expect({ code: no.code, end: no.text.endsWith("Nothing was changed.\n"), calls: server.calls() }).toEqual({ code: 1, end: true, calls: [] });
    const yes = await say(allowComputer, ["y"], { name: other });
    expect({ code: yes.code, end: yes.text.endsWith(next) }).toEqual({ code: 0, end: true });
    expect(readFileSync(server.unit, "utf8")).toContain(` --allow ${name} --allow ${other}\n`);
    expect(await say(allowComputer, [], { name: other })).toEqual({ code: 0, text: `That computer may use the relay at ${TARGET} already.\n${next}` });
  });

  test("--allow lets other computers in with the same install, which says so before the yes, behind it, and where it has to be run again", async () => {
    const { server, port, name, say, others } = await installed(2);
    const [one, two] = [newKey().name, newKey().name];
    const flags = { server: TARGET, allow: [one, name, two, ...others] };
    const { code, text } = await say(installRelay, ["y"], flags);
    const [plan = "", end = ""] = text.split("Go on? [y/N] ");
    expect({ code, unit: / --port \d+ (.*)/.exec(readFileSync(server.unit, "utf8"))?.[1] }).toEqual({ code: 0, unit: [...others, name, one, two].map((each) => `--allow ${each}`).join(" ") });
    expect(plan).toContain(`\n  give a line there to ${one} and ${two} too, as you named them\n`);
    expect(end).toContain(`\nOn each computer that you named with --allow, run: monad device expose --relay 127.0.0.1:${port}\n`);

    server.set({ closed: "" });
    expect((await say(installRelay, ["y"], { ...flags, allow: [one], port: ownPort() })).text).toEndWith(`When the port is open, run the same again: monad relay install ${TARGET} --allow ${one}\n`);
  });

  test("uninstall takes away this computer alone where others use it, and with --all the whole", async () => {
    const { server, name, others, say, told } = await installed(2);
    const one = await say(uninstallRelay, ["y"]);
    expect(one).toEqual({
      code: 0,
      text: `This takes this computer off the relay at ${TARGET}. It goes on for one other computer. --all takes it away for all of them.
monadd then calls no relay, and your phones reach this computer only at home or through Tailscale, where that is set up.
Go on? [y/N] 
monadd calls no relay any more.
Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.
`,
    });
    expect(told.at(-1)).toBe(null);
    expect(readFileSync(server.unit, "utf8")).not.toContain(name);
    // What install noted is gone with it, and somebody else's relay is taken away only where that is said.
    const error = await say(uninstallRelay, []).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toBe("monad relay uninstall needs the server, such as root@203.0.113.5: this computer has installed none");
    const not = await say(uninstallRelay, [], { server: TARGET });
    expect(not).toEqual({ code: 1, text: `The relay at ${TARGET} is not for this computer but for one other computer. --all takes it away for them too. Nothing was changed.\n` });
    expect(others).toHaveLength(1);
    const all = await say(uninstallRelay, ["y"], { server: TARGET, all: true });
    expect({ code: all.code, lose: all.text.includes("It is there for one other computer too, which lose it."), files: server.files() }).toEqual({ code: 0, lose: true, files: [] });
  });

  test("which ways are left it reads in the home that it was given, and not in the one of whoever runs it", async () => {
    const { say } = await installed();
    const [before, other] = [process.env.MONAD_HOME, newHome()];
    writeAppConfig({ machineId: crypto.randomUUID(), home: true }, appConfigPath({ MONAD_HOME: other }));
    process.env.MONAD_HOME = other;
    try {
      expect((await say(uninstallRelay, ["y"])).text).toEndWith("Phones cannot reach monad here until monad device expose or monad device expose --home runs. They stay paired.\n");
    } finally {
      if (before === undefined) {
        Reflect.deleteProperty(process.env, "MONAD_HOME");
      } else {
        process.env.MONAD_HOME = before;
      }
    }
  });

  test("an update keeps the address that somebody named, where ssh goes another way", async () => {
    const { control, told } = scripted();
    const { server, deps, home } = around(control);
    // As through a VPN. No phone would find it there, and without the name this is refused.
    server.set({ host: "10.0.0.5" });
    const port = ownPort();
    const flags = { ...nothing, yes: true, server: TARGET };
    expect(await installRelay(deps(), { ...flags, address: "127.0.0.1", port })).toBe(0);
    const note = { server: TARGET, address: `127.0.0.1:${port}`, named: true };
    expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual(note);
    // As status says to do it, and by another name that ssh has for the same server.
    for (const server of [TARGET, "srv"]) {
      expect(await installRelay(deps(), { ...flags, server })).toBe(0);
      expect(JSON.parse(readFileSync(join(home, "relay.json"), "utf8"))).toEqual({ ...note, server });
    }
    expect(told).toEqual([note.address, note.address, note.address]);
  });

  test("a second server: the note is of the first one until the new one was reached, and the person reads that it goes on and how to take it off", async () => {
    const { server, home, control, told, port, say } = await installed();
    const other = "root@b.example.net";
    server.set({ elsewhere: other });
    const second = around(control, { home });
    second.server.set({ elsewhere: TARGET, "curl-fails": "" });
    const next = ownPort();
    const note = () => JSON.parse(readFileSync(join(home, "relay.json"), "utf8"));
    const first = { server: TARGET, address: `127.0.0.1:${port}`, named: true };
    const install = async () => {
      const terminal = new FakeTerminal({ answers: ["y"] });
      const code = await installRelay(second.deps(terminal), { ...nothing, server: other, address: "127.0.0.1", port: next });
      return { code, text: terminal.output };
    };
    const failed = await install();
    expect({ code: failed.code, note: note(), told }).toEqual({ code: 1, note: first, told: [first.address] });
    expect(failed.text).toEndWith(`The same command can be run again, and monad relay uninstall ${other} makes sure that nothing is left there.\n`);

    second.server.set({ "curl-fails": undefined });
    const { code, text } = await install();
    expect({ code, note: note(), told }).toEqual({ code: 0, note: { server: other, address: `127.0.0.1:${next}`, named: true, before: first }, told: [first.address, `127.0.0.1:${next}`] });
    // No phone is paired that could need the old one. With one it is another matter: relay-moves.test.ts.
    const [plan = "", end = ""] = text.split("Go on? [y/N] ");
    expect(plan).toContain(`\nWhat monad put on ${TARGET} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. Nothing calls it any more then, so take it off: monad relay uninstall ${TARGET}\n`);
    expect(end).toContain(`\nWhat monad put on ${TARGET} is still there, and nothing calls it any more. Take it off: monad relay uninstall ${TARGET}\n`);

    // For as long as there is something to take off, the one without a word could be the wrong one.
    expect(await say(uninstallRelay, [])).toEqual({
      code: 1,
      text: `monad relay uninstall needs the server, because there are two. Nothing was changed.
To end the old one, at ${first.address}: monad relay uninstall ${TARGET}
To end the present one, at 127.0.0.1:${next}: monad relay uninstall ${other}
monad relay status says whether a phone still needs the old one.
`,
    });
    // As it says: monadd stays with the new one, and nothing has to be said of that.
    const off = await say(uninstallRelay, ["y"], { server: TARGET });
    expect({ code: off.code, monadd: off.text.includes("monadd"), files: server.files(), told: told.length, note: note() }).toEqual({ code: 0, monadd: false, files: [], told: 2, note: { server: other, address: `127.0.0.1:${next}`, named: true } });
  });

  test("a relay that moved to a port that is closed: uninstall ends the line that monadd still has to the port before", async () => {
    const { server, told, say, port } = await installed();
    server.set({ closed: "" });
    const next = ownPort();
    const { code, text } = await say(installRelay, ["y"], { server: TARGET, port: next });
    expect({ code, saysNothingChanged: text.includes("nothing has changed for your phones") }).toEqual({ code: 1, saysNothingChanged: false });
    expect(text).toContain(`\nmonadd still calls port ${port} of the server, and the relay is at port ${next} now. So no phone gets through from outside until monadd reaches it there.\n`);
    expect(readFileSync(server.unit, "utf8")).toContain(` --port ${next} `);
    expect((await say(uninstallRelay, ["y"])).code).toBe(0);
    expect(told).toEqual([`127.0.0.1:${port}`, null]);
  });

  test("uninstall knows the server also by another name that ssh has for it", async () => {
    const { told, say, home, server, port } = await installed();
    const { code, text } = await say(uninstallRelay, ["y"], { server: "srv" });
    expect({ code, told, files: server.files(), note: existsSync(join(home, "relay.json")) }).toEqual({ code: 0, told: [`127.0.0.1:${port}`, null], files: [], note: false });
    expect(text).toContain("monadd calls no relay any more.\n");
  });

  test("where it cannot tell whether monadd calls the relay that it took off, it says so", async () => {
    const { control, told, say, home } = await installed();
    rmSync(join(home, "relay.json"));
    await control.setRelay("relay.example.net:443");
    const { code, text } = await say(uninstallRelay, ["y"], { server: TARGET });
    expect({ code, told: told.at(-1) }).toEqual({ code: 0, told: "relay.example.net:443" });
    expect(text).toEndWith("monadd still calls the relay at relay.example.net:443. If that is the one that was taken off here, monad device unexpose --relay ends that.\n");
  });

  test("uninstall for a server that has no relay leaves the one alone that monadd calls on another", async () => {
    const { home, control, told, server: first, port } = await installed();
    const second = around(control, { home });
    second.server.set({ elsewhere: TARGET });
    const terminal = new FakeTerminal({ answers: [] });
    expect(await uninstallRelay(second.deps(terminal), { ...nothing, server: "me@other.example.net" })).toBe(0);
    expect(terminal.output).toBe("There is no relay at me@other.example.net.\n");
    expect({ told, there: first.files().length > 0, note: JSON.parse(readFileSync(join(home, "relay.json"), "utf8")) }).toEqual({
      told: [`127.0.0.1:${port}`],
      there: true,
      note: { server: TARGET, address: `127.0.0.1:${port}`, named: true },
    });
  });

  test("uninstall leaves monadd alone where that calls another relay by now", async () => {
    const { server, control, told, say } = await installed();
    await control.setRelay("other.example.net:443");
    const { code, text } = await say(uninstallRelay, ["y"]);
    expect({ code, told: told.at(-1), files: server.files(), says: text.includes("monadd") }).toEqual({ code: 0, told: "other.example.net:443", files: [], says: false });
  });

  test("a server that is gone: uninstall says what is left to do and changes nothing, and with --gone this computer forgets it", async () => {
    const { server, told, say, home, port } = await installed();
    server.set({ "ssh-fails": "" });
    const { code, text } = await say(uninstallRelay, []);
    expect({ code, told: told.length, note: existsSync(join(home, "relay.json")) }).toEqual({ code: 1, told: 1, note: true });
    expect(text).toEndWith(`If that server is gone for good: monad relay uninstall ${TARGET} --gone has this computer forget it.\n`);

    server.set({ "ssh-calls": "" });
    const no = await say(uninstallRelay, ["n"], { gone: true });
    expect({ code: no.code, told: told.length, note: existsSync(join(home, "relay.json")) }).toEqual({ code: 1, told: 1, note: true });
    const gone = await say(uninstallRelay, ["y"], { gone: true });
    expect({ code: gone.code, told, note: existsSync(join(home, "relay.json")) }).toEqual({ code: 0, told: [`127.0.0.1:${port}`, null], note: false });
    expect(gone.text).toStartWith(`This computer forgets ${TARGET}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.
monadd then calls no relay, and your phones reach this computer only at home or through Tailscale, where that is set up.
Go on? [y/N] 
monadd calls no relay any more.
`);
    // Nobody was called: -G only reads the settings, and -O speaks to a connection of this computer that there is not.
    expect(server.get("ssh-calls").split("\n").filter((line) => line !== "" && !/^-[GO] /.test(line))).toEqual([]);

    const again = await say(uninstallRelay, [], { server: TARGET, gone: true });
    expect(again).toEqual({ code: 1, text: `This computer has no note of ${TARGET}, so there is nothing to forget. What monadd calls ends with monad device unexpose --relay.\n` });
  });

  test("to forget a server does not end the line that monadd has to another one", async () => {
    const { control, told, say, home, server } = await installed();
    await control.setRelay("old.example.net:7334");
    const { code, text } = await say(uninstallRelay, ["y"], { gone: true });
    expect({ code, monadd: text.includes("monadd"), told: told.at(-1) }).toEqual({ code: 0, monadd: false, told: "old.example.net:7334" });
    expect({ note: existsSync(join(home, "relay.json")), stays: server.files().length > 0 }).toEqual({ note: false, stays: true });
  });

  test("status says what this computer sees, and with the server what that says, and is 0 only where it is fine", async () => {
    const { server, name, port, say } = await installed();
    const fine = await say(relayStatus, []);
    expect(fine).toEqual({
      code: 0,
      text: `This computer's name at a relay: ${name}
The line to the relay at 127.0.0.1:${port} stands.
From this computer a relay of monad's answers at 127.0.0.1:${port}.
What the server itself says: monad relay status ${TARGET}
`,
    });
    writeFileSync(join(server.folder, "relay.js"), "an older one");
    const old = await say(relayStatus, [], { server: TARGET });
    expect(old.text).toEndWith(`  ${name}  (this computer)\nIt is not the relay that this monad would put there. To renew it: monad relay install ${TARGET}\n`);
    await server.run(serverScript(), ["uninstall", "all"]);
    const gone = await say(relayStatus, [], { server: TARGET });
    expect(gone.code).toBe(1);
    expect(gone.text).toContain(`From this computer no relay answers at 127.0.0.1:${port}: it takes no connection (ECONNREFUSED).\n`);
    expect(gone.text).toEndWith(`At ${TARGET} (Ubuntu 24.04.5 LTS) there is no relay that monad relay install made.\n`);
  });

  test("status says the name of a computer that never had one, so that another one can let it in", async () => {
    const { server, others, say } = await installed(2);
    expect(others).toHaveLength(1);
    const second = around(scripted().control);
    const terminal = new FakeTerminal();
    expect(await relayStatus(second.deps(terminal), nothing)).toBe(1);
    const name = /^This computer's name at a relay: (m-[0-9a-f]{32})\n/.exec(terminal.output)?.[1] as string;
    // It is the one that it keeps.
    expect(name).toBe(relayName(readAppKeys(appKeysPath({ MONAD_HOME: second.home }))?.signKey ?? ""));
    expect((await say(allowComputer, ["y"], { name })).code).toBe(0);
    expect(readFileSync(server.unit, "utf8")).toContain(` --allow ${name}\n`);
    // With phones and without keys it would be another computer to them.
    const error = await relayStatus(around(scripted(undefined, { devices: 1 }).control).deps(), nothing).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toEndWith("which holds this computer's keys, is missing: put it back, or pair every phone again");
  });

  test("a note that somebody changed is not followed", async () => {
    const { home, say } = await installed();
    const good = { server: TARGET, address: "127.0.0.1:1" };
    const changed = [
      { before: { server: "-oProxyCommand=x", address: "127.0.0.1:2" } },
      { before: { server: TARGET } },
      { before: null },
      { ordered: { host: "127.0.0.1", ports: ["1;id"] } },
      { ordered: null },
    ];
    for (const text of [
      "{",
      "null",
      '{"server":"-oProxyCommand=x","address":"127.0.0.1:1"}',
      `{"server":"${TARGET}","address":"x"}`,
      // One from before says nothing where none is the present one, and each part that is there is looked at.
      JSON.stringify({ before: good }),
      ...changed.map((part) => JSON.stringify({ ...good, ...part })),
    ]) {
      writeFileSync(join(home, "relay.json"), text);
      const error = await say(uninstallRelay, []).then(() => undefined, (reason: Error) => reason);
      expect({ text, said: error?.message }).toEqual({ text, said: `${join(home, "relay.json")} is not what monad relay install wrote. Remove that file, and name the server in the command, or pass --here for the relay on this Mac` });
    }
  });

  test("is asked for nothing where somebody else can have written its note: that says whom ssh calls, and which address is this Mac's", async () => {
    const { home, say } = await installed();
    const path = join(home, "relay.json");
    for (const mode of [0o666, 0o620]) {
      chmodSync(path, mode);
      for (const command of [uninstallRelay, relayStatus]) {
        const error = await say(command, []).then(() => undefined, (reason: Error) => reason);
        expect({ mode, said: error?.message }).toEqual({ mode, said: `${path} is writable by other users; run chmod 600 ${path}` });
      }
    }
    chmodSync(path, 0o600);
    expect((await say(uninstallRelay, ["y"])).code).toBe(0);
  });
});
