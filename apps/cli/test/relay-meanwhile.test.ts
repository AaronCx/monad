import { describe, expect, test } from "bun:test";
import type { DeviceSummary, RelayStanding, WaysResponse } from "@aaroncx/protocol";
import { relayMove, setRelay, unexposeRelay } from "../src/relay-way.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";
import { scriptedTwo } from "./fixtures/relay-around.ts";

/**
 * What another window does while a command waits for the person (decision record 0023, "When the relay moves"): nothing of that is replaced or
 * forgotten without a word, and a command says at its end what it did. And which relay stays where there is no room for a third.
 */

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

  test("the old one where that alone answers and a phone has heard of no later one: it is lost without it", () => {
    expect(stays(ways("unreachable", "connected"), phone(B), phone(A))).toEqual([A, B]);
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
