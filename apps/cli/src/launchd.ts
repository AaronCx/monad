import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";
import { type Job, jobEnv, NEXT_SIGN_IN, NOT_THIS_ONE, notFromFile, type Starter, type Taken } from "./starter.ts";

/**
 * What monad has macOS's launchd start: the file that describes a job, and launchctl, which tells launchd about it. One job is monadd
 * (decision record 0022). Each has commands of its own, which touch no other job.
 */

/** Overrides the launchctl command line (tests point it at a fake: the real one changes the account that runs them). */
export const LAUNCHCTL_BIN_ENV = "MONAD_LAUNCHCTL_BIN";
export const JOB = "sh.monad.monadd";
/** What a person's programs run in, from the moment they sign in at the computer's own screen. */
export const DOMAIN = `gui/${process.getuid?.()}`;

async function launchctl(...args: string[]): Promise<{ ok: boolean; out: string; says: string }> {
  const command = process.env[LAUNCHCTL_BIN_ENV]?.trim().split(/\s+/) ?? ["/bin/launchctl"];
  const proc = Bun.spawn([...command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, says, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, out, says: says.trim() };
}

/** A job by its name. */
export interface LaunchdJob {
  /** The file that describes it. */
  path(): string;
  has(): boolean;
  /** What the file says now. Undefined where it cannot be used. */
  read(): Job | undefined;
  /** The job as launchd has it now, with the pid of the program that it started. Undefined where it does not have it. */
  loaded(): Promise<{ pid?: number } | undefined>;
  /** Gives launchd the job that the file describes, which starts its program. */
  load(): Promise<Taken>;
  /** Takes the job from launchd until the next sign-in, and says whether it had it. Its program ends, after ExitTimeOut by force. */
  unload(): Promise<boolean>;
  /** Has launchd start the program. It cannot while nobody is signed in at the screen, as over SSH after a restart. */
  start(): Promise<boolean>;
}

/** `folder` is where a person's jobs are described, which launchd reads at each sign-in. */
export function launchdJob(label: string, folder = join(homedir(), "Library", "LaunchAgents")): LaunchdJob {
  const target = `${DOMAIN}/${label}`;
  const path = () => join(folder, `${label}.plist`);
  const loaded = async () => {
    const { ok, out } = await launchctl("print", target);
    const pid = out.match(/^\tpid = (\d+)$/m)?.[1];
    return ok ? { pid: pid === undefined ? undefined : Number(pid) } : undefined;
  };
  const load = () => launchctl("bootstrap", DOMAIN, path());
  return {
    path,
    has: () => existsSync(path()),
    read() {
      try {
        const job = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", path()]).stdout.toString());
        return { program: job.ProgramArguments, env: job.EnvironmentVariables };
      } catch {
        return undefined;
      }
    },
    loaded,
    async load() {
      const { ok, says } = await load();
      // It has one already where somebody else ran this command in the same moment.
      return { ok: ok || (await loaded()) !== undefined, says };
    },
    async unload() {
      const job = await loaded();
      if (!job || !(await launchctl("bootout", target)).ok) {
        return false;
      }
      // launchd has it until its program ended. With another pid it is a new one, of somebody who installs at the same time.
      for (let now = await loaded(); now && now.pid === job.pid; now = await loaded()) {
        await Bun.sleep(100);
      }
      return true;
    },
    // The last is for two that start it in the same moment.
    start: async () => (await launchctl("kickstart", target)).ok || (await load()).ok || (await loaded()) !== undefined,
  };
}

type Value = string | number | boolean | string[] | { [key: string]: Value };
function xml(value: Value): string {
  if (typeof value === "string") {
    return `<string>${Bun.escapeHTML(value)}</string>`;
  }
  if (typeof value === "number") {
    return `<integer>${value}</integer>`;
  }
  if (typeof value === "boolean") {
    return `<${value}/>`;
  }
  if (Array.isArray(value)) {
    return `<array>${value.map(xml).join("")}</array>`;
  }
  return `<dict>\n${Object.entries(value).map(([key, each]) => `<key>${Bun.escapeHTML(key)}</key>${xml(each)}\n`).join("")}</dict>`;
}

/** The file of a job. */
export const plistText = (job: { Label: string } & { [key: string]: Value }): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${xml(job)}
</plist>
`;

const monadd = launchdJob(JOB);

export function jobText(command: string[], env?: Record<string, string | undefined>): string {
  const log = join(monadStateDir(), "monadd.log");
  return plistText({
    Label: JOB,
    ProgramArguments: [...command, "--foreground"],
    EnvironmentVariables: jobEnv(monadd.read(), env),
    RunAtLoad: true,
    // Again after every end but the one that somebody asked for, which is the only one with 0.
    KeepAlive: { SuccessfulExit: false },
    // Without it launchd slows down what monadd starts, such as a build.
    ProcessType: "Interactive",
    // As long as `monad daemon stop` waits for it.
    ExitTimeOut: 30,
    StandardOutPath: log,
    StandardErrorPath: log,
  });
}

export const launchd: Starter = {
  name: "launchd",
  here: "this Mac",
  refused: "Is somebody signed in at the screen of this Mac? ",
  startsOnLoad: true,
  cannot: async () => undefined,
  check: async () => {},
  path: monadd.path,
  text: (command) => jobText(command),
  has: monadd.has,
  read: monadd.read,
  load: monadd.load,
  start: monadd.start,
  unload: monadd.unload,
  isLeft: async () => (await monadd.loaded()) !== undefined,
  async remove() {
    rmSync(monadd.path(), { force: true });
    return [];
  },
  not: async () => notFromFile(launchd),
  async state(running) {
    const not = notFromFile(launchd);
    if (not !== undefined) {
      return not;
    }
    const job = await monadd.loaded();
    if (running !== undefined && job?.pid !== running) {
      return NOT_THIS_ONE;
    }
    return job ? "yes" : NEXT_SIGN_IN;
  },
  words: async () => ({
    when: "when you sign in to this Mac, and again when it ends without being asked to",
    also: ["When a session first reads in Documents, Desktop, Downloads or on another disk, macOS asks for monadd at the screen of this Mac, and the session waits."],
    stopped: "until you sign in to this Mac again or a monad command needs it",
  }),
};
