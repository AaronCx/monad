import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys } from "@aaroncx/engine";
import { type DeviceSummary, relayName, type RelayStanding, type WaysResponse } from "@aaroncx/protocol";
import { ownPort } from "../../daemon/test/helpers.ts";
import { uninstallRelay } from "../src/relay-install.ts";
import { type OrderFlags, orderRelay } from "../src/relay-order.ts";
import { pastedScript } from "../src/relay-paste.ts";
import { relayMove, setRelay, unexposeRelay } from "../src/relay-way.ts";
import { type Answer as Typed, FakeTerminal } from "./fixtures/fake-terminal.ts";
import { around, cleanUp, nothing, scriptedTwo } from "./fixtures/relay-around.ts";

/**
 * What another window does while a command waits for the person (decision record 0023, "When the relay moves"): nothing of that is replaced or
 * forgotten without a word, and a command says at its end what it did. And which relay stays where there is no room for a third.
 */

setDefaultTimeout(60_000);

afterAll(cleanUp);

const HOST = "127.0.0.1";
const [A, B, NEW] = ["a.example.net:443", "b.example.net:443", "new.example.net:443"];

describe("which of two relays stays beside a third", () => {
  const ways = (state: "unreachable" | "connected", before: "unreachable" | "connected"): WaysResponse =>
    ({ home: false, ways: [], relay: { address: B, state } satisfies RelayStanding, relayBefore: { address: A, state: before } satisfies RelayStanding }) as unknown as WaysResponse;
  const phone = (...heard: string[]) => ({ name: "Pocket", relays: [A, B].map((address) => ({ address, heard: heard.includes(address) })) }) as unknown as DeviceSummary;
  const stays = (now: WaysResponse, ...devices: DeviceSummary[]) => {
    const { keeps, drops } = relayMove(now, devices, NEW);
    return [keeps, drops];
  };

  test("the present one, also where it does not answer for a while, once every phone knows it", () => {
    expect(stays(ways("unreachable", "connected"), phone(B), phone(B))).toEqual([B, A]);
    expect(stays(ways("connected", "connected"), phone(A))).toEqual([B, A]);
    expect(stays(ways("unreachable", "unreachable"), phone(A))).toEqual([B, A]);
  });

  test("the old one where that alone answers and a phone heard last of it: it is lost without it", () => {
    expect(stays(ways("unreachable", "connected"), phone(B), phone(A))).toEqual([A, B]);
  });

  test("but not for a phone of which nothing is noted: every other one would lose its way, and nobody knows whether that helps", () => {
    expect(stays(ways("unreachable", "connected"), phone(B), phone(B), phone())).toEqual([B, A]);
    expect(stays(ways("unreachable", "connected"), phone(B), phone(), phone(A))).toEqual([A, B]);
  });
});

describe("a monadd that can call one relay only, and compares nothing", () => {
  test("is told nothing where it calls another one by now", async () => {
    for (const relay of [NEW, null]) {
      const { control, told, state } = scriptedTwo([A], { isOlder: true });
      const calls = [B];
      const said = await setRelay(control, relay, { calls });
      expect({ said, calls: state.calls, told }).toEqual({
        said: {
          ok: false,
          status: 409,
          code: "relay_changed",
          error: "the relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again",
        },
        calls: [A],
        told: [{ relay, beside: { calls } }],
      });
    }
  });

  test("nor where a phone was paired since that knows the one that would go", async () => {
    const { control, state } = scriptedTwo([A], { isOlder: true, phones: 1 });
    expect(await setRelay(control, NEW, { calls: [A] })).toMatchObject({ ok: false, code: "relay_still_needed" });
    expect(state.calls).toEqual([A]);
    // The same one again takes nothing away, and to end it is what the person asked for.
    for (const [relay, calls] of [[A, [A]], [null, []]] as const) {
      expect((await setRelay(control, relay, { calls: [A] })).ok).toBe(true);
      expect(state.calls).toEqual([...calls]);
    }
  });

  test("and it is told where nothing changed", async () => {
    const { control, state } = scriptedTwo([A], { isOlder: true });
    expect((await setRelay(control, NEW, { calls: [A] })).ok).toBe(true);
    expect(state.calls).toEqual([NEW]);
  });
});

test("unexpose --relay ends what monadd called when it began, and says so where that is another one by now", async () => {
  const one = scriptedTwo([A]);
  expect(await unexposeRelay({ control: one.control, terminal: new FakeTerminal() })).toBe(0);
  expect({ calls: one.state.calls, told: one.told }).toEqual({ calls: [], told: [{ relay: null, beside: { calls: [A] } }] });

  for (const isOlder of [false, true]) {
    const two = scriptedTwo([A], { isOlder });
    const ways = two.control.ways.bind(two.control);
    // Between its question and its word to monadd.
    two.control.ways = async () => {
      const now = await ways();
      two.state.calls = [B];
      return now;
    };
    const terminal = new FakeTerminal();
    expect({ isOlder, code: await unexposeRelay({ control: two.control, terminal }), calls: two.state.calls }).toEqual({ isOlder, code: 1, calls: [B] });
    expect(terminal.output).toContain("by now");
  }
});

describe.skipIf(process.platform === "win32")("an order that costs", () => {
  function person(calls: string[] = []) {
    const monadd = scriptedTwo(calls);
    const all = around(monadd.control);
    const key = relayName(ensureAppKeys(appKeysPath({ MONAD_HOME: all.home })).signKey);
    const port = ownPort();
    const path = join(all.home, "relay.json");
    const note = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
    const write = (next: object) => writeFileSync(path, JSON.stringify(next));
    const order = async (answers: Typed[], flags: Partial<OrderFlags> = {}) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await orderRelay(all.deps(terminal), { ports: [port], allow: [], yes: false, ...flags }, async () => 7), text: terminal.output };
    };
    const uninstall = async (server: string, answers: Typed[]) => {
      const terminal = new FakeTerminal({ answers });
      return { code: await uninstallRelay(all.deps(terminal), { ...nothing, server, gone: true }), text: terminal.output };
    };
    const starts = async () => expect((await all.server.start(pastedScript([port], [key]))).code).toBe(0);
    return { ...monadd, port, note, write, order, uninstall, starts };
  }

  test("is not replaced where another window noted it since the question", async () => {
    const { write, note, order, starts, told } = person();
    await starts();
    const ordered = { host: "198.51.100.5", ports: [443] };
    const asked = async () => {
      write({ ordered });
      return "y";
    };
    const { code, text } = await order([asked], { address: HOST });
    expect({ code, note: note(), told }).toEqual({ code: 1, note: { ordered }, told: [] });
    expect(text).toEndWith("Since this command began another server was ordered, 198.51.100.5, and monad notes one order at a time. So nothing was changed. Run the same again.\n");
    // Then it is said before the yes, and that is enough.
    const again = await order(["y"], { address: HOST });
    expect(again.text.split("Go on? [y/N] ")[0]).toContain("The server that you ordered before, 198.51.100.5, is noted no more then");
    expect({ code: again.code, ordered: note().ordered }).toEqual({ code: 0, ordered: undefined });
  });

  test("stays where somebody does not want to go on with it, names another server and then says no to that too", async () => {
    const { write, note, order } = person();
    const ordered = { host: "198.51.100.5", ports: [443] };
    write({ ordered });
    const { code, text } = await order(["n", "3", HOST, "n"]);
    expect({ code, note: note() }).toEqual({ code: 1, note: { ordered } });
    expect(text).toEndWith("until you delete it at the provider.\nGo on? [y/N] \nNothing was changed.\n");
  });

  test("is not said to be forgotten where its relay came meanwhile, and that one is", async () => {
    // Once the other window noted it already, and once monadd only calls it.
    for (const isNoted of [true, false]) {
      const { write, note, uninstall, port, state, told } = person();
      const ordered = { host: HOST, ports: [port] };
      write({ ordered });
      const address = `${HOST}:${port}`;
      const now = isNoted ? { address, named: true } : { ordered };
      const came = async () => {
        write(now);
        state.calls = [address];
        return "y";
      };
      const { code, text } = await uninstall(HOST, [came]);
      expect({ isNoted, code, note: note(), calls: state.calls, told }).toEqual({ isNoted, code: 1, note: now, calls: [address], told: [] });
      expect(text).toEndWith(`What this computer has noted of ${HOST} is something else by now than when this command began, so nothing was changed. Run it again.\n`);
      // And then it is ended with its line, which is said first.
      const again = await uninstall(HOST, ["y"]);
      expect({ code: again.code, note: note(), calls: state.calls }).toEqual({ code: 0, note: undefined, calls: [] });
      expect(again.text.split("Go on? [y/N] ")[0]).toContain("monadd then calls no relay");
    }
  });
});
