import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import type { DaemonInfo } from "@aaroncx/protocol";
import type { Subprocess } from "bun";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { DAEMON_MAIN, waitFor } from "./helpers.ts";

/** What a real monadd makes at its start of a session that is left running, by what monadd.json says. */

let home: string;
let proc: Subprocess<"ignore", "ignore", "ignore"> | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-start-recovery-"));
});
afterEach(async () => {
  proc?.kill("SIGKILL");
  await proc?.exited;
  await removeDir(home);
});

/** A session that a monadd of before the locks left running, with a message waiting: only the pid names its runner. */
function leftRunning(pid: number): string {
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const manager = new SessionManager({ store, createBackend: () => { throw new Error("no backend here"); } });
  const { id } = manager.createRecord({ cwd: home });
  store.writing.enqueue(id, { promptId: "waiting", text: "later", deviceId: "device" });
  store.close();
  const db = new Database(join(home, "monad.db"));
  db.query("UPDATE sessions SET status = 'running', runner_pid = ? WHERE id = ?").run(pid, id);
  db.close();
  return id;
}

function read(id: string) {
  const db = new Database(join(home, "monad.db"), { readonly: true });
  try {
    return db.query<{ status: string; held: number | null }, [string]>("SELECT status, queue_held AS held FROM sessions WHERE id = ?").get(id);
  } finally {
    db.close();
  }
}

/** Not bootDaemon, which removes monadd.json first. */
async function start(): Promise<void> {
  const started = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--app-port", "0"], {
    env: { ...process.env, MONAD_HOME: home, MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} --version` },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  proc = started;
  await waitFor(() => {
    try {
      return (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).pid === started.pid;
    } catch {
      return false;
    }
  }, "monadd to write monadd.json");
}

async function deadPid(): Promise<number> {
  const ended = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
  await ended.exited;
  return ended.pid;
}

test.each([
  ["that is empty", ""],
  ["cut in half", '{"port": 7'],
  ["without a pid", '{"port": 7}'],
])("a monadd.json %s leaves each session to its own runner's pid, and every process alone", async (_what, content) => {
  const gone = leftRunning(await deadPid());
  const live = leftRunning(process.pid);
  const procs = join(home, "scratch", gone, "procs.json");
  mkdirSync(join(home, "scratch", gone), { recursive: true });
  writeFileSync(procs, "[]");
  writeFileSync(join(home, "monadd.json"), content);
  await start();
  expect(read(gone)).toEqual({ status: "idle", held: 1 });
  expect(read(live)).toEqual({ status: "running", held: null });
  expect(existsSync(procs)).toBe(true); // Nobody knows whose commands these are.
}, 30_000);

test("a monadd.json that names a live process leaves a session without a lock for a later start", async () => {
  const gone = leftRunning(await deadPid());
  writeFileSync(join(home, "monadd.json"), JSON.stringify({ port: 7, pid: process.pid, startedAt: "" }));
  await start();
  expect(read(gone)).toEqual({ status: "running", held: null });
}, 30_000);
