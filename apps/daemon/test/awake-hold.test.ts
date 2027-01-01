import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dlopen } from "bun:ffi";
import type { Subprocess } from "bun";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { type Hold, holdAwake, powerOfPmset, powerOfSupplies, powerOfWindows, readPower } from "../src/awake-hold.ts";
import { alive, waitFor } from "./helpers.ts";
import { childrenNamed, isHeldBy } from "./fixtures/held-by.ts";

/**
 * What keeps the computer awake, and what it runs on, with the system's own programs (decision record 0029). Nothing here changes a
 * setting: a lock ends with its test. What a test cannot do on a system is not there on that system, and no flag says so.
 */

setDefaultTimeout(60_000);

const HOLDS = fileURLToPath(new URL("./fixtures/holds-awake.ts", import.meta.url));
const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const isWindows = process.platform === "win32";
/** A container has no systemd that answers, and often no such program. */
const hasLocks = isLinux && Bun.which("systemd-inhibit") !== null && Bun.spawnSync(["systemd-inhibit", "--list"]).exitCode === 0;
/** Only an administrator can ask Windows who keeps it awake. */
const canAskWindows = isWindows && Bun.spawnSync(["powercfg", "/requests"]).exitCode === 0;

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-awake-"));
  cleanups.push(() => removeDir(dir));
  return dir;
}

async function held(): Promise<Hold> {
  const hold = await holdAwake();
  if (typeof hold === "string") {
    throw new Error(hold);
  }
  cleanups.push(() => hold.end());
  return hold;
}

/** Another process that holds, and what it said of that. */
async function holder(env: Record<string, string> = {}): Promise<{ program: Subprocess<"ignore", "pipe", "inherit">; said: string }> {
  const program = Bun.spawn([process.execPath, HOLDS], { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  cleanups.push(async () => {
    program.kill("SIGKILL");
    await program.exited;
  });
  const { value } = await program.stdout.getReader().read();
  return { program, said: new TextDecoder().decode(value).trim() };
}

describe("what it runs on", () => {
  test("is read from what macOS prints", () => {
    expect(powerOfPmset("Now drawing from 'AC Power'\n")).toEqual({ source: "plugged" });
    const battery = (source: string, rest: string) => `Now drawing from '${source}'\n -InternalBattery-0 (id=4653155)\t${rest} present: true\n`;
    expect(powerOfPmset(battery("Battery Power", "67%; discharging; 4:20 remaining"))).toEqual({ source: "battery", percent: 67 });
    expect(powerOfPmset(battery("AC Power", "100%; charged; 0:00 remaining"))).toEqual({ source: "plugged", percent: 100 });
    expect(powerOfPmset(battery("UPS Power", "8%; discharging; (no estimate)"))).toEqual({ source: "battery", percent: 8 });
    expect(powerOfPmset("")).toEqual({ source: "unknown" });
  });

  test("is read from what Windows writes", () => {
    expect(powerOfWindows(Uint8Array.of(1, 128, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255))).toEqual({ source: "plugged" });
    expect(powerOfWindows(Uint8Array.of(0, 1, 67, 0, 0, 0, 0, 0, 255, 255, 255, 255))).toEqual({ source: "battery", percent: 67 });
    expect(powerOfWindows(Uint8Array.of(255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255))).toEqual({ source: "unknown" });
    expect(powerOfWindows(undefined)).toEqual({ source: "unknown" });
  });

  test("is read from the files that Linux has for it", async () => {
    const of = async (supplies: Record<string, Record<string, string>>) => {
      const dir = newDir();
      for (const [name, files] of Object.entries(supplies)) {
        mkdirSync(join(dir, name));
        for (const [file, text] of Object.entries(files)) {
          writeFileSync(join(dir, name, file), `${text}\n`);
        }
      }
      return powerOfSupplies(dir);
    };
    const battery = (status: string, capacity: string) => ({ type: "Battery", scope: "System", status, capacity });
    expect(await of({})).toEqual({ source: "plugged" });
    expect(await of({ AC: { type: "Mains", online: "1" }, BAT0: battery("Not charging", "80") })).toEqual({ source: "plugged", percent: 80 });
    expect(await of({ AC: { type: "Mains", online: "0" }, BAT0: battery("Discharging", "41") })).toEqual({ source: "battery", percent: 41 });
    expect(await of({ BAT0: battery("Discharging", "10"), BAT1: battery("Not charging", "90") })).toEqual({ source: "battery", percent: 50 });
    expect(await of({ BAT0: { type: "Battery", status: "Charging", capacity: "12" } })).toEqual({ source: "plugged", percent: 12 });
    expect(await of({ BAT0: battery("Discharging", "") })).toEqual({ source: "battery" });
    // A mouse at a computer that always has power.
    expect(await of({ hidpp_battery_0: { type: "Battery", scope: "Device", status: "Discharging", capacity: "5" } })).toEqual({ source: "plugged" });
    expect(await powerOfSupplies(join(newDir(), "missing"))).toEqual({ source: "unknown" });
  });

  test("is known of this computer", async () => {
    const { source, percent } = await readPower();
    expect(isMac ? ["plugged", "battery"] : ["plugged", "battery", "unknown"]).toContain(source);
    expect(percent === undefined || (percent >= 0 && percent <= 100)).toBe(true);
  });
});

describe.if(isMac || hasLocks)("a real holder", () => {
  test("holds until it is ended, and leaves nothing behind", async () => {
    const hold = await held();
    await waitFor(() => isHeldBy(process.pid), "the system to say that it is held");
    const [program] = childrenNamed(process.pid);
    await hold.end();
    expect(alive(program as number)).toBe(false);
    expect(isHeldBy(process.pid)).toBe(false);
    await hold.ended;
  });

  test("says that it ended when somebody else ends it", async () => {
    const hold = await held();
    process.kill(childrenNamed(process.pid)[0] as number, "SIGKILL");
    await hold.ended;
  });

  test("ends with the process that holds, also when that is killed hard", async () => {
    const { program, said } = await holder();
    expect(said).toBe("held");
    await waitFor(() => isHeldBy(program.pid), "the system to say that it is held");
    const children = childrenNamed(program.pid);
    expect(children).toHaveLength(1);
    program.kill("SIGKILL");
    await program.exited;
    await waitFor(() => !alive(children[0] as number), "the holder to end");
    expect(isHeldBy(children[0] as number)).toBe(false);
  });
});

describe.if(isLinux)("with a made-up systemd-inhibit", () => {
  /** It refuses what `refuses` names, starts what it is told to otherwise, and keeps a list of what it was asked for. */
  function madeUp(refuses: string): { PATH: string; asked: () => string[] } {
    const dir = newDir();
    const log = join(dir, "asked");
    const text = `#!/bin/sh
echo "$1" >> ${log}
case "$1" in ${refuses}) echo "Failed to inhibit: Access denied" >&2; exit 1;; esac
while [ "$1" != sh ]; do shift; done
"$@"
`;
    writeFileSync(join(dir, "systemd-inhibit"), text);
    chmodSync(join(dir, "systemd-inhibit"), 0o755);
    return { PATH: `${dir}:${process.env.PATH}`, asked: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
  }

  test("holds off idleness alone where it may not hold off sleep", async () => {
    const { PATH, asked } = madeUp("--what=idle:sleep");
    expect((await holder({ PATH })).said).toBe("held");
    expect(asked()).toEqual(["--what=idle:sleep", "--what=idle"]);
  });

  test("says what systemd said where it may hold off nothing", async () => {
    const { PATH } = madeUp("*");
    expect((await holder({ PATH })).said).toBe("systemd refused it (Failed to inhibit: Access denied)");
  });

  test("says so where there is none", async () => {
    expect((await holder({ PATH: newDir() })).said).toBe("there is no systemd-inhibit on this computer, and monad knows no other way on Linux");
  });

  test("ends what waits with the process that holds, also when that is killed hard", async () => {
    const { program, said } = await holder({ PATH: madeUp("nothing").PATH });
    expect(said).toBe("held");
    const children = childrenNamed(program.pid);
    expect(children).toHaveLength(1);
    program.kill("SIGKILL");
    await program.exited;
    await waitFor(() => !alive(children[0] as number), "the holder to end");
  });
});

describe.if(isWindows)("on Windows", () => {
  test("monadd's own thread holds, until it lets go", async () => {
    const { symbols } = dlopen("kernel32.dll", { SetThreadExecutionState: { args: ["u32"], returns: "u32" } });
    // Windows answers with the state as it was before.
    const before = (next: number) => symbols.SetThreadExecutionState(next) >>> 0;
    const hold = await held();
    expect(before(0x80000001)).toBe(0x80000001);
    await hold.end();
    expect(before(0x80000000)).toBe(0x80000000);
    await hold.ended;
  });

  test.if(canAskWindows)("it ends with the process that holds, also when that is killed hard", async () => {
    const holds = () => Bun.spawnSync(["powercfg", "/requests"]).stdout.toString().toLowerCase().includes(basename(process.execPath).toLowerCase());
    expect(holds()).toBe(false);
    const { program, said } = await holder();
    expect(said).toBe("held");
    await waitFor(holds, "Windows to say that it is held");
    program.kill("SIGKILL");
    await program.exited;
    await waitFor(() => !holds(), "Windows to forget it");
  });
});
