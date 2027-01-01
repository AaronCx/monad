import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionMode } from "@aaroncx/protocol";
import { type BackendHooks, type SessionBackend, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * SessionManager.close while the session's vendor is on its way: it starts, or it is ended so that another one can
 * start. Whoever closed a session is told so, and from then on nothing of it may run: a message that waited for that
 * vendor never reaches one, and no vendor stays. packages/backends/test/vendor-shutdown.test.ts closes real processes.
 */

setDefaultTimeout(60_000);

let closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.reverse()) {
    try {
      close();
    } catch {
      // Closed by the test already.
    }
  }
  closers = [];
});

/** Something that a vendor waits for, once a test says so. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { passed: promise, open: resolve };
}

/** A manager whose vendor asks to write a file in each turn, and says what it did. */
function open(dir: string, options: { idleEndMs?: number; pid?: number; shutdownStartWaitMs?: number } = {}) {
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  closers.push(() => store.close());
  const vendor = {
    starting: undefined as Promise<void> | undefined,
    closing: undefined as Promise<void> | undefined,
    /** Whether a start ends as soon as it is aborted, as each of monad's own does. */
    heedsAbort: true,
    /** Whether the one that runs has to be opened again for the next message. */
    reopens: false,
    die: () => {},
  };
  const seen = { starts: 0, running: 0, closes: 0, messages: 0, written: 0, hooks: [] as BackendHooks[] };
  /** The start under way, or the last one. */
  let started: Promise<unknown> = Promise.resolve();
  const start = async (hooks: BackendHooks, signal: AbortSignal): Promise<SessionBackend> => {
    seen.starts += 1;
    seen.hooks.push(hooks);
    vendor.reopens = false;
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("ACP connection closed")), { once: true }),
    );
    aborted.catch(() => {});
    await Promise.race([vendor.starting, ...(vendor.heedsAbort ? [aborted] : [])]);
    seen.running += 1;
    let ended = false;
    const end = () => {
      if (!ended) {
        ended = true;
        seen.running -= 1;
      }
    };
    vendor.die = end;
    let closed = false;
    return {
      get ended() {
        return ended;
      },
      needsReopenFor: () => vendor.reopens,
      prompt: async ({ sessionId }, beforeSend): Promise<PromptResponse> => {
        beforeSend();
        seen.messages += 1;
        if (closed) {
          throw new Error("ACP connection closed");
        }
        const { outcome } = await hooks.requestPermission({
          sessionId,
          toolCall: { toolCallId: "write", title: "Write a.ts", kind: "edit", locations: [{ path: join(dir, "a.ts") }] },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        seen.written += outcome.outcome === "selected" && outcome.optionId === "allow" ? 1 : 0;
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      close: async () => {
        seen.closes += 1;
        closed = true;
        await vendor.closing;
        end();
      },
    };
  };
  const manager = new SessionManager({
    store,
    idleEndMs: options.idleEndMs ?? 0,
    ...(options.shutdownStartWaitMs === undefined ? {} : { shutdownStartWaitMs: options.shutdownStartWaitMs }),
    ...(options.pid === undefined ? {} : { pid: options.pid, processAlive: () => true }),
    createBackend: (_record, hooks, signal) => {
      const backend = start(hooks, signal);
      started = backend;
      return backend;
    },
  });
  closers.push(() => void manager.shutdown().catch(() => {}));
  return { store, manager, vendor, seen, started: () => started };
}

type Open = ReturnType<typeof open>;

/** monadd's log, where a close says that it goes on without a start: read by a test, or kept out of the output. */
function quiet(): string[] {
  const lines: string[] = [];
  const log = spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
  closers.push(() => log.mockRestore());
  return lines;
}

function newDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-close-")));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(ready: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 50_000;
  while (!ready()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

const kinds = ({ store }: Open, id: string) => store.replay(id).map(({ kind }) => kind);
/** The message came to something: its turn ended, or it asks. */
const settled = (monad: Open, id: string) =>
  until(() => {
    const since = kinds(monad, id);
    return since.slice(since.lastIndexOf("prompt")).some((kind) => ["turn_ended", "error", "permission_requested"].includes(kind));
  }, "what became of the message");

/** Each brings a session to where its message waits for a vendor, and says how to let that one come. */
const WAYS: Record<string, (dir: string, mode: SessionMode) => Promise<{ monad: Open; id: string; go: () => void }>> = {
  "starts again after the idle end": async (dir, mode) => {
    const monad = open(dir, { idleEndMs: 20 });
    const { id } = await monad.manager.create({ cwd: dir, mode, trust: "trusted" });
    await until(() => monad.seen.closes === 1 && monad.seen.running === 0, "the idle end");
    return { monad, id, ...(await sendTo(monad, id, "starting")) };
  },
  "waits for the one that the idle end stops": async (dir, mode) => {
    const monad = open(dir, { idleEndMs: 20 });
    const { passed, open: go } = gate();
    monad.vendor.closing = passed;
    const { id } = await monad.manager.create({ cwd: dir, mode, trust: "trusted" });
    await until(() => monad.seen.closes === 1, "the idle end");
    monad.manager.submit(id, { promptId: "p1", text: "write it", signed: true });
    return { monad, id, go };
  },
  "starts after a restart of monadd": async (dir, mode) => {
    const first = open(dir);
    const { id } = await first.manager.create({ cwd: dir, mode, trust: "trusted" });
    await first.manager.shutdown();
    first.store.close();
    const monad = open(dir);
    return { monad, id, ...(await sendTo(monad, id, "starting")) };
  },
  "starts in place of one that died": async (dir, mode) => {
    const monad = open(dir);
    const { id } = await monad.manager.create({ cwd: dir, mode, trust: "trusted" });
    monad.vendor.die();
    return { monad, id, ...(await sendTo(monad, id, "starting")) };
  },
  "starts for a session that is new": async (dir, mode) => {
    const monad = open(dir);
    const starting = gate();
    monad.vendor.starting = starting.passed;
    const { id } = monad.manager.createRecord({ cwd: dir, mode, trust: "trusted" });
    monad.manager.activate(id).catch(() => {});
    await until(() => monad.seen.starts === 1, "the start");
    monad.manager.submit(id, { promptId: "p1", text: "write it", signed: true });
    return { monad, id, go: starting.open };
  },
  "is ended first, to be opened again for the message": async (dir, mode) => {
    const monad = open(dir);
    const { id } = await monad.manager.create({ cwd: dir, mode, trust: "trusted" });
    monad.vendor.reopens = true;
    return { monad, id, ...(await sendTo(monad, id, "closing")) };
  },
  "is opened again for the message": async (dir, mode) => {
    const monad = open(dir);
    const { id } = await monad.manager.create({ cwd: dir, mode, trust: "trusted" });
    monad.vendor.reopens = true;
    return { monad, id, ...(await sendTo(monad, id, "starting")) };
  },
};

/** Sends the message, and returns once its vendor starts, or the one before it closes. */
async function sendTo({ manager, vendor, seen }: Open, id: string, what: "starting" | "closing"): Promise<{ go: () => void }> {
  const { passed, open: go } = gate();
  vendor[what] = passed;
  const count = () => (what === "starting" ? seen.starts : seen.closes);
  const before = count();
  manager.submit(id, { promptId: "p1", text: "write it", signed: true });
  await until(() => count() > before, "the vendor");
  return { go };
}

describe("a session that is closed while its vendor", () => {
  for (const [way, prepare] of Object.entries(WAYS)) {
    for (const mode of ["fix", "interactive"] as const) {
      for (const heedsAbort of [true, false]) {
        test(`${way}, in ${mode} mode${heedsAbort ? "" : ", from a start that no abort ends"}`, async () => {
          const { monad, id, go } = await prepare(newDir(), mode);
          const { manager, store, seen, vendor } = monad;
          vendor.heedsAbort = heedsAbort;
          const closing = manager.close(id);
          go();
          await closing;
          await settled(monad, id);
          expect(seen).toMatchObject({ running: 0, messages: 0, written: 0 });
          expect(kinds(monad, id).filter((kind) => kind === "closed" || kind.startsWith("permission"))).toEqual(["closed"]);
          expect(kinds(monad, id).at(-1)).toBe("closed");
          expect([store.get(id)?.status, manager.openQuestions(id), manager.activeBackends()]).toEqual(["closed", 0, []]);

          // Only a prompt of the computer opens it again, with a vendor of its own.
          const starts = seen.starts;
          vendor.starting = undefined;
          expect(() => manager.submit(id, { promptId: "p2", text: "write it", signed: true })).toThrow("is closed");
          expect(seen.starts).toBe(starts);
          void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "write it" }] }).catch(() => {});
          await until(() => seen.messages === 1, "the prompt of the computer");
          expect(seen.starts).toBe(starts + 1);
        });
      }
    }
  }

  test("has started in that very moment, sends it nothing", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, vendor, started } = monad;
    const { id } = await manager.create({ cwd: dir, mode: "fix", trust: "trusted" });
    vendor.die();
    const { go } = await sendTo(monad, id, "starting");
    // The manager heard of it first, but the turn has not gone on yet.
    const closing = started().then(() => manager.close(id));
    go();
    await closing;
    await settled(monad, id);
    expect(seen).toMatchObject({ running: 0, messages: 0 });
    expect(kinds(monad, id).slice(-3)).toEqual(["prompt", "turn_ended", "closed"]);
  });

  test("starts for a mode that needs it opened again, gets no other one, and says no reason of its own", async () => {
    for (const what of ["closing", "starting"] as const) {
      const dir = newDir();
      const monad = open(dir);
      const { manager, seen, store, vendor } = monad;
      const { id } = await manager.create({ cwd: dir, trust: "trusted" });
      vendor.reopens = true;
      const { passed, open: go } = gate();
      vendor[what] = passed;
      const switched = manager.setMode(id, "review").then(
        () => "switched",
        (error: Error) => error.message,
      );
      await until(() => (what === "closing" ? seen.closes === 1 : seen.starts === 2), "the switch");
      const closing = manager.close(id);
      go();
      await closing;
      expect(await switched).toBe("the session was closed before the switch of its mode had ended");
      expect(seen).toMatchObject({ starts: what === "closing" ? 1 : 2, running: 0 });
      expect([kinds(monad, id), store.get(id)?.status, store.get(id)?.mode]).toEqual([["session_created", "closed"], "closed", "interactive"]);
    }
  });

  test("starts for the first time, is not created", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, vendor } = monad;
    vendor.starting = gate().passed; // It would never end by itself.
    const { id } = manager.createRecord({ cwd: dir, trust: "trusted" });
    const created = manager.activate(id).catch((error: unknown) => error);
    await until(() => seen.starts === 1, "the start");
    await manager.close(id);
    expect(await created).toMatchObject({ code: "session_closed" });
    expect([seen.running, kinds(monad, id)]).toEqual([0, ["session_created", "error", "closed"]]);

    // Before its vendor starts, a session for fix mode looks at the project.
    const early = manager.createRecord({ cwd: dir, mode: "fix", trust: "trusted" }).id;
    const never = manager.activate(early).catch((error: unknown) => error);
    await manager.close(early);
    expect(await never).toMatchObject({ code: "session_closed" });
    expect([seen.starts, kinds(monad, early)]).toEqual([1, ["closed"]]);
  });

  test("starts for a message, but closed by another monadd, sends it nothing", async () => {
    const dir = newDir();
    const first = open(dir, { pid: 1001 });
    const { id } = await first.manager.create({ cwd: dir, mode: "fix", trust: "trusted" });
    first.vendor.die();
    const { go } = await sendTo(first, id, "starting");
    await open(dir, { pid: 1002 }).manager.close(id);
    go();
    await until(() => !first.manager.inTurn(id), "the end of the turn");
    expect([first.seen.messages, first.store.get(id)?.status]).toEqual([0, "closed"]);
  });
});

describe("the close of a session", () => {
  test("ends only once a vendor on its way out has exited", async () => {
    for (const why of ["idle", "reopen"]) {
      const dir = newDir();
      const { manager, seen, vendor } = open(dir, { idleEndMs: why === "idle" ? 20 : 0 });
      const { passed, open: exit } = gate();
      vendor.closing = passed;
      const { id } = await manager.create({ cwd: dir, trust: "trusted" });
      if (why === "reopen") {
        vendor.reopens = true;
        manager.submit(id, { promptId: "p1", text: "write it", signed: true });
      }
      await until(() => seen.closes === 1, "its end");
      let over = false;
      const closing = manager.close(id).then(() => {
        over = true;
      });
      await Bun.sleep(20);
      expect([why, over, manager.isClosing(id), seen.running]).toEqual([why, false, true, 1]);
      exit();
      await closing;
      expect([why, seen.running, seen.starts]).toEqual([why, 0, 1]);
    }
  });

  test("lets no prompt of the computer to a vendor that still starts", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, vendor } = monad;
    const { passed, open: go } = gate();
    vendor.starting = passed;
    vendor.heedsAbort = false;
    const { id } = manager.createRecord({ cwd: dir, trust: "trusted" });
    const created = manager.activate(id).catch(() => {});
    await until(() => seen.starts === 1, "the start");
    const closing = manager.close(id);
    const late = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "write it" }] }).catch((error: unknown) => error);
    go();
    await Promise.all([created, closing]);
    expect(await late).toMatchObject({ code: "session_closed" });
    expect([seen.messages, seen.running, kinds(monad, id).at(-1)]).toEqual([0, 0, "closed"]);
  });

  test("does not wait for ever for a start that no abort ends, and closes what comes of it", async () => {
    const dir = newDir();
    const monad = open(dir, { shutdownStartWaitMs: 50 });
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: dir, mode: "fix", trust: "trusted" });
    vendor.die();
    vendor.heedsAbort = false;
    const { go } = await sendTo(monad, id, "starting");
    const log = quiet();
    await manager.close(id);
    expect(log).toEqual([expect.stringContaining(`50 ms into the close of session ${id}`)]);
    go();
    await until(() => seen.closes === 2, "the end of the late vendor"); // The one that died was closed before.
    await Bun.sleep(20);
    expect(seen).toMatchObject({ starts: 2, running: 0, messages: 0 });
    expect(kinds(monad, id).slice(-3)).toEqual(["prompt", "turn_ended", "closed"]);
  });
});

/**
 * A start that no abort ends can outlast its session's close, and the computer can open the session again before it
 * ends. What is left of the closed one then does nothing to the one that came after it.
 */
describe("a session that is opened again after its close gave up on a start", () => {
  /** What waits for the vendor that hangs. */
  type Leaves = (monad: Open, id: string) => unknown;
  const message: Leaves = ({ manager, vendor }, id) => {
    vendor.die();
    manager.submit(id, { promptId: "p1", text: "write it", signed: true });
  };
  const create: Leaves = ({ manager }, id) => void manager.activate(id).catch(() => {});

  /** A session of which something waits for a vendor that hangs, and how that start ends at last. */
  async function hangs(leaves: Leaves, mode: SessionMode = "interactive") {
    const dir = newDir();
    quiet();
    const monad = open(dir, { shutdownStartWaitMs: 100 });
    const { manager, vendor, seen } = monad;
    const { id } = manager.createRecord({ cwd: dir, mode, trust: "trusted" });
    if (leaves !== create) {
      await manager.activate(id);
    }
    vendor.heedsAbort = false;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    vendor.starting = promise;
    const before = seen.starts;
    leaves(monad, id);
    await until(() => seen.starts > before, "the start");
    vendor.starting = undefined; // The next one starts at once.
    const start = monad.started();
    const end = async (how: "comes" | "fails") => {
      how === "comes" ? resolve() : reject(new Error("the vendor did not start"));
      await start.catch(() => {});
      await Bun.sleep(20);
    };
    return { monad, id, end };
  }

  /** A prompt of the computer, whose vendor then waits for an answer. */
  async function openAgain({ manager, seen }: Open, id: string) {
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "write it" }] });
    turn.catch(() => {});
    await until(() => seen.messages === 1 && manager.openQuestions(id) === 1, "the question of the new vendor");
    return { turn };
  }
  const now = (monad: Open, id: string) => {
    const { manager, store } = monad;
    return { status: store.get(id)?.status, questions: manager.openQuestions(id), vendors: manager.activeBackends().length, kinds: kinds(monad, id) };
  };

  test("is not closed by a second close that began before", async () => {
    const { monad, id, end } = await hangs(message);
    const { manager, seen } = monad;
    const first = manager.close(id);
    await Bun.sleep(50);
    const second = manager.close(id);
    await first;
    await openAgain(monad, id);
    const asks = now(monad, id);
    expect(asks).toMatchObject({ status: "waiting_for_permission", questions: 1, vendors: 1 });
    await second;
    await Bun.sleep(100);
    expect(now(monad, id)).toEqual(asks);
    expect(asks.kinds.filter((kind) => kind === "closed")).toHaveLength(1);
    await end("comes");
    await manager.shutdown();
    expect(seen.running).toBe(0);
  });

  for (const [what, leaves] of Object.entries({ "a message": message, "its creation": create })) {
    for (const how of ["comes", "fails"] as const) {
      test(`keeps its log and its status when the vendor that ${what} waited for ${how}`, async () => {
        const { monad, id, end } = await hangs(leaves);
        const { manager, seen } = monad;
        await manager.close(id);
        const { turn } = await openAgain(monad, id);
        const asks = now(monad, id);
        expect(asks).toMatchObject({ status: "waiting_for_permission", questions: 1, vendors: 1 });
        await end(how);
        expect(now(monad, id)).toEqual(asks);
        expect(seen).toMatchObject({ running: 1, messages: 1 });
        const [question] = manager.questions();
        expect(manager.answerQuestion(question?.key ?? "", "allow", { kind: "computer" })).toMatchObject({ state: "accepted" });
        expect(await turn).toEqual({ stopReason: "end_turn" });
        expect([seen.written, monad.store.get(id)?.status]).toEqual([1, "idle"]);
      });
    }
  }

  // The gate is asked again once a vendor has started for a phone's message, because its folder can be another one by then.
  test("judges no message of the closed one, and holds nothing for it, when its vendor comes", async () => {
    const { monad, id, end } = await hangs(message);
    const { manager } = monad;
    const judged: string[] = [];
    manager.gateQueue((_record, { promptId }) => {
      judged.push(promptId);
      return "hold";
    });
    await manager.close(id);
    await openAgain(monad, id);
    manager.submit(id, { promptId: "p2", text: "then this", signed: true });
    const asks = [now(monad, id), manager.queue(id)];
    await end("comes");
    expect([judged, now(monad, id), manager.queue(id)]).toEqual([[], ...asks]);
  });

  test("gets no message back that a phone could not write to the closed one any more", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    const { passed, open: exit } = gate();
    manager.gateQueue(() => {
      vendor.closing = passed; // The vendor that started for the message goes again, and takes its time.
      return "hold";
    });
    vendor.die();
    manager.submit(id, { promptId: "p1", text: "write it", signed: true });
    await until(() => seen.closes === 2, "the end of that vendor");
    let over = false;
    const closing = manager.close(id).then(() => {
      over = true;
    });
    await Bun.sleep(20);
    expect([over, seen.running]).toEqual([false, 1]);
    exit();
    await closing;
    expect(kinds(monad, id)).toEqual(["session_created", "prompt", "error", "closed"]);
    await openAgain(monad, id);
    expect([seen.messages, manager.queue(id), kinds(monad, id).slice(4)]).toEqual([1, { held: false, prompts: [] }, ["prompt", "permission_requested"]]);
  });

  test.each(["in place", "with its vendor opened again"])("takes no mode that the closed one was asked for, %s", async (how) => {
    const { monad, id, end } = await hangs(message);
    const { manager, vendor, seen, store } = monad;
    const switched = manager.setMode(id, "fix").catch((error: unknown) => error);
    await manager.close(id);
    const { turn } = await openAgain(monad, id);
    const asks = now(monad, id);
    vendor.reopens = how !== "in place";
    await end("comes");
    expect(await switched).toMatchObject({ code: "session_closed" });
    expect([now(monad, id), store.get(id)?.mode, seen.running]).toEqual([asks, "interactive", 1]);
    manager.answerQuestion(manager.questions()[0]?.key ?? "", "allow", { kind: "computer" });
    expect(await turn).toEqual({ stopReason: "end_turn" });
  });

  // Whoever is told that a switch failed must not find the other mode there afterwards, least of all that of a fix.
  test.each([["interactive", "fix"], ["fix", "review"]] as const)("is in the mode from before a switch that had not ended: %s, not %s", async (before, asked) => {
    let switched: Promise<unknown> = Promise.resolve();
    const switches: Leaves = ({ manager, vendor }, id) => {
      vendor.reopens = true;
      switched = manager.setMode(id, asked).catch((error: unknown) => error);
    };
    const { monad, id, end } = await hangs(switches, before);
    const { manager, seen, store } = monad;
    expect(store.get(id)?.mode).toBe(asked);
    await manager.close(id);
    expect(store.get(id)?.mode).toBe(before);
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "read it" }] }).catch(() => {});
    await until(() => seen.messages === 1, "the new vendor");
    // The old switch hangs still, and is not in the way of another one.
    expect((await manager.setMode(id, "review")).mode).toBe("review");
    await end("comes");
    expect(await switched).toMatchObject({ code: "session_closed" });
    expect([store.get(id)?.mode, seen.running]).toEqual(["review", 1]);
  });

  test("has no question that the vendor of the closed one asked on its way out", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, vendor } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    const { passed, open: exit } = gate();
    vendor.closing = passed;
    const closing = manager.close(id);
    await until(() => seen.closes === 1, "the end of the vendor");
    const answer = seen.hooks[0]?.requestPermission({ sessionId: id, toolCall: { toolCallId: "late" }, options: [] });
    expect(manager.openQuestions(id)).toBe(1);
    exit();
    await closing;
    expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
    expect([manager.openQuestions(id), kinds(monad, id).at(-1)]).toEqual([0, "closed"]);
  });

  /** What a vendor can tell the manager at any time. A hook without a line here fails the test: say what it does then. */
  const HOOKS: { [name in keyof Required<BackendHooks>]: ((hooks: BackendHooks, id: string) => unknown) | "only reads" } = {
    onUpdate: (hooks, id) => hooks.onUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } } }),
    requestPermission: (hooks, id) => hooks.requestPermission({ sessionId: id, toolCall: { toolCallId: "late" }, options: [] }),
    setAgentSessionId: (hooks) => hooks.setAgentSessionId("late"),
    onError: (hooks) => hooks.onError({ message: "late" }),
    onVendorModeChange: (hooks) => hooks.onVendorModeChange("auto"),
    onNoJudgement: (hooks) => hooks.onNoJudgement?.(),
    isNext: "only reads",
    replayLog: "only reads",
    replayTurns: "only reads",
    withAttachments: "only reads",
    lastVendorMode: "only reads",
    wordsFollow: "only reads",
    hearsRecord: "only reads",
    nothingAsks: "only reads",
    noteOffer: (hooks) => hooks.noteOffer?.({ models: [{ id: "late", name: "Late" }] }),
  };
  test("hears nothing from the vendor of the closed one, whatever it calls", async () => {
    const dir = newDir();
    const monad = open(dir);
    const { manager, seen, store } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted" });
    await manager.close(id);
    const hooks = seen.hooks[0] as BackendHooks;
    const all = () => [store.replay(id), store.get(id), store.writing.catalog(id), store.writing.catalog("claude-acp"), manager.openQuestions(id), manager.activeBackends()];
    const say = async () => {
      expect(Object.keys(hooks).sort()).toEqual(Object.keys(HOOKS).sort());
      for (const [name, call] of Object.entries(HOOKS)) {
        const before = all();
        for (let time = 0; call !== "only reads" && time < 6; time += 1) {
          const answer = await call(hooks, id);
          expect([name, answer]).toEqual([name, name === "requestPermission" ? { outcome: { outcome: "cancelled" } } : undefined]);
          await Bun.sleep(1);
        }
        expect([name, ...all()]).toEqual([name, ...before]);
      }
    };
    await say();
    const { turn } = await openAgain(monad, id);
    await say();
    manager.answerQuestion(manager.questions()[0]?.key ?? "", "allow", { kind: "computer" });
    expect(await turn).toEqual({ stopReason: "end_turn" });
  });
});

/** A trusted session with a base takes the commands of a fix from the package.json there, which git gives. */
describe.skipIf(process.platform === "win32")("a switch to fix whose git hangs", () => {
  async function slowGit(hanging: "config" | "show" = "config") {
    const dir = newDir();
    const git = (...args: string[]) => {
      const { stdout, exitCode } = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir });
      expect(exitCode).toBe(0);
      return stdout.toString().trim();
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
    git("init", "-q");
    git("add", "package.json");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const real = Bun.which("git");
    // It ends with its folder, so none of it outlives the test.
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${hanging} "*)\n  echo $$ > "${dir}/asked"\n  while [ -e "${dir}/asked" ] && [ ! -e "${dir}/go" ]; do sleep 0.02; done;;\nesac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    closers.push(() => {
      process.env.PATH = path;
      writeFileSync(join(dir, "go"), "");
    });
    const pid = () => (existsSync(join(dir, "asked")) ? Number(readFileSync(join(dir, "asked"), "utf8")) : 0);
    const hangs = () => {
      try {
        return pid() > 0 && process.kill(pid(), 0);
      } catch {
        return false;
      }
    };
    return { dir, base, asked: () => pid() > 0, hangs, go: () => writeFileSync(join(dir, "go"), "") };
  }

  test.each(["config", "show"] as const)("does nothing to the session that is opened after the close (git %s)", async (hanging) => {
    const { dir, base, asked, hangs, go } = await slowGit(hanging);
    const monad = open(dir);
    const { manager, seen, store } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted", base });
    const switched = manager.setMode(id, "fix").catch((error: unknown) => error);
    await until(asked, "git");
    const from = Date.now();
    await manager.close(id);
    // It does not wait for git, which is ended. Its vendor process ran all the time.
    expect(await switched).toMatchObject({ code: "session_closed", message: "the session was closed before the switch of its mode had ended" });
    await until(() => !hangs(), "the end of that git");
    expect(Date.now() - from).toBeLessThan(5000); // Not at the ten seconds that git has for its config anyway.
    void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "write it" }] }).catch(() => {});
    await until(() => seen.messages === 1, "the new vendor");
    go();
    await Bun.sleep(200);
    expect([store.get(id)?.mode, store.get(id)?.execAllowlist, manager.openQuestions(id)]).toEqual(["interactive", undefined, 1]);
  });

  // The vendor runs, so the switch ends in the middle of whatever turn began before it.
  test("sends no message meanwhile that has no signature", async () => {
    const { dir, base, asked, go } = await slowGit();
    const monad = open(dir);
    const { manager, seen, store } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted", base });
    const switched = manager.setMode(id, "fix");
    await until(asked, "git");
    expect(store.get(id)?.mode).toBe("interactive");
    expect(manager.submit(id, { promptId: "p1", text: "write it" })).toEqual({ state: "started" });
    await until(() => !manager.inTurn(id) || seen.messages > 0, "the end of its turn");
    expect([seen.messages, manager.queue(id)]).toMatchObject([0, { held: true, prompts: [{ promptId: "p1" }] }]);
    go();
    expect((await switched).mode).toBe("fix");
    expect(seen).toMatchObject({ starts: 1, running: 1, messages: 0 });
  });

  test("gives the message back that it held, when git answers too late", async () => {
    const { dir, base, asked } = await slowGit();
    const monad = open(dir);
    const { manager, seen, store } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted", base });
    const limit = new AbortController();
    const limits = spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
    closers.push(() => limits.mockRestore());
    const switched = manager.setMode(id, "fix").catch((error: Error) => error.message);
    await until(asked, "git");
    manager.submit(id, { promptId: "p1", text: "write it" });
    await until(() => !manager.inTurn(id), "the end of its turn");
    expect([seen.messages, manager.queue(id)]).toMatchObject([0, { held: true, prompts: [{ promptId: "p1" }] }]);
    limit.abort();
    expect(await switched).toContain("git did not answer within 10 seconds");
    await until(() => seen.messages === 1, "the message");
    expect([store.get(id)?.mode, seen.starts, manager.queue(id)]).toEqual(["interactive", 1, { held: false, prompts: [] }]);
  });

  // No kill ends a git that waits for a network drive that is gone.
  test.each([true, false])("ends at its limit with nothing changed, and works once git answers (a kill ends that git: %p)", async (ends) => {
    const { dir, base, asked, hangs, go } = await slowGit();
    const monad = open(dir);
    const { manager, store } = monad;
    const { id } = await manager.create({ cwd: dir, trust: "trusted", base });
    // The ten seconds are over once git hangs.
    const limits = spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const limit = new AbortController();
      until(asked, "git").then(() => limit.abort());
      return limit.signal;
    });
    closers.push(() => limits.mockRestore());
    const kills = ends ? undefined : spyOn(ChildProcess.prototype, "kill").mockImplementation(() => true);
    closers.push(() => kills?.mockRestore());
    const from = Date.now();
    expect(await manager.setMode(id, "fix").catch((error: Error) => error.message)).toContain("git did not answer within 10 seconds");
    expect(limits.mock.calls).toEqual([[10_000]]);
    limits.mockRestore();
    kills?.mockRestore();
    ends && (await until(() => !hangs(), "the end of that git"));
    expect(Date.now() - from).toBeLessThan(5000);
    expect(hangs()).toBe(!ends);
    expect(store.get(id)).toMatchObject({ mode: "interactive" });
    expect(store.get(id)?.execAllowlist).toBeUndefined(); // An empty list would hold for good.
    go();
    const again = open(dir);
    expect((await again.manager.setMode(id, "fix")).execAllowlist).toContain("bun run test");
  });
});
