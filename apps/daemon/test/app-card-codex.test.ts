import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { questionCard } from "@aaroncx/engine";
import { NO_ENDS_ANSWER_META_KEY, PARTS_META_KEY, QUESTION_CARD_MAX_BYTES, QuestionCardSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/**
 * The cards of Codex's two tools (decision record 0020), from the questions as packages/backends/src/codex/calls.ts makes
 * them. codex-cards.test.ts there has the same from the pinned Codex itself.
 */

let root: string;
let folder: string;
beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-card-")));
  folder = join(root, "app");
  mkdirSync(join(folder, "sub"), { recursive: true });
  mkdirSync(join(root, "other"));
  writeFileSync(join(folder, "a.txt"), "one\n");
});
afterAll(() => removeDir(root));

const options = [
  { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" as const },
  { optionId: "decline", name: "No, continue without running it", kind: "reject_once" as const },
];
const choices = options.map(({ optionId, name, kind }) => ({ id: optionId, name, kind }));

function made(toolCall: Record<string, unknown>, _meta?: Record<string, unknown>) {
  const card = questionCard({ sessionId: "s", toolCall: { toolCallId: "c", ...toolCall }, options, _meta } as RequestPermissionRequest, folder);
  expect(QuestionCardSchema.safeParse(card.card).success).toBe(true);
  return card;
}
const run = (rawInput: Record<string, unknown>) => made({ name: "exec_command", kind: "execute", title: "make", rawInput: { command: "make", ...rawInput } });

test("a command: where it runs is the card's folder, and nothing else of it stands in the title", () => {
  const plain = { title: "make", tool: "exec_command", kind: "execute", command: "make", choices };
  expect(run({ cwd: folder, description: "why" }).card).toEqual({ ...plain, folder, reason: "why" });
  expect(run({ cwd: join(folder, "sub") }).card).toEqual({ ...plain, folder: join(folder, "sub") });
  expect(run({ cwd: join(root, "other") }).card).toEqual({ ...plain, folder: join(root, "other") });
});

test("a command that runs behind a link says where that leads, and a link that moves makes the card old", () => {
  const link = join(folder, "link");
  symlinkSync(join(root, "other"), link, "junction");
  try {
    const card = run({ cwd: link });
    expect(card.card.folder).toBe(`${link} -> ${join(root, "other")}`);
    expect(card.isCurrent()).toBe(true);
    rmSync(link, { recursive: true });
    symlinkSync(join(folder, "sub"), link, "junction");
    expect(card.isCurrent()).toBe(false);
  } finally {
    rmSync(link, { recursive: true, force: true });
  }
});

test("a link that leads to the session's own folder is that folder", () => {
  const link = join(root, "same");
  symlinkSync(folder, link, "junction");
  expect(run({ cwd: link }).card.folder).toBe(folder);
});

test("a command that does not say where it runs cannot be allowed from a phone", () => {
  for (const cwd of [undefined, "sub", 1, null]) {
    expect([cwd, run({ cwd }).card.missing]).toEqual([cwd, "where it runs"]);
  }
  // Of any other agent's command an argument with that name is one like the others.
  const bash = made({ name: "Bash", kind: "execute", title: "make", rawInput: { command: "make", cwd: join(folder, "sub") } }).card;
  expect([bash.folder, bash.title, bash.missing]).toEqual([folder, `Bash ${JSON.stringify({ cwd: join(folder, "sub") })}`, undefined]);
});

test("a patch: the diff says all of a change, and what no diff can say is there in words", () => {
  const path = join(folder, "a.txt");
  const patch = { name: "apply_patch", kind: "edit", locations: [{ path }] };
  const content = [{ type: "diff", path, oldText: "one\n", newText: "two\n" }];
  expect(made({ ...patch, title: `Change ${path}`, content }).card).toEqual({
    title: `Change ${path}`, tool: "apply_patch", kind: "edit", folder, changes: [{ path, old: "one\n", new: "two\n" }], paths: [path], choices,
  });
  expect(made({ ...patch, title: `Change ${path}` }).card.missing).toBe("what it changes");
  const gone = made({ ...patch, kind: "delete", title: `Delete ${path}`, content: [{ type: "diff", path, oldText: "one\n", newText: "" }], rawInput: `Delete ${path}` }).card;
  expect(gone).toMatchObject({ command: `Delete ${path}`, kind: "delete", changes: [{ path, old: "one\n", new: "" }] });
  expect(gone.missing).toBeUndefined();
});

test("a change of one place in a file is a part of it, and a no that ends the answer is on the card: both only where monad says so", () => {
  const [path, fresh] = [join(folder, "a.txt"), join(folder, "new.txt")];
  const content = [
    { type: "diff", path, oldText: "one\n", newText: "two\n", _meta: { part: true } },
    { type: "diff", path, oldText: "", newText: "three\n" },
    { type: "diff", path: fresh, oldText: null, newText: "x\n", _meta: { [PARTS_META_KEY]: [fresh] } },
  ];
  const patch = { name: "apply_patch", kind: "edit", title: "Change it", locations: [{ path }], content, _meta: { [PARTS_META_KEY]: [fresh], [NO_ENDS_ANSWER_META_KEY]: true } };
  const [first, second, third] = [{ path, old: "one\n", new: "two\n" }, { path, old: "", new: "three\n" }, { path: fresh, new: "x\n" }];
  const plain = { title: "Change it", tool: "apply_patch", kind: "edit", folder, changes: [first, second, third], paths: [path], choices };
  expect(made(patch).card).toEqual(plain);
  // A file that has no old text here has no part either, whatever anybody says.
  const { text } = made(patch, { [PARTS_META_KEY]: [path, fresh], [NO_ENDS_ANSWER_META_KEY]: true });
  const card = { ...plain, changes: [{ ...first, part: true }, { ...second, part: true }, third], noEndsAnswer: true };
  expect(text).toBe(JSON.stringify(card));
  // Anything but monad's own words for it is nothing.
  for (const strange of ["true", 1, null, { [path]: true }]) {
    expect(made(patch, { [PARTS_META_KEY]: strange, [NO_ENDS_ANSWER_META_KEY]: strange }).card).toEqual(plain);
  }
});

test("one that is cut, or that could not be made, says both too", () => {
  const path = join(folder, "a.txt");
  const both = { [PARTS_META_KEY]: [path], [NO_ENDS_ANSWER_META_KEY]: true };
  const content = [{ type: "diff", path, oldText: "one\n", newText: "x".repeat(QUESTION_CARD_MAX_BYTES) }];
  const patch = { name: "apply_patch", kind: "edit", title: "Change a.txt", locations: [{ path }], content };
  expect(made(patch, both).card).toMatchObject({ cut: true, noEndsAnswer: true, changes: [{ path, old: "one\n", part: true }] });
  const strange = { toolCallId: "c", title: "Change a.txt", get kind(): never { throw new Error("no memory"); } };
  const { card } = questionCard({ sessionId: "s", toolCall: strange, options, _meta: both }, folder);
  expect(card).toEqual({ title: "Change a.txt", folder, choices, noEndsAnswer: true, missing: "all that it is about, because monad could not write it down" });
});

test("a patch is written where its path says, letter by letter", () => {
  // Claude's tools compose the letters of a path, and cannot be followed through some. Codex opens what it is given.
  const path = join(folder, "caf\u0065\u0301\u00a0.txt");
  const card = made({ name: "apply_patch", kind: "edit", title: "Add it", locations: [{ path }], content: [{ type: "diff", path, oldText: null, newText: "x" }] }).card;
  expect([card.missing, card.changes]).toEqual([undefined, [{ path, new: "x" }]]);
});
