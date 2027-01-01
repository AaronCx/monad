import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AwakeNeed, AwakeResponse } from "@aaroncx/protocol";
import { bootDaemon, endDaemon } from "../../daemon/test/helpers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { awakeLines } from "../src/awake.ts";

/** `monad daemon awake` (decision record 0029): what it says, with a made-up answer, and what it does, with a real monadd. */

setDefaultTimeout(60_000);

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const NOON = Date.parse("2027-01-01T12:00:00Z");
const until = (minutes: number) => new Date(NOON + minutes * 60_000).toISOString();

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "monad-awake-cli-"));
  cleanups.push(() => removeDir(home));
  return home;
}

async function monad(home: string, ...words: string[]): Promise<{ code: number; out: string; err: string }> {
  const program = Bun.spawn([process.execPath, MAIN, "daemon", "awake", ...words], {
    env: { ...process.env, HOME: home, USERPROFILE: home, MONAD_HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text(), program.exited]);
  return { code, out, err };
}

describe("what it says", () => {
  const says = (answer: Partial<AwakeResponse>, platform: NodeJS.Platform = "darwin") =>
    awakeLines({ setting: "turns", held: false, needs: [], ...answer }, NOON, platform);
  const turns: AwakeNeed = { kind: "turns", count: 1 };

  test("why it stays awake, and for how long", () => {
    const of = (...needs: AwakeNeed[]) => says({ held: true, needs, power: { source: "plugged" } })[1];
    expect(of(turns)).toBe("It stays awake now: a session works.");
    expect(of({ kind: "turns", count: 3 }, { kind: "phone", until: until(9.2) })).toBe(
      "It stays awake now: 3 sessions work, and a paired phone asked for something (for 10 more minutes).",
    );
    expect(of({ kind: "questions", count: 1, until: until(1) })).toBe("It stays awake now: a session waits for an answer (for 1 more minute).");
    expect(of({ kind: "questions", count: 2, until: until(29.5) })).toBe("It stays awake now: 2 sessions wait for an answer (for 30 more minutes).");
    expect(of({ kind: "reviews", count: 1 })).toBe("It stays awake now: a review checks its pull request.");
    expect(of(turns, { kind: "reviews", count: 2 })).toBe("It stays awake now: a session works, and 2 reviews check their pull requests.");
    expect(of({ kind: "moment", until: until(-1) })).toBe("It stays awake now: what needed it ended just now (for 1 more minute).");
    expect(of({ kind: "always" })).toBe("It stays awake now: it is plugged in.");
  });

  test("why it can fall asleep", () => {
    expect(says({})[1]).toBe("It can fall asleep now: nothing needs it.");
    expect(says({ needs: [turns], power: { source: "battery", percent: 12 } })[1]).toBe(
      "It can fall asleep now although a session works: it is on battery, with 12 percent left. With less than 20 percent monadd lets it sleep, before it runs empty.",
    );
    expect(says({ needs: [turns], power: { source: "battery" } })[1]).toContain("it is on battery, and does not say how full that is.");
    expect(says({ needs: [turns], error: "there is no systemd-inhibit on this computer" })[1]).toBe(
      "It can fall asleep now although a session works: there is no systemd-inhibit on this computer.",
    );
    expect(says({ setting: "always", power: { source: "battery", percent: 80 } })[1]).toBe("It can fall asleep now: it is on battery, and nothing needs it.");
    expect(says({ setting: "always", power: { source: "unknown" } })[1]).toBe(
      "It can fall asleep now: this computer does not say whether it is plugged in, and nothing needs it.",
    );
  });

  test("what still sends it to sleep, and on Linux what does not", () => {
    expect(says({})).toHaveLength(3);
    expect(says({})[2]).toContain("Closing the lid of a laptop, your own Sleep and a low battery still send it to sleep.");
    // While it is held there, the two lines must not say the opposite of each other.
    expect(says({ held: true, needs: [turns] }, "linux").slice(2)).toEqual([
      "The screen may go dark all the same. Closing the lid of a laptop and a low battery still send it to sleep.",
      "On Linux your own Sleep can be refused while monadd keeps it awake. To end that, run: monad daemon awake never",
    ]);
    expect(says({ needs: [turns], error: "x" }, "linux")[2]).toContain("your own Sleep and a low battery still send it to sleep.");
    expect(says({ needs: [turns], error: "x" }, "linux")).toHaveLength(3);
    expect(says({ setting: "never" })).toEqual([expect.stringMatching(/^never: monadd does not keep this computer awake\./)]);
  });
});

describe("monad daemon awake", () => {
  test("keeps a setting also while monadd does not run, and starts none", async () => {
    const home = newHome();
    expect(await monad(home)).toMatchObject({ code: 0, err: "", out: expect.stringMatching(/^turns: .*\nmonadd is not running, so nothing keeps this computer awake now\.\nTo change it: /) });
    expect(await monad(home, "always")).toMatchObject({ code: 0, err: "", out: expect.stringMatching(/^always: .*\nmonadd is not running/) });
    expect(JSON.parse(readFileSync(join(home, "awake.json"), "utf8"))).toEqual({ awake: "always" });
    expect((await monad(home)).out).toStartWith("always: ");
  });

  test("takes one of three words", async () => {
    const home = newHome();
    for (const words of [["sometimes"], ["always", "never"], ["--always"]]) {
      expect(await monad(home, ...words)).toEqual({ code: 1, out: "", err: "monad: daemon awake takes one of: always, turns, never. Without one it says how it is now.\n" });
    }
  });

  test("asks the running monadd, and tells it a new setting", async () => {
    const home = newHome();
    const daemon = await bootDaemon(home);
    cleanups.push(() => endDaemon(daemon));
    const now = await monad(home);
    expect(now).toMatchObject({ code: 0, err: "" });
    expect(now.out.split("\n").slice(1, 4)).toEqual([
      "It can fall asleep now: nothing needs it.",
      expect.stringContaining("still send it to sleep"),
      "To change it: monad daemon awake always, turns or never.",
    ]);
    expect(await monad(home, "never")).toEqual({
      code: 0,
      err: "",
      out: "never: monadd does not keep this computer awake. It falls asleep as its own settings say, also while a session works, and then no phone reaches it.\n",
    });
    expect((await monad(home)).out).toStartWith("never: ");
    expect((await monad(home, "turns")).out).toContain("\nIt can fall asleep now: nothing needs it.\n");
  });

  test("keeps the setting where monadd runs and does not answer, and says that it may go on as before", async () => {
    const home = newHome();
    // It takes every request and answers none, as a monadd that is too busy.
    const busy = createServer(() => {});
    await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => {
      busy.closeAllConnections();
      busy.close();
    });
    const info = { port: (busy.address() as AddressInfo).port, pid: process.pid, startedAt: until(0) };
    writeFileSync(join(home, "monadd.json"), JSON.stringify(info));
    writeFileSync(join(home, "token"), `${"a".repeat(64)}\n`);
    expect(await monad(home)).toEqual({
      code: 1,
      out: "",
      err: `monad: monadd does not answer (pid ${process.pid}), so whether it keeps this computer awake now is not known. Try again, or run monad daemon stop, which ends monadd.\n`,
    });
    expect(await monad(home, "never")).toEqual({
      code: 1,
      out: "",
      err: `monad: monadd does not answer (pid ${process.pid}), so it may go on as before. The setting is written down for its next start. Try again, or run monad daemon stop, which ends monadd.\n`,
    });
    expect(JSON.parse(readFileSync(join(home, "awake.json"), "utf8"))).toEqual({ awake: "never" });
    // One that is gone without a word left that file behind.
    const gone = Bun.spawn([process.execPath, "--version"], { stdio: ["ignore", "ignore", "ignore"] });
    await gone.exited;
    writeFileSync(join(home, "monadd.json"), JSON.stringify({ ...info, pid: gone.pid }));
    expect(await monad(home, "turns")).toMatchObject({ code: 0, err: "", out: expect.stringContaining("\nmonadd is not running, so nothing keeps this computer awake now.\n") });
  });

  test("says so when the running monadd is older", async () => {
    const home = newHome();
    // It answers these as a monadd from before.
    const old = createServer((req, res) => {
      const isStatus = req.url === "/v1/status";
      res.writeHead(isStatus ? 200 : req.method === "GET" ? 404 : 405, { "content-type": "application/json" });
      res.end(JSON.stringify(isStatus ? { version: "0.1.0", startedAt: until(0), uptimeMs: 1, activeBackends: [], mixedTurns: 0 } : { error: "not found" }));
    });
    await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => void old.close());
    writeFileSync(join(home, "monadd.json"), JSON.stringify({ port: (old.address() as AddressInfo).port, pid: process.pid, startedAt: until(0) }));
    writeFileSync(join(home, "token"), `${"a".repeat(64)}\n`);
    for (const words of [[], ["always"]]) {
      const { code, err } = await monad(home, ...words);
      expect({ code, err }).toEqual({ code: 1, err: expect.stringContaining("it is older than this monad. Run monad daemon stop, then try again.") });
    }
  });
});
