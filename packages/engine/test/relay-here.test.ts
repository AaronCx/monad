import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRelayHere, relayHereNote, relayHerePath, saveRelayHere } from "../src/relay-here.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the relay on this computer", () => {
  test("stands in a file of its own, which goes with it", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    expect(readRelayHere(path)).toBeUndefined();
    saveRelayHere({ relay: "203.0.113.5:7334" }, path);
    expect(readRelayHere(path)).toBe("203.0.113.5:7334");
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    saveRelayHere({ relay: "home.example.net:7334" }, path);
    expect(readRelayHere(path)).toBe("home.example.net:7334");
    saveRelayHere(undefined, path);
    saveRelayHere(undefined, path);
    expect({ now: readRelayHere(path), file: existsSync(path) }).toEqual({ now: undefined, file: false });
  });

  test("is none for monadd while phones are told nothing of it, and the command that goes on finds what they are to be told", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    expect(relayHereNote(path)).toEqual({});
    saveRelayHere({ next: "home.example.net:7334" }, path);
    expect({ relay: readRelayHere(path), note: relayHereNote(path) }).toEqual({ relay: undefined, note: { next: "home.example.net:7334" } });
    saveRelayHere({ relay: "203.0.113.5:7334", next: "home.example.net:7334" }, path);
    expect({ relay: readRelayHere(path), note: relayHereNote(path) }).toEqual({ relay: "203.0.113.5:7334", note: { relay: "203.0.113.5:7334", next: "home.example.net:7334" } });
    // Of addresses that are those of servers monadd is told nothing but that.
    const openedAt = new Date().toISOString();
    const servers = [{ address: "server.example.net:7334" }, { address: "home.example.net:7334", since: openedAt }];
    saveRelayHere({ servers }, path);
    expect({ relay: readRelayHere(path), note: relayHereNote(path) }).toEqual({ relay: undefined, note: { servers } });
    saveRelayHere({ relay: "203.0.113.5:7334", openedAt, isTried: true }, path);
    expect(relayHereNote(path)).toEqual({ relay: "203.0.113.5:7334", openedAt, isTried: true });
    // One part that nobody can make anything of takes nothing from the other ones.
    for (const other of [{ next: 7334 }, { servers: "a server" }, { servers: [] }, { servers: [{ address: "a server" }, "203.0.113.9:7334", null] }, { openedAt: "yesterday" }, { openedAt: 1 }, { isTried: "yes" }]) {
      writeFileSync(path, JSON.stringify({ relay: "203.0.113.5:7334", ...other }));
      expect(relayHereNote(path)).toEqual({ relay: "203.0.113.5:7334" });
    }
    writeFileSync(path, JSON.stringify({ servers: [{}, { address: "203.0.113.9:7334", since: "now" }] }));
    expect(relayHereNote(path)).toEqual({ servers: [{ address: "203.0.113.9:7334" }] });
  });

  test("is none where nobody can make anything of the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    for (const text of ["", "{", "null", "[]", '"203.0.113.5:7334"', '{"relay":7334}', '{"relay":"203.0.113.5"}', '{"relay":"203.0.113.5:99999"}']) {
      writeFileSync(path, text);
      expect({ text, relay: readRelayHere(path) }).toEqual({ text, relay: undefined });
    }
  });

  test.skipIf(process.platform === "win32")("is none where somebody else can have written the file: it says where monadd calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    for (const mode of [0o666, 0o620]) {
      saveRelayHere({ relay: "203.0.113.5:7334", next: "home.example.net:7334" }, path);
      chmodSync(path, mode);
      expect({ mode, note: relayHereNote(path) }).toEqual({ mode, note: {} });
      // The command that makes the relay writes it anew, and then it counts again.
      saveRelayHere({ relay: "203.0.113.5:7334" }, path);
      expect(readRelayHere(path)).toBe("203.0.113.5:7334");
    }
  });
});
