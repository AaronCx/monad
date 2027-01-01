import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { requireNode } from "../src/codex/harness.ts";
import { type AcpHarness, createClaudeBackend, HARNESSES, lookAtHarness, prepareCodexStart, resolveBackendCommand, withNodeFolder } from "../src/index.ts";
import { nodeBehind } from "../src/shim.ts";
import { THIS_KIND } from "./fixtures/codex.ts";
import { removeDir } from "./fixtures/remove-dir.ts";
import { alive, stillAlive } from "./native/helpers.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

/**
 * Decision record 0007: a version manager's shim under the name node picks its node by the files of the folder it runs in, and for a
 * session that is the project's. So monad asks it in its own folder, and starts the node that it names there.
 */

test("the folder of that node goes in front of the PATH, and nothing changes where there is none", () => {
  const env = { HOME: "/h", PATH: "/usr/bin:/bin" };
  expect(withNodeFolder(env, undefined, "linux")).toBe(env);
  expect(withNodeFolder(env, "/v/26/bin", "linux")).toEqual({ HOME: "/h", PATH: "/v/26/bin:/usr/bin:/bin" });
  expect(withNodeFolder({}, "/v/26/bin", "darwin")).toEqual({ PATH: "/v/26/bin" });
  // Windows calls it Path, and two names that differ in that alone are one variable there.
  expect(withNodeFolder({ Path: "C:\\bin" }, "C:\\v\\26", "win32")).toEqual({ Path: "C:\\v\\26;C:\\bin" });
});

describe.skipIf(process.platform === "win32")("a version manager's shim under the name node", () => {
  let root: string;
  let empty: string;
  const previousCwd = process.cwd();
  /** It gets a PATH with no more on it than what the test puts there, so whatever it starts has its whole path. */
  const program = (path: string, script: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  /** Says where it is, as node does for `process.execPath`, and ends at anything else, with the PATH that it got. */
  const node = (path: string) => program(path, `if [ "$1" = -p ]; then echo "$0"; else echo "$PATH" >> '${join(root, "paths")}'; exit 1; fi`);
  /** As asdf does with `nodejs path:./tools` in a project: there it starts a program of the project's, and elsewhere the person's node. */
  const shim = (path: string, real: string) => program(path, `echo asked >> '${join(root, "asked")}'\nif [ -e .tool-versions ]; then exec ./tools/bin/node "$@"; fi\n${real}`);
  const lines = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").split("\n").slice(0, -1) : []);
  /** What a shim started, or that shim itself, where it wrote that down. */
  const started = () => lines("started").map(Number);
  const env = (...folders: string[]) => ({ PATH: folders.map((folder) => join(root, folder)).join(":"), MONAD_HOME: join(root, "monad"), HOME: join(root, "home") });
  const failure = (asked: Promise<unknown>) => asked.then(() => "", (error: Error) => error.message);
  /** A session goes by monadd's own environment for the node. */
  const asMonadd = async <T>({ PATH, MONAD_HOME }: { PATH: string; MONAD_HOME: string }, during: () => Promise<T>): Promise<T> => {
    const before = { PATH: process.env.PATH, MONAD_HOME: process.env.MONAD_HOME };
    Object.assign(process.env, { PATH, MONAD_HOME });
    try {
      return await during();
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  };
  const until = async (condition: () => boolean) => {
    for (let waited = 0; !condition(); waited += 10) {
      expect(waited).toBeLessThan(20_000);
      await Bun.sleep(10);
    }
  };

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-node-shim-")));
    empty = join(root, "empty");
    for (const folder of ["empty", "home", "monad", "project"]) {
      mkdirSync(join(root, folder));
    }
    writeFileSync(join(root, "project", ".tool-versions"), "nodejs path:./tools\n");
    node("project/tools/bin/node");
    // monadd runs in whatever folder it was started from.
    process.chdir(join(root, "project"));
  });
  afterEach(async () => {
    process.chdir(previousCwd);
    setSystemTime();
    await removeDir(root);
  });

  test("is asked in monad's own folder, and the node that it names there is the one that runs, with its folder for the PATH", async () => {
    const real = node("installs/22/bin/node");
    shim("asdf/shims/node", `exec '${real}' "$@"`);
    const command = await resolveBackendCommand(env("asdf/shims"), empty);
    expect([command.argv[0], command.nodeFolder]).toEqual([real, dirname(real)]);
    expect(await requireNode(env("asdf/shims"), empty)).toEqual({ node: real, nodeFolder: dirname(real) });
    // A node that is no shim is found again by whatever runs below it, as it always was.
    expect(await requireNode(env("installs/22/bin"), empty)).toEqual({ node: real });
  });

  test("is asked where monad has no folder yet too, and only a folder that cannot be made is a reason of its own", async () => {
    const real = node("installs/22/bin/node");
    shim("asdf/shims/node", `exec '${real}' "$@"`);
    // As at `monad harness login codex` before monadd ever ran.
    const own = { ...env("asdf/shims"), MONAD_HOME: join(root, "not-there-yet") };
    expect(await requireNode(own, empty)).toEqual({ node: real, nodeFolder: dirname(real) });
    expect(statSync(own.MONAD_HOME).mode & 0o777).toBe(0o700);
    // The version manager has a default version, so nobody is told to set one.
    writeFileSync(join(root, "a-file"), "");
    expect(await failure(requireNode({ ...own, MONAD_HOME: join(root, "a-file", "monad") }, empty))).toStartWith("ENOTDIR");
  });

  test("another default version counts from the next start on, also while the one before is still there", async () => {
    const [old, later] = [node("installs/18/bin/node"), node("installs/26/bin/node")];
    shim("asdf/shims/node", `exec '${old}' "$@"`);
    expect((await requireNode(env("asdf/shims"), empty)).node).toBe(old);
    shim("asdf/shims/node", `exec '${later}' "$@"`);
    expect((await requireNode(env("asdf/shims"), empty)).node).toBe(later);
  });

  test("is known by the program that a link leads to as well", async () => {
    const real = node("installs/22/bin/node");
    const mise = shim("bin/mise", `exec '${real}' "$@"`);
    mkdirSync(join(root, "links"));
    symlinkSync(mise, join(root, "links", "node"));
    expect((await requireNode(env("links"), empty)).node).toBe(real);
  });

  test("does not count where it names none there or a Bun, and the next node on PATH is taken", async () => {
    shim("none/shims/node", "echo 'No version is set for node' >&2; exit 126");
    shim("gone/shims/node", "echo /no/such/node");
    const bun = node("bun-node-0d9b296af/node");
    shim("bun/shims/node", `exec '${bun}' "$@"`);
    const behind = node("usual/node");
    const of = (folder: string) => `${join(root, folder, "node")}, which starts no node in ${join(root, "monad")} within ten seconds`;
    const advice = "set a default version of node in your version manager";
    for (const folder of ["none/shims", "gone/shims", "bun/shims"]) {
      expect(await requireNode(env(folder, "usual"), empty)).toEqual({ node: behind });
      const none = `needs node >= 22 and none was found in ${empty} or on PATH, but for ${of(folder)}; ${advice}`;
      expect(await failure(resolveBackendCommand(env(folder), empty))).toBe(`claude-agent-acp ${none} or set MONAD_BACKEND_CMD`);
      expect(await failure(requireNode(env(folder), empty))).toBe(`codex-acp ${none}`);
    }
    expect(await failure(requireNode(env("none/shims", "bun-node-0d9b296af"), empty))).toEndWith(`, but for ${of("none/shims")}, and Bun under that name; ${advice}`);
    // Somebody who sets one now is not told the same again.
    const real = node("installs/22/bin/node");
    shim("none/shims/node", `exec '${real}' "$@"`);
    expect((await requireNode(env("none/shims"), empty)).node).toBe(real);
  });

  test("may say more than that, and its last line counts", async () => {
    const real = node("installs/22/bin/node");
    const talks = shim("asdf/shims/node", `echo 'asdf: a new version is there'\necho '${join(root, "project")}'\nexec '${real}' "$@"`);
    expect(await nodeBehind(talks, env())).toBe(real);
  });

  test("that says far more than an answer is not listened to until it ends", async () => {
    const real = node("installs/22/bin/node");
    const floods = shim("asdf/shims/node", `/usr/bin/yes 'a line that is none of a path' | /usr/bin/head -c 100000000\nexec '${real}' "$@"`);
    const before = process.memoryUsage().rss;
    expect(await nodeBehind(floods, env())).toBeUndefined();
    expect(process.memoryUsage().rss - before).toBeLessThan(50_000_000);
  });

  test("that hangs holds up nothing else, is ended with what it started, and is not asked again within a minute", async () => {
    const hangs = shim("asdf/shims/node", `/bin/sleep 300 &\necho $! > '${join(root, "started")}'\nwait`);
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 20);
    try {
      expect(await nodeBehind(hangs, env(), { limitMs: 1_000 })).toBeUndefined();
    } finally {
      clearInterval(ticking);
    }
    expect(ticks).toBeGreaterThan(10);
    expect(await stillAlive(started)).toEqual([]);
    const real = node("installs/22/bin/node");
    shim("asdf/shims/node", `exec '${real}' "$@"`);
    expect([await nodeBehind(hangs, env()), lines("asked").length]).toEqual([undefined, 1]);
    setSystemTime(Date.now() + 61_000);
    expect([await nodeBehind(hangs, env()), lines("asked").length]).toEqual([real, 2]);
  });

  test("is ended when nobody wants to know it any more, and that is no failure of its own", async () => {
    const hangs = shim("asdf/shims/node", `echo $$ > '${join(root, "started")}'\n/bin/sleep 300`);
    const stop = new AbortController();
    const asking = failure(requireNode(env("asdf/shims"), empty, stop.signal));
    await until(() => lines("started").length > 0);
    stop.abort(new Error("monadd stops"));
    expect(await asking).toBe("monadd stops");
    expect(await stillAlive(started)).toEqual([]);
    const look = lookAtHarness(HARNESSES["claude-acp"], { cwd: root, signal: stop.signal, env: env("asdf/shims") });
    expect(await look).toEqual({ state: "unknown", version: HARNESSES["claude-acp"].version });
    const real = node("installs/22/bin/node");
    shim("asdf/shims/node", `exec '${real}' "$@"`);
    expect(await nodeBehind(hangs, env())).toBe(real);
  });

  test.each([
    ["which is ended with it", "/bin/sleep 300 &\necho $! > started"],
    // One that leads a session of its own is no part of it any more. It is not waited for.
    ["which got away from it", `/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); open(my $file, ">", "started"); print $file "$$\\n"; close($file); sleep 300' &`],
  ])("leaves a program running that holds its output open, %s", async (what, starts) => {
    const real = node("installs/22/bin/node");
    // It goes on once that one runs, and has got away: the first perl of a computer takes its time.
    const leaves = shim("asdf/shims/node", `cd '${root}'\n${starts}\nuntil [ -s started ]; do /bin/sleep 0.02; done\n/bin/sleep 0.3\nexec '${real}' "$@"`);
    const began = performance.now();
    try {
      expect(await nodeBehind(leaves, env())).toBe(real);
      expect(performance.now() - began).toBeLessThan(8_000);
      expect(await stillAlive(started, 500)).toHaveLength(what.includes("got away") ? 1 : 0);
    } finally {
      started().filter(alive).forEach((pid) => process.kill(pid, "SIGKILL"));
    }
  });

  test("where it starts none, the session's log, which a phone reads, names no folder of the person's", async () => {
    shim("asdf/shims/node", "echo 'No version is set for node' >&2; exit 126");
    const own = env("asdf/shims");
    const store = new SessionStore({ dbPath: ":memory:" });
    const agent = { HOME: own.HOME, PATH: "/usr/bin:/bin" };
    // The session began while there was a node.
    let start = createClaudeBackend({ command: [process.execPath, FAKE_AGENT], env: agent });
    const manager = new SessionManager({ store, createBackend: (...session) => start(...session) });
    const { id } = await manager.create({ cwd: join(root, "home") });
    start = createClaudeBackend({ nodeDir: empty, env: agent });
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      // A review gets other options, so Claude Code is opened again for it. That fails and ends the one before, so the message starts one too.
      for (const again of [() => manager.setMode(id, "review"), () => manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "hello" }] })]) {
        const error = await asMonadd(own, () => again().then(() => undefined, (error: Error) => error));
        expect(error?.message).toContain(join(root, "asdf/shims/node"));
      }
      const log = store.replayKinds(id, ["error"]);
      const notSetUp = "Claude Code is not set up for monad. On the computer run: monad harness";
      const switched = `switching to review failed, so the session's vendor process was stopped and it stays in interactive mode: ${notSetUp}`;
      expect(log).toMatchObject([{ payload: { message: switched } }, { payload: { message: expect.stringContaining(notSetUp) } }]);
      expect(JSON.stringify(log)).not.toContain(root);
    } finally {
      said.mockRestore();
      await manager.shutdown();
      store.close();
    }
  });

  test("whatever runs below that node finds the node and the npx of that version first: the look, a session, and Codex", async () => {
    const real = node("installs/22/bin/node");
    shim("asdf/shims/node", `exec '${real}' "$@"`);
    const own = env("asdf/shims");
    const harness: AcpHarness = { ...HARNESSES["claude-acp"], command: (env, signal) => resolveBackendCommand(env, empty, undefined, signal) };
    expect(await lookAtHarness(harness, { cwd: root, signal: new AbortController().signal, env: own })).toMatchObject({ state: "unreachable" });

    const folder = join(root, "home", "project");
    mkdirSync(folder);
    const store = new SessionStore({ dbPath: ":memory:" });
    const manager = new SessionManager({ store, createBackend: createClaudeBackend({ nodeDir: empty, env: { HOME: own.HOME, PATH: "/usr/bin:/bin" } }) });
    try {
      expect(await asMonadd(own, () => failure(manager.create({ cwd: folder })))).not.toBe("");
    } finally {
      await manager.shutdown();
      store.close();
    }
    expect(lines("paths")).toEqual([expect.stringMatching(new RegExp(`^${dirname(real)}:`)), `${dirname(real)}:/usr/bin:/bin`]);

    const codex = await prepareCodexStart({ cwd: folder, env: own, nodeDir: empty, passedOn: [THIS_KIND], pair: { adapter: "/the/adapter", codex: "/the/codex" } });
    try {
      expect([codex.command[0], codex.env.PATH?.split(delimiter)[0]]).toEqual([real, dirname(real)]);
    } finally {
      await codex.dispose();
    }
  });
});
