import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { CODEX_GATE_ENV, type CodexStart } from "../../src/index.ts";
import { codexBench } from "../fixtures/codex.ts";
import { command } from "../fixtures/fake-responses.ts";

/**
 * An answer of the pinned Codex in which nothing asks (decision records 0018 and 0019): the gate takes the sandbox away for that one.
 * Every action without the sandbox is in codex-asks.test.ts.
 */

const LIMIT = 90_000;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

function benchWithWeb() {
  const bench = codexBench();
  closers.push(() => bench.close());
  const web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hit") });
  closers.push(() => web.stop(true));
  const isThere = (...names: string[]) => names.map((name) => existsSync(join(bench.root, name)));
  /** What Codex does not ask about once more where its sandbox stops it, because the command went well until then. */
  const late = (mark: string) =>
    [
      `touch ../${mark}-outside`,
      `rm "$(mktemp)" && touch ${mark}-temp`,
      `curl -s -m 5 http://127.0.0.1:${web.port} && touch ${mark}-web`,
      `git -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m x && touch ${mark}-commit`,
    ].map((line) => `sleep 0.4; ${line}`);
  const marks = (mark: string) => isThere(`${mark}-outside`, ...["temp", "web", "commit"].map((name) => `repo/${mark}-${name}`));
  return { bench, late, marks };
}

describe.skipIf(process.platform === "win32")("the word for the gate", () => {
  /** Where the word lies, while it waits for a turn. */
  const word = (start: CodexStart) => join(dirname(start.env[CODEX_GATE_ENV] as string), "nothing-asks");

  test("counts for one turn: the gate uses it up, although nobody takes it away", async () => {
    const { bench, late, marks } = benchWithWeb();
    const session = await bench.start();
    session.start.nothingAsks(true);
    expect(existsSync(word(session.start))).toBe(true);
    for (const [mark, all] of [["free", true], ["held", false]] as const) {
      const { asked } = await session.turn(late(mark).map((line) => command(line)), "yes");
      expect([asked.length, marks(mark), existsSync(word(session.start))]).toEqual([4, Array(4).fill(all), false]);
    }
  }, LIMIT);

  test("that is left behind goes when monad says that the next message asks", async () => {
    const { bench, late, marks } = benchWithWeb();
    const session = await bench.start();
    session.start.nothingAsks(true);
    await session.turn([], "yes", "/status");
    expect(existsSync(word(session.start))).toBe(true);
    session.start.nothingAsks(false);
    expect(existsSync(word(session.start))).toBe(false);
    await session.turn(late("held").map((line) => command(line)), "yes");
    expect(marks("held")).toEqual([false, false, false, false]);
    session.start.nothingAsks(false); // Also where there is none.
  }, LIMIT);

  test("counts for nothing where the gate cannot take it away", async () => {
    const { bench, late, marks } = benchWithWeb();
    const session = await bench.start();
    mkdirSync(word(session.start)); // No file is taken away with this name.
    await session.turn(late("held").map((line) => command(line)), "yes");
    expect(marks("held")).toEqual([false, false, false, false]);
  }, LIMIT);

  test("cannot be written from the sandbox", async () => {
    const { bench } = benchWithWeb();
    const session = await bench.start();
    await session.turn([command(`sleep 0.4; touch '${word(session.start)}'`)], "yes");
    expect(existsSync(word(session.start))).toBe(false);
  }, LIMIT);
});
