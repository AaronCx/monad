import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, networkInterfaces, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isCompiled } from "@aaroncx/backends";
import { callsWith, inTurn, replaceOwnFile } from "@aaroncx/engine";
import { isHomeAddress } from "@aaroncx/protocol";
import { RELAY_NAME } from "@aaroncx/protocol/relay";
import { launchd, launchdJob, plistText } from "./launchd.ts";
import { askRelay } from "./relay-ask.ts";
import { LOG_LIMIT, LOG_MOST } from "./relay-job.ts";
import { displayText } from "./render.ts";
import { askRouter, type AtHome, type Outer } from "./router.ts";
import { ask, isUsualStateDir } from "./starter.ts";

/**
 * What monad asks of a Mac that is to be its person's relay, and what it changes there (decision record 0023, "The Mac at home as
 * the relay"): the job that launchd runs, the sandbox around it, and what the system says of its router, its firewall and a
 * sign-in after a restart. What the person reads and answers is in relay-here.ts.
 */

/**
 * Overrides the programs that are only asked something, and the try of the sandbox: a command line that gets a program's name as
 * its next word (tests).
 */
export const MAC_PROGRAMS_ENV = "MONAD_MAC_PROGRAMS";
export const RELAY_JOB = "sh.monad.relay";

const PROGRAMS = {
  "sandbox-exec": "/usr/bin/sandbox-exec",
  "dns-sd": "/usr/bin/dns-sd",
  fdesetup: "/usr/bin/fdesetup",
  defaults: "/usr/bin/defaults",
  socketfilterfw: "/usr/libexec/ApplicationFirewall/socketfilterfw",
} as const;

function program(name: keyof typeof PROGRAMS): string[] {
  const made = process.env[MAC_PROGRAMS_ENV]?.trim().split(/\s+/);
  return made === undefined ? [PROGRAMS[name]] : [...made, name];
}

/** They only look something up. */
const ASK_MS = 5_000;
/** A program of 70 MB that macOS checks at its first start. */
const TRY_MS = 30_000;
/** Until the relay answers that launchd has just started. */
const START_MS = 15_000;
/** launchctl also says no where launchd is still at it, and then the job is gone a moment later. */
const LET_GO_MS = 10_000;
/** And so long another command waits that changes the relay too: the sandbox is tried, the relay starts, and may have to go back. */
const TURN_MS = 90_000;
/** What the relay says by itself is shorter than this. */
const WORD_MOST = 400;

/**
 * What the relay may do on this Mac, which is next to nothing. Everything is denied that is not in here: each file of the
 * person's, every network call to somebody, and every other program. What it reads is what every program needs to start, the
 * clock's zone, and itself. Without the folder "/" and without ICU's tables Bun does not start at all, and where it may look at a
 * file but not read it, as with the clock's zone, it dies. It listens on its own port alone. Its log is open already when it
 * starts, and it may see how large that is.
 *
 * "deny default" leaves some things open until they are named: who else runs, whether a file is there, and the Mac's serial number.
 * By which name a program is signed is one of them by itself, which "process-info*" does not cover.
 * What the system says by sysctl is by name too, because the environment of every other program of the person's is among it, in
 * which keys of AI providers can stand, and every connection of this Mac. Bun needs the values of the processor, and the relay
 * this Mac's own addresses, which newer systems have under the longer of the two names.
 */
const SANDBOX = `(version 1)
; monad relay install --here wrote this, and monad relay uninstall --here takes it away.
(deny default)
(deny process-info* process-info-codesignature file-test-existence iokit-get-properties nvram*)
(allow process-info* process-info-codesignature (target self))
(allow process-exec (literal (param "MONAD")))
(allow file-read* file-test-existence (literal "/") (literal (param "MONAD"))
  (subpath "/usr/lib") (subpath "/usr/share/icu")
  (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (literal "/etc") (literal "/var") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone") (subpath "/usr/share/zoneinfo"))
(allow file-test-existence (literal "/etc/localtime"))
(allow file-read-metadata (literal (param "LOG")))
(allow sysctl-read (sysctl-name-prefix "hw." "machdep.cpu.")
  (sysctl-name "kern.osproductversion" "kern.osrelease" "kern.osversion" "kern.version" "net.routetable" "net.routetable.0.0.3.0"))
(allow mach-priv-task-port (target self))
(allow network-bind (local tcp (string-append "*:" (param "PORT"))))
(allow network-inbound (local tcp (string-append "*:" (param "PORT"))))
`;

/**
 * For sh: empties the log that it is given first, where that is too large, and becomes the program behind it. The relay does that by
 * itself, but not where the sandbox never starts it: then launchd tries it every ten seconds, and each try leaves a line there.
 */
const SMALL_LOG = `[ "$(/usr/bin/stat -f %z "$0")" -le ${LOG_MOST} ] || : > "$0"; exec "$@"`;

/** What is to be true of the relay from now on. */
export interface Wanted {
  /** The one that it has, where none is named. */
  port?: number;
  /** They come to those that it has. */
  names: string[];
}

/** What the relay is there for. */
export interface Served {
  port: number;
  /** The computers that may have a line there. */
  names: string[];
}

/** The relay as the file of its job has it. */
export interface RelayJob extends Served {
  /** The program that it is, and whether that is not there any more, as when monad was moved. */
  monad: string;
  isGone: boolean;
}

export interface RelayRuns {
  pid: number;
  since: Date;
  /** monad was renewed since then, so this is still the one from before. */
  isOlder: boolean;
}

/** Whether somebody listens at this port of this Mac. */
function isTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

export type Put = { ok: true } | { ok: false; why: string };

export type Firewall = "off" | "on" | "blocks-all";
/** What brings this Mac back after a restart. */
export type SignIn = "by-itself" | "by-hand" | "file-vault";

export interface ThisMac {
  /** Why it cannot be a relay by this monad, in words for the person. */
  cannot(): string | undefined;
  /** What its router says. */
  outer(): Promise<Outer>;
  atHome(): Promise<AtHome>;
  /** Undefined where it does not say so. */
  firewall(): Promise<Firewall | undefined>;
  signIn(): Promise<SignIn | undefined>;
  /** What is installed. Undefined where nothing is, or where nobody can make anything of the file. */
  job(): RelayJob | undefined;
  /** Whether there is a job: a file of one, also where nobody can make anything of it, or one that launchd has without a file. */
  hasJob(): Promise<boolean>;
  /** How it runs. Undefined where it does not. */
  runs(): Promise<RelayRuns | undefined>;
  /** The last thing that it said. */
  lastWord(): string | undefined;
  /** Why a port is none for a relay that is not there yet, in words for the person. */
  whyNotFree(port: number): Promise<string | undefined>;
  /**
   * Has launchd run it from now on, in place of the one before, and sees that it answers. Where that does not work all is as it
   * was, as far as launchd does its part.
   */
  put(wanted: Wanted): Promise<Put>;
  /** Ends it, and takes its files away. Where one still runs or answers at one of these ports after that, all of it stays. */
  remove(ports: number[]): Promise<Put>;
}

export interface MacOptions {
  /** $MONAD_HOME. */
  home: string;
  /** For tests: the program, where launchd finds its jobs, and how long the relay has to answer and launchd to let it go. */
  monad?: string;
  jobs?: string;
  startMs?: number;
  letGoMs?: number;
}

export function thisMac({ home, monad = isCompiled(import.meta.dir) ? realpathSync(process.execPath) : undefined, jobs, startMs = START_MS, letGoMs = LET_GO_MS }: MacOptions): ThisMac {
  const job = launchdJob(RELAY_JOB, jobs);
  const [profile, log] = [join(home, "relay.sb"), join(home, "relay.log")];
  /** Any other monad than that of ~/.monad has no relay here, and leaves launchd alone. */
  const canHaveIt = isUsualStateDir() || jobs !== undefined;

  /**
   * The relay's program in its sandbox, with whatever is behind it. The sandbox knows a file by its real path alone, and the folder
   * of monad's files can be a link.
   */
  const inSandbox = (of: string, port: number, ...words: string[]): string[] => ["-D", `MONAD=${of}`, "-D", `LOG=${join(realpathSync(home), "relay.log")}`, "-D", `PORT=${port}`, "-f", profile, of, ...words];

  // The log is the one thing that somebody can write who broke into the relay, and this goes to the person's terminal.
  const lastWord = (): string | undefined => {
    try {
      const line = displayText(readFileSync(log, "utf8").trim().split("\n").at(-1) ?? "");
      return line.length > WORD_MOST ? `${line.slice(0, WORD_MOST)}...` : line || undefined;
    } catch {
      return undefined;
    }
  };

  /** What the file of the job says by now, as this command wrote it. */
  const readJob = (): RelayJob | undefined => {
    const words = job.read()?.program ?? [];
    const at = words.indexOf("relay");
    const [port, names] = [Number(words[words.indexOf("--port") + 1]), words.filter((word, index) => words[index - 1] === "--allow" && RELAY_NAME.test(word))];
    const own = words[at - 1];
    return at > 0 && own !== undefined && Number.isInteger(port) && port > 0 && names.length > 0 ? { monad: own, isGone: !existsSync(own), port, names } : undefined;
  };

  // All that the relay has of an environment. launchd itself would hand on what somebody gave to all programs with launchctl setenv,
  // such as a key. The second is only so that the relay of a test is on this Mac alone.
  const environment = { HOME: homedir(), ...(process.env.MONAD_APP_TEST === "1" ? { MONAD_APP_TEST: "1" } : {}) };

  const text = (of: string, { port, names }: Served): string =>
    plistText({
      Label: RELAY_JOB,
      ProgramArguments: [
        ...["/usr/bin/env", "-i", ...Object.entries(environment).map(([name, value]) => `${name}=${value}`)],
        ...["/bin/sh", "-c", SMALL_LOG, log],
        ...[PROGRAMS["sandbox-exec"], ...inSandbox(of, port, "relay", "job", "--port", String(port), ...names.flatMap((name) => ["--allow", name]))],
      ],
      // Any other one the relay could not read, and then it would not start.
      WorkingDirectory: "/",
      RunAtLoad: true,
      // Again after every end, for as long as its program is there.
      KeepAlive: { PathState: { [of]: true } },
      // So that nobody who broke into the relay fills the disk by its log, which he has open.
      SoftResourceLimits: { FileSize: LOG_LIMIT },
      HardResourceLimits: { FileSize: LOG_LIMIT },
      // Without it launchd slows it down, and each phone with it.
      ProcessType: "Interactive",
      StandardOutPath: log,
      StandardErrorPath: log,
    });

  /** Starts monad in the sandbox once. Without one no relay listens here: what comes to it comes from everybody. */
  const whyNoSandbox = async (of: string, port: number): Promise<string | undefined> => {
    const tried = await ask([...program("sandbox-exec"), ...inSandbox(of, port, "--version")], TRY_MS, environment, "/");
    return tried.ok && tried.out.startsWith("monad ")
      ? undefined
      : `The relay is to run in Apple's sandbox, in which it can read none of your files, and this macOS does not start it there: ${tried.isMissing ? "its program sandbox-exec is missing" : tried.says}. Without the sandbox monad makes no Mac a relay, because everybody can knock there. A small server is the other way: monad relay install`;
  };

  /** Who else has the port. */
  const whyNotFree = async (port: number): Promise<string | undefined> => {
    if (!(await isTaken(port))) {
      return undefined;
    }
    const [answer] = await askRelay(["127.0.0.1"], port, { forMs: 0 });
    return answer?.why === undefined
      ? `A relay of monad's answers at port ${port} of this Mac already, which somebody started by hand. End that one where it runs, with Ctrl-C, and run this again.`
      : `Another program on this Mac uses port ${port}. Name a free one with --port.`;
  };

  /** The files as they were, for when something does not work. */
  const keepBefore = (): (() => void) => {
    const before = [profile, job.path()].map((path) => ({ path, text: existsSync(path) ? readFileSync(path, "utf8") : undefined }));
    return () => {
      for (const { path, text } of before) {
        if (text === undefined) {
          rmSync(path, { force: true });
        } else {
          writeFileSync(path, text);
        }
      }
    };
  };

  /** Takes the relay from launchd, and says whether it is gone there. What counts is what launchd has, and not what launchctl said. */
  const isLetGo = async (): Promise<boolean> => {
    await job.unload();
    for (const until = performance.now() + letGoMs; (await job.loaded()) !== undefined; await Bun.sleep(200)) {
      if (performance.now() >= until) {
        return false;
      }
    }
    return true;
  };

  /** Two commands at once would each write the names that they read before, and the last one would lose those of the other. */
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return inTurn(join(home, "relay-here.lock"), { limitMs: TURN_MS }, work);
  };

  const put = async (wanted: Wanted): Promise<Put> => {
    if (monad === undefined) {
      throw new Error("no program");
    }
    const present = readJob();
    const port = wanted.port ?? present?.port;
    if (port === undefined) {
      return { ok: false, why: "The relay on this Mac was ended in the meantime." };
    }
    // Only one that runs has the port. One that launchd starts in vain can have lost it to somebody else. Where its file is gone nobody
    // knows which port it has, and then it shows in a moment whether that was this one.
    const isOurs = (present === undefined || present.port === port) && (await job.loaded())?.pid !== undefined;
    const taken = isOurs ? undefined : await whyNotFree(port);
    if (taken !== undefined) {
      return { ok: false, why: taken };
    }
    const back = keepBefore();
    replaceOwnFile(profile, SANDBOX);
    const noSandbox = await whyNoSandbox(monad, port);
    if (noSandbox !== undefined) {
      back();
      return { ok: false, why: noSandbox };
    }
    // launchd would make it for everybody to read.
    closeSync(openSync(log, "a", 0o600));
    mkdirSync(dirname(job.path()), { recursive: true });
    const next = `${job.path()}.${process.pid}`;
    writeFileSync(next, text(monad, { port, names: [...new Set([...(present?.names ?? []), ...wanted.names])] }));
    chmodSync(next, 0o644); // launchd takes none that others may write to.
    const wasOn = (await job.loaded()) !== undefined;
    if (!(await isLetGo())) {
      // That one goes on with what it was started with, and launchd takes no other one beside it.
      rmSync(next);
      back();
      return { ok: false, why: "launchd does not let go of the relay that runs now, so it starts no other one." };
    }
    renameSync(next, job.path());
    const { ok, says } = await job.load();
    const answers = ok && (await askRelay(["127.0.0.1"], port, { forMs: startMs }))[0]?.why;
    if (ok && answers === undefined) {
      return { ok: true };
    }
    const why = ok
      ? `launchd started the relay, and it does not answer at port ${port}. ${lastWord() === undefined ? "It said nothing" : `The last thing that it said: ${lastWord()}`}`
      : `launchd did not take the relay (${says}). ${launchd.refused.trim()}`;
    if (await isLetGo()) {
      back();
      if (wasOn && present) {
        await job.load();
        await askRelay(["127.0.0.1"], present.port, { forMs: startMs });
      }
    }
    return { ok: false, why };
  };

  return {
    cannot() {
      if (monad === undefined) {
        return "This monad runs from its source, and launchd needs the program that is made of it. Build it with bun run build, put it where it is to stay, and run the same with that one: <folder>/monad relay install --here";
      }
      return canHaveIt ? undefined : `Only the monad of ~/.monad can have this Mac's relay, and MONAD_HOME says ${home}.`;
    },
    outer: () => askRouter(program("dns-sd")),
    async atHome() {
      const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
      const calls = await callsWith();
      const address = isHomeAddress(calls) ? calls : own.find(({ internal, address }) => !internal && isHomeAddress(address) && !address.startsWith("169.254."))?.address;
      const name = (await ask(["/usr/sbin/scutil", "--get", "LocalHostName"], ASK_MS)).out.trim();
      return { ...(address === undefined ? {} : { address }), ...(name === "" ? {} : { name: `${name}.local` }) };
    },
    async firewall() {
      const state = /State = (\d)/.exec((await ask([...program("socketfilterfw"), "--getglobalstate"], ASK_MS)).out)?.[1];
      return state === undefined ? undefined : state === "0" ? "off" : state === "1" ? "on" : "blocks-all";
    },
    async signIn() {
      const vault = (await ask([...program("fdesetup"), "isactive"], ASK_MS)).out.trim();
      if (vault === "true") {
        return "file-vault";
      }
      const who = await ask([...program("defaults"), "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"], ASK_MS);
      return who.ok && who.out.trim() === userInfo().username ? "by-itself" : vault === "false" ? "by-hand" : undefined;
    },
    job: readJob,
    hasJob: async () => canHaveIt && (job.has() || (await job.loaded()) !== undefined),
    async runs() {
      const pid = (await job.loaded())?.pid;
      if (pid === undefined) {
        return undefined;
      }
      const since = new Date((await ask(["/bin/ps", "-o", "lstart=", "-p", String(pid)], ASK_MS, { ...process.env, LC_ALL: "C" })).out.trim());
      const own = readJob()?.monad;
      // The file that it runs from is another one than that at its path by now.
      const file = /^i(\d+)$/m.exec((await ask(["/usr/sbin/lsof", "-w", "-a", "-p", String(pid), "-d", "txt", "-Fi"], ASK_MS)).out)?.[1];
      const isOlder = file !== undefined && own !== undefined && existsSync(own) && String(statSync(own, { bigint: true }).ino) !== file;
      return Number.isNaN(since.getTime()) ? undefined : { pid, since, isOlder };
    },
    lastWord,
    whyNotFree,
    put: (wanted) => alone(() => put(wanted)),
    remove: (ports) =>
      alone(async () => {
        if (!(await isLetGo())) {
          return { ok: false, why: "launchd does not let go of the relay." };
        }
        // launchctl also finds no job where it cannot look, or looks at another user's. So the port has the last word.
        for (const port of ports) {
          if ((await askRelay(["127.0.0.1"], port, { forMs: 0 }))[0]?.why === undefined) {
            return { ok: false, why: `launchd says that it has no relay, and one answers at port ${port} all the same. If you started that one by hand, end it where it runs, with Ctrl-C.` };
          }
        }
        for (const path of [job.path(), profile, log]) {
          rmSync(path, { force: true });
        }
        return { ok: true };
      }),
  };
}
