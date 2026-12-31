import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CODEX_GATE_ENV, type CodexStart } from "../../src/index.ts";
import { type CodexBench, codexBench, makeHostile } from "../fixtures/codex.ts";
import { type CodexMonad, codexMonad, until } from "../fixtures/codex-monad.ts";
import { command, patch, said } from "../fixtures/fake-responses.ts";

/**
 * A session with the pinned Codex in which nothing asks (decision records 0018 and 0019): Codex asks as ever, monad says yes, and the
 * gate takes the sandbox away for that one answer. Every action without the sandbox is in codex-asks.test.ts.
 */

const LIMIT = 90_000;
const NO_SANDBOX = "Codex runs this without its sandbox, where it can do all that you can on this computer, the network included.";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

function benchWithWeb() {
  let hits = 0;
  const bench = codexBench();
  closers.push(() => bench.close());
  const web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(`hit ${++hits}`) });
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
  return { bench, isThere, late, marks, hits: () => hits };
}

/** A session in which a phone chose that nothing asks. */
async function setUp() {
  const more = benchWithWeb();
  const monad = codexMonad(more.bench);
  closers.push(() => monad.stop());
  const id = await monad.open();
  monad.nothingAsks(id);
  return { ...more, monad, id };
}

/** The questions of one message that somebody says yes to, by their reasons. */
async function yesToAll(monad: CodexMonad, bench: CodexBench, id: string, lines: string[]): Promise<Array<string | undefined>> {
  const reasons = [];
  bench.model.next.push(...lines.map((line) => command(line)));
  monad.send(id, "go");
  for (const _ of lines) {
    reasons.push((await monad.answer(id, "allow_once")).reason);
  }
  await monad.idle(id);
  return reasons;
}

/** A command that says that it runs, and goes on once the test lets it. */
const WAITS = "touch runs; while [ ! -e go ]; do sleep 0.05; done; touch ran";

describe.skipIf(process.platform === "win32")("Codex where nothing asks", () => {
  test("has no sandbox, and what it does late works too: each thing is one row in the log. The next answer that asks has its sandbox", async () => {
    const { bench, monad, id, late, marks, hits } = await setUp();
    bench.model.next.push(...late("free").map((line) => command(line)), patch("*** Add File: ../patched", "+x"));
    monad.send(id, "go");
    await monad.idle(id);
    expect([marks("free"), hits(), existsSync(join(bench.root, "patched"))]).toEqual([[true, true, true, true], 1, true]);
    expect(monad.answered(id)).toEqual([...late("free").map((line) => [line, "policy:skip"] as [string, string]), [`Add ${join(bench.root, "patched")}`, "policy:skip"]]);
    expect(monad.told(id)).toEqual(["prompt: go", "turn_ended: end_turn"]);

    monad.manager.askAgain(id);
    const reasons = await yesToAll(monad, bench, id, late("held"));
    expect([marks("held"), hits(), new Set(reasons)]).toEqual([[false, false, false, false], 1, new Set([expect.stringContaining("With a yes Codex may also run this outside its sandbox")])]);
  }, LIMIT);

  test("ask again in the middle of an answer: what runs goes on, and the next command waits for a person, who reads that there is no sandbox", async () => {
    for (const answer of ["allow_once", "reject_once"] as const) {
      const { bench, monad, id, isThere } = await setUp();
      const outside = "sleep 0.4; touch ../second";
      bench.model.next.push(command(WAITS), command(outside));
      monad.send(id, "go");
      await until("the first command", () => isThere("repo/runs")[0]);
      expect(monad.manager.askAgain(id)).toBe(true);
      writeFileSync(join(bench.repo, "go"), "");
      expect((await monad.question(id)).card).toMatchObject({ command: outside, reason: NO_SANDBOX });
      expect(isThere("repo/ran", "second")).toEqual([true, false]);
      await monad.answer(id, answer);
      await monad.idle(id);
      expect(isThere("second")).toEqual([answer === "allow_once"]);
      expect(monad.answered(id)).toEqual([[WAITS, "policy:skip"], [outside, "Phone"]]);
    }
  }, LIMIT);

  test("Stop ends the command that runs, and nothing starts after it", async () => {
    const { bench, monad, id, isThere } = await setUp();
    bench.model.next.push(command(WAITS), command("touch second"));
    monad.send(id, "go");
    await until("the first command", () => isThere("repo/runs")[0]);
    await monad.manager.cancel(id);
    await monad.idle(id);
    writeFileSync(join(bench.repo, "go"), "");
    await Bun.sleep(300);
    expect([monad.told(id), isThere("repo/ran", "repo/second")]).toEqual([["prompt: go", "turn_ended: cancelled"], [false, false]]);
  }, LIMIT);

  test("/status says that there is no sandbox while nothing asks, and what the model says about one stays as it is", async () => {
    const { bench, monad, id } = await setUp();
    const answerTo = async (text: string) => {
      const before = monad.updates(id).length;
      monad.send(id, text);
      await monad.idle(id);
      const chunks = monad.updates(id).slice(before).filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk");
      return chunks.map(({ content }) => content.text).join("");
    };
    const itsOwn = "**Sandbox:** workspace-write";
    const free = await answerTo("/status");
    expect(free).toContain("\n**Sandbox:** off while nothing asks  \n");
    expect(free).not.toContain("workspace-write");
    bench.model.next.push(said(itsOwn));
    expect(await answerTo("go")).toBe(itsOwn);
    monad.manager.askAgain(id);
    expect(await answerTo("/status")).toContain(`\n${itsOwn}  \n`);
  }, LIMIT);

  test("a message that got no answer leaves its word behind, and monad takes that away before the next one, which asks in its sandbox", async () => {
    const { bench, monad, id, late, marks } = await setUp();
    monad.send(id, "/status"); // The adapter answers this one by itself.
    await monad.idle(id);
    expect([monad.told(id), bench.model.requests]).toEqual([["prompt: /status", "turn_ended: end_turn"], []]);
    monad.manager.askAgain(id);
    await yesToAll(monad, bench, id, late("held"));
    expect(marks("held")).toEqual([false, false, false, false]);
  }, LIMIT);

  test("a word that cannot be taken away: the message is not sent, and goes out to a new start, where it asks", async () => {
    const { bench, monad, id } = await setUp();
    monad.send(id, "/status");
    await monad.idle(id);
    // What monad wrote for this session's Codex, among those of other tests.
    const isOurs = (folder: string) => existsSync(join(folder, "gate.json")) && readFileSync(join(folder, "gate.json"), "utf8").includes(JSON.stringify(bench.repo));
    const starts = () => readdirSync(tmpdir()).filter((name) => name.startsWith("monad-codex-start-")).map((name) => join(tmpdir(), name)).filter(isOurs);
    const [before = "", ...none] = starts();
    expect([none, existsSync(join(before, "nothing-asks"))]).toEqual([[], true]);
    rmSync(join(before, "nothing-asks"));
    mkdirSync(join(before, "nothing-asks")); // No file is taken away with this name.
    monad.manager.askAgain(id);
    const log = spyOn(console, "error").mockImplementation(() => {});
    closers.push(() => log.mockRestore());
    monad.send(id, "one");
    await monad.idle(id);
    expect([bench.model.requests, monad.told(id).at(-1)]).toEqual([[], "error: Codex ended before it had the message. The message was not sent. It waits: send a message, and both are sent."]);
    await until("the end of that start", () => starts().length === 0);
    bench.model.next.push(command("touch asked"));
    monad.send(id, "two");
    expect((await monad.answer(id, "allow_once")).reason).toContain("With a yes Codex may also run this outside its sandbox");
    await until("both messages", () => monad.manager.queue(id).prompts.length === 0 && !monad.manager.inTurn(id));
  }, LIMIT);

  test("another monadd that goes on with the conversation asks a person, in the sandbox", async () => {
    const { bench, monad, id, late, marks } = await setUp();
    bench.model.next.push(command(late("free")[0] as string));
    monad.send(id, "go");
    await monad.idle(id);
    await monad.manager.shutdown();
    const again = codexMonad(bench);
    closers.push(() => again.stop());
    again.manager.recoverStates();
    await yesToAll(again, bench, id, late("held"));
    expect([marks("free")[0], marks("held")]).toEqual([true, [false, false, false, false]]);
    expect(JSON.stringify(bench.model.requests.at(-1)?.input)).toContain("free-outside"); // It is the same conversation.
  }, LIMIT);

  test("what the gate refuses by itself stays refused there, the log says so, and the answer goes on", async () => {
    const { bench, monad, id, isThere } = await setUp();
    writeFileSync(join(bench.repo, "a.txt"), "a\n");
    bench.model.next.push(patch("*** Update File: a.txt", "*** Move to: a.txt", "@@", "-a", "+b"), command("touch after"));
    monad.send(id, "go");
    await monad.idle(id);
    expect(monad.told(id)).toEqual(["prompt: go", expect.stringContaining("notice: monad refused a change of Codex's by itself"), "turn_ended: end_turn"]);
    expect([monad.answered(id), isThere("repo/after"), readFileSync(join(bench.repo, "a.txt"), "utf8")]).toEqual([[["touch after", "policy:skip"]], [true], "a\n"]);
  }, LIMIT);

  test("a repository that wants to act by itself gets nothing started, and each command is in the log", async () => {
    const more = benchWithWeb();
    makeHostile(more.bench.repo);
    const monad = codexMonad(more.bench);
    closers.push(() => monad.stop());
    const id = await monad.open();
    const before = readdirSync(more.bench.root);
    monad.nothingAsks(id);
    more.bench.model.next.push(command("touch made"), command("touch ../made"));
    monad.send(id, "go");
    await monad.idle(id);
    expect(monad.answered(id)).toEqual([["touch made", "policy:skip"], ["touch ../made", "policy:skip"]]);
    // monad's locks are in the other one.
    expect(readdirSync(more.bench.root).filter((name) => !before.includes(name)).toSorted()).toEqual(["made", "session-runners"]);
  }, LIMIT);
});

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
