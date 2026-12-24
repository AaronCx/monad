import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodexBench, codexBench, within } from "../fixtures/codex.ts";
import { type CodexMonad, codexMonad } from "../fixtures/codex-monad.ts";
import { command, patch } from "../fixtures/fake-responses.ts";

/**
 * What becomes of a session with Codex when something in it ends or cannot start (decision record 0020): a person can go on, or
 * reads why not, and no message is lost or sent twice.
 */

const WINDOWS = process.platform === "win32";
const LIMIT = 90_000;
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path}` : `touch ${path}`);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

/** A bench and a monad of its own, and what monadd's own log got. */
function setUp(): { bench: CodexBench; monad: CodexMonad; logged: () => string } {
  const bench = codexBench();
  closers.push(() => bench.close());
  const monad = codexMonad(bench);
  closers.push(() => monad.stop());
  const log = spyOn(console, "error").mockImplementation(() => {});
  closers.push(() => log.mockRestore());
  return { bench, monad, logged: () => log.mock.calls.flat().map(String).join("\n") };
}

/** How often a person's message stands in what the model got last. */
const times = (bench: CodexBench, text: string) => JSON.stringify(bench.model.requests.at(-1)?.input).split(JSON.stringify(text)).length - 1;

test("after a restart of monadd the conversation goes on, and a question from before is no yes", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  monad.send(id, "one");
  await monad.idle(id);
  bench.model.next.push(command(touch("asked.txt")));
  monad.send(id, "two");
  const { key } = await monad.question(id);
  monad.send(id, "waits");
  await monad.manager.shutdown();
  const again = codexMonad(bench);
  closers.push(() => again.stop());
  again.manager.recoverStates();
  expect([again.manager.openQuestions(id), again.manager.queue(id)]).toMatchObject([0, { held: true, prompts: [{ text: "waits" }] }]);
  expect(again.manager.answerQuestion(key, "allow_once", { kind: "device", deviceId: "phone", name: "Phone" }).state).not.toBe("answered");
  again.send(id, "three");
  await within("both messages", (async () => {
    while (again.manager.queue(id).prompts.length > 0 || again.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  expect(["one", "two", "waits", "three"].map((text) => times(bench, text))).toEqual([1, 1, 1, 1]);
  expect(existsSync(join(bench.repo, "asked.txt"))).toBe(false);
}, LIMIT);

/** The programs that this one started, and theirs, by what they are. */
function programs(): Record<"adapter" | "gate" | "codex", number[]> {
  const rows = Bun.spawnSync(["ps", "-ax", "-o", "pid=,ppid=,command="])
    .stdout.toString()
    .split("\n")
    .flatMap((row) => {
      const [, pid, parent, line = ""] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
      return pid === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), line }];
    });
  const below = (pid: number): typeof rows => rows.filter(({ parent }) => parent === pid).flatMap((row) => [row, ...below(row.pid)]);
  const mine = below(process.pid);
  const of = (what: RegExp) => mine.filter(({ line }) => what.test(line)).map(({ pid }) => pid);
  return { adapter: of(/node\S* \S*codex-acp/), gate: of(/gate-main/), codex: of(/codex app-server/) };
}

describe.skipIf(WINDOWS)("a crash", () => {
  const ENDED = "error: Codex ended in the middle of its answer. What it did until then is done, and a command that it started can go on. Your next message starts it again.";

  test.each([[["codex"]], [["gate"]], [["adapter"]], [["codex", "gate", "adapter"]]] as Array<[Array<"adapter" | "gate" | "codex">]>)(
    "of %p in the middle of an answer: the log says so, and the next message goes on",
    async (victims) => {
      const { bench, monad } = setUp();
      const id = await monad.open();
      monad.send(id, "one");
      await monad.idle(id);
      bench.model.next.push(command(touch("asked.txt")));
      monad.send(id, "two");
      await monad.question(id);
      monad.send(id, "waits");
      const running = programs();
      const pids = victims.flatMap((victim) => running[victim]);
      expect(pids).toHaveLength(victims.length);
      pids.forEach((pid) => process.kill(pid, "SIGKILL"));
      await monad.idle(id);
      expect([monad.told(id).slice(2), monad.manager.openQuestions(id)]).toEqual([["prompt: two", ENDED], 0]);
      expect(monad.manager.queue(id)).toMatchObject({ held: true, prompts: [{ text: "waits" }] });
      monad.send(id, "three");
      await within("both messages", (async () => {
        while (monad.told(id).length < 8) {
          await Bun.sleep(5);
        }
      })());
      expect(monad.told(id).slice(4)).toEqual(["prompt: waits", "turn_ended: end_turn", "prompt: three", "turn_ended: end_turn"]);
      expect(["one", "two", "waits", "three"].map((text) => times(bench, text))).toEqual([1, 1, 1, 1]);
      expect(existsSync(join(bench.repo, "asked.txt"))).toBe(false);
    },
    LIMIT,
  );

  test("between two messages: the next one goes on as if nothing had been", async () => {
    const { bench, monad } = setUp();
    const id = await monad.open();
    monad.send(id, "one");
    await monad.idle(id);
    for (const pid of programs().adapter) {
      process.kill(pid, "SIGKILL");
    }
    await Bun.sleep(50);
    monad.send(id, "two");
    await monad.idle(id);
    expect(monad.told(id)).toEqual(["prompt: one", "turn_ended: end_turn", "prompt: two", "turn_ended: end_turn"]);
    expect(["one", "two"].map((text) => times(bench, text))).toEqual([1, 1]);
  }, LIMIT);
});

test("a gate that ends Codex while a session runs: the reason is in the log without a folder, and the next message says it too", async () => {
  const { bench, monad, logged } = setUp();
  const id = await monad.open();
  monad.send(id, "one");
  await monad.idle(id);
  // Another model is tried first, and that looks at the disk again.
  mkdirSync(join(bench.codexHome, "rules"));
  monad.manager.setOptions(id, { backend: "codex-acp", model: "gpt-5.5" });
  monad.send(id, "two");
  await monad.idle(id);
  const why = "In monad's own folder for Codex is something that monad does not know: rules. It could let Codex act without a question, so monad does not start it. Take it away if you do not need it";
  expect(monad.told(id).slice(2)).toEqual(["prompt: two", `error: ${why}.`]);
  expect(logged()).toContain(bench.codexHome);
  monad.send(id, "three");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toStartWith(`error: ${why}. The message was not sent. `);
  expect(monad.manager.queue(id).prompts.map(({ text }) => text)).toEqual(["three"]);
  // What was wrong is put right: what waited goes on by itself with the next message.
  rmSync(join(bench.codexHome, "rules"), { recursive: true });
  monad.send(id, "four");
  await within("both messages", (async () => {
    while (monad.manager.queue(id).prompts.length > 0 || monad.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  expect(["one", "three", "four"].map((text) => times(bench, text))).toEqual([1, 1, 1]);
}, LIMIT);

describe("a session that cannot start", () => {
  /** What the start says to the one who made the session, and what the log of one that exists says for a message. */
  async function refusal(monad: CodexMonad, more: Parameters<CodexMonad["open"]>[0] = {}) {
    const error = await monad.open(more).then(
      () => undefined,
      (error: Error & { shown?: string }) => error,
    );
    return { whole: error?.message, shown: error?.shown };
  }

  test("because nobody is signed in: with the command that signs in, and after it the message goes on", async () => {
    const { bench, monad, logged } = setUp();
    const signIn = join(bench.codexHome, "auth.json");
    const id = await monad.open();
    await monad.manager.shutdown();
    renameSync(signIn, join(bench.root, "kept"));
    const later = codexMonad(bench);
    closers.push(() => later.stop());
    const say = "Codex is not signed in. On the computer run: monad harness login codex";
    expect(await refusal(later)).toEqual({ whole: say, shown: say });
    later.send(id, "one");
    await later.idle(id);
    expect(later.told(id).at(-1)).toStartWith(`error: ${say}. The message was not sent. `);
    renameSync(join(bench.root, "kept"), signIn);
    later.send(id, "two");
    await within("both messages", (async () => {
      while (later.manager.queue(id).prompts.length > 0 || later.manager.inTurn(id)) {
        await Bun.sleep(5);
      }
    })());
    expect(["one", "two"].map((text) => times(bench, text))).toEqual([1, 1]);
    expect(logged()).not.toContain("account-made-up");
  }, LIMIT);

  test("because the sign-in is there and names no account: with the command that signs in", async () => {
    const { bench, monad } = setUp();
    writeFileSync(join(bench.codexHome, "auth.json"), "{}");
    const say = "Codex is not signed in. On the computer run: monad harness login codex";
    expect(await refusal(monad)).toEqual({ whole: say, shown: say });
  }, LIMIT);

  test("because a program is not there, or something else is wrong: only the first is something to set up", async () => {
    const { bench, monad } = setUp();
    const without = codexMonad(bench, { env: { ...bench.env, PATH: "" }, nodeDir: join(bench.root, "nowhere"), db: "without.db" });
    closers.push(() => without.stop());
    const node = await refusal(without);
    expect([node.whole, node.shown]).toEqual([expect.stringContaining("codex-acp needs node"), "Codex is not set up for monad. On the computer run: monad harness"]);
    const kept = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]));
    const nowhere = join(bench.root, "no-temporary-folder");
    Object.assign(process.env, { TMPDIR: nowhere, TEMP: nowhere, TMP: nowhere });
    try {
      const temporary = await refusal(monad);
      expect([temporary.whole, temporary.shown]).toEqual([expect.stringContaining(nowhere), "Codex did not start"]);
    } finally {
      for (const [name, value] of Object.entries(kept)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  }, LIMIT);

  test("because it is not available on this kind of computer, or its folder is gone or holds monad's own files", async () => {
    const { bench, monad } = setUp();
    const elsewhere = codexMonad(bench, { passedOn: [], db: "elsewhere.db" });
    closers.push(() => elsewhere.stop());
    const unavailable = "Codex is not available here: on this kind of computer, monad's tests have not shown yet that Codex asks before everything it does.";
    expect(await refusal(elsewhere)).toEqual({ whole: unavailable, shown: unavailable.slice(0, -1) });
    const gone = join(bench.root, "gone");
    expect(await refusal(monad, { cwd: gone })).toEqual({ whole: `the folder of the session is not there: ${gone}`, shown: "The folder of this session is not there any more" });
    const own = await refusal(monad, { cwd: bench.root });
    expect(own.shown).toStartWith("This folder holds monad's own files or lies among them, ");
    expect(own.shown).not.toContain(bench.root);
  }, LIMIT);

  test("because this computer has settings for every Codex: the folder is named at the computer only", async () => {
    const { bench } = setUp();
    const machine = join(bench.root, "machine");
    mkdirSync(machine);
    writeFileSync(join(machine, "requirements.toml"), "");
    const strange = codexMonad(bench, { machine, db: "strange.db" });
    closers.push(() => strange.stop());
    const { whole, shown } = await refusal(strange);
    expect(whole).toContain(`, in ${machine}. They can let`);
    expect(shown).toBe("This computer has settings for Codex that hold for everybody on it. They can let Codex act without a question, so monad does not start it");
  }, LIMIT);

  test("because nothing says that the gate stands before Codex: no message goes out", async () => {
    const { bench } = setUp();
    // An adapter that opens a conversation without having started the gate.
    const adapter = join(bench.root, "adapter.mjs");
    writeFileSync(
      adapter,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const results = { initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } }, "session/new": { sessionId: "without" } };
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  appendFileSync(${JSON.stringify(join(bench.root, "asked"))}, method + "\\n");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] ?? {} }) + "\\n");
});
`,
    );
    const open = codexMonad(bench, { pair: { adapter, codex: "nothing" }, db: "open.db" });
    closers.push(() => open.stop());
    const why = "monad's gate for Codex did not report, so monad does not go on with this Codex";
    expect(await refusal(open)).toEqual({ whole: `${why}.`, shown: why });
    const { id } = open.manager.createRecord({ cwd: bench.repo, backend: "codex-acp" });
    open.send(id, "one");
    await open.idle(id);
    expect(open.told(id).at(-1)).toStartWith(`error: ${why}. The message was not sent. `);
    expect(readFileSync(join(bench.root, "asked"), "utf8").trim().split("\n")).toEqual(["initialize", "session/new", "initialize", "session/new"]);
  }, LIMIT);

  test("leaves nothing behind", async () => {
    const { bench, monad } = setUp();
    const homeOf = (start: string): unknown => {
      try {
        return JSON.parse(readFileSync(join(tmpdir(), start, "gate.json"), "utf8")).home;
      } catch {
        return undefined; // Other tests start Codex at the same time, and one of theirs comes or goes just now.
      }
    };
    const starts = () => readdirSync(tmpdir()).filter((name) => name.startsWith("monad-codex-start-") && homeOf(name) === realpathSync.native(bench.codexHome));
    const id = await monad.open();
    expect(starts()).toHaveLength(1);
    await monad.manager.close(id);
    mkdirSync(join(bench.codexHome, "hooks"), { recursive: true });
    expect((await refusal(monad)).shown).toContain("is something that monad does not know: hooks");
    expect(starts()).toEqual([]);
    expect(monad.manager.activeBackends()).toEqual([]);
  }, LIMIT);
});

/** The file of the only conversation there is. */
function conversationOf(bench: CodexBench): string {
  const sessions = join(bench.codexHome, "sessions");
  const [file = "", ...more] = (readdirSync(sessions, { recursive: true }) as string[]).filter((name) => name.endsWith(".jsonl"));
  expect(more).toEqual([]);
  return join(sessions, file);
}

test.each([
  ["does not have", (file: string) => rmSync(file)],
  ["cannot open", (file: string) => writeFileSync(file, "")],
  ["cannot open", (file: string) => writeFileSync(file, `{"broken\n${readFileSync(file, "utf8").split("\n").slice(1).join("\n")}`)],
])("a conversation that Codex %s any more: the log says that a new one begins", async (cannot, change) => {
  const { bench, monad, logged } = setUp();
  const id = await monad.open();
  monad.send(id, "one");
  await monad.idle(id);
  await monad.manager.shutdown();
  const file = conversationOf(bench);
  change(file);
  const again = codexMonad(bench);
  closers.push(() => again.stop());
  // Where Codex cannot begin another either it is not the conversation's fault, and that is kept.
  const [signIn, kept] = [join(bench.codexHome, "auth.json"), join(bench.root, "kept")];
  renameSync(signIn, kept);
  again.send(id, "two");
  await again.idle(id);
  expect(again.told(id).at(-1)).toStartWith("error: Codex is not signed in. On the computer run: monad harness login codex. The message was not sent. ");
  renameSync(kept, signIn);
  again.send(id, "three");
  await within("both messages", (async () => {
    while (again.manager.queue(id).prompts.length > 0 || again.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  const said = `Codex ${cannot} this conversation any more, so it does not know what was said before. A new one begins here.`;
  expect(again.told(id).slice(4)).toEqual(["prompt: two", `error: ${said}`, "turn_ended: end_turn", "prompt: three", "turn_ended: end_turn"]);
  expect(["one", "two", "three"].map((text) => times(bench, text))).toEqual([0, 1, 1]);
  expect(logged().includes(file)).toBe(cannot === "cannot open");
}, LIMIT);

test("a conversation that another Codex still has: the message waits, and goes on in it when that one is gone", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  monad.send(id, "one");
  await monad.idle(id);
  const later = codexMonad(bench);
  closers.push(() => later.stop());
  later.send(id, "two");
  await later.idle(id);
  expect(later.told(id).at(-1)).toStartWith("error: The Codex that had this conversation last has not ended yet. The message was not sent. ");
  await monad.manager.shutdown();
  later.send(id, "three");
  await within("both messages", (async () => {
    while (later.manager.queue(id).prompts.length > 0 || later.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  expect(["one", "two", "three"].map((text) => times(bench, text))).toEqual([1, 1, 1]);
}, LIMIT);

test("an answer that the model's server refuses: the log has what Codex says and that it ended, and the next message works", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  bench.model.refuse = { status: 400, body: { error: { message: "This model is having a day off", type: "invalid_request_error" } } };
  monad.send(id, "one");
  await monad.idle(id);
  expect(monad.told(id)).toEqual(["prompt: one", "error: Codex could not finish this answer. What it says about it is above."]);
  expect(JSON.stringify(monad.updates(id))).toContain("This model is having a day off");
  bench.model.refuse = { status: 429, body: { error: { type: "usage_limit_reached", message: "over", plan_type: "pro", resets_at: 4_102_444_800 } } };
  monad.send(id, "two");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toMatch(/^error: You.ve hit your usage limit\. /);
  bench.model.refuse = undefined;
  monad.send(id, "three");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toBe("turn_ended: end_turn");
}, LIMIT);

test("a session leaves nothing in its folder, and gives Codex no tool of monad's", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  bench.model.next.push(patch("*** Add File: a.txt", "+a"));
  monad.send(id, "go");
  await monad.answer(id, "allow_once");
  await monad.idle(id);
  await monad.manager.close(id);
  expect(readdirSync(bench.repo).toSorted()).toEqual([".git", "a.txt"]);
  expect(bench.model.requests.at(-1)?.tools.filter((name) => /check/.test(name))).toEqual([]);
  expect(bench.outside).toEqual([]);
}, LIMIT);
