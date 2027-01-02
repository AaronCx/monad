import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { allowComputer, installRelay, relayStatus, uninstallRelay } from "../src/relay-install.ts";
import { pastedScript } from "../src/relay-paste.ts";
import { cleanUp, scripted, TARGET } from "./fixtures/relay-around.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { atHome } from "./fixtures/relay-order-around.ts";

/**
 * A server that was ordered with monad's start script in it (decision record 0023, "A server without ssh"), once its relay is there: the other
 * commands for one that monad never signed in to. How it is ordered is in relay-order.test.ts.
 */

setDefaultTimeout(60_000);

afterAll(cleanUp);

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
    for (const [saved, name] of [[{ address: "198.51.100.7:443", named: true }, "198.51.100.7"], [{ server: TARGET, address: "198.51.100.7:443", named: true }, TARGET]] as const) {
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
