import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { dirname, join } from "node:path";
import { ask, jobEnv, type Job, NEXT_SIGN_IN, NOT_THIS_ONE, notFromFile, type Said, type Starter } from "./starter.ts";
import { type Asking, isYes } from "./terminal.ts";

/**
 * monadd as a service of the person's own under Linux's systemd (decision record 0022): the unit file, and systemctl and loginctl, which
 * tell systemd about it.
 */

/** Overrides both: a command line that gets "systemctl" or "loginctl" as its next word (tests). Any system then does as Linux. */
export const SYSTEMD_PROGRAMS_ENV = "MONAD_SYSTEMD_PROGRAMS";
export const UNIT = "monadd.service";

const unitPath = () => join(homedir(), ".config", "systemd", "user", UNIT);
/** What `systemctl enable` makes of WantedBy, and by which systemd starts the unit at a sign-in. */
const wantedPath = () => join(dirname(unitPath()), "default.target.wants", UNIT);
/** The first line of each of monad's: a file without it is somebody else's. */
const MADE_BY = "# Made by monad daemon install, which writes it anew each time. monad daemon uninstall takes it away.";
const LINGERS_BY_MONAD = "# monad also ran loginctl enable-linger for this account. monad daemon uninstall takes that back too.";

/** systemctl waits until a service has ended, which monadd may take half a minute for. */
const LIMIT_MS = 45_000;

async function run(program: "systemctl" | "loginctl", ...args: string[]): Promise<Said> {
  const made = process.env[SYSTEMD_PROGRAMS_ENV]?.trim().split(/\s+/) ?? [];
  // After su there is no XDG_RUNTIME_DIR, although the account's own systemd can be there.
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, LC_ALL: "C" };
  return await ask([...made, program, ...args], LIMIT_MS, env);
}
const systemctl = (...args: string[]) => run("systemctl", "--user", ...args);

const fields = (out: string): Record<string, string> => Object.fromEntries(out.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

interface Unit {
  /** The file that systemd has it from, which need not be monad's. */
  file: string;
  /** Whether it starts at the next sign-in. */
  isOn: boolean;
  /** Its program runs, or is about to be started again. */
  runs: boolean;
  pid: number;
}

/** The unit as systemd has it. Undefined where it has none, and where there is no systemd for this account. */
async function unitNow(): Promise<Unit | undefined> {
  const { ok, out } = await systemctl("show", UNIT, "--property=LoadState,FragmentPath,UnitFileState,ActiveState,MainPID");
  const has = fields(out);
  if (!ok || !has.LoadState || has.LoadState === "not-found") {
    return undefined;
  }
  return { file: has.FragmentPath ?? "", isOn: has.UnitFileState?.startsWith("enabled") === true, runs: !["inactive", "failed"].includes(has.ActiveState ?? ""), pid: Number(has.MainPID) };
}

/** A word as systemd reads it between double quotes. What it would put in place of %h or the like is not meant. */
const quoted = (text: string): string =>
  `"${text
    .replace(/[\\"]/g, "\\$&")
    .replaceAll("%", "%%")
    .replace(/\p{Cc}/gu, (each) => `\\x${each.charCodeAt(0).toString(16).padStart(2, "0")}`)}"`;
/** The same in a command, where it puts in variables too. */
const word = (text: string): string => quoted(text).replaceAll("$", () => "$$");

/**
 * The unit file. A shell starts monadd, and is monadd then: systemd takes no program whose path has a quote or a backslash in it, but
 * any as a word behind one. It also knows how to add to a file since version 240 only.
 */
export function unitText(command: string[], env = jobEnv(systemd.read()), lingersByMonad = hasLingersByMonad()): string {
  return [
    MADE_BY,
    ...(lingersByMonad ? [LINGERS_BY_MONAD] : []),
    "[Unit]",
    "Description=monadd, which keeps the sessions of monad",
    "# However often it ended, systemd tries again.",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `ExecStart=/bin/sh -c ${word('exec "$0" "$@" >>"$MONAD_HOME/monadd.log" 2>&1')} ${[...command, "--foreground"].map(word).join(" ")}`,
    ...Object.entries(env).map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
    "WorkingDirectory=/",
    "# Again after every end but the one that somebody asked for, which is the only one with 0. Less and less often, where systemd",
    "# knows the last two of these (version 254). An older one goes on every 10 seconds for good, as launchd does on a Mac.",
    "Restart=on-failure",
    "RestartSec=10",
    "RestartSteps=5",
    "RestartMaxDelaySec=60",
    "# monadd ends its sessions itself, so only it is told to. It gets as long as monad daemon stop waits for it.",
    "KillMode=mixed",
    "TimeoutStopSec=30",
    "# A build that takes all the memory ends alone.",
    "OOMPolicy=continue",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function unitFile(): string | undefined {
  try {
    return readFileSync(unitPath(), "utf8");
  } catch {
    return undefined;
  }
}
const isMonads = (text: string | undefined): boolean => text?.startsWith(MADE_BY) === true;
const hasLingersByMonad = (): boolean => isMonads(unitFile()) && unitFile()?.includes(LINGERS_BY_MONAD) === true;

/** The words of a line of monad's own, as quoted() wrote them. */
function unquoted(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, text]) =>
    (text as string).replace(/\\x(..)|\\(.)|%%/g, (_, code, escaped) => (code ? String.fromCharCode(Number.parseInt(code, 16)) : escaped ?? "%")),
  );
}

/** Whether this is where monad writes its own, also by way of a link. */
function isOwnPath(file: string): boolean {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  return real(file) === real(unitPath());
}

async function lingers(): Promise<boolean> {
  const { ok, out } = await run("loginctl", "show-user", String(process.getuid?.()), "--property=Linger");
  return ok && fields(out).Linger === "yes"; // It fails for an account that has neither a session nor this.
}

/**
 * Whether this is a Linux of WSL's, which can have a systemd. The containers of a Windows PC run on the same kernel and cannot, and what helps
 * in WSL would end all of them. But they do not have the name that WSL gives to what it starts.
 */
export function isWsl(env: Record<string, string | undefined> = process.env, kernel = release(), has: (file: string) => boolean = existsSync): boolean {
  return Boolean(env.WSL_DISTRO_NAME) || (/microsoft/i.test(kernel) && !["/.dockerenv", "/run/.containerenv"].some(has));
}

/** For a shell, which puts the name in itself: it is not always in the environment. */
const ENABLE_AS_ROOT = 'sudo loginctl enable-linger "$(id -un)"';
const BY_HAND = "Until then monad daemon start starts it by hand, after each restart too.";

export const systemd: Starter = {
  name: "systemd",
  here: "this computer",
  refused: "",
  startsOnLoad: true,
  async cannot() {
    const look = await systemctl("show-environment");
    if (look.ok) {
      return undefined;
    }
    const isThere = !look.isMissing && (await run("systemctl", "is-system-running")).out.trim() !== "offline";
    if (isThere) {
      return `systemd does not answer for your account here (${look.says}). That is so after su or sudo, and over an ssh that opens no session. Sign in to this account directly and try again, or have Linux keep a systemd for it at all times: ${ENABLE_AS_ROOT}. ${BY_HAND}`;
    }
    return isWsl()
      ? `systemd is what starts monadd by itself on Linux, and WSL runs without it here. Put the two lines [boot] and systemd=true into /etc/wsl.conf, run wsl --shutdown in Windows, open this Linux again and try again. ${BY_HAND}`
      : "systemd is what starts monadd by itself on Linux, and this one runs without it, as in a container. monad daemon start starts it by hand, after each restart too. Whatever starts programs here instead can run: monadd --foreground";
  },
  async check() {
    const text = unitFile();
    const isForeign = text !== undefined && !isMonads(text);
    const file = isForeign ? unitPath() : (await unitNow())?.file;
    if (file && (isForeign || !isOwnPath(file))) {
      throw new Error(`${file} is a service with the name of monad's, and monad did not make it. So nothing was changed. Take it away first if monad is to have one.`);
    }
  },
  path: unitPath,
  text: (command) => unitText(command),
  has: () => isMonads(unitFile()),
  read(): Job | undefined {
    const lines = unitFile()?.split("\n") ?? [];
    const start = lines.find((line) => line.startsWith("ExecStart="));
    const env = lines.filter((line) => line.startsWith("Environment=")).flatMap(unquoted);
    return start === undefined ? undefined : { program: unquoted(start.replaceAll("$$", "$")).slice(1, -1), env: fields(env.join("\n")) };
  },
  async load() {
    const reload = await systemctl("daemon-reload");
    // By its whole path: systemd can look for units in another folder than this, as where XDG_CONFIG_HOME is set for it.
    const enable = reload.ok ? await systemctl("enable", unitPath()) : reload;
    return enable.ok ? await systemctl("start", UNIT) : enable;
  },
  start: async () => (await systemctl("start", UNIT)).ok,
  async unload() {
    return (await unitNow())?.runs === true && (await systemctl("stop", UNIT)).ok;
  },
  async isLeft() {
    const file = (await unitNow())?.file;
    return unitFile() === undefined && file !== undefined && isOwnPath(file);
  },
  async remove() {
    const isToEnd = hasLingersByMonad();
    await systemctl("disable", UNIT);
    if (isOwnPath(wantedPath())) {
      rmSync(wantedPath()); // It cannot do that where no systemd answers for the account.
    }
    rmSync(unitPath(), { force: true });
    const reload = await systemctl("daemon-reload");
    await systemctl("reset-failed", UNIT);
    const left = reload.ok
      ? []
      : [`systemd did not answer here (${reload.says}), so it can still know the service, until it starts again for your account. In a terminal where it answers this ends that at once: systemctl --user daemon-reload`];
    if (!isToEnd) {
      return left;
    }
    const { ok, says } = await run("loginctl", "--no-ask-password", "disable-linger");
    return [
      ...left,
      ok
        ? "Linux keeps the programs of your account no longer while nobody is signed in, which monad had switched on. If something else here needs it: loginctl enable-linger"
        : `That Linux keeps the programs of your account while nobody is signed in, which monad had switched on, is still so (${says}). This ends it: sudo loginctl disable-linger "$(id -un)"`,
    ];
  },
  not: async () => notFromFile(systemd) ?? ((await unitNow())?.isOn === false ? "no, somebody switched it off with systemctl (monad daemon install)" : undefined),
  async state(running) {
    const not = notFromFile(systemd);
    if (not !== undefined) {
      return not;
    }
    const look = await systemctl("show-environment");
    if (!look.ok) {
      return `not known here, because systemd does not answer for your account (${look.says})`;
    }
    const unit = await unitNow();
    if (unit === undefined || !unit.isOn) {
      return (await systemd.not()) ?? "no, systemd does not have it (monad daemon install)";
    }
    if (running !== undefined && unit.pid !== running) {
      return NOT_THIS_ONE;
    }
    return unit.runs ? `yes${(await lingers()) ? "" : ", while you are signed in to this computer"}` : NEXT_SIGN_IN;
  },
  given: async () => fields((await systemctl("show-environment")).out),
  words: async () => ({
    when: "when you sign in to this computer, and again when it ends without being asked to",
    also: [],
    stopped: (await lingers()) ? "until this computer starts again or a monad command needs it" : "until you sign in to this computer again or a monad command needs it",
  }),
};

/**
 * Without this, Linux ends monadd when its person signs out, also one that somebody installed over ssh, and starts it at the next sign-in
 * only. That is no decision of monad's, so it says what it means, and asks. Gives what to print after the answer.
 */
export async function offerLinger(asking: Asking): Promise<string[]> {
  if (await lingers()) {
    return ["It runs while nobody is signed in too: Linux keeps the programs of your account at all times (loginctl enable-linger)."];
  }
  asking.write("It ends when you sign out of this computer, over ssh too, and after a restart it waits until you sign in. A phone then reaches nothing here.\n");
  if (!asking.interactive) {
    return ["Linux can keep the programs of your account running at all times: loginctl enable-linger"];
  }
  asking.write("Linux can keep the programs of your account running at all times, from the start of the computer on (loginctl enable-linger).\n");
  if (!isYes(await asking.ask("Switch that on? [y/N] "))) {
    return ["Not now, then. loginctl enable-linger does it later."];
  }
  const { ok, says } = await run("loginctl", "--no-ask-password", "enable-linger");
  if (!ok) {
    return [`Linux wants an administrator for that (${says}). This does it: ${ENABLE_AS_ROOT}`];
  }
  const text = unitFile();
  if (text !== undefined && isMonads(text) && !hasLingersByMonad()) {
    writeFileSync(unitPath(), text.replace(MADE_BY, () => `${MADE_BY}\n${LINGERS_BY_MONAD}`));
    await systemctl("daemon-reload");
  }
  return ["It is on. monadd runs while nobody is signed in too."];
}
