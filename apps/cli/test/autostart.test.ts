import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@aaroncx/engine";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { pidAlive } from "../src/daemon.ts";
import { DOMAIN, JOB, jobText } from "../src/launchd.ts";

/** monadd that starts by itself (decision record 0022), with the launchd of the Mac that runs this and a job of the test's own. */

// launchd starts a job again ten seconds after its last start at the earliest.
setDefaultTimeout(90_000);

const MAIN = join(import.meta.dir, "../src/main.ts");
const fixture = (name: string) => `${process.execPath} ${join(import.meta.dir, "fixtures", name)}`;
const isMac = process.platform === "darwin";
const STOPPED = "monadd stopped, until you sign in to this Mac again or a monad command needs it\n";
let home: string;
/** The Bun that runs monad: on a Mac under a name in a folder of its own, with monadd beside it as in a real installation. */
let bun: string;
let state: string;
let label: string;

async function monad(args: string[], more: Record<string, string> = {}) {
  const env = {
    PATH: `node_modules/.bin:/usr/bin:/bin:/usr/bin:/a "b" & <c>`,
    HOME: home,
    USERPROFILE: home,
    SystemRoot: process.env.SystemRoot,
    MONAD_LAUNCHCTL_BIN: `${fixture("own-launchctl.ts")} --state ${state}`,
    ...more,
  };
  const run = Bun.spawn([bun, MAIN, ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { out, err, code };
}
const plist = () => join(home, "Library", "LaunchAgents", `${JOB}.plist`);
/** What launchd says of the test's job, with nothing for one that it does not know. */
function job() {
  const said = Bun.spawnSync(["/bin/launchctl", "print", `${DOMAIN}/${label}`]).stdout.toString();
  const of = (name: string) => said.match(new RegExp(`^\\t${name} = (.*)$`, "m"))?.[1];
  return { state: of("state"), pid: Number(of("pid")), lastExit: of("last exit code") };
}
function served(): { pid: number; port: number } | undefined {
  try {
    return JSON.parse(readFileSync(join(home, ".monad", "monadd.json"), "utf8"));
  } catch {
    return undefined;
  }
}
/** Some process in the place of a monadd, for afterEach to end. */
const standIn = () => Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] }).pid;
async function until(isSo: () => boolean, what: string) {
  for (const start = performance.now(); !isSo(); await Bun.sleep(50)) {
    if (performance.now() - start > 40_000) {
      throw new Error(`waited too long for ${what}`);
    }
  }
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "monad-autostart-")));
  state = join(home, "launchctl");
  label = `sh.monad.test-${process.pid}-${Date.now()}`;
  mkdirSync(state);
  writeFileSync(join(state, "label"), label);
  writeFileSync(join(state, "home"), home);
  writeFileSync(join(state, "test"), String(process.pid));
  bun = process.execPath;
  if (isMac) {
    mkdirSync(join(home, "bin"));
    bun = join(home, "bin", "bun");
    linkSync(process.execPath, bun);
    const monadd = join(home, "bin", "monadd");
    writeFileSync(monadd, `#!/bin/sh\nexec ${fixture("monadd-any-port.ts")} "$@"\n`);
    chmodSync(monadd, 0o755);
  }
});
afterEach(async () => {
  if (isMac) {
    Bun.spawnSync(["/bin/launchctl", "bootout", `${DOMAIN}/${label}`]);
  }
  const pid = served()?.pid;
  if (pid !== undefined && pidAlive(pid)) {
    process.kill(pid, "SIGKILL");
    await until(() => !pidAlive(pid), "the end of monadd");
  }
  await removeDir(home);
});

describe.if(isMac)("monad daemon install", () => {
  test("has launchd start monadd, and start it again when it was killed", async () => {
    const { out, err, code } = await monad(["daemon", "install"], { OPENAI_API_KEY: "sk-made-up", https_proxy: "http://me:made-up@proxy", LANG: "de_DE.UTF-8", MONAD_APP_MIXED: "1" });
    expect({ err, code }).toEqual({ err: "", code: 0 });
    const first = served()?.pid as number;
    expect(job()).toMatchObject({ state: "running", pid: first });
    expect(out).toContain(`(pid ${first}, port ${served()?.port})`);
    expect(out).toContain("\nmonadd does not get OPENAI_API_KEY, https_proxy from this terminal.\nmonad model add gives it a key.\n");
    // The file has nothing of a key, and of PATH what can be found from anywhere.
    expect(readFileSync(plist(), "utf8")).not.toContain("made-up");
    const { stdout } = Bun.spawnSync(["/usr/bin/plutil", "-extract", "EnvironmentVariables", "json", "-o", "-", plist()]);
    expect(JSON.parse(stdout.toString())).toEqual({ PATH: `/usr/bin:/bin:/a "b" & <c>`, LANG: "de_DE.UTF-8", MONAD_APP_MIXED: "1", MONAD_HOME: join(home, ".monad") });
    expect((await monad(["daemon", "status"])).out).toMatch(/^starts by itself: yes\nmonadd /);

    process.kill(first, "SIGKILL");
    await until(() => served() !== undefined && served()?.pid !== first, "another monadd");
    expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });
  });

  test("leaves it stopped when somebody stops it, and starts it by launchd again", async () => {
    await monad(["daemon", "install"]);
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    expect((await monad(["daemon", "status"])).out).toBe("starts by itself: from the next sign-in on\nmonadd is not running\n");
    expect((await monad(["daemon", "stop"])).out).toBe("monadd is not running\n");
    const { out } = await monad(["daemon", "start"], { MONAD_APP_MIXED: "1" });
    expect(out).toBe(`monadd started (pid ${job().pid}, port ${served()?.port})\nmonadd does not get MONAD_APP_MIXED from this terminal.\nmonad daemon install gives it MONAD_APP_MIXED.\n`);
  });

  test("and also in the seconds after a crash, before launchd starts it again", async () => {
    await monad(["daemon", "install"]);
    process.kill(served()?.pid as number, "SIGKILL");
    await until(() => job().state === "spawn scheduled", "launchd to see that it ended");
    expect((await monad(["daemon", "stop"])).out).toBe(STOPPED);
    expect(job().state).toBeUndefined();
    // One that only ended, as a signal ends it, is started again by the next command.
    await monad(["daemon", "start"]);
    process.kill(served()?.pid as number, "SIGTERM");
    await until(() => job().state === "not running", "the end of monadd");
    expect((await monad(["ls"])).code).toBe(0);
    expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });
  });

  test("a monadd that hangs can be stopped, and taken out, also one that does not serve yet", async () => {
    for (const [end, isServing] of [["stop", true], ["uninstall", true], ["stop", false]] as const) {
      await monad(["daemon", "install"]);
      const pid = served()?.pid as number;
      process.kill(pid, "SIGSTOP");
      if (!isServing) {
        rmSync(join(home, ".monad", "monadd.json"));
      }
      expect(await monad(["daemon", end])).toMatchObject({ code: 0, err: "" });
      expect([pidAlive(pid), job().state, served()]).toEqual([false, undefined, undefined]);
    }
  });

  test("after monad was moved, monadd starts without launchd, and says what to do", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    renameSync(join(home, "bin"), join(home, "moved"));
    bun = join(home, "moved", "bun");
    const gone = join(home, "bin", "monadd");
    expect(await monad(["daemon", "start"])).toMatchObject({ code: 0, err: `monad: monadd does not start by itself any more, because ${gone} is gone. Run monad daemon install again.\n` });
    expect((await monad(["daemon", "status"])).out).toStartWith(`starts by itself: no, ${gone} is gone (monad daemon install)\n`);
    expect((await monad(["daemon", "install"])).code).toBe(0);
    expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });

    await monad(["daemon", "stop"]);
    for (const text of ["", '<plist version="1.0"><dict></dict></plist>']) {
      writeFileSync(plist(), text);
      expect((await monad(["daemon", "start"])).code).toBe(0);
      expect((await monad(["daemon", "status"])).out).toStartWith(`starts by itself: no, ${plist()} cannot be used (monad daemon install)\nmonadd 0.1.0`);
      expect((await monad(["daemon", "stop"])).code).toBe(0);
    }
  });

  test("two commands that need monadd in the same moment both get it", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    const runs = await Promise.all([monad(["ls"]), monad(["ls"]), monad(["ls"])]);
    expect(runs.map(({ code, err }) => ({ code, err }))).toEqual(Array(3).fill({ code: 0, err: "" }));
    expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });
  });

  test("a phone's mixed sessions stay when it is installed again, until somebody says otherwise", async () => {
    for (const [said, has] of [["1", true], [undefined, true], ["", false]] as const) {
      expect((await monad(["daemon", "install"], said === undefined ? {} : { MONAD_APP_MIXED: said })).code).toBe(0);
      expect([said, readFileSync(plist(), "utf8").includes("<key>MONAD_APP_MIXED</key><string>1</string>")]).toEqual([said, has]);
    }
  });

  test("takes the place of a monadd that runs, of its own one too, but not while a session is at work", async () => {
    await monad(["daemon", "start"]);
    const store = new SessionStore({ dbPath: join(home, ".monad", "monad.db") });
    const now = new Date().toISOString();
    const { id } = store.create({ id: crypto.randomUUID(), cwd: home, backend: "claude-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now });
    store.setStatus(id, "waiting_for_permission", process.pid);
    const before = served()?.pid;
    const refused = await monad(["daemon", "install"]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain("a session is at work");
    expect([served()?.pid, existsSync(plist()), job().state]).toEqual([before, false, undefined]);
    store.setStatus(id, "idle");
    store.close();
    // Nor when its file cannot be written.
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true, mode: 0o500 });
    expect((await monad(["daemon", "install"])).err).toContain("EACCES");
    expect([served()?.pid, pidAlive(before as number)]).toEqual([before, true]);
    chmodSync(join(home, "Library", "LaunchAgents"), 0o700);
    for (const path of ["/usr/bin", "/bin"]) {
      expect(await monad(["daemon", "install"], { PATH: path })).toMatchObject({ code: 0, err: "" });
      expect(readFileSync(plist(), "utf8")).toContain(`<string>${path}</string>`);
      expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });
    }
  });

  test("not while a mixed session is at work either", async () => {
    const answers: Record<string, unknown> = {
      "/v1/status": { version: "0.1.0", uptimeMs: 1, startedAt: new Date().toISOString(), activeBackends: [], mixedTurns: 1 },
      "/v1/sessions": { sessions: [] },
    };
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: ({ url }) => Response.json(answers[new URL(url).pathname]) });
    mkdirSync(join(home, ".monad"));
    writeFileSync(join(home, ".monad", "token"), "a".repeat(64));
    writeFileSync(join(home, ".monad", "monadd.json"), JSON.stringify({ port: server.port, pid: standIn(), startedAt: new Date().toISOString() }));
    expect((await monad(["daemon", "install"])).err).toContain("a session is at work");
  });

  test("two at the same time leave one monadd, which starts by itself", async () => {
    const runs = await Promise.all([monad(["daemon", "install"]), monad(["daemon", "install"])]);
    expect(runs).toMatchObject([{ code: 0, err: "" }, { code: 0, err: "" }]);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: yes\nmonadd 0.1.0");
    expect(job()).toMatchObject({ state: "running", pid: served()?.pid as number });
  });

  test("where nobody is signed in at the screen: says so, monadd runs, and what was there before stays", async () => {
    writeFileSync(join(state, "signed-out"), "");
    const first = await monad(["daemon", "install"]);
    expect(first.code).toBe(1);
    expect(first.err).toContain("launchd did not take monadd (Could not find domain for user gui: 501).");
    expect(first.err).toContain("monadd runs now, and does not start by itself.");
    expect([existsSync(plist()), pidAlive(served()?.pid as number)]).toEqual([false, true]);
    writeFileSync(plist(), "the one from before");
    const again = await monad(["daemon", "install"]);
    expect(again.err).toContain("monadd runs now, and what was set up before stays.");
    expect([readFileSync(plist(), "utf8"), pidAlive(served()?.pid as number)]).toEqual(["the one from before", true]);
  });

  test("with the job there, and nobody signed in, as over SSH after a restart, monadd starts without launchd", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    writeFileSync(join(state, "signed-out"), "");
    expect((await monad(["daemon", "start"], { MONAD_APP_MIXED: "1" })).out).toBe(`monadd started (pid ${served()?.pid}, port ${served()?.port})\n`);
    expect([job().state, pidAlive(served()?.pid as number)]).toEqual([undefined, true]);
    expect((await monad(["daemon", "status"])).out).toStartWith("starts by itself: from the next sign-in on. The monadd that runs now does not come back after a crash\nmonadd 0.1.0");
  });

  test("with the job there, MONAD_DAEMON_BIN still says which monadd starts", async () => {
    await monad(["daemon", "install"]);
    await monad(["daemon", "stop"]);
    expect((await monad(["daemon", "start"], { MONAD_DAEMON_BIN: fixture("monadd-any-port.ts") })).code).toBe(0);
    expect(job().state).toBeUndefined();
  });

  test("uninstall takes it back", async () => {
    await monad(["daemon", "install"]);
    const pid = served()?.pid as number;
    expect((await monad(["daemon", "uninstall"])).out).toContain("does not start by itself any more");
    expect([existsSync(plist()), pidAlive(pid), job().state]).toEqual([false, false, undefined]);
    expect((await monad(["daemon", "uninstall"])).out).toBe("monadd does not start by itself\n");
    expect((await monad(["daemon", "status"])).out).toBe("starts by itself: no (monad daemon install)\nmonadd is not running\n");
  });

  test("is for the usual state directory", async () => {
    const { err, code } = await monad(["daemon", "install"], { MONAD_HOME: state });
    expect({ err, code }).toEqual({ err: `monad: only the monadd of ~/.monad can start by itself, and MONAD_HOME says ${state}\n`, code: 1 });
    expect(existsSync(join(state, "calls.jsonl"))).toBe(false);
  });
});

test.if(!isMac)("monad daemon install says that it is for macOS", async () => {
  expect(await monad(["daemon", "install"])).toMatchObject({ code: 1, err: "monad: monad daemon install is there for macOS only so far\n" });
});

test("the job says when monadd starts again, and that it is not slowed down", () => {
  const text = jobText(["/opt/monad/monadd"], { PATH: "/usr/bin" });
  expect(text).toContain("<key>KeepAlive</key><dict>\n<key>SuccessfulExit</key><false/>\n</dict>");
  expect(text).toContain("<key>RunAtLoad</key><true/>");
  expect(text).toContain("<key>ProcessType</key><string>Interactive</string>");
});

describe("a monadd whose port is taken", () => {
  test.each([
    ["ends with 0 where another one runs, so that launchd does not go on trying", 'Bearer realm="monad"', true, 0],
    ["ends with 1 where something else has it, and another program the number of the last monadd", "Basic", true, 1],
    ["ends with 1 where the monadd that has it is that of another folder", 'Bearer realm="monad"', false, 1],
  ])("%s", async (_, realm, isNamed, code) => {
    let sent: string | null = "nothing";
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: ({ headers }) => {
        sent = headers.get("authorization");
        return new Response("", { status: 401, headers: { "www-authenticate": realm } });
      },
    });
    mkdirSync(join(home, ".monad"));
    if (isNamed) {
      writeFileSync(join(home, ".monad", "monadd.json"), JSON.stringify({ port: server.port, pid: standIn(), startedAt: new Date().toISOString() }));
    }
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../../daemon/src/main.ts"), "--port", String(server.port)], {
      env: { ...process.env, HOME: home, USERPROFILE: home, MONAD_HOME: join(home, ".monad"), MONAD_OLLAMA_PORT: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect([await new Response(run.stderr).text(), await run.exited]).toEqual([`monadd: port ${server.port} is taken${code === 0 ? ", and a monadd runs already" : ""}\n`, code]);
    expect(sent).toBeNull(); // The token is for nobody else.
  });
});
