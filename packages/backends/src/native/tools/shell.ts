import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { resolvePhysicalPath } from "@aaroncx/engine";
import type { NativeProvider } from "@aaroncx/protocol";
import { z } from "zod";
import { envValue, nodeSearchPath, WINDOWS_CHILD_ENV_NAMES } from "../../claude.ts";
import { capOutput, type Secrets } from "../output.ts";
import { mayHold } from "./fs.ts";
import type { NativeTool } from "./index.ts";

const WINDOWS = process.platform === "win32";
const KILL_AFTER_MS = 2000;
const MAX_BACKGROUND = 8;

type Env = Record<string, string | undefined>;
/**
 * From Bun.spawn, not node:child_process: in Bun 1.3.10 the latter loses the "exit" event of a child that
 * ends before spawn returns (measured: 2% of first spawns under load), and the call would never end.
 */
type Shell = Bun.Subprocess<"ignore", number, number>;

/** Where each provider's key may come from. No shell command ever gets one of these. */
export const PROVIDER_KEY_VARIABLES: Record<NativeProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "openai-compatible": "MONAD_OPENAI_COMPATIBLE_API_KEY",
};
const MINIMAL_ENV = "HOME PATH USER LOGNAME SHELL TMPDIR TZ LANG LC_ALL LC_CTYPE".split(" ");
const FIXED_ENV = { PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", TERM: "dumb" };

/**
 * What shell commands see. "minimal" is a list of names, as for the vendor's child, and a PATH with no
 * relative entry and none inside the session directory, so `git` is never one committed there. "inherit"
 * (a sandbox container only) is everything but the provider keys and any variable holding a secret.
 */
export function shellEnvironment(mode: "minimal" | "inherit", env: Env, cwd: string, secrets: Secrets): Env {
  if (mode === "inherit") {
    const keys = Object.values(PROVIDER_KEY_VARIABLES);
    const kept = Object.entries(env).filter(
      ([name, value]) => !keys.includes(name) && value !== undefined && secrets.scrub(value) === value,
    );
    return { ...Object.fromEntries(kept), ...FIXED_ENV };
  }
  const names = [...MINIMAL_ENV, ...(WINDOWS ? WINDOWS_CHILD_ENV_NAMES : [])];
  const PATH = nodeSearchPath(env, undefined).split(delimiter).filter((entry) => {
    const real = resolvePhysicalPath(entry);
    return real !== undefined && !mayHold(cwd, real);
  });
  const listed = names.map((name) => [name, envValue(env, name)]).filter(([, value]) => value !== undefined);
  return { ...Object.fromEntries(listed), PATH: PATH.join(delimiter), ...FIXED_ENV };
}

/**
 * bash, or sh where there is none: the human, the policy and the fix allowlist all read a command as POSIX
 * shell. On win32 the bash of the Git install that `git` on PATH belongs to, never one under %SystemRoot%:
 * that is the WSL launcher, whose Linux VM sees other paths than the policy judged.
 */
export function resolveShell(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  which: (name: string, options: { PATH: string }) => string | null = Bun.which,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform !== "win32") {
    return exists("/bin/bash") ? "/bin/bash" : "/bin/sh";
  }
  const system = `${envValue(env, "SystemRoot", platform) ?? "C:\\Windows"}\\`.toLowerCase();
  let dir = which("git", { PATH: envValue(env, "PATH", platform) ?? "" }) ?? "";
  while (dir !== win32.dirname(dir)) {
    dir = win32.dirname(dir);
    const bash = win32.join(dir, "bin", "bash.exe");
    const root = ["cmd\\git.exe", "mingw64\\bin\\git.exe"].some((git) => exists(win32.join(dir, git)));
    if (root && exists(bash) && !bash.toLowerCase().startsWith(system)) {
      return bash;
    }
  }
  return undefined;
}

/** Makes the directory for command output. One that someone else made, linked or can open is refused. */
export function privateDir(dir: string, lstat: typeof lstatSync = lstatSync): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstat(dir);
  const mine = WINDOWS || (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0);
  if (!stat.isDirectory() || !mine) {
    throw new Error(`scratch directory ${dir} is not private`);
  }
  return dir;
}

type Signal = "SIGTERM" | "SIGKILL";

function killGroup(pid: number, signal: Signal): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Nothing is left of the group (ESRCH), or only zombies are (EPERM on macOS).
  }
}

/** Signals the group a shell leads. win32 has no groups: there its process tree is killed, while it lives. */
function signalShell(child: Shell, signal: Signal): void {
  if (!WINDOWS) {
    killGroup(child.pid, signal);
  } else if (child.exitCode === null) {
    const taskkill = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
}

/** The shells of one session's live calls, each leading its own process group. */
export class ProcessTable {
  /** With the time each was started. */
  private readonly foreground = new Map<Shell, number>();
  private readonly background = new Map<Shell, number>();
  /** Until a background shell starts, procs.json goes when the last call ends, so a call leaves no file. */
  private keepRecord = false;

  constructor(private readonly scratchDir: string) {}

  backgroundPids(): number[] {
    return [...this.background.keys()].map((child) => child.pid);
  }

  /**
   * Tracks a shell until it exits. Whatever it left in its group is killed then, the one moment the group
   * is certainly still ours. A process that called setsid has left it.
   */
  add(child: Shell, background: boolean): void {
    (background ? this.background : this.foreground).set(child, Date.now());
    this.keepRecord ||= background;
    this.save();
    void child.exited.then(() => {
      signalShell(child, "SIGKILL");
      this.foreground.delete(child);
      this.background.delete(child);
      this.save();
    });
  }

  /** SIGTERM to a tracked shell's group, then SIGKILL after 2 s. Resolves when the shell has exited. */
  async stop(child: Shell): Promise<void> {
    const escalate = setTimeout(() => signalShell(child, "SIGKILL"), KILL_AFTER_MS);
    signalShell(child, "SIGTERM");
    await child.exited;
    clearTimeout(escalate);
  }

  /** The session ends: foreground shells always stop, background ones unless they are kept. */
  async close(background: "kill" | "keep"): Promise<void> {
    await Promise.all(this.tracked(background === "kill").map((child) => this.stop(child)));
  }

  /** For a process that is about to exit and cannot wait. */
  killSync(options: { background: boolean }): void {
    for (const child of this.tracked(options.background)) {
      signalShell(child, "SIGKILL");
    }
  }

  private tracked(background: boolean): Shell[] {
    return [...this.foreground.keys(), ...(background ? this.background.keys() : [])];
  }

  /**
   * What reapNativeLeftovers reads if monadd dies first: every live group. A foreground one is detached as
   * well, and its timeout dies with monadd.
   */
  private save(): void {
    const file = join(this.scratchDir, "procs.json");
    const procs = [...this.foreground, ...this.background].map(([{ pid }, startedAt]) => ({ pid, startedAt }));
    try {
      if (procs.length === 0 && !this.keepRecord) {
        rmSync(file, { force: true });
        return;
      }
      writeFileSync(`${file}.tmp`, JSON.stringify(procs), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      console.error(`monad native: could not record running processes in ${file}: ${error}`);
    }
  }
}

const Procs = z.array(z.object({ pid: z.int().min(2), startedAt: z.number() })).catch([]);

/**
 * Kills the process groups a crashed monadd left running, which would outlive it for good. Only a group
 * whose leader started when the record says is killed, so a reused pid never is. Not on win32.
 */
export function reapNativeLeftovers(scratchRoot: string): void {
  const sessions = WINDOWS || !existsSync(scratchRoot) ? [] : readdirSync(scratchRoot);
  for (const file of sessions.map((id) => join(scratchRoot, id, "procs.json")).filter(existsSync)) {
    for (const { pid, startedAt } of Procs.parse(readJson(file))) {
      const env = { LC_ALL: "C", TZ: "UTC" };
      const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env });
      if (ps.error) {
        console.error(`monad native: cannot look for leftover background processes: ${ps.error.message}`);
        return;
      }
      if (Math.abs(Date.parse(`${ps.stdout.trim()} UTC`) - startedAt) <= 2000) {
        killGroup(pid, "SIGKILL");
      }
    }
    rmSync(file);
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

const inputSchema = z.object({
  command: z.string().min(1).describe("The command, run with bash -c in the session directory"),
  timeout_ms: z.number().int().min(1000).max(900_000).optional()
    .describe("Kill the command after this many ms (default 120000)"),
  background: z.boolean().optional()
    .describe("Start it and return at once; output goes to a log file you can read later"),
});

export const shell: NativeTool<z.infer<typeof inputSchema>> = {
  modelName: "shell",
  acpName: "shell",
  kind: "execute",
  description:
    "Run a shell command with bash in the session directory and return its exit code and output (stdout and " +
    "stderr together; long output keeps the start and the end). Each call starts fresh there, so cd does not " +
    "carry over, and whatever it leaves running is stopped when it returns. Set background for servers and " +
    "other long-running processes: you get a pid and a log file.",
  inputSchema,
  // The whole command: the title is all a human may see of what they approve.
  view: ({ command, background }) => ({ title: background ? `${command} (background)` : command }),
  async run({ command, timeout_ms = 120_000, background = false }, ctx, signal) {
    const bash = resolveShell(ctx.env);
    if (bash === undefined) {
      throw new Error("no POSIX shell found");
    }
    const running = ctx.procs.backgroundPids();
    if (background && running.length >= MAX_BACKGROUND) {
      throw new Error(
        `${running.length} background processes are already running in this session (pids ${running.join(", ")}); stop one with kill -- -<pid> first`,
      );
    }
    const log = join(privateDir(ctx.scratchDir), `${background ? "bg-" : ""}${ctx.toolCallId}.log`);
    const fd = openSync(log, "wx+", 0o600); // "x": a name that exists, a planted link included, fails.
    try {
      const { cwd, env } = ctx;
      const io = { stdin: "ignore", stdout: fd, stderr: fd } as const;
      const child = Bun.spawn([bash, "-c", command], { cwd, env, detached: true, windowsHide: true, ...io });
      ctx.procs.add(child, background);
      if (background) {
        child.unref();
        const text = `started in the background: pid ${child.pid}, output in ${log}. Read it with read_file or tail; stop it with kill -- -${child.pid}.`;
        return { ok: true, text };
      }
      let stopped: string | undefined;
      const stop = (why: string) => {
        stopped ??= `${why}; the process group was killed`;
        void ctx.procs.stop(child);
      };
      const onAbort = () => stop("stopped because the turn ended");
      const timer = setTimeout(() => stop(`timed out after ${timeout_ms} ms`), timeout_ms);
      signal.addEventListener("abort", onAbort, { once: true });
      await child.exited;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const read = (start: number, end: number) => {
        const bytes = Buffer.alloc(end - start);
        return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, start));
      };
      const output = capOutput(fstatSync(fd).size, read, ctx.secrets);
      const gap = output === "" || output.endsWith("\n") ? "" : "\n";
      const { exitCode, signalCode } = child;
      const status = stopped ?? (exitCode === null ? `killed by ${signalCode}` : `exit code ${exitCode}`);
      return { ok: stopped === undefined && exitCode === 0, text: `${output}${gap}[${status}]` };
    } finally {
      closeSync(fd);
      if (!background) {
        rmSync(log, { force: true });
      }
    }
  },
};
