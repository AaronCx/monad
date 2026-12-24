import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustLevel } from "@aaroncx/protocol";
import { defaultChildEnv, findNode, isCompiled, vendorGitEnv } from "../claude.ts";
import { GateError } from "./gate.ts";
import { codexHome, machineFolder } from "./home.ts";
import { type CodexPair, resolveCodexPair } from "./pair.ts";
import { CODEX_GATE_ENV, endedIn, type GateFile, readReport } from "./run.ts";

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
   * For tests: the programs, monad's own program, the computer's settings, and a server on this computer in place of the
   * account's and the model's.
   */
  pair?: Pick<CodexPair, "adapter"> & { codex: string | string[] };
  program?: string;
  machine?: string;
  testServer?: string;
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
  /** Why the gate ended Codex, in a sentence for a person, or undefined when it did not. */
  ended(): string | undefined;
  /** Takes the files of the start away. After the adapter has ended. */
  dispose(): void;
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
 * Makes ready what starts the pinned Codex behind the gate for one session. Throws where the pair, node or the gate is
 * not there. It starts nothing itself.
 */
export async function prepareCodexStart(options: CodexStartOptions): Promise<CodexStart> {
  const { cwd, env = process.env, signal } = options;
  const { adapter, codex } = options.pair ?? resolveCodexPair(env);
  const { node, searched } = findNode(env, options.nodeDir);
  if (node === null) {
    throw new Error(`codex-acp needs node >= 22 and none was found ${searched}; install node`);
  }
  const base = defaultChildEnv({ nodeDir: options.nodeDir }, process.platform, env);
  const git = await vendorGitEnv(options.trust ?? "untrusted", cwd, base, options.strangersConfig ?? true, signal);
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-start-")));
  const dispose = () => rmSync(folder, { recursive: true, force: true });
  try {
    const gate = options.program === undefined ? gateProgram(folder) : { path: options.program, env: {} };
    // The adapter starts a Codex of its own, without the gate, when it is given no path. A path that leads nowhere it
    // cannot start.
    if (!existsSync(gate.path)) {
      throw new GateError("monad's gate for Codex is not there, so monad does not start Codex.");
    }
    const file: GateFile = {
      codex: [codex].flat(),
      home: codexHome(env),
      folder: realpathSync.native(cwd),
      machine: options.machine ?? machineFolder(env),
      testServer: options.testServer,
    };
    const path = join(folder, "gate.json");
    writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
    const ended = () => endedIn(readReport(path));
    return {
      command: [node, adapter],
      env: { ...base, ...git, ...gate.env, NO_BROWSER: "1", CODEX_PATH: gate.path, [CODEX_GATE_ENV]: path },
      ended,
      confirm(session) {
        const isProved = readReport(path).some((line) => "proved" in line && line.proved === session);
        if (!isProved || ended() !== undefined) {
          throw new GateError(ended() ?? "monad's gate for Codex did not report, so monad does not go on with this Codex.");
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
