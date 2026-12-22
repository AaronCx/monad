import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { AcpClientBackend, CLAUDE_HARNESS, createClaudeBackend } from "../src/index.ts";

/**
 * Review finding G-2 against real vendor processes. monadd exits as soon as
 * SessionManager.shutdown resolves, so a vendor still running then outlives
 * the daemon, with its working directory open (which Windows will not
 * remove). packages/engine/test/session-shutdown.test.ts covers the same
 * stops, and the bound on waiting for a start, with fake backends.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

/** Run in reverse order of registration, after every test. */
const cleanups: Array<() => Promise<void> | void> = [];
/** The vendors of the running test, while watchVendors watches them. */
let watching: (() => Subprocess[]) | undefined;

afterEach(async () => {
  // A failed test must not leave a vendor running, nor its cwd in use. They
  // go first, so that no cleanup waits on one.
  for (const vendor of watching?.() ?? []) {
    if (running([vendor]) > 0) {
      vendor.kill("SIGKILL");
    }
    await vendor.exited;
  }
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-vendor-shutdown-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Returns every fake vendor process spawned from now on, in spawn order. */
function watchVendors(): () => Subprocess[] {
  const spawn = spyOn(Bun, "spawn");
  const vendors = (): Subprocess[] =>
    spawn.mock.calls.flatMap((call, index) => {
      const argv: unknown = call[0];
      return Array.isArray(argv) && argv[1] === FIXTURE
        ? [spawn.mock.results[index]?.value as unknown as Subprocess]
        : [];
    });
  watching = vendors;
  cleanups.push(() => {
    spawn.mockRestore();
    watching = undefined;
  });
  return vendors;
}

function running(vendors: Subprocess[]): number {
  return vendors.filter((vendor) => vendor.exitCode === null && vendor.signalCode === null).length;
}

function managerOver(store: SessionStore, ...flags: string[]): SessionManager {
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE, ...flags] }),
  });
  cleanups.push(() => manager.shutdown());
  return manager;
}

function memoryStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  return store;
}

/** The methods of the vendor sessions the fake agent opened in `cwd`, in order. */
function opened(cwd: string): string[] {
  const path = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { method: string }).method);
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting until ${what}`);
    }
    await Bun.sleep(5);
  }
}

describe("a vendor start shutdown has already aborted", () => {
  test("spawns no vendor", async () => {
    const vendors = watchVendors();
    const abort = new AbortController();
    abort.abort(new Error("monad is shutting down"));
    const started = await AcpClientBackend.start({
      harness: CLAUDE_HARNESS,
      command: [process.execPath, FIXTURE],
      cwd: process.cwd(),
      monadSessionId: "monad-session",
      hooks: {
        onUpdate() {},
        requestPermission: () => Promise.reject(new Error("not asked")),
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
      env: process.env,
      sessionMeta: {},
      signal: abort.signal,
    }).then(
      async (backend) => {
        await backend.close();
        return "started";
      },
      (error: Error) => error.message,
    );
    expect(started).toBe("monad is shutting down");
    expect(vendors()).toEqual([]);
  });
});

describe("a daemon shutdown resolves with no vendor process left running", () => {
  test("one still starting", async () => {
    const cwd = tempDir();
    const vendors = watchVendors();
    const manager = managerOver(memoryStore(), "--hold=initialize:500");
    const created = manager.create({ cwd, trust: "trusted" }).catch(() => undefined);
    await until(() => vendors().length === 1, "the vendor is spawned");

    await manager.shutdown();
    expect(running(vendors())).toBe(0);
    await created;
    expect(vendors()).toHaveLength(1);
  }, 20_000);

  test("one that never answers initialize, without waiting out the bound", async () => {
    const cwd = tempDir();
    const vendors = watchVendors();
    const manager = managerOver(memoryStore(), "--hold=initialize");
    const created = manager.create({ cwd, trust: "trusted" }).then(
      () => "created",
      (error: Error) => error.message,
    );
    await until(() => vendors().length === 1, "the vendor is spawned");

    const before = performance.now();
    await manager.shutdown();
    expect(performance.now() - before).toBeLessThan(5_000);
    expect(running(vendors())).toBe(0);
    expect(await created).toBe("ACP connection closed");
  }, 20_000);

  test("one restoring its vendor session, without logging that the context was lost", async () => {
    const cwd = tempDir();
    const vendors = watchVendors();
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, trust: "trusted" });
    const vendorSessionId = store.get(record.id)?.agentSessionId;
    expect(vendorSessionId).toBeDefined();
    await first.shutdown();

    const second = managerOver(store, "--hold=session/load");
    const turn = second
      .prompt(record.id, { sessionId: record.id, prompt: [{ type: "text", text: "after restart" }] })
      .then(
        () => "answered",
        (error: Error) => error.message,
      );
    await until(() => opened(cwd).includes("session/load"), "the vendor is restoring");

    await second.shutdown();
    expect(running(vendors())).toBe(0);
    expect(vendors()).toHaveLength(2);
    expect(await turn).toBe("ACP connection closed");
    // Nothing says the context was lost, and the record still names the
    // vendor session the next start restores.
    const errors = store
      .replay(record.id)
      .filter((event) => event.kind === "error")
      .map((event) => (event.payload as { message: string }).message);
    expect(errors).toEqual(["ACP connection closed"]);
    expect(store.get(record.id)?.agentSessionId).toBe(vendorSessionId as string);
  }, 20_000);

  test("one a mode switch is stopping, and none started after it", async () => {
    const cwd = tempDir();
    const vendors = watchVendors();
    const manager = managerOver(memoryStore(), "--ignore-sigterm");
    const record = await manager.create({ cwd, trust: "trusted" });
    // Shut down right after the first close begins, before monad can have
    // seen the vendor exit. A poll for the stop could miss all of it on
    // Windows, where nothing ignores the kill.
    const close = AcpClientBackend.prototype.close;
    let stopping: Promise<void> | undefined;
    const closes = spyOn(AcpClientBackend.prototype, "close").mockImplementation(function (
      this: AcpClientBackend,
    ) {
      stopping ??= Promise.resolve().then(() => manager.shutdown());
      return close.call(this);
    });
    cleanups.push(() => closes.mockRestore());
    // Interactive to fix opens the vendor session again: the switch drops
    // this vendor, and starts another once it has stopped. This one ignores
    // SIGTERM, so it runs until the SIGKILL 3 s later (POSIX).
    const switched = manager.setMode(record.id, "fix").then(
      () => "switched",
      (error: Error) => error.message,
    );
    await until(() => stopping !== undefined, "the switch is stopping the vendor");

    await stopping;
    expect(running(vendors())).toBe(0);
    expect(await switched).toContain("monad is shutting down");
    expect(vendors()).toHaveLength(1);
  }, 20_000);
});
