import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appKeysPath, ensureAppKeys } from "@aaroncx/engine";
import { relayName } from "@aaroncx/protocol";
import { ownPort } from "../../../daemon/test/helpers.ts";
import type { allowComputer } from "../../src/relay-install.ts";
import { type OrderFlags, orderRelay } from "../../src/relay-order.ts";
import { type Answer as Typed, FakeTerminal } from "./fake-terminal.ts";
import { around, nothing, scripted } from "./relay-around.ts";

/** What the tests of a server share that is ordered with monad's start script in it (relay-order.test.ts, relay-ordered.test.ts). */

/** A computer whose monadd is scripted, and a provider at whom one server can be ordered. */
export function atHome(monadd = scripted(), more: Parameters<typeof around>[1] = {}) {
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
