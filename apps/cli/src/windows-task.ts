import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BY_ITSELF_FLAG, type ByItself, byItselfPath, daemonInfoPath, monadStateDir, readByItself } from "@aaroncx/engine";
import { ask, jobEnv, notFromFile, type Said, type Starter } from "./starter.ts";

/**
 * monadd as a task of Windows (decision record 0022): what the Task Scheduler gets, and schtasks, reg and whoami, which tell Windows about
 * it. Where Windows takes no task, monadd stands in the account's list of what starts at a sign-in, the Run key of its registry.
 */

/** Overrides all three: a command line that gets "schtasks", "reg" or "whoami" as its next word (tests). Any system then does as Windows. */
export const WINDOWS_PROGRAMS_ENV = "MONAD_WINDOWS_PROGRAMS";

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "monadd";
/** What Windows reads of a command in that list. */
const RUN_LIMIT = 260;
const MADE_BY = "Made by monad daemon install. monad daemon uninstall takes it away.";
/** On some computers schtasks never answers. */
const LIMIT_MS = 15_000;
/** How often Windows is asked to run the task, and how long its monadd may take to come up each time. */
const START_TRIES = 3;
const START_TRY_MS = 5_000;

async function run(program: "schtasks" | "reg" | "whoami", ...args: string[]): Promise<Said> {
  const made = process.env[WINDOWS_PROGRAMS_ENV]?.trim().split(/\s+/);
  // Git brings a whoami of its own, so they are Windows' by their whole path.
  return await ask(made ? [...made, program, ...args] : [join(process.env.SystemRoot || "C:\\Windows", "System32", `${program}.exe`), ...args], LIMIT_MS);
}

/** All accounts of a computer have their tasks in one list. So the name has the account in it, by what stays when somebody renames it. */
export const taskName = (sid: string) => `monadd-${sid}`;

async function accountId(): Promise<{ sid?: string; says: string }> {
  const { ok, out, says } = await run("whoami", "/user", "/fo", "csv", "/nh");
  return { sid: ok ? out.match(/"(S-1-[\d-]+)"\s*$/)?.[1] : undefined, says };
}

/**
 * The task. Two things start it: the sign-in of this account, and every five minutes, which finds it at work (IgnoreNew) or brings
 * back a monadd that crashed. What Windows calls RestartOnFailure is for a task that could not start, and not for a program that
 * ended. It needs no administrator and no password, and so starts only while this account is signed in. Its priority is the one of a
 * program that somebody starts: that of a task is lower, and a build in a session would have it too.
 */
export function taskText(program: string, sid: string): string {
  const text = (value: string) => Bun.escapeHTML(value);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>monad</Author>
    <Description>monadd, which keeps the sessions of monad. ${MADE_BY}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${text(sid)}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${text(sid)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${text(program)}</Command>
      <Arguments>${BY_ITSELF_FLAG}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

interface Task {
  name: string;
  isMonads: boolean;
  isOn: boolean;
  /** What it starts. */
  program?: string;
  /** schtasks did not answer, so this is only what monad made of it. */
  isGuess?: true;
}

const LETTERS = { lt: "<", gt: ">", quot: '"', apos: "'", "#x27": "'", "#39": "'", amp: "&" };

/**
 * The task as Windows has it, undefined where it shows none. What schtasks says is in the language of the computer, and its XML is
 * not.
 */
async function taskNow(name: string): Promise<Task | undefined> {
  const { ok, out, isLate } = await run("schtasks", "/query", "/tn", name, "/xml");
  if (isLate) {
    return { name, isMonads: true, isOn: true, isGuess: true };
  }
  const settings = out.match(/<Settings>[\s\S]*<\/Settings>/)?.[0] ?? "";
  const program = out.match(/<Command>([^<]*)<\/Command>/)?.[1]?.replace(/&(lt|gt|quot|apos|#x27|#39|amp);/g, (_, each) => LETTERS[each as keyof typeof LETTERS]);
  return ok ? { name, isMonads: out.includes(MADE_BY), isOn: !/<Enabled>\s*false\s*<\/Enabled>/.test(settings), program } : undefined;
}

/** What the list of what starts at a sign-in has under monad's name. */
async function inRunKey(): Promise<"monad's" | "somebody else's" | undefined> {
  const { ok, out } = await run("reg", "query", RUN_KEY, "/v", RUN_VALUE);
  return ok ? (out.trimEnd().endsWith(`" ${BY_ITSELF_FLAG}`) ? "monad's" : "somebody else's") : undefined;
}

/** Whether Windows gives this program a window of its own, which it says in its head: 3 is a program for a console. */
export function opensWindow(program: string): boolean {
  const head = Buffer.alloc(4096);
  const file = openSync(program, "r");
  try {
    readSync(file, head, 0, head.length, 0);
  } finally {
    closeSync(file);
  }
  const at = head.toString("latin1", 0, 2) === "MZ" ? head.readUInt32LE(0x3c) : head.length;
  return at + 0x5e <= head.length && head.readUInt16LE(at + 0x5c) === 3;
}

const textOf = (job: ByItself) => `${JSON.stringify(job, null, 2)}\n`;
const write = (job: ByItself) => writeFileSync(byItselfPath(), textOf(job));

function saved(): ByItself | undefined {
  try {
    return readByItself();
  } catch {
    return undefined; // It cannot be used, which status says.
  }
}

/** The task that starts monadd. Undefined where the list of what starts at a sign-in does that, although Windows can have a task then too. */
const taskOf = (job: ByItself | undefined) => (job?.noTask === undefined ? job?.task : undefined);

/** The same as Windows has it now. Undefined also where somebody put another one in its place, to which nothing is done then. */
async function ownTask(job: ByItself | undefined): Promise<Task | undefined> {
  const name = taskOf(job);
  const now = name === undefined ? undefined : await taskNow(name);
  return now?.isMonads ? now : undefined;
}

/** The task of the file, and the one that this account would have: the file can be gone. */
async function names(): Promise<string[]> {
  const { sid } = await accountId();
  return [...new Set([saved()?.task, sid && taskName(sid)])].filter((name): name is string => Boolean(name));
}

/** What the last monadd wrote of itself, where it is still there. */
function lastInfo(): string | undefined {
  try {
    return readFileSync(daemonInfoPath(), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Has Windows run the task, and says whether a monadd came up. Windows says yes also where it starts nothing, as when nobody is
 * signed in at the screen, or when the program of the last time is not quite gone. So it is asked more than once: of a task that
 * runs it starts no second one. `before` is lastInfo() of before: after a restart the file can be left over, and its number be that of
 * another program.
 */
async function runTask(name: string, before: string | undefined): Promise<boolean> {
  for (let tries = 0; tries < START_TRIES; tries += 1) {
    if (!(await run("schtasks", "/run", "/tn", name)).ok) {
      return false;
    }
    for (const start = performance.now(); performance.now() - start < START_TRY_MS; await Bun.sleep(100)) {
      const info = lastInfo();
      try {
        if (info !== undefined && info !== before) {
          process.kill(JSON.parse(info).pid, 0);
          return true;
        }
      } catch {} // Not yet.
    }
  }
  return false;
}

/**
 * Whether the task is on or off afterwards. One that is so already is left as it is: an account can have one that it may not change. And
 * where schtasks has just not answered, asking it once more would only take as long again.
 */
async function turn(task: Task, to: "/enable" | "/disable"): Promise<Omit<Said, "out">> {
  if (task.isGuess) {
    return { ok: false, says: "", isLate: true };
  }
  return task.isOn === (to === "/enable") ? { ok: true, says: "" } : await run("schtasks", "/change", "/tn", task.name, to);
}

/** From now on monadd starts by itself again, whoever stopped it, or it says why not. Gives the task that does it, where one can. */
async function switchOn(): Promise<string | undefined> {
  const now = saved();
  if (now?.off) {
    write({ ...now, off: undefined });
  }
  const task = await ownTask(now);
  if (task === undefined) {
    return undefined;
  }
  const { ok, says, isLate } = await turn(task, "/enable");
  if (isLate) {
    console.error("monad: Windows gives no answer about its task for monadd (schtasks), so nobody knows whether monadd starts by itself. monad daemon start asks it again.");
  } else if (!ok) {
    console.error(
      `monad: Windows did not switch on its task for monadd (${says}), so monadd does not start by itself. In a terminal that runs as administrator this does it: schtasks /change /tn ${task.name} /enable. Or monad daemon install has monadd start when you sign in.`,
    );
  }
  return ok ? task.name : undefined;
}

async function createTask({ task = "", program }: ByItself): Promise<Said> {
  const file = join(monadStateDir(), `monadd-task-${process.pid}.xml`);
  try {
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskText(program[0] as string, task.slice(taskName("").length)), "utf16le")]));
    return await run("schtasks", "/create", "/tn", task, "/xml", file, "/f");
  } finally {
    rmSync(file, { force: true });
  }
}

export const windowsTask: Starter = {
  name: "Windows",
  here: "this computer",
  refused: "",
  startsOnLoad: false,
  async cannot(command) {
    const program = command[0] as string;
    if (command.length > 1 || opensWindow(program)) {
      return `This monadd (${command.join(" ")}) would open a window each time that Windows starts it by itself. Only the finished program does without one: bun run build makes it, and monad and monadd belong into one folder then. Until then monad daemon start starts it by hand.`;
    }
    return /%[^%]+%|\$\(/.test(program) ? `Windows would read something else out of the path ${program}. Put monad into a folder without % and $( in its name, and try again.` : undefined;
  },
  async check() {
    for (const name of await names()) {
      if ((await taskNow(name))?.isMonads === false) {
        throw new Error(`Windows has a task ${name} that monad did not make, so nothing was changed. Take it away first if monadd is to start by itself.`);
      }
    }
    if ((await inRunKey()) === "somebody else's") {
      throw new Error(`The value ${RUN_VALUE} in ${RUN_KEY} is not monad's, so nothing was changed. Take it away first if monadd is to start by itself.`);
    }
  },
  path: byItselfPath,
  async text(command) {
    const { sid, says } = await accountId();
    return textOf({ madeBy: "monad daemon install", program: command, env: jobEnv(saved()), ...(sid ? { task: taskName(sid) } : { noTask: says }) });
  },
  has: () => existsSync(byItselfPath()),
  read: saved,
  async load() {
    const now = saved() as ByItself;
    const made = now.task ? await createTask(now) : { ok: false, says: now.noTask ?? "" };
    // Windows can have one all the same: it did not say so in time, or an administrator's terminal made it, and only such a one may
    // change it. That is as good where it starts this program.
    const there = made.ok ? undefined : await ownTask(now);
    if (made.ok || (there !== undefined && there.program === now.program[0] && (await turn(there, "/enable")).ok)) {
      await run("reg", "delete", RUN_KEY, "/v", RUN_VALUE, "/f"); // From a time when Windows took no task.
      return { ok: true, says: "" };
    }
    const line = `"${now.program[0]}" ${BY_ITSELF_FLAG}`;
    if (line.length > RUN_LIMIT) {
      return { ok: false, says: `${made.says}, and for the list of what starts at a sign-in its path is too long` };
    }
    const listed = await run("reg", "add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", line, "/f");
    write({ ...now, task: there?.name, noTask: made.says });
    return listed.ok ? listed : { ok: false, says: `${made.says}, and the list of what starts at a sign-in: ${listed.says}` };
  },
  async start() {
    const before = lastInfo(); // First of all: a monadd that comes up from now on is as good, whoever started it.
    const task = await switchOn();
    return task !== undefined && (await runTask(task, before));
  },
  async allow() {
    await switchOn();
  },
  async unload() {
    const now = saved();
    if (now === undefined || now.off) {
      return false;
    }
    write({ ...now, off: true }); // That is the stop. Windows can have a task that it does not show, or does not let this account switch off.
    const task = await ownTask(now);
    if (task !== undefined) {
      await turn(task, "/disable");
    }
    return true;
  },
  async clear() {
    const task = await ownTask(saved());
    if (task !== undefined && !task.isGuess) {
      await run("schtasks", "/end", "/tn", task.name); // It could have been about to start monadd.
    }
  },
  async isLeft() {
    for (const name of await names()) {
      const now = await taskNow(name);
      if (now?.isMonads && !now.isGuess) {
        return true;
      }
    }
    return (await inRunKey()) === "monad's";
  },
  async remove() {
    const own = taskOf(saved());
    const left: string[] = [];
    const says: string[] = [];
    for (const name of await names()) {
      const now = await taskNow(name);
      if (now?.isGuess && name !== own) {
        says.push(`Windows does not say whether it still has the task ${name} (no answer from schtasks). It would start nothing now. This takes it away: schtasks /delete /tn ${name} /f`);
        continue;
      }
      if (!now?.isMonads) {
        continue;
      }
      const gone = await run("schtasks", "/delete", "/tn", name, "/f");
      if (!gone.ok) {
        left.push(`its task (${gone.says}). In a terminal that runs as administrator this does it: schtasks /delete /tn ${name} /f`);
      }
    }
    if ((await inRunKey()) === "monad's") {
      const gone = await run("reg", "delete", RUN_KEY, "/v", RUN_VALUE, "/f");
      if (!gone.ok) {
        left.push(`the value ${RUN_VALUE} in ${RUN_KEY} (${gone.says})`);
      }
    }
    rmSync(byItselfPath(), { force: true });
    if (left.length > 0) {
      throw new Error(`monadd does not start by itself any more. But Windows did not let go of what starts nothing now: ${left.join(". And of ")}`);
    }
    return says;
  },
  async not() {
    const not = notFromFile(windowsTask);
    if (not !== undefined) {
      return not;
    }
    const job = saved() as ByItself;
    const hasTask = taskOf(job) !== undefined;
    const now = await ownTask(job);
    if (!hasTask && (await inRunKey()) !== "monad's") {
      return "no, Windows has it no more (monad daemon install)";
    }
    if (now?.isGuess) {
      return "not known here, because Windows gives no answer about its task (schtasks)";
    }
    if (hasTask && now === undefined) {
      return "no, Windows shows no task of monad's (monad daemon install)";
    }
    if (job.off) {
      return "not before monad daemon start, or another monad command that needs it";
    }
    return now?.isOn === false ? "no, Windows has its task switched off (monad daemon install)" : undefined;
  },
  async state() {
    const job = saved();
    const atSignIn = `when you sign in, and ${job?.task === undefined ? "" : "perhaps "}not after a crash`;
    return (await windowsTask.not()) ?? (taskOf(job) === undefined ? atSignIn : "yes");
  },
  async given() {
    const env: Record<string, string> = {};
    for (const key of ["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "HKCU\\Environment"]) {
      for (const [, name, value] of (await run("reg", "query", key)).out.matchAll(/^ {4}(.+?) {4}REG_(?:EXPAND_)?SZ {4}(.*?)\r?$/gm)) {
        env[name as string] = value as string;
      }
    }
    return env;
  },
  async words(isItsOwn = true) {
    const { task, noTask } = saved() ?? {};
    const stopped = "also for the next sign-in, until monad daemon start or another monad command that needs it";
    const also = ["Before you sign in, nothing of yours runs here: after a restart, also one for an update, a phone reaches this computer once you have signed in."];
    return noTask === undefined
      ? {
          when: "when you sign in to this computer, and within five minutes when it ends without being asked to",
          also: [
            ...(isItsOwn ? [] : ["Windows started nothing now, which is so while you are not signed in at the screen of this computer. So this command started monadd, and from the next sign-in on Windows does."]),
            ...also,
          ],
          stopped,
        }
      : {
          when: "when you sign in to this computer",
          also: [`When it ends in between, ${task === undefined ? "" : "perhaps "}nothing starts it but the next monad command that needs it, because Windows did not take it as a task (${noTask}).`, ...also],
          stopped,
        };
  },
};
