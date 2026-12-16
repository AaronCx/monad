import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import {
  type BackendHooks,
  type SessionBackend,
  SessionManager,
  type SessionManagerOptions,
} from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * SessionManager.shutdown, which monadd awaits right before it exits, must
 * not resolve while a vendor process monad started can still be running.
 * Review finding G-2: it closed only the backends already in a session, so a
 * backend still starting, and one dropBackend was still stopping, outlived
 * it. packages/backends/test/vendor-shutdown.test.ts runs the same stops
 * against real vendor processes.
 */

let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    store.close();
  }
  stores = [];
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A backend whose vendor can be slow to exit, and that reopens for review. */
class StoppableBackend implements SessionBackend {
  readonly hooks: BackendHooks;
  closeCalls = 0;
  /** True once close() has resolved: the vendor process has exited. */
  exited = false;
  /** When set, close() resolves only once this does. */
  exit?: Deferred<void>;

  constructor(hooks: BackendHooks) {
    this.hooks = hooks;
  }

  prompt(_params: PromptRequest): Promise<PromptResponse> {
    return Promise.resolve({ stopReason: "end_turn" });
  }

  async cancel(): Promise<void> {}

  async close(): Promise<void> {
    this.closeCalls += 1;
    await this.exit?.promise;
    this.exited = true;
  }

  needsReopenFor(mode: string): boolean {
    return mode === "review";
  }
}

function makeManager(
  createBackend: SessionManagerOptions["createBackend"],
  options: Partial<SessionManagerOptions> = {},
): { store: SessionStore; manager: SessionManager } {
  const store = new SessionStore({ dbPath: ":memory:" });
  stores.push(store);
  return { store, manager: new SessionManager({ store, createBackend, ...options }) };
}

/** Whether `promise` has settled, without waiting for it. */
function settled(promise: Promise<unknown>): () => boolean {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return () => done;
}

describe("daemon shutdown stops every backend monad started", () => {
  test("a backend still starting has its start aborted, and is waited for and closed", async () => {
    const started = deferred<SessionBackend>();
    const starts: Array<{ hooks: BackendHooks; signal: AbortSignal }> = [];
    const { manager } = makeManager((_record, hooks, signal) => {
      starts.push({ hooks, signal });
      return started.promise;
    });
    const created = manager.create({ cwd: "/tmp/repo" }).then(
      () => "created",
      (error: Error) => error.message,
    );
    await Bun.sleep(1);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.signal.aborted).toBe(false);

    const stopping = manager.shutdown();
    const stopped = settled(stopping);
    expect(starts[0]!.signal.aborted).toBe(true);
    await Bun.sleep(5);
    expect(stopped()).toBe(false);

    // A factory that hands its backend back anyway still has it closed.
    const backend = new StoppableBackend(starts[0]!.hooks);
    started.resolve(backend);
    await stopping;
    expect(backend.exited).toBe(true);
    expect(await created).toBe("created");
    expect(manager.activeBackends()).toEqual([]);
  });

  test("a start that never ends holds shutdown no longer than its bound, and is closed if it ends later", async () => {
    const started = deferred<SessionBackend>();
    let hooks: BackendHooks | undefined;
    const { manager } = makeManager(
      (_record, startHooks) => {
        hooks = startHooks;
        return started.promise;
      },
      { shutdownStartWaitMs: 50 },
    );
    const created = manager.create({ cwd: "/tmp/repo" }).catch(() => undefined);
    await Bun.sleep(1);

    const log = spyOn(console, "error").mockImplementation(() => {});
    let waited: number;
    try {
      const before = performance.now();
      await manager.shutdown();
      waited = performance.now() - before;
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringContaining("was still starting 50 ms into shutdown"),
      ]);
    } finally {
      log.mockRestore();
    }
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(2_000);

    const backend = new StoppableBackend(hooks!);
    started.resolve(backend);
    await created;
    await Bun.sleep(5);
    expect(backend.exited).toBe(true);
  });

  test("a backend dropBackend is still stopping is waited for, and no other starts after it", async () => {
    const backends: StoppableBackend[] = [];
    const { store, manager } = makeManager((_record, hooks) => {
      const backend = new StoppableBackend(hooks);
      backends.push(backend);
      return backend;
    });
    const record = await manager.create({ cwd: "/tmp/repo", trust: "trusted" });
    const first = backends[0]!;
    first.exit = deferred<void>();

    // A switch that opens the vendor session again drops the backend, then
    // starts another once the first has stopped.
    const switched = manager.setMode(record.id, "review").then(
      () => "switched",
      (error: Error) => error.message,
    );
    await Bun.sleep(1);
    expect(first.closeCalls).toBe(1);
    expect(manager.activeBackends()).toEqual([]);

    const stopping = manager.shutdown();
    const stopped = settled(stopping);
    await Bun.sleep(5);
    expect(stopped()).toBe(false);

    first.exit.resolve();
    await stopping;
    expect(first.exited).toBe(true);
    expect(await switched).toContain("monad is shutting down");
    expect(backends).toHaveLength(1);
    expect(store.replay(record.id).some((event) => event.kind === "error")).toBe(true);
  });

  test("no backend starts once shutdown has begun", async () => {
    let starts = 0;
    const { manager } = makeManager((_record, hooks) => {
      starts += 1;
      return new StoppableBackend(hooks);
    });
    const record = manager.createRecord({ cwd: "/tmp/repo" });
    await manager.shutdown();

    const turn = await manager
      .prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "hello" }] })
      .then(
        () => "answered",
        (error: Error) => error.message,
      );
    expect(turn).toContain("monad is shutting down");
    expect(starts).toBe(0);
  });
});
