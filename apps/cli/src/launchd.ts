import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";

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

/** An account has one such job, so it is for the usual state directory only. */
export const isUsualStateDir = () => monadStateDir() === join(homedir(), ".monad");
export const jobPath = () => join(homedir(), "Library", "LaunchAgents", `${JOB}.plist`);
export const hasJob = () => process.platform === "darwin" && isUsualStateDir() && existsSync(jobPath());

async function launchctl(...args: string[]): Promise<{ ok: boolean; out: string; says: string }> {
  const command = process.env[LAUNCHCTL_BIN_ENV]?.trim().split(/\s+/) ?? ["/bin/launchctl"];
  const proc = Bun.spawn([...command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, says, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, out, says: says.trim() };
}

/** The job as launchd has it now, with the pid of the monadd that it started. Undefined where it does not have it. */
export async function loadedJob(): Promise<{ pid?: number } | undefined> {
  const { ok, out } = await launchctl("print", TARGET);
  const pid = out.match(/^\tpid = (\d+)$/m)?.[1];
  return ok ? { pid: pid === undefined ? undefined : Number(pid) } : undefined;
}

/** Gives launchd the job that the file describes, which starts monadd. */
export const loadJob = () => launchctl("bootstrap", DOMAIN, jobPath());

/** Takes the job from launchd until the next sign-in, and says whether it had it. Its monadd ends, after half a minute by force. */
export async function unloadJob(): Promise<boolean> {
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
export async function startJob(): Promise<boolean> {
  // The last is for two that start it in the same moment.
  return (await launchctl("kickstart", TARGET)).ok || (await loadJob()).ok || (await loadedJob()) !== undefined;
}

/** What the file says now, which somebody can have changed. */
export function readJob(): { ProgramArguments?: string[]; EnvironmentVariables?: Record<string, string> } | undefined {
  try {
    return JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", jobPath()]).stdout.toString());
  } catch {
    return undefined;
  }
}
/** The program of the job that is not there any more, as when monad was moved to another folder. */
export const goneFromJob = () => readJob()?.ProgramArguments?.find((each) => isAbsolute(each) && !existsSync(each));

/** That monadd does not start by itself, and why. Undefined where it does. */
export function notByItself(): string | undefined {
  if (!hasJob()) {
    return "no (monad daemon install)";
  }
  const gone = goneFromJob();
  if (gone !== undefined) {
    return `no, ${gone} is gone (monad daemon install)`;
  }
  return readJob()?.ProgramArguments ? undefined : `no, ${jobPath()} cannot be used (monad daemon install)`;
}

/** For `monad daemon status`. `running` is the monadd that runs. */
export async function startsByItself(running: number | undefined): Promise<string> {
  const not = notByItself();
  if (not !== undefined) {
    return not;
  }
  const job = await loadedJob();
  if (running !== undefined && job?.pid !== running) {
    return "from the next sign-in on. The monadd that runs now does not come back after a crash";
  }
  return job ? "yes" : "from the next sign-in on";
}

/** What the job gets of this terminal's environment: nothing that can be a secret, because the file stays there. */
export function jobEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  // Nothing in a property list can stand for a control character.
  const folders = (env.PATH ?? "").split(delimiter).filter((folder) => isAbsolute(folder) && !/\p{Cc}/u.test(folder));
  // A phone's mixed sessions are not to go away because the next terminal does not say anything of them.
  const all: typeof env = { MONAD_APP_MIXED: readJob()?.EnvironmentVariables?.MONAD_APP_MIXED, ...env };
  const others = ["LANG", "LC_ALL", "LC_CTYPE", "MONAD_APP_MIXED"].flatMap((name) => (all[name] ? [[name, all[name]]] : []));
  return { PATH: [...new Set(folders)].join(delimiter), ...Object.fromEntries(others), MONAD_HOME: monadStateDir() };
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
    EnvironmentVariables: jobEnv(env),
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
