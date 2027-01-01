import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pidAlive } from "../src/daemon.ts";
import { isWsl, unitText } from "../src/systemd.ts";
import { MadeUpAccount } from "./fixtures/made-up-account.ts";

/**
 * monadd that starts by itself on Linux (decision record 0022), with a stand-in for systemctl and loginctl: what is asked of systemd,
 * and what is said. What the real one does with the service is tried on GitHub's Ubuntu (autostart-on-runner.ts).
 */

setDefaultTimeout(60_000);

const ENDS = "It ends when you sign out of this computer, over ssh too, and after a restart it waits until you sign in. A phone then reaches nothing here.\n";
const STOPPED = "monadd stopped, until you sign in to this computer again or a monad command needs it\n";

let account: MadeUpAccount;
const unit = () => join(account.home, ".config", "systemd", "user", "monadd.service");
/** Whether the link is there by which systemd starts it at a sign-in, also one that leads nowhere. */
const isEnabled = () => lstatSync(join(dirname(unit()), "default.target.wants", "monadd.service"), { throwIfNoEntry: false }) !== undefined;
const monad = (args: string[], more?: Record<string, string>) => account.monad(args, more);
const asked = () => account.get("calls")?.trimEnd().split("\n") ?? [];
const runs = () => pidAlive(Number(account.get("pid") ?? 2 ** 30));

// A shell script is in the place of monadd, which Windows does not start.
describe.skipIf(process.platform === "win32")("monad daemon install, with systemd", () => {
  beforeEach(() => {
    account = new MadeUpAccount("MONAD_SYSTEMD_PROGRAMS", "fake-systemd.ts");
  });
  afterEach(() => account.remove());

  test("has systemd start monadd with what a job gets on a Mac, and says what Linux ends", async () => {
    const { out, err, code } = await monad(["daemon", "install"], { PATH: `node_modules/.bin:/usr/bin:/bin:/usr/bin:/a "b" & 100%`, OPENAI_API_KEY: "sk-made-up", https_proxy: "http://me:made-up@proxy", LANG: "de_DE.UTF-8", MONAD_APP_MIXED: "1" });
    expect({ err, code }).toEqual({ err: "", code: 0 });
    const { pid, port } = account.served() as { pid: number; port: number };
    expect(Number(account.get("pid"))).toBe(pid);
    expect(out).toBe(
      [
        `monadd starts by itself from now on: when you sign in to this computer, and again when it ends without being asked to (pid ${pid}, port ${port}).`,
        "monad daemon stop stops it until you sign in to this computer again or a monad command needs it. monad daemon uninstall takes all of this back.",
        "It finds programs where this terminal does now. When your PATH changes, or monad moves, run monad daemon install again.",
        "monadd does not get OPENAI_API_KEY, https_proxy from this terminal.",
        "monad model add gives it a key.",
        ENDS.trimEnd(),
        "Linux can keep the programs of your account running at all times: loginctl enable-linger",
        "",
      ].join("\n"),
    );
    expect(account.get("linger")).toBeUndefined();
    const text = readFileSync(unit(), "utf8");
    expect(text).not.toContain("made-up");
    expect(text.split("\n").filter((line) => line.startsWith("Environment="))).toEqual([
      `Environment="PATH=/usr/bin:/bin:/a \\"b\\" & 100%%"`,
      `Environment="LANG=de_DE.UTF-8"`,
      `Environment="MONAD_APP_MIXED=1"`,
      `Environment="MONAD_HOME=${join(account.home, ".monad")}"`,
    ]);
    expect(isEnabled()).toBe(true);
    expect(account.log()).toContain(`listening on http://127.0.0.1:${port}`);
    expect((await monad(["daemon", "status"])).out).toMatch(/^starts by itself: yes, while you are signed in to this computer\nmonadd 0\.1\.0 /);
    account.set("linger");
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\n");
  });

  test("leaves it stopped when somebody stops it, and the next command has systemd start it again", async () => {
    await monad(["daemon", "install"]);
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    expect([runs(), isEnabled()]).toEqual([false, true]);
    expect((await monad(["daemon", "status"])).out).toBe("starts by itself: from the next sign-in on\nmonadd is not running\n");
    expect((await monad(["daemon", "stop"])).out).toBe("monadd is not running\n");
    expect((await monad(["daemon", "start"], { MONAD_APP_MIXED: "1" })).out).toBe(
      `monadd started (pid ${account.get("pid")}, port ${account.served()?.port})\nmonadd does not get MONAD_APP_MIXED from this terminal.\nmonad daemon install gives it MONAD_APP_MIXED.\n`,
    );
    await account.crash();
    expect((await monad(["ls"])).code).toBe(0);
    expect(Number(account.get("pid"))).toBe(account.served()?.pid as number);
    account.set("linger");
    expect((await monad(["daemon", "stop"])).out).toBe("monadd stopped, until this computer starts again or a monad command needs it\n");
  });

  test("names nothing as missing that systemd gives every program of the account", async () => {
    account.set("environment", "https_proxy=http://proxy\nNO_PROXY=127.0.0.1\n");
    const { out } = await monad(["daemon", "install"], { https_proxy: "http://proxy", NO_PROXY: "127.0.0.1", MONAD_IDLE_END_MS: "60000" });
    expect(out).toContain("\nmonadd does not get MONAD_IDLE_END_MS from this terminal.\n");
  });

  test("starts a monadd in a folder with any name", async () => {
    await account.remove();
    account = new MadeUpAccount("MONAD_SYSTEMD_PROGRAMS", "fake-systemd.ts", `my "best" 'programs' 100% $HOME \${PATH} $$ %h \\x41 back\\slash ü 中`);
    expect(await monad(["daemon", "install"])).toMatchObject({ err: "", code: 0 });
    expect([runs(), Number(account.get("pid"))]).toEqual([true, account.served()?.pid as number]);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes");
    // What is read out of the file again is the same name: gone is only what is gone.
    await monad(["daemon", "stop"]);
    const before = join(account.bin, "monadd");
    renameSync(account.bin, join(account.home, "moved"));
    account.bin = join(account.home, "moved");
    expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: `monad: monadd does not start by itself any more, because ${before} is gone. Run monad daemon install again.\n` });
    expect((await monad(["daemon", "status"])).out).toStartWith(`starts by itself: no, ${before} is gone (monad daemon install)\n`);
  });

  test("installing it again is the update, and a phone's mixed sessions stay", async () => {
    await monad(["daemon", "install"], { MONAD_APP_MIXED: "1" });
    const first = account.served()?.pid as number;
    expect(await monad(["daemon", "install"], { PATH: "/usr/bin" })).toMatchObject({ code: 0, err: "" });
    expect([pidAlive(first), Number(account.get("pid"))]).toEqual([false, account.served()?.pid as number]);
    // systemd has the new one too, and not only the file.
    expect(account.get("unit")).toBe(readFileSync(unit(), "utf8"));
    expect(account.get("unit")).toContain('Environment="PATH=/usr/bin"\nEnvironment="MONAD_APP_MIXED=1"\n');
  });

  test("takes back exactly what it made", async () => {
    await monad(["daemon", "install"]);
    const pid = account.served()?.pid as number;
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd stopped, and does not start by itself any more. monad daemon start starts it.\n");
    expect([existsSync(unit()), existsSync(dirname(unit())), isEnabled(), account.get("unit"), pidAlive(pid)]).toEqual([false, true, false, undefined, false]);
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd does not start by itself\n");
    expect((await monad(["daemon", "status"])).out).toBe("starts by itself: no (monad daemon install)\nmonadd is not running\n");
    // Also where only the file is gone.
    await monad(["daemon", "install"]);
    rmSync(unit());
    expect((await monad(["daemon", "uninstall"])).out).toStartWith("monadd stopped, and does not start by itself any more.");
    expect([isEnabled(), account.get("unit"), runs()]).toEqual([false, undefined, false]);
  });

  test("takes it back also where systemd does not answer, and says what systemd does not know yet", async () => {
    await monad(["daemon", "install"]);
    account.set("no-bus");
    const { code, err, out } = await monad(["daemon", "uninstall"]);
    expect({ code, err, out }).toEqual({
      code: 0,
      err: "",
      out: "monadd stopped, and does not start by itself any more. monad daemon start starts it.\nsystemd did not answer here (Failed to connect to bus: No medium found), so it can still know the service, until it starts again for your account. In a terminal where it answers this ends that at once: systemctl --user daemon-reload\n",
    });
    expect([existsSync(unit()), isEnabled(), runs()]).toEqual([false, false, false]);
  });

  test("a link of somebody else's with that name stays", async () => {
    await monad(["daemon", "install"]);
    account.set("no-bus");
    const link = join(dirname(unit()), "default.target.wants", "monadd.service");
    rmSync(link);
    symlinkSync("/usr/lib/systemd/user/monadd.service", link);
    expect((await monad(["daemon", "uninstall"])).code).toBe(0);
    expect([existsSync(unit()), isEnabled()]).toEqual([false, true]);
  });

  test("leaves a service alone that somebody else made with that name", async () => {
    mkdirSync(dirname(unit()), { recursive: true });
    writeFileSync(unit(), "[Service]\nExecStart=/usr/bin/true\n");
    const refused = await monad(["daemon", "install"]);
    expect(refused).toMatchObject({ code: 1, out: "", err: expect.stringContaining(`${unit()} is a service with the name of monad's, and monad did not make it. So nothing was changed.`) });
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd does not start by itself\n");
    expect((await monad(["daemon", "start"])).code).toBe(0);
    expect((await monad(["daemon", "stop"])).out).toBe("monadd stopped\n");
    expect([readFileSync(unit(), "utf8"), account.get("pid")]).toEqual(["[Service]\nExecStart=/usr/bin/true\n", undefined]);
    expect(asked().filter((each) => !/ show | is-system-running| show-environment/.test(each))).toEqual([]);

    rmSync(unit());
    account.set("elsewhere", "/usr/lib/systemd/user/monadd.service");
    expect((await monad(["daemon", "install"])).err).toContain("/usr/lib/systemd/user/monadd.service is a service with the name of monad's");
    expect(existsSync(unit())).toBe(false);
  });

  test("beside a monadd that somebody started, that one stays, and status says what it lacks", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    account.set("refuses");
    expect((await monad(["daemon", "start"], { MONAD_APP_MIXED: "1" })).out).toBe(`monadd started (pid ${account.served()?.pid}, port ${account.served()?.port})\n`);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: from the next sign-in on. The monadd that runs now does not come back after a crash\nmonadd 0.1.0");
  });

  test("where systemd does not take it, monadd runs as before, and so does what was set up before", async () => {
    account.set("refuses");
    const first = await monad(["daemon", "install"]);
    expect(first).toMatchObject({ code: 1, err: "monad: systemd did not take monadd (Failed to start monadd.service: made up). monadd runs now, and does not start by itself.\n" });
    expect([existsSync(unit()), isEnabled(), pidAlive(account.served()?.pid as number)]).toEqual([false, false, true]);
    rmSync(join(account.system, "refuses"));
    await monad(["daemon", "install"]);
    const before = readFileSync(unit(), "utf8");
    account.set("refuses");
    expect((await monad(["daemon", "install"], { PATH: "/usr/bin" })).err).toContain("monadd runs now, and what was set up before stays.");
    expect([readFileSync(unit(), "utf8"), account.get("unit"), pidAlive(account.served()?.pid as number)]).toEqual([before, before, true]);
  });

  test.each([
    ["no-bus", {}, `systemd does not answer for your account here (Failed to connect to bus: No medium found). That is so after su or sudo, and over an ssh that opens no session. Sign in to this account directly and try again, or have Linux keep a systemd for it at all times: sudo loginctl enable-linger "$(id -un)".`],
    ["offline", {}, "systemd is what starts monadd by itself on Linux, and this one runs without it, as in a container. monad daemon start starts it by hand, after each restart too."],
    ["offline", { WSL_DISTRO_NAME: "Ubuntu" }, "Put the two lines [boot] and systemd=true into /etc/wsl.conf, run wsl --shutdown in Windows"],
    ["nothing", { MONAD_SYSTEMD_PROGRAMS: "/nowhere" }, "and this one runs without it, as in a container."],
  ])("where there is no systemd for it (%s), it says so, changes nothing, and the way by hand works", async (state, more, says) => {
    account.set(state);
    const { code, out, err } = await monad(["daemon", "install"], more);
    expect([code, out, err]).toEqual([1, "", expect.stringContaining(says)]);
    expect([existsSync(unit()), existsSync(join(account.home, ".monad"))]).toEqual([false, false]);
    expect((await monad(["daemon", "start"], more)).code).toBe(0);
    expect((await monad(["daemon", "stop"], more)).out).toBe("monadd stopped\n");
  });

  test("is for the usual state directory", async () => {
    const { err, code } = await monad(["daemon", "install"], { MONAD_HOME: account.system });
    expect({ err, code }).toEqual({ err: `monad: only the monadd of ~/.monad can start by itself, and MONAD_HOME says ${account.system}\n`, code: 1 });
    expect(asked()).toEqual([]);
  });

  describe("at a terminal", () => {
    const QUESTION = "Switch that on? [y/N] ";

    test("it asks whether monadd runs all the time, and a no is a no", async () => {
      const { code, screen } = await account.atTerminal(["daemon", "install"], {}, [QUESTION, "\r"]);
      expect([code, screen]).toEqual([0, expect.stringContaining(ENDS)]);
      expect(screen).toEndWith("Not now, then. loginctl enable-linger does it later.\n");
      expect(account.get("linger")).toBeUndefined();
    });

    test("what a yes switched on goes away with the service, also after an update of it", async () => {
      const { screen } = await account.atTerminal(["daemon", "install"], {}, [QUESTION, "y\r"]);
      expect(screen).toEndWith("It is on. monadd runs while nobody is signed in too.\n");
      expect(account.get("linger")).toBe("");
      expect(account.get("unit")).toBe(readFileSync(unit(), "utf8"));
      const again = await account.atTerminal(["daemon", "install"], {});
      expect(again).toEqual({ code: 0, screen: expect.stringContaining("\nIt runs while nobody is signed in too: Linux keeps the programs of your account at all times (loginctl enable-linger).\n") });
      expect((await monad(["daemon", "uninstall"])).out).toContain("\nLinux keeps the programs of your account no longer while nobody is signed in, which monad had switched on.");
      expect(account.get("linger")).toBeUndefined();
    });

    test("what was on before stays", async () => {
      account.set("linger");
      await account.atTerminal(["daemon", "install"], {});
      await monad(["daemon", "uninstall"]);
      expect(account.get("linger")).toBe("");
    });

    test("where only an administrator may, it says what to run", async () => {
      account.set("wants-root");
      const { screen } = await account.atTerminal(["daemon", "install"], {}, [QUESTION, "yes\r"]);
      expect(screen).toEndWith('Linux wants an administrator for that (Could not enable linger: Interactive authentication required.). This does it: sudo loginctl enable-linger "$(id -un)"\n');
      expect(readFileSync(unit(), "utf8")).not.toContain("monad also ran");
    });

    test("monad setup has it start by itself too, and asks the same", async () => {
      account.set("offline");
      const env = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${join(import.meta.dir, "../../../packages/backends/test/fixtures/fake-agent.ts")} --auth-status=authenticated` };
      expect((await monad(["setup"], env)).out).toContain("systemd is what starts monadd by itself on Linux, and this one runs without it");
      rmSync(join(account.system, "offline"));
      const byItself = "Have it start by itself? [Y/n]";
      expect((await monad(["setup"], env)).out).toContain(`\nStarts by itself now: no (monad daemon install)\nIt would ask: ${byItself}\n`);
      const { screen } = await account.atTerminal(["setup"], env, [byItself, "\r"], [QUESTION, "y\r"], ["Folder (Enter for none now):", "\x03"]);
      expect(screen).toContain("It can start by itself when you sign in to this computer, and again after a crash.");
      expect(screen).toContain("monadd starts by itself from now on: when you sign in to this computer");
      expect([account.get("linger"), runs()]).toEqual(["", true]);
      expect((await monad(["setup"], env)).out).toContain(`\nmonadd runs, and starts by itself when you sign in to this computer (pid ${account.served()?.pid}).\n`);
    });
  });
});

test("a container on a Windows PC is no WSL, although it runs on that kernel", () => {
  const kernel = "5.15.167.4-microsoft-standard-WSL2";
  const has = (...files: string[]) => (file: string) => files.includes(file);
  expect(isWsl({}, kernel, has())).toBe(true);
  expect([isWsl({}, kernel, has("/.dockerenv")), isWsl({}, kernel, has("/run/.containerenv"))]).toEqual([false, false]);
  // One that somebody made out of a container has that file too, and WSL says its name.
  expect(isWsl({ WSL_DISTRO_NAME: "Ubuntu" }, kernel, has("/.dockerenv"))).toBe(true);
  expect(isWsl({}, "6.8.0-31-generic", has())).toBe(false);
});

test("the unit says when monadd starts again, and that it ends by itself", () => {
  const text = unitText(["/opt/monad/monadd"], { PATH: "/usr/bin", MONAD_HOME: "/home/me/.monad" }, false);
  expect(text).toStartWith("# Made by monad daemon install");
  expect(text).toContain(`\nExecStart=/bin/sh -c "exec \\"$$0\\" \\"$$@\\" >>\\"$$MONAD_HOME/monadd.log\\" 2>&1" "/opt/monad/monadd" "--foreground"\n`);
  for (const line of ["StartLimitIntervalSec=0", "Restart=on-failure", "RestartSec=10", "KillMode=mixed", "TimeoutStopSec=30", "WantedBy=default.target"]) {
    expect(text.split("\n")).toContain(line);
  }
});
