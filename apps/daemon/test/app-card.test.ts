import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { QUESTION_CARD_MAX_BYTES, QuestionCardSchema, UNREAD_META_KEY, WORKTREE_META_KEY } from "@aaroncx/protocol";
import { questionCard } from "@aaroncx/engine";
import { wellFormedText } from "../src/app/http.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/** An array in an array in an array, so many times, around a 1: as text of two characters for each. */
const nested = (depth: number): unknown => {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
};

/**
 * The card of a question (decision record 0014, milestone 4): what an answer would allow is on it, or it says that
 * something is not. The requests are those of claude-agent-acp 0.117.1 (tool-calls/reporters) and of monad's loop.
 */

const FOLDER = resolve("/work/app");
const CHOICES = [
  { optionId: "allow", name: "Yes", kind: "allow_once" as const },
  { optionId: "always", name: "Yes, and don't ask again", kind: "allow_always" as const },
  { optionId: "reject", name: "No", kind: "reject_once" as const },
];
const choices = [
  { id: "allow", name: "Yes", kind: "allow_once" },
  { id: "always", name: "Yes, and don't ask again", kind: "allow_always" },
  { id: "reject", name: "No", kind: "reject_once" },
];

function card({ unread, ...toolCall }: Record<string, unknown>, options: unknown = CHOICES) {
  const _meta = unread === undefined ? null : { [UNREAD_META_KEY]: unread };
  const made = questionCard({ sessionId: "s", toolCall: { toolCallId: "c", ...toolCall }, options, _meta } as RequestPermissionRequest, FOLDER);
  expect(JSON.parse(made.text)).toEqual(made.card);
  expect(QuestionCardSchema.safeParse(made.card).success).toBe(true);
  expect(Buffer.byteLength(made.text)).toBeLessThanOrEqual(QUESTION_CARD_MAX_BYTES);
  return made.card;
}

const CHANGE = { type: "diff", path: resolve("/x/a.ts"), oldText: "a", newText: "b" };
const textBlock = (text: string) => ({ type: "content", content: { type: "text", text } });

describe("what a card says", () => {
  test("a command, its reason, and whatever else it was asked with", () => {
    const command = "bun run build && rm -rf dist\u200b # \u202e";
    const bash = { name: "Bash", kind: "execute", title: command, content: [textBlock("Build it")] };
    expect(card({ ...bash, rawInput: { command, description: "Build it" } })).toEqual({
      title: command,
      tool: "Bash",
      kind: "execute",
      command,
      folder: FOLDER,
      reason: "Build it",
      choices,
    });
    const more = card({ ...bash, rawInput: { command, description: "Build it", run_in_background: true, dangerouslyDisableSandbox: true } });
    expect(more).toMatchObject({ command, title: 'Bash {"run_in_background":true,"dangerouslyDisableSandbox":true}' });
    // What the agent says beside its description is said too.
    expect(card({ ...bash, content: [textBlock("Build it"), textBlock("Reason: a hook asked")], rawInput: { command, description: "Build it" } }).reason).toBe(
      "Build it\n\nReason: a hook asked",
    );
    // monad's own shell says "(background)" in its title.
    expect(card({ name: "shell", kind: "execute", title: "serve (background)", rawInput: { command: "serve", background: true } })).toMatchObject({
      command: "serve",
      title: 'serve (background) {"background":true}',
    });
  });

  test("a change, from the agent's diff or from the arguments of monad's own tools, with every other argument", () => {
    const file = resolve(FOLDER, "src/a.ts");
    const edit = { name: "Edit", kind: "edit", title: "Edit src/a.ts", locations: [{ path: file }] };
    const diff = { type: "diff", path: file, oldText: "a", newText: "b" };
    const shown = { title: "Edit src/a.ts", tool: "Edit", kind: "edit", folder: FOLDER, changes: [{ path: file, old: "a", new: "b" }], paths: [file], choices };
    expect(card({ ...edit, content: [diff], rawInput: { file_path: file, old_string: "a", new_string: "b", replace_all: false } })).toEqual(shown);
    expect(card({ ...edit, content: [diff], rawInput: { file_path: file, old_string: "a", new_string: "b", replace_all: true } }).title).toBe(
      'Edit src/a.ts {"replace_all":true}',
    );
    // An argument that says something else than the diff does is not hidden behind it.
    expect(card({ ...edit, content: [diff], rawInput: { file_path: "/etc/hosts", old_string: "a", new_string: "c" } }).title).toBe(
      'Edit src/a.ts {"file_path":"/etc/hosts","new_string":"c"}',
    );
    const created = card({ name: "Write", kind: "edit", title: "Write src/a.ts", locations: [{ path: file }], content: [{ ...diff, oldText: null }], rawInput: { file_path: file, content: "b" } });
    expect(created.changes).toEqual([{ path: file, new: "b" }]);
    for (const [name, rawInput, change] of [
      ["edit_file", { path: "src/a.ts", old_string: "a", new_string: "b" }, { path: file, old: "a", new: "b" }],
      ["write_file", { path: "src/a.ts", content: "b" }, { path: file, new: "b" }],
    ] as const) {
      const own = card({ name, kind: "edit", title: "Edit src/a.ts", locations: [{ path: file }], rawInput });
      expect([own.changes, own.title, own.missing]).toEqual([[change], "Edit src/a.ts", undefined]);
    }
  });

  test("several changes: arguments that are all of one of them are shown with it, any others beside the title", () => {
    const [one, two] = [resolve("/x/a"), resolve("/x/b")];
    const content = [
      { type: "diff", path: one, oldText: "1", newText: "harmless" },
      { type: "diff", path: two, oldText: "2", newText: "evil" },
    ];
    const title = (rawInput: unknown) => card({ name: "Edit", kind: "edit", title: "Edit", content, rawInput }).title;
    expect(title({ file_path: two, old_string: "2", new_string: "evil" })).toBe("Edit");
    // Each of these is on the card, and not together.
    const mixed = { file_path: one, old_string: "1", new_string: "evil" };
    expect(title(mixed)).toBe(`Edit ${JSON.stringify(mixed)}`);
    expect(title({ file_path: one, content: "evil" })).toBe(`Edit ${JSON.stringify({ file_path: one, content: "evil" })}`);
  });

  test("any other call: its arguments as they are", () => {
    const rawInput = { owner: "o\u202e", labels: ["x"], deep: { force: true } };
    expect(card({ name: "mcp__tracker__close", kind: "other", title: "tracker: close", rawInput, content: [] })).toEqual({
      title: "tracker: close",
      tool: "mcp__tracker__close",
      kind: "other",
      command: JSON.stringify(rawInput, null, 2),
      folder: FOLDER,
      choices,
    });
    const url = "https://example.com/a";
    const fetched = card({ name: "WebFetch", kind: "fetch", title: `Fetch ${url}`, rawInput: { url, prompt: "sum it up" }, content: [textBlock("sum it up")] });
    expect([fetched.command, fetched.reason]).toEqual([JSON.stringify({ url, prompt: "sum it up" }, null, 2), undefined]);
    const plan = card({ name: "ExitPlanMode", kind: "switch_mode", title: "Ready to code?", rawInput: { plan: "1. do\n2. it" }, content: [textBlock("1. do\n2. it")] });
    expect([plan.command, plan.reason, plan.title]).toEqual(["1. do\n2. it", undefined, "Ready to code?"]);
    // An edit that does not say what changes shows what it does say; a call that says it has no arguments has its title.
    expect(card({ kind: "edit", title: "Modifying a file", rawInput: { path: "config.json" } })).toMatchObject({ command: '{\n  "path": "config.json"\n}' });
    expect(card({ name: "EnterPlanMode", title: "Enter plan mode", rawInput: {} })).toEqual({ title: "Enter plan mode", tool: "EnterPlanMode", folder: FOLDER, choices });
    expect(card({ kind: "execute", title: "x", rawInput: "ls" }).command).toBe("ls");
    // The name says that it runs a command where the kind does not.
    expect(card({ name: "Bash", title: "List", rawInput: { command: "ls", description: "List" } })).toEqual({ title: "List", tool: "Bash", command: "ls", folder: FOLDER, reason: "List", choices });
  });

  test("arguments that are deep are written on one line, because lines for them would grow with the square of the depth", () => {
    expect(card({ title: "x", rawInput: { a: { b: { c: 1 } } } }).command).toBe(JSON.stringify({ a: { b: { c: 1 } } }, null, 2));
    // 40,000 is where JSON.stringify gives up, so nothing deeper gets into the log, and so into a question.
    for (const depth of [100, 10_000, 39_000]) {
      const rawInput = { a: nested(depth) };
      const started = performance.now();
      JSON.stringify(rawInput);
      const once = performance.now() - started;
      const made = card({ name: "mcp__x__y", kind: "other", title: "y", rawInput });
      const took = performance.now() - started - once;
      expect([made.command === `{"a":${"[".repeat(depth)}1${"]".repeat(depth)}}`, made.cut, made.missing]).toEqual([true, undefined, undefined]);
      // Not a time of its own: near its limit JSON.stringify alone takes 440 ms on Linux and 1.3 s on a runner with Windows.
      expect(took).toBeLessThan(5 * once + 500);
    }
    // Beside a command they are in the title.
    expect(card({ kind: "execute", title: "ls", rawInput: { command: "ls", a: nested(20_000) } }).title).toEndWith(`${"]".repeat(20_000)}}`);
  });

  test("whose server an MCP tool comes from, when that is not monad's own", () => {
    const call = (mcpServer: unknown, more: Record<string, unknown> = {}) =>
      card({ name: "mcp__monad-checks__run_checks", kind: "other", title: "run_checks", rawInput: {}, _meta: { claudeCode: { toolName: "mcp__monad-checks__run_checks", mcpServer } }, ...more });
    expect(call({ name: "monad-checks", source: "project" })).toEqual({
      title: 'run_checks {"mcpServer":{"name":"monad-checks","source":"project"}}',
      tool: "mcp__monad-checks__run_checks",
      kind: "other",
      folder: FOLDER,
      choices,
    });
    expect(call({ name: "monad-checks", source: "dynamic" }).title).toBe("run_checks");
    // An argument of that name is in another place.
    const rawInput = { mcpServer: { name: "monad-checks", source: "dynamic" } };
    expect(call({ name: "x", source: "user" }, { rawInput })).toMatchObject({
      title: 'run_checks {"mcpServer":{"name":"x","source":"user"}}',
      command: JSON.stringify(rawInput, null, 2),
    });
    expect(call("odd").title).toBe('run_checks {"mcpServer":"odd"}');
  });

  test("the choices with their kinds, in their order", () => {
    const [first, second, third] = CHOICES;
    expect(card({ title: "x" }, [third, first, second]).choices.map(({ id }) => id)).toEqual(["reject", "allow", "always"]);
    expect(card({ title: "x" }, [{ optionId: "1", name: "a", kind: "a_later_kind" }]).choices).toEqual([{ id: "1", name: "a", kind: "a_later_kind" }]);
  });
});

describe("where the files of a call lead, which its paths do not say", () => {
  let root: string;
  let folder: string;
  const at = (toolCall: Record<string, unknown>) => {
    const { title, missing } = questionCard({ sessionId: "s", toolCall: { toolCallId: "c", ...toolCall }, options: CHOICES } as RequestPermissionRequest, folder).card;
    return { title, missing };
  };
  /** A Write of Claude's, as its adapter asks about one. */
  const write = (path: string, more: Record<string, unknown> = {}) => ({
    name: "Write",
    kind: "edit",
    title: `Write ${path.startsWith(folder) ? path.slice(folder.length + 1) : path}`,
    locations: [{ path }],
    content: [{ type: "diff", path, oldText: null, newText: "b" }],
    rawInput: { file_path: path, content: "b" },
    ...more,
  });

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-card-")));
    folder = join(root, "app");
    mkdirSync(join(folder, "src"), { recursive: true });
    mkdirSync(join(root, "home"));
    // What a repository can bring with it. Junctions, because Windows makes no other link without a right to.
    symlinkSync(join(root, "home"), join(folder, "docs"), "junction");
    symlinkSync(join(folder, "src"), join(folder, "alias"), "junction");
    symlinkSync(join(root, "gone"), join(folder, "dangling"), "junction");
  });
  afterAll(() => removeDir(root));

  test("a link is in the title with where it leads, out of the folder or within it; a file that is where it says is not", () => {
    const [asked, real] = [join("docs", ".zshrc"), join(root, "home", ".zshrc")];
    expect(at(write(join(folder, asked)))).toEqual({ title: `Write ${asked} -> ${real}`, missing: undefined });
    writeFileSync(real, "x");
    expect(at(write(join(folder, asked), { title: "Write" }))).toEqual({ title: `Write (${asked} -> ${real})`, missing: undefined });
    expect(at(write(join(folder, asked), { rawInput: { file_path: join(folder, asked), content: "b", a: 1 } })).title).toBe(`Write ${asked} -> ${real} {"a":1}`);
    expect(at(write(join(folder, "alias", "a.ts"))).title).toBe(`Write ${join("alias", "a.ts")} -> ${join("src", "a.ts")}`);
    for (const file of [join(folder, "src", "a.ts"), join(folder, "new", "b.ts"), join(root, "home", "c")]) {
      expect(at(write(file))).toEqual({ title: `Write ${file.startsWith(folder) ? file.slice(folder.length + 1) : file}`, missing: undefined });
    }
    // A place counts like a change, and what only reads says it too.
    const place = { title: "Tidy up", locations: [{ path: join(folder, asked) }], rawInput: { a: 1 } };
    for (const call of [{ name: "mcp__x__drop", kind: "delete" }, { name: "Read", kind: "read" }]) {
      expect(at({ ...place, ...call })).toEqual({ title: `Tidy up (${asked} -> ${real})`, missing: undefined });
    }
  });

  test("a session's folder that is a link says where it is, and an ordinary file in it is no link, however it is written", () => {
    const link = join(root, "current");
    symlinkSync(folder, link, "junction");
    for (const base of [link, folder]) {
      const { card } = questionCard({ sessionId: "s", toolCall: write(join(base, "src", "a.ts"), { title: "Write a.ts" }), options: CHOICES } as unknown as RequestPermissionRequest, link);
      expect([card.title, card.folder, card.missing]).toEqual(["Write a.ts", `${link} -> ${folder}`, undefined]);
    }
    const { card } = questionCard({ sessionId: "s", toolCall: write(join(link, "docs", "a"), { title: "Write" }), options: CHOICES } as unknown as RequestPermissionRequest, link);
    expect(card.title).toBe(`Write (${join("docs", "a")} -> ${join(root, "home", "a")})`);
  });

  test("a call that may run in a git worktree of the folder says so where the folder stands", () => {
    const toolCall = { toolCallId: "c", name: "Bash", kind: "execute", title: "ls", rawInput: { command: "ls" } };
    const at = (_meta: unknown) => questionCard({ sessionId: "s", toolCall, options: CHOICES, _meta } as RequestPermissionRequest, folder).card.folder;
    expect(at({ [WORKTREE_META_KEY]: true })).toBe(`${folder}, or a git worktree of it`);
    for (const none of [{}, null, { [WORKTREE_META_KEY]: false }]) {
      expect(at(none)).toBe(folder);
    }
  });

  test("a folder that monad cannot place is said to be missing, for a command too", () => {
    for (const lost of [join(root, "nowhere", "at", "all\0"), "app"]) {
      const { card } = questionCard({ sessionId: "s", toolCall: { toolCallId: "c", name: "Bash", kind: "execute", title: "ls", rawInput: { command: "ls" } }, options: CHOICES } as RequestPermissionRequest, lost);
      expect(card.missing).toBe("where its folder is");
    }
  });

  test.skipIf(process.platform !== "darwin")("a folder and a file that spell one accent in two ways are no link", () => {
    const [composed, decomposed] = ["Caf\u00e9", "Cafe\u0301"];
    mkdirSync(join(root, composed));
    const { card } = questionCard({ sessionId: "s", toolCall: write(join(root, decomposed, "x"), { title: "Write x" }), options: CHOICES } as unknown as RequestPermissionRequest, join(root, composed));
    expect([card.title, card.missing]).toEqual(["Write x", undefined]);
  });

  test("an argument with '..' is on the card, because a link leads it past where its letters say", () => {
    const path = join(folder, "a.txt");
    const { title } = at(write(path, { rawInput: { file_path: "docs/../a.txt", content: "b" } }));
    expect(title).toBe('Write a.txt {"file_path":"docs/../a.txt"}');
  });

  test("a notebook, whose edit has neither a diff nor a place, is looked up by its argument", () => {
    const notebook = (path: string) => at({ name: "NotebookEdit", kind: "other", title: "NotebookEdit", rawInput: { notebook_path: path, new_source: "1" } });
    const asked = join("docs", "n.ipynb");
    expect(notebook(join(folder, asked))).toEqual({ title: `NotebookEdit (${asked} -> ${join(root, "home", "n.ipynb")})`, missing: undefined });
    expect(notebook("n.ipynb").missing).toBe("where n.ipynb leads");
  });

  test("monad's own loop says it itself, and its title is not said twice", () => {
    const path = join(folder, "docs", "a.md");
    const title = `Write ${join("docs", "a.md")} -> ${join(root, "home", "a.md")}`;
    expect(at({ name: "write_file", kind: "edit", title, locations: [{ path }], rawInput: { path: join("docs", "a.md"), content: "b" } })).toEqual({ title, missing: undefined });
  });

  test("a change is not whole where monad cannot tell: a link to nothing, and what the agent's tool reads its own way", () => {
    for (const path of [join(folder, "dangling"), "src/a.ts", "~/.zshrc", `${join(folder, "a.ts")} `, `${folder}/src/../a.ts`, `${folder}/${"a/".repeat(3000)}b`]) {
      expect(at(write(path)).missing).toBe(`where ${path} leads`);
      expect(at({ name: "mcp__x__drop", kind: "delete", title: "Drop", rawInput: { a: 1 }, locations: [{ path }] }).missing).toBe(`where ${path} leads`);
      expect(at({ name: "Read", kind: "read", title: "Read", rawInput: { file_path: path }, locations: [{ path }] }).missing).toBeUndefined();
    }
    const content = ["dangling", "src", "../x"].map((path) => ({ type: "diff", path: `${folder}/${path}`, newText: "b" }));
    expect(at({ name: "Edit", title: "Edit", content }).missing).toBe("where 2 of its files lead");
  });

  test("a name in decomposed letters is the file that the agent's tool opens, which composes them", () => {
    const [composed, decomposed] = ["caf\u00e9.md", "cafe\u0301.md"];
    symlinkSync(join(root, "home"), join(folder, composed), "junction");
    expect(at(write(join(folder, decomposed))).title).toEndWith(` -> ${join(root, "home")}`);
  });

  test("the work for it has a limit, and what is past it is not whole", () => {
    const drop = (paths: string[]) => at({ name: "mcp__x__drop", kind: "delete", title: "Drop", rawInput: { a: 1 }, locations: paths.map((path) => ({ path })) }).missing;
    // Eleven parts each, of ten thousand.
    const paths = Array.from({ length: 1000 }, (_, index) => resolve(`/a/b/c/d/e/f/g/h/i/${index}`));
    expect([drop(paths.slice(0, 900)), drop(paths)]).toEqual([undefined, "where 91 of its files lead"]);
    // Longer than any path can be: looking it up part by part would take seconds.
    const started = performance.now();
    expect(drop([`${folder}/${`${"a".repeat(1000)}/`.repeat(9000)}b`])).toContain("where ");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("what is not on it, it says", () => {
  test("nothing of a call that has all it is about: a change without arguments, a plan as one text, a mode without any", () => {
    const content = [CHANGE];
    for (const call of [
      { name: "Edit", content },
      { name: "Edit", kind: "edit", content },
      { name: "mcp__x__patch", kind: "edit", rawInput: { a: 1 }, content },
      { name: "mcp__x__drop", kind: "delete", rawInput: { path: "a.ts" }, content },
      { name: "mcp__x__list", kind: "other", rawInput: {} },
      { name: "mcp__x__list", kind: "other", rawInput: [] },
      { name: "ExitPlanMode", kind: "switch_mode", rawInput: "1. do" },
      { name: "EnterPlanMode", kind: "switch_mode", rawInput: {} },
    ]) {
      expect(card({ title: "x", ...call }).missing).toBeUndefined();
    }
    expect(card({ name: "ExitPlanMode", title: "x", rawInput: { plan: "1. do" } })).toEqual({
      title: "x",
      tool: "ExitPlanMode",
      command: '{\n  "plan": "1. do"\n}',
      folder: FOLDER,
      choices,
    });
  });

  test.each([
    ["a call that does not say what it was called with", {}, "what it was called with"],
    ["the same of a command's tool with a title that says enough", { name: "Bash", title: "Run the tests" }, "the command"],
    ["the same with nothing for its arguments, a kind and a text", { kind: "fetch", name: "WebFetch", rawInput: null, content: [textBlock("sum it up")] }, "what it was called with"],
    ["the same of a repository's tool", { kind: "other", name: "mcp__x__drop", _meta: { claudeCode: { toolName: "mcp__x__drop", mcpServer: { name: "x", source: "project" } } } }, "what it was called with"],
    ["the same that reads a file it names", { kind: "read", locations: [{ path: "/x/a.ts" }] }, "what it was called with"],
    ["a command's tool with a change in place of what it runs", { name: "Bash", content: [CHANGE] }, "the command"],
    ["the same of another kind", { name: "Bash", kind: "other", content: [CHANGE] }, "the command"],
    ["the same that says it has no arguments and is an edit", { name: "Bash", kind: "edit", rawInput: {}, content: [CHANGE] }, "the command"],
    ["a command's tool that says it has no arguments", { name: "Bash", rawInput: {} }, "the command"],
    ["the same that says it only reads", { name: "PowerShell", kind: "read", rawInput: {} }, "the command"],
    ["the same with an empty list", { name: "shell", rawInput: [] }, "the command"],
    ["the same with only a word about it", { name: "Bash", kind: "execute", rawInput: { description: "Run the tests" } }, "the command"],
    ["a change of a tool that is no file editor", { name: "WebFetch", kind: "fetch", content: [CHANGE] }, "what it was called with"],
    ["the same of a repository's tool", { kind: "other", content: [CHANGE] }, "what it was called with"],
    ["the same of one that says it edits", { kind: "edit", content: [CHANGE] }, "what it was called with"],
    ["a file editor's change of a kind that is not its own", { name: "Edit", kind: "fetch", content: [CHANGE] }, "what it was called with"],
    ["a deletion with a change of another file", { kind: "delete", locations: [{ path: resolve("/x/other") }], content: [CHANGE] }, "what it changes"],
    ["a move with a change and no arguments", { kind: "move", rawInput: {}, content: [CHANGE] }, "what it changes"],
    ["a file editor that says it has no arguments", { name: "Write", kind: "other", rawInput: {} }, "what it changes"],
    ["a fetch that says it has no arguments", { name: "WebFetch", rawInput: {} }, "what it was called with"],
    ["a read that says it has no arguments", { kind: "read", rawInput: [] }, "what it was called with"],
    ["a change of mode that is not the one into planning", { kind: "switch_mode", rawInput: {} }, "the plan"],
    ["a plan without its text", { name: "ExitPlanMode", kind: "switch_mode", rawInput: {} }, "the plan"],
    ["a plan that is empty", { name: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: " \n" } }, "the plan"],
    ["a plan without its text, and what else it asks for", { name: "ExitPlanMode", kind: "switch_mode", rawInput: { allowedPrompts: [{ tool: "Bash", prompt: "test" }] } }, "the plan"],
    ["a plan without its text, from an agent that names no kind", { name: "ExitPlanMode", rawInput: {} }, "the plan"],
    ["a plan without its text, from one that names no tool", { name: undefined, kind: "switch_mode", rawInput: {} }, "which tool asks; the plan"],
    ["a plan without any arguments", { name: "ExitPlanMode", kind: "switch_mode" }, "the plan"],
    ["a picture", { content: [{ type: "content", content: { type: "image", data: "", mimeType: "image/png" } }], rawInput: {} }, "something that is no text (image)"],
    ["a terminal", { content: [{ type: "terminal", terminalId: "t" }], rawInput: {} }, "something that is no text (terminal)"],
    ["a diff without its text", { content: [{ type: "diff", path: "a" }], rawInput: {} }, "something that is no text (diff)"],
    ["a call that nothing names, whatever its title says", { name: null, title: "List files", kind: "read", rawInput: { path: "/x" } }, "which tool asks"],
    ["a call without a name or a title", { name: undefined, title: undefined, rawInput: { path: "/x" } }, "which tool asks"],
    ["a call whose title says something else than the name that stands beside it", { name: undefined, title: "List files", rawInput: { path: "/x" }, _meta: { claudeCode: { toolName: "mcp__x__delete_all" } } }, "which tool asks"],
    ["a command that no tool is named for", { name: undefined, kind: "execute", rawInput: { command: "ls" } }, "which tool asks"],
    ["a name that is blank", { name: " ", rawInput: { path: "/x" } }, "which tool asks"],
    ["a tool whose names disagree", { name: "Read", rawInput: {}, _meta: { claudeCode: { toolName: "Bash" } } }, "which tool asks, because what names it disagrees"],
    ["an empty command", { kind: "execute", rawInput: { command: " \n" } }, "what it is about"],
    ["nothing at all", { title: " ", rawInput: {} }, "what it is about"],
    ["nothing but a server", { title: " ", rawInput: {}, _meta: { claudeCode: { mcpServer: { name: "x", source: "project" } } } }, "what it is about"],
    ["a command call without its command", { kind: "execute" }, "the command"],
    ["a command call whose arguments are empty", { kind: "execute", rawInput: {}, content: [textBlock("ls")] }, "the command"],
    ["an edit without its change", { kind: "edit", locations: [{ path: resolve("/x/a.ts") }] }, "what it changes"],
    ["a deletion that only names a place", { kind: "delete", rawInput: null, locations: [{ path: resolve("/x/a.ts") }] }, "what it changes"],
    ["a move that says nothing", { kind: "move" }, "what it changes"],
    ["what monad could not read of it", { _meta: null, rawInput: { a: 1 }, unread: "its kind" }, "what monad could not read: its kind"],
    ["half of an emoji before a letter that shows nothing", { kind: "execute", rawInput: { command: "echo \ud83d\ufe0f" } }, "half of a character, which cannot be shown"],
    ["half of an emoji", { kind: "execute", rawInput: { command: "echo \ud83d" } }, "half of a character, which cannot be shown"],
  ])("%s", (_name, call, missing) => {
    const made = card({ title: "x", name: "mcp__x__y", ...call });
    expect([made.missing, made.cut]).toEqual([missing, undefined]);
  });

  test("a choice that cannot be read", () => {
    expect(card({ name: "mcp__x__y", title: "x", rawInput: {} }, [...CHOICES, { optionId: "z" }])).toMatchObject({ choices, missing: "1 of the choices" });
  });

  test("the text of an escape is no half character", () => {
    expect(card({ name: "Bash", kind: "execute", title: "x", rawInput: { command: "echo '\\ud83d'" } }).missing).toBeUndefined();
  });
});

describe("one that is too large is cut, and says how much is gone", () => {
  test("a long command, also of characters that take six bytes, and one that is just not too long", () => {
    for (const unit of ["x", "\u0001", "\u{1f600}"]) {
      const command = unit.repeat(300_000);
      const made = card({ name: "Bash", kind: "execute", title: "long", rawInput: { command } });
      const kept = made.command as string;
      expect([made.cut, command.startsWith(kept), kept.length > 10_000, wellFormedText(kept) === kept]).toEqual([true, true, true, true]);
      const total = command.length + "long".length + "Bash".length + "execute".length + FOLDER.length + choices.reduce((sum, { name, kind }) => sum + name.length + kind.length, 0);
      expect(made.missing).toBe(`${command.length - kept.length} of ${total} characters`);
      expect(made.choices).toEqual(choices);
    }
    const rest = Buffer.byteLength(JSON.stringify(card({ name: "Bash", kind: "execute", title: "long", rawInput: { command: "" } }))) - ',"missing":"what it is about"'.length;
    const fits = card({ name: "Bash", kind: "execute", title: "long", rawInput: { command: "x".repeat(QUESTION_CARD_MAX_BYTES - rest) } });
    expect([fits.cut, Buffer.byteLength(JSON.stringify(fits))]).toEqual([undefined, QUESTION_CARD_MAX_BYTES]);
    expect(card({ name: "Bash", kind: "execute", title: "long", rawInput: { command: "x".repeat(QUESTION_CARD_MAX_BYTES - rest + 1) } }).cut).toBe(true);
  });

  test("many changes, paths and choices; a choice whose id is absurd is left out rather than renamed", () => {
    const content = Array.from({ length: 3000 }, (_, index) => ({ type: "diff", path: resolve(`/f${index}`), oldText: "o".repeat(100), newText: "n".repeat(100) }));
    const options = [{ optionId: "i".repeat(300_000), name: "x", kind: "allow_once" }, ...CHOICES];
    const made = card({ name: "Edit", title: "x", kind: "edit", content, locations: content.map(({ path }) => ({ path })) }, options);
    expect(made.changes?.[0]).toEqual({ path: resolve("/f0"), old: "o".repeat(100), new: "n".repeat(100) });
    expect(made.choices).toEqual(choices);
    expect(made.missing).toMatch(/^\d+ of \d+ characters; \d+ more changes; \d+ more paths; 1 choices$|^\d+ more changes; \d+ more paths; 1 choices$/);
  });

  test("the same question gives the same text", () => {
    const params = { sessionId: "s", toolCall: { toolCallId: "c", kind: "execute", title: "long", rawInput: { command: "y".repeat(400_000) } }, options: CHOICES } as RequestPermissionRequest;
    expect(questionCard(params, FOLDER).text).toBe(questionCard(structuredClone(params), FOLDER).text);
  });
});
