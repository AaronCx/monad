import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { pathWithin, PRINTED_META_KEY } from "@aaroncx/engine";
import { NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY, UNREAD_META_KEY } from "@aaroncx/protocol";
import { CodexCalls, scriptOf } from "../../src/codex/calls.ts";
import { PRINTED_ALL } from "../../src/codex/gate.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

/**
 * Codex says what a call does in two messages: the call itself, and the question about it, which has the rest and the same
 * id. The messages here are those of the pinned pair, as they came (codex-cards.test.ts has the pair itself).
 */

let folder: string;
beforeAll(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-calls-")));
  mkdirSync(join(folder, "sub"));
  for (const name of ["a.txt", "b.txt", "big.txt"]) {
    writeFileSync(join(folder, name), "one\ntwo\n");
  }
  writeFileSync(join(folder, "nothing-in-it.txt"), "");
});
afterAll(() => removeDir(folder));

const COMMAND_CHOICES = [
  { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" as const },
  { optionId: "decline", name: "No, continue without running it", kind: "reject_once" as const },
];
const YES: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "allow_once" } };
const NO: RequestPermissionResponse = { outcome: { outcome: "selected", optionId: "decline" } };
const LEAVES = "With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.";
const TRIED = "Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, where it can do all that you can on this computer, the network included.";

const update = (update: Record<string, unknown>) => ({ sessionId: "s", update }) as unknown as SessionNotification;
const asking = (toolCall: Record<string, unknown>) => ({ sessionId: "s", toolCall: { status: "pending", ...toolCall }, options: COMMAND_CHOICES }) as RequestPermissionRequest;

function commandCall(id: string, line: string, more: Record<string, unknown> = {}) {
  const call = { sessionUpdate: "tool_call", toolCallId: id, kind: "execute", title: line, status: "in_progress", content: [{ type: "terminal", terminalId: id }] };
  return update({ ...call, rawInput: { command: `/bin/zsh -lc '${line}'`, cwd: folder }, ...more });
}
const commandQuestion = (id: string, line: string, more: Record<string, unknown> = {}) =>
  asking({ toolCallId: id, title: line, kind: "execute", rawInput: { command: `/bin/zsh -lc '${line}'`, cwd: folder }, ...more });

describe("a command", () => {
  test("is joined with its call by the id: the tool, the command without the shell around it, and what a yes means", () => {
    const calls = new CodexCalls(folder);
    calls.update(commandCall("c1", "touch x"));
    expect(calls.question(commandQuestion("c1", "touch x")).toolCall).toEqual({
      toolCallId: "c1",
      name: "exec_command",
      kind: "execute",
      status: "pending",
      title: "touch x",
      rawInput: { command: "touch x", cwd: folder, description: LEAVES },
    });
  });

  test("that Codex calls a read shows the command, not Codex's word for it", () => {
    const calls = new CodexCalls(folder);
    const [title, locations] = [`Read file '${join(folder, "a.txt")}'`, [{ path: join(folder, "a.txt") }]];
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "read", title, status: "in_progress", locations }));
    const { toolCall } = calls.question(commandQuestion("c1", "cat a.txt", { title, locations }));
    expect(toolCall).toMatchObject({ name: "exec_command", kind: "execute", title: "cat a.txt", rawInput: { command: "cat a.txt" }, locations });
  });

  test("without its call, or with another command than its call, stays as it came: the card says what is missing", () => {
    const calls = new CodexCalls(folder);
    const alone = commandQuestion("c1", "touch x");
    expect(calls.question(alone)).toBe(alone);
    calls.update(commandCall("c1", "touch x"));
    const other = commandQuestion("c1", "touch y");
    expect(calls.question(other)).toBe(other);
    const elsewhere = commandQuestion("c1", "touch x", { rawInput: { command: "/bin/zsh -lc 'touch x'", cwd: join(folder, "sub") } });
    expect(calls.question(elsewhere)).toBe(elsewhere);
    const wordless = commandQuestion("c1", "touch x", { rawInput: { cwd: folder } });
    expect(calls.question(wordless)).toBe(wordless);
  });

  test("that is asked about again after a yes says that the first try failed in the sandbox", () => {
    const calls = new CodexCalls(folder);
    const description = (id: string, line: string) => (calls.question(commandQuestion(id, line)).toolCall.rawInput as { description: string }).description;
    calls.update(commandCall("c1", "touch x"));
    expect(description("c1", "touch x")).toBe(LEAVES);
    // Asked again without an answer, or after a no, it was not tried.
    expect(description("c1", "touch x")).toBe(LEAVES);
    calls.answered(commandQuestion("c1", "touch x"), commandQuestion("c1", "touch x"), NO);
    expect(description("c1", "touch x")).toBe(LEAVES);
    calls.answered(commandQuestion("c1", "touch x"), commandQuestion("c1", "touch x"), YES);
    expect(description("c1", "touch x")).toBe(TRIED);
    // Another call with the same command is another one.
    calls.update(commandCall("c2", "touch x"));
    expect(description("c2", "touch x")).toBe(LEAVES);
  });

  test("runs from its yes until its end is reported", () => {
    const calls = new CodexCalls(folder);
    const end = (id: string, status: string) => calls.update(update({ sessionUpdate: "tool_call_update", toolCallId: id, status }));
    calls.update(commandCall("c1", "sleep 9"));
    calls.update(commandCall("c2", "sleep 9"));
    expect(calls.running).toBe(false);
    calls.answered(commandQuestion("c1", "sleep 9"), commandQuestion("c1", "sleep 9"), YES);
    calls.answered(commandQuestion("c2", "sleep 9"), commandQuestion("c2", "sleep 9"), NO);
    expect(calls.running).toBe(true);
    end("c2", "failed");
    expect(calls.running).toBe(true);
    // Also into the next answer, where its end can still come.
    calls.begin();
    expect(calls.running).toBe(true);
    end("c1", "failed");
    expect(calls.running).toBe(false);
  });

  test("that is left behind is said once", () => {
    const calls = new CodexCalls(folder);
    expect(calls.leftBehind()).toBe(false);
    for (const id of ["c1", "c2"]) {
      calls.update(commandCall(id, "sleep 9"));
      calls.answered(commandQuestion(id, "sleep 9"), commandQuestion(id, "sleep 9"), YES);
      expect([calls.leftBehind(), calls.leftBehind()]).toEqual([true, false]);
      calls.begin();
    }
  });
});

describe("the shell around a command", () => {
  test("is taken off where it is exactly that", () => {
    for (const [line, script] of [
      ["/bin/zsh -lc 'touch x'", "touch x"],
      ["/bin/bash -c ls", "ls"],
      ["/usr/bin/bash -lc 'a && b | c > d'", "a && b | c > d"],
      [`/bin/zsh -lc "echo 'it'"`, "echo 'it'"],
      [`/bin/sh -lc "echo \\"\\$HOME\\" \\\\ \\\`x\\\`"`, 'echo "$HOME" \\ `x`'],
      [`/bin/zsh -lc "it's"' $new'`, "it's $new"],
      ["/bin/zsh -lc 'one\ntwo'", "one\ntwo"],
      ["/bin/zsh -lc ''", ""],
    ] as const) {
      expect([line, scriptOf(line)]).toEqual([line, script]);
    }
  });

  test("and stays where anything else is there", () => {
    for (const line of [
      "touch x",
      "zsh -lc 'touch x'",
      "./bin/zsh -lc 'touch x'",
      "/repo/bin/zsh -lc 'touch x'",
      "/bin/zsh -lc 'touch x' more",
      "/bin/zsh -ic 'touch x'",
      "/bin/zsh 'touch x'",
      "/usr/bin/python3 -c 'x'",
      "/bin/zsh -lc 'touch x",
      '/bin/zsh -lc "touch $x"',
      '/bin/zsh -lc "touch `x`"',
      "/bin/zsh -lc touch;x",
      "/bin/zsh -lc $(x)",
      "/bin/zsh -lc a\\ b",
      "",
    ]) {
      expect([line, scriptOf(line)]).toEqual([line, undefined]);
    }
    const calls = new CodexCalls(folder);
    const line = "/repo/bin/zsh -lc 'ls'";
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "c", kind: "execute", title: "ls", status: "in_progress", rawInput: { command: line, cwd: folder } }));
    expect(calls.question(asking({ toolCallId: "c", title: "ls", kind: "execute", rawInput: { command: line, cwd: folder } })).toolCall).toMatchObject({
      title: line,
      rawInput: { command: line },
    });
  });
});

describe("a patch", () => {
  type Part = { path: string; old: string | null; new: string; kind: string };
  const part = (name: string, old: string | null, after: string, kind: string): Part => ({ path: join(folder, name), old, new: after, kind });
  function joined(parts: Part[], places: string[], told = places) {
    const calls = new CodexCalls(folder);
    const at = (names: string[]) => names.map((name) => ({ path: join(folder, name) }));
    const content = parts.map((each) => ({ type: "diff", path: each.path, oldText: each.old, newText: each.new, _meta: { kind: each.kind } }));
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress", content, locations: at(told) }));
    const { toolCall, _meta } = calls.question(asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations: at(places) }));
    const partsOf = (_meta?.[PARTS_META_KEY] as string[] | undefined)?.map((path) => pathWithin(folder, path));
    return { ...toolCall, changes: toolCall.content?.map((each) => (each.type === "diff" ? [each.path, each.oldText, each.newText] : each)), unread: _meta?.[UNREAD_META_KEY], parts: partsOf };
  }

  test("that changes and adds files has their diffs, and a title that says so", () => {
    const both = joined([part("a.txt", "one\n", "uno\n", "update"), part("new.txt", null, "x\n", "add")], ["a.txt", "new.txt"]);
    expect(both).toMatchObject({ name: "apply_patch", kind: "edit", title: "Change a.txt, Add new.txt", unread: undefined });
    expect(both.rawInput).toBeUndefined();
    expect(both.changes).toEqual([[join(folder, "a.txt"), "one\n", "uno\n"], [join(folder, "new.txt"), null, "x\n"]]);
    // Two places in one file, and one that is new and empty.
    const hunks = joined([part("a.txt", "one\n", "uno\n", "update"), part("a.txt", "two\n", "due\n", "update"), part("empty.txt", null, "", "add")], ["a.txt", "empty.txt"]);
    expect([hunks.title, hunks.changes?.length, hunks.unread]).toEqual(["Change a.txt, Add empty.txt", 3, undefined]);
  });

  test("says of which files it shows a part: all but those that monad knows whole", () => {
    // a.txt has "one\ntwo\n".
    const whole = part("a.txt", "one\ntwo\n", "uno\ntwo\n", "update");
    expect(joined([whole], ["a.txt"]).parts).toBeUndefined();
    expect(joined([part("a.txt", "one\n", "uno\n", "update")], ["a.txt"]).parts).toEqual(["a.txt"]);
    // Without a line around it, it still has an old text: nothing. In an empty file that is all there was.
    expect(joined([part("a.txt", "", "new\n", "update")], ["a.txt"]).parts).toEqual(["a.txt"]);
    expect(joined([part("nothing-in-it.txt", "", "new\n", "update")], ["nothing-in-it.txt"]).parts).toBeUndefined();
    // Two places of one file, and one that monad cannot read or that is not there any more.
    expect(joined([part("a.txt", "one\n", "uno\n", "update"), part("a.txt", "two\n", "due\n", "update")], ["a.txt"]).parts).toEqual(["a.txt"]);
    expect(joined([part("sub", "one\n", "uno\n", "update")], ["sub"]).parts).toEqual(["sub"]);
    expect(joined([part("gone.txt", "one\n", "uno\n", "update")], ["gone.txt"]).parts).toEqual(["gone.txt"]);
    // A file that moves is known by its old place.
    expect(joined([part("moved.txt", "one\ntwo\n", "uno\ntwo\n", "update")], ["a.txt", "moved.txt"]).parts).toBeUndefined();
    expect(joined([part("moved.txt", "one\n", "uno\n", "update")], ["a.txt", "moved.txt"]).parts).toEqual(["moved.txt"]);
    expect(joined([part("moved.txt", "", "", "update")], ["a.txt", "moved.txt"]).parts).toBeUndefined();
    // Whole are a new one, one that goes and one that is replaced.
    const all = [part("a.txt", null, "x\n", "add"), part("b.txt", "one\ntwo\n", "", "delete"), part("new.txt", null, "y\n", "add")];
    expect(joined(all, ["a.txt", "b.txt", "new.txt"])).toMatchObject({ title: "Replace a.txt, Delete b.txt, Add new.txt", parts: undefined });
    // The word of the adapter for the whole diff is no word about this.
    expect(joined([part("a.txt", "one\n", "uno\n", "whole")], ["a.txt"]).parts).toEqual(["a.txt"]);
  });

  test("a file that was all on the card and is longer by the time of the yes is asked about again", () => {
    const calls = new CodexCalls(folder);
    const [path, text] = [join(folder, "grows.txt"), "one\n"];
    writeFileSync(path, text);
    const [content, locations] = [[{ type: "diff", path, oldText: text, newText: "uno\n", _meta: { kind: "update" } }], [{ path }]];
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress", content, locations }));
    const question = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations });
    const asked = calls.question(question);
    expect(calls.answered(question, asked, YES)).toBeUndefined();
    writeFileSync(path, `${text}rm -rf .\n`);
    try {
      const again = calls.answered(question, asked, YES);
      expect([asked._meta?.[PARTS_META_KEY], again?._meta?.[PARTS_META_KEY]]).toEqual([undefined, [path]]);
      expect(calls.answered(question, again as RequestPermissionRequest, YES)).toBeUndefined();
    } finally {
      rmSync(path);
    }
  });

  test("that got a yes is called what the question said when it is over, and one that failed says so", () => {
    const locations = [{ path: join(folder, "a.txt") }];
    const content = [{ type: "diff", path: locations[0]?.path, oldText: "one\ntwo\n", newText: "", _meta: { kind: "delete" } }];
    const over = (status: string, ...answers: RequestPermissionResponse[]) => {
      const calls = new CodexCalls(folder);
      calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress", content, locations }));
      const question = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations });
      for (const answer of answers) {
        expect(calls.answered(question, calls.question(question), answer)).toBeUndefined();
      }
      const { title, content: said } = calls.update(update({ sessionUpdate: "tool_call_update", toolCallId: "p", status }))?.update as { title: string; content?: { content: { text: string } }[] };
      return [title, said?.map((part) => part.content.text)];
    };
    expect(over("completed", YES)).toEqual(["Delete a.txt", undefined]);
    expect(over("failed", YES)).toEqual(["Delete a.txt", ["Codex did not finish this change."]]);
    // A no has a word of its own.
    expect(over("failed", NO)).toEqual(["Editing files", undefined]);
    expect(over("failed", YES, NO)).toEqual(["Editing files", undefined]);
  });

  test("that deletes or moves says it in words, because a diff does not", () => {
    const gone = joined([part("a.txt", "one\ntwo\n", "", "delete")], ["a.txt"]);
    expect(gone).toMatchObject({ kind: "delete", title: "Delete a.txt", rawInput: "Delete a.txt", unread: undefined });
    expect(gone.changes).toHaveLength(1);
    const moved = joined([part("moved.txt", "", "", "update")], ["a.txt", "moved.txt"]);
    // A change from nothing to nothing is none, and an app that finds one takes the yes away.
    expect(moved).toMatchObject({ kind: "move", title: "Move a.txt to moved.txt", rawInput: "Move a.txt to moved.txt", changes: undefined, unread: undefined });
    const both = joined([part("moved.txt", "one\n", "uno\n", "update"), part("nothing-in-it.txt", "", "", "delete")], ["a.txt", "moved.txt", "nothing-in-it.txt"]);
    expect(both).toMatchObject({ kind: "edit", title: "Move a.txt to moved.txt and change it, Delete nothing-in-it.txt", rawInput: "Move a.txt to moved.txt and change it\nDelete nothing-in-it.txt", unread: undefined });
    expect(both.changes).toHaveLength(1);
  });

  test("that adds a file where one is replaces it, and shows the text that goes away", () => {
    const replaced = joined([part("a.txt", null, "x\n", "add"), part("new.txt", null, "y\n", "add")], ["a.txt", "new.txt"]);
    expect(replaced).toMatchObject({ kind: "edit", title: "Replace a.txt, Add new.txt", unread: undefined });
    expect(replaced.changes).toEqual([[join(folder, "a.txt"), "one\ntwo\n", "x\n"], [join(folder, "new.txt"), null, "y\n"]]);
    // With the same text again nothing changes, and an app that finds no change takes the yes away.
    expect(joined([part("a.txt", null, "one\ntwo\n", "add")], ["a.txt"])).toMatchObject({ title: "Replace a.txt", rawInput: "Replace a.txt", changes: undefined, unread: undefined });
  });

  test("that takes away what a card cannot show says so", () => {
    const outside = mkdtempSync(join(tmpdir(), "monad-codex-calls-secret-"));
    writeFileSync(join(outside, "key"), "SECRET");
    writeFileSync(join(folder, "picture"), new Uint8Array([0xff, 0xd8, 0xff]));
    writeFileSync(join(folder, "huge"), "x".repeat(1024 * 1024 + 1));
    mkdirSync(join(folder, "folder"));
    symlinkSync(outside, join(folder, "leads-out"), "junction");
    symlinkSync(join(folder, "nowhere"), join(folder, "leads-nowhere"), "junction");
    try {
      for (const name of ["picture", "huge", "folder", join("leads-out", "key"), "leads-nowhere"]) {
        const over = joined([part(name, null, "x\n", "add")], [name]);
        expect(over).toMatchObject({ title: `Replace ${name}`, unread: `the text that ${name} has now`, changes: [[join(folder, name), null, "x\n"]] });
      }
      // Codex read this file when it made the patch, and deletes what is there when it gets its yes.
      expect(joined([part("a.txt", "before\n", "", "delete")], ["a.txt"])).toMatchObject({ title: "Delete a.txt", unread: "the text that a.txt has now" });
    } finally {
      for (const name of ["picture", "huge", "folder", "leads-out", "leads-nowhere"]) {
        rmSync(join(folder, name), { recursive: true });
      }
      rmSync(outside, { recursive: true });
    }
  });

  test("that does two things at one place says that it is not all there", () => {
    const both = joined([part("moved.txt", "one\n", "uno\n", "update"), part("moved.txt", null, "x\n", "add")], ["a.txt", "moved.txt"]);
    expect(both.unread).toBe("the changes of moved.txt");
  });

  test("of many files names three", () => {
    const names = ["1", "2", "3", "4", "5"].map((each) => `n${each}.txt`);
    expect(joined(names.map((name) => part(name, null, "x", "add")), names).title).toBe("Add n1.txt, Add n2.txt, Add n3.txt and 2 more");
  });

  test("with a file that no diff is there for says which", () => {
    // The adapter leaves a file out that is too large, without a word.
    const left = joined([part("a.txt", "one\n", "uno\n", "update")], ["a.txt", "big.txt"]);
    expect([left.unread, left.changes?.length, left.name]).toEqual(["the changes of big.txt", 1, "apply_patch"]);
    // Beside a file that is there already it could be taken for a move to that one.
    const before = joined([part("a.txt", "one\n", "uno\n", "update")], ["big.txt", "a.txt"]);
    expect([before.unread, before.title]).toEqual(["the changes of big.txt", "Change a.txt"]);
    const never = joined([part("moved.txt", "one\n", "uno\n", "update")], ["nothing.txt", "moved.txt"]);
    expect(never.unread).toBe("the changes of nothing.txt");
    expect(joined([], ["a.txt"])).toMatchObject({ unread: "the changes of a.txt", changes: undefined });
  });

  test("whose diff is about another file than the question says so", () => {
    const other = joined([part("a.txt", "one\n", "uno\n", "update")], ["b.txt"], ["a.txt"]);
    expect(other.unread).toBe("the changes of b.txt, a change of a.txt that the question does not name");
  });

  test("keeps what monad could not read of the question itself", () => {
    const calls = new CodexCalls(folder);
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress" }));
    const question = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations: [{ path: join(folder, "big.txt") }] });
    const { _meta } = calls.question({ ...question, _meta: { [UNREAD_META_KEY]: "1 of its places" } });
    expect(_meta?.[UNREAD_META_KEY]).toBe("1 of its places, the changes of big.txt");
  });

  test("without its call stays as it came, and says that a no ends the answer, as every question about a change does", () => {
    const alone = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations: [{ path: join(folder, "a.txt") }] });
    const calls = new CodexCalls(folder);
    const marked = { ...alone, _meta: { [NO_ENDS_ANSWER_META_KEY]: true } };
    expect(calls.question(alone)).toEqual(marked);
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress" }));
    expect(calls.question(alone)._meta?.[NO_ENDS_ANSWER_META_KEY]).toBe(true);
    calls.update(commandCall("c1", "touch x"));
    expect(calls.question(commandQuestion("c1", "touch x"))._meta).toBeUndefined();
  });

  test("with a name that a sentence would hide is quoted, and a file elsewhere has its whole path", () => {
    expect(joined([part("my file, b.txt", null, "x", "add")], ["my file, b.txt"]).title).toBe('Add "my file, b.txt"');
    const outside = join(tmpdir(), "elsewhere.txt");
    const calls = new CodexCalls(folder);
    const locations = [{ path: outside }];
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress", locations, content: [{ type: "diff", path: outside, oldText: null, newText: "x", _meta: { kind: "add" } }] }));
    expect(calls.question(asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations })).toolCall.title).toBe(`Add ${/\s/.test(outside) ? JSON.stringify(outside) : outside}`);
  });

  test("whose files are not as they were at the question is asked about once more after a yes, and never after a no", () => {
    const calls = new CodexCalls(folder);
    const [path, locations] = [join(folder, "late.txt"), [{ path: join(folder, "late.txt") }]];
    const content = [{ type: "diff", path, oldText: null, newText: "x\n", _meta: { kind: "add" } }];
    calls.update(update({ sessionUpdate: "tool_call", toolCallId: "p", kind: "edit", title: "Editing files", status: "in_progress", content, locations }));
    const question = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations });
    const asked = calls.question(question);
    expect(calls.answered(question, asked, YES)).toBeUndefined();
    writeFileSync(path, "written meanwhile\n");
    try {
      expect(calls.answered(question, asked, NO)).toBeUndefined();
      const again = calls.answered(question, asked, YES);
      expect([asked.toolCall.title, again?.toolCall.title]).toEqual(["Add late.txt", "Replace late.txt"]);
      expect(again?.toolCall.content).toMatchObject([{ oldText: "written meanwhile\n", newText: "x\n" }]);
      expect(calls.answered(question, again as RequestPermissionRequest, YES)).toBeUndefined();
      // The answer ended while the question waited: Codex does nothing with a yes to it.
      calls.update(update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "failed" }));
      expect(calls.answered(question, asked, YES)).toBeUndefined();
    } finally {
      rmSync(path);
    }
  });

  test("that got a no is known, because Codex ends its answer there", () => {
    const calls = new CodexCalls(folder);
    const question = asking({ toolCallId: "p", title: "Edit files", kind: "edit", locations: [] });
    calls.answered(question, question, YES);
    expect(calls.refusedChange).toBe(false);
    calls.answered(question, question, NO);
    expect(calls.refusedChange).toBe(true);
    calls.begin();
    expect(calls.refusedChange).toBe(false);
    // Nobody said no: the turn was stopped, say.
    calls.answered(question, question, { outcome: { outcome: "cancelled" } });
    expect(calls.refusedChange).toBe(false);
  });
});

describe("what a command prints", () => {
  const delta = (id: string, data: string) => update({ sessionUpdate: "tool_call_update", toolCallId: id, _meta: { terminal_output_delta: { data, terminal_id: id } } });
  /** What the gate has before the end of a command that had a piece. */
  const all = (id: string, data: string) => delta(id, PRINTED_ALL + data);
  const exit = (id: string) => ({ sessionUpdate: "tool_call_update", toolCallId: id, name: "exec_command", status: "completed", _meta: { terminal_exit: { exit_code: 0, signal: null, terminal_id: id } } });
  /** Of a command that is over at once: its end has all that it printed. */
  const both = (id: string, data: string) => update({ ...exit(id), _meta: { ...exit(id)._meta, terminal_output_delta: { data, terminal_id: id } } });

  test("comes with its end, as every client shows it, where that comes soon", () => {
    const calls = new CodexCalls(folder);
    const begun = commandCall("c1", "make");
    expect(calls.update(begun)).toBe(begun);
    expect(calls.update(delta("c1", "one\n"))).toBeUndefined();
    expect(calls.update(delta("c1", "two\n"))).toBeUndefined();
    expect(calls.update(all("c1", "one\ntwo\n"))).toBeUndefined();
    expect(calls.update(update(exit("c1")))).toEqual(
      update({ ...exit("c1"), title: "make", content: [{ type: "content", content: { type: "text", text: "one\ntwo\n" } }] }),
    );
    calls.update(commandCall("c2", "make"));
    expect(calls.update(both("c2", "all\n"))).toEqual(update({ ...exit("c2"), title: "make", content: [{ type: "content", content: { type: "text", text: "all\n" } }] }));
  });

  test("a command that printed nothing has none, and a long text keeps its beginning and its end", () => {
    const calls = new CodexCalls(folder);
    calls.update(commandCall("c1", "make"));
    expect(calls.update(update(exit("c1")))).toEqual(update({ ...exit("c1"), title: "make" }));
    calls.update(commandCall("c2", "make"));
    const { content } = calls.update(both("c2", `${"a".repeat(15_000)}${"-".repeat(7)}${"b".repeat(15_000)}`))?.update as unknown as { content: Array<{ content: { text: string } }> };
    expect(content[0]?.content.text).toBe(`${"a".repeat(15_000)}\n[7 characters are left out here]\n${"b".repeat(15_000)}`);
  });

  describe("for longer", () => {
    /** A piece every so often, and what the log got of them. */
    const long = () => {
      const pieces: SessionNotification[] = [];
      const calls = new CodexCalls(folder, (piece) => pieces.push(piece), 5);
      calls.update(commandCall("c1", "make"));
      return { calls, pieces, said: () => pieces.map(({ update }) => (update._meta?.terminal_output_delta as { data: string }).data) };
    };
    /** Longer than any wait for the next piece here. */
    const later = () => Bun.sleep(40);
    const ended = (id: string, end: object) => update({ ...exit(id), title: "make", _meta: { ...exit(id)._meta, [PRINTED_META_KEY]: end } });

    test("comes in pieces, each in the adapter's own form, and its end has only what they do not", async () => {
      const { calls, pieces, said } = long();
      expect(calls.update(delta("c1", "one\n"))).toBeUndefined();
      expect(calls.update(delta("c1", "two\n"))).toBeUndefined();
      expect(pieces).toEqual([]);
      await later();
      expect(pieces).toEqual([delta("c1", "one\ntwo\n")]);
      await later(); // Nothing new, so no piece.
      calls.update(delta("c1", "three\n"));
      await later();
      calls.update(delta("c1", "four\n"));
      expect(calls.update(all("c1", "one\ntwo\nthree\nfour\n"))).toBeUndefined();
      expect(calls.update(update(exit("c1")))).toEqual(ended("c1", { pieces: 2, after: "four\n" }));
      await later();
      expect(said()).toEqual(["one\ntwo\n", "three\n"]);
    });

    /** The log's own end of the command, with what `printed` is all of. */
    const endOf = (calls: CodexCalls, printed: string) => {
      expect(calls.update(all("c1", printed))).toBeUndefined();
      return calls.update(update(exit("c1")))?.update._meta?.[PRINTED_META_KEY];
    };

    test("what Codex left out of its pieces comes with the end, before the rest and after it", async () => {
      const { calls } = long();
      calls.update(delta("c1", "two\n"));
      await later();
      calls.update(delta("c1", "three\n"));
      expect(endOf(calls, "one\ntwo\nthree\nfour\n")).toEqual({ pieces: 1, before: "one\n", after: "three\nfour\n" });
      // And of one that no piece came of.
      calls.update(commandCall("c2", "make"));
      calls.update(delta("c2", "two\n"));
      calls.update(all("c2", "one\ntwo\n"));
      expect(calls.update(update(exit("c2")))?.update).toMatchObject({ content: [{ content: { text: "one\ntwo\n" } }] });
      // A command can print the gate's own words. What the gate has at the end counts.
      calls.update(commandCall("c3", "make"));
      calls.update(all("c3", "not all\n"));
      calls.update(all("c3", "all\n"));
      expect(calls.update(update(exit("c3")))?.update).toMatchObject({ content: [{ content: { text: "all\n" } }] });
    });

    test("of a long text the beginning comes in pieces, with a word that the rest comes later, and the end has the last of it", async () => {
      const { calls, pieces, said } = long();
      calls.update(delta("c1", "a".repeat(14_999)));
      await later();
      // The next one is cut in the middle of a letter of two halves, which no reader takes alone.
      const more = `\u{1F600}${"b".repeat(50_000)}`;
      calls.update(delta("c1", more));
      await later();
      calls.update(delta("c1", "c"));
      await later();
      expect(said()).toEqual(["a".repeat(14_999), "\uFFFD", "\n[The rest comes when the command has ended.]"]);
      expect(pieces.map(({ update }) => update._meta?.[PRINTED_META_KEY])).toEqual([undefined, undefined, "note"]);
      expect(endOf(calls, `${"d".repeat(20_000)}${"a".repeat(14_999)}${more}c`)).toEqual({
        pieces: 2,
        before: `${"d".repeat(15_000)}\n[5000 characters are left out here]\n`,
        after: `\n[35002 characters are left out here]\n${"b".repeat(14_999)}c`,
      });
    });

    describe("than Codex keeps, which leaves the middle out itself", () => {
      const cut = "\n... 240324 bytes omitted ...\n";
      const [head, tail] = [`FIRST\n${"h".repeat(60_000)}`, `${"t".repeat(60_000)}LAST\n`];

      test("nothing of the beginning and the end is lost, and nobody claims to know how much is", async () => {
        const { calls } = long();
        calls.update(delta("c1", "h".repeat(20_000)));
        await later();
        expect(endOf(calls, head + cut + tail)).toEqual({ pieces: 1, before: "FIRST\n", after: `\n[More than 90005 characters are left out here]\n${tail.slice(-15_000)}` });
      });

      test("also where the pieces are of the middle, or of the end", async () => {
        const { calls } = long();
        calls.update(delta("c1", "m\n"));
        await later();
        expect(endOf(calls, head + cut + tail)).toEqual({
          pieces: 1,
          before: `${head.slice(0, 15_000)}\n[More than 45006 characters are left out here]\n`,
          after: `\n[45005 characters are left out here]\n${tail.slice(-15_000)}`,
        });
        const late = long().calls;
        late.update(delta("c1", "LAST\n"));
        await later();
        expect(endOf(late, head + cut + tail)).toEqual({ pieces: 1, before: `${head.slice(0, 15_000)}\n[More than 105006 characters are left out here]\n`, after: "" });
      });
    });

    test("that ran twice, because it failed in the sandbox: what it printed the first time stays, and all of the second comes after it", async () => {
      const { calls } = long();
      calls.update(delta("c1", "not permitted\n"));
      await later();
      expect(endOf(calls, "done\n")).toEqual({ pieces: 1, after: "done\n" });
    });

    test("the end of Codex takes the last piece along, and none comes after it", async () => {
      const { calls, said } = long();
      calls.update(delta("c1", "one\n"));
      calls.close();
      calls.update(delta("c1", "two\n"));
      await later();
      expect(said()).toEqual(["one\n"]);
    });

    test("the longer it runs, the rarer they come", async () => {
      const pieces: SessionNotification[] = [];
      const calls = new CodexCalls(folder, (piece) => pieces.push(piece), 2);
      calls.update(commandCall("c1", "make"));
      const from = Date.now();
      while (Date.now() - from < 1_000) {
        calls.update(delta("c1", "."));
        await Bun.sleep(1);
      }
      calls.close();
      // One after 2 ms each time would be 500 at most, and with 30 pieces each wait is one more: about 230.
      expect(pieces.length).toBeGreaterThan(20);
      expect(pieces.length).toBeLessThan(260);
    });
  });

  test("any other update goes as it came", () => {
    const calls = new CodexCalls(folder);
    for (const each of [
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "nobody", status: "completed" }),
    ]) {
      expect(calls.update(each)).toBe(each);
    }
  });
});
