import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestError } from "@agentclientprotocol/sdk";
import { LimitReachedError } from "@aaroncx/engine";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { AcpClientBackend } from "../../src/acp-client.ts";
import { resolveCodexPair } from "../../src/codex/pair.ts";
import { type CodexBench, codexBench, lateCodex, within } from "../fixtures/codex.ts";
import { type CodexMonad, codexMonad } from "../fixtures/codex-monad.ts";
import { command, patch } from "../fixtures/fake-responses.ts";
import { killTogether, stillAlive } from "../native/helpers.ts";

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

test("a picture of a phone, without a word beside it, is still in the conversation after a restart of monadd", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  const picture = jpeg();
  const { sha256 } = monad.manager.attachments.keep(picture);
  monad.manager.submit(id, { promptId: "picture", text: "", attachments: [{ sha256, name: "Photo 1.jpg" }], deviceId: "phone", signed: true });
  await monad.idle(id);
  const url = `data:image/jpeg;base64,${picture.toString("base64")}`;
  expect(times(bench, url)).toBe(1);
  await monad.manager.shutdown();
  const again = codexMonad(bench);
  closers.push(() => again.stop());
  again.send(id, "And now?");
  await again.idle(id);
  expect([times(bench, url), times(bench, "And now?")]).toEqual([1, 1]);
  expect(again.store.replayKinds(id, ["error"])).toEqual([]);
}, LIMIT);

test("a text file of a phone: the model reads it before the words, a word of Codex's own is none in it, and nothing of it comes back into the log", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  const text = "/review\nheron @README.md\n";
  const { sha256 } = monad.manager.attachments.keep(Buffer.from(text));
  monad.manager.submit(id, { promptId: "file", text: "What is this?", attachments: [{ sha256, name: "Notes.md" }], deviceId: "phone", signed: true });
  await monad.idle(id);
  const content = (bench.model.requests.at(-1)?.input as Array<{ role?: string; content?: Array<{ text?: string }> }>).flatMap(({ role, content }) => (role === "user" && Array.isArray(content) ? content : []));
  const said = content.map(({ text }) => text ?? "").filter((each) => each.includes("heron") || each.includes("What is this?"));
  expect(said).toEqual([expect.stringContaining(`${text}\n[End of file ${sha256}]`), "What is this?"]);
  expect([monad.store.replayKinds(id, ["error"]), JSON.stringify(monad.store.replay(id)).includes("heron")]).toEqual([[], false]);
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

  test.each([[["codex"]], [["gate"]], [["adapter"]], [["adapter", "gate", "codex"]]] as Array<[Array<"adapter" | "gate" | "codex">]>)(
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
      killTogether(pids);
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

  const ONE = ["codex", "gate", "adapter"] as const;
  test.each([...ONE.map((victim) => [victim, "before the first message"] as const), ...ONE.map((victim) => [victim, "between two messages"] as const)])(
    "of the %s %s: the next one goes on as if nothing had been",
    async (victim, when) => {
      const { bench, monad } = setUp();
      const id = await monad.open();
      const said = when === "between two messages" ? ["one"] : [];
      for (const text of said) {
        monad.send(id, text);
        await monad.idle(id);
      }
      const before = programs();
      expect(before[victim]).toHaveLength(1);
      before[victim].forEach((pid) => process.kill(pid, "SIGKILL"));
      await within("the end of the gate", (async () => {
        while (programs()[victim === "codex" ? "gate" : victim].length > 0) {
          await Bun.sleep(20);
        }
      })());
      await Bun.sleep(50); // Until this program knows it too.
      for (const text of ["two", "three"]) {
        monad.send(id, text);
        await monad.idle(id);
      }
      const all = [...said, "two", "three"];
      expect(monad.told(id)).toEqual(all.flatMap((text) => [`prompt: ${text}`, "turn_ended: end_turn"]));
      expect(all.map((text) => times(bench, text))).toEqual(all.map(() => 1));
      const { gate, codex, adapter } = programs();
      expect([gate.length, codex.length, adapter.length]).toEqual([1, 1, 1]);
    },
    LIMIT,
  );

  test("of the adapter, whose gate and Codex take their time: the next message does not wait for them", async () => {
    const { bench } = setUp();
    const monad = codexMonad(bench, { pair: lateCodex(bench), db: "late.db" });
    closers.push(() => monad.stop());
    const id = await monad.open();
    monad.send(id, "one");
    await monad.idle(id);
    const { adapter, gate } = programs();
    adapter.forEach((pid) => process.kill(pid, "SIGKILL"));
    await Bun.sleep(100);
    expect(process.kill(gate[0] as number, 0)).toBe(true); // It is still there.
    monad.send(id, "two");
    await monad.idle(id);
    expect(monad.told(id)).toEqual(["prompt: one", "turn_ended: end_turn", "prompt: two", "turn_ended: end_turn"]);
    expect(["one", "two"].map((text) => times(bench, text))).toEqual([1, 1]);
  }, LIMIT);

  test.each(["codex", "gate"] as const)("of the %s in the very moment that a message goes out: it is with the model once, or it waits and says so", async (victim) => {
    const { bench, monad } = setUp();
    for (const wait of [0, 1, 3, 10, 30]) {
      const id = await monad.open();
      const [pid] = programs()[victim];
      monad.send(id, "meets it");
      await Bun.sleep(wait);
      process.kill(pid as number, "SIGKILL");
      await monad.idle(id);
      const had = bench.model.requests.filter(({ input }) => JSON.stringify(input).includes("meets it")).length;
      const { prompts } = monad.manager.queue(id);
      if (prompts.length > 0) {
        expect([had, prompts.map(({ text }) => text)]).toEqual([0, ["meets it"]]);
        expect(monad.told(id).at(-1)).toStartWith("error: Codex ended before it had the message. The message was not sent. ");
      } else {
        expect(["turn_ended: end_turn", ENDED]).toContain(monad.told(id).at(-1) as string);
      }
      await within("the end of the gate", (async () => {
        while (programs().gate.length > 0) {
          await Bun.sleep(20);
        }
      })());
      await Bun.sleep(50);
      bench.model.requests.length = 0;
      monad.send(id, "next");
      await within("what waits", (async () => {
        while (monad.manager.queue(id).prompts.length > 0 || monad.manager.inTurn(id)) {
          await Bun.sleep(5);
        }
      })());
      expect(monad.told(id).at(-1)).toBe("turn_ended: end_turn");
      expect(times(bench, "meets it")).toBeLessThanOrEqual(1);
      await monad.manager.close(id);
      bench.model.requests.length = 0;
    }
  }, LIMIT);

  test.each([[["gate"]], [["codex"]], [["gate", "codex"]]] as Array<[Array<"gate" | "codex">]>)("%p that hang are ended with their session, and the conversation goes on", async (victims) => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    monad.send(id, "one");
    await monad.idle(id);
    const hung = programs();
    const pids = victims.flatMap((victim) => hung[victim]);
    expect(pids).toHaveLength(victims.length);
    pids.forEach((pid) => process.kill(pid, "SIGSTOP"));
    // Nobody else would end them where monad does not.
    const left = () =>
      Bun.spawnSync(["ps", "-o", "pid=", "-p", [...hung.gate, ...hung.codex].join(",")]).stdout.toString().split("\n").filter((row) => row.trim() !== "").map(Number);
    closers.push(() => left().forEach((pid) => process.kill(pid, "SIGKILL")));
    await monad.manager.shutdown();
    expect(programs()).toEqual({ adapter: [], gate: [], codex: [] });
    expect(left()).toEqual([]);
    // One that hangs behind a gate that does not is ended by that.
    expect(pids.map((pid) => logged().includes(`(${pid}) did not end, so monad ends it`))).toEqual(pids.map(() => victims.includes("gate")));
    const again = codexMonad(bench);
    closers.push(() => again.stop());
    again.send(id, "two");
    await again.idle(id);
    const told = again.told(id);
    // Red once in some two hundred runs, with a Codex that did not start in time. The log says what it waited for.
    expect([told, told.at(-1)?.startsWith("error") ? logged() : ""]).toEqual([["prompt: one", "turn_ended: end_turn", "prompt: two", "turn_ended: end_turn"], ""]);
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
  const waits = `error: ${why}. The message was not sent. It waits: send a message, and both are sent.`;
  expect(monad.told(id).slice(2)).toEqual(["prompt: two", waits]);
  expect(logged()).toContain(bench.codexHome);
  monad.send(id, "three");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toStartWith(`error: ${why}. The message was not sent. `);
  // Codex never had the first one either, because the gate looks before it lets a message through.
  expect(monad.manager.queue(id).prompts.map(({ text }) => text)).toEqual(["two", "three"]);
  // What was wrong is put right: what waited goes on by itself with the next message.
  rmSync(join(bench.codexHome, "rules"), { recursive: true });
  monad.send(id, "four");
  await within("both messages", (async () => {
    while (monad.manager.queue(id).prompts.length > 0 || monad.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  expect(["one", "two", "three", "four"].map((text) => times(bench, text))).toEqual([1, 1, 1, 1]);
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
    // Windows calls it Path.
    const env = Object.fromEntries(Object.entries(bench.env).map(([name, value]) => [name, /^path$/i.test(name) ? "" : value]));
    const without = codexMonad(bench, { env, nodeDir: join(bench.root, "nowhere"), db: "without.db" });
    closers.push(() => without.stop());
    const node = await refusal(without);
    expect([node.whole, node.shown]).toEqual([expect.stringContaining("codex-acp needs node"), "Codex is not set up for monad. On the computer run: monad harness"]);
    const kept = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]));
    const nowhere = join(bench.root, "no-temporary-folder");
    Object.assign(process.env, { TMPDIR: nowhere, TEMP: nowhere, TMP: nowhere });
    try {
      const temporary = await refusal(monad);
      expect([temporary.whole, temporary.shown]).toEqual([expect.stringContaining(nowhere), "Codex did not start. The reason is in monadd's log on the computer"]);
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

  test.skipIf(WINDOWS)("because Codex does not answer: it is ended in time, and the message waits", async () => {
    const { bench } = setUp();
    const { adapter, codex } = resolveCodexPair(bench.env);
    const [hangs, pid] = [join(bench.root, "hangs"), join(bench.root, "pid")];
    writeFileSync(hangs, `#!/bin/sh\ncase "$1" in app-server) echo $$ > "${pid}"; exec sleep 600;; esac\nexec "${codex}" "$@"\n`, { mode: 0o755 });
    const say = "Codex did not answer in time, so monad ended it. For the reason run on the computer: monad harness";
    const refusedAfter = async (seconds: number) => {
      const monad = codexMonad(bench, { pair: { adapter, codex: hangs }, startLimitMs: seconds * 1000, db: `hangs-${seconds}.db` });
      closers.push(() => monad.stop());
      const { whole, shown } = await refusal(monad);
      const waited = ["git and the start files of the shells", "the adapter", "a new conversation"].map((what) => `Codex did not start within ${seconds} seconds. It still waited for ${what}`);
      expect(waited).toContain(whole ?? "nothing");
      expect(shown).toBe(say);
      return monad;
    };
    const hung = () => (existsSync(pid) ? Number(readFileSync(pid, "utf8")) : 0);
    let monad = await refusedAfter(3);
    if (hung() === 0) {
      monad = await refusedAfter(20); // This computer is so busy that what comes before Codex took all of the three seconds.
    }
    expect(hung()).toBeGreaterThan(0); // Of a program without a number nobody can say that it is gone.
    expect(await stillAlive(() => [hung()])).toEqual([]);
    const { id } = monad.manager.createRecord({ cwd: bench.repo, backend: "codex-acp" });
    monad.send(id, "one");
    await monad.idle(id);
    expect(monad.told(id).at(-1)).toStartWith(`error: ${say}. The message was not sent. `);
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

test("a message that the adapter fails before Codex has it waits", async () => {
  const { bench } = setUp();
  // The pinned adapter, but for one answer.
  const adapter = join(bench.root, "adapter.mjs");
  const real = resolveCodexPair(bench.env);
  writeFileSync(
    adapter,
    `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const child = spawn(process.execPath, [${JSON.stringify(real.adapter)}], { stdio: ["pipe", "inherit", "ignore"] });
child.on("exit", () => process.exit());
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const failed = ${JSON.stringify(join(bench.root, "failed"))};
  if (method === "session/prompt" && !existsSync(failed)) {
    writeFileSync(failed, "");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } }) + "\\n");
  } else {
    child.stdin.write(line + "\\n");
  }
}).on("close", () => child.stdin.end());
`,
  );
  const monad = codexMonad(bench, { pair: { ...real, adapter }, db: "fails.db" });
  closers.push(() => monad.stop());
  const id = await monad.open();
  monad.send(id, "one");
  await monad.idle(id);
  expect(monad.told(id)).toEqual(["prompt: one", "error: Codex did not take it. The message was not sent. It waits: send a message, and both are sent."]);
  monad.send(id, "two");
  await within("both messages", (async () => {
    while (monad.manager.queue(id).prompts.length > 0 || monad.manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  })());
  expect(["one", "two"].map((text) => times(bench, text))).toEqual([1, 1]);
}, LIMIT);

test("a session that has started is not ended by the limit of its start", async () => {
  const { bench } = setUp();
  const monad = codexMonad(bench, { startLimitMs: 54_321, db: "limit.db" });
  closers.push(() => monad.stop());
  const [set, clear] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "clearTimeout")];
  closers.push(() => set.mockRestore(), () => clear.mockRestore());
  await monad.open();
  const limits = set.mock.calls.flatMap(([, ms], at) => (ms === 54_321 ? [set.mock.results[at]?.value] : []));
  expect(limits).toHaveLength(1);
  expect(clear).toHaveBeenCalledWith(limits[0]);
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

describe("a limit of the account", () => {
  const prompt = (monad: CodexMonad, id: string): Promise<unknown> =>
    monad.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }).then(
      () => undefined,
      (error: unknown) => error,
    );
  const NO_CREDITS = { "x-codex-credits-has-credits": "false", "x-codex-credits-unlimited": "false", "x-codex-credits-balance": "0" };
  /** As the account's server says it: how much of two windows is used, and when each begins anew, in seconds since 1970. */
  const usedUp = (resetsAt: number, week: number) => ({
    status: 429,
    body: { error: { type: "usage_limit_reached", message: "over", plan_type: "pro", resets_at: resetsAt } },
    headers: {
      "x-codex-rate-limit-reached-type": "rate_limit_reached",
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(resetsAt),
      "x-codex-secondary-used-percent": String(week),
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-at": String(resetsAt + 86_400),
      ...NO_CREDITS,
    },
  });

  test("the words are Codex's, and everything else is as of any answer that failed; but monad knows of it, and until when it is", async () => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    const soon = Math.floor(Date.now() / 1000) + 3 * 3_600;
    const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString();
    for (const [resetsAt, week, until] of [[soon, 40, isoOf(soon)], [soon, 100, isoOf(soon + 86_400)], [4_102_444_800, 40, undefined]] as const) {
      bench.model.refuse = usedUp(resetsAt, week);
      const error = await prompt(monad, id);
      expect(error).toBeInstanceOf(LimitReachedError);
      const { until: says, message } = error as LimitReachedError;
      expect({ week, says }).toEqual({ week, says: until });
      expect(message).toMatch(/^You.ve hit your usage limit\. /);
      expect((error as LimitReachedError).toErrorResponse()).toEqual({ code: -32603, message, data: undefined });
      const limit = { name: "Codex", ...(until === undefined ? {} : { until }), next: "off" }; // This monad has no list of others.
      expect(monad.store.replay(id).at(-1)?.payload).toEqual({ message, turn: { backend: "codex-acp" }, limit });
      expect(logged().split("\n").at(-1)).toBe(`monadd: Codex reached a limit of its account: code -32003, with a pool, ${until === undefined ? "without" : "with"} a time`);
    }
  }, LIMIT);

  const NO_LIMIT = "monadd: Codex stopped at a limit that monad does not take for one of its account: code -32003";

  /** The same without the header that says which limit was reached. */
  const withoutType = (resetsAt: number, week: number) => {
    const { headers, ...rest } = usedUp(resetsAt, week);
    const { "x-codex-rate-limit-reached-type": _, ...windows } = headers;
    return { ...rest, headers: windows };
  };

  test("where its error speaks of missing credits, what the adapter sent before it says that the plan is used up; also for the next message, for which it says nothing more", async () => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    const soon = Math.floor(Date.now() / 1000) + 3 * 3_600;
    for (const [week, seconds] of [[40, soon], [40, soon], [100, soon + 86_400], [100, soon + 86_400]] as const) {
      bench.model.refuse = withoutType(soon, week);
      const error = await prompt(monad, id);
      expect([error instanceof LimitReachedError, (error as Error).message]).toEqual([true, expect.stringMatching(/^You.ve hit your usage limit\. .* try again at /)]);
      expect((error as LimitReachedError).until).toBe(new Date(seconds * 1000).toISOString());
    }
    // The line is about the error alone: nothing of the update is in the log of monadd or of the chat.
    expect(new Set(logged().split("\n"))).toEqual(new Set(["monadd: Codex reached a limit of its account: code -32003, pool credits, without a time"]));
    expect(JSON.stringify(monad.store.replay(id))).not.toMatch(/resetsAt|usedPercent|exceeded/);
  }, LIMIT);

  test("a window that is used up and has no time is a limit for the next message too", async () => {
    const { bench, monad } = setUp();
    const id = await monad.open();
    const { headers, ...rest } = withoutType(Math.floor(Date.now() / 1000) + 3 * 3_600, 40);
    const { "x-codex-primary-reset-at": _, ...timeless } = headers;
    bench.model.refuse = { ...rest, headers: timeless };
    for (const nth of ["first", "second"]) {
      const error = await prompt(monad, id);
      expect([nth, error instanceof LimitReachedError, (error as LimitReachedError).until]).toEqual([nth, true, undefined]);
    }
  }, LIMIT);

  test("another model has the same limit, also where Codex has to make the conversation shorter for it first: then its adapter says nothing of the windows but that it knows none", async () => {
    const { bench, monad } = setUp();
    const id = await monad.open();
    const soon = Math.floor(Date.now() / 1000) + 3 * 3_600;
    bench.model.refuse = withoutType(soon, 40);
    for (const [model, says] of [
      ["gpt-6-sol", /^You.ve hit your usage limit\. /],
      ["gpt-5.5", /^Error running remote compact task: You.ve hit your usage limit\. /],
      ["gpt-5.5", /^Error running remote compact task: You.ve hit your usage limit\. /],
      ["gpt-6-sol", /^You.ve hit your usage limit\. /],
    ] as const) {
      monad.manager.setOptions(id, { backend: "codex-acp", model });
      const error = await prompt(monad, id);
      const { message, until } = error as LimitReachedError;
      expect([model, message, error instanceof LimitReachedError, until]).toEqual([model, expect.stringMatching(says), true, new Date(soon * 1000).toISOString()]);
    }
  }, LIMIT);

  test("without a word of the windows the adapter says no more than of a key without money: it is no limit, and the log has one line of it", async () => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    const { headers: _, ...bare } = usedUp(Math.floor(Date.now() / 1000) + 3_600, 0);
    bench.model.refuse = bare;
    const error = await prompt(monad, id);
    expect([error instanceof LimitReachedError, (error as Error).message]).toEqual([false, expect.stringMatching(/^You.ve hit your usage limit\. /)]);
    expect(logged()).toBe(`${NO_LIMIT}, without a pool, without a time`);
  }, LIMIT);

  test("a key without money and a plan without Codex are none: the words are Codex's, and the log has one line of each", async () => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    for (const [type, says] of [
      ["insufficient_quota", /^Quota exceeded\. Check your plan and billing details\.$/],
      ["usage_not_included", /^To use Codex with your ChatGPT plan, upgrade to Plus/],
    ] as const) {
      bench.model.refuse = { status: 429, body: { error: { type, code: type, message: "over" } } };
      const error = await prompt(monad, id);
      expect({ type, isLimit: error instanceof LimitReachedError }).toEqual({ type, isLimit: false });
      expect((error as RequestError).toErrorResponse()).toEqual({ code: -32603, message: expect.stringMatching(says), data: undefined });
      expect(logged().split("\n").at(-1)).toBe(`${NO_LIMIT}, without a pool, without a time`);
    }
  }, LIMIT);

  test("credits that somebody has to buy are none, and too many requests at once neither", async () => {
    const { bench, monad, logged } = setUp();
    const id = await monad.open();
    bench.model.refuse = {
      status: 429,
      body: { error: { type: "usage_limit_reached", message: "over", plan_type: "business" } },
      headers: { "x-codex-rate-limit-reached-type": "workspace_member_credits_depleted", ...NO_CREDITS },
    };
    const broke = await prompt(monad, id);
    expect([broke instanceof LimitReachedError, (broke as Error).message]).toEqual([false, "Your workspace is out of credits. Ask your workspace owner to refill in order to continue."]);
    expect(logged()).toBe(`${NO_LIMIT}, pool credits, without a time`);
    bench.model.refuse = { status: 429, body: { error: { type: "rate_limit_exceeded", code: "rate_limit_exceeded", message: "Slow down" } } };
    const error = await prompt(monad, id);
    expect([error instanceof LimitReachedError, (error as Error).message]).toEqual([false, "Codex could not finish this answer. What it says about it is above."]);
  }, LIMIT);

  /** The adapter's answer as the message is on its way. Codex can refuse one before it has begun a turn with it. */
  const answers = (meanwhile: () => unknown) => {
    const spy = spyOn(AcpClientBackend.prototype, "prompt").mockImplementationOnce(async (_params, beforeSend) => {
      beforeSend();
      await meanwhile();
      throw new LimitReachedError(-32003, "You've hit your usage limit.", { poolId: "codex" }, "2100-01-01T00:00:00.000Z");
    });
    closers.push(() => spy.mockRestore());
  };

  test("that Codex says before it has the message: the words are the same, and the message does not wait", async () => {
    const { monad } = setUp();
    const id = await monad.open();
    answers(() => {});
    monad.send(id, "one");
    await monad.idle(id);
    expect([monad.told(id), monad.manager.queue(id).prompts]).toEqual([["prompt: one", "error: You've hit your usage limit."], []]);
  }, LIMIT);

  test("that comes after a stop: the answer was stopped", async () => {
    const { monad } = setUp();
    const id = await monad.open();
    answers(() => monad.manager.cancel(id));
    monad.send(id, "one");
    await monad.idle(id);
    expect(monad.told(id)).toEqual(["prompt: one", "turn_ended: cancelled"]);
  }, LIMIT);
});

test("an answer that fails in a chat with a picture: every later message has it again, so the log says what to do until the model has answered", async () => {
  const { bench, monad } = setUp();
  const id = await monad.open();
  const picture = jpeg();
  const { sha256 } = monad.manager.attachments.keep(picture);
  bench.model.refuse = { status: 400, body: { error: { message: "Could not process image", type: "invalid_request_error" } } };
  monad.manager.submit(id, { promptId: "picture", text: "look", attachments: [{ sha256, name: "Photo 1.jpg" }], deviceId: "phone", signed: true });
  await monad.idle(id);
  monad.send(id, "and now?");
  await monad.idle(id);
  const orThat = "error: Codex could not finish this answer. What it says about it is above. If it was a picture, start a new chat: this one sends it again with every message.";
  expect(monad.told(id).filter((each) => each.startsWith("error: "))).toEqual([orThat, orThat]);
  expect(JSON.stringify(bench.model.requests.at(-1)?.input)).toContain(picture.toString("base64"));
  // A limit of the account is not for that.
  bench.model.refuse = { status: 429, body: { error: { type: "usage_limit_reached", message: "over", plan_type: "pro", resets_at: 4_102_444_800 } } };
  monad.send(id, "again");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toMatch(/^error: You.ve hit your usage limit\. (?!.*picture)/);
  // The model takes it after all. So the next answer fails for something else.
  bench.model.refuse = undefined;
  monad.send(id, "once more");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toBe("turn_ended: end_turn");
  bench.model.refuse = { status: 400, body: { error: { message: "a day off", type: "invalid_request_error" } } };
  monad.send(id, "and this?");
  await monad.idle(id);
  expect(monad.told(id).at(-1)).toBe("error: Codex could not finish this answer. What it says about it is above.");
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
