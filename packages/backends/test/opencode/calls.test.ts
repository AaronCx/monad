import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { questionCard } from "@aaroncx/engine";
import { changedPart, type Decision, OpencodeCalls } from "../../src/opencode/calls.ts";
import { filesOf } from "../../src/opencode/patch.ts";

/**
 * Decision record 0021: monad's own reading of opencode's questions, without opencode. The other files of this folder have the
 * pinned program, and these have what it does not send and another version could.
 */
describe.skipIf(process.platform === "win32")("the questions of opencode", () => {
  let root: string;
  let folder: string;
  let calls: OpencodeCalls;
  let count = 0;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-opencode-calls-")));
    folder = join(root, "repo");
    mkdirSync(folder);
    calls = new OpencodeCalls(folder);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const put = (path: string, text = "text\n") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  type Call = Partial<RequestPermissionRequest["toolCall"]>;
  /** A question as opencode asks it. */
  const question = (name: string, rawInput: unknown, more: Call = {}): RequestPermissionRequest => {
    count += 1;
    return {
      sessionId: "one",
      toolCall: { toolCallId: `call-${count}`, name, title: "its title", status: "pending", rawInput, locations: [], ...more },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    };
  };
  const diff = (path: string, newText: string, oldText: string | null = null) => ({ content: [{ type: "diff" as const, path: join(folder, path), oldText, newText }] });
  const shell = (input: object) => question("shell", { cwd: folder, ...input });
  const patch = (lines: string[], content: ReturnType<typeof diff>["content"]) => question("patch", { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") }, { content });
  /** The card that a person sees. */
  const cardOf = (decision: Decision) => {
    if (!("ask" in decision)) {
      throw new Error(JSON.stringify(decision));
    }
    return questionCard(decision.ask, folder).card;
  };
  /** What becomes of a question that a person said yes to after `meanwhile`: undefined where the yes counts. */
  const afterYes = (params: RequestPermissionRequest, meanwhile: () => void = () => {}): Decision | undefined => {
    const decision = calls.decide(params);
    if (!("ask" in decision)) {
      throw new Error(JSON.stringify(decision));
    }
    meanwhile();
    return calls.answered(params, decision);
  };
  const refusal = (decision: Decision): string => ("refuse" in decision ? decision.refuse : JSON.stringify(decision));
  const END = " So monad refused it, and that ended opencode's answer. Write a message to go on.";

  test("a command's card has the command, the folder where it runs and what a yes allows", () => {
    const decision = calls.decide(shell({ command: "npm test" }));
    expect(cardOf(decision)).toEqual({
      title: "npm test",
      tool: "exec_command",
      kind: "execute",
      command: "npm test",
      folder,
      reason: "opencode has no sandbox: with a yes this can do all that you can on this computer, the network included. It ends after 120 seconds at the latest.",
      choices: [
        { id: "once", name: "Allow once", kind: "allow_once" },
        { id: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    expect("runs" in decision && decision.runs).toEqual({ command: "npm test", folder, timeoutMs: 120_000 });
  });

  test("a command in another folder says the real one, and how long it may take", () => {
    mkdirSync(join(root, "outside"));
    symlinkSync(join(root, "outside"), join(folder, "link"));
    const decision = calls.decide(question("shell", { command: "ls", workdir: "link", timeout: 900_000 }));
    expect(cardOf(decision)).toMatchObject({ folder: join(root, "outside"), reason: expect.stringContaining("It ends after 600 seconds at the latest.") });
    expect("runs" in decision && decision.runs).toEqual({ command: "ls", folder: join(root, "outside"), timeoutMs: 600_000 });
  });

  test("a command that would go on alone is refused, and so is one whose folder is not clear", () => {
    expect(refusal(calls.decide(shell({ command: "npm start", background: true })))).toBe(
      `opencode wanted to run a command that goes on after its answer: npm start\nmonad runs none of those, because nobody would see what they do.${END}`,
    );
    expect(refusal(calls.decide(shell({ command: "npm start", timeout: 60 })))).toBe(
      `opencode wanted to run a command for 60 milliseconds at most: npm start\nIt would go on after that with nobody waiting for it.${END}`,
    );
    const elsewhere = `opencode asked for a command and named another folder than the one that it would run in: ls${END}`;
    expect(refusal(calls.decide(question("shell", { command: "ls", cwd: root })))).toBe(elsewhere);
    expect(refusal(calls.decide(question("shell", { command: "ls" })))).toBe(elsewhere);
    expect(refusal(calls.decide(shell({ command: "ls", workdir: root })))).toBe(elsewhere);
    // A folder that is not there is opencode's to say: it starts nothing then.
    expect("ask" in calls.decide(question("shell", { command: "ls", workdir: "nowhere" }))).toBe(true);
  });

  test("a call that has not exactly the fields that monad knows is refused, for every tool", () => {
    const right: Record<string, Record<string, unknown>> = {
      shell: { command: "ls", cwd: folder },
      write: { path: "a", content: "" },
      edit: { path: "a", oldString: "a", newString: "b" },
      patch: { patchText: "" },
      read: { path: "a" },
      glob: { pattern: "*" },
      grep: { pattern: "a" },
    };
    for (const [tool, input] of Object.entries(right)) {
      const strange = (given: unknown, fields: string) =>
        expect(refusal(calls.decide(question(tool, given)))).toBe(`opencode asked for its tool ${tool} in a form that monad does not know (${fields}).${END}`);
      const names = Object.keys(input).filter((name) => name !== "cwd");
      strange({ ...input, persistent: true }, "persistent");
      for (const name of names) {
        const { [name]: _gone, ...rest } = input;
        strange(rest, name);
        strange({ ...input, [name]: 1 }, name);
        strange({ ...input, [name]: null }, name);
      }
      // A call as a text in a text, one that is a list, and none.
      for (const given of [{ value: JSON.stringify(input) }, JSON.stringify(input), [input], undefined, null]) {
        expect(refusal(calls.decide(question(tool, given)))).toContain(`its tool ${tool} in a form that monad does not know`);
      }
    }
    for (const [tool, input] of [["read", { path: "a", limit: "20" }], ["edit", { ...right.edit, replaceAll: "yes" }], ["grep", { pattern: "a", path: ["/"] }]] as const) {
      expect(refusal(calls.decide(question(tool, input)))).toContain("in a form that monad does not know");
    }
  });

  test("a tool that monad does not know is refused, by each name that it could have", () => {
    for (const name of ["webfetch", "Bash", "bash", "execute", "subagent", "mcp_shell", "constructor", "toString", ""]) {
      expect(refusal(calls.decide(question(name, { command: "ls" })))).toBe(`opencode asked for a tool that monad does not know: ${JSON.stringify(name)}.${END}`);
    }
  });

  test("a path that means another place to opencode than its letters say is refused", () => {
    for (const path of ["~", "~/key", "~ada/key", "", "skill://a/b", "local:/etc/passwd", "gpu:~/a", "wrk_12:/a", "file:///etc/passwd"]) {
      for (const [tool, more] of [["read", {}], ["write", { content: "" }], ["glob", { pattern: "*" }], ["edit", { oldString: "a", newString: "b" }]] as const) {
        expect(refusal(calls.decide(question(tool, { path, ...more })))).toContain("monad cannot tell what it would open there");
      }
    }
    expect(refusal(calls.decide(question("shell", { command: "ls", workdir: "~" })))).toContain("monad cannot tell what it would open there");
  });

  test("a read, a search and a listing inside the session's folder pass, and outside they ask with the real place", () => {
    put("repo/a.txt");
    put("outside/key");
    symlinkSync(join(root, "outside"), join(folder, "link"));
    symlinkSync(join(root, "outside", "key"), join(folder, "file-link"));
    for (const [tool, input] of [["read", { path: "a.txt" }], ["read", { path: "." }], ["read", { path: "not-there" }], ["read", { path: join(folder, "a.txt"), offset: 1, limit: 2 }], ["glob", { pattern: "**" }], ["grep", { pattern: "x", path: "." }]] as const) {
      expect(calls.decide(question(tool, input))).toEqual({ pass: true });
    }
    expect(cardOf(calls.decide(question("read", { path: "../outside/key" })))).toMatchObject({
      title: `Read ${join(root, "outside/key")}`,
      tool: "read_file",
      command: '{\n  "path": "../outside/key"\n}',
      paths: [join(root, "outside/key")],
    });
    expect(cardOf(calls.decide(question("read", { path: "file-link" }))).title).toBe(`Read file-link -> ${join(root, "outside/key")}`);
    expect(cardOf(calls.decide(question("grep", { pattern: "x", path: "link" }))).title).toBe(`Search link for x (link -> ${join(root, "outside")})`);
    expect(cardOf(calls.decide(question("grep", { pattern: "x", path: "file-link" }))).tool).toBe("grep");
    expect(cardOf(calls.decide(question("glob", { pattern: "*", path: "/" }))).title).toBe("Search / for *");
    // Beside the folder, with its name at the front.
    put("repo-two/a.txt");
    expect("ask" in calls.decide(question("read", { path: "../repo-two/a.txt" }))).toBe(true);
  });

  test("an AGENTS.md on the way is on the card of the read, once", () => {
    for (const path of ["repo/AGENTS.md", "repo/lib/AGENTS.md", "repo/lib/deep/AGENTS.md", "repo/lib/deep/a.ts", "repo/other/b.ts"]) {
      put(path);
    }
    // The one of the session's folder itself is not among them: opencode leaves it out.
    expect(calls.decide(question("read", { path: "other/b.ts" }))).toEqual({ pass: true });
    const read = question("read", { path: "lib/deep/a.ts" });
    const decision = calls.decide(read);
    expect(cardOf(decision)).toMatchObject({ title: "Read lib/deep/a.ts", reason: "With a yes opencode also gives its model lib/deep/AGENTS.md and lib/AGENTS.md, as instructions that it follows." });
    expect("ask" in decision && calls.answered(read, decision)).toBeUndefined();
    calls.begin();
    expect(calls.decide(question("read", { path: "lib/deep/a.ts" }))).toEqual({ pass: true });
    // A folder brings its own, and the file itself is what the read is about.
    expect(calls.decide(question("read", { path: "lib" }))).toEqual({ pass: true });
    put("repo/lib/AGENTS.md", "other words");
    expect(cardOf(calls.decide(question("read", { path: "lib" }))).reason).toContain("lib/AGENTS.md");
    expect(calls.decide(question("read", { path: "lib/AGENTS.md" }))).toEqual({ pass: true });
  });

  test("an AGENTS.md that is a link to the outside stops the read, and one inside the folder is named", () => {
    put("outside/secret");
    put("repo/lib/a.ts");
    symlinkSync(join(root, "outside/secret"), join(folder, "lib/AGENTS.md"));
    const refused = `With this read of lib/a.ts opencode would also give its model lib/AGENTS.md, which is a link to a file outside the session's folder.${END}`;
    expect(refusal(calls.decide(question("read", { path: "lib/a.ts" })))).toBe(refused);
    // Also through a link to the folder, and for the folder itself.
    symlinkSync(join(folder, "lib"), join(folder, "way"));
    expect(refusal(calls.decide(question("read", { path: "way/a.ts" })))).toBe(refused);
    expect(refusal(calls.decide(question("read", { path: "lib" })))).toContain("which is a link to a file outside");
    // One that leads nowhere can lead somewhere a moment later, and one that nobody may read is no link.
    const unread = `With this read opencode would also give its model lib/AGENTS.md, which monad cannot read.${END}`;
    rmSync(join(folder, "lib/AGENTS.md"));
    symlinkSync(join(root, "nowhere"), join(folder, "lib/AGENTS.md"));
    expect(refusal(calls.decide(question("read", { path: "lib/a.ts" })))).toBe(unread);
    rmSync(join(folder, "lib/AGENTS.md"));
    put("repo/lib/AGENTS.md");
    chmodSync(join(folder, "lib/AGENTS.md"), 0);
    expect(refusal(calls.decide(question("read", { path: "lib/a.ts" })))).toBe(unread);
    rmSync(join(folder, "lib/AGENTS.md"));
    put("repo/RULES.md");
    symlinkSync("../RULES.md", join(folder, "lib/AGENTS.md"));
    expect(cardOf(calls.decide(question("read", { path: "lib/a.ts" }))).reason).toBe("With a yes opencode also gives its model RULES.md, as instructions that it follows.");
  });

  test("a read of a path outside brings no AGENTS.md, so its card names none and none stops it", () => {
    put("outside/CLAUDE.md");
    put("outside/a.ts");
    symlinkSync("CLAUDE.md", join(root, "outside/AGENTS.md"));
    expect(cardOf(calls.decide(question("read", { path: "../outside/a.ts" }))).reason).toBeUndefined();
    // Where a Mercurial repository is around the session's folder, all of it is opencode's project, and its files bring theirs.
    put("lib/AGENTS.md");
    put("lib/a.ts");
    mkdirSync(join(root, ".hg"));
    calls = new OpencodeCalls(folder);
    const reason = `With a yes opencode also gives its model ${join(root, "lib/AGENTS.md")}, as instructions that it follows.`;
    expect(cardOf(calls.decide(question("read", { path: "../lib/a.ts" }))).reason).toBe(reason);
    // Of two repositories the nearer one counts, and opencode finds no git.
    mkdirSync(join(folder, ".git"));
    calls = new OpencodeCalls(folder);
    expect(cardOf(calls.decide(question("read", { path: "../lib/a.ts" }))).reason).toBeUndefined();
  });

  test("a second question within one call is refused: opencode opens a file with nearly the same name then", () => {
    const read = question("read", { path: "it's.txt" });
    expect(calls.decide(read)).toEqual({ pass: true });
    expect(refusal(calls.decide(read))).toBe(`opencode asked for something else within one call, and did not say for what.${END}`);
    // A provider can give the same id to a call of its next answer.
    calls.begin();
    expect(calls.decide(read)).toEqual({ pass: true });
    calls.update({ sessionId: "one", update: { sessionUpdate: "tool_call_update", toolCallId: read.toolCall.toolCallId, status: "completed" } });
    expect(calls.decide(read)).toEqual({ pass: true });
  });

  test("a new file and a changed one are shown as they will be, against what the disk has now", () => {
    expect(cardOf(calls.decide(question("write", { path: "new.txt", content: "one\n" }, diff("new.txt", "one\n"))))).toMatchObject({
      title: "Add new.txt",
      tool: "write_file",
      kind: "edit",
      changes: [{ path: join(folder, "new.txt"), new: "one\n" }],
    });
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}\n`);
    put("repo/long.txt", lines.join(""));
    const after = lines.with(20, "changed\n").join("");
    // opencode's word for the old text does not count.
    const card = cardOf(calls.decide(question("edit", { path: "long.txt", oldString: "line 20", newString: "changed" }, diff("long.txt", after, "something else"))));
    const around = (middle: string) => [...lines.slice(17, 20), middle, ...lines.slice(21, 24)].join("");
    expect(card).toMatchObject({ title: "Change long.txt", tool: "edit_file", changes: [{ path: join(folder, "long.txt"), old: around("line 20\n"), new: around("changed\n"), part: true }] });
    expect(card.missing).toBeUndefined();
  });

  test("a change that shows not all of its file says so, and one that does says nothing", () => {
    const lines = Array.from({ length: 9 }, (_, index) => `${index}\n`);
    const isPart = (name: string, before: string | undefined, after: string): boolean | undefined => {
      if (before !== undefined) {
        put(`repo/${name}`, before);
      }
      return cardOf(calls.decide(question("write", { path: name, content: after }, diff(name, after)))).changes?.[0]?.part;
    };
    expect([
      isPart("new.txt", undefined, "x\n"),
      isPart("small.txt", "one\ntwo\n", "uno\ntwo\n"),
      isPart("empty.txt", "", "x\n"),
      isPart("all.txt", lines.join(""), "x\n"),
      isPart("end.txt", lines.join(""), [...lines, "9\n"].join("")),
      isPart("start.txt", lines.join(""), ["new\n", ...lines].join("")),
      // Written as it is: the card shows nothing of it, and the file is not empty.
      isPart("same.txt", lines.join(""), lines.join("")),
      isPart("still-empty.txt", "", ""),
    ]).toEqual([undefined, undefined, undefined, undefined, true, true, true, undefined]);
    // One that moves has the place where it goes, and one that goes is whole.
    put("repo/a.txt", lines.join(""));
    put("repo/b.txt", lines.join(""));
    const moved = lines.with(8, "x\n").join("");
    const card = cardOf(calls.decide(patch(["*** Update File: a.txt", "*** Move to: c.txt", "@@", "-8", "+x", "*** Delete File: b.txt"], [...diff("c.txt", moved).content, ...diff("b.txt", "").content])));
    expect(card.changes?.map(({ path, part }) => [path, part])).toEqual([[join(folder, "c.txt"), true], [join(folder, "b.txt"), undefined]]);
  });

  test("a change through a link says where it lands, and one outside cannot be allowed from a phone", () => {
    put("outside/key", "secret");
    symlinkSync(join(root, "outside"), join(folder, "link"));
    const card = cardOf(calls.decide(question("write", { path: "link/key", content: "mine" }, diff("link/key", "mine", "secret"))));
    expect(card.title).toBe(`Change link/key -> ${join(root, "outside/key")}`);
    expect(card.missing).toBe("what monad could not read: the text that link/key has now");
    expect(JSON.stringify(card)).not.toContain("secret");
  });

  test("a write or an edit whose change is not on the question is refused", () => {
    put("repo/a.txt");
    const edit = { path: "a.txt", oldString: "nope", newString: "x" };
    expect(refusal(calls.decide(question("edit", edit)))).toBe(
      `opencode asked for a change of a.txt and did not show it. Mostly the text that it wants to replace is not there, or is there more than once.${END}`,
    );
    const write = { path: "a.txt", content: "x" };
    const refused = `opencode asked to write a.txt and did not show what changes.${END}`;
    expect(refusal(calls.decide(question("write", write)))).toBe(refused);
    expect(refusal(calls.decide(question("write", write, diff("b.txt", "x"))))).toBe(refused);
    expect(refusal(calls.decide(question("write", write, { content: [...diff("a.txt", "x").content, ...diff("b.txt", "x").content] })))).toBe(refused);
    // A name with a line break, of which opencode shows nothing.
    expect(refusal(calls.decide(question("write", { path: "a\nb", content: "x" })))).toBe(`opencode asked to write "a\\nb" and did not show what changes.${END}`);
  });

  test("while nothing asks, an edit of which opencode shows nothing goes to monad's own yes, and its card names the file and says that this is missing", () => {
    let nothingAsks = true;
    calls = new OpencodeCalls(folder, () => nothingAsks);
    put("repo/a.txt");
    put("outside/key", "secret");
    symlinkSync(join(root, "outside"), join(folder, "link"));
    const edit = (path: string) => question("edit", { path, oldString: "nope", newString: "x" });
    const params = edit("a.txt");
    const card = cardOf(calls.decide(params));
    expect(card).toMatchObject({ title: "Change a.txt", tool: "edit_file", kind: "edit", missing: "what it changes" });
    expect([card.paths, card.changes]).toEqual([[join(folder, "a.txt")], undefined]);
    expect(cardOf(calls.decide(edit("link/key"))).title).toBe(`Change link/key -> ${join(root, "outside/key")}`);
    const elsewhere = () => {
      rmSync(join(folder, "link"));
      symlinkSync(folder, join(folder, "link"));
    };
    expect(afterYes(edit("link/key"), elsewhere)).toMatchObject({ places: [join(folder, "key")] });
    // The yes counts as long as nothing asks. Once somebody is to be asked, monad refuses it as ever.
    expect(afterYes(edit("a.txt"))).toBeUndefined();
    const refused = `opencode asked for a change of a.txt and did not show it. Mostly the text that it wants to replace is not there, or is there more than once.${END}`;
    const asksAgain = () => {
      nothingAsks = false;
    };
    expect(afterYes(edit("a.txt"), asksAgain)).toEqual({ refuse: refused });
    expect(refusal(calls.decide(edit("a.txt")))).toBe(refused);
    nothingAsks = true;
    // One that shows something else than it says, one that is written, and every other form that monad does not take, stay refused.
    const write = question("write", { path: "a.txt", content: "x" });
    const other = question("edit", { path: "a.txt", oldString: "text", newString: "x" }, diff("b.txt", "x"));
    const two = question("edit", { path: "a.txt", oldString: "text", newString: "x" }, { content: [...diff("a.txt", "x").content, ...diff("b.txt", "x").content] });
    for (const strange of [write, other, two, edit("~/key"), shell({ command: "ls", background: true }), question("edit", { path: "a.txt" }), patch(["*** Update File: a.txt", "@@", "-text", "+x"], [])]) {
      expect("refuse" in calls.decide(strange)).toBe(true);
    }
  });

  test("a file that changed while its question waited is asked about again, with what it has now", () => {
    put("repo/a.txt", "one\n");
    const write = () => question("write", { path: "a.txt", content: "mine\n" }, diff("a.txt", "mine\n", "one\n"));
    expect(afterYes(write())).toBeUndefined();
    const again = afterYes(write(), () => put("repo/a.txt", "somebody else's\n"));
    expect(again && cardOf(again).changes).toEqual([{ path: join(folder, "a.txt"), old: "somebody else's\n", new: "mine\n" }]);
    // And one that is there now, where there was none.
    const fresh = question("write", { path: "b.txt", content: "mine\n" }, diff("b.txt", "mine\n"));
    expect(afterYes(fresh, () => put("repo/b.txt", "somebody else's\n"))).toMatchObject({ ask: { toolCall: { title: "Change b.txt" } } });
  });

  test("a call whose place is another one than when it was asked about is asked about again, with where it leads now", () => {
    const leadTo = (place: string) => {
      rmSync(join(folder, "way"), { recursive: true, force: true });
      symlinkSync(join(root, place), join(folder, "way"));
    };
    for (const place of ["one", "two"]) {
      put(`${place}/note`);
      mkdirSync(join(root, place, "part"));
    }
    const all: Array<() => RequestPermissionRequest> = [
      () => question("read", { path: "way/note" }),
      () => question("grep", { pattern: "x", path: "way" }),
      () => question("glob", { pattern: "*", path: "way/part" }),
      () => question("shell", { command: "ls", workdir: "way" }),
      () => question("write", { path: "way/new", content: "x\n" }, diff("way/new", "x\n")),
      () => question("write", { path: "way/note", content: "x\n" }, diff("way/note", "x\n")),
      () => question("edit", { path: "way/note", oldString: "text", newString: "x" }, diff("way/note", "x\n")),
      () => patch(["*** Add File: way/new", "+x"], diff("way/new", "x\n").content),
      () => patch(["*** Update File: way/note", "*** Move to: moved", "@@", "-text", "+x"], diff("moved", "x\n").content),
    ];
    for (const each of all) {
      leadTo("one");
      expect(afterYes(each())).toBeUndefined();
      const again = afterYes(each(), () => leadTo("two"));
      expect(again && JSON.stringify(cardOf(again))).toContain(join(root, "two"));
    }
    // A folder that was not there when it was asked, and is a link to the outside now.
    const again = afterYes(question("write", { path: "sub/new", content: "x\n" }, diff("sub/new", "x\n")), () => symlinkSync(join(root, "one"), join(folder, "sub")));
    expect(again && cardOf(again).title).toBe(`Add sub/new -> ${join(root, "one/new")}`);
  });

  test("a patch is read by monad: every part is on the card in words, with its text", () => {
    put("repo/a.txt", "one\ntwo\n");
    put("repo/b.txt", "gone\n");
    put("repo/c.txt", "moves\n");
    const lines = ["*** Add File: new.txt", "+fresh", "*** Update File: a.txt", "@@", " one", "-two", "+zwei", "*** Delete File: b.txt", "*** Update File: c.txt", "*** Move to: d.txt", "@@", "-moves", "+moved"];
    const content = [...diff("new.txt", "fresh\n").content, ...diff("a.txt", "one\nzwei\n", "x").content, ...diff("b.txt", "", "x").content, ...diff("d.txt", "moved\n", "x").content];
    const card = cardOf(calls.decide(patch(lines, content)));
    expect(card).toMatchObject({
      title: "Add new.txt, Change a.txt, Delete b.txt and 1 more",
      tool: "apply_patch",
      kind: "edit",
      command: "Add new.txt\nChange a.txt\nDelete b.txt\nMove c.txt to d.txt",
      changes: [
        { path: join(folder, "new.txt"), new: "fresh\n" },
        { path: join(folder, "a.txt"), old: "one\ntwo\n", new: "one\nzwei\n" },
        { path: join(folder, "b.txt"), old: "gone\n", new: "" },
        { path: join(folder, "d.txt"), old: "moves\n", new: "moved\n" },
      ],
    });
    expect(card.missing).toBeUndefined();
  });

  test("a patch that hides something is refused", () => {
    put("repo/a.txt", "one\n");
    put("repo/b.txt", "two\n");
    const update = (path: string, to?: string) => [`*** Update File: ${path}`, ...(to === undefined ? [] : [`*** Move to: ${to}`]), "@@", "-one", "+uno"];
    const a = diff("a.txt", "uno\n", "one\n").content;
    const cases: Array<[string, RequestPermissionRequest]> = [
      ["puts a new file in the place of a.txt, which is there already", patch(["*** Add File: a.txt", "+new"], diff("a.txt", "new\n").content)],
      ["puts a moved file in the place of b.txt, which is there already", patch(update("a.txt", "b.txt"), diff("b.txt", "uno\n", "one\n").content)],
      ["names one file twice", patch([...update("a.txt"), ...update("a.txt")], [...a, ...a])],
      ["names one file twice", patch(["*** Add File: n", "+a", "*** Add File: N", "+b"], [...diff("n", "a\n").content, ...diff("N", "b\n").content])],
      ["names one file twice", patch([...update("a.txt", "c.txt"), ...update("b.txt", "c.txt")], [...diff("c.txt", "uno\n").content, ...diff("c.txt", "uno\n").content])],
      ["did not show all that it changes", patch([...update("a.txt"), ...update("b.txt")], a)],
      ["did not show all that it changes", patch(update("a.txt"), [])],
      ["did not show all that it changes", patch(update("a.txt"), diff("b.txt", "uno\n").content)],
      ["a patch that monad cannot read", patch(["*** Environment ID: other", ...update("a.txt")], a)],
      ["a patch that monad cannot read", question("patch", { patchText: "" })],
      ["monad cannot tell what it would open there", patch(["*** Add File: ~/x", "+a"], diff("~/x", "a\n").content)],
    ];
    for (const [why, each] of cases) {
      expect(refusal(calls.decide(each))).toContain(why);
    }
    // A link in the repository, by which one file has two names.
    symlinkSync("a.txt", join(folder, "also-a"));
    expect(refusal(calls.decide(patch([...update("a.txt"), ...update("also-a")], [...a, ...diff("also-a", "uno\n").content])))).toContain("names one file twice");
  });

  test("the log gets of a changed file what changed", () => {
    const lines = Array.from({ length: 1000 }, (_, index) => `line ${index}\n`);
    const update = { sessionUpdate: "tool_call_update" as const, toolCallId: "one", status: "completed" as const, ...diff("a.txt", lines.with(500, "new\n").join(""), lines.join("")) };
    const { content } = calls.update({ sessionId: "one", update }).update as { content: Array<{ oldText: string; newText: string }> };
    expect(content[0]?.oldText.split("\n")).toHaveLength(8);
    expect(content[0]?.newText).toContain("line 499\nnew\nline 501\n");
  });
});

test("the changed part of a text is what a person reads", () => {
  expect(changedPart("", "a\n")).toEqual({ before: "", after: "a\n" });
  expect(changedPart("a\n", "")).toEqual({ before: "a\n", after: "" });
  expect(changedPart("a\nb", "a\nb")).toEqual({ before: "", after: "" });
  expect(changedPart("a\na\n", "a\na\na\n")).toEqual({ before: "a\na\n", after: "a\na\na\n" });
  expect(changedPart("a\r\nb\n", "a\nb\n")).toEqual({ before: "a\r\nb\n", after: "a\nb\n" });
  const many = (count: number) => Array.from({ length: count }, (_, index) => `${index}\n`).join("");
  expect(changedPart(many(10), many(11))).toEqual({ before: "7\n8\n9\n", after: "7\n8\n9\n10\n" });
});

test("a patch is read to the letter, and anything else is none", () => {
  const read = (...lines: string[]) => filesOf(["*** Begin Patch", ...lines, "*** End Patch"].join("\n"));
  expect(read("*** Add File: a b.txt", "+x", "+", "*** Delete File: c", "*** Update File: d", "*** Move to: e", "@@ here", " x", "-y", "+z", "", "*** End of File")).toEqual([
    { kind: "add", path: "a b.txt" },
    { kind: "delete", path: "c" },
    { kind: "update", path: "d", to: "e" },
  ]);
  // What stands in a text is no header.
  expect(read("*** Add File: a", "+*** Delete File: b")).toEqual([{ kind: "add", path: "a" }]);
  expect(read("*** Update File: a", "@@", " *** Delete File: b", "+x")).toEqual([{ kind: "update", path: "a" }]);
  expect(filesOf("*** Begin Patch\r\n*** Delete File: a\r\n*** End Patch\r\n")).toEqual([{ kind: "delete", path: "a" }]);
  for (const lines of [
    [],
    ["+x"],
    ["*** Add File: a", "x"],
    ["*** Add File: ", "+x"],
    ["*** Add File:  a", "+x"],
    [" *** Add File: a", "+x"],
    ["*** Add File: a ", "+x"],
    ["*** Delete File: a", "x"],
    ["*** Delete File: a", ""],
    ["*** Update File: a", "@@", "-x", "*** Move to: b"],
    ["*** Add File: a", "*** Move to: b"],
    ["*** Update File: a", "*** Move to: ", "@@"],
    ["*** Rename File: a"],
  ]) {
    expect(read(...lines)).toBeUndefined();
  }
  expect(filesOf("cat <<'EOF'\n*** Begin Patch\n*** Delete File: a\n*** End Patch\nEOF")).toBeUndefined();
});
