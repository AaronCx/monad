import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, fstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigPath, ensureAppConfig, readAppConfig, writeAppConfig } from "../src/app-config.ts";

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

describe("app.json", () => {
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
    expect(thrown(() => readAppConfig(path))).toBe(`${path} has settings monad does not understand: address (custom)`);
  });

  test("refuses unknown settings and broken JSON without quoting them", () => {
    const path = join(tempHome(), "app.json");
    writeFileSync(path, '{"machineId": "secret-looking-value"', { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).toBe(`${path} is not valid JSON`);
    writeFileSync(path, JSON.stringify({ machineId: crypto.randomUUID(), extra: "secret-looking-value" }), { mode: 0o600 });
    expect(thrown(() => readAppConfig(path))).not.toContain("secret-looking-value");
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
