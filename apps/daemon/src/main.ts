import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  daemonInfoPath,
  daemonPidPath,
  deriveMountToken,
  ensureAuthToken,
  monadStateDir,
  SessionManager,
  SessionStore,
} from "@aaroncx/engine";
import { createAcpHttpServer } from "@aaroncx/engine/transport";
import { createBackendFactory, createClaudeBackend } from "@aaroncx/backends";
import { createNativeBackend, httpChecksCaller, reapNativeLeftovers } from "@aaroncx/backends/native";
import type { DaemonInfo } from "@aaroncx/protocol";
import { createDaemonAgentFactory } from "./acp-agent.ts";
import { createControlHandler } from "./control.ts";
import { createMcpRoute, isMcpMountPath } from "./mcp.ts";

const VERSION = "0.1.0";

interface Flags {
  port: number;
  db?: string;
  foreground: boolean;
}

function usage(): string {
  return [
    "monadd: the monad daemon. Serves ACP on /acp and the control API on /v1/*.",
    "",
    "Usage: monadd [--port N] [--db PATH] [--foreground]",
    "",
    "  --port N       TCP port on 127.0.0.1 (default 7331; 0 picks a free port)",
    "  --db PATH      SQLite database path (default $MONAD_HOME/monad.db)",
    "  --foreground   run in the foreground (monadd always does; the flag is",
    "                 accepted so supervisors can pass it explicitly)",
    "  --version      print the version and exit",
    "",
    "State lives under $MONAD_HOME (default ~/.monad): monad.db, token,",
    "monadd.pid, monadd.json, logs/, scratch/.",
  ].join("\n");
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { port: 7331, foreground: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--port": {
        const value = argv[++i];
        const port = Number(value);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          console.error(`monadd: invalid --port ${value ?? "(missing)"}`);
          process.exit(2);
        }
        flags.port = port;
        break;
      }
      case "--db": {
        const value = argv[++i];
        if (!value) {
          console.error("monadd: --db needs a path");
          process.exit(2);
        }
        flags.db = value;
        break;
      }
      case "--foreground":
        flags.foreground = true;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        console.error(`monadd: unknown flag ${arg}\n\n${usage()}`);
        process.exit(2);
    }
  }
  return flags;
}

if (process.argv.includes("--version")) {
  console.log(`monadd ${VERSION}`);
  process.exit(0);
}

// A CLI command inside a sandbox container would start monadd with that container's environment.
if (process.env.MONAD_SANDBOX !== undefined) {
  console.error(
    "monadd: refusing to start: MONAD_SANDBOX is set. The sandbox policy runs only inside monad exec, never through the daemon.",
  );
  process.exit(2);
}

const flags = parseFlags(process.argv.slice(2));

const stateDir = monadStateDir();
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const logDir = join(stateDir, "logs");
mkdirSync(logDir, { recursive: true, mode: 0o700 });

const token = ensureAuthToken(join(stateDir, "token"));
const store = new SessionStore({ dbPath: flags.db ?? join(stateDir, "monad.db") });
// The bound port is only known after listen(); backends start later (first
// session/new at the earliest), so the checksMcp thunk is safe by then.
const bound: { port?: number } = {};
// A backend gets a per-session mount token, never the daemon token
// (decision record 0009). Deriving it here keeps the daemon token out of
// the backend package entirely.
const checksMcp = (sessionId: string) =>
  bound.port === undefined
    ? undefined
    : { port: bound.port, mountToken: deriveMountToken(token, sessionId) };
const scratchRoot = join(stateDir, "scratch");
const manager = new SessionManager({
  store,
  createBackend: createBackendFactory({
    // MONAD_BACKEND_CMD (read per backend start) overrides the vendor command
    // for tests; CLAUDE_AGENT_LOGS makes the adapter log under $MONAD_HOME.
    claude: createClaudeBackend({ logDir, checksMcp }),
    native: createNativeBackend({
      scratchRoot,
      shellEnv: "minimal",
      backgroundOnClose: "kill",
      idBaseUrl: "loopback-or-configured",
      checks: ({ id }) => {
        const mount = checksMcp(id);
        return mount && httpChecksCaller({ ...mount, sessionId: id });
      },
    }),
  }),
});

const startedAt = new Date();
// A client that dies without an HTTP DELETE (SIGKILL, network drop) is
// detected by the transport's SSE liveness reaper and torn down through the
// SDK's DELETE path, so held permission requests fall through to the policy
// waiting path exactly like a graceful disconnect. MONAD_SSE_GRACE_MS
// shortens the reconnect grace window in tests.
const sseGraceEnv = Number(process.env.MONAD_SSE_GRACE_MS ?? "");
// Non-ACP paths: /mcp/<sessionId> first (per-session checks MCP mounts,
// which authenticate themselves against that session's mount token and
// refuse the daemon token), then the authenticated /v1/* control API.
const mcpRoute = createMcpRoute({ manager, daemonToken: token });
const controlHandler = createControlHandler({
  manager,
  version: VERSION,
  startedAt,
  // POST /v1/shutdown. Requests only arrive after listen(), by which time
  // everything shutdown() reads below is initialized.
  requestShutdown: (reason) => {
    void shutdown(reason);
  },
});
const server = createAcpHttpServer(createDaemonAgentFactory({ manager, version: VERSION }), {
  authToken: token,
  // The mount route does its own bearer check; the blanket daemon-token
  // check must not run in front of it (decision record 0009).
  selfAuthenticated: isMcpMountPath,
  fallback: (req, res) => {
    if (mcpRoute(req, res)) {
      return;
    }
    controlHandler(req, res);
  },
  ...(Number.isFinite(sseGraceEnv) && sseGraceEnv > 0 ? { sseGraceMs: sseGraceEnv } : {}),
  onConnectionDead: (connectionId) => {
    console.log(`monadd: client connection ${connectionId} vanished without DELETE; reaped`);
  },
});

// Loopback only in M1; exposing the daemon beyond 127.0.0.1 is a later,
// deliberate decision, not a flag.
const { port } = await server.listen(flags.port, "127.0.0.1");
bound.port = port;
/** Whether the monadd that last wrote monadd.json still runs: one that crashed left the file behind. */
function anotherMonaddServes(): boolean {
  try {
    const { pid } = JSON.parse(readFileSync(daemonInfoPath(), "utf8")) as DaemonInfo;
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
// Only now, and not beside a monadd on another port: a second one must not stop what the first one's sessions run.
if (!anotherMonaddServes()) {
  reapNativeLeftovers(scratchRoot);
}

const infoPath = daemonInfoPath();
const pidPath = daemonPidPath();
const info: DaemonInfo = { port, pid: process.pid, startedAt: startedAt.toISOString() };
writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });

console.log(`monadd ${VERSION} listening on http://127.0.0.1:${port} (state: ${stateDir})`);

let shuttingDown = false;

/**
 * The daemon's one graceful shutdown, whatever asked for it: POST
 * /v1/shutdown on every OS, SIGTERM or SIGINT on POSIX. On Windows a signal
 * sent with process.kill is TerminateProcess, which never reaches a handler,
 * so `monad daemon stop` asks over HTTP first (apps/cli/src/daemon.ts).
 */
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`monadd: ${reason} received, shutting down`);
  try {
    // Cancel in-flight turns (this also resolves held permission requests
    // with a cancelled outcome) before closing backends.
    for (const record of manager.list()) {
      if (record.status === "running" || record.status === "waiting_for_permission") {
        await manager.cancel(record.id).catch(() => {});
      }
    }
    await manager.shutdown().catch(() => {});
    await server.close().catch(() => {});
    store.close();
  } finally {
    rmSync(infoPath, { force: true });
    rmSync(pidPath, { force: true });
  }
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
// Survive the spawning terminal going away; the CLI starts monadd detached.
process.on("SIGHUP", () => {});
