import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inTurn } from "../src/in-turn.ts";

const dirs: string[] = [];
const programs: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const program of programs.splice(0)) {
    program.kill("SIGKILL");
    await program.exited;
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-in-turn-"));
  dirs.push(dir);
  return join(dir, "turn");
}

/** Another program of monad's that has the turn, and does not give it back. */
async function hangsWith(path: string) {
  const text = `const { inTurn } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "in-turn.ts"))});
await inTurn(${JSON.stringify(path)}, { limitMs: 10_000 }, async () => { console.log("has it"); await Bun.sleep(60_000); });`;
  const program = Bun.spawn([process.execPath, "-e", text], { stdout: "pipe" });
  programs.push(program);
  const { value } = await program.stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe("has it");
  return program;
}

describe("work that is done one after the other", () => {
  test("has each at it alone, also behind one that failed", async () => {
    const path = newPath();
    let [now, most] = [0, 0];
    const work = (n: number) => async () => {
      now += 1;
      most = Math.max(most, now);
      await Bun.sleep(30);
      now -= 1;
      if (n === 1) {
        throw new Error("one failed");
      }
      return n;
    };
    const done = await Promise.allSettled([1, 2, 3].map((n) => inTurn(path, { limitMs: 20_000 }, work(n))));
    expect({ most, done: done.map((each) => (each.status === "fulfilled" ? each.value : each.reason.message)) }).toEqual({ most: 1, done: ["one failed", 2, 3] });
  });

  test("goes on once the other program is gone, however that ended, and beside one that hangs for too long", async () => {
    const path = newPath();
    const other = await hangsWith(path);
    expect(await inTurn(path, { limitMs: 200 }, async () => "beside it")).toBe("beside it");
    let hasBegun = false;
    const next = inTurn(path, { limitMs: 20_000 }, async () => {
      hasBegun = true;
    });
    await Bun.sleep(300);
    expect(hasBegun).toBe(false);
    other.kill("SIGKILL");
    await other.exited;
    await next;
    expect(hasBegun).toBe(true);
  }, 30_000);

  test("does not wait for a turn of which nobody needs anything any more", async () => {
    const path = newPath();
    await hangsWith(path);
    const ends = new AbortController();
    const waits = inTurn(path, { limitMs: 20_000, signal: ends.signal }, async () => "done").then(() => "done", (error) => (error as Error).message);
    ends.abort(new Error("ended"));
    expect(await waits).toBe("ended");
  }, 30_000);
});
