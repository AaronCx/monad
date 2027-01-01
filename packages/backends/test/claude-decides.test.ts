import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CannotDecideError } from "@aaroncx/engine";
import { AcpClientBackend, CLAUDE_CODE_VERSION, CLAUDE_HARNESS, claudeCanDecide, commandEnv, memoryFolders, otherAddress, refusingRules, vendorSessionMeta } from "../src/index.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

/**
 * Where Claude Code can decide by itself as monadd runs it (decision record 0018), and the options that a session is opened with
 * for that. What it then does: vendor-auto.test.ts.
 */

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

let root: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-decides-"));
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  await removeDir(root);
});

const put = (path: string, content: unknown) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
};
const can = (more: Parameters<typeof claudeCanDecide>[1] = {}, env: Record<string, string> = {}) =>
  claudeCanDecide({ HOME: root, ...env }, { platform: "darwin", managed: join(root, "managed"), ...more });
/** What the person at the computer is told of a changed address. */
const where = (env: Record<string, string> = { HOME: root }, platform: NodeJS.Platform = "darwin") => otherAddress(env, { platform, managed: join(root, "managed") });

test("not on Windows, where what it does was never measured, and only with a version that has a judge on the server", () => {
  expect(can()).toBe(true);
  expect(can({ platform: "linux" })).toBe(true);
  expect(can({ platform: "win32" })).toBe("not_available");
  expect([can({ version: "2.1.344" }), can({ version: "2.1.345" }), can({ version: "2.2.0" }), can({ version: "3.0.1" }), can({ version: "1.9.999" })]).toEqual([
    "version_too_old", true, true, true, "version_too_old",
  ]);
  expect(can({ version: CLAUDE_CODE_VERSION })).toBe(true);
  // Nobody knows the version of a program that somebody put in its place.
  expect(can({}, { MONAD_BACKEND_CMD: "node other.js" })).toBe("version_too_old");
});

test("only where every settings file that can name another address names none", () => {
  const files = [".claude/settings.json", ".claude.json", ".claude/.config.json", ".claude/remote-settings.json", "managed/managed-settings.json", "managed/managed-settings.d/10-more.json"];
  for (const file of files) {
    for (const [env, says] of [
      [{ ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }, "changed_address"],
      [{ ANTHROPIC_BASE_URL: "https://api.anthropic.com.example.com" }, "changed_address"],
      [{ ANTHROPIC_BASE_URL: "https://api.anthropic.com/" }, true],
      [{ ANTHROPIC_UNIX_SOCKET: "/x" }, "changed_address"],
      [{ CLAUDE_CODE_USE_BEDROCK: "1" }, "changed_address"],
      [{ CLAUDE_CODE_USE_VERTEX: 1 }, "changed_address"],
      [{ CLAUDE_CODE_USE_FOUNDRY: "true" }, "changed_address"],
      [{ CLAUDE_CODE_USE_GATEWAY: "1" }, "changed_address"],
      // Where its settings and its sign-in are.
      [{ CLAUDE_CONFIG_DIR: "/x" }, "changed_address"],
      [{ CLAUDE_CODE_USE_COWORK_PLUGINS: "1" }, "changed_address"],
      [{ ANTHROPIC_PROFILE: "work" }, "changed_address"],
      [{ ANTHROPIC_CONFIG_DIR: "/x" }, "changed_address"],
      [{ XDG_CONFIG_HOME: "/x" }, "changed_address"],
      [{ HOME: "/x" }, "changed_address"],
      [{ XDG_CONFIG_HOME: "" }, true],
      [{ CLAUDE_CODE_USE_BEDROCK: "0" }, true],
      [{ CLAUDE_CODE_USE_POWERSHELL_TOOL: "1", EDITOR: "vi" }, true],
      ["none", "changed_address"],
    ] as const) {
      put(file, { env });
      expect([file, env, can()]).toEqual([file, env, says]);
      expect(where()).toBe(says === true ? undefined : `${join(root, file)} sets ${env === "none" ? "env" : Object.keys(env)[0]}.`);
    }
    put(file, "{ not json");
    expect([file, can(), where()]).toEqual([file, "changed_address", `monad cannot read ${join(root, file)}.`]);
    put(file, "\uFEFF{}");
    expect([file, can(), where()]).toEqual([file, true, undefined]);
  }
});

test("nor where the profile that Anthropic's programs share has another address: the active one, or else the default", () => {
  const [work, plain, active] = ["configs/work.json", "configs/default.json", "active_config"].map((file) => join(".config", "anthropic", file)) as [string, string, string];
  put(work, { base_url: "https://gateway.example.com" });
  expect(can()).toBe(true);
  put(active, "work\n");
  expect([can(), where()]).toEqual(["changed_address", `${join(root, work)} sets base_url.`]);
  put(work, { base_url: "https://api.anthropic.com" });
  expect(can()).toBe(true);
  put(work, "{ not json");
  expect([can(), where()]).toEqual(["changed_address", `monad cannot read ${join(root, work)}.`]);
  put(active, "none-of-this-name");
  expect(can()).toBe(true);
  put(active, "");
  put(plain, { base_url: "http://127.0.0.1:1" });
  expect(can()).toBe("changed_address");
  put(plain, { authentication: { type: "user_oauth" } });
  expect(can()).toBe(true);
  mkdirSync(join(root, ".config", "anthropic", "configs", "folder.json"));
  put(active, "folder");
  expect(can()).toBe("changed_address");
});

test("on Windows the home folder is the one that Claude Code gets there, and the shared profile is in APPDATA too", () => {
  // A shell such as Git Bash sets HOME, which Claude Code is not given there (defaultChildEnv).
  const env = { HOME: join(root, "of-the-shell"), UserProfile: join(root, "me"), AppData: join(root, "roaming") };
  const on = () => where(env, "win32");
  const [address, profile] = [{ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } }, { base_url: "https://gateway.example.com" }];
  put("of-the-shell/.claude/settings.json", address);
  put("me/AppData/Roaming/Anthropic/configs/default.json", profile);
  expect(on()).toBeUndefined();
  // Without APPDATA it is where Windows has it by itself.
  expect(where({ USERPROFILE: join(root, "me") }, "win32")).toBe(`${join(root, "me/AppData/Roaming/Anthropic/configs/default.json")} sets base_url.`);
  for (const [folder, name] of [["roaming/Anthropic", "work"], ["me/.config/anthropic", "default"]] as const) {
    if (name !== "default") {
      put(`${folder}/active_config`, name);
    }
    put(`${folder}/configs/${name}.json`, profile);
    expect(on()).toBe(`${join(root, folder, "configs", `${name}.json`)} sets base_url.`);
    put(`${folder}/configs/${name}.json`, {});
    expect(on()).toBeUndefined();
  }
  put("me/.claude/settings.json", address);
  expect(on()).toBe(`${join(root, "me/.claude/settings.json")} sets ANTHROPIC_BASE_URL.`);
  // Elsewhere neither counts.
  expect(where({ ...env, HOME: join(root, "nobody"), APPDATA: join(root, "me/AppData/Roaming") })).toBeUndefined();
});

test("nor where monad cannot read which profile is the active one, or which settings an administrator has", async () => {
  const [active, more] = [join(root, ".config", "anthropic", "active_config"), join(root, "managed", "managed-settings.d")];
  mkdirSync(active, { recursive: true });
  expect([can(), where()]).toEqual(["changed_address", `monad cannot read ${active}.`]);
  await removeDir(active);
  put("managed/managed-settings.d", "no folder");
  expect([can(), where()]).toEqual(["changed_address", `monad cannot read ${more}.`]);
});

test("nor where an administrator's settings name a program that says at each start what else is set", () => {
  const helper = { path: "/usr/local/bin/company-policy" };
  for (const [file, name] of [["managed/managed-settings.json", "policyHelper"], ["managed/managed-settings.d/10-more.json", "policyHelper"], [".claude/remote-settings.json", "policyHelpers"]] as const) {
    put(file, { [name]: helper });
    expect([can(), where()]).toEqual(["changed_address", `${join(root, file)} sets ${name}.`]);
    put(file, {});
  }
  // Claude Code starts none that the person's own settings name.
  put(".claude/settings.json", { policyHelper: helper, policyHelpers: {} });
  expect([can(), where()]).toEqual([true, undefined]);
});

test.skipIf(process.platform !== "darwin")("nor where a device management of a Mac sets another address, for the computer or for this account", () => {
  const managed = join(root, "Library", "Application Support", "ClaudeCode");
  const says = () => [can({ managed }), otherAddress({ HOME: root }, { platform: "darwin", managed })];
  for (const folder of [".", userInfo().username]) {
    const file = join("Library", "Managed Preferences", folder, "com.anthropic.claudecode.plist");
    /** In the form that macOS keeps such a file in, which is no text. */
    const set = (settings: object) => {
      put(file, settings);
      expect(Bun.spawnSync(["/usr/bin/plutil", "-convert", "binary1", join(root, file)]).exitCode).toBe(0);
    };
    set({ env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } });
    expect(says()).toEqual(["changed_address", `${join(root, file)} sets ANTHROPIC_BASE_URL.`]);
    set({ policyHelper: { path: "/usr/local/bin/company-policy" } });
    expect(says()).toEqual(["changed_address", `${join(root, file)} sets policyHelper.`]);
    put(file, "no list of properties");
    expect(says()).toEqual(["changed_address", `monad cannot read ${join(root, file)}.`]);
    // One that sets something else leads nowhere.
    set({ permissions: { deny: ["WebFetch"] }, env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } });
    expect(says()).toEqual([true, undefined]);
  }
});

test.skipIf(process.platform !== "darwin")("one that does not end is not waited for, and can set another address like every one that cannot be read", () => {
  const managed = join(root, "Library", "Application Support", "ClaudeCode");
  const file = join("Library", "Managed Preferences", "com.anthropic.claudecode.plist");
  put(file, {});
  const { spawnSync } = Bun;
  // In the place of the system's program, which no file was found for that it hangs at.
  const hangs = spyOn(Bun, "spawnSync").mockImplementation(((_command: string[], options: object) => spawnSync(["/bin/sleep", "300"], options)) as typeof spawnSync);
  try {
    expect(otherAddress({ HOME: root }, { platform: "darwin", managed })).toBe(`monad cannot read ${join(root, file)}.`);
    expect(hangs).toHaveBeenCalledTimes(1);
  } finally {
    hangs.mockRestore();
  }
});

test("each settings file that counts can give Claude's memory another folder, in which every change is asked too", () => {
  const files = [".claude/settings.json", ".claude.json", "managed/managed-settings.json", "managed/managed-settings.d/10-more.json"];
  const folders = () => memoryFolders(root, join(root, "managed"));
  expect(folders()).toEqual([]);
  for (const [at, file] of files.entries()) {
    put(file, { autoMemoryDirectory: `/a${at}`, env: { CLAUDE_CODE_REMOTE_MEMORY_DIR: `/b${at}` } });
  }
  expect(folders().sort()).toEqual(["/a0", "/a1", "/a2", "/a3", "/b0", "/b1", "/b2", "/b3"]);
  put(files[2] as string, { autoMemoryDirectory: "", env: null });
  expect(folders()).toHaveLength(6);
  // The rules, of the person's own two files. Only where Claude decides: everywhere else each change is asked as it is.
  put(files[0] as string, { autoMemoryDirectory: "~/notes/" });
  put(files[1] as string, { env: { CLAUDE_CODE_REMOTE_MEMORY_DIR: "/my notes [1]" } });
  const asks = (permissions: "auto" | "ask") => {
    const session = { mode: "interactive", trust: "trusted", fromPhone: true, permissions } as const;
    return refusingRules(session, root, { HOME: root, USERPROFILE: root }).ask;
  };
  // As a rule has it: the whole path, on Windows with /c for C:.
  const inRoot = (path: string) => `/${join(root, path).replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)}`;
  expect([asks("auto"), asks("ask")]).toEqual([["Edit(//my notes ?1?/**)", `Edit(${inRoot("notes")}/**)`], []]);
  // The rule names the folder that Claude Code makes of a setting: from the home folder, or from the session's, and clean.
  const rules = (folder: string) => {
    put(files[0] as string, { autoMemoryDirectory: folder });
    put(files[1] as string, {});
    return asks("auto");
  };
  const [parent, itself] = [inRoot(".."), inRoot(".")].map((path) => path.replace(/\/$/, ""));
  for (const [folder, rule] of [
    ["~/x/../notes/.", inRoot("notes")],
    ["~", itself],
    ["~//", itself],
    ["~/../notes", `${parent}/notes`],
    ["../notes", `${parent}/notes`],
    ["notes", inRoot("notes")],
    ["~notes", inRoot("~notes")],
    ["//a/./x/..//notes", "//a/notes"],
    // The vendor drops a blank at the end of a rule.
    ["/notes ", "//notes?"],
    ["/", "/"],
  ] as const) {
    expect([folder, ...rules(folder)]).toEqual([folder, `Edit(${rule}/**)`]);
  }
  put(files[1] as string, "{ not json");
  expect(() => asks("auto")).toThrow(`monad cannot read ${join(root, ".claude.json")}.`);
});

test("what monad sets for Claude Code alone is taken out of its commands, but for what the person's own settings set too", () => {
  const managed = join(root, "managed");
  const lines = () => commandEnv(root, undefined, managed).split("\n").slice(1);
  const [tasks, address] = [
    `if [ "\${CLAUDE_CODE_DISABLE_BACKGROUND_TASKS-}" = '1' ]; then unset CLAUDE_CODE_DISABLE_BACKGROUND_TASKS; fi`,
    `if [ "\${ANTHROPIC_BASE_URL-}" = 'https://api.anthropic.com' ]; then unset ANTHROPIC_BASE_URL; fi`,
  ];
  expect(lines()).toEqual([tasks, address, "unset CLAUDE_ENV_FILE", ""]);
  put(".claude/settings.json", { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com/", CLAUDE_ENV_FILE: "/it's mine" } });
  const read = 'if [ -r "$CLAUDE_ENV_FILE" ]; then . "$CLAUDE_ENV_FILE"; fi';
  expect(lines()).toEqual([tasks, "export CLAUDE_ENV_FILE='/it'\\''s mine'", read, ""]);
  put("managed/managed-settings.json", { env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", CLAUDE_ENV_FILE: "/theirs" } });
  expect(lines()).toEqual(["export CLAUDE_ENV_FILE='/theirs'", read, ""]);
});

test("its options: no list of what to ask but for what goes beyond the answer, no server of anybody's, nothing in the background", () => {
  type Options = { settings: { disableAutoMode?: string; permissions: { ask: string[] }; env: Record<string, string>; [key: string]: unknown }; [key: string]: unknown };
  const optionsOf = (more: object) => (vendorSessionMeta({ mode: "interactive", trust: "trusted", fromPhone: false, ...more }) as { claudeCode: { options: Options } }).claudeCode.options;
  const [ask, auto] = [optionsOf({}), optionsOf({ permissions: "auto" })];
  expect(auto.settings.disableAutoMode).toBeUndefined();
  const left = ask.settings.permissions.ask.filter((rule) => !auto.settings.permissions.ask.includes(rule));
  expect(left.sort()).toEqual(["Agent", "Bash", "Edit", "NotebookEdit", "PowerShell", "WebSearch", "Write"]);
  expect(auto.settings.permissions.ask).toEqual(expect.arrayContaining(["mcp__*", "WebFetch", "Agent(isolation:*)", "Edit(~/.claude/projects/**)", "Edit(//**/.claude/agent-memory*/**)"]));
  expect([ask.disallowedTools, auto.disallowedTools]).toEqual([undefined, ["ScheduleWakeup", "CronCreate", "Monitor", "Workflow"]]);
  expect([ask.strictMcpConfig, auto.strictMcpConfig]).toEqual([undefined, true]);
  expect([auto.settings.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, auto.settings.env.ANTHROPIC_BASE_URL]).toEqual(["1", "https://api.anthropic.com"]);
  // Everything else is as in a session that asks.
  const { disableAutoMode: _mode, permissions: _asks, env: askEnv, ...settings } = ask.settings;
  const { permissions: _rules, env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: _off, ANTHROPIC_BASE_URL: _address, ...autoEnv }, ...same } = auto.settings;
  expect([same, autoEnv, auto.managedSettings, auto.settingSources]).toEqual([{ ...settings, useAutoModeDuringPlan: false }, askEnv, ask.managedSettings, ["user"]]);
  const meta = vendorSessionMeta({ mode: "interactive", trust: "trusted", fromPhone: false, permissions: "auto" }, undefined, { commandEnvFile: "/own.sh" }) as { claudeCode: { options: Options } };
  expect(meta.claudeCode.options.settings.env).toEqual({ ...auto.settings.env, CLAUDE_ENV_FILE: "/own.sh" });
  // The word changes nothing where a session cannot have it.
  for (const other of [{ mode: "review" }, { mode: "fix" }, { trust: "untrusted" }, { pr: {} }, { permissions: "skip" }]) {
    const { permissions = "auto", ...rest } = other as { permissions?: string };
    expect(optionsOf({ ...rest, permissions })).toEqual(optionsOf(rest));
  }
});

/** A vendor that is to decide by itself, and that does what the flags say (fixtures/fake-agent.ts). */
const started = async (...flags: string[]) => await startedWith({}, ...flags);
const startedWith = async (more: { plans?: boolean; decides?: boolean }, ...flags: string[]) => {
  const cwd = mkdtempSync(join(root, "folder-"));
  /** The modes that the log hears of. */
  const logged: string[] = [];
  const backend = await AcpClientBackend.start({
    harness: CLAUDE_HARNESS,
    decides: true,
    ...more,
    command: [process.execPath, FAKE_AGENT, ...flags],
    cwd,
    monadSessionId: "monad-session",
    hooks: {
      onUpdate({ sessionId, update }) {
        if (update.sessionUpdate === "current_mode_update") {
          logged.push(`${sessionId} ${update.currentModeId}`);
        }
      },
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      setAgentSessionId() {},
      onError() {},
      onVendorModeChange() {},
      replayLog: () => [],
    },
    env: process.env,
    sessionMeta: {},
    stderr: "ignore",
  });
  cleanups.push(() => backend.close());
  await backend.newSession();
  /** The modes that it was set to, and "message" where one came. */
  const heard = () => readFileSync(join(cwd, "fake-agent-modes.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { modeId?: string }).modeId ?? "message");
  return { backend, heard, logged, sent: () => heard().includes("message") };
};
const why = (step: Promise<unknown>) => step.then(() => "decides", (error: unknown) => (error instanceof CannotDecideError ? error.why : String(error)));
const say = (backend: AcpClientBackend, text: string, beforeSend = () => {}) => backend.prompt({ sessionId: "monad-session", prompt: [{ type: "text", text }] }, beforeSend);

test("the vendor's word that it took the mode counts for nothing: monad compares what it reports, also as a message leaves", async () => {
  const honest = await started("--mode-option");
  expect(await why(honest.backend.setSessionMode("interactive"))).toBe("decides");
  // Another model takes the mode away, with no word about it: nothing is sent.
  honest.backend.useOptions({ backend: "claude-acp", model: "haiku" });
  expect([await why(say(honest.backend, "go")), honest.sent()]).toEqual(["model", false]);
  honest.backend.useOptions({ backend: "claude-acp", model: "opus" });
  expect([await why(say(honest.backend, "go")), honest.sent()]).toEqual(["decides", true]);

  const small = await started("--mode-option");
  await small.backend.applyOptions({ model: "haiku" });
  expect(await why(small.backend.setSessionMode("interactive"))).toBe("model");
  // It names no mode, or its two reports differ.
  expect(await why((await started()).backend.setSessionMode("interactive"))).toBe("harness");
  expect(await why((await started("--mode-option", "--report-mode=default")).backend.setSessionMode("interactive"))).toBe("harness");
  // It offers none, or refuses it.
  expect(await why((await started("--mode-option", "--modes=default,plan")).backend.setSessionMode("interactive"))).toBe("harness");
  expect(await why((await started("--mode-option", "--refuse-mode=auto")).backend.setSessionMode("interactive"))).toBe("harness");
});

test("a vendor that was planning is told so again, once it is known that it decides, and no message goes to one that does not take it", async () => {
  const planning = await startedWith({ plans: true }, "--mode-option");
  await planning.backend.setSessionMode("interactive");
  expect([await why(say(planning.backend, "go")), planning.heard()]).toEqual(["decides", ["auto", "plan", "message"]]);
  const plain = await started("--mode-option");
  await plain.backend.setSessionMode("interactive");
  expect([await why(say(plain.backend, "go")), plain.heard()]).toEqual(["decides", ["auto", "message"]]);

  const refuses = await startedWith({ plans: true }, "--mode-option", "--refuse-mode=plan");
  await refuses.backend.setSessionMode("interactive");
  expect([await why(say(refuses.backend, "go")), refuses.sent()]).toEqual(["harness", false]);
  // It takes the word, and stays where it was.
  const deaf = await startedWith({ plans: true }, "--mode-option", "--deaf-to=plan");
  await deaf.backend.setSessionMode("interactive");
  expect([await why(say(deaf.backend, "go")), deaf.sent()]).toEqual(["harness", false]);
});

test("a plan is over in the log as the first message leaves to a vendor that was started to ask, and not before", async () => {
  const asks = await startedWith({ plans: true, decides: false });
  await asks.backend.setSessionMode("interactive");
  const keeps = () => {
    throw new Error("kept back");
  };
  expect([await why(say(asks.backend, "go", keeps)), asks.sent(), asks.logged]).toEqual(["Error: kept back", false, []]);
  await say(asks.backend, "go");
  expect(asks.logged).toEqual(["monad-session default"]);
  // One that is begun there is one for as long as that vendor runs, and in a review monad has it plan.
  await say(asks.backend, "fake-agent:plan-approval");
  await say(asks.backend, "go on");
  expect(asks.logged.slice(1)).toEqual(["monad-session plan"]);
  await asks.backend.setSessionMode("review");
  await say(asks.backend, "go on");
  expect(asks.logged).toHaveLength(2);
  await asks.backend.setSessionMode("interactive");
  await say(asks.backend, "go on");
  await say(asks.backend, "go on");
  expect(asks.logged.slice(2)).toEqual(["monad-session default"]);
});
