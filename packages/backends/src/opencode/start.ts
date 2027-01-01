import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { BackendSetupError } from "@aaroncx/engine";
import type { TrustLevel } from "@aaroncx/protocol";
import { defaultChildEnv, vendorGitEnv } from "../claude.ts";
import { GateError } from "../codex/gate.ts";
import { holdsOwnFiles } from "../codex/start.ts";
import { isRunning } from "../process-tree.ts";
import { AllowedCommands } from "./commands.ts";
import { GATE_NAME, notAsWritten, writeFolder, writeGate, writeLock, type Wrote } from "./files.ts";
import { machinePlaces, machineSettings, opencodeHome, opencodeSettings, reason, type SettingsOptions } from "./home.ts";
import { opencodeUnavailable, requireOpencodeAsPinned, resolveOpencode } from "./program.ts";
import { TrialModel, writeBait } from "./trial.ts";

type Env = Record<string, string | undefined>;

export interface OpencodeStartOptions extends Pick<SettingsOptions, "provider" | "connect" | "testProviders"> {
  /** The session's folder. */
  cwd: string;
  /** monad's own environment. opencode gets nothing of it, and an allowed command what a vendor's program gets (defaultChildEnv). */
  env?: Env;
  nodeDir?: string;
  /** Both for the git of an allowed command (vendorGitEnv), and as careful as they can be without a word. */
  trust?: TrustLevel;
  strangersConfig?: boolean;
  signal?: AbortSignal;
  /**
   * A server on this computer in place of a proxy, so that opencode reaches no other one: for what monad asks opencode itself
   * (ask.ts), and for tests.
   */
  proxy?: string;
  /** For tests: the kinds of computer that count as passed, what starts the gate, and the places of the computer's settings. */
  passedOn?: readonly string[];
  gateProgram?: string[];
  machine?: string[];
}

/** All that starts opencode for one session, and what monad has to ask it for as long as it runs. */
export interface OpencodeStart {
  /** opencode's command line, its whole environment, and the empty folder that it starts in. */
  command: string[];
  env: Env;
  startIn: string;
  /** The real path of the session's folder. */
  folder: string;
  /** The commands that a person said yes to. */
  commands: AllowedCommands;
  /** monad's own model and the folder for the trial. */
  trial: TrialModel;
  bait: string;
  /**
   * Why opencode may not go on, or undefined: the gate or what stands behind it is not as monad wrote
   * it, the computer has settings for opencode now, or a message went to a model that nobody chose.
   */
  strange(): BackendSetupError | undefined;
  /** Ends every command and takes the files of the start away. After opencode has ended. */
  dispose(): void;
}

/** Takes away what a monad that was ended hard left behind: each folder has the number of its monad in its name. */
function sweep(gates: string): void {
  for (const name of readdirSync(gates)) {
    if (!isRunning(Number.parseInt(name, 10))) {
      rmSync(join(gates, name), { recursive: true, force: true });
    }
  }
}

function realFolder(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    throw new GateError("monad cannot tell where this folder really lies, so it does not start opencode there. A backslash in its name is one reason. Pick another folder.");
  }
}

/** The pinned program, which a person sets up once. */
async function programOf(env: Env): Promise<string> {
  try {
    const program = resolveOpencode(env);
    await requireOpencodeAsPinned(program);
    return program;
  } catch (error) {
    throw new BackendSetupError((error as Error).message, "opencode is not set up for monad. On the computer run: monad harness");
  }
}

/**
 * Makes ready what starts the pinned opencode for one session. Throws where opencode is not available, and where the program is
 * not there. It starts nothing itself.
 */
export async function prepareOpencodeStart(options: OpencodeStartOptions): Promise<OpencodeStart> {
  const { cwd, env = process.env, signal, machine = machinePlaces(), provider, connect, testProviders, proxy } = options;
  const unavailable = opencodeUnavailable(process.platform, process.arch, options.passedOn);
  if (unavailable !== undefined) {
    throw new GateError(unavailable);
  }
  const folder = realFolder(cwd);
  if (holdsOwnFiles(folder, env)) {
    throw new GateError(
      "This folder holds monad's own files or lies among them, and opencode reads in its folder without a question and could change there what makes it ask. So monad does not start opencode here. Pick another folder.",
    );
  }
  const settingsOfAll = machineSettings(machine);
  if (settingsOfAll !== undefined) {
    throw settingsOfAll;
  }
  const program = await programOf(env);
  const base = defaultChildEnv({ nodeDir: options.nodeDir }, process.platform, env);
  const git = await vendorGitEnv(options.trust ?? "untrusted", cwd, base, options.strangersConfig ?? true, signal);

  mkdirSync(opencodeHome(env), { recursive: true, mode: 0o700 });
  const home = realpathSync.native(opencodeHome(env));
  chmodSync(home, 0o700);
  const gates = join(home, "gates");
  mkdirSync(gates, { recursive: true, mode: 0o700 });
  sweep(gates);
  // Two places, so that whatever empties one of them, as a system does with its folder for temporary files, leaves the other.
  const gateFolder = join(gates, `${process.pid}-${randomBytes(8).toString("hex")}`);
  const start = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-opencode-start-")));
  const commands = await AllowedCommands.open({ ...base, ...git, SHELL: env.SHELL });
  const trial = new TrialModel();
  // opencode keeps what the commands of each folder printed, that of the trial too, and by this name.
  const printed = join(home, "data/opencode/shell", createHash("sha1").update(`directory:${join(start, "bait")}`).digest("hex"));
  const dispose = () => {
    commands.close();
    trial.stop();
    for (const each of [gateFolder, start]) {
      rmSync(each, { recursive: true, force: true });
    }
    try {
      rmSync(printed, { recursive: true, force: true });
    } catch {
      // What opencode keeps is no folder any more.
    }
  };
  try {
    const [empty, tmp, bait] = [join(start, "empty"), join(start, "tmp"), join(start, "bait")];
    const lock = writeLock(join(start, "lock"));
    const wrote: Wrote = { ...writeGate(gateFolder, commands.address, options.gateProgram), ...lock.wrote, ...writeFolder(empty, {}) };
    chmodSync(empty, 0o500);
    mkdirSync(tmp);
    writeBait(bait);
    const gate = join(gateFolder, GATE_NAME);
    return {
      command: [program, "acp"],
      startIn: empty,
      folder,
      commands,
      trial,
      bait,
      env: {
        // Its home and its settings folder are empty, so it finds none there. What it keeps is elsewhere.
        HOME: empty,
        XDG_CONFIG_HOME: empty,
        OPENCODE_CONFIG_DIR: empty,
        XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        TMPDIR: tmp,
        ...lock.env,
        SHELL: gate,
        USER: userInfo().username,
        LANG: "en_US.UTF-8",
        // It asks git and Mercurial about the folder by itself, and these start what a repository names. Neither is on its path,
        // and where one were, this one finds no repository and that one reads no settings of it.
        GIT_DIR: join(process.execPath, "no-repository"),
        HGRCSKIPREPO: "1",
        // It would run commands through another program of its own, if there were one.
        OPENCODE_PTY_BIN: join(process.execPath, "no-program"),
        OPENCODE_CONFIG_CONTENT: opencodeSettings({ gate, trialServer: trial.url, provider, connect, testProviders }),
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_FREE_MODELS: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        ...(proxy === undefined ? {} : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: "127.0.0.1" }),
      },
      strange() {
        const changed = notAsWritten(wrote);
        if (changed !== undefined) {
          return reason("What monad wrote for this start of opencode", `, in ${changed},`, " changed after that. It is what makes opencode ask, so monad ended opencode. Your next message starts it anew.");
        }
        if (trial.heard.length > 0) {
          return reason("opencode sent something to a model that nobody chose. It went no further than to monad itself, and monad ended opencode.");
        }
        return machineSettings(machine);
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
