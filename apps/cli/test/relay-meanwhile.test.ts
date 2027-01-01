import { describe, expect, test } from "bun:test";
import type { DeviceSummary, RelayStanding, WaysResponse } from "@aaroncx/protocol";
import { relayMove } from "../src/relay-way.ts";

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
