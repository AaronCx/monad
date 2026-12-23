import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorktree, SessionManager, SessionStore, setGitVersion } from "@aaroncx/engine";
import type { SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import {
  defineConfigHooks,
  git,
  type HostileRepo,
  makeHostileRepo,
  RUNS_CONFIG_HOOKS,
} from "../../engine/test/fixtures/hostile-repo.ts";
import { createClaudeBackend, defaultChildEnv, vendorGitEnv } from "../src/index.ts";
import { createNativeBackend } from "../src/native/index.ts";
import { removeDir } from "./fixtures/remove-dir.ts";
import { BACKEND, scriptedModel } from "./native/scripted.ts";

/**
 * The git the vendor runs on its own (decision record 0009). Claude Code
 * runs read-only git without a permission request, so monad's policy never
 * sees it, and git runs hooks and an fsmonitor on a plain `git status`. The
 * environment monad starts the vendor with is what keeps an untrusted
 * session's worktree from supplying them. Every test starts a real child
 * through createClaudeBackend, and that child runs the real git.
 */

const AGENT = fileURLToPath(new URL("./fixtures/git-agent.ts", import.meta.url));

interface GitAnswers {
  root: { code: number; stderr: string };
  planted: { code: number; stderr: string };
  noLazyFetch: string | null;
}

let repo: HostileRepo;
let store: SessionStore;

beforeEach(() => {
  repo = makeHostileRepo();
  store = new SessionStore({ dbPath: ":memory:" });
});

afterEach(() => {
  store.close();
  repo.dispose();
});

/**
 * Starts a session in a worktree of the pull request and says what git did.
 * `env` replaces the child environment claude.ts builds.
 */
async function open(
  session: { mode: SessionMode; trust: TrustLevel; withPr: boolean },
  // With a home of its own: a review reads the user's own settings of the vendor, and none of this machine's here.
  env: Record<string, string | undefined> = { ...defaultChildEnv({}), HOME: repo.root, USERPROFILE: repo.root },
) {
  // The user's fsmonitor script at a path inside the tree; the pull request's
  // post-checkout file stands in for it, which `git status` never runs as a
  // hook.
  git(repo.main, "config", "core.fsmonitor", ".husky/_/post-checkout");
  const { path: cwd } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "vendor-git",
    env: { MONAD_HOME: join(repo.root, "monad-home") },
  });
  // A stale entry: `git status` then rewrites the index, and that fires
  // post-index-change.
  utimesSync(join(cwd, "package.json"), new Date(), new Date("2001-01-01"));
  expect(repo.ran()).toEqual([]);
  const pr: SessionPr = {
    repo: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
    headSha: repo.prSha,
    baseRef: "main",
    baseSha: repo.baseSha,
    title: "a pull request",
  };
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({ command: [process.execPath, AGENT], env }),
  });
  const { mode, trust } = session;
  await manager.create({ cwd, mode, trust, pr: session.withPr ? pr : undefined });
  await manager.shutdown();
  const answers = JSON.parse(readFileSync(join(cwd, "fake-agent-git.json"), "utf8")) as GitAnswers;
  return { answers, ran: repo.ran() };
}

describe("git status run by the vendor of an untrusted session", () => {
  for (const [mode, withPr] of [
    ["review", true],
    ["fix", true],
    ["interactive", false],
  ] as const) {
    test(`${mode}: works in the worktree, and runs nothing the worktree supplies`, async () => {
      const { answers, ran } = await open({ mode, trust: "untrusted", withPr });
      expect(ran).toEqual([]);
      expect(answers.root.code).toBe(0);
      expect(answers.planted.code).not.toBe(0);
      expect(answers.planted.stderr).toContain("bare repository");
      // A pull request's session can need an object that the user's clone does not have yet.
      expect(answers.noLazyFetch).toBe(withPr ? null : "1");
    });
  }

  test("also when the caller gives the child environment", async () => {
    const { answers, ran } = await open(
      { mode: "review", trust: "untrusted", withPr: true },
      { ...process.env, HOME: repo.root, USERPROFILE: repo.root },
    );
    expect(ran).toEqual([]);
    expect(answers.root.code).toBe(0);
  });
});

describe.skipIf(!RUNS_CONFIG_HOOKS)("git status, with hooks the user's config names", () => {
  // With this process's environment, so that the vendor's git is the one
  // RUNS_CONFIG_HOOKS is about.
  test("runs none of them in an untrusted session", async () => {
    defineConfigHooks(repo);
    const { answers, ran } = await open(
      { mode: "fix", trust: "untrusted", withPr: true },
      process.env,
    );
    expect(ran).toEqual([]);
    expect(answers.root.code).toBe(0);
  });

  test("runs them in a trusted session", async () => {
    defineConfigHooks(repo);
    const { ran } = await open({ mode: "fix", trust: "trusted", withPr: true }, process.env);
    expect(ran).toContain("post-index-change");
  });
});

// `git status` runs the clean filter on a file whose time changed.
test.each([
  ["untrusted", []],
  ["trusted", ["reference-transaction"]],
] as const)("git status runs, of a filter command in a session that is %s: %j", async (trust, expected) => {
  git(repo.main, "config", "core.hooksPath", ".git/hooks");
  git(repo.main, "config", "filter.f.clean", "sh .husky/_/reference-transaction; cat");
  git(repo.main, "config", "filter.f.required", "true");
  writeFileSync(join(repo.main, ".git", "info", "attributes"), "package.json filter=f\n");
  const { answers, ran } = await open({ mode: "fix", trust, withPr: true });
  expect(ran.filter((name) => name === "reference-transaction")).toEqual([...expected]);
  expect(answers.root.code).toBe(0);
});

test("a trusted session's vendor gets no git settings: hooks and config apply as the user set them", async () => {
  const { answers, ran } = await open({ mode: "fix", trust: "trusted", withPr: true });
  expect(ran).toEqual(["planted-fsmonitor", "post-checkout", "post-index-change"]);
  expect(answers.root.code).toBe(0);
  expect(answers.planted.code).toBe(0);
});

test("vendorGitEnv: numbered settings for an untrusted session, nothing for a trusted one", async () => {
  // This machine's own git config, system and user, stays out of it.
  const env = { ...process.env, HOME: repo.root, XDG_CONFIG_HOME: repo.root, GIT_CONFIG_NOSYSTEM: "1" };
  expect(await vendorGitEnv("trusted", repo.main, env)).toEqual({});
  const { GIT_CONFIG_VALUE_0: hooksPath = "", ...rest } = await vendorGitEnv(
    "untrusted",
    repo.main,
    env,
  );
  expect(rest).toEqual({
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "safe.bareRepository",
    GIT_CONFIG_VALUE_2: "explicit",
  });
  // Absolute, so git resolves it in no worktree, and below a file, so there
  // can be no directory with hooks in it.
  expect(isAbsolute(hooksPath)).toBe(true);
  expect(existsSync(hooksPath)).toBe(false);
  expect(dirname(hooksPath)).toBe(process.execPath);
  // Where the repository's own config can be a stranger's, more of what it names is off. Nothing of it in a trusted session.
  const { GIT_CONFIG_VALUE_0: _, ...strangers } = await vendorGitEnv("untrusted", repo.main, env, true);
  expect(strangers).toEqual({
    ...rest,
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_COUNT: "8",
    GIT_CONFIG_KEY_3: "maintenance.auto",
    GIT_CONFIG_VALUE_3: "false",
    GIT_CONFIG_KEY_4: "gpg.program",
    GIT_CONFIG_VALUE_4: "gpg",
    GIT_CONFIG_KEY_5: "gpg.x509.program",
    GIT_CONFIG_VALUE_5: "gpgsm",
    GIT_CONFIG_KEY_6: "gpg.ssh.program",
    GIT_CONFIG_VALUE_6: "ssh-keygen",
    GIT_CONFIG_KEY_7: "gpg.ssh.defaultkeycommand",
    GIT_CONFIG_VALUE_7: "",
  });
  expect(await vendorGitEnv("trusted", repo.main, env, true)).toEqual({});
});

// Below git 2.38 the numbered settings, or safe.bareRepository, do nothing
// (docs/architecture.md). setGitVersion stands in for `git --version`.
describe("on git older than 2.38", () => {
  const REFUSAL = "untrusted code needs git 2.38 or later, and this is git 2.34.1";

  beforeEach(() => {
    setGitVersion("2.34.1");
  });
  afterEach(() => {
    setGitVersion(undefined);
  });

  test("an untrusted session's vendor does not start", async () => {
    await expect(open({ mode: "interactive", trust: "untrusted", withPr: false })).rejects.toThrow(REFUSAL);
    expect(repo.ran()).toEqual([]);
    await expect(vendorGitEnv("untrusted", repo.main, process.env)).rejects.toThrow(REFUSAL);
  });

  test("a trusted session's vendor starts as before", async () => {
    const { answers } = await open({ mode: "fix", trust: "trusted", withPr: true });
    expect(answers.root.code).toBe(0);
    expect(await vendorGitEnv("trusted", repo.main, process.env)).toEqual({});
  });
});

test("a start that was given up already asks git nothing", async () => {
  const closed = vendorGitEnv("untrusted", repo.main, process.env, false, AbortSignal.abort(new Error("closed")));
  expect(await closed.catch((error: Error) => error.message)).toBe("closed");
});

// The vendor runs the git its own PATH finds first, and monad picks that PATH:
// on Linux /usr/bin/git, an old distribution's, whatever git monadd's PATH has.
describe("an old git first on the vendor's PATH alone", () => {
  const FAKE_GIT = fileURLToPath(new URL("../../../apps/cli/test/fixtures/fake-git.ts", import.meta.url));
  /** Windows spells it Path, and a second key of another case would be a second variable. */
  const PATH_KEY = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  let bin: string;

  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), "monad-vendor-old-git-"));
    // An executable, so it is found on every OS (git.exe on Windows).
    const build = Bun.spawnSync([process.execPath, "build", "--compile", FAKE_GIT, "--outfile", join(bin, "git")]);
    expect([build.exitCode, build.exitCode === 0 ? "" : build.stderr.toString()]).toEqual([0, ""]);
  }, 60_000);

  afterAll(async () => {
    // Windows can hold the program that was just built and run for a moment longer.
    await removeDir(bin);
  });

  test("keeps an untrusted session's vendor from starting", async () => {
    const log = join(bin, "git-calls.jsonl");
    const env = {
      ...process.env,
      [PATH_KEY]: `${bin}${delimiter}${process.env[PATH_KEY] ?? ""}`,
      FAKE_GIT_LOG: log,
      FAKE_GIT_REAL: Bun.which("git") ?? "git",
      FAKE_GIT_VERSION: "2.30.0",
    };
    await expect(vendorGitEnv("untrusted", repo.main, env)).rejects.toThrow(
      "untrusted code needs git 2.38 or later, and this is git 2.30.0",
    );
    // Asked its version, and nothing else.
    expect(readFileSync(log, "utf8")).toBe('["--version"]\n');
    // monadd's own git, first on this process's PATH, is new enough.
    expect(await vendorGitEnv("untrusted", repo.main, process.env)).toHaveProperty("GIT_CONFIG_COUNT");
  });

  test("and an old git first on monadd's own PATH keeps it from starting too", async () => {
    const real = Bun.which("git") ?? "git";
    const saved = {
      path: process.env[PATH_KEY],
      log: process.env.FAKE_GIT_LOG,
      real: process.env.FAKE_GIT_REAL,
      version: process.env.FAKE_GIT_VERSION,
    };
    // The vendor's own PATH finds the real git first; monadd's finds the old one.
    const env = { ...process.env, [PATH_KEY]: `${dirname(real)}${delimiter}${process.env[PATH_KEY] ?? ""}` };
    process.env[PATH_KEY] = `${bin}${delimiter}${saved.path ?? ""}`;
    process.env.FAKE_GIT_LOG = join(bin, "monadd-git-calls.jsonl");
    process.env.FAKE_GIT_REAL = real;
    process.env.FAKE_GIT_VERSION = "2.30.0";
    try {
      await expect(vendorGitEnv("untrusted", repo.main, env)).rejects.toThrow(
        "untrusted code needs git 2.38 or later, and this is git 2.30.0",
      );
    } finally {
      process.env[PATH_KEY] = saved.path;
      for (const [key, value] of [
        ["FAKE_GIT_LOG", saved.log],
        ["FAKE_GIT_REAL", saved.real],
        ["FAKE_GIT_VERSION", saved.version],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // A dead network drive on the PATH can hold it, and so can a pipe in an unpacked archive. Its time is not up here.
  const starts = ["Claude Code", "monad's own loop"].flatMap((whose) => ["--version", "config", "--show-scope"].map((held) => [whose, held]));
  test.each(starts)("and one that hangs does not hold the close of a session of %s, and nothing starts after it: %s", async (whose, held) => {
    setGitVersion(undefined);
    const [log, hold] = [join(repo.root, "held-git-calls.jsonl"), join(repo.root, "go")];
    const running = () =>
      readFileSync(`${hold}.pids`, "utf8")
        .trim()
        .split("\n")
        .filter((pid) => {
          try {
            return process.kill(Number(pid), 0);
          } catch {
            return false;
          }
        });
    const env = {
      ...process.env,
      HOME: repo.root,
      USERPROFILE: repo.root,
      MONAD_HOME: join(repo.root, "monad-home"),
      [PATH_KEY]: `${bin}${delimiter}${process.env[PATH_KEY] ?? ""}`,
      FAKE_GIT_LOG: log,
      FAKE_GIT_REAL: Bun.which("git") ?? "git",
      FAKE_GIT_VERSION: "2.45.0",
      FAKE_GIT_HOLD: hold,
      FAKE_GIT_HOLDS: held,
    };
    const claude = whose === "Claude Code";
    const createBackend = claude
      ? createClaudeBackend({ command: [process.execPath, AGENT], env })
      : createNativeBackend({ scratchRoot: join(repo.root, "scratch"), shellEnv: "inherit", backgroundOnClose: "kill", idBaseUrl: "loopback-or-configured", env, model: scriptedModel([]) });
    const manager = new SessionManager({ store, createBackend });
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { id } = manager.createRecord({ cwd: repo.main, trust: "untrusted", ...(claude ? {} : { backend: BACKEND }) });
      const created = manager.activate(id).catch((error: unknown) => error);
      for (let waited = 0; !existsSync(`${hold}.pids`) && waited < 20_000; waited += 20) {
        await Bun.sleep(20);
      }
      await manager.close(id);
      // It did not give up on the start: the start had ended.
      expect(said.mock.calls).toEqual([]);
      expect(await created).toMatchObject({ code: "session_closed" });
      // The one that says its version says it for every session. No other one outlives the start.
      for (let waited = 0; held !== "--version" && running().length > 0 && waited < 5000; waited += 20) {
        await Bun.sleep(20);
      }
      expect(running()).toHaveLength(held === "--version" ? 1 : 0);
      writeFileSync(hold, "");
      // And this start has not spoiled the answer.
      expect(await vendorGitEnv("untrusted", repo.main, env)).toHaveProperty("GIT_CONFIG_COUNT");
      expect([existsSync(join(repo.main, "fake-agent-git.json")), manager.activeBackends()]).toEqual([false, []]);
    } finally {
      said.mockRestore();
      writeFileSync(hold, "");
      await manager.shutdown();
      setGitVersion(undefined);
    }
  }, 60_000);
});
