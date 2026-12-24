import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLAUDE_CODE_VERSION, claudeCanDecide, vendorSessionMeta } from "../src/index.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

/**
 * Where Claude Code can decide by itself as monadd runs it (decision record 0018), and the options that a session is opened with
 * for that. What it then does: vendor-auto.test.ts.
 */

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-decides-"));
});
afterEach(() => removeDir(root));

const put = (path: string, content: unknown) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
};
const can = (more: Parameters<typeof claudeCanDecide>[1] = {}, env: Record<string, string> = {}) =>
  claudeCanDecide({ HOME: root, ...env }, { platform: "darwin", managed: join(root, "managed"), ...more });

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
  const files = [".claude/settings.json", ".claude.json", ".claude/remote-settings.json", "managed/managed-settings.json", "managed/managed-settings.d/10-more.json"];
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
      [{ CLAUDE_CODE_USE_BEDROCK: "0" }, true],
      [{ CLAUDE_CODE_USE_POWERSHELL_TOOL: "1", EDITOR: "vi" }, true],
      ["none", "changed_address"],
    ] as const) {
      put(file, { env });
      expect([file, env, can()]).toEqual([file, env, says]);
    }
    put(file, "{ not json");
    expect([file, can()]).toEqual([file, "changed_address"]);
    put(file, "\uFEFF{}");
    expect([file, can()]).toEqual([file, true]);
  }
});

test("its options: no list of what to ask but for what goes beyond the answer, no server of anybody's, nothing in the background", () => {
  type Options = { settings: { disableAutoMode?: string; permissions: { ask: string[] }; env: Record<string, string>; [key: string]: unknown }; [key: string]: unknown };
  const optionsOf = (more: object) => (vendorSessionMeta({ mode: "interactive", trust: "trusted", fromPhone: false, ...more }) as { claudeCode: { options: Options } }).claudeCode.options;
  const [ask, auto] = [optionsOf({}), optionsOf({ permissions: "auto" })];
  expect(auto.settings.disableAutoMode).toBeUndefined();
  const left = ask.settings.permissions.ask.filter((rule) => !auto.settings.permissions.ask.includes(rule));
  expect(left.sort()).toEqual(["Agent", "Bash", "Edit", "Monitor", "NotebookEdit", "PowerShell", "WebFetch", "WebSearch", "Write"]);
  expect(auto.settings.permissions.ask).toContain("mcp__*");
  expect([ask.strictMcpConfig, auto.strictMcpConfig]).toEqual([undefined, true]);
  expect(auto.settings.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
  // Everything else is as in a session that asks.
  const { disableAutoMode: _mode, permissions: _asks, env: askEnv, ...settings } = ask.settings;
  const { permissions: _rules, env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: _off, ...autoEnv }, ...same } = auto.settings;
  expect([same, autoEnv, auto.managedSettings, auto.settingSources]).toEqual([settings, askEnv, ask.managedSettings, ["user"]]);
  // The word changes nothing where a session cannot have it.
  for (const other of [{ mode: "review" }, { mode: "fix" }, { trust: "untrusted" }, { pr: {} }, { permissions: "skip" }]) {
    const { permissions = "auto", ...rest } = other as { permissions?: string };
    expect(optionsOf({ ...rest, permissions })).toEqual(optionsOf(rest));
  }
});
