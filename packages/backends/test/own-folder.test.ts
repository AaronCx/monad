import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { chat, PHONE } from "./fixtures/chat.ts";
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
}

/** What becomes of these calls in one answer: what each gave the model, how many gave it what is monad's, and how many questions there were. */
async function calling(calls: ToolCall[], { permissions = "ask", answer = "no", ...record }: Session) {
  const session = await chat(place, calls, { answer, record, stateDir: state });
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
