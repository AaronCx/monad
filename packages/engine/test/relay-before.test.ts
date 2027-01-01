import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppConfig, saveAppWay, writeAppConfig } from "../src/app-config.ts";
import { readRelayBefore, relayBeforePath, saveAppRelays } from "../src/relay-before.ts";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

const [FIRST, SECOND, THIRD] = ["203.0.113.5:443", "relay.example.net:443", "[2001:db8::5]:7334"] as const;

/** A home with an app.json, and both relays as the next monadd finds them there. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), "monad-relay-before-"));
  dirs.push(dir);
  const [config, note] = [join(dir, "app.json"), relayBeforePath({ MONAD_HOME: dir })];
  const now = () => {
    const { relay } = readAppConfig(config) ?? {};
    return [relay, readRelayBefore(relay, note)];
  };
  return { config, note, now };
}

describe("the relay from before", () => {
  test("stands in a file of its own, so that app.json has nothing that an older monadd refuses", () => {
    const { config, note, now } = home();
    saveAppRelays(FIRST, undefined, config);
    expect({ now: now(), note: existsSync(note) }).toEqual({ now: [FIRST, undefined], note: false });
    saveAppRelays(SECOND, FIRST, config);
    expect(now()).toEqual([SECOND, FIRST]);
    expect(readAppConfig(config)).toEqual({ machineId: expect.any(String), relay: SECOND });
    if (process.platform !== "win32") {
      expect(statSync(note).mode & 0o777).toBe(0o600);
    }
    // Back again: the two change places.
    saveAppRelays(FIRST, SECOND, config);
    expect(now()).toEqual([FIRST, SECOND]);
  });

  test("goes with what a person ends, and so does the file", () => {
    for (const [relay, left] of [[SECOND, [SECOND, undefined]], [FIRST, [FIRST, undefined]], [null, [undefined, undefined]]] as const) {
      const { config, note, now } = home();
      saveAppRelays(SECOND, FIRST, config);
      saveAppRelays(relay, undefined, config);
      expect({ now: now(), note: existsSync(note) }).toEqual({ now: left as never, note: false });
    }
  });

  test("is none as soon as app.json names another relay than it was noted for, as an older monadd or a person can have it", () => {
    const { config, now } = home();
    saveAppRelays(SECOND, FIRST, config);
    for (const relay of [THIRD, FIRST, null]) {
      saveAppWay({ relay }, config);
      expect(now()).toEqual([relay ?? undefined, undefined]);
    }
  });

  test("is none where nobody can make anything of the file, or another user could have written it", () => {
    const { config, note, now } = home();
    writeAppConfig({ machineId: crypto.randomUUID(), relay: SECOND }, config);
    for (const text of ["", "{", `"${FIRST}"`, JSON.stringify({ relay: SECOND }), JSON.stringify({ relay: SECOND, before: "nowhere" }), JSON.stringify({ relay: SECOND, before: SECOND })]) {
      writeFileSync(note, text, { mode: 0o600 });
      expect({ text, now: now() }).toEqual({ text, now: [SECOND, undefined] });
    }
    // A later monad may say more in it.
    writeFileSync(note, JSON.stringify({ relay: SECOND, before: FIRST, since: "noon" }), { mode: 0o600 });
    expect(now()).toEqual([SECOND, FIRST]);
    if (process.platform !== "win32") {
      chmodSync(note, 0o666);
      expect(now()).toEqual([SECOND, undefined]);
    }
  });

  test("stays as it was where app.json cannot be read", () => {
    const { config, note } = home();
    saveAppRelays(SECOND, FIRST, config);
    writeFileSync(config, "{", { mode: 0o600 });
    expect(() => saveAppRelays(THIRD, SECOND, config)).toThrow("is not valid JSON");
    expect(readRelayBefore(SECOND, note)).toBe(FIRST);
  });
});
