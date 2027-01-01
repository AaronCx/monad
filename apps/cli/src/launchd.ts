import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";
import { jobEnv, NEXT_SIGN_IN, NOT_THIS_ONE, notFromFile, type Starter } from "./starter.ts";

/**
 * monadd as a job of macOS's launchd (decision record 0022): the file that describes it, and launchctl, which tells launchd
 * about it.
 */

/** Overrides the launchctl command line (tests point it at a fake: the real one changes the account that runs them). */
export const LAUNCHCTL_BIN_ENV = "MONAD_LAUNCHCTL_BIN";
export const JOB = "sh.monad.monadd";
/** What a person's programs run in, from the moment they sign in at the computer's own screen. */
export const DOMAIN = `gui/${process.getuid?.()}`;
const TARGET = `${DOMAIN}/${JOB}`;

const jobPath = () => join(homedir(), "Library", "LaunchAgents", `${JOB}.plist`);

async function launchctl(...args: string[]): Promise<{ ok: boolean; out: string; says: string }> {
  const command = process.env[LAUNCHCTL_BIN_ENV]?.trim().split(/\s+/) ?? ["/bin/launchctl"];
  const proc = Bun.spawn([...command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, says, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, out, says: says.trim() };
}

/** The job as launchd has it now, with the pid of the monadd that it started. Undefined where it does not have it. */
async function loadedJob(): Promise<{ pid?: number } | undefined> {
  const { ok, out } = await launchctl("print", TARGET);
  const pid = out.match(/^\tpid = (\d+)$/m)?.[1];
  return ok ? { pid: pid === undefined ? undefined : Number(pid) } : undefined;
}

/** Gives launchd the job that the file describes, which starts monadd. */
const loadJob = () => launchctl("bootstrap", DOMAIN, jobPath());

/** Takes the job from launchd until the next sign-in, and says whether it had it. Its monadd ends, after half a minute by force. */
async function unloadJob(): Promise<boolean> {
  const job = await loadedJob();
  if (!job || !(await launchctl("bootout", TARGET)).ok) {
    return false;
  }
  // launchd has it until its program ended. With another pid it is a new one, of somebody who installs at the same time.
  for (let now = await loadedJob(); now && now.pid === job.pid; now = await loadedJob()) {
    await Bun.sleep(100);
  }
  return true;
}

/** Has launchd start monadd. It cannot while nobody is signed in at the screen, as over SSH after a restart. */
async function startJob(): Promise<boolean> {
  // The last is for two that start it in the same moment.
  return (await launchctl("kickstart", TARGET)).ok || (await loadJob()).ok || (await loadedJob()) !== undefined;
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
  return `<dict>\n${Object.entries(value).map(([key, each]) => `<key>${key}</key>${xml(each)}\n`).join("")}</dict>`;
}

export function jobText(command: string[], env?: Record<string, string | undefined>): string {
  const log = join(monadStateDir(), "monadd.log");
  const job = {
    Label: JOB,
    ProgramArguments: [...command, "--foreground"],
    EnvironmentVariables: jobEnv(launchd.read(), env),
    RunAtLoad: true,
    // Again after every end but the one that somebody asked for, which is the only one with 0.
    KeepAlive: { SuccessfulExit: false },
    // Without it launchd slows down what monadd starts, such as a build.
    ProcessType: "Interactive",
    // As long as `monad daemon stop` waits for it.
    ExitTimeOut: 30,
    StandardOutPath: log,
    StandardErrorPath: log,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${xml(job)}
</plist>
`;
}

export const launchd: Starter = {
  name: "launchd",
  here: "this Mac",
  refused: "Is somebody signed in at the screen of this Mac? ",
  startsOnLoad: true,
  cannot: async () => undefined,
  check: async () => {},
  path: jobPath,
  text: (command) => jobText(command),
  has: () => existsSync(jobPath()),
  read() {
    try {
      const job = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", jobPath()]).stdout.toString());
      return { program: job.ProgramArguments, env: job.EnvironmentVariables };
    } catch {
      return undefined;
    }
  },
  async load() {
    const { ok, says } = await loadJob();
    // It has one already where somebody else ran this command in the same moment.
    return { ok: ok || (await loadedJob()) !== undefined, says };
  },
  start: startJob,
  unload: unloadJob,
  isLeft: async () => (await loadedJob()) !== undefined,
  async remove() {
    rmSync(jobPath(), { force: true });
    return [];
  },
  not: async () => notFromFile(launchd),
  async state(running) {
    const not = notFromFile(launchd);
    if (not !== undefined) {
      return not;
    }
    const job = await loadedJob();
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
