import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigPath, ensureAppConfig, readAppConfig, saveAppAddress, saveAppWay, writeAppConfig } from "../src/app-config.ts";
import { checkOwnFile, replaceOwnFile } from "../src/own-file.ts";

let dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-app-config-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function thrown(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "nothing thrown";
}

/** What every reader of app.json says of an address that monad does not take: how to put it right, in one sentence. */
const notTaken = (path: string) =>
  `the address for phones in ${path} is not one that monad takes; run monad device expose, which writes a new one, or take "address" out of that file`;

describe("app.json", () => {
  test("says that the door for the home network may be open, and has no word of it when not: an older monadd refuses the file with one", () => {
    const path = join(tempHome(), "app.json");
    saveAppWay({ home: true }, path);
    const { machineId } = readAppConfig(path) ?? {};
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machineId, home: true });
    saveAppAddress("https://machine.example.ts.net:7443", path);
    const rest = { machineId, address: "https://machine.example.ts.net:7443" };
    expect(readAppConfig(path)).toEqual({ ...rest, home: true } as never);
    saveAppWay({ home: false }, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(rest);
  });

  test("names the relay that monadd calls, beside the door for the home network, and neither touches the other", () => {
    const path = join(tempHome(), "app.json");
    const relay = "relay.example.net:7334";
    saveAppWay({ relay }, path);
    const { machineId } = readAppConfig(path) ?? {};
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machineId, relay });
    saveAppWay({ home: true }, path);
    saveAppWay({ relay: "203.0.113.5:443" }, path);
    expect(readAppConfig(path)).toEqual({ machineId, home: true, relay: "203.0.113.5:443" } as never);
    saveAppWay({ home: false }, path);
    expect(readAppConfig(path)).toEqual({ machineId, relay: "203.0.113.5:443" } as never);
    saveAppWay({ relay: null }, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machineId });
    expect(() => saveAppWay({ relay: "relay.example.net" }, path)).toThrow();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machineId });
  });

  test("an address that stayed only for monad's own ways goes with the last of them, and is a whole one again when it is published again", () => {
    const path = join(tempHome(), "app.json");
    const address = "https://machine.example.ts.net:7443";
    const { machineId } = ensureAppConfig(path);
    writeAppConfig({ machineId, address, home: true, withdrawn: true }, path);
    saveAppWay({ home: true }, path);
    expect(readAppConfig(path)).toEqual({ machineId, address, home: true, withdrawn: true } as never);
    saveAppAddress(address, path);
    expect(readAppConfig(path)).toEqual({ machineId, address, home: true } as never);
    writeAppConfig({ machineId, address, home: true, withdrawn: true }, path);
    const relay = "relay.example.net:7334";
    saveAppWay({ relay }, path);
    saveAppWay({ home: false }, path);
    expect(readAppConfig(path)).toEqual({ machineId, address, relay, withdrawn: true } as never);
    saveAppWay({ relay: null }, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machineId });
  });

  test("lives under MONAD_HOME", () => {
    const home = tempHome();
    expect(appConfigPath({ MONAD_HOME: home })).toBe(join(home, "app.json"));
  });

  test("is absent until made, and the machine id is made once", () => {
    const path = join(tempHome(), "app.json");
    expect(readAppConfig(path)).toBeUndefined();
    const first = ensureAppConfig(path);
    expect(first.machineId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ensureAppConfig(path)).toEqual(first);
    expect(readAppConfig(path)).toEqual(first);
  });

  test.skipIf(process.platform === "win32")("is written 0600", () => {
    const path = join(tempHome(), "app.json");
    ensureAppConfig(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("keeps the machine id when the address is set", () => {
    const path = join(tempHome(), "app.json");
    const { machineId } = ensureAppConfig(path);
    writeAppConfig({ machineId, address: "https://machine.example.ts.net:7443" }, path);
    expect(readAppConfig(path)).toEqual({ machineId, address: "https://machine.example.ts.net:7443" });
  });

  test("refuses an address Funnel could publish, or one that is not an https origin", () => {
    const path = join(tempHome(), "app.json");
    const { machineId } = ensureAppConfig(path);
    expect(() => writeAppConfig({ machineId, address: "https://machine.example.ts.net:443" }, path)).toThrow();
    writeFileSync(path, JSON.stringify({ machineId, address: "http://machine.example.ts.net:7443" }), { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).toBe(notTaken(path));
  });

  // Everything the phone signs names the address, so monadd must have it in the one spelling that the proof takes.
  test("refuses an address with xn--, an IP address, a capital letter or a port of Funnel", () => {
    const path = join(tempHome(), "app.json");
    const { machineId } = ensureAppConfig(path);
    for (const address of [
      "https://xn--bcher-kva.example.ts.net:7443",
      "https://100.64.0.1:7443",
      "https://Machine.example.ts.net:7443",
      "https://machine.example.ts.net:8443",
    ]) {
      expect(() => writeAppConfig({ machineId, address }, path)).toThrow();
      writeFileSync(path, JSON.stringify({ machineId, address }), { mode: 0o600 });
      expect(thrown(() => readAppConfig(path))).toBe(notTaken(path));
    }
  });

  test("saves an address in place of one that it does not take, and keeps the machine id and the name", () => {
    const path = join(tempHome(), "app.json");
    const address = "https://machine.example.ts.net:7443";
    const machineId = crypto.randomUUID();
    for (const old of ["https://100.64.0.1:7443", "https://xn--bcher-kva.example.ts.net:7443", address, undefined]) {
      writeFileSync(path, JSON.stringify({ machineId, name: "Desk", address: old }), { mode: 0o600 });
      saveAppAddress(address, path);
      expect(readAppConfig(path)).toEqual({ machineId, name: "Desk", address });
    }
  });

  test("saves an address where there is no app.json yet, with a new machine id", () => {
    const path = join(tempHome(), "app.json");
    saveAppAddress("https://machine.example.ts.net:7443", path);
    expect(readAppConfig(path)).toEqual({
      machineId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      address: "https://machine.example.ts.net:7443",
    });
  });

  test("saves no address over a file that is wrong in another way, and none that it does not take", () => {
    const path = join(tempHome(), "app.json");
    const address = "https://machine.example.ts.net:7443";
    const machineId = crypto.randomUUID();
    const wide = "https://100.64.0.1:7443";
    for (const text of [
      '{"machineId":',
      JSON.stringify({ machineId: "not-an-id", address: wide }),
      JSON.stringify({ machineId, address: wide, extra: 1 }),
    ]) {
      writeFileSync(path, text, { mode: 0o600 });
      expect(() => saveAppAddress(address, path)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    writeAppConfig({ machineId, address }, path);
    expect(() => saveAppAddress(wide, path)).toThrow();
    expect(readAppConfig(path)).toEqual({ machineId, address });
  });

  test("refuses unknown settings and broken JSON without quoting them", () => {
    const path = join(tempHome(), "app.json");
    writeFileSync(path, '{"machineId": "secret-looking-value"', { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).toBe(`${path} is not valid JSON`);
    writeFileSync(path, JSON.stringify({ machineId: crypto.randomUUID(), extra: "secret-looking-value" }), { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).not.toContain("secret-looking-value");
    // With more than the address wrong, a new address alone would not put it right.
    writeFileSync(path, JSON.stringify({ machineId: crypto.randomUUID(), address: "https://100.64.0.1:7443", extra: 1 }), { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).toContain(`${path} has settings monad does not understand: address (custom)`);
  });

  test.skipIf(process.platform === "win32")("refuses a file others can write or another user owns", () => {
    const path = join(tempHome(), "app.json");
    ensureAppConfig(path);
    chmodSync(path, 0o620);
    expect(thrown(() => readAppConfig(path))).toBe(`${path} is writable by other users; run chmod 600 ${path}`);
    chmodSync(path, 0o600);
    const foreign = ((fd: number) => ({ ...fstatSync(fd), uid: (process.getuid?.() ?? 0) + 1 })) as typeof fstatSync;
    expect(thrown(() => readAppConfig(path, foreign))).toBe(`${path} is owned by another user`);
    expect(readFileSync(path, "utf8")).toContain("machineId");
  });
});

describe("checkOwnFile on win32", () => {
  test("warns once per file outside the user profile, not at every read", () => {
    // The door reads app.json for every request: a warning each time would put a line per request in the log.
    const outside = process.platform === "win32" ? `Z:\\elsewhere-${crypto.randomUUID()}` : `/elsewhere-${crypto.randomUUID()}`;
    const fstat = (() => ({ uid: 0, mode: 0o100600 })) as unknown as typeof fstatSync;
    const warnings: string[] = [];
    const original = console.error;
    console.error = (...line: unknown[]) => {
      warnings.push(line.join(" "));
    };
    try {
      for (let i = 0; i < 5; i += 1) {
        checkOwnFile(-1, join(outside, "app.json"), "monadd", fstat, "win32");
      }
      checkOwnFile(-1, join(outside, "providers.json"), "monad native", fstat, "win32");
    } finally {
      console.error = original;
    }
    expect(warnings).toEqual([
      `monadd: ${join(outside, "app.json")} is outside your user profile; make sure only you can read and change it`,
      `monad native: ${join(outside, "providers.json")} is outside your user profile; make sure only you can read and change it`,
    ]);
  });
});

describe("replaceOwnFile", () => {
  // monadd.json is rewritten while monadd runs, and the command line reads it at any moment.
  test.skipIf(process.platform === "win32")("never shows a reader half of a file, nor truncates the one it has open", () => {
    const path = join(tempHome(), "monadd.json");
    const old = `${JSON.stringify({ port: 1, pid: 2 })}\n`;
    replaceOwnFile(path, old);
    const fd = openSync(path, "r");
    try {
      replaceOwnFile(path, `${JSON.stringify({ port: 1, pid: 2, appPort: 3 })}\n`);
      // A file written in place would be truncated under the reader; a replaced one is left whole.
      expect(readFileSync(fd, "utf8")).toBe(old);
    } finally {
      closeSync(fd);
    }
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ port: 1, pid: 2, appPort: 3 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(path, ".."))).toEqual(["monadd.json"]);
  });

  test("waits on Windows for whoever has the file open just then, and not for long", () => {
    const home = tempHome();
    const path = join(home, "providers.json");
    writeFileSync(path, "old");
    let tries = 0;
    /** Refuses the first `times` tries, as Windows does while another program has the file open. */
    const refuses = (code: string, times: number): typeof renameSync => (from, to) => {
      tries += 1;
      if (tries <= times) {
        throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      }
      renameSync(from, to);
    };
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      tries = 0;
      replaceOwnFile(path, code, "win32", refuses(code, 1));
      expect([tries, readFileSync(path, "utf8")]).toEqual([2, code]);
    }
    const start = performance.now();
    expect(() => replaceOwnFile(path, "new", "win32", refuses("EPERM", Number.POSITIVE_INFINITY))).toThrow("EPERM");
    const took = performance.now() - start;
    expect([took > 150, took < 2000]).toEqual([true, true]);
    // No wait makes any other failure good, nor this one anywhere else.
    for (const [platform, code] of [["win32", "ENOSPC"], ["linux", "EPERM"]] as const) {
      tries = 0;
      expect(() => replaceOwnFile(path, "new", platform, refuses(code, 1))).toThrow(code);
      expect(tries).toBe(1);
    }
    expect([readFileSync(path, "utf8"), readdirSync(home)]).toEqual(["EBUSY", ["providers.json"]]);
  });

  test("leaves no temporary file behind when it cannot write", () => {
    const home = tempHome();
    expect(() => replaceOwnFile(join(home, "missing", "monadd.json"), "{}")).toThrow();
    expect(readdirSync(home)).toEqual([]);
  });
});
