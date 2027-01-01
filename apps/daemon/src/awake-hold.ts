import { dlopen } from "bun:ffi";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Power } from "@aaroncx/protocol";

/**
 * What keeps a computer from falling asleep by itself, and what it runs on (decision record 0029). The screen may go dark. A closed lid,
 * a low battery and a person's own "Sleep" still send it to sleep. No setting of the computer changes, and each way ends with this
 * process, however that ends: monadd can be killed hard, and then nobody is left who would let go.
 */

export interface Hold {
  /** Once it is over, whoever ended it. */
  ended: Promise<void>;
  end(): Promise<void>;
}

/** What a program gets to answer. Only one that hangs takes so long. */
const ANSWER_MS = 10_000;
/** A caffeinate that cannot hold anything ended by then. */
const STANDS_MS = 100;

/** Starts to hold, or says why this computer does not let monadd do that. */
export async function holdAwake(): Promise<Hold | string> {
  try {
    switch (process.platform) {
      case "darwin":
        return await holdMac();
      case "win32":
        return holdWindows();
      case "linux":
        return await holdLinux();
      default:
        return `monad knows no way to do this on ${process.platform}`;
    }
  } catch (error) {
    return `this computer does not let monad do it: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What it runs on. "unknown" where the system does not say. */
export async function readPower(): Promise<Power> {
  try {
    switch (process.platform) {
      case "darwin":
        return powerOfPmset(await outputOf(["/usr/bin/pmset", "-g", "batt"]));
      case "win32":
        return powerOfWindows(windows().power());
      case "linux":
        return await powerOfSupplies("/sys/class/power_supply");
      default:
        return { source: "unknown" };
    }
  } catch {
    return { source: "unknown" };
  }
}

async function outputOf(command: string[]): Promise<string> {
  const program = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: ANSWER_MS });
  return await new Response(program.stdout).text();
}

// ---------------------------------------------------------------- macOS

/**
 * caffeinate watches monadd's own process number and ends with it. `-i` holds off the sleep of an idle computer and nothing else. The
 * stronger `-s` is not used: Apple says that no macOS honours what is behind it, and it would only count while plugged in, which monadd
 * looks at itself.
 */
async function holdMac(): Promise<Hold | string> {
  const program = Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)], { stdio: ["ignore", "ignore", "ignore"] });
  await Promise.race([program.exited, Bun.sleep(STANDS_MS)]);
  if (program.exitCode !== null || program.signalCode !== null) {
    return "macOS's caffeinate ended at once";
  }
  return holdOf(program, () => program.kill());
}

function holdOf(program: { exited: Promise<number> }, stop: () => void): Hold {
  const ended = program.exited.then(() => {});
  return {
    ended,
    end: async () => {
      stop();
      await ended;
    },
  };
}

/** `pmset -g batt`. A computer on the battery of its emergency supply says "UPS Power", and how much that has. */
export function powerOfPmset(text: string): Power {
  const source = /^Now drawing from '(.+)'/m.exec(text)?.[1];
  if (source === undefined) {
    return { source: "unknown" };
  }
  const percent = /\b(\d{1,3})%/.exec(text)?.[1];
  return { source: source === "AC Power" ? "plugged" : "battery", ...(percent !== undefined && { percent: Number(percent) }) };
}

// ---------------------------------------------------------------- Windows

const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 1;
/** SYSTEM_POWER_STATUS. */
const POWER_BYTES = 12;

/** Once for the whole process: Bun gives nothing back of what it loads for this. Bun cannot do it on ARM, and throws there. */
let loaded: ReturnType<typeof load> | undefined;
const windows = (): ReturnType<typeof load> => {
  loaded ??= load();
  return loaded;
};

function load() {
  const { symbols } = dlopen("kernel32.dll", {
    SetThreadExecutionState: { args: ["u32"], returns: "u32" },
    GetSystemPowerStatus: { args: ["ptr"], returns: "i32" },
  });
  return {
    /** False when Windows refuses. */
    ask: (state: number): boolean => symbols.SetThreadExecutionState(state) !== 0,
    power(): Uint8Array | undefined {
      const bytes = new Uint8Array(POWER_BYTES);
      return symbols.GetSystemPowerStatus(bytes) === 0 ? undefined : bytes;
    },
  };
}

/**
 * monadd asks Windows itself, so there is no other program and no window. Windows forgets it with the thread that asked, which is the
 * one that all of monadd's code runs on.
 */
function holdWindows(): Hold | string {
  const { ask } = windows();
  if (!ask(ES_CONTINUOUS + ES_SYSTEM_REQUIRED)) {
    return "Windows refused it";
  }
  const { promise: ended, resolve } = Promise.withResolvers<void>();
  return {
    ended,
    end: async () => {
      ask(ES_CONTINUOUS);
      resolve();
    },
  };
}

/** What GetSystemPowerStatus wrote: first whether it is plugged in (255: unknown), and third the percent (255: unknown). */
export function powerOfWindows(bytes: Uint8Array | undefined): Power {
  const [line, , percent = 255] = bytes ?? [];
  return { source: line === 1 ? "plugged" : line === 0 ? "battery" : "unknown", ...(percent <= 100 && { percent }) };
}

// ---------------------------------------------------------------- Linux

/** It says that the lock is there, and then waits for the end of its input, which is monadd's end too. */
const WAITS = "echo held; exec cat >/dev/null";

/**
 * systemd-inhibit holds a lock while the program lives that it starts. "idle" keeps systemd from it. Desktops have timers of their own
 * and then ask for sleep, which only "sleep" holds off. Who is not signed in at the computer itself, as over ssh, may not have that one.
 */
async function holdLinux(): Promise<Hold | string> {
  const first = await inhibit("idle:sleep");
  return typeof first === "string" ? await inhibit("idle") : first;
}

async function inhibit(what: string): Promise<Hold | string> {
  if (Bun.which("systemd-inhibit") === null) {
    return "there is no systemd-inhibit on this computer, and monad knows no other way on Linux";
  }
  const command = ["systemd-inhibit", `--what=${what}`, "--who=monad", "--why=It is needed from a phone", "--mode=block", "sh", "-c", WAITS];
  const program = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stop = (): void => {
    void program.stdin.end();
    program.kill();
  };
  const reader = program.stdout.getReader();
  const said = await Promise.race([reader.read(), Bun.sleep(ANSWER_MS)]);
  if (said?.value === undefined) {
    stop();
    const why = said ? (await new Response(program.stderr).text()).trim().split("\n", 1)[0] : "";
    return why ? `systemd refused it (${why})` : "systemd-inhibit did not answer";
  }
  return holdOf(program, stop);
}

/**
 * Each folder here is something that gives power: a plug, a battery, and also the battery of a mouse, which has the scope "Device". A
 * computer without a battery of its own is plugged in.
 */
export async function powerOfSupplies(folder: string): Promise<Power> {
  const names = await readdir(folder).catch(() => undefined);
  if (names === undefined) {
    return { source: "unknown" };
  }
  const supplies = await Promise.all(
    names.map(async (name) => {
      const read = (file: string): Promise<string> => readFile(join(folder, name, file), "utf8").then((text) => text.trim(), () => "");
      return { type: await read("type"), scope: await read("scope"), online: await read("online"), status: await read("status"), capacity: await read("capacity") };
    }),
  );
  const own = supplies.filter(({ scope }) => scope !== "Device");
  const batteries = own.filter(({ type }) => type === "Battery");
  const plugs = own.filter(({ type, online }) => type !== "Battery" && online !== "");
  if (batteries.length === 0 || plugs.some(({ online }) => online !== "0")) {
    return { source: "plugged", ...percentOf(batteries) };
  }
  // Some name no plug. Then the battery says it.
  const isPlugged = plugs.length === 0 && batteries.every(({ status }) => ["Charging", "Full", "Not charging"].includes(status));
  return { source: isPlugged ? "plugged" : "battery", ...percentOf(batteries) };
}

/** Of two batteries, what both have together. */
function percentOf(batteries: { capacity: string }[]): { percent?: number } {
  const known = batteries.flatMap(({ capacity }) => (/^\d+$/.test(capacity) ? [Number(capacity)] : []));
  return known.length === 0 ? {} : { percent: Math.round(known.reduce((sum, each) => sum + each, 0) / known.length) };
}
