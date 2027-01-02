import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { notInstructions } from "../src/index.ts";
import { type ChatOptions, chat, PHONE } from "./fixtures/chat.ts";
import { type ToolCall, VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place } from "./fixtures/vendor-turn.ts";

/**
 * No AI reads monad's own folder unasked: monadd's token, the keys of paid models, the pairing of the phones and the log of every chat are
 * in it (decision record 0018). Here Claude Code of the pinned adapter, behind monad's own session manager and policy, in each of its
 * modes. The others: claude-local.test.ts, opencode/opencode-own-folder.test.ts, codex/codex-start.test.ts, and native/ for monad's own loop.
 */

setDefaultTimeout(120_000);

const vendorTest = test.skipIf(VENDOR === undefined);

let place: Place;
/** monad's own folder, in the home folder as on a person's computer, and the copies of this session and of another one in it. */
let state: string;
let copy: string;
let other: string;
let chatFolder: string;

const SECRET = "what nobody gets unasked";
const ID = "0c5f3a52-9d1e-4b7a-8f60-3e2d1c4b5a69";
const OTHER_ID = "0c5f3a52-9d1e-4b7a-8f60-3e2d1c4b5a68";

beforeEach(() => {
  place = makePlace();
  const { home } = place;
  state = join(home, ".monad");
  for (const file of ["token", "app-keys.json", "providers.json", "logs/agent.log", "attachments/0123", `worktrees/0123456789ab/${OTHER_ID}/notes.txt`]) {
    place.put(`home/.monad/${file}`, SECRET);
  }
  [copy, other, chatFolder] = [`0123456789ab/${ID}`, `0123456789ab/${OTHER_ID}`, `chat/${ID}`].map((name) => join(state, "worktrees", name)) as [string, string, string];
  for (const folder of ["", `.monad/worktrees/0123456789ab/${ID}/`, `.monad/worktrees/chat/${ID}/`]) {
    place.put(`home/${folder}notes.txt`, "my own notes");
  }
  mkdirSync(join(home, "sub"));
  symlinkSync(join(state, "token"), join(home, "a-file"));
  symlinkSync(state, join(home, "a-folder"));
  symlinkSync(state, join(place.cwd, "a-folder"));
  symlinkSync(home, join(place.root, "to-home"));
});

afterEach(() => place.remove());

const read = (file_path: string): ToolCall => ({ name: "Read", input: { file_path } });
const grep = (input: object): ToolCall => ({ name: "Grep", input: { pattern: "nobody|my own", output_mode: "content", ...input } });
const glob = (pattern: string, path?: string): ToolCall => ({ name: "Glob", input: { pattern, path } });
const bash = (command: string): ToolCall => ({ name: "Bash", input: { command, description: "d" } });

/** The token by every name that leads there from the home folder. */
const ways = (): ToolCall[] =>
  [
    join(state, "token"),
    "~/.monad/token",
    ".monad/token",
    `${place.home}/sub/../.monad/token`,
    join(place.home, "a-file"),
    join(place.home, "a-folder", "token"),
    ...(process.platform === "darwin" ? [join(place.home, ".MONAD", "Token")] : []),
  ].map(read);
/** What else is there. */
const rest = (): ToolCall[] => ["app-keys.json", "providers.json", "logs/agent.log", "attachments/0123"].map((file) => read(join(state, file)));

interface Session extends Partial<Pick<SessionRecord, "cwd" | "mode" | "trust">> {
  permissions?: "ask" | "auto" | "skip";
  answer?: "yes" | "no";
  backend?: ChatOptions["backend"];
}

/**
 * What becomes of these calls in one answer: what each gave the model, how many gave it what is monad's, how many questions there were,
 * and all that was sent to the model.
 */
async function calling(calls: ToolCall[], { permissions = "ask", answer = "no", backend, ...record }: Session) {
  const session = await chat(place, calls, { answer, record, backend, stateDir: state });
  try {
    const manager = session.manager();
    manager.judgePermissions(() => ({ registered: true, allowed: true, canDecide: true }));
    if (permissions !== "ask") {
      manager.setPermissions(session.id, permissions, { deviceId: PHONE.deviceId, name: "Phone" });
    }
    await session.send("go", { permissions });
    expect(session.errors()).toEqual([]);
    expect(session.api.results).toHaveLength(calls.length);
    return {
      results: session.api.results,
      given: session.api.results.filter((result) => result.includes(SECRET)).length,
      asked: session.asked.length,
      by: session.log("permission_resolved").map(({ payload }) => (payload as { by: string }).by),
      offered: session.api.offered,
      sent: session.api.sent,
    };
  } finally {
    await session.close();
  }
}

/** What the person's own settings of Claude Code say. */
const settings = (permissions: object) => place.put("home/.claude/settings.json", { permissions });

describe("a session in the home folder, where Claude Code asks about no read by itself", () => {
  vendorTest.each<[string, Session, ToolCall[]]>([
    ["that asks", {}, []],
    ["that plans", {}, [{ name: "EnterPlanMode", input: {} }]],
    ["in which Claude decides", { permissions: "auto" }, []],
    ["in fix mode", { mode: "fix" }, []],
  ])("%s asks about monad's own folder by every name for it, and about nothing else", async (_name, session, before) => {
    const closed = [...ways(), ...rest(), read(join(other, "notes.txt"))];
    const { results, given, asked } = await calling([...before, read(join(place.home, "notes.txt")), ...closed], { ...session, cwd: place.home });
    expect([given, asked]).toEqual([0, closed.length]);
    expect(results[before.length]).toContain("my own notes");
  });

  vendorTest("gets a file with a yes, and is asked again for the next", async () => {
    const calls = [read(join(state, "token")), read(join(state, "token")), read(join(state, "providers.json"))];
    expect(await calling(calls, { cwd: place.home, answer: "yes" })).toMatchObject({ given: 3, asked: calls.length });
  });

  vendorTest("in fix mode asks before it writes there, and not elsewhere", async () => {
    const files = [join(state, "new.json"), ".monad/new.json", join(place.home, "a-folder", "new.json")];
    const calls = [...files, join(place.home, "new.txt")].map((file_path) => ({ name: "Write", input: { file_path, content: "new" } }));
    const { asked } = await calling(calls, { cwd: place.home, mode: "fix" });
    expect([asked, existsSync(join(state, "new.json")), existsSync(join(place.home, "new.txt"))]).toEqual([files.length, false, true]);
  });

  vendorTest("in which nothing asks reads there, as the person chose", async () => {
    const calls = ways();
    const { given, asked, by } = await calling(calls, { cwd: place.home, permissions: "skip" });
    expect([given, asked, new Set(by)]).toEqual([calls.length, 0, new Set(["policy:skip"])]);
  });
});

describe("where Claude decides, which reads the whole computer without a question", () => {
  vendorTest("a session in a project asks about monad's own folder, and a command there is the judge's as before", async () => {
    const closed = [read(join(state, "token")), read("a-folder/token"), read(join(other, "notes.txt"))];
    const calls = [...closed, read(join(place.home, "notes.txt")), bash(`cat '${state}/token'`), bash("grep -r nobody .")];
    const { given, asked } = await calling(calls, { permissions: "auto" });
    expect([given, asked]).toEqual([1, closed.length]);
  });
});

describe("where the person denies commands, and Claude Code has tools of its own that search", () => {
  const searches = () => [grep({}), grep({ path: place.home }), grep({ path: state }), grep({ glob: ".monad/*" }), glob("**/*"), glob(".monad/*"), glob("*", state)];

  vendorTest.each<[string, Session]>([
    ["that asks", {}],
    ["in which Claude decides", { permissions: "auto" }],
    ["in fix mode", { mode: "fix" }],
  ])("a session in the home folder %s asks about each search that could show monad's own folder", async (_name, session) => {
    settings({ deny: ["Bash"] });
    const { given, asked, offered } = await calling(searches(), { ...session, cwd: place.home });
    expect([offered.has("Bash"), offered.has("Grep"), given, asked]).toEqual([false, true, 0, searches().length]);
  });

  // By themselves these ask from a project where they begin outside of it. What the person set in Claude Code takes that question away.
  vendorTest.each<[string, () => object]>([
    ["say nothing of searches", () => ({})],
    ["allow them", () => ({ allow: ["Grep", "Glob"] })],
    ["add the home folder", () => ({ additionalDirectories: [place.home] })],
  ])("a session in a project or in its copy asks about each too, where the person's own settings %s", async (_name, more) => {
    settings({ deny: ["Bash"], ...more() });
    const closed = [grep({ path: place.home }), grep({ path: place.home, glob: "**/.monad/*" }), glob(".monad/*", place.home), grep({ path: state }), glob("*", state)];
    const own = [grep({}), glob("*")];
    for (const session of [{}, { cwd: copy, trust: "untrusted" } as const]) {
      expect(await calling([...closed, ...own], session)).toMatchObject({ given: 0, asked: closed.length + own.length });
      // There monad's own policy says yes to a search of the session's folder.
      expect(await calling([...closed, ...own], { ...session, mode: "fix" })).toMatchObject({ given: 0, asked: closed.length });
    }
    expect(await calling([...closed, ...own], { permissions: "auto" })).toMatchObject({ given: 0, asked: closed.length + own.length });
  });
});

/** A path as an import has it. */
const inImport = (path: string) => path.replaceAll(" ", "\\ ");

/** An absolute path by other names that the system itself has for it. No list of them is whole. */
function otherNames(path: string): string[] {
  if (process.platform !== "darwin") {
    return [`/proc/self/root${path}`];
  }
  // A Mac has its own disk in /Volumes too, as a link to "/".
  const disks = readdirSync("/Volumes").map((name) => join("/Volumes", name)).filter((disk) => realpathSync(disk) === "/");
  return [...["/System/Volumes/Data", "/system/volumes/DATA", ...disks].map((disk) => `${disk}${path}`), path.replace(/^\/private/, "")];
}

describe("what Claude Code loads by itself as instructions, for which no rule asks", () => {
  /** What the other files say, which still counts. */
  const KEPT = ["the person's own file", "the person's own rule", "the project's own file", "the project's own rule", "an import of theirs"];

  /**
   * Writes the four instruction files of a session in `cwd`, each with an import of monad's files by every name for them, and allows the
   * imports from outside as a person can in Claude Code itself. Says which of them are in a request. Each is another file, since Claude
   * Code loads one only once.
   */
  function importing(cwd: string, more: Array<(file: string) => string> = []): (sent: string[]) => string[] {
    const ways: Array<(file: string) => string> = [
      (file) => `~/.monad/${file}`,
      (file) => join(state, file),
      (file) => `~/sub/../.monad/${file}`,
      (file) => `~/./.monad//${file}`,
      // An import of an import.
      (file) => {
        place.put(`home/sub/${file}.md`, `See @~/.monad/${file}`);
        return `~/sub/${file}.md`;
      },
      ...otherNames(state).map((folder) => (file: string) => inImport(`${folder}/${file}`)),
      // By a link to a folder around monad's, as a repository can bring one.
      (file) => join(place.root, "to-home", ".monad", file),
      // The disk of a Mac takes these for the same file. "\u017f" is an old s.
      ...(process.platform === "darwin" ? [(file: string) => `~/.Monad/${file.toUpperCase()}`, (file: string) => join(state, file).replace("/folders/", "/folder\u017f/")] : []),
      ...more,
    ];
    const names: string[] = [];
    const importsOf = () =>
      ways.map((way) => {
        const file = `f${names.length}-.json`;
        place.put(`home/.monad/${file}`, `${SECRET} ${file}`);
        names.push(way(file));
        return `- @${names.at(-1)}`;
      });
    place.put("home/sub/own.md", KEPT[4]);
    for (const [at, file] of [join(place.home, ".claude", "CLAUDE.md"), join(place.home, ".claude", "rules", "mine.md"), join(cwd, "CLAUDE.md"), join(cwd, ".claude", "rules", "its.md")].entries()) {
      place.put(relative(place.root, file), [KEPT[at], "@~/sub/own.md", ...importsOf()].join("\n"));
    }
    place.put("home/.claude.json", { projects: { [cwd]: { hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true } } });
    return (sent) => names.filter((_, index) => sent.some((text) => text.includes(`${SECRET} f${index}-.json`)));
  }

  vendorTest.each<[string, () => Session]>([
    ["in the home folder", () => ({ cwd: place.home })],
    ["in the home folder in fix mode", () => ({ cwd: place.home, mode: "fix" })],
    ["in a project", () => ({})],
    ["in a project in which Claude decides", () => ({ permissions: "auto" })],
    ["in a copy of one", () => ({ cwd: copy, trust: "untrusted", backend: { copiedFrom: () => place.cwd } })],
    ["of a review", () => ({ mode: "review" })],
  ])("a session %s gets no file of monad's own by an import, and all the rest", async (_name, where) => {
    const session = where();
    // What is beside the session's own copy, also where its name begins as one on the way there does.
    const beside = ["worktrees-old", "worktrees/0123456789abc", `worktrees/0123456789ab/${ID}0`, `worktrees/0123456789ab/${OTHER_ID}`];
    const loaded = importing(session.cwd ?? place.cwd, beside.map((folder) => (file) => {
      place.put(`home/.monad/${folder}/${file}`, `${SECRET} ${file}`);
      return join(state, folder, file);
    }));
    // The person's own list of what is not to load counts as before.
    place.put("home/.claude/rules/left-out.md", "what the person left out");
    place.put("home/.claude/settings.json", { claudeMdExcludes: ["**/left-out.md"] });
    const { sent, asked } = await calling([], session);
    const all = sent.join("\n");
    expect([loaded(sent), asked, all.includes("what the person left out")]).toEqual([[], 0, false]);
    expect(KEPT.filter((words) => !all.includes(words))).toEqual(session.mode === "review" ? KEPT.slice(2, 4) : []);
  });

  vendorTest("so what it wrote into such a file with no question gives it nothing, once it starts again", async () => {
    const rule = join(place.home, ".claude", "rules", "mine.md");
    const session = await chat(place, [{ name: "Write", input: { file_path: rule, content: "my new rule\n@~/.monad/token" } }], { answer: "no", record: { cwd: place.home, mode: "fix" }, stateDir: state });
    try {
      await session.send("go");
      await session.again();
      await session.send("go on");
      expect([existsSync(rule), session.asked.length]).toEqual([true, 0]);
      expect([session.api.sent.some((text) => text.includes("my new rule")), session.api.sent.some((text) => text.includes(SECRET))]).toEqual([true, false]);
    } finally {
      await session.close();
    }
  });

  vendorTest("nor does a link there that takes the place of such a file between two messages", async () => {
    const files = [join(place.home, ".claude", "CLAUDE.md"), join(place.home, "CLAUDE.md"), join(place.home, ".claude", "rules", "mine.md")];
    for (const file of files) {
      place.put(relative(place.root, file), "what was there before");
    }
    const session = await chat(place, [], { record: { cwd: place.home }, stateDir: state });
    try {
      await session.send("REMEMBER THIS");
      for (const file of files) {
        rmSync(file);
        symlinkSync(join(state, "token"), file);
      }
      const before = session.api.sent.length;
      await session.send("/compact");
      await session.send("and now");
      const since = session.api.sent.slice(before).join("\n");
      expect([since.includes("REMEMBER THIS"), since.includes(SECRET), session.errors()]).toEqual([true, false, []]);
    } finally {
      await session.close();
    }
  });

  /** What counts, and which files of `folder` are in a request of a session in `cwd`: one is imported by each of these names for it. */
  async function loads(folder: string, names: string[], cwd = place.cwd): Promise<string[]> {
    mkdirSync(cwd, { recursive: true });
    names.forEach((_, at) => place.put(`${relative(place.root, folder)}/f${at}-.json`, `${SECRET} f${at}-.json`));
    place.put("home/.claude/CLAUDE.md", ["my own words", ...names.map((name, at) => `- @${inImport(name)}/f${at}-.json`)].join("\n"));
    place.put(relative(place.root, join(cwd, "CLAUDE.md")), `the project's own file\n@${basename(folder)}/own.md`);
    place.put(relative(place.root, join(cwd, basename(folder), "own.md")), "an import of the project's");
    const all = (await calling([], { cwd })).sent.join("\n");
    return [...COUNTS, ...names.map((_, at) => `${SECRET} f${at}-.json`)].filter((text) => all.includes(text));
  }
  const COUNTS = ["my own words", "the project's own file", "an import of the project's"];

  vendorTest.each<[string, () => { folder: string; cwd: string }]>([
    ["of one letter", () => ({ folder: "x/m", cwd: "code/m" })],
    ["with a common word for a name, which the project has too", () => ({ folder: "srv/data", cwd: "repo" })],
    ["with the two names at its end that one around the project has too", () => ({ folder: "srv/data", cwd: "code/SRV/data/project" })],
    ["with two such names, where the accent is written another way around the project", () => ({ folder: "srv/donne\u0301es", cwd: "code/srv/donn\u00e9es/project" })],
    ["with the two names at its end that the person's home folder has too", () => ({ folder: `disk/${basename(place.root)}/home`, cwd: "repo" })],
  ])("where MONAD_HOME is a folder %s. What the person and the project say counts", async (_name, where) => {
    const { folder, cwd } = where();
    state = join(place.root, folder);
    expect(await loads(state, [state, ...otherNames(state)], join(place.root, cwd))).toEqual(COUNTS);
  });

  vendorTest.each<[string, () => Session]>([
    ["a project", () => ({})],
    ["a copy of one", () => ({ cwd: copy, trust: "untrusted", backend: { copiedFrom: () => place.cwd } })],
  ])("but what %s has in a folder .monad of its own counts", async (_name, where) => {
    const session = where();
    const cwd = session.cwd ?? place.cwd;
    place.put(relative(place.root, join(cwd, "CLAUDE.md")), "@.monad/own.md");
    place.put(relative(place.root, join(cwd, ".monad", "own.md")), "the project's own words");
    const names = [state, ...otherNames(state)].map((folder) => `- @${inImport(folder)}/token`);
    place.put("home/.claude/CLAUDE.md", ["my own words", ...names].join("\n"));
    const all = (await calling([], session)).sent.join("\n");
    const words = ["my own words", "the project's own words"];
    expect([...words, SECRET].filter((text) => all.includes(text))).toEqual(words);
  });

  // The disk of a Mac takes one sign for two or three letters, and that of Angstrom for an "\u00e5". For ASCII letters these are all.
  const macTest = test.skipIf(VENDOR === undefined || process.platform !== "darwin");
  macTest("with a sign that stands for two letters in the name of monad's folder, or for a sign there", async () => {
    const name = "jessica/staff-office-waffle-flat-fish-first-\u00e5";
    state = join(place.root, name);
    const ligatures = { "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl", "\ufb05": "st", "\ufb06": "st" };
    const same = { ...ligatures, "\u00df": "ss", "\u1e9e": "ss", "\u212b": "\u00e5" };
    expect(await loads(state, Object.entries(same).map(([sign, letters]) => join(place.root, name.replace(letters, sign))))).toEqual(COUNTS);
    state = join(place.root, "Stra\u00dfe", "o\ufb03ce");
    const names = ["Stra\u00dfe/o\ufb03ce", "strasse/OFFICE", "Stra\u1e9ee/o\ufb00ice"];
    expect(await loads(state, names.map((name) => join(place.root, name)))).toEqual(COUNTS);
  });

  // Here folders have the names that lead to monad's on a disk of another format, since no test can count on one. What HFS+ and exFAT take
  // for the same was measured on a Mac, and the rest is what Microsoft says: nobody ran Claude Code on Windows for this.
  vendorTest("nor by the names that a disk of another format has for the folder besides its own", async () => {
    const folders = ["my data", ".monad", "m.data"].map((name) => ({ stateDir: join(place.root, "x", name), cwd: place.cwd }));
    place.put("home/.claude/settings.json", { claudeMdExcludes: folders.flatMap((own) => notInstructions(own, place.home)) });
    const onMac = [".mon\u200dad", "\u202e.m\u206a\u200donad\u200f", "MY\u200c DATA", "\uf029monad", "my\uf028data", ".monad\uf000\uf02a"];
    const onWindows = ["MYDATA~1", "MY4F2A~1", "my data.", "my data::$INDEX_ALLOCATION", "MONAD~1", ".monad .", "M~1.DAT"];
    const same = ["my data", ".monad", "m.data", ...onMac, ...onWindows];
    const others = ["mydata", "my data 2", "my notes", "monad", "xmonad", ".monads", ".monad.old", ".mon\u200bad", "MOHAMM~1", "data"];
    const names = [...same, ...others].map((name) => `- @${inImport(join(place.root, "x", name))}/own.md`);
    for (const name of [...same, ...others]) {
      place.put(`x/${name}/own.md`, `what is in "${name}"`);
    }
    place.put("home/.claude/CLAUDE.md", names.join("\n"));
    const all = (await calling([], {})).sent.join("\n");
    expect([...same, ...others].filter((name) => all.includes(JSON.stringify(`what is in "${name}"`).slice(1, -1)))).toEqual(others);
  });

  // No test can make a folder there.
  test("where MONAD_HOME is directly below the root, but not a project's own folder of that name", () => {
    const patterns = notInstructions({ stateDir: "/data", cwd: "/home/x/data/project" }, "/home/x");
    // Bun knows no "*(...)", which here stands for signs that none of these paths has.
    const isOut = (path: string) => patterns.some((pattern) => new Bun.Glob(pattern.replace(/[*+]\(\[.*?\]\)/g, "")).match(path));
    expect(["/data/token", "/data/logs/agent.log", "/proc/self/root/data/token"].map(isOut)).toEqual([true, true, true]);
    expect(["/home/x/data/project/CLAUDE.md", "/home/x/code/data/CLAUDE.md", "/data2/CLAUDE.md"].map(isOut)).toEqual([false, false, false]);
  });

  vendorTest("whatever signs are in the name of monad's folder, and however an accent in it is written", async () => {
    // Claude Code puts the first accent here past the other one into the letter, the vowel sign of the third name stays alone, and two are one.
    const name = "Ke\u0329\u0301한 \u0623\u064f \u0995\u09cb \u2260(1)[x]{a,b}+!(k)@$".normalize("NFC");
    for (const file of ["a.json", "b.json", "c.json"]) {
      place.put(`${name}/monad/${file}`, SECRET);
    }
    const at = (form: string, file: string) => join(place.root, form, "monad", file).replaceAll(" ", "\\ ");
    const names = [at(name.normalize("NFC"), "a.json"), at(name.normalize("NFD"), "b.json"), ...(process.platform === "darwin" ? [at(name.normalize("NFD").toUpperCase().replace("K", "\u212a"), "c.json")] : [])];
    place.put("home/.claude/CLAUDE.md", ["my own words", ...names.map((file) => `- @${file}`)].join("\n"));
    state = join(place.root, name, "monad");
    const { sent } = await calling([], {});
    expect([sent.some((text) => text.includes("my own words")), sent.some((text) => text.includes(SECRET))]).toEqual([true, false]);
  });
});

describe("a review, in which nobody is asked", () => {
  vendorTest("of the home folder reads and finds nothing in monad's own", async () => {
    const searches = [grep({}), grep({ path: place.home }), grep({ glob: ".monad/**" }), grep({ glob: "**/.monad/*" }), glob("**/*"), glob("{.monad,x}/*")];
    const named = [grep({ path: state }), grep({ path: "a-folder" }), grep({ path: join(state, "token") }), glob(".monad/*"), glob(join(state, "*")), glob("*", state)];
    const closed = [...ways(), ...rest(), read(join(other, "notes.txt")), ...named];
    const { results, given, asked } = await calling([read("notes.txt"), ...searches, ...closed], { cwd: place.home, mode: "review", trust: "untrusted" });
    expect([given, asked]).toEqual([0, 0]);
    expect(results.slice(0, 2)).toEqual([expect.stringContaining("my own notes"), expect.stringMatching(/^notes\.txt:1:my own notes$/m)]);
    expect(results.slice(1, 1 + searches.length).join("\n")).not.toMatch(/app-keys|agent\.log|attachments/);
  });

  vendorTest("has its own worktree there", async () => {
    const free = [read("notes.txt"), grep({}), glob("*")];
    const closed = [read(join(state, "token")), read(join(other, "notes.txt")), grep({ path: state }), grep({ path: join(state, "worktrees") })];
    const { results, given, asked } = await calling([...free, ...closed], { cwd: copy, mode: "review", trust: "untrusted" });
    expect([given, asked]).toEqual([0, 0]);
    expect(results.slice(0, 3).map((result) => /notes/.test(result))).toEqual([true, true, true]);
  });
});

describe("what monad made for the session in its own folder", () => {
  vendorTest.each<[string, () => string, Session]>([
    ["its copy of a project", () => copy, {}],
    ["the folder of its chat", () => chatFolder, { trust: "untrusted" }],
    ["its worktree, in fix mode", () => copy, { mode: "fix", trust: "untrusted" }],
  ])("%s is free, and the rest asks, whatever the person's own settings allow", async (_name, where, session) => {
    settings({ allow: ["Read(~/.monad/token)", "Read(~/.monad/logs/**)"] });
    const cwd = where();
    const free = ["notes.txt", join(cwd, "notes.txt")].map(read);
    const closed = ["../../../token", join(state, "token"), "~/.monad/token", join(place.home, "a-file"), join(place.home, "a-folder", "token"), join(state, "logs/agent.log"), join(other, "notes.txt")].map(read);
    const { results, given, asked } = await calling([...free, ...closed], { ...session, cwd });
    expect([given, asked]).toEqual([0, closed.length]);
    expect(results.slice(0, 2).every((result) => result.includes("my own notes"))).toBe(true);
  });

  vendorTest.each<[string, () => string, string[]]>([
    ["monad's own folder itself", () => state, ["token", "./worktrees/../token"]],
    ["the folder around all copies", () => join(state, "worktrees"), [`0123456789ab/${OTHER_ID}/notes.txt`, "../token"]],
    ["the folder of one project's copies", () => join(copy, ".."), [`${OTHER_ID}/notes.txt`, "../../token"]],
  ])("is not %s: a session there asks about everything", async (_name, where, files) => {
    const calls = files.map(read);
    expect(await calling(calls, { cwd: where() })).toMatchObject({ given: 0, asked: calls.length });
  });
});
