import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Secrets } from "../../src/native/output.ts";
import type { ToolContext } from "../../src/native/tools/index.ts";
import {
  PROVIDER_KEY_VARIABLES,
  privateDir,
  reapNativeLeftovers,
  resolveShell,
  shell,
  shellEnvironment,
} from "../../src/native/tools/shell.ts";
import { alive, cleanUp, makeSession, NEVER, SECRET, until, WINDOWS } from "./helpers.ts";

afterEach(cleanUp);

const posix = test.skipIf(WINDOWS);

let calls = 0;
function run(ctx: ToolContext, command: string, options: object = {}, signal: AbortSignal = NEVER) {
  calls += 1;
  return shell.run({ command, ...options }, { ...ctx, toolCallId: `call_${calls}` }, signal);
}

describe("a foreground command", () => {
  test("returns its output and exit code", async () => {
    const { ctx } = makeSession();
    expect(await run(ctx, "echo hi")).toEqual({ ok: true, text: "hi\n[exit code 0]" });
    expect(await run(ctx, "printf partial; exit 3")).toEqual({ ok: false, text: "partial\n[exit code 3]" });
    expect(await run(ctx, "true")).toEqual({ ok: true, text: "[exit code 0]" });
  });

  posix("says so when the command was killed by a signal", async () => {
    const { ctx } = makeSession();
    expect(await run(ctx, "kill -9 $$")).toEqual({ ok: false, text: "[killed by SIGKILL]" });
  });

  test("stdout and stderr come back in the order they were written", async () => {
    const { ctx } = makeSession();
    const { text } = await run(ctx, "for i in 1 2 3; do echo out$i; echo err$i >&2; done");
    expect(text).toBe("out1\nerr1\nout2\nerr2\nout3\nerr3\n[exit code 0]");
  });

  test("runs in the session directory, every time", async () => {
    const { ctx, cwd } = makeSession();
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, "here.txt"), "found\n");
    await run(ctx, "cd sub");
    expect((await run(ctx, "cat here.txt")).text).toBe("found\n[exit code 0]");
  });

  test("a program that reads stdin gets the end of it at once", async () => {
    const { ctx } = makeSession();
    expect((await run(ctx, "cat; echo done")).text).toBe("done\n[exit code 0]");
  });

  test("runs exactly the string a human was shown", async () => {
    const { ctx } = makeSession();
    const command = `echo "$BASH_EXECUTION_STRING" # 'quotes' "and" $(echo more) \\ back`;
    expect((await run(ctx, command)).text).toBe(`${command}\n[exit code 0]`);
  });

  test("long output keeps its first and last 8,000 bytes", async () => {
    const { ctx } = makeSession();
    const { ok, text } = await run(
      ctx,
      "head -c 50000 /dev/zero | tr '\\0' a; head -c 50000 /dev/zero | tr '\\0' b",
    );
    expect(ok).toBe(true);
    const cut = "\n[... 84000 bytes cut from the middle ...]\n";
    expect(text).toBe(`${"a".repeat(8000)}${cut}${"b".repeat(8000)}\n[exit code 0]`);
  });

  test("leaves no file behind", async () => {
    const { ctx } = makeSession();
    await run(ctx, "echo hi");
    expect(readdirSync(ctx.scratchDir)).toEqual([]);
  });

  test("a shell that cannot start is a failed call, not a crash", async () => {
    const { ctx, cwd } = makeSession();
    await expect(run({ ...ctx, cwd: join(cwd, "gone") }, "true")).rejects.toThrow("ENOENT");
    await expect(run(ctx, "echo a\0b")).rejects.toThrow();
    expect(readdirSync(ctx.scratchDir)).toEqual([]);
  });

  test("a file or link already at the output path is never written through", async () => {
    const { ctx, outside } = makeSession();
    privateDir(ctx.scratchDir);
    const target = join(outside, "target.txt");
    writeFileSync(target, "untouched");
    const log = join(ctx.scratchDir, "call_planted.log");
    const plants = [() => writeFileSync(log, "mine")];
    if (!WINDOWS) {
      plants.push(() => symlinkSync(target, log)); // A file link needs a privilege there.
    }
    for (const plant of plants) {
      plant();
      const planted = { ...ctx, toolCallId: "call_planted" };
      await expect(shell.run({ command: "echo hi" }, planted, NEVER)).rejects.toThrow("EEXIST");
      rmSync(log);
    }
    expect(readFileSync(target, "utf8")).toBe("untouched");
  });
});

describe("what is left running", () => {
  posix("a timeout kills the whole process group", async () => {
    const { ctx } = makeSession();
    const command = "sleep 30 & echo $!; sleep 30 & echo $!; wait";
    const { ok, text } = await run(ctx, command, { timeout_ms: 1000 });
    expect(ok).toBe(false);
    expect(text).toEndWith("[timed out after 1000 ms; the process group was killed]");
    const pids = text.split("\n").slice(0, 2).map(Number);
    await until(() => !pids.some(alive), "both sleeps are gone");
  });

  posix("a command that ignores SIGTERM is killed two seconds later", async () => {
    const { ctx } = makeSession();
    const started = Date.now();
    const { text } = await run(ctx, "trap '' TERM; while :; do sleep 0.1; done", { timeout_ms: 1000 });
    expect(text).toContain("timed out after 1000 ms");
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  }, 15_000);

  posix("whatever a call leaves in its group is stopped when it returns", async () => {
    const { ctx } = makeSession();
    const { ok, text } = await run(ctx, "sleep 30 & echo $!");
    expect(ok).toBe(true);
    await until(() => !alive(Number.parseInt(text, 10)), "the sleep is gone");
  });

  test("the end of the turn stops the foreground command and not the background one", async () => {
    const { ctx } = makeSession();
    const turn = new AbortController();
    await run(ctx, "sleep 30", { background: true });
    const [pid] = ctx.procs.backgroundPids();
    const foreground = run(ctx, "echo started; sleep 30", {}, turn.signal);
    await Bun.sleep(300);
    turn.abort("cancelled");
    const { ok, text } = await foreground;
    expect(ok).toBe(false);
    expect(text).toEndWith("[stopped because the turn ended; the process group was killed]");
    expect(alive(pid as number)).toBe(true);
  });
});

describe("a background command", () => {
  test("returns at once with a pid and a log that grows", async () => {
    const { ctx, stateDir } = makeSession();
    const { ok, text } = await run(ctx, "echo one; sleep 1; echo two; sleep 30", { background: true });
    expect(ok).toBe(true);
    const [pid] = ctx.procs.backgroundPids();
    const log = join(ctx.scratchDir, `bg-call_${calls}.log`);
    expect(text).toBe(
      `started in the background: pid ${pid}, output in ${log}. Read it with read_file or tail; stop it with kill -- -${pid}.`,
    );
    expect(log).toStartWith(stateDir);
    await until(() => readFileSync(log, "utf8") === "one\n", "the first line is there");
    await until(() => readFileSync(log, "utf8") === "one\ntwo\n", "the second line is there");
  });

  posix("is recorded while it runs, and stops the way its result says", async () => {
    const { ctx } = makeSession();
    const file = join(ctx.scratchDir, "procs.json");
    const before = Date.now();
    await run(ctx, "sleep 30 & sleep 30", { background: true });
    const [pid] = ctx.procs.backgroundPids();
    const [record] = JSON.parse(readFileSync(file, "utf8"));
    expect(record.pid).toBe(pid);
    expect(record.startedAt).toBeWithin(before, Date.now() + 1);
    await run(ctx, `kill -- -${pid}`);
    await until(() => readFileSync(file, "utf8") === "[]", "the record is dropped");
    expect(ctx.procs.backgroundPids()).toEqual([]);
  });

  test("a ninth is refused while eight run", async () => {
    const { ctx } = makeSession();
    for (let i = 0; i < 8; i += 1) {
      await run(ctx, "sleep 30", { background: true });
    }
    const pids = ctx.procs.backgroundPids();
    expect(pids).toHaveLength(8);
    await expect(run(ctx, "sleep 30", { background: true })).rejects.toThrow(
      `8 background processes are already running in this session (pids ${pids.join(", ")})`,
    );
    expect((await run(ctx, "echo a foreground call still runs")).ok).toBe(true);
  });

  test("close stops it, or keeps it when the caller says so", async () => {
    const { ctx } = makeSession();
    await run(ctx, "sleep 30", { background: true });
    const [pid] = ctx.procs.backgroundPids() as [number];
    await ctx.procs.close("keep");
    expect(alive(pid)).toBe(true);
    await ctx.procs.close("kill");
    await until(() => !alive(pid), "the process is gone");
  });

  test("killSync takes the foreground command, and the background ones only when asked", async () => {
    const { ctx } = makeSession();
    await run(ctx, "sleep 30", { background: true });
    const [pid] = ctx.procs.backgroundPids() as [number];
    const foreground = run(ctx, "sleep 30");
    await Bun.sleep(300);
    ctx.procs.killSync({ background: false });
    expect((await foreground).ok).toBe(false);
    expect(alive(pid)).toBe(true);
    ctx.procs.killSync({ background: true });
    await until(() => !alive(pid), "the background process is gone");
  });
});

describe("leftovers of a crashed monadd", () => {
  posix("a recorded group is killed only when it started when the record says", async () => {
    const root = mkdtempSync(join(tmpdir(), "monad-reap-"));
    const start = () => {
      const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
      const gone = new Promise((resolve) => child.once("exit", resolve));
      return { pid: child.pid as number, startedAt: Date.now(), gone };
    };
    const record = (id: string, value: unknown) => {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, "procs.json"), JSON.stringify(value));
    };
    const ours = start();
    const reused = start();
    try {
      record("crashed", [
        { pid: ours.pid, startedAt: ours.startedAt },
        { pid: reused.pid, startedAt: reused.startedAt - 60_000 },
      ]);
      record("garbled", { pid: reused.pid });
      mkdirSync(join(root, "no-record"));
      reapNativeLeftovers(root);
      await ours.gone;
      expect(alive(reused.pid)).toBe(true);
      for (const id of ["crashed", "garbled"]) {
        expect(existsSync(join(root, id, "procs.json"))).toBe(false);
      }
      reapNativeLeftovers(join(root, "never-made"));
    } finally {
      process.kill(-reused.pid, "SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  posix("a foreground command is recorded too: its group is detached, and its timeout dies with monadd", async () => {
    const { ctx, stateDir } = makeSession();
    const file = join(ctx.scratchDir, "procs.json");
    const before = Date.now();
    const foreground = run(ctx, "sleep 30");
    await until(() => existsSync(file), "the command is recorded");
    const [record] = JSON.parse(readFileSync(file, "utf8"));
    expect(record.startedAt).toBeWithin(before, Date.now() + 1);
    expect(alive(record.pid)).toBe(true);
    reapNativeLeftovers(join(stateDir, "scratch"));
    expect(await foreground).toEqual({ ok: false, text: "[killed by SIGKILL]" });
    expect(existsSync(file)).toBe(false);
  });
});

describe("the environment", () => {
  const SECRETS = new Secrets([SECRET]);

  posix("minimal has the listed names only", () => {
    const { cwd } = makeSession();
    const parent = {
      HOME: "/home/u",
      PATH: "/usr/bin:/bin",
      LANG: "C",
      TASK_TOKEN: "t",
      ANTHROPIC_API_KEY: SECRET,
      BASH_ENV: "/tmp/x",
    };
    expect(shellEnvironment("minimal", parent, cwd, SECRETS)).toEqual({
      HOME: "/home/u",
      PATH: "/usr/bin:/bin",
      LANG: "C",
      PAGER: "cat",
      GIT_PAGER: "cat",
      GIT_EDITOR: "true",
      GIT_TERMINAL_PROMPT: "0",
      TERM: "dumb",
    });
  });

  test("minimal drops every PATH entry that could hold the worktree's own git", async () => {
    const { ctx, cwd, outside } = makeSession();
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho planted\n");
    chmodSync(join(bin, "git"), 0o755);
    symlinkSync(bin, join(outside, "link"), "junction");
    const hostile = ["", ".", "bin", bin, join(outside, "link"), outside];
    const PATH = [...hostile, process.env.PATH ?? ""].join(delimiter);
    const env = shellEnvironment("minimal", { ...process.env, PATH, Path: undefined }, cwd, SECRETS);
    const entries = (env.PATH as string).split(delimiter);
    expect(entries[0]).toBe(outside);
    for (const entry of hostile.slice(0, -1)) {
      expect(entries).not.toContain(entry);
    }
    expect((await run({ ...ctx, env }, "git --version")).text).toStartWith("git version");
  });

  posix("git opens no editor, so none that a repository's config names", async () => {
    const { ctx, cwd } = makeSession();
    const env = shellEnvironment("minimal", { ...process.env, HOME: cwd }, cwd, SECRETS);
    const git = "git -c user.name=f -c user.email=f@example.invalid";
    await run({ ...ctx, env }, `git init -q && git config core.editor 'touch edited;:' && ${git} commit -q --allow-empty -m first`);
    expect((await run({ ...ctx, env }, `${git} commit -q --amend --allow-empty && git log --format=%s`)).text).toBe("first\n[exit code 0]");
    expect(existsSync(join(cwd, "edited"))).toBe(false);
  });

  test("inherit keeps the container's variables and drops every key", () => {
    const { cwd } = makeSession();
    const keys = Object.values(PROVIDER_KEY_VARIABLES);
    expect(keys.toSorted()).toEqual([
      "ANTHROPIC_API_KEY",
      "MONAD_OPENAI_COMPATIBLE_API_KEY",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
    ]);
    const parent = {
      PATH: "bin:/usr/bin",
      TASK_TOKEN: "t",
      COPY: SECRET,
      HEADER: `Bearer ${SECRET}`,
      ...Object.fromEntries(keys.map((name) => [name, "short"])),
    };
    const env = shellEnvironment("inherit", parent, cwd, SECRETS);
    expect(env).toMatchObject({ PATH: "bin:/usr/bin", TASK_TOKEN: "t" });
    for (const name of [...keys, "COPY", "HEADER"]) {
      expect(env).not.toHaveProperty(name);
    }
  });
});

describe("the scratch directory", () => {
  posix("a shared, linked or foreign one is refused", async () => {
    const { ctx, outside } = makeSession();
    const refused = `scratch directory ${ctx.scratchDir} is not private`;
    expect(lstatSync(privateDir(ctx.scratchDir)).mode & 0o777).toBe(0o700);
    chmodSync(ctx.scratchDir, 0o770);
    await expect(run(ctx, "true")).rejects.toThrow(refused);
    rmSync(ctx.scratchDir, { recursive: true });
    symlinkSync(outside, ctx.scratchDir);
    await expect(run(ctx, "true")).rejects.toThrow(refused);
    rmSync(ctx.scratchDir);
    const seen = (patch: object) =>
      (() => Object.assign(lstatSync(outside), patch)) as unknown as typeof lstatSync;
    expect(privateDir(ctx.scratchDir, seen({}))).toBe(ctx.scratchDir);
    expect(() => privateDir(ctx.scratchDir, seen({ uid: lstatSync(outside).uid + 1 }))).toThrow(refused);
    // A link whose own mode looks private, as a umask of 077 makes them on macOS.
    expect(() => privateDir(ctx.scratchDir, seen({ isDirectory: () => false }))).toThrow(refused);
  });
});

describe("the shell", () => {
  const GIT = "C:\\Program Files\\Git";

  function resolve(git: string | null, files: string[]) {
    const env = { Path: "C:\\x", SYSTEMROOT: "C:\\Windows" };
    return resolveShell(env, "win32", () => git, (path) => files.includes(path));
  }

  test("is bash, or sh where there is none", () => {
    expect(resolveShell({}, "linux", () => null, () => true)).toBe("/bin/bash");
    expect(resolveShell({}, "linux", () => null, () => false)).toBe("/bin/sh");
  });

  test("on Windows is the bash of the Git install on PATH", () => {
    const files = [`${GIT}\\cmd\\git.exe`, `${GIT}\\mingw64\\bin\\git.exe`, `${GIT}\\bin\\bash.exe`];
    expect(resolve(`${GIT}\\cmd\\git.exe`, files)).toBe(`${GIT}\\bin\\bash.exe`);
    expect(resolve(`${GIT}\\mingw64\\bin\\git.exe`, files.slice(1))).toBe(`${GIT}\\bin\\bash.exe`);
    expect(resolve(null, files)).toBeUndefined();
    expect(resolve("C:\\tools\\git.exe", ["C:\\tools\\git.exe", "C:\\bin\\bash.exe"])).toBeUndefined();
  });

  test("on Windows is never the WSL launcher", () => {
    const system = "C:\\WINDOWS\\System32";
    const files = [`${system}\\git.exe`, `${system}\\cmd\\git.exe`, `${system}\\bash.exe`, `${system}\\bin\\bash.exe`];
    expect(resolve(`${system}\\git.exe`, files)).toBeUndefined();
  });
});

describe("what a human is shown", () => {
  test("the title is the whole command, however long or many-lined", () => {
    const { ctx } = makeSession();
    for (const command of ["git status\nrm -rf ~", `echo ${"x".repeat(300)}`]) {
      expect(shell.view({ command }, ctx)).toEqual({ title: command });
      expect(shell.view({ command, background: true }, ctx)).toEqual({ title: `${command} (background)` });
    }
  });
});
