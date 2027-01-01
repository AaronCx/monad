import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { BackendSetupError, containmentOf, monadStateDir, resolvePhysicalPath, worktreesRoot } from "@aaroncx/engine";
import type { TrustLevel } from "@aaroncx/protocol";
import { defaultChildEnv, isCompiled, vendorGitEnv, withNodeFolder } from "../claude.ts";
import { GateError } from "./gate.ts";
import { requireNode } from "./harness.ts";
import { codexHome, machineFolder } from "./home.ts";
import { type CodexPair, codexUnavailable, resolveCodexPair } from "./pair.ts";
import { isRunning, killGroup } from "../process-tree.ts";
import { CODEX_GATE_ENV, endedIn, type GateFile, readReport, sayNothingAsks } from "./run.ts";

type Env = Record<string, string | undefined>;

export interface CodexStartOptions {
  /** The session's folder. */
  cwd: string;
  env?: Env;
  nodeDir?: string;
  /** Both for git (vendorGitEnv), and as careful as they can be without a word. To Codex every folder is untrusted. */
  trust?: TrustLevel;
  strangersConfig?: boolean;
  signal?: AbortSignal;
  /**
   * For tests: the kinds of computer that count as passed, the programs, monad's own program, the computer's settings,
   * a server on this computer in place of the account's and the model's, and how long a shell may take.
   */
  passedOn?: readonly string[];
  pair?: Pick<CodexPair, "adapter"> & { codex: string | string[] };
  program?: string;
  machine?: string;
  testServer?: string;
  shellLimitMs?: number;
}

/** All that starts the adapter with the gate in Codex's place, and what the gate says of it. */
export interface CodexStart {
  /** The adapter's command line and its whole environment. */
  command: string[];
  env: Env;
  /**
   * Throws a GateError unless the gate itself has reported that Codex asks in this conversation. Before that no message
   * may go out: a Codex without the gate starts and answers just as well.
   */
  confirm(session: string): void;
  /** Whether Codex has opened this conversation behind the gate. The adapter calls one loaded of which only the name is left. */
  opened(session: string): boolean;
  /** Why the gate ended Codex, in a sentence for a person, or undefined when it did not. */
  ended(): string | undefined;
  /**
   * To be said before each message: whether nothing asks in its answer (decision record 0018). Then Codex has no sandbox there. Without a
   * yes it has one.
   */
  nothingAsks(is: boolean): void;
  /** Whether the gate still runs, and Codex with it. A start has one of each and no other, whatever the adapter does. */
  isRunning(): boolean;
  /** How many messages of the person's Codex has got. */
  given(): number;
  /** How many changes the gate has refused by itself, so that nobody was asked about them. */
  refused(): number;
  /**
   * After the adapter has ended: waits for the gate, which ends Codex and its commands, because until then the conversation is
   * that Codex's and another one cannot go on with it. One that takes longer than it may hangs, and is ended.
   */
  gone(): Promise<void>;
  /** Takes the files of the start away. After the adapter has ended. What the system does not let go of in time stays. */
  dispose(): Promise<void>;
}

/**
 * Starts the gate of a monad that runs from its source, for the adapter, which takes one path and no words. First out of
 * the session's folder, where the adapter starts it: Bun reads a bunfig.toml and a .env where it is started. What the
 * paths are is in the environment, so no character in them can mean anything here.
 */
const LAUNCHER = {
  posix: '#!/bin/sh\ncd "${MONAD_CODEX_GATE%/*}" && exec "$MONAD_BUN" "$MONAD_GATE_SOURCE" "$1"\n',
  win32: '@cd /d "%~dp0"\r\n@"%MONAD_BUN%" "%MONAD_GATE_SOURCE%" %1\r\n',
};

/** The gate gives Codex a second and a half to end by itself (run.ts). */
const GONE_LIMIT_MS = 3_000;

/** Takes a folder away. On Windows it is in use for a moment after the last program in it has ended, and no session fails for that. */
async function takeAway(folder: string): Promise<void> {
  for (let waited = 0; ; waited += 50) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (waited >= GONE_LIMIT_MS) {
        console.error(`monadd: the folder of a start of Codex is left behind: ${(error as Error).message}`);
        return;
      }
      await Bun.sleep(50);
    }
  }
}

/** Ends a process that does not end by itself. */
async function end(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended just now.
  }
  await lateOnes([pid]);
}

/** Waits until these processes are gone, and gives those that are not by then. */
async function lateOnes(pids: number[]): Promise<number[]> {
  for (let waited = 0; waited < GONE_LIMIT_MS && pids.some(isRunning); waited += 10) {
    await Bun.sleep(10);
  }
  return pids.filter(isRunning);
}

/** The command line of a process, or nothing where it is gone or the system does not say (Windows). */
function lineOf(pid: number): string {
  if (process.platform === "darwin") {
    return Bun.spawnSync(["/bin/ps", "-ww", "-o", "command=", "-p", String(pid)]).stdout.toString();
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return "";
  }
}

/** Where a test has a server of its own, no program of Codex's reaches another one: that server is no proxy. */
export const nowhereElse = (testServer: string | undefined): Env =>
  testServer === undefined ? {} : { HTTPS_PROXY: testServer, ALL_PROXY: testServer, NO_PROXY: "127.0.0.1" };

/** What the adapter starts in Codex's place: a compiled monad itself, and from source a launcher in the start's folder. */
function gateProgram(folder: string): { path: string; env: Env } {
  if (isCompiled(import.meta.dir)) {
    return { path: process.execPath, env: {} };
  }
  const isWindows = process.platform === "win32";
  const path = join(folder, isWindows ? "codex-gate.cmd" : "codex-gate");
  writeFileSync(path, isWindows ? LAUNCHER.win32 : LAUNCHER.posix);
  chmodSync(path, 0o700);
  return { path, env: { MONAD_BUN: process.execPath, MONAD_GATE_SOURCE: join(import.meta.dir, "gate-main.ts") } };
}

/**
 * Whether Codex's sandbox, in which a command may write anywhere in the session's folder, could hold what monad keeps:
 * the settings of its Codex, the programs, and the files of each start, which lie in the temp folder. The worktrees and folders that
 * monad makes for sessions hold none of it.
 */
export function holdsOwnFiles(folder: string, env: Env): boolean {
  const [state, worktrees, starts] = [monadStateDir(env), worktreesRoot(env), tmpdir()].map((path) => resolvePhysicalPath(path) ?? path) as [string, string, string];
  const isRoot = parse(folder).root === folder;
  const isIn = containmentOf(state, folder) !== "outside" && containmentOf(worktrees, folder) !== "inside";
  return isRoot || isIn || [state, starts].some((path) => containmentOf(folder, path) !== "outside");
}

/** What Codex 0.179.0 gives every command, whatever the person has set: a start file can go by it. */
export const CODEX_COMMAND_ENV = {
  CODEX_CI: "1",
  TERM: "dumb",
  NO_COLOR: "1",
  COLORTERM: "",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  LC_CTYPE: "C.UTF-8",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
};
const SHELL_LIMIT_MS = 10_000;

/**
 * Why a command would not run where its question says, or undefined. Codex has the person's shell, or another one that the model
 * names, read their start files before each command (`zsh -lc`), and a `cd` there leads the command into another folder. Asked in
 * an empty folder of the start's: start files can run what lies where they are, and nobody said yes to that. `own` is the person's.
 */
async function movedCommands(folder: string, own: string, env: Env, signal: AbortSignal | undefined, limitMs = SHELL_LIMIT_MS): Promise<string | undefined> {
  const all = process.platform === "win32" ? [] : [own, "/bin/zsh", "/bin/bash", "/bin/sh"];
  const shells = [...new Set(all)].filter((shell) => /\/(ba|z|da)?sh$/.test(shell) && existsSync(shell));
  const reasons = await Promise.all(
    shells.map(async (shell, index) => {
      const [here, said] = [join(folder, `shell-${index}`), join(folder, `shell-${index}.said`)];
      mkdirSync(here);
      const limit = AbortSignal.timeout(limitMs);
      // Into a file: a program that a start file leaves running would keep a pipe open.
      const child = Bun.spawn([shell, "-lc", 'pwd -P >"$MONAD_SAID"'], {
        cwd: here,
        env: { ...env, ...CODEX_COMMAND_ENV, MONAD_SAID: said },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        killSignal: "SIGKILL",
      });
      await child.exited;
      if (limit.aborted || signal?.aborted) {
        killGroup(child.pid, "SIGKILL"); // What hung with it. What it started in good time is the person's, as at every login.
      }
      const name = basename(shell); // No path: a phone reads this too.
      if (!existsSync(said)) {
        return limit.aborted ? `The start files of ${name} take longer than ${limitMs / 1000} seconds, so monad cannot tell where a command of Codex's would run` : undefined;
      }
      return readFileSync(said, "utf8").trimEnd() === here
        ? undefined
        : `A start file of ${name} changes the folder, with a cd for example, so a command of Codex's would run somewhere else than its question says`;
    }),
  );
  return reasons.find((reason) => reason !== undefined);
}

/** The programs that a person sets up once. */
async function programsOf({ pair, nodeDir, signal }: CodexStartOptions, env: Env): Promise<Required<CodexStartOptions>["pair"] & { node: string; nodeFolder?: string }> {
  try {
    return { ...(pair ?? resolveCodexPair(env)), ...(await requireNode(env, nodeDir, signal)) };
  } catch (error) {
    signal?.throwIfAborted();
    throw new BackendSetupError((error as Error).message, "Codex is not set up for monad. On the computer run: monad harness");
  }
}

/**
 * Makes ready what starts the pinned Codex behind the gate for one session. Throws where Codex is not available, and
 * where the pair, node or the gate is not there. Of Codex it starts nothing itself.
 */
export async function prepareCodexStart(options: CodexStartOptions): Promise<CodexStart> {
  const { cwd, env = process.env, signal } = options;
  const unavailable = codexUnavailable(process.platform, process.arch, options.passedOn);
  if (unavailable !== undefined) {
    throw new GateError(unavailable);
  }
  const sessionFolder = realpathSync.native(cwd);
  if (holdsOwnFiles(sessionFolder, env)) {
    throw new GateError(
      "This folder holds monad's own files or lies among them, and a command in it could change what makes Codex ask. So monad does not start Codex here. Pick another folder.",
    );
  }
  const { adapter, codex, node, nodeFolder } = await programsOf(options, env);
  const base = withNodeFolder(defaultChildEnv({ nodeDir: options.nodeDir }, process.platform, env), nodeFolder);
  const git = await vendorGitEnv(options.trust ?? "untrusted", cwd, base, options.strangersConfig ?? true, signal);
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-start-")));
  const dispose = () => takeAway(folder);
  try {
    const moved = await movedCommands(folder, env.SHELL ?? "", { ...base, ...git }, signal, options.shellLimitMs);
    if (moved !== undefined) {
      throw new GateError(`${moved}. monad starts Codex when that is mended, for example in .zprofile, .zlogin, .zshenv, .bash_profile, .bash_login or .profile.`);
    }
    const gate = options.program === undefined ? gateProgram(folder) : { path: options.program, env: {} };
    // The adapter starts a Codex of its own, without the gate, when it is given no path. A path that leads nowhere it
    // cannot start.
    if (!existsSync(gate.path)) {
      throw new GateError("monad's gate for Codex is not there, so monad does not start Codex.");
    }
    const file: GateFile = {
      codex: [codex].flat(),
      home: codexHome(env),
      folder: sessionFolder,
      machine: options.machine ?? machineFolder(env),
      testServer: options.testServer,
    };
    const path = join(folder, "gate.json");
    writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
    const ended = () => endedIn(readReport(path));
    const pidOf = (what: "gate" | "codex"): number[] => readReport(path).flatMap((line) => Object.entries(line).flatMap(([key, value]) => (key === what ? [value] : [])));
    const count = (what: "given" | "refused") => readReport(path).filter((line) => what in line).length;
    const opened = (session: string) => readReport(path).some((line) => "proved" in line && line.proved === session);
    return {
      command: [node, adapter],
      env: { ...base, ...git, ...gate.env, ...nowhereElse(options.testServer), NO_BROWSER: "1", CODEX_PATH: gate.path, [CODEX_GATE_ENV]: path },
      ended,
      opened,
      confirm(session) {
        if (!opened(session) || ended() !== undefined) {
          throw new GateError(ended() ?? "monad's gate for Codex did not report, so monad does not go on with this Codex.");
        }
      },
      nothingAsks: (is) => sayNothingAsks(path, is),
      isRunning: () => pidOf("gate").some(isRunning),
      given: () => count("given"),
      refused: () => count("refused"),
      async gone() {
        // The gate first: without it Codex ends by itself, and ends its commands, which nobody else knows.
        for (const [what, program] of [["gate", gate.env.MONAD_GATE_SOURCE ?? gate.path], ["codex", file.codex.at(-1) as string]] as const) {
          for (const pid of await lateOnes(pidOf(what))) {
            // Still that program, and no other that got its number since: the adapter's word stands behind the path.
            if (lineOf(pid).includes(`${program} app-server`)) {
              console.error(`monadd: a ${what === "gate" ? "gate" : "Codex"} (${pid}) did not end, so monad ends it`);
              await end(pid);
            }
          }
        }
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
