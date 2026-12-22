import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGitEnv } from "../src/index";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * safeGitEnv turns off, by name, the commands the user's git config gives
 * git to run. What git then does with hooks is in own-git.test.ts here and in
 * the worktree and vendor tests of packages/engine and packages/backends.
 */

let dir: string;
/** This process's environment without this machine's own git config. */
let env: Record<string, string | undefined>;

function git(args: string[], extra: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...env, ...extra } as NodeJS.ProcessEnv,
  });
}

function config(...args: string[]): void {
  git(["config", ...args]);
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
  git(["init", "-q", "-b", "main"]);
});

afterEach(async () => {
  await removeDir(dir);
});

test("a config that names no command adds nothing", async () => {
  config("diff.renames", "copies");
  config("diff.words.xfuncname", "^fn");
  config("filter.x.required", "true");
  config("merge.ff", "false");
  config("merge.m.name", "a driver of the user's");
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

test.skipIf(process.platform === "win32")("a config that never ends fails too, and git ends with it", async () => {
  rmSync(join(dir, ".git", "config"));
  execFileSync("mkfifo", [join(dir, ".git", "config")]); // An unpacked archive can bring a pipe.
  await expect(safeGitEnv(dir, env)).rejects.toThrow("git config failed");
}, 60_000);

describe("a repository whose own config can be a stranger's", () => {
  const write = (args: string[]) => ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args, "--allow-empty", "-m", "x"];

  /** Whose programs git runs for `args`: each leaves its name. */
  function whose(args: string[], extra: Record<string, string> = {}): string[] {
    const log = join(dir, "ran.log");
    rmSync(log, { force: true });
    spawnSync("git", args, { cwd: dir, env: { ...env, ...extra } as NodeJS.ProcessEnv });
    return existsSync(log) ? [...new Set(readFileSync(log, "utf8").trim().split("\n"))] : [];
  }

  function program(name: string): string {
    const at = join(dir, `${name}.sh`).replaceAll("\\", "/");
    writeFileSync(at, `#!/bin/sh\necho ${name} >> '${dir.replaceAll("\\", "/")}/ran.log'\n`, { mode: 0o755 });
    return at;
  }

  test("none of its programs signs or checks a signature, also below it, and the user's own do", async () => {
    git(write(["commit"]));
    const signed = git(["cat-file", "commit", "HEAD"]).replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n");
    writeFileSync(join(dir, "signed"), signed);
    git(["update-ref", "HEAD", git(["hash-object", "-t", "commit", "-w", "signed"]).trim()]);
    const theirs = program("theirs");
    config("log.showSignature", "true");
    config("gpg.x509.program", theirs);
    config("gpg.ssh.defaultKeyCommand", theirs);
    // An included file and the one of a worktree are the repository's as well.
    config("include.path", "more");
    git(["config", "-f", ".git/more", "gpg.openpgp.program", theirs]);
    git(["init", "-q", "below"]);
    git(["-C", "below", "config", "extensions.worktreeConfig", "true"]);
    git(["-C", "below", "config", "--worktree", "gpg.program", theirs]);
    const runs = [
      ["log", "--oneline"],
      ["show", "--stat"],
      ["-c", "log.showSignature=false", "log", "--format=%G?"],
      write(["commit", "-S"]),
      write(["-c", "gpg.format=x509", "commit", "-S"]),
      write(["-c", "gpg.format=ssh", "commit", "-S"]),
      write(["-C", "below", "commit", "-S"]),
    ];
    expect(runs.map((args) => whose(args))).toEqual(runs.map(() => ["theirs"]));

    const mine = program("mine");
    // gpg.program is another name of the first.
    for (const key of ["gpg.openpgp.program", "gpg.x509.program", "gpg.ssh.defaultKeyCommand"]) {
      git(["config", "--global", key, mine]);
    }
    const safe = await safeGitEnv(dir, env, { strangersConfig: true });
    expect(runs.map((args) => whose(args, safe))).toEqual(runs.map(() => ["mine"]));
    // Without it, as in a review, the repository is the user's own, and so is what its config names.
    expect(whose(["log"], await safeGitEnv(dir, env))).toEqual(["theirs"]);
  });

  test("where the user names no program it is git's own, whatever the repository or its worktree says", async () => {
    config("extensions.worktreeConfig", "true");
    config("--worktree", "gpg.ssh.program", "./theirs.sh");
    config("gpg.program", "./theirs.sh");
    const safe = await safeGitEnv(dir, env, { strangersConfig: true });
    const value = (key: string) => git(["config", key], safe).trim();
    expect(["gpg.program", "gpg.x509.program", "gpg.ssh.program", "gpg.ssh.defaultKeyCommand"].map(value)).toEqual(["gpg", "gpgsm", "ssh-keygen", ""]);
  });

  test("a commit starts no maintenance, which can run a program of its config", async () => {
    const trace = (extra: Record<string, string>) =>
      spawnSync("git", write(["commit"]), { cwd: dir, encoding: "utf8", env: { ...env, ...extra, GIT_TRACE: "1" } as NodeJS.ProcessEnv }).stderr;
    expect(trace({})).toContain("maintenance run");
    expect(trace(await safeGitEnv(dir, env, { strangersConfig: true }))).not.toContain("maintenance run");
  });
});

// Attributes pick a driver by its name: the pull request's .gitattributes, or
// the user's own .git/info/attributes as here. The command the name stands for
// can be a file of the worktree: a relative path, or `python -m <module>`.
describe("filter and diff drivers", () => {
  let log: string;

  beforeEach(() => {
    log = join(dir, "canary.log").replaceAll("\\", "/");
    config("core.autocrlf", "false");
    mkdirSync(join(dir, "sub"));
    write("one");
    git(["add", "a.nb", "b.bin", "sub"]);
    write("two");
    writeFileSync(join(dir, ".git/info/attributes"), "*.nb filter=f diff=d\n*.bin diff=d\n");
  });

  function write(word: string): void {
    // With a byte that is not UTF-8: text in another encoding is no binary.
    writeFileSync(join(dir, "a.nb"), Buffer.from(`${word}\n\xe9\n`, "latin1"));
    writeFileSync(join(dir, "b.bin"), `\0${word}\n`);
    writeFileSync(join(dir, "sub/c.nb"), `${word}\n`);
  }

  /** Whether `args` runs the command under `key`, which also leaves a canary. */
  function runs(args: string[], extra?: Record<string, string>): boolean {
    rmSync(log, { force: true });
    spawnSync("git", args, { cwd: dir, env: { ...env, ...extra } as NodeJS.ProcessEnv });
    return existsSync(log);
  }

  test.each([
    ["filter.f.clean", "cat"],
    // Does not speak the protocol, so git fails where it runs it.
    ["filter.f.process", "false"],
  ])("%s does not run, nor fail the command that needs it", async (key, command) => {
    config(key, `echo ran >> '${log}'; ${command}`);
    config("filter.f.required", "true");
    expect(runs(["add", "a.nb"])).toBe(true);

    const safe = await safeGitEnv(dir, env);
    write("three");
    expect(runs(["add", "a.nb"], safe)).toBe(false);
    expect(git(["show", ":a.nb"], safe)).toStartWith("three\n");
  });

  test("filters stay on where the caller keeps them", async () => {
    config("filter.f.clean", "cat");
    config("hook.team.command", "x");
    const added = Object.values(await safeGitEnv(dir, env, { keepFilters: true }));
    expect(added.filter((value) => /^(filter|hook)\./.test(value))).toEqual(["hook.team.enabled"]);
  });

  test.each([
    ["diff.d.textconv", "cat"],
    ["diff.d.command", "true"],
    ["diff.external", "true"],
  ])("%s does not run, and the diff still shows the change", async (key, command) => {
    config(key, `echo ran >> '${log}'; ${command}`);
    config("diff.d.cachetextconv", "true");
    expect(runs(["diff"])).toBe(true);
    const refs = git(["for-each-ref"]);

    const safe = await safeGitEnv(dir, env);
    // git starts an external diff at the top, with paths from there.
    for (const args of [["diff"], ["-C", "sub", "diff"]]) {
      expect(runs(args, safe)).toBe(false);
      const printed = git(args, safe);
      expect(printed.match(/^-one$/gm)).toHaveLength(2);
      expect(printed.match(/^\+two$/gm)).toHaveLength(2);
      expect(printed).toContain("sub/c.nb");
      // Binary content is named, not printed.
      expect(printed).not.toContain("\0");
      expect(printed).toContain("b.bin");
    }
    // Nor is anything written over the cache of the driver's real output.
    expect(git(["for-each-ref"])).toBe(refs);
  });
});

/** Whether this git can show a merge by merging it again (2.36 on). */
const REMERGES = (() => {
  const [, major, minor] = /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8" })) ?? [];
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 36);
})();

// A merge driver runs where git merges a file, and that is not only a merge
// someone asked for: with log.diffMerges=remerge a `git show -m`, which only
// reads, merges each merge commit again. The pull request's attributes pick
// the driver, and its command can be a file of the worktree, as
// `npx npm-merge-driver` takes node_modules/.bin from there.
describe("merge drivers", () => {
  let log: string;

  beforeEach(() => {
    log = join(dir, "canary.log").replaceAll("\\", "/");
    config("core.autocrlf", "false");
    config("user.name", "fixture");
    config("user.email", "fixture@example.invalid");
    writeFileSync(join(dir, ".git/info/attributes"), "*.lock merge=m\n");
    writeFileSync(join(dir, "a.lock"), "one\ntwo\nthree\n");
    git(["add", "a.lock"]);
    git(["commit", "-q", "-m", "base"]);
    git(["checkout", "-q", "-b", "side"]);
    writeFileSync(join(dir, "a.lock"), "ONE\ntwo\nthree\n");
    git(["commit", "-q", "-a", "-m", "side"]);
    git(["checkout", "-q", "main"]);
    writeFileSync(join(dir, "a.lock"), "one\ntwo\nTHREE\n");
    git(["commit", "-q", "-a", "-m", "main"]);
    // Takes theirs whole, so its work shows in the result.
    config("merge.m.driver", `echo ran >> '${log}'; cat %B > %A`);
  });

  function runs(args: string[], extra?: Record<string, string>): boolean {
    rmSync(log, { force: true });
    spawnSync("git", args, { cwd: dir, env: { ...env, ...extra } as NodeJS.ProcessEnv });
    return existsSync(log);
  }

  test("merge.<name>.driver does not run, and git merges the file itself", async () => {
    expect(runs(["merge", "-q", "--no-edit", "side"])).toBe(true);
    expect(readFileSync(join(dir, "a.lock"), "utf8")).toBe("ONE\ntwo\nthree\n");
    git(["reset", "-q", "--hard", "main@{1}"]);

    const safe = await safeGitEnv(dir, env);
    expect(runs(["merge", "-q", "--no-edit", "side"], safe)).toBe(false);
    expect(readFileSync(join(dir, "a.lock"), "utf8")).toBe("ONE\ntwo\nTHREE\n");
  });

  test.skipIf(!REMERGES)("nor where a log shows a merge by merging it again", async () => {
    const safe = await safeGitEnv(dir, env);
    expect(runs(["merge", "-q", "--no-edit", "side"], safe)).toBe(false);
    config("log.diffMerges", "remerge");
    expect(runs(["show", "-m", "--stat", "HEAD"])).toBe(true);
    expect(runs(["show", "-m", "--stat", "HEAD"], safe)).toBe(false);
  });
});
