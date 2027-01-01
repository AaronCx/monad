import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { waitFor } from "../../daemon/test/helpers.ts";
import { pidAlive } from "../src/daemon.ts";
import { opensWindow, taskText } from "../src/windows-task.ts";
import { MadeUpAccount } from "./fixtures/made-up-account.ts";

/**
 * monadd that starts by itself on Windows (decision record 0022), with a stand-in for schtasks, reg and whoami: what is asked of
 * Windows, what is said, and `monadd --by-itself`, which is the real one. What the real Task Scheduler does with the task is tried on
 * GitHub's Windows (autostart-on-runner.ts).
 */

setDefaultTimeout(60_000);

const TASK = "monadd-S-1-5-21-1-2-3-1001";
const WHILE_SIGNED_OUT = "Before you sign in, nothing of yours runs here: after a restart, also one for an update, a phone reaches this computer once you have signed in.";
const STOPPED = "monadd stopped, also for the next sign-in, until monad daemon start or another monad command that needs it\n";
const OFF = "starts by itself: not before monad daemon start, or another monad command that needs it\n";
const AT_SIGN_IN = "starts by itself: when you sign in, and not after a crash\n";
const WITH_TASK = "when you sign in to this computer, and within five minutes when it ends without being asked to";

let account: MadeUpAccount;
const monad = (args: string[], more?: Record<string, string>) => account.monad(args, more);
const file = () => join(account.home, ".monad", "by-itself.json");
const saved = () => JSON.parse(readFileSync(file(), "utf8"));
const task = () => account.get(join("tasks", `${TASK}.xml`));
/** What Windows started of the task: the program that stays as long as its monadd. */
const first = () => Number(account.get(join("tasks", `${TASK}.pid`)));
const listed = () => JSON.parse(account.get("run-key.json") ?? "{}");
/** Something that happens by itself in Windows: `time` or `sign-in`. */
async function passes(what: "time" | "sign-in") {
  const stand = (account.env().MONAD_WINDOWS_PROGRAMS as string).split(" ");
  expect(await Bun.spawn([...stand, what], { env: account.env() }).exited).toBe(0);
}
/** After a stop: whatever Windows starts by itself from now on ends at once. */
async function staysStopped() {
  await waitFor(() => !pidAlive(first()), "the end of what Windows started");
  const before = first();
  await passes("time");
  if (!task()?.includes("<Enabled>false</Enabled>")) {
    await waitFor(() => first() !== before && !pidAlive(first()), "the end of what Windows started again");
  }
  await passes("sign-in");
  await Bun.sleep(1_500); // Nobody says what the list of what starts at a sign-in has started.
  expect(account.served()).toBeUndefined();
}
const another = (than: number | undefined) => waitFor(() => account.served() !== undefined && account.served()?.pid !== than && pidAlive(account.served()?.pid as number), "another monadd", 30_000);

// A shell script is in the place of monadd, which Windows does not start.
describe.skipIf(process.platform === "win32")("monad daemon install, with Windows' Task Scheduler", () => {
  beforeEach(() => {
    account = new MadeUpAccount("MONAD_WINDOWS_PROGRAMS", "fake-windows.ts");
  });
  afterEach(() => account.remove());

  test("has Windows start monadd with what a job gets on a Mac, and with its log", async () => {
    account.set("environment.json", JSON.stringify({ OPENAI_API_KEY: "sk-made-up", MONAD_HOME: "/elsewhere", LANG: "C" }));
    const { out, err, code } = await monad(["daemon", "install"], { PATH: `node_modules/.bin:/usr/bin:/bin:/usr/bin:/a "b" & <c>`, OPENAI_API_KEY: "sk-made-up", https_proxy: "http://me:made-up@proxy", LANG: "de_DE.UTF-8", MONAD_APP_MIXED: "1" });
    expect({ err, code }).toEqual({ err: "", code: 0 });
    const { pid, port } = account.served() as { pid: number; port: number };
    expect(out).toBe(
      [
        `monadd starts by itself from now on: when you sign in to this computer, and within five minutes when it ends without being asked to (pid ${pid}, port ${port}).`,
        "monad daemon stop stops it also for the next sign-in, until monad daemon start or another monad command that needs it. monad daemon uninstall takes all of this back.",
        "It finds programs where this terminal does now. When your PATH changes, or monad moves, run monad daemon install again.",
        // Windows has the key for every program of the account, so it is not missing.
        "monadd does not get https_proxy from this terminal.",
        WHILE_SIGNED_OUT,
        "",
      ].join("\n"),
    );
    expect(saved()).toEqual({
      madeBy: "monad daemon install",
      program: [join(account.bin, "monadd")],
      env: { PATH: `/usr/bin:/bin:/a "b" & <c>`, LANG: "de_DE.UTF-8", MONAD_APP_MIXED: "1", MONAD_HOME: join(account.home, ".monad") },
      task: TASK,
    });
    expect([readFileSync(file(), "utf8"), task()].join()).not.toContain("made-up");
    expect([pidAlive(first()), first() !== pid]).toEqual([true, true]);
    expect(account.log()).toContain(`listening on http://127.0.0.1:${port}`);
    expect((await monad(["daemon", "status"])).out).toMatch(/^starts by itself: yes\nmonadd 0\.1\.0 /);
    // What Windows read the task from is gone again.
    expect(readdirSync(join(account.home, ".monad")).filter((name) => name.includes("task"))).toEqual([]);
  });

  test("five minutes after a crash monadd is there again, and one that is there is left alone", async () => {
    await monad(["daemon", "install"]);
    const { pid } = account.served() as { pid: number };
    await passes("time");
    expect(account.served()?.pid).toBe(pid);
    await account.crash();
    await waitFor(() => !pidAlive(first()), "the end of what Windows started");
    await passes("time");
    await another(pid);
    expect(account.served()?.pid).not.toBe(pid);
  });

  test("leaves it stopped when somebody stops it, and the next command has Windows start it again", async () => {
    await monad(["daemon", "install"]);
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await waitFor(() => !pidAlive(first()), "the end of what Windows started");
    expect(task()).toMatch(/<Settings>[\s\S]*<Enabled>false<\/Enabled>[\s\S]*<\/Settings>/);
    await passes("time");
    await passes("sign-in");
    expect([pidAlive(first()), account.served()]).toEqual([false, undefined]);
    expect((await monad(["daemon", "status"])).out).toBe(`${OFF}monadd is not running\n`);
    expect((await monad(["daemon", "stop"])).out).toBe("monadd is not running\n");
    expect((await monad(["daemon", "start"], { MONAD_APP_MIXED: "1" })).out).toBe(
      `monadd started (pid ${account.served()?.pid}, port ${account.served()?.port})\nmonadd does not get MONAD_APP_MIXED from this terminal.\nmonad daemon install gives it MONAD_APP_MIXED.\n`,
    );
    expect(pidAlive(first())).toBe(true);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
    await monad(["daemon", "stop"]);
    expect((await monad(["ls"])).code).toBe(0);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
  });

  test("stays stopped also where Windows lets this account not change its task", async () => {
    await monad(["daemon", "install"]);
    account.set("locked");
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await waitFor(() => !pidAlive(first()), "the end of what Windows started");
    const before = first();
    await passes("time");
    await waitFor(() => first() !== before && !pidAlive(first()), "the end of what Windows started again");
    expect(account.served()).toBeUndefined();
    expect((await monad(["daemon", "status"])).out).toStartWith(OFF);
    const { code, err } = await monad(["daemon", "uninstall"]);
    expect({ code, err }).toEqual({
      code: 1,
      err: `monad: monadd does not start by itself any more. But Windows did not let go of what starts nothing now: its task (ERROR: Access is denied.). In a terminal that runs as administrator this does it: schtasks /delete /tn ${TASK} /f\n`,
    });
    rmSync(join(account.system, "locked"));
    expect((await monad(["daemon", "uninstall"])).out).toStartWith("monadd stopped, and does not start by itself any more.");
    expect(task()).toBeUndefined();
  });

  test("a task that Windows took without saying so counts, and stays stopped too", async () => {
    account.set("late");
    const { out, code } = await monad(["daemon", "install"]);
    expect([code, out]).toEqual([0, expect.stringContaining(WITH_TASK)]);
    expect([saved().task, saved().noTask, listed()]).toEqual([TASK, undefined, {}]);
    rmSync(join(account.system, "late"));
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await staysStopped();
    expect((await monad(["daemon", "start"])).code).toBe(0);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
  });

  test("so does one of an administrator's terminal, which this account may neither change nor replace", async () => {
    await monad(["daemon", "install"]);
    account.set("locked");
    account.set("refuses");
    const { out, code } = await monad(["daemon", "install"], { PATH: "/usr/bin" });
    expect([code, out]).toEqual([0, expect.stringContaining(WITH_TASK)]);
    expect([saved().task, saved().noTask, saved().env.PATH, listed()]).toEqual([TASK, undefined, "/usr/bin", {}]);
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await staysStopped();

    // That one starts the monadd of before, which is still there. So this one needs the list too, and a stop holds for both.
    const moved = join(account.home, "moved");
    cpSync(account.bin, moved, { recursive: true });
    account.bin = moved;
    const other = await monad(["daemon", "install"]);
    expect([other.code, other.out]).toEqual([0, expect.stringContaining("When it ends in between, perhaps nothing starts it but the next monad command that needs it, because Windows did not take it as a task (ERROR: Access is denied.).")]);
    expect([saved().task, listed()]).toEqual([TASK, { monadd: `"${join(moved, "monadd")}" --by-itself` }]);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: when you sign in, and perhaps not after a crash\n");
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await staysStopped();
  });

  test("where Windows does not switch its task on again, that is said, and what helps", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    account.set("locked");
    const says = `monad: Windows did not switch on its task for monadd (ERROR: Access is denied.), so monadd does not start by itself. In a terminal that runs as administrator this does it: schtasks /change /tn ${TASK} /enable. Or monad daemon install has monadd start when you sign in.\n`;
    const started = await monad(["daemon", "start"]);
    expect(started).toMatchObject({ code: 0, err: says, out: `monadd started (pid ${account.served()?.pid}, port ${account.served()?.port})\n` });
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: no, Windows has its task switched off (monad daemon install)\n");
    // Each start tries it again, also one that finds a monadd at work.
    expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: says, out: expect.stringContaining("monadd already running") });
    // The task cannot be replaced either, so what is left is the list of what starts at a sign-in.
    account.set("refuses");
    expect(await monad(["daemon", "install"])).toMatchObject({ code: 0, err: "" });
    const before = account.served()?.pid;
    await account.crash();
    await passes("sign-in");
    await another(before);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: when you sign in, and perhaps not after a crash\n");

    // And once an administrator did that.
    rmSync(join(account.system, "locked"));
    rmSync(join(account.system, "refuses"));
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: "" });
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
  });

  test("a monadd that somebody started and the one of the task do not fight", async () => {
    account.set("signed-out");
    // As over ssh: Windows says that it started the task, and did not.
    const { out, code } = await monad(["daemon", "install"]);
    const says = "Windows started nothing now, which is so while you are not signed in at the screen of this computer. So this command started monadd, and from the next sign-in on Windows does.";
    expect([code, out]).toEqual([0, expect.stringContaining(`\n${says}\n${WHILE_SIGNED_OUT}\n`)]);
    const pid = account.served()?.pid;
    rmSync(join(account.system, "signed-out"));
    await passes("sign-in");
    await waitFor(() => first() > 0 && !pidAlive(first()), "the end of what Windows started");
    expect(await Bun.spawn([join(account.bin, "monadd"), "--by-itself"], { env: { HOME: account.home, USERPROFILE: account.home } }).exited).toBe(0);
    expect(account.served()?.pid).toBe(pid);
    // The task is switched on again also by a start that finds a monadd at work.
    await monad(["daemon", "stop"]);
    await monad(["ls"], { MONAD_DAEMON_BIN: join(account.bin, "monadd") });
    expect((await monad(["daemon", "status"])).out).toStartWith(OFF);
    expect((await monad(["daemon", "start"])).out).toStartWith("monadd already running");
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
  });

  describe("after a restart, when monadd.json is left over and another program has its number", () => {
    let other: ReturnType<typeof Bun.spawn>;
    beforeEach(async () => {
      await monad(["daemon", "install"]);
      await account.crash();
      await waitFor(() => !pidAlive(first()), "the end of what Windows started");
      other = Bun.spawn(["/bin/sleep", "600"]);
      writeFileSync(join(account.home, ".monad", "monadd.json"), JSON.stringify({ ...account.served(), pid: other.pid }));
    });
    afterEach(async () => {
      other.kill();
      await other.exited;
    });

    test("that program is not taken for the monadd that Windows starts", async () => {
      expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: "" });
      expect([pidAlive(first()), account.served()?.pid === other.pid, pidAlive(other.pid)]).toEqual([true, false, true]);
    });

    test("nor where Windows starts nothing, so the command starts one", async () => {
      account.set("signed-out");
      const { code, err, out } = await monad(["daemon", "start"]);
      expect({ code, err, out }).toEqual({ code: 0, err: "", out: `monadd started (pid ${account.served()?.pid}, port ${account.served()?.port})\n` });
      expect([account.served()?.pid === other.pid, pidAlive(other.pid)]).toEqual([false, true]);
    });

    test("an install that fails there leaves it on or off, as it was", async () => {
      const before = readFileSync(file(), "utf8");
      const fails = { code: 1, out: "", err: expect.stringContaining(`yet its pid ${other.pid} is alive`) };
      expect(await monad(["daemon", "install"])).toMatchObject(fails);
      expect([readFileSync(file(), "utf8"), task()?.includes("<Enabled>false</Enabled>")]).toEqual([before, false]);
      await passes("time");
      await another(other.pid);

      await monad(["daemon", "stop"]);
      writeFileSync(join(account.home, ".monad", "monadd.json"), JSON.stringify({ port: 1, pid: other.pid, startedAt: new Date().toISOString() }));
      expect(await monad(["daemon", "install"])).toMatchObject(fails);
      expect([saved().off, task()?.includes("<Enabled>false</Enabled>")]).toEqual([true, true]);
    });
  });

  test("starts a monadd in a folder with any name", async () => {
    await account.remove();
    account = new MadeUpAccount("MONAD_WINDOWS_PROGRAMS", "fake-windows.ts", `my "best" & 'other' <programs> 100% $HOME ü 中 😀`);
    expect(await monad(["daemon", "install"])).toMatchObject({ err: "", code: 0 });
    expect(pidAlive(first())).toBe(true);
    await monad(["daemon", "stop"]);
    const before = join(account.bin, "monadd");
    renameSync(account.bin, join(account.home, "moved"));
    account.bin = join(account.home, "moved");
    expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: `monad: monadd does not start by itself any more, because ${before} is gone. Run monad daemon install again.\n` });
    expect((await monad(["daemon", "status"])).out).toStartWith(`starts by itself: no, ${before} is gone (monad daemon install)\n`);
    expect((await monad(["daemon", "install"])).code).toBe(0);
    expect(task()).toContain(`<Command>${join(account.bin, "monadd")}</Command>`);
  });

  test("names no path that Windows reads as another one", async () => {
    await account.remove();
    account = new MadeUpAccount("MONAD_WINDOWS_PROGRAMS", "fake-windows.ts", "100%PATH%");
    expect(await monad(["daemon", "install"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Windows would read something else out of the path ") });
    expect(account.get("calls")).toBeUndefined();
  });

  test("takes no program that opens a window, and says what does without", async () => {
    const monadd = join(account.bin, "monadd");
    writeFileSync(monadd, windowsProgram(3));
    expect(await monad(["daemon", "install"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining(`This monadd (${monadd}) would open a window each time that Windows starts it by itself.`) });
    expect((await monad(["daemon", "install"], { MONAD_DAEMON_BIN: `${process.execPath} main.ts` })).err).toContain("would open a window each time");
    expect([existsSync(file()), account.get("calls")]).toEqual([false, undefined]);
  });

  test("where Windows takes no task, monadd starts at the sign-in all the same, and what that lacks is said", async () => {
    account.set("refuses");
    const { out, err, code } = await monad(["daemon", "install"]);
    expect({ err, code }).toEqual({ err: "", code: 0 });
    const { pid, port } = account.served() as { pid: number; port: number };
    expect(out.split("\n")).toEqual([
      `monadd starts by itself from now on: when you sign in to this computer (pid ${pid}, port ${port}).`,
      "monad daemon stop stops it also for the next sign-in, until monad daemon start or another monad command that needs it. monad daemon uninstall takes all of this back.",
      "It finds programs where this terminal does now. When your PATH changes, or monad moves, run monad daemon install again.",
      "When it ends in between, nothing starts it but the next monad command that needs it, because Windows did not take it as a task (ERROR: Access is denied.).",
      WHILE_SIGNED_OUT,
      "",
    ]);
    expect([task(), listed()]).toEqual([undefined, { monadd: `"${join(account.bin, "monadd")}" --by-itself` }]);
    expect((await monad(["daemon", "status"])).out).toStartWith(AT_SIGN_IN);
    await account.crash();
    await passes("sign-in");
    await another(pid);
    // A stop is the same as with a task.
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    await staysStopped();
    expect((await monad(["daemon", "status"])).out).toBe(`${OFF}monadd is not running\n`);
    expect((await monad(["daemon", "stop"])).out).toBe("monadd is not running\n");
    expect((await monad(["ls"])).code).toBe(0);
    expect((await monad(["daemon", "status"])).out).toStartWith(AT_SIGN_IN);

    // Once it takes one, the task is in the place of that.
    rmSync(join(account.system, "refuses"));
    expect((await monad(["daemon", "install"])).code).toBe(0);
    expect([task() === undefined, listed(), saved().noTask]).toEqual([false, {}, undefined]);

    account.set("refuses");
    await monad(["daemon", "uninstall"]);
    account.set("no-sid");
    expect((await monad(["daemon", "install"])).out).toContain("because Windows did not take it as a task (ERROR: Access is denied.).");
    expect((await monad(["daemon", "uninstall"])).code).toBe(0);
    expect([task(), listed(), existsSync(file()), account.served()]).toEqual([undefined, {}, false, undefined]);
  });

  test("where schtasks never answers, it does not wait for good", async () => {
    account.set("hangs");
    const { out, code } = await monad(["daemon", "install"]);
    expect([code, out]).toEqual([0, expect.stringContaining("because Windows did not take it as a task (no answer within 15 seconds).")]);
    expect(Object.keys(listed())).toEqual(["monadd"]);
    // Nobody can know whether it has one now.
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: when you sign in, and perhaps not after a crash\n");
    expect(await monad(["daemon", "uninstall"])).toMatchObject({ code: 0, err: "", out: expect.stringContaining(`\nWindows does not say whether it still has the task ${TASK} (no answer from schtasks).`) });
    expect([listed(), existsSync(file())]).toEqual([{}, false]);
  }, 180_000);

  test("where it stops answering later, a start says what nobody knows, and asks once only", async () => {
    await monad(["daemon", "install"]);
    account.set("hangs");
    account.set("calls");
    expect(await monad(["daemon", "start"])).toMatchObject({
      code: 0,
      err: "monad: Windows gives no answer about its task for monadd (schtasks), so nobody knows whether monadd starts by itself. monad daemon start asks it again.\n",
      out: expect.stringContaining("monadd already running"),
    });
    expect(account.get("calls")).toBe(`schtasks /query /tn ${TASK} /xml\n`);
  });

  test("installing it again is the update, and a phone's mixed sessions stay", async () => {
    await monad(["daemon", "install"], { MONAD_APP_MIXED: "1" });
    const before = account.served()?.pid as number;
    expect(await monad(["daemon", "install"], { PATH: "/usr/bin" })).toMatchObject({ code: 0, err: "" });
    expect([pidAlive(before), pidAlive(first()), saved().env.PATH, saved().env.MONAD_APP_MIXED, saved().off]).toEqual([false, true, "/usr/bin", "1", undefined]);
    expect(task()).not.toContain("<Enabled>false</Enabled>");
  });

  test("takes back exactly what it made", async () => {
    await monad(["daemon", "install"]);
    const pid = account.served()?.pid as number;
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd stopped, and does not start by itself any more. monad daemon start starts it.\n");
    expect([task(), listed(), existsSync(file()), pidAlive(pid)]).toEqual([undefined, {}, false, false]);
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd does not start by itself\n");
    expect((await monad(["daemon", "status"])).out).toBe("starts by itself: no (monad daemon install)\nmonadd is not running\n");
    // Also where only the file is gone. Until then the task ends at once, and is not shown as failed.
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    rmSync(file());
    expect(await Bun.spawn([join(account.bin, "monadd"), "--by-itself"], { env: { HOME: account.home } }).exited).toBe(0);
    expect((await monad(["daemon", "uninstall"])).out).toStartWith("monadd stopped, and does not start by itself any more.");
    expect(task()).toBeUndefined();
    await monad(["daemon", "install"]);
    rmSync(join(account.system, "tasks"), { recursive: true });
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: no, Windows shows no task of monad's (monad daemon install)\n");
  });

  test("leaves a task and a value alone that somebody else made with these names", async () => {
    mkdirSync(join(account.system, "tasks"));
    const theirs = "<Task><Settings></Settings><Actions><Exec><Command>theirs</Command></Exec></Actions></Task>";
    account.set(join("tasks", `${TASK}.xml`), theirs);
    expect(await monad(["daemon", "install"])).toMatchObject({ code: 1, out: "", err: `monad: Windows has a task ${TASK} that monad did not make, so nothing was changed. Take it away first if monadd is to start by itself.\n` });
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd does not start by itself\n");
    expect([task(), existsSync(file())]).toEqual([theirs, false]);
    rmSync(join(account.system, "tasks"), { recursive: true });
    account.set("run-key.json", '{"monadd":"theirs.exe"}');
    expect((await monad(["daemon", "install"])).err).toStartWith("monad: The value monadd in HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run is not monad's, so nothing was changed.");
    await monad(["daemon", "uninstall"]);
    expect([listed(), task(), existsSync(file())]).toEqual([{ monadd: "theirs.exe" }, undefined, false]);
  });

  test("leaves a task alone that somebody put in the place of monad's", async () => {
    await monad(["daemon", "install"]);
    const theirs = "<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>theirs</Command></Exec></Actions></Task>";
    account.set(join("tasks", `${TASK}.xml`), theirs);
    account.set("calls");
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    expect((await monad(["daemon", "start"])).code).toBe(0);
    expect((await monad(["daemon", "start"])).out).toStartWith("monadd already running");
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: no, Windows shows no task of monad's (monad daemon install)\n");
    await monad(["daemon", "uninstall"]);
    const asked = account.get("calls")?.split("\n").filter((line) => line.startsWith("schtasks") && !line.startsWith("schtasks /query"));
    expect([task(), asked, existsSync(file())]).toEqual([theirs, [], false]);
  });

  test("a file that cannot be used is said, and the task is shown as failed", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    for (const text of ["", "null", '{"program":[]}']) {
      writeFileSync(file(), text);
      expect((await monad(["daemon", "status"])).out).toStartWith(`starts by itself: no, ${file()} cannot be used (monad daemon install)\n`);
      expect(await Bun.spawn([join(account.bin, "monadd"), "--by-itself"], { env: { HOME: account.home } }).exited).toBe(1);
    }
    expect((await monad(["daemon", "start"])).code).toBe(0);
    expect((await monad(["daemon", "install"])).code).toBe(0);
  });

  test("what Windows started ends with the code of its monadd", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    await waitFor(() => !pidAlive(first()), "the end of what Windows started");
    const program = join(account.home, "ends with 7");
    writeFileSync(program, '#!/bin/sh\necho "$1 $MONAD_HOME $TEST_OF_ACCOUNT"\nexit 7\n', { mode: 0o755 });
    writeFileSync(file(), JSON.stringify({ ...saved(), program: [program], off: undefined }));
    expect(await Bun.spawn([join(account.bin, "monadd"), "--by-itself"], { env: { HOME: account.home, TEST_OF_ACCOUNT: "own" } }).exited).toBe(7);
    expect(account.log()).toEndWith(`\n--foreground ${join(account.home, ".monad")} own\n`);
  });
});

/** As much of a program for Windows as says what it runs in. */
function windowsProgram(subsystem: number): Buffer {
  const head = Buffer.alloc(1024);
  head.write("MZ");
  head.writeUInt32LE(0x80, 0x3c);
  head.write("PE\0\0", 0x80, "latin1");
  head.writeUInt16LE(subsystem, 0x80 + 0x5c);
  return head;
}

test("a program says itself whether Windows opens a window for it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "monad-window-"));
  const of = (bytes: Uint8Array | string) => {
    writeFileSync(join(dir, "program"), bytes);
    return opensWindow(join(dir, "program"));
  };
  expect([of(windowsProgram(3)), of(windowsProgram(2)), of(""), of("MZ"), of("#!/bin/sh\n")]).toEqual([true, false, false, false, false]);
  await removeDir(dir);
  // The Bun that runs this is for a console, as its program for Windows says itself.
  expect(opensWindow(process.execPath)).toBe(process.platform === "win32");
});

test("the task needs no administrator, starts at two times, and no battery or clock ends it", () => {
  const text = taskText("C:\\Program Files\\<a> & 'b'\\monadd.exe", "S-1-5-21-1-2-3-1001");
  expect(text).toContain("<Command>C:\\Program Files\\&lt;a&gt; &amp; &#x27;b&#x27;\\monadd.exe</Command>\n      <Arguments>--by-itself</Arguments>");
  expect(text.match(/<UserId>S-1-5-21-1-2-3-1001<\/UserId>/g)?.length).toBe(2);
  const lines = text.split("\n").map((line) => line.trim());
  for (const line of [
    "<LogonTrigger>",
    "<Interval>PT5M</Interval>",
    "<LogonType>InteractiveToken</LogonType>",
    "<RunLevel>LeastPrivilege</RunLevel>",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
  ]) {
    expect(lines).toContain(line);
  }
  expect(text).not.toContain("RestartOnFailure");
});
