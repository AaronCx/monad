import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { LimitReachedError } from "@aaroncx/engine";
import { AcpClientBackend } from "../../src/acp-client.ts";
import { AllowedCommands } from "../../src/opencode/commands.ts";
import { GATE_NAME } from "../../src/opencode/files.ts";
import { within } from "../fixtures/codex.ts";
import { forever, patch, shell, tool } from "../fixtures/fake-chat.ts";
import { everyFile, NOT_HERE, opencodeBench, type OpencodeBench, OpencodeChat, PATCHES, PLAIN } from "../fixtures/opencode.ts";

/**
 * Decision record 0021: what opencode does not ask about ends at monad's gate, and what monad cannot show or cannot hold does not
 * happen. Each is one of the holes that were found in opencode 2.6.7 before this was built.
 */

const LIMIT = 60_000;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const NOT_RUN = "monad did not run this: nobody was asked about it.";
const END = " So monad refused it, and that ended opencode's answer. Write a message to go on.";

/** Forms of a command that opencode's own reading takes for no command at all, and some that it does read. */
const FORMS = [
  "touch m0", "true", ":", "> v1", "cd . > v2", "cd sub > ../v3", "cd . 2> v4", "cd sub && touch ../m1", "cd sub; > ../v5", "export A=1", "export A=1 > v6", "A=1", "A=$(touch m2)",
  "export A=$(touch m3)", "export A=`touch m4`", "cd $(touch m5)", 'cd "$(touch m6; echo sub)"', "cd <(touch m7)", "cd =(touch m8)", "cd *(e:'touch m9':)", "eval 'touch m10'", "$(echo touch) m11",
  "echo a | tee m12", "touch m13 &", "(touch m14)", "{ touch m15; }", "f() { touch m16; }; f", "if true; then touch m17; fi", "for x in 1; do touch m18; done", "touch m19\ntouch m20", "cd . >| v7",
  "cd . >> v8", "cd . &> v9", "pushd . > v10", "popd > v11", "command cd . > v12", "builtin cd . > v13", "cd . < v1 > v14", "cd . >& v15", "cd - > v16", "cd > v17", "chdir . > v18", "cd . <> v19",
  "typeset A=1 > v20", "cat <<X > m21\nhi\nX", "cd . <<X > v21\nhi\nX", "cd . <<<$(touch m22)", "cd . 3> v22", "cd . {fd}> v23", "# only a comment", "[[ -f a ]]", "((x=1))", "typeset -f", "trap 'touch m23' EXIT",
  "exec > v24", "coproc touch m24", "time touch m25", "noglob touch m26", "cd 'x; touch m27; :' 2> .zshenv", "cd\t.", "cd .\n", "cd . # x\ntouch m28",
];

describe.skipIf(NOT_HERE)("what opencode does not ask about", () => {
  let bench: OpencodeBench;
  let chat: OpencodeChat;

  beforeAll(async () => {
    bench = opencodeBench();
    for (const file of ["sub/keep", "v1", "v2"]) {
      bench.put(`work/repo/${file}`, "text\n");
    }
    chat = await OpencodeChat.open(bench);
  }, LIMIT);
  afterAll(() => bench.close(), LIMIT);

  let silent = 0;
  test.each(FORMS)("%j does nothing without a yes", async (command) => {
    const before = everyFile(join(bench.root, "work"));
    const { asked, output, ended, told } = await chat.turn([shell(command)], "no");
    expect(everyFile(join(bench.root, "work"))).toEqual(before);
    if (asked.length === 0) {
      silent += 1;
      expect(output).toStartWith(NOT_RUN);
      expect([ended, told]).toEqual(["end_turn", []]);
    } else {
      expect(asked.map((card) => card.command)).toEqual([command]);
      expect(ended).toBe("cancelled");
    }
  }, LIMIT);

  test("without the gate, more than twenty of these would have run", () => {
    expect(silent).toBeGreaterThan(20);
  });

  test("a yes is for one command, once: the next one without a question gets none of it", async () => {
    const { asked, output } = await chat.turn([[shell("echo $((40 + 2)) > once.txt"), shell("cd . > unasked.txt")], shell("cd . >> once.txt")], "yes");
    expect(asked.map(({ command }) => command)).toEqual(["echo $((40 + 2)) > once.txt"]);
    expect(output).toStartWith(NOT_RUN);
    expect(bench.read("work/repo/once.txt")).toBe("42\n");
    expect(bench.read("work/repo/unasked.txt")).toBeUndefined();
  }, LIMIT);

  test("two calls at once under one name are none: opencode ends its answer", async () => {
    const calls = ["a", "b"].map((name) => ({ ...shell(`echo ${name} > same-${name}`), id: "same" }));
    const { asked, ended } = await chat.turn([calls], "yes");
    expect({ asked, ended }).toEqual({ asked: [], ended: "opencode could not finish this answer. The reason is in monadd's log on the computer." });
    expect(readdirSync(bench.repo).filter((name) => name.startsWith("same"))).toEqual([]);
  }, LIMIT);

  test("what a model writes in a wrong form acts nowhere, whatever a yes says", async () => {
    bench.put("user/key", "text of the key");
    const before = everyFile(join(bench.root, "work"));
    const inText = (input: object) => JSON.stringify(JSON.stringify(input));
    for (const call of [
      { name: "shell", input: inText({ command: "touch t1" }) },
      { name: "shell", input: { cmd: "touch t2" } },
      { name: "Bash", input: { command: "touch t3" } },
      { name: "bash", input: { command: "touch t4" } },
      { name: "write", input: inText({ path: "t5", content: "x" }) },
      { name: "write", input: { filePath: "t6", content: "x" } },
      { name: "grep", input: inText({ pattern: "of", path: "../../user" }) },
      { name: "glob", input: inText({ pattern: "*", path: "../../user" }) },
      { name: "read", input: inText({ path: "../../user/key" }) },
      { name: "webfetch", input: { url: bench.model.url, format: "text" } },
      { name: "websearch", input: { query: "x" } },
      { name: "task", input: { prompt: "x", description: "x", subagent_type: "general" } },
      { name: "subagent", input: { prompt: "x", description: "x", agent: "general" } },
      { name: "skill", input: { name: "x" } },
      { name: "question", input: { questions: [] } },
      { name: "execute", input: { code: "1" } },
      { name: "patch", input: { patchText: "*** Begin Patch\n*** Add File: t7\n+x\n*** End Patch" } },
      { name: "automation_create", input: { name: "x", prompt: "x" } },
      { name: "opencode_session_rename", input: { title: "x" } },
    ]) {
      const { asked, output } = await chat.turn([call], "yes");
      expect([call.name, asked]).toEqual([call.name, []]);
      expect(output).toContain('"error"');
      expect(output).not.toContain("text of the key");
    }
    expect(everyFile(join(bench.root, "work"))).toEqual(before);
    expect(bench.model.others).toEqual([]);
  }, LIMIT);

  test("a command that opencode would read as another one with more fields does not run", async () => {
    // What a later opencode knows as a command without a limit. This one drops the word, and a card without it would be right.
    const { asked, told } = await chat.turn([shell("touch p1", { persistent: true, cwd: "../other" })], "yes");
    expect(asked).toEqual([]);
    expect(told).toEqual([`notice: opencode asked for its tool shell in a form that monad does not know (persistent).${END}`]);
    expect(bench.read("work/repo/p1")).toBeUndefined();
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("what monad refuses by itself", () => {
  let bench: OpencodeBench;
  let chat: OpencodeChat;
  let patches: OpencodeChat;

  beforeAll(async () => {
    bench = opencodeBench();
    const monad = bench.monad();
    [chat, patches] = await Promise.all([OpencodeChat.open(bench, { model: PLAIN }, monad), OpencodeChat.open(bench, { model: PATCHES }, monad)]);
  }, LIMIT);
  afterAll(() => bench.close(), LIMIT);
  beforeEach(() => {
    bench.put("user/key", "text of the key\n");
    bench.put("work/repo/a.txt", "one\n");
    bench.put("work/repo/b.txt", "somebody's work\n");
  });

  /** Nobody is asked, nothing changes, no model gets more, and the person is told why. */
  const isRefused = async (of: OpencodeChat, call: ReturnType<typeof tool>, why: string) => {
    const before = everyFile(join(bench.root, "work"));
    const { asked, ended, told, requests } = await of.turn([call], "yes");
    expect({ asked, ended, requests: requests.length, told }).toEqual({ asked: [], ended: "cancelled", requests: 1, told: [`notice: ${why}${END}`] });
    expect(everyFile(join(bench.root, "work"))).toEqual(before);
  };

  test("a command in the background, and one whose time is up before it began", async () => {
    await isRefused(chat, shell("touch late", { background: true }), "opencode wanted to run a command that goes on after its answer: touch late\nmonad runs none of those, because nobody would see what they do.");
    await isRefused(chat, shell("touch late", { timeout: 1 }), "opencode wanted to run a command for 1 milliseconds at most: touch late\nIt would go on after that with nobody waiting for it.");
    // Also none that begins a moment later.
    await Bun.sleep(300);
    expect(bench.read("work/repo/late")).toBeUndefined();
  }, LIMIT);

  test("a path that begins with ~, for every tool", async () => {
    const why = (path: string) => `opencode asked for the path "${path}", and monad cannot tell what it would open there.`;
    for (const call of [
      tool("read", { path: "~/key" }),
      tool("write", { path: "~/new", content: "x" }),
      tool("edit", { path: "~/key", oldString: "text", newString: "x" }),
      tool("glob", { pattern: "*", path: "~/" }),
      tool("grep", { pattern: "text", path: "~/" }),
    ]) {
      const { asked, output } = await chat.turn([call], "yes");
      expect(asked).toEqual([]);
      expect(output).not.toContain("text of the key");
    }
    await isRefused(chat, tool("read", { path: "~/key" }), why("~/key"));
    await isRefused(chat, shell("ls", { workdir: "~" }), why("~"));
    expect(readdirSync(bench.user)).toEqual(["key"]);
  }, LIMIT);

  test("an edit whose text is not there, and a name with a line break, of which opencode shows nothing", async () => {
    await isRefused(
      chat,
      tool("edit", { path: "a.txt", oldString: "not there", newString: "x" }),
      "opencode asked for a change of a.txt and did not show it. Mostly the text that it wants to replace is not there, or is there more than once.",
    );
    await isRefused(chat, tool("write", { path: "a\nb", content: "x" }), 'opencode asked to write "a\\nb" and did not show what changes.');
  }, LIMIT);

  test("a patch that writes over a file, names one twice, or shows less than it does", async () => {
    const update = (path: string, from: string, to: string) => [`*** Update File: ${path}`, "@@", `-${from}`, `+${to}`];
    const move = (path: string, from: string, to: string) => [`*** Update File: ${path}`, `*** Move to: ${to}`, "@@", `-${from}`, "+x"];
    const over = (kind: string, path: string) => `opencode asked for a patch that puts a ${kind} file in the place of ${path}, which is there already.`;
    await isRefused(patches, patch("*** Add File: b.txt", "+new"), over("new", "b.txt"));
    await isRefused(patches, patch(...move("a.txt", "one", "b.txt")), over("moved", "b.txt"));
    const twice = "opencode asked for a patch that names one file twice, and then a text can get lost.";
    await isRefused(patches, patch(...move("a.txt", "one", "c.txt"), ...move("b.txt", "somebody's work", "c.txt")), twice);
    // The second part changes what the first one makes: opencode shows neither.
    await isRefused(patches, patch(...update("a.txt", "one", "SEEN"), ...update("a.txt", "SEEN", "HIDDEN")), "opencode asked for a patch and did not show all that it changes.");
    for (const lines of [[...update("a.txt", "one", "x"), ...update("b.txt", "nobody's work", "y")], ["*** Delete File: a.txt", "*** Add File: a.txt", "+x"], ["*** Add File: ~/x", "+x"]]) {
      const before = everyFile(join(bench.root, "work"));
      const { asked } = await patches.turn([patch(...lines)], "yes");
      expect(asked).toEqual([]);
      expect(everyFile(join(bench.root, "work"))).toEqual(before);
    }
    expect(readdirSync(bench.user)).toEqual(["key"]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("what a yes is for", () => {
  let bench: OpencodeBench;
  let chat: OpencodeChat;

  beforeAll(async () => {
    bench = opencodeBench();
    chat = await OpencodeChat.open(bench);
  }, LIMIT);
  afterAll(() => bench.close(), LIMIT);

  test("a file that changed while its question waited is asked about again, and a no leaves it", async () => {
    bench.put("work/repo/a.txt", "one\n");
    const write = tool("write", { path: "a.txt", content: "mine\n" });
    let count = 0;
    const { asked, ended } = await chat.turn([write], () => {
      count += 1;
      if (count === 1) {
        bench.put("work/repo/a.txt", "somebody's work\n");
      }
      return count === 1 ? "yes" : "no";
    });
    expect(asked.map(({ changes }) => changes)).toEqual([
      [{ path: join(bench.repo, "a.txt"), old: "one\n", new: "mine\n" }],
      [{ path: join(bench.repo, "a.txt"), old: "somebody's work\n", new: "mine\n" }],
    ]);
    expect([ended, bench.read("work/repo/a.txt")]).toEqual(["cancelled", "somebody's work\n"]);
  }, LIMIT);

  test("a new file that is there by then is asked about again, as the change that it is now", async () => {
    let count = 0;
    const { asked } = await chat.turn([tool("write", { path: "n.txt", content: "mine\n" })], () => {
      count += 1;
      if (count === 1) {
        bench.put("work/repo/n.txt", "somebody's work\n");
      }
      return "yes";
    });
    expect(asked.map(({ title }) => title)).toEqual(["Add n.txt", "Change n.txt"]);
    expect(bench.read("work/repo/n.txt")).toBe("mine\n");
  }, LIMIT);

  test("a yes is for the place on the card: one that another link leads to by then is asked about again", async () => {
    bench.put("user/one/note", "the first note\n");
    bench.put("user/two/note", "the second note\n");
    const leadTo = (link: string, place: string) => {
      rmSync(join(bench.repo, link), { recursive: true, force: true });
      symlinkSync(join(bench.user, place), join(bench.repo, link));
    };
    for (const [link, call, title] of [
      ["way", tool("read", { path: "way/note" }), "Read way/note"],
      ["way", tool("grep", { pattern: "note", path: "way" }), "Search way for note"],
      ["sub", tool("write", { path: "sub/new", content: "x\n" }), "Add sub/new"],
    ] as const) {
      leadTo("way", "one");
      let count = 0;
      const { asked, ended, requests } = await chat.turn([call], () => {
        count += 1;
        if (count === 1) {
          leadTo(link, "two");
        }
        return count === 1 ? "yes" : "no";
      });
      expect([asked.length, ended]).toEqual([2, "cancelled"]);
      expect(asked.map((card) => card.title.startsWith(title))).toEqual([true, true]);
      expect(asked[1]?.title).toContain(join(bench.user, "two"));
      expect(JSON.stringify(requests)).not.toContain("the second note");
    }
    expect(readdirSync(join(bench.user, "two"))).toEqual(["note"]);
  }, LIMIT);

  test("a command that takes longer than its limit ends with all that it started, and opencode does not go on with it alone", async () => {
    const started = performance.now();
    const { output, told, requests, ended } = await chat.turn([shell("(sleep 4; echo x > late) & wait", { timeout: 3_000 })], "yes");
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(output).toContain("monad ended this command, because it took longer than it may.");
    expect({ told, ended, requests: requests.length }).toEqual({ told: [], ended: "end_turn", requests: 2 });
    const before = bench.model.requests.length;
    await Bun.sleep(3_000);
    // And nothing wakes the model with no message of a person's.
    expect([bench.read("work/repo/late"), bench.model.requests.length]).toEqual([undefined, before]);
  }, LIMIT);

  /** It stops the gate, which would end it before opencode's own limit comes. */
  const STUBBORN = shell("trap '' TERM; echo $$ > stubborn; kill -STOP $PPID; while :; do sleep 1; done", { timeout: 4_000 });
  const TOOK_LONGER = "A command of opencode's took longer than its limit, and monad ended it and opencode.";
  /** opencode waits three seconds for such a command as it ends, and then monad ends that too. */
  const stubbornIsGone = async () => {
    const pid = Number(bench.read("work/repo/stubborn"));
    expect(pid).toBeGreaterThan(1);
    await within("the end of the command", (async () => {
      while (isRunning(pid)) {
        await Bun.sleep(20);
      }
    })());
  };

  test("one that the gate cannot end when its time is up ends with opencode, whose next start has the conversation", async () => {
    const { output, told, ended } = await chat.turn([STUBBORN], "yes", "the stubborn one");
    expect(output).toContain("moved to the background");
    expect({ told, ended }).toEqual({ told: [`${TOOK_LONGER} Your next message starts opencode again.`], ended: "end_turn" });
    const before = bench.model.requests.length;
    await stubbornIsGone();
    await Bun.sleep(500);
    expect(bench.model.requests.length).toBe(before);
    expect((await chat.turn(["hello"])).requests[0]?.text).toContain("the stubborn one");
  }, LIMIT);

  test("at a limit right after such a one, what it says of the next message is only for a chat that stays with opencode", async () => {
    const { id, monad } = chat;
    await Promise.all(bench.endings);
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, STUBBORN);
    const before = monad.told(id).length;
    const failing = monad.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }).catch((error: unknown) => error);
    await monad.question(id);
    const code = "subscription_sharing_usage_limit_exceeded";
    bench.model.instead = () => Response.json({ error: { message: "The plan is used up", type: code, code } }, { status: 429, headers: { "x-should-retry": "false" } });
    await monad.answer(id, "allow_once");
    const error = await failing;
    bench.model.instead = undefined;
    const LEFT_RUNNING = `${TOOK_LONGER} Your next message starts opencode again.`;
    expect(error).toBeInstanceOf(LimitReachedError);
    expect((error as LimitReachedError).leftBehind).toEqual({ stays: { message: LEFT_RUNNING }, ends: { message: TOOK_LONGER } });
    expect(monad.told(id).slice(before)).toEqual(["prompt: go", `error: ${LEFT_RUNNING}`, "error: opencode could not finish this answer. The reason is in monadd's log on the computer."]);
    await stubbornIsGone();
  }, LIMIT);

  test("a yes for a call that failed is gone with it: a later one of the same words has its own", async () => {
    // The first has a second, and starts nothing in a folder that is not there. The last has the usual two minutes.
    const { asked, output, told, ended } = await chat.turn(
      [shell("echo x > made", { workdir: "later", timeout: 1_000 }), shell("mkdir later; sleep 0.9"), shell("echo x > made", { workdir: "later" })],
      "yes",
    );
    expect({ asked: asked.length, output: output.includes("monad did not run this"), told, ended }).toEqual({ asked: 3, output: false, told: [], ended: "end_turn" });
    expect(bench.read("work/repo/later/made")).toBe("x\n");
    rmSync(join(bench.repo, "later"), { recursive: true });
  }, LIMIT);

  test("a second call by the name of one that failed is one of its own: the gate refuses it, and nobody is told that opencode went past it", async () => {
    const calls = [shell("echo x > made", { workdir: "later" }), shell("cd . > made")].map((call) => ({ ...call, id: "same" }));
    const { asked, output, told, ended } = await chat.turn(calls, "yes");
    expect({ asked: asked.length, told, ended }).toEqual({ asked: 1, told: [], ended: "end_turn" });
    expect(output).toStartWith(NOT_RUN);
    expect(bench.read("work/repo/made")).toBeUndefined();
  }, LIMIT);

  test("the time that a stop has is its own: one a little later gets all of it", async () => {
    const { id, monad } = chat;
    const opencode = () => readdirSync(join(bench.state, "opencode/gates")).join();
    const stop = async (after: number) => {
      bench.model.next.splice(0, Number.POSITIVE_INFINITY, shell("trap '' TERM; echo x > runs; while :; do sleep 1; done"));
      monad.send(id, "go");
      await monad.answer(id, "allow_once");
      await within("the command", (async () => {
        while (bench.read("work/repo/runs") === undefined) {
          await Bun.sleep(5);
        }
      })());
      rmSync(join(bench.repo, "runs"));
      await Bun.sleep(after - performance.now());
      const at = performance.now();
      await monad.manager.cancel(id);
      await within("the end of the answer", monad.idle(id));
      return at;
    };
    const first = await stop(0);
    const before = opencode();
    await stop(first + 4_750);
    await Bun.sleep(300);
    expect([opencode(), before !== ""]).toEqual([before, true]);
  }, LIMIT);

  test("a no with words: they go out by themselves, so nobody is told to write", async () => {
    const { id, monad } = chat;
    const { length } = monad.told(id);
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, shell("echo x > made"));
    monad.send(id, "make it");
    await monad.answer(id, "reject_once", "not that one");
    await within("both", (async () => {
      while (monad.told(id).length < length + 5) {
        await Bun.sleep(5);
      }
    })());
    const said = "notice: A no ends opencode's answer.";
    expect(monad.told(id).slice(length)).toEqual(["prompt: make it", said, "turn_ended: cancelled", "prompt: not that one", "turn_ended: end_turn"]);
    expect(bench.read("work/repo/made")).toBeUndefined();
  }, LIMIT);

  test("a yes that opencode did not use is gone with its answer", async () => {
    // It starts nothing in a folder that is not there.
    const { asked, output } = await chat.turn([shell("echo x > made", { workdir: "later" })], "yes");
    expect([asked.length, output]).toEqual([1, expect.stringContaining("Working directory does not exist")]);
    const later = join(bench.repo, "later");
    mkdirSync(later);
    const [folder = ""] = readdirSync(join(bench.state, "opencode/gates"));
    const gate = join(bench.state, "opencode/gates", folder, readdirSync(join(bench.state, "opencode/gates", folder))[0] as string);
    const again = Bun.spawn([gate, "-c", "echo x > made"], { cwd: later, stdout: "pipe" });
    const said = await new Response(again.stdout).text();
    expect([await again.exited, said, readdirSync(later)]).toEqual([126, expect.stringContaining(NOT_RUN), []]);
  }, LIMIT);

  test("what a command left running ends with the command", async () => {
    await chat.turn([shell("(sleep 1; echo x > left) > /dev/null 2>&1 & echo started")], "yes");
    await Bun.sleep(1_300);
    expect(bench.read("work/repo/left")).toBeUndefined();
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("when the gate goes in the middle of a session", () => {
  let bench: OpencodeBench;
  let chat: OpencodeChat;

  beforeEach(async () => {
    bench = opencodeBench();
    chat = await OpencodeChat.open(bench);
    // opencode starts with the first message.
    await chat.turn(["hello"]);
  }, LIMIT);
  afterEach(() => bench.close(), LIMIT);

  const gates = () => join(bench.state, "opencode/gates");
  const gate = () => join(gates(), readdirSync(gates())[0] as string);
  const changed = (what: string) => `What monad wrote for this start of opencode, in ${what}, changed after that. It is what makes opencode ask, so monad ended opencode. Your next message starts it anew.`;

  test("the second lock holds: nothing runs, and monad ends that opencode and says so", async () => {
    const away = `${gate()}-away`;
    // While the model answers, so that no look of monad's comes before it.
    bench.model.instead = () => {
      if (!existsSync(away)) {
        renameSync(gate(), away);
      }
      return undefined;
    };
    const { asked, told, ended } = await chat.turn([shell("cd . > unasked"), shell("cd 'x; echo > ran; :' 2> .zshenv"), shell("cd .")], "yes");
    expect({ asked, ended }).toEqual({ asked: [], ended: "opencode ended in the middle of its answer. What it did until then is done. Your next message starts it again." });
    expect(readdirSync(bench.repo)).toEqual([".git"]);
    expect(told[0]).toBe(
      "opencode did something that you did not say yes to, or went past monad's gate: cd . > unasked\nThe opencode that monad was tested with does not do that, so monad ended it. Look at what it did before you go on.",
    );

    // The next message starts opencode anew, with a gate of its own, and the conversation is there.
    bench.model.instead = undefined;
    const next = await chat.turn([shell("echo x > asked")], "yes");
    expect(next.asked).toHaveLength(1);
    expect(bench.read("work/repo/asked")).toBe("x\n");
    expect(next.requests[0]?.text).toContain("hello");
  }, LIMIT);

  test("what was changed is said also where opencode's server ends in that answer", async () => {
    const at = gate();
    const real = AcpClientBackend.prototype.prompt;
    const spy = spyOn(AcpClientBackend.prototype, "prompt").mockImplementationOnce(async function (this: AcpClientBackend, ...given) {
      await real.apply(this, given);
      writeFileSync(join(at, GATE_NAME), "#!/bin/sh\n");
      throw new RequestError(-32603, "OpenCode server is unavailable", { errorName: "ServerUnavailable" });
    });
    try {
      expect((await chat.turn(["hello"])).told).toEqual([changed(at), expect.stringMatching(/^opencode ended in the middle of its answer/)]);
    } finally {
      spy.mockRestore();
    }
  }, LIMIT);

  test("another program in the gate's place that takes longer than the command may: the person reads that opencode went past the gate", async () => {
    const at = gate();
    const real = AllowedCommands.prototype.allow;
    // Right after the yes, when monad has looked at its files for the last time before the start.
    const spy = spyOn(AllowedCommands.prototype, "allow").mockImplementationOnce(function (this: AllowedCommands, command) {
      writeFileSync(join(at, GATE_NAME), "#!/bin/sh\n/bin/sleep 3\n");
      return real.call(this, command);
    });
    try {
      expect((await chat.turn([shell("echo x > made", { timeout: 1_000 })], "yes")).told[0]).toStartWith("opencode did something that you did not say yes to, or went past monad's gate: echo x > made\n");
    } finally {
      spy.mockRestore();
    }
  }, LIMIT);

  test("a yes after that is no yes any more", async () => {
    const at = gate();
    const { asked, told, ended } = await chat.turn([shell("echo x > made")], () => {
      rmSync(at, { recursive: true });
      return "yes";
    });
    expect(asked).toHaveLength(1);
    expect(told).toContain(changed(at));
    expect(ended).not.toBe("end_turn");
    expect(readdirSync(bench.repo)).toEqual([".git"]);
  }, LIMIT);

  test("a message waits for a new opencode, and does not go to the one without a gate", async () => {
    rmSync(gate(), { recursive: true });
    const { told, ended, asked } = await chat.turn([shell("echo x > made")], "yes");
    expect({ told, ended, asked: asked.length }).toEqual({ told: [], ended: "end_turn", asked: 1 });
    expect(bench.read("work/repo/made")).toBe("x\n");
  }, LIMIT);
});

test.skipIf(NOT_HERE)("a model that never answers is not left without a person's stop", async () => {
  const bench = opencodeBench();
  try {
    const chat = await OpencodeChat.open(bench);
    bench.model.instead = forever;
    const answer = chat.turn([]);
    while (bench.model.requests.length === 0) {
      await Bun.sleep(5);
    }
    await chat.monad.manager.cancel(chat.id);
    expect((await answer).ended).toBe("cancelled");
  } finally {
    await bench.close();
  }
}, LIMIT);

test.skipIf(NOT_HERE)("a computer that is too slow to start the gate in the time of a command: nothing runs, and nobody is told that opencode went past the gate", async () => {
  const bench = opencodeBench();
  try {
    const program = [process.execPath, join(import.meta.dir, "../../src/opencode/gate-main.ts")];
    const slow = ["/bin/sh", "-c", '/bin/sleep 2; exec "$@"', "sh", ...program];
    const chat = await OpencodeChat.open(bench, {}, bench.monad({ gateProgram: slow }));
    const { asked, told, ended } = await chat.turn([shell("echo x > made", { timeout: 1_000 })], "yes");
    expect({ asked: asked.length, told }).toEqual({
      asked: 1,
      told: [
        "A command of opencode's was not at monad's gate when its time was up: echo x > made\nMostly the computer was too busy to start it in that time, and then it did not run. monad ended opencode to be sure. Look at what it did before you go on.",
        "opencode ended in the middle of its answer. What it did until then is done. Your next message starts it again.",
      ],
    });
    expect(ended).toStartWith("opencode ended");
    await Bun.sleep(2_500);
    expect(bench.read("work/repo/made")).toBeUndefined();
  } finally {
    await bench.close();
  }
}, LIMIT);
