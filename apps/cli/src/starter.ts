import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { execFile } from "@aaroncx/checks";
import { monadStateDir } from "@aaroncx/engine";

/**
 * Who starts monadd by itself on a computer (decision record 0022): launchd on a Mac (launchd.ts), Windows' Task Scheduler
 * (windows-task.ts), or systemd on Linux (systemd.ts). Each of them has a file of monad's that says what it starts. Everything that
 * `monad daemon` does with one is in here, and starters.ts says which one it is.
 */
export interface Starter {
  /** As it stands in a sentence. */
  readonly name: string;
  readonly here: "this Mac" | "this computer";
  /** Said after what it answered when it did not take monadd, with a blank behind. */
  readonly refused: string;
  /** Whether load() starts monadd too. */
  readonly startsOnLoad: boolean;
  /** Why it cannot start this monadd by itself here, and what to do then. Undefined where it can. */
  cannot(command: string[]): Promise<string | undefined>;
  /** Throws where something that is not monad's has the name. */
  check(): Promise<void>;
  /** The file, which is monad's alone. */
  path(): string;
  /** What is to be in it. */
  text(command: string[]): string | Promise<string>;
  /** Whether the file is there, and is monad's. */
  has(): boolean;
  /** What the file says now, which somebody can have changed. Undefined where it cannot be used. */
  read(): Job | undefined;
  /** Has the system take what the file says. */
  load(): Promise<Taken>;
  /** Has the system start monadd. False where it does not. */
  start(): Promise<boolean>;
  /** Has the system start it again by itself after it was stopped, where a stop takes that away. start() does that too. Both say where the system does not let them. */
  allow?(): Promise<void>;
  /** Has the system not start it again, until start(). Ends its monadd where the system does that. Says whether there was anything to do. */
  unload(): Promise<boolean>;
  /** Ends what the system has started of it and is no monadd yet. After monadd itself was asked to end. */
  clear?(): Promise<void>;
  /** Whether the system still has it, although the file is gone. */
  isLeft(): Promise<boolean>;
  /** Takes the file away, and whatever else install() made. Gives what there is to say of that. */
  remove(): Promise<string[]>;
  /** That monadd does not start by itself, and why. Undefined where it does. */
  not(): Promise<string | undefined>;
  /** For `monad daemon status`. `running` is the monadd that runs. */
  state(running: number | undefined): Promise<string>;
  /** What monadd gets besides what the file says: what every program gets that the system starts for this account. */
  given?(): Promise<Record<string, string>>;
  /** `isItsOwn`: the monadd that runs now was started by the system, and not by the command. */
  words(isItsOwn?: boolean): Promise<Words>;
}

/** What differs from system to system in what install() and a stop say. */
export interface Words {
  /** When monadd starts from now on. */
  when: string;
  /** What else there is to know about that, each in a sentence of its own. */
  also: string[];
  /** How long it stays stopped. */
  stopped: string;
}

export interface Job {
  program?: string[];
  env?: Record<string, string>;
}

export interface Taken {
  ok: boolean;
  /** What the system said, where it did not. */
  says: string;
}

/** What `monad daemon status` says where the system starts monadd, and not before somebody signs in again. */
export const NEXT_SIGN_IN = "from the next sign-in on";
export const NOT_THIS_ONE = `${NEXT_SIGN_IN}. The monadd that runs now does not come back after a crash`;

/** The program of the file that is not there any more, as when monad was moved to another folder. */
export const goneFrom = (starter: Starter): string | undefined => starter.read()?.program?.find((each) => isAbsolute(each) && !existsSync(each));

export const NOT_INSTALLED = "no (monad daemon install)";

/** What can be seen from the file alone of why monadd does not start by itself. */
export function notFromFile(starter: Starter): string | undefined {
  if (!starter.has()) {
    return NOT_INSTALLED;
  }
  const gone = goneFrom(starter);
  if (gone !== undefined) {
    return `no, ${gone} is gone (monad daemon install)`;
  }
  return starter.read()?.program ? undefined : `no, ${starter.path()} cannot be used (monad daemon install)`;
}

/** An account has one such monadd, so it is the one of the usual state directory. */
export const isUsualStateDir = () => monadStateDir() === join(homedir(), ".monad");

/** What the file gets of this terminal's environment: nothing that can be a secret, because the file stays there. */
export function jobEnv(before: Job | undefined, env: Record<string, string | undefined> = process.env): Record<string, string> {
  // No file can say a control character in a way that each of the three reads.
  const folders = (env.PATH ?? "").split(delimiter).filter((folder) => isAbsolute(folder) && !/\p{Cc}/u.test(folder));
  // A phone's mixed sessions are not to go away because the next terminal does not say anything of them.
  const all: typeof env = { MONAD_APP_MIXED: before?.env?.MONAD_APP_MIXED, ...env };
  const others = ["LANG", "LC_ALL", "LC_CTYPE", "MONAD_APP_MIXED"].flatMap((name) => (all[name] ? [[name, all[name]]] : []));
  return { PATH: [...new Set(folders)].join(delimiter), ...Object.fromEntries(others), MONAD_HOME: monadStateDir() };
}

export interface Said {
  ok: boolean;
  out: string;
  /** Its error, or what it printed where it gave none, in one line. */
  says: string;
  /** The program is not there. */
  isMissing?: true;
  /** It was ended, because it took too long. */
  isLate?: true;
}

/** UTF-8 as a rule. What Windows writes in UTF-16 has a zero in every other byte. */
function decoded(bytes: Uint8Array): string {
  return new TextDecoder(bytes.length > 1 && (bytes[1] === 0 || (bytes[0] === 0xff && bytes[1] === 0xfe)) ? "utf-16" : "utf-8").decode(bytes);
}

/** Runs a program of the system's to its end, or for `limitMs`. It asks nobody anything. */
export async function ask([program = "", ...args]: string[], limitMs: number, env: Record<string, string | undefined> = process.env, cwd?: string): Promise<Said> {
  return await new Promise((resolve) => {
    execFile(program, args, { env, cwd, encoding: "buffer", timeout: limitMs, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
      if (typeof error?.code === "string") {
        resolve({ ok: false, out: "", says: error.message, isMissing: true });
        return;
      }
      if (error?.killed) {
        resolve({ ok: false, out: "", says: `no answer within ${limitMs / 1000} seconds`, isLate: true });
        return;
      }
      const said = [stderr, stdout].map((bytes) => decoded(bytes).trim().replace(/\s+/g, " ")).find((text) => text !== "");
      resolve({ ok: error === null, out: decoded(stdout), says: said ?? `it ended with ${error?.code}` });
    });
  });
}
