import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { createClaudeBackend } from "../src/index.ts";
import { childrenOf, endPrograms, isRunning } from "../src/process-tree.ts";
import { removeDir } from "./fixtures/remove-dir.ts";
// Not process.kill(pid, 0): on Linux that finds one that has ended, too, until somebody takes it away, and for monad that one is gone.
import { alive } from "./native/helpers.ts";

/**
 * The program that a vendor's adapter starts for the work, as claude-agent-acp starts Claude Code: a session is closed once that is
 * gone too, so nobody else writes in its folder by then. Here the adapter is not real. vendor-close.test.ts has the pinned one.
 *
 * Not on Windows, where monad waits for the adapter alone (process-tree.ts).
 */

setDefaultTimeout(30_000);

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
const posix = describe.skipIf(process.platform === "win32");

/** Run in reverse order of registration, after every test. */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

/** A session whose adapter is the fake one with `flags`, and what monadd's own log got. */
function setUp(...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "monad-vendor-program-"));
  cleanups.push(() => removeDir(dir));
  const log = join(dir, "agent.log");
  /** Every adapter that started, or every program of one, in order. */
  const pids = (method: "start" | "program"): number[] =>
    (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line)).flatMap((line) => (line.method === method ? [line.pid] : []));
  cleanups.push(() => [...pids("start"), ...pids("program")].filter(alive).forEach((pid) => process.kill(pid, "SIGKILL"))); // Only a test that failed has left one.
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  const monadd = (...more: string[]) => {
    const manager = new SessionManager({ store, createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE, `--log=${log}`, ...flags, ...more] }) });
    cleanups.push(() => manager.shutdown());
    return manager;
  };
  const error = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => error.mockRestore());
  return { dir, pids, store, monadd, logged: () => error.mock.calls.flat().map(String).join("\n") };
}

const say = (manager: SessionManager, id: string) => manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "hello" }] });

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) {
    await Bun.sleep(5);
  }
}

/** How long something took, in milliseconds, with the part of it that holds up everything else. */
async function timed(work: () => Promise<unknown>): Promise<number> {
  const began = performance.now();
  await work();
  return performance.now() - began;
}

/** A program that starts another one, and says which. */
async function family(): Promise<[parent: number, child: number]> {
  const wait = "setTimeout(() => {}, 60_000);";
  const parent = Bun.spawn([process.execPath, "-e", `console.log(Bun.spawn([process.execPath, "-e", ${JSON.stringify(wait)}]).pid); ${wait}`], { stdout: "pipe" });
  cleanups.push(() => parent.kill("SIGKILL"));
  const { value } = await parent.stdout.getReader().read();
  const child = Number(new TextDecoder().decode(value));
  cleanups.push(() => alive(child) && process.kill(child, "SIGKILL"));
  return [parent.pid, child];
}

posix("the program that the adapter started", () => {
  test("is gone once a session is closed, for everybody who closes it", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=500");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    const [program] = pids("program") as [number];
    const still = async (close: Promise<unknown>) => {
      await close;
      return alive(program);
    };
    expect(await Promise.all([still(manager.close(id)), still(manager.shutdown())])).toEqual([false, false]);
    expect(logged()).toBe("");
  });

  test("is ended where it does not end by itself, and the end of monadd waits no longer than for that", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=never");
    const manager = monadd();
    await manager.create({ cwd: dir, trust: "trusted" });
    const [program] = pids("program") as [number];
    const took = await timed(() => manager.shutdown());
    // Less than the ten seconds that the end of monadd gives a start (SessionManagerOptions.shutdownStartWaitMs).
    expect([alive(program), took > 4_900, took < 9_500]).toEqual([false, true, true]);
    expect(logged()).toBe(`monadd: Claude Code (${program}) did not end, so monad ends it`);
  });

  test("is told to end where the adapter was killed and told it nothing, also while nobody closes the session", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=300");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    await say(manager, id);
    process.kill(pids("start")[0] as number, "SIGKILL");
    await until(() => !alive(pids("program")[0] as number));
    // The next message gets another adapter, and that another program.
    await say(manager, id);
    expect([pids("program").length, pids("program").filter(alive).length, logged()]).toEqual([2, 1, ""]);
  });

  test("is gone before the next one starts in its folder, where the adapter ended by itself", async () => {
    const { dir, pids, monadd } = setUp("--program=500");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    await say(manager, id);
    const [adapter] = pids("start") as [number];
    process.kill(adapter, "SIGKILL");
    // Until monad has taken it away, and so knows of its end. Before that, Linux has it as ended already, and a message would still go to it.
    await until(() => !isRunning(adapter));
    const next = say(manager, id);
    await until(() => pids("start").length === 2);
    expect(alive(pids("program")[0] as number)).toBe(false);
    await next;
  });

  test("is told to end where monad has to kill the adapter", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=300", "--ignore-sigterm");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    const took = await timed(() => manager.close(id));
    expect([alive(pids("program")[0] as number), took > 3_200, logged()]).toEqual([false, true, ""]);
  });

  test("is gone as well where monadd ends while the adapter still starts", async () => {
    const { dir, pids, store, monadd } = setUp("--program=500");
    const first = monadd();
    const { id } = await first.create({ cwd: dir, trust: "trusted" });
    await first.shutdown();
    const second = monadd("--hold=session/load");
    const turn = say(second, id).catch((error: Error) => error.message);
    await until(() => pids("program").length === 2);
    await second.shutdown();
    expect([pids("program").filter(alive), await turn, store.get(id)?.status]).toEqual([[], "ACP connection closed", "idle"]);
  });
});

/** On a Mac each of these can be made to happen. From a Linux nobody can take its /proc away for a test. */
describe.skipIf(process.platform !== "darwin")("a computer that does not say which programs run", () => {
  const { spawnSync } = Bun;
  /** What becomes of each `ps` from here on, until the function that this gives is called. */
  function insteadOfPs(instead: (options: object) => unknown): () => void {
    const started = spyOn(Bun, "spawnSync").mockImplementation(((_: string[], options: object) => instead(options)) as never);
    const back = () => started.mockRestore();
    cleanups.push(back);
    return back;
  }
  const cannotStart = () => {
    throw new Error("EAGAIN: no process is free");
  };

  test("holds monadd up for a second at most where its `ps` hangs, and the program is gone once the session is closed", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=300");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    await say(manager, id);
    const back = insteadOfPs((options) => spawnSync(["/bin/sleep", "15"], options));
    const took = await timed(() => manager.close(id));
    back();
    expect([pids("program").filter(alive), took < 5_000, logged()]).toEqual([[], true, ""]);
  });

  test("stops no message and no close: a Linux without /proc", async () => {
    const { dir, pids, monadd, logged } = setUp("--program=300");
    const manager = monadd();
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    await say(manager, id);
    Object.defineProperty(process, "platform", { value: "linux" });
    cleanups.push(() => Object.defineProperty(process, "platform", { value: "darwin" }));
    expect((await say(manager, id)).stopReason).toBe("end_turn");
    await manager.close(id);
    expect([pids("start").filter(alive), pids("program").filter(alive), logged()]).toEqual([[], [], ""]);
  });

  test("is no reason to go on before the program is gone", async () => {
    const [parent, child] = await family();
    const known = childrenOf(parent);
    const { logged } = setUp();
    insteadOfPs(cannotStart);
    const end = endPrograms(known, false, "a program");
    expect(await Promise.race([end, Bun.sleep(300).then(() => "it waits")])).toBe("it waits");
    process.kill(child, "SIGKILL");
    expect([(await timed(() => end)) < 2_000, logged()]).toEqual([true, ""]);
  });

  test("is a reason to end nobody, whose number can be another's by now, and monadd's log says so", async () => {
    const [parent, child] = await family();
    const known = childrenOf(parent);
    const { logged } = setUp();
    const back = insteadOfPs(cannotStart);
    const took = await timed(() => endPrograms(known, false, "a program"));
    back();
    expect([alive(child), took > 4_900, took < 7_000]).toEqual([true, true, true]);
    expect(logged()).toBe(`monadd: a program (${child}) did not end, and monad does not end it: the system does not say whether that number is still its own`);
  });
});

posix("processes", () => {
  test("are found by who started them, and on Linux without another program: a small one has no `ps`", async () => {
    const [parent, child] = await family();
    const started = spyOn(Bun, "spawnSync");
    cleanups.push(() => started.mockRestore());
    expect([childrenOf(parent), childrenOf(child)]).toEqual([[{ pid: child, parent, began: expect.stringMatching(/\d/) }], []]);
    expect(childrenOf(process.pid).map(({ pid }) => pid)).toContain(parent);
    expect(started.mock.calls.length > 0).toBe(process.platform !== "linux");
  });

  test("are not ended when they got the number of one that is gone", async () => {
    const [parent, child] = await family();
    const [known] = childrenOf(parent) as [ReturnType<typeof childrenOf>[number]];
    const { logged } = setUp();
    await endPrograms([{ ...known, began: `${known.began}1` }], false, "a program");
    expect([alive(child), logged()]).toEqual([true, ""]);
    await endPrograms([known], false, "a program");
    expect([alive(child), alive(parent)]).toEqual([false, true]);
  });
});
