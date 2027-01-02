import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigPath, writeAppConfig } from "../src/app-config.ts";
import { readRelayHere, relayHereFile, relayHereNote, relayHerePath, saveRelayHere } from "../src/relay-here.ts";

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
      writeFileSync(path, JSON.stringify({ file: "relay-here", relay: "203.0.113.5:7334", ...other }));
      expect(relayHereNote(path)).toEqual({ relay: "203.0.113.5:7334" });
    }
    writeFileSync(path, JSON.stringify({ file: "relay-here", servers: [{}, { address: "203.0.113.9:7334", since: "now" }] }));
    expect(relayHereNote(path)).toEqual({ servers: [{ address: "203.0.113.9:7334" }] });
  });

  test("is none where nobody can make anything of the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    for (const text of ["", "{", "null", "[]", '"203.0.113.5:7334"', '{"relay":"203.0.113.5:7334"}', ...["7334", '"203.0.113.5"', '"203.0.113.5:99999"'].map((relay) => `{"file":"relay-here","relay":${relay}}`)]) {
      writeFileSync(path, text);
      const isIt = text.includes("relay-here");
      expect({ text, relay: readRelayHere(path), refused: relayHereFile(path).refused }).toEqual({ text, relay: undefined, refused: isIt ? undefined : `${path} is not what monad relay install --here wrote` });
    }
    rmSync(path);
    expect(relayHereFile(path)).toEqual({ note: {} });
  });

  test("is none where another file of the person's stands in its place, which whoever can write the folder can bring about without writing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    const config = appConfigPath({ MONAD_HOME: dir });
    // This one has the address of a relay too, and that is the server's.
    const puts = [() => renameSync(config, path), () => linkSync(config, path), ...(process.platform === "win32" ? [] : [() => symlinkSync("app.json", path)])];
    for (const [index, put] of puts.entries()) {
      writeAppConfig({ machineId: crypto.randomUUID(), relay: "203.0.113.9:7334" }, config);
      put();
      expect({ index, text: readFileSync(path, "utf8").includes("203.0.113.9"), note: relayHereNote(path) }).toEqual({ index, text: true, note: {} });
      rmSync(path);
    }
  });

  test.skipIf(process.platform === "win32")("is none where somebody else can have written the file: it says where monadd calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-relay-here-"));
    dirs.push(dir);
    const path = relayHerePath({ MONAD_HOME: dir });
    for (const mode of [0o666, 0o620]) {
      saveRelayHere({ relay: "203.0.113.5:7334", next: "home.example.net:7334" }, path);
      chmodSync(path, mode);
      // Whoever reads it can say why, because else nobody knows that the relay here is looked for as any other one.
      expect({ mode, ...relayHereFile(path) }).toEqual({ mode, note: {}, refused: `${path} is writable by other users; run chmod 600 ${path}` });
      // The command that makes the relay writes it anew, and then it counts again.
      saveRelayHere({ relay: "203.0.113.5:7334" }, path);
      expect(readRelayHere(path)).toBe("203.0.113.5:7334");
    }
  });
});
