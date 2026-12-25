import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceStore } from "../src/devices.ts";
import { SessionStore } from "../src/store.ts";

const folder = mkdtempSync(join(tmpdir(), "monad-open-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Another program, which has the file for itself for half a second. */
async function heldByAnother(dbPath: string) {
  const program = `
    const { Database } = require("bun:sqlite");
    const db = new Database(${JSON.stringify(dbPath)}, { create: true });
    db.exec("BEGIN EXCLUSIVE; CREATE TABLE other (id TEXT);");
    console.log("held");
    Bun.sleepSync(500);
    db.exec("COMMIT;");
    db.close();
  `;
  const child = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain("held");
  return child;
}

test.each([
  ["the sessions", (dbPath: string) => new SessionStore({ dbPath })],
  ["the phones", (dbPath: string) => new DeviceStore({ dbPath })],
])("a database that another program has for a moment is waited for: %s", async (name, open) => {
  const dbPath = join(folder, `${name}.db`);
  const other = await heldByAnother(dbPath);
  open(dbPath).close();
  expect(await other.exited).toBe(0);
});
