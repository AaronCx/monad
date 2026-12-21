import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockRunner } from "../lib/lock.ts";

const root = mkdtempSync(join(tmpdir(), "monad-lock-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a directory has one runner, and a lock that cannot be had whole is not kept in part", () => {
  const [shared, own, other] = ["shared", "own", "other"].map((name) => join(root, name)) as [string, string, string];
  const first = lockRunner([own, shared]);
  expect(() => lockRunner([other, shared])).toThrow("another run is active");
  lockRunner([other]).release();
  first.release();
  lockRunner([other, shared, shared]).release();
});

test("a lock ends with its process, however that ends, and not before", async () => {
  // The holder keeps no reference, as a script that just wants to be alone would
  // not. Bun closes a database that nothing refers to.
  const directory = join(root, "killed");
  const module = join(import.meta.dir, "..", "lib", "lock.ts");
  const script = `import { lockRunner } from ${JSON.stringify(module)}; lockRunner([${JSON.stringify(directory)}]); Bun.gc(true); await Bun.sleep(10); Bun.gc(true); console.log("held"); setInterval(() => {}, 1000);`;
  const holder = Bun.spawn([process.execPath, "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await holder.stdout.getReader().read();
    expect(() => lockRunner([directory])).toThrow("another run is active");
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  lockRunner([directory]).release();
}, 30_000);
