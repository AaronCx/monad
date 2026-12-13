import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGitEnv } from "../src/index";

/**
 * safeGitEnv turns off, by name, the commands the user's git config gives
 * git to run. What git does with the result is in own-git.test.ts here and in
 * the worktree and vendor tests of packages/engine and packages/backends.
 */

let dir: string;
/** This process's environment without this machine's own git config. */
let env: Record<string, string | undefined>;

function config(...args: string[]): void {
  execFileSync("git", ["config", ...args], { cwd: dir, env: env as NodeJS.ProcessEnv });
}

/** The settings after the three fixed ones, as "key=value". */
async function named(from = env): Promise<string[]> {
  const set = await safeGitEnv(dir, from);
  const first = Number(from.GIT_CONFIG_COUNT ?? 0);
  return Array.from(
    { length: Number(set.GIT_CONFIG_COUNT) - first },
    (_, i) => `${set[`GIT_CONFIG_KEY_${first + i}`]}=${set[`GIT_CONFIG_VALUE_${first + i}`]}`,
  ).slice(3);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-git-env-"));
  env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q"], { cwd: dir });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a config that names no command adds nothing", async () => {
  config("diff.renames", "copies");
  expect(await named()).toEqual([]);
});

test("every hook of the config is disabled by its name, once, from any config file", async () => {
  config("hook.team.event", "post-checkout");
  config("--add", "hook.team.event", "post-merge");
  config("hook.team.command", "./tools/hook.sh");
  config("hook.Lint.a=b.command", "./tools/lint.sh");
  writeFileSync(join(dir, ".gitconfig"), '[hook "global"]\n\tevent = pre-commit\n\tcommand = x\n');
  expect((await named()).sort()).toEqual([
    "hook.Lint.a=b.enabled=false",
    "hook.global.enabled=false",
    "hook.team.enabled=false",
  ]);
});

test("settings the environment already numbers keep their place, and its hooks count", async () => {
  const given = {
    ...env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "hook.given.command",
    GIT_CONFIG_VALUE_0: "x",
  };
  expect(await named(given)).toEqual(["hook.given.enabled=false"]);
  expect((await safeGitEnv(dir, given)).GIT_CONFIG_COUNT).toBe("5");
});

test("where there is no git to ask, the fixed settings stand alone", async () => {
  config("hook.team.command", "x");
  const others = Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH");
  expect(await named({ ...Object.fromEntries(others), PATH: dir })).toEqual([]);
});

test("a config git cannot read fails, instead of passing as one that names nothing", async () => {
  writeFileSync(join(dir, ".gitconfig"), "[hook\n");
  await expect(safeGitEnv(dir, env)).rejects.toThrow("git config failed");
});
