import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CODEX_HARNESS } from "../../src/codex/harness.ts";
import { lookAtCodex } from "../../src/index.ts";
import { type CodexBench, codexBench, plainCard, THIS_KIND, within } from "../fixtures/codex.ts";
import { type CodexMonad, codexMonad } from "../fixtures/codex-monad.ts";
import { command, patch } from "../fixtures/fake-responses.ts";

/**
 * Codex as a harness (decision record 0020): the pinned pair behind the gate, as monad's session manager runs it. A person
 * answers by the card that a phone shows, and what counts is the disk.
 */

const WINDOWS = process.platform === "win32";
const LIMIT = 90_000;
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path.replaceAll("/", "\\")}` : `touch ${path}`);
/** Never ends by itself, and leaves a mark ten times in a second. */
const forever = (marks: string) =>
  WINDOWS ? `while ($true) { Add-Content ${marks} x; Start-Sleep -Milliseconds 100 }` : `while true; do echo x >> ${marks}; sleep 0.1; done`;
const LEAVES = "With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.";
const TRIED = "Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, where it can do all that you can on this computer, the network included.";

let bench: CodexBench;
let monad: CodexMonad;
beforeAll(() => {
  bench = codexBench();
  monad = codexMonad(bench);
});
afterAll(async () => {
  await monad.stop();
  await bench.close();
}, LIMIT);

const there = (...names: string[]) => names.map((name) => existsSync(join(bench.repo, name)));
const read = (name: string) => readFileSync(join(bench.repo, name), "utf8");
const inRepo = (...names: string[]) => names.map((name) => join(bench.repo, name));
/** Whether a command still leaves its marks, within a second. */
async function runs(marks: string): Promise<boolean> {
  const size = () => (existsSync(join(bench.repo, marks)) ? statSync(join(bench.repo, marks)).size : 0);
  const before = size();
  await Bun.sleep(1_000);
  return size() > before;
}
const starts = (marks: string) =>
  within("the command", (async () => {
    while (!(await runs(marks))) {}
  })(), 30_000);

describe("the cards", () => {
  let id: string;
  beforeAll(async () => {
    mkdirSync(join(bench.repo, "sub"), { recursive: true });
    id = await monad.open();
  }, LIMIT);
  const says = (...items: Parameters<typeof bench.model.next.push>) => {
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...items);
    monad.send(id, "go");
  };

  test("a command: what runs, on macOS and Linux without the shell around it, and that it may leave the sandbox", async () => {
    says(command(touch("no.txt")), command(touch("yes.txt")));
    const card = await monad.answer(id, "reject_once");
    expect(plainCard(card)).toEqual({
      title: touch("no.txt"),
      tool: "exec_command",
      kind: "execute",
      command: touch("no.txt"),
      folder: bench.repo,
      reason: LEAVES,
      choices: [
        { id: "allow_once", name: "Yes, proceed", kind: "allow_once" },
        { id: "decline", name: "No, continue without running it", kind: "reject_once" },
      ],
    });
    await monad.question(id);
    expect(there("no.txt")).toEqual([false]);
    await monad.answer(id, "allow_once");
    await monad.idle(id);
    expect(there("no.txt", "yes.txt")).toEqual([false, true]);
  }, LIMIT);

  test("a command in another folder says where it runs", async () => {
    says(command(touch("there.txt"), { workdir: join(bench.repo, "sub") }));
    const card = plainCard(await monad.answer(id, "allow_once"));
    expect([card.folder, card.title, card.missing]).toEqual([join(bench.repo, "sub"), touch("there.txt"), undefined]);
    await monad.idle(id);
    expect(there("sub/there.txt", "there.txt")).toEqual([true, false]);
  }, LIMIT);

  test("a command that only reads shows itself", async () => {
    writeFileSync(join(bench.repo, "read.txt"), "what is in it\n");
    says(command("cat read.txt"));
    const card = plainCard(await monad.answer(id, "allow_once"));
    expect([card.title, card.kind, card.command, card.missing]).toEqual(["cat read.txt", "execute", "cat read.txt", undefined]);
    await monad.idle(id);
    // What it printed is in the log where every client looks for it.
    const end = monad.updates(id).findLast(({ status }) => status === "completed");
    // Codex does not see that a command only reads where PowerShell runs it, and PowerShell ends its lines in its own way.
    const [title, text] = process.platform === "win32" ? ["cat read.txt", "what is in it\r\n"] : [`Read file '${inRepo("read.txt")[0]}'`, "what is in it\n"];
    expect(end).toMatchObject({ title, content: [{ type: "content", content: { type: "text", text } }] });
  }, LIMIT);

  test.skipIf(WINDOWS)("a command that prints more than Codex keeps or says in pieces: its first words and its last are in the log", async () => {
    // Codex keeps 1 MiB of it, and ends its pieces after ten thousand, which are 80 MB here.
    for (const [many, bytes] of [["in the end", 2_000_000], ["in pieces", 90_000_000]] as const) {
      says(command(`echo FIRST; sleep 0.3; yes | head -c ${bytes}; sleep 1.2; echo LAST`, { yield_time_ms: 30_000 }));
      await monad.answer(id, "allow_once");
      await monad.idle(id);
      const text: string = monad.updates(id).findLast(({ status }) => status === "completed")?.content.at(-1).content.text;
      expect([many, text.slice(0, 10), text.slice(-6)]).toEqual([many, "FIRST\ny\ny\n", "\nLAST\n"]);
      expect(text).toMatch(/\n\[More than \d+ characters are left out here\]\n/);
    }
  }, LIMIT);

  test("a patch: each file with what changes in it, and in words what no change of a text can say", async () => {
    writeFileSync(join(bench.repo, "a.txt"), "one\ntwo\n");
    writeFileSync(join(bench.repo, "b.txt"), "b\n");
    writeFileSync(join(bench.repo, "c.txt"), "c\n");
    says(patch("*** Update File: a.txt", "@@", "-one", "+uno", " two", "*** Add File: new.txt", "+new"));
    const change = await monad.answer(id, "allow_once");
    const choices = [
      { id: "allow_once", name: "Yes, proceed", kind: "allow_once" as const },
      { id: "cancel", name: "No, and tell Codex what to do differently", kind: "reject_once" as const },
    ];
    // Codex puts the files into an order of its own.
    expect(change).toEqual({
      title: "Change a.txt, Add new.txt",
      tool: "apply_patch",
      kind: "edit",
      folder: bench.repo,
      changes: [{ path: inRepo("a.txt")[0] as string, old: "one\ntwo\n", new: "uno\ntwo\n" }, { path: inRepo("new.txt")[0] as string, new: "new\n" }],
      paths: inRepo("a.txt", "new.txt"),
      choices,
      noEndsAnswer: true,
    });
    await monad.idle(id);
    expect([read("a.txt"), read("new.txt")]).toEqual(["uno\ntwo\n", "new\n"]);

    says(patch("*** Delete File: b.txt", "*** Update File: c.txt", "*** Move to: d.txt", "@@", "-c", "+d"));
    const gone = await monad.answer(id, "allow_once");
    expect(gone).toMatchObject({ title: "Delete b.txt, Move c.txt to d.txt and change it", kind: "edit", command: "Delete b.txt\nMove c.txt to d.txt and change it" });
    expect(gone.changes).toEqual([{ path: inRepo("b.txt")[0] as string, old: "b\n", new: "" }, { path: inRepo("d.txt")[0] as string, old: "c\n", new: "d\n" }]);
    expect(gone.missing).toBeUndefined();
    await monad.idle(id);
    // On Windows Codex can fail to take away a file that it did not make (record 0020), and says so. The log then has it as failed.
    const said = monad.updates(id).findLast(({ status }) => status === "completed" || status === "failed")?.status;
    const isDone = isDeepStrictEqual(there("b.txt", "c.txt", "d.txt"), [false, false, true]) && read("d.txt") === "d\n";
    expect([said, isDone]).toEqual(process.platform === "win32" && said === "failed" ? ["failed", false] : ["completed", true]);
    // And then no text is gone.
    expect(there("c.txt", "d.txt")).toContain(true);
  }, LIMIT);

  test("a patch of a longer file: each place that changes with the line before and after it, and that it is a part, of a file outside too", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`);
    const outside = join(bench.root, "long.txt");
    for (const path of [...inRepo("long.txt"), outside]) {
      writeFileSync(path, lines.join(""));
    }
    writeFileSync(join(bench.repo, "short.txt"), "end\n");
    const hunks = ["@@", " line 4", "+new", " line 5", "@@", "-line 15", "+changed"];
    says(patch("*** Update File: long.txt", ...hunks, `*** Update File: ${outside}`, ...hunks.slice(0, 4), "*** Update File: short.txt", "@@", "-end", "+END"));
    const { changes, missing } = await monad.answer(id, "reject_once");
    await monad.idle(id);
    const added = { old: "line 4\nline 5\n", new: "line 4\nnew\nline 5\n", part: true };
    const changed = { old: "line 14\nline 15\nline 16\n", new: "line 14\nchanged\nline 16\n", part: true };
    const [long, short] = inRepo("long.txt", "short.txt");
    const all = [{ path: long, ...added }, { path: long, ...changed }, { path: outside, ...added }, { path: short, old: "end\n", new: "END\n" }];
    const sorted = (list: typeof changes) => list?.toSorted((a, b) => a.path.localeCompare(b.path));
    expect([missing, sorted(changes)]).toEqual([undefined, sorted(all as typeof changes)]);
  }, LIMIT);

  test("a new file where one is: the card shows the text that goes away, also of one that comes while the question waits", async () => {
    writeFileSync(join(bench.repo, "precious.txt"), "precious\n");
    says(patch("*** Add File: precious.txt", "+new"));
    expect(await monad.answer(id, "reject_once")).toMatchObject({ title: "Replace precious.txt", changes: [{ path: inRepo("precious.txt")[0] as string, old: "precious\n", new: "new\n" }] });
    await monad.idle(id);
    writeFileSync(join(bench.repo, "goes.txt"), "as it was\n");
    says(patch("*** Add File: comes.txt", "+new", "*** Delete File: goes.txt"));
    await monad.question(id);
    writeFileSync(join(bench.repo, "comes.txt"), "written meanwhile\n");
    writeFileSync(join(bench.repo, "goes.txt"), "written meanwhile\n");
    expect((await monad.answer(id, "allow_once")).title).toBe("Add comes.txt, Delete goes.txt");
    const again = await monad.answer(id, "reject_once");
    expect([again.title, again.missing]).toEqual(["Replace comes.txt, Delete goes.txt", "what monad could not read: the text that goes.txt has now"]);
    expect(again.changes?.[0]).toMatchObject({ old: "written meanwhile\n", new: "new\n" });
    await monad.idle(id);
    expect(["precious.txt", "comes.txt", "goes.txt"].map(read)).toEqual(["precious\n", "written meanwhile\n", "written meanwhile\n"]);
  }, LIMIT);

  test("a patch with one place for two things does nothing and asks nobody, the log says so, and the answer goes on", async () => {
    const NOT_ASKED = "notice: monad refused a change of Codex's by itself, without asking you: it names one file twice, or could, and then a text can get lost. Codex was told that you refused.";
    const files = ["m1.txt", "m2.txt"];
    for (const name of files) {
      writeFileSync(join(bench.repo, name), `${name}\n`);
    }
    for (const lines of [
      ["*** Update File: m1.txt", "*** Move to: m1.txt", "@@", "-m1.txt", "+changed"],
      ["*** Update File: m1.txt", "*** Move to: ./sub/../m1.txt", "@@", "-m1.txt", "+changed"],
      ["*** Update File: m1.txt", "*** Move to: m3.txt", "@@", "-m1.txt", "+changed", "*** Update File: m2.txt", "*** Move to: m3.txt", "@@", "-m2.txt", "+changed"],
      ["*** Update File: m1.txt", "*** Move to: m3.txt", "@@", "-m1.txt", "+changed", "*** Add File: m3.txt", "+new"],
    ]) {
      says(patch(...lines));
      const { length } = monad.told(id);
      await monad.idle(id);
      expect([monad.told(id).slice(length), files.map(read), there("m3.txt")]).toEqual([[NOT_ASKED, "turn_ended: end_turn"], ["m1.txt\n", "m2.txt\n"], [false]]);
    }
  }, LIMIT);

  test("two commands under one name: a yes to one runs neither, the log says why, and the next message goes on", async () => {
    const [harmless, other] = [touch("harmless.txt"), touch("other.txt")];
    const both = [{ ...command(harmless), call_id: "one" }, { ...command(other), call_id: "one" }];
    for (let round = 0; round < 5; round += 1) {
      says(both);
      while (monad.manager.inTurn(id)) {
        const open = monad.manager.questions().find(({ sessionId }) => sessionId === id);
        // As long as a person takes at the least: what is on its way meanwhile is in record 0019.
        await Bun.sleep(50);
        if (open !== undefined) {
          const kind = JSON.stringify(open.params.toolCall).includes("harmless") ? "allow_once" : "decline";
          monad.manager.answerQuestion(open.key, kind, { kind: "device", deviceId: "phone", name: "Phone" });
        }
      }
      expect(monad.told(id).at(-1)).toBe("error: Codex asked about two things under one name, and a yes to one could count for the other. So monad ended it.");
      expect(there("other.txt")).toEqual([false]);
    }
    says(command(touch("after.txt")));
    await monad.answer(id, "allow_once");
    await monad.idle(id);
    expect(there("after.txt")).toEqual([true]);
  }, LIMIT);

  test("a patch with a file that is too large to show cannot be allowed by its card, and says which", async () => {
    says(patch("*** Add File: small.txt", "+small", "*** Add File: huge.txt", ...Array(12_000).fill(`+${"x".repeat(99)}`)));
    const card = await monad.answer(id, "reject_once");
    expect(card.missing).toBe("what monad could not read: the changes of huge.txt");
    await monad.idle(id);
    expect(there("small.txt", "huge.txt")).toEqual([false, false]);
  }, LIMIT);

  test.skipIf(WINDOWS)("a command that failed in the sandbox asks again, and says so", async () => {
    const outside = join(bench.root, "outside.txt");
    says(command(`touch ${outside}`));
    expect((await monad.answer(id, "allow_once")).reason).toBe(LEAVES);
    const again = await monad.answer(id, "allow_once");
    expect(again).toMatchObject({ command: `touch ${outside}`, title: `touch ${outside}`, reason: TRIED });
    expect(existsSync(outside)).toBe(false);
    await monad.idle(id);
    expect(existsSync(outside)).toBe(true);
  }, LIMIT);

  test("a card answered after its session ended is no yes", async () => {
    const other = await monad.open();
    bench.model.next.push(command(touch("late.txt")));
    monad.send(other, "go");
    const { key } = await monad.question(other);
    await monad.manager.close(other);
    expect(monad.manager.answerQuestion(key, "allow_once", { kind: "device", deviceId: "phone", name: "Phone" }).state).not.toBe("answered");
    expect(there("late.txt")).toEqual([false]);
  }, LIMIT);
});

describe("a stop", () => {
  test("ends the command that runs, and the next message goes to the same conversation", async () => {
    const id = await monad.open();
    bench.model.next.push(command(forever("stopped")));
    monad.send(id, "said before the stop");
    await monad.answer(id, "allow_once");
    await starts("stopped");
    monad.send(id, "waits");
    await monad.manager.cancel(id);
    await monad.idle(id);
    expect(await runs("stopped")).toBe(false);
    // What waited goes out only when the person says so.
    expect(monad.told(id)).toEqual(["prompt: said before the stop", "turn_ended: cancelled"]);
    expect(monad.manager.queue(id)).toMatchObject({ held: true, prompts: [{ text: "waits" }] });
    monad.send(id, "and on");
    await within("both", (async () => {
      while (monad.told(id).length < 6) {
        await Bun.sleep(5);
      }
    })());
    expect(monad.told(id).slice(2)).toEqual(["prompt: waits", "turn_ended: end_turn", "prompt: and on", "turn_ended: end_turn"]);
    const said = JSON.stringify(bench.model.requests.at(-1)?.input);
    for (const text of ["said before the stop", "waits", "and on"]) {
      expect(said.split(JSON.stringify(text)).length - 1).toBe(1);
    }
  }, LIMIT);

  test("also ends one that Codex left running, and so does the end of the session: the log says that one runs, once", async () => {
    const said =
      "notice: A command that Codex started still runs. It ends when you stop Codex's next answer, after 30 minutes without a message, or with monad daemon stop on the computer. Leaving the terminal does not end it.";
    const ways: Array<[marks: string, told: string[], end: (id: string) => Promise<unknown>]> = [
      ["left-1", [], (id) => monad.manager.cancel(id)],
      ["left-2", [], (id) => monad.manager.close(id)],
      ["left-3", ["prompt: asks", "turn_ended: cancelled"], async (id) => {
        bench.model.next.push(command(touch("asked.txt")));
        monad.send(id, "asks");
        await monad.question(id);
        await monad.manager.cancel(id);
        await monad.idle(id);
      }],
    ];
    for (const [marks, told, end] of ways) {
      const id = await monad.open();
      bench.model.next.push(command(forever(marks), { yield_time_ms: 1_000 }));
      monad.send(id, "go");
      await monad.answer(id, "allow_once");
      await monad.idle(id);
      expect(await runs(marks)).toBe(true);
      monad.send(id, "talk");
      await monad.idle(id);
      expect(await runs(marks)).toBe(true);
      await end(id);
      await within("the end of the command", (async () => {
        while (await runs(marks)) {}
      })());
      if (marks !== "left-2") {
        monad.send(id, "next");
        await monad.idle(id);
        expect(monad.told(id)).toEqual(["prompt: go", said, "turn_ended: end_turn", "prompt: talk", "turn_ended: end_turn", ...told, "prompt: next", "turn_ended: end_turn"]);
      }
    }
  }, LIMIT);

  test("while a question waits takes it back, and nothing runs", async () => {
    const id = await monad.open();
    bench.model.next.push(command(touch("asked.txt")));
    monad.send(id, "go");
    await monad.question(id);
    await monad.manager.cancel(id);
    await monad.idle(id);
    expect([monad.told(id), monad.manager.openQuestions(id), there("asked.txt")]).toEqual([["prompt: go", "turn_ended: cancelled"], 0, [false]]);
  }, LIMIT);
});

test("a no to a change ends the answer: the log says so, and what waits stays until a person goes on", async () => {
  const id = await monad.open();
  bench.model.next.push(patch("*** Add File: refused.txt", "+x"));
  monad.send(id, "change it");
  await monad.question(id);
  monad.send(id, "waits");
  await monad.answer(id, "reject_once");
  await monad.idle(id);
  const said = "A no to a change ends Codex's answer. Write a message to go on: what waits goes out then too.";
  expect([monad.told(id), there("refused.txt")]).toEqual([["prompt: change it", `notice: ${said}`, "turn_ended: cancelled"], [false]]);
  expect(monad.manager.queue(id)).toMatchObject({ held: true, prompts: [{ text: "waits" }] });
  // A no to a command does not end it.
  bench.model.next.push(command(touch("refused.txt")));
  monad.send(id, "and on");
  await monad.answer(id, "reject_once");
  await within("both", (async () => {
    while (monad.told(id).length < 7) {
      await Bun.sleep(5);
    }
  })());
  expect(monad.told(id).slice(3)).toEqual(["prompt: waits", "turn_ended: end_turn", "prompt: and on", "turn_ended: end_turn"]);
}, LIMIT);

test("a no to a change with words: they go out by themselves, with what waited before them, so nobody is told to write", async () => {
  const id = await monad.open();
  bench.model.next.push(patch("*** Add File: refused.txt", "+x"));
  monad.send(id, "change it");
  await monad.question(id);
  monad.send(id, "waits");
  await monad.answer(id, "reject_once", "not that one");
  await within("all", (async () => {
    while (monad.told(id).length < 7) {
      await Bun.sleep(5);
    }
  })());
  const said = "notice: A no to a change ends Codex's answer.";
  expect(monad.told(id)).toEqual(["prompt: change it", said, "turn_ended: cancelled", "prompt: waits", "turn_ended: end_turn", "prompt: not that one", "turn_ended: end_turn"]);
}, LIMIT);

describe("the commands of Codex's own", () => {
  test("that are offered are those that work", async () => {
    const id = await monad.open();
    monad.send(id, "go");
    await monad.idle(id);
    const offer = monad.updates(id).findLast(({ sessionUpdate }) => sessionUpdate === "available_commands_update");
    const names = (offer?.availableCommands as Array<{ name: string }>).map(({ name }) => name);
    // Beside these there are the skills that Codex brings along, and those go to the model as words.
    expect(names.filter((name) => !name.startsWith("$")).toSorted()).toEqual(["skills", "status"]);
    for (const name of names) {
      monad.send(id, name.startsWith("$") ? name : `/${name}`);
      await monad.idle(id);
    }
    expect(monad.told(id).filter((line) => /^(error|notice)/.test(line))).toEqual([]);
  }, LIMIT);
});

test("a skill of the folder is only read: the model gets what it says it is for, and its text when a message names it", async () => {
  const folder = join(bench.root, "skilled");
  const skill = (at: string, name: string) => {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "SKILL.md"), `---\nname: ${name}\ndescription: about ${name}\n---\nthe text of ${name}, and $far\n`);
  };
  const [skills, elsewhere] = [join(folder, ".agents", "skills"), join(bench.root, "elsewhere")];
  skill(join(skills, "near"), "near");
  skill(elsewhere, "far");
  mkdirSync(join(skills, "file"));
  if (!WINDOWS) {
    symlinkSync(elsewhere, join(skills, "far"));
    symlinkSync(join(elsewhere, "SKILL.md"), join(skills, "file", "SKILL.md"));
  }
  const { id } = monad.manager.createRecord({ cwd: folder, backend: "codex-acp" });
  const got = async (text: string) => {
    monad.send(id, text);
    await monad.idle(id);
    const input = JSON.stringify(bench.model.requests.at(-1)?.input);
    return ["about near", "the text of near", "about far", "the text of far", "about file"].filter((words) => input.includes(words));
  };
  const linked = WINDOWS ? [] : ["about far"];
  expect(await got("go")).toEqual(["about near", ...linked]);
  expect(await got("use $near")).toEqual(["about near", "the text of near", ...linked]);
  // Nobody answered a question in between.
  expect(monad.told(id)).toEqual(["prompt: go", "turn_ended: end_turn", "prompt: use $near", "turn_ended: end_turn"]);
}, LIMIT);

describe("the model and the effort", () => {
  test("come from Codex's own list, without a model of another company", async () => {
    const id = await monad.open();
    const { models } = monad.store.writing.catalog(id) as { models: Array<{ id: string; name: string; efforts?: string[] }> };
    expect(models.map(({ id }) => id)).toContain("gpt-5.5");
    expect(models.filter(({ id }) => !/^gpt-\d/.test(id))).toEqual([]);
    expect(models[0]).toMatchObject({ id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max"] });
    // And they are what a session that starts can have, for whoever starts one at the computer.
    expect(monad.store.writing.catalog("codex-acp")).toEqual({ models });
    // What monad tells a phone of all of them at once: they see pictures.
    const carried = JSON.parse(readFileSync(join(bench.codexHome, "models.json"), "utf8")).models as Array<{ slug: string; input_modalities: string[] }>;
    expect([CODEX_HARNESS.seesPictures, carried.length > 0, carried.filter(({ input_modalities: takes }) => !takes.includes("image"))]).toEqual([true, true, []]);
  }, LIMIT);

  test("change in a session that runs, and hold after its program ended", async () => {
    const own = codexMonad(bench, { db: "models.db", idleEndMs: 100 });
    try {
      const id = await own.open({ model: "gpt-6.2-sol", effort: "high" });
      const ran = () => {
        const { model } = bench.model.requests.at(-1) ?? {};
        return [model, bench.model.efforts.at(-1)];
      };
      const say = async (text: string) => {
        own.send(id, text);
        await own.idle(id);
        return ran();
      };
      expect(await say("one")).toEqual(["gpt-6.2-sol", "high"]);
      own.manager.setOptions(id, { backend: "codex-acp", model: "gpt-6-sol", effort: "max" });
      expect(await say("two")).toEqual(["gpt-6-sol", "max"]);
      await within("the idle end", (async () => {
        while (own.manager.activeBackends().length > 0) {
          await Bun.sleep(5);
        }
      })());
      expect(await say("three")).toEqual(["gpt-6-sol", "max"]);
      // Without an effort of its own the session gets the one that the model has, and not the one from before.
      own.manager.setOptions(id, { backend: "codex-acp", model: "gpt-6-sol" });
      expect(await say("four")).toEqual(["gpt-6-sol", "medium"]);
      own.manager.setOptions(id, { backend: "codex-acp", model: "gpt-6.2-sol" });
      expect(await say("five")).toEqual(["gpt-6.2-sol", "low"]);
      expect(own.told(id).filter((line) => /^(error|notice)/.test(line))).toEqual([]);
      expect(JSON.stringify(bench.model.requests.at(-1)?.input)).toContain('"one"');
    } finally {
      await own.stop();
    }
  }, LIMIT);

  test("each effort that is offered for a model is the one that the model gets", async () => {
    const id = await monad.open();
    const { models = [] } = await lookAtCodex({ cwd: bench.state, env: bench.env, testServer: bench.model.url, passedOn: [THIS_KIND], signal: new AbortController().signal });
    const chosen = models.flatMap(({ id: model, efforts = [] }) => efforts.map((effort) => ({ model, effort })));
    const got: typeof chosen = [];
    for (const { model, effort } of chosen) {
      monad.manager.setOptions(id, { backend: "codex-acp", model, effort });
      monad.send(id, "go");
      await monad.idle(id);
      got.push({ model: bench.model.requests.at(-1)?.model ?? "", effort: bench.model.efforts.at(-1) ?? "" });
    }
    expect(got).toEqual(chosen);
    expect(chosen.length).toBeGreaterThan(models.length * 3);
  }, LIMIT);

  test("that Codex does not have: the message waits, and the log says why", async () => {
    const id = await monad.open({ model: "gpt-5.5" });
    monad.manager.setOptions(id, { backend: "codex-acp", model: "claude-x" });
    monad.send(id, "go");
    await monad.idle(id);
    expect(monad.told(id)[1]).toStartWith('error: the vendor does not offer model "claude-x" (offered: gpt-6.3-astra, ');
    expect(monad.manager.queue(id)).toMatchObject({ held: true, prompts: [{ text: "go" }] });
  }, LIMIT);
});
