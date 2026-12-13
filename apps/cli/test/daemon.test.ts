import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { pidAlive, resolveDaemonCommand, startDaemon, stopDaemon } from "../src/daemon.ts";

/**
 * `monad daemon stop` (stopDaemon) asks over POST /v1/shutdown on every OS
 * and signals only a daemon that is there but not answering, because on
 * Windows the signal is TerminateProcess and a recorded pid can belong to
 * an unrelated process by now. The pids here are real processes the test
 * spawned, never the test runner, so a wrong signal shows up as a dead
 * child instead of a dead test run.
 */

const TOKEN = "a".repeat(64);
const savedHome = process.env.MONAD_HOME;
let home: string;
const children: Subprocess[] = [];
const servers: Array<HttpServer | NetServer> = [];
const sockets: Socket[] = [];
let daemonPid: number | undefined;

/** A bun child that stays alive for `ms` (default: until killed). */
function spawnChild(ms?: number): Subprocess {
  const code = ms === undefined ? "setInterval(()=>{},1000)" : `setTimeout(()=>{},${ms})`;
  const child = Bun.spawn([process.execPath, "-e", code], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  return child;
}

function writeDiscovery(port: number, pid: number): void {
  writeFileSync(
    join(home, "monadd.json"),
    `${JSON.stringify({ port, pid, startedAt: new Date().toISOString() })}\n`,
  );
  writeFileSync(join(home, "monadd.pid"), `${pid}\n`);
  writeFileSync(join(home, "token"), `${TOKEN}\n`);
}

function discoveryFilesExist(): { info: boolean; pid: boolean } {
  return {
    info: existsSync(join(home, "monadd.json")),
    pid: existsSync(join(home, "monadd.pid")),
  };
}

async function listen(server: HttpServer | NetServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as { port: number }).port;
}

/** A port nothing listens on: bound once, then released. */
async function closedPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-stop-"));
  process.env.MONAD_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) {
    Reflect.deleteProperty(process.env, "MONAD_HOME");
  } else {
    process.env.MONAD_HOME = savedHome;
  }
  if (daemonPid !== undefined && pidAlive(daemonPid)) {
    process.kill(daemonPid, "SIGKILL");
  }
  daemonPid = undefined;
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const server of servers.splice(0)) {
    server.close();
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
  }
  // The daemon's log file can stay open for a moment after a kill on
  // Windows; retry the removal briefly.
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(home, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt >= 50) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

describe("stopDaemon", () => {
  test(
    "asks a running monadd to shut down over POST /v1/shutdown",
    async () => {
      const handle = await startDaemon(0);
      daemonPid = handle.info.pid;
      expect(await stopDaemon()).toEqual({ outcome: "stopped" });
      expect(pidAlive(handle.info.pid)).toBe(false);
      expect(discoveryFilesExist()).toEqual({ info: false, pid: false });
      // The daemon's own log names the route, so the graceful path ran and
      // no signal was involved.
      expect(readFileSync(join(home, "monadd.log"), "utf8")).toContain(
        "monadd: POST /v1/shutdown received, shutting down",
      );
    },
    30_000,
  );

  test(
    "falls back to the signal when the endpoint accepts and never answers, then cleans up",
    async () => {
      const child = spawnChild();
      const port = await listen(
        createNetServer((socket) => {
          sockets.push(socket);
        }),
      );
      writeDiscovery(port, child.pid);
      const result = await stopDaemon({ requestTimeoutMs: 300, exitTimeoutMs: 10_000 });
      expect(result).toEqual({
        outcome: "forced",
        pid: child.pid,
        reason: "POST /v1/shutdown got no answer within 0.3s",
      });
      await child.exited;
      expect(pidAlive(child.pid)).toBe(false);
      expect(discoveryFilesExist()).toEqual({ info: false, pid: false });
    },
    20_000,
  );

  test(
    "never signals a daemon that refuses the token",
    async () => {
      const child = spawnChild();
      const seen: Array<{ method?: string; url?: string; authorization?: string }> = [];
      const port = await listen(
        createHttpServer((req, res) => {
          seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
        }),
      );
      writeDiscovery(port, child.pid);
      await expect(stopDaemon({ exitTimeoutMs: 1_000 })).rejects.toThrow(
        /answered HTTP 401 to the token in .* so it was not stopped or signalled/,
      );
      expect(seen).toEqual([
        { method: "POST", url: "/v1/shutdown", authorization: `Bearer ${TOKEN}` },
      ]);
      // Give a wrongly sent signal time to land before checking.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      expect(pidAlive(child.pid)).toBe(true);
      expect(discoveryFilesExist()).toEqual({ info: true, pid: true });
    },
    20_000,
  );

  test(
    "never signals a live pid when nothing listens on the recorded port",
    async () => {
      const child = spawnChild();
      writeDiscovery(await closedPort(), child.pid);
      let message = "";
      try {
        await stopDaemon({ refusedGraceMs: 300 });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(`yet its pid ${child.pid} is alive`);
      expect(message).toContain("it was not signalled and no file was removed");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      expect(pidAlive(child.pid)).toBe(true);
      expect(discoveryFilesExist()).toEqual({ info: true, pid: true });
    },
    20_000,
  );

  test(
    "reports stopped when the pid behind a refused port exits within the grace",
    async () => {
      // A daemon already on its way out: its listener is closed, its
      // process ends a moment later.
      const child = spawnChild(1_500);
      writeDiscovery(await closedPort(), child.pid);
      expect(await stopDaemon({ refusedGraceMs: 15_000 })).toEqual({ outcome: "stopped" });
      expect(discoveryFilesExist()).toEqual({ info: false, pid: false });
    },
    30_000,
  );

  test(
    "never signals the pid behind a listener that answers with another HTTP status",
    async () => {
      // An older monadd without the route answers 404, but so does any
      // other server that took the port, and nothing proves the recorded
      // pid is the listener. An answer is not "not answering".
      for (const status of [404, 500]) {
        const child = spawnChild();
        const port = await listen(
          createHttpServer((_req, res) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "nope" }));
          }),
        );
        writeDiscovery(port, child.pid);
        let message = "";
        try {
          await stopDaemon({ exitTimeoutMs: 1_000 });
        } catch (error) {
          message = (error as Error).message;
        }
        expect([status, message]).toEqual([
          status,
          expect.stringContaining(`answered HTTP ${status} to POST /v1/shutdown`),
        ]);
        expect(message).toContain(`pid ${child.pid} was not signalled and no file was removed`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect([status, child.exitCode, pidAlive(child.pid)]).toEqual([status, null, true]);
        expect(discoveryFilesExist()).toEqual({ info: true, pid: true });
      }
    },
    20_000,
  );

  test(
    "does not follow a redirect off the daemon's port",
    async () => {
      const child = spawnChild();
      const elsewhere: string[] = [];
      const sinkPort = await listen(
        createHttpServer((req, res) => {
          elsewhere.push(`${req.method} ${req.url}`);
          res.writeHead(200);
          res.end("{}");
        }),
      );
      const port = await listen(
        createHttpServer((_req, res) => {
          res.writeHead(307, { location: `http://127.0.0.1:${sinkPort}/collect` });
          res.end();
        }),
      );
      writeDiscovery(port, child.pid);
      await expect(stopDaemon({ exitTimeoutMs: 1_000 })).rejects.toThrow(
        /answered HTTP 307 to POST \/v1\/shutdown/,
      );
      expect(elsewhere).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      expect(discoveryFilesExist()).toEqual({ info: true, pid: true });
    },
    20_000,
  );

  test("a dead pid with its files left behind: removes them and reports not running", async () => {
    const child = spawnChild(0);
    await child.exited;
    writeDiscovery(await closedPort(), child.pid);
    expect(await stopDaemon()).toEqual({ outcome: "not_running" });
    expect(discoveryFilesExist()).toEqual({ info: false, pid: false });
  });

  test("leaves the files of a daemon started after the one it stops", async () => {
    const child = spawnChild(0);
    await child.exited;
    writeDiscovery(await closedPort(), child.pid);
    // monadd.pid already names a newer daemon.
    writeFileSync(join(home, "monadd.pid"), `${child.pid + 1}\n`);
    expect(await stopDaemon()).toEqual({ outcome: "not_running" });
    expect(discoveryFilesExist()).toEqual({ info: false, pid: true });
  });
});

describe("resolveDaemonCommand", () => {
  test("finds monadd.exe next to a compiled monad.exe on Windows", () => {
    writeFileSync(join(home, "monadd.exe"), "");
    expect(
      resolveDaemonCommand({ platform: "win32", execPath: join(home, "monad.exe"), env: {} }),
    ).toEqual([join(home, "monadd.exe")]);
  });

  test("on Windows an extensionless monadd is not the compiled daemon", () => {
    writeFileSync(join(home, "monadd"), "");
    const command = resolveDaemonCommand({
      platform: "win32",
      execPath: join(home, "monad.exe"),
      env: {},
    });
    expect(command[0]).not.toBe(join(home, "monadd"));
    // The development fallback: this checkout's daemon entry.
    expect(command[1]).toEndWith("main.ts");
  });

  test("finds the extensionless monadd next to monad elsewhere", () => {
    writeFileSync(join(home, "monadd"), "");
    writeFileSync(join(home, "monadd.exe"), "");
    expect(
      resolveDaemonCommand({ platform: "linux", execPath: join(home, "monad"), env: {} }),
    ).toEqual([join(home, "monadd")]);
  });

  test("MONAD_DAEMON_BIN wins on every OS", () => {
    writeFileSync(join(home, "monadd.exe"), "");
    expect(
      resolveDaemonCommand({
        platform: "win32",
        execPath: join(home, "monad.exe"),
        env: { MONAD_DAEMON_BIN: "bun daemon.ts" },
      }),
    ).toEqual(["bun", "daemon.ts"]);
  });
});
