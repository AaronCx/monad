import { lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  appConfigPath,
  type BackendFactory,
  containmentOf,
  daemonInfoPath,
  daemonPidPath,
  deriveClaudeDoorToken,
  deriveMountToken,
  ensureAuthToken,
  isPicked,
  MixedSessionError,
  MixedSessions,
  monadStateDir,
  Projects,
  replaceOwnFile,
  resolvePhysicalPath,
  SessionManager,
  SessionStore,
  SessionStoreModeError,
} from "@aaroncx/engine";
import { createAcpHttpServer } from "@aaroncx/engine/transport";
import {
  CODEX_GATE_ENV,
  claudeCanDecide,
  codexLooks,
  codexUnavailable,
  createBackendFactory,
  createCodexBackend,
  createClaudeBackend,
  createClaudeLocalBackend,
  createOpencodeBackend,
  HARNESSES,
  lookAtHarness,
  OPENCODE_GATE_ENV,
  OPENCODE_PROVIDERS,
  opencodeLooks,
  opencodeUnavailable,
  otherAddress,
  runCodexGate,
  runOpencodeGate,
} from "@aaroncx/backends";
import {
  createClaudeDoor,
  createMixedResolver,
  createNativeBackend,
  httpChecksCaller,
  isListening,
  keysOut,
  lookAtServer,
  nativeSetup,
  providersNotes,
  reapNativeLeftovers,
} from "@aaroncx/backends/native";
import { APP_DEFAULT_PORT, type DaemonInfo, modelInId, parseBackendId } from "@aaroncx/protocol";
import { createDaemonAgentFactory } from "./acp-agent.ts";
import { AppDoor } from "./app/door.ts";
import { createAppMixedRoutes } from "./app/mixed.ts";
import { createAppControlRoute } from "./app/master.ts";
import { APP_TEST_ENV, APP_TEST_HOME_PORT_ENV, appTestMode, isDefaultStateDir, testHomePort } from "./app/test-mode.ts";
import { bunIsTooOld, OLDEST_BUN } from "./bun-version.ts";
import { createClaudeDoorRoute, doorChats, isClaudeDoorPath } from "./claude-door.ts";
import { createControlHandler } from "./control.ts";
import { type GatedKind, Harnesses, inOwnLoop, providerNow, receiverOf, unlisted } from "./harnesses.ts";
import { createMcpRoute, isMcpMountPath } from "./mcp.ts";
import { inUse, NextList } from "./next.ts";
import { createProjectControlRoute } from "./project-control.ts";

const VERSION = "0.1.0";

interface Flags {
  port: number;
  appPort: number;
  db?: string;
  foreground: boolean;
}

function usage(): string {
  return [
    "monadd: the monad daemon. Serves ACP on /acp and the control API on /v1/*.",
    "",
    "Usage: monadd [--port N] [--app-port N] [--db PATH] [--foreground]",
    "",
    "  --port N       TCP port on 127.0.0.1 (default 7331; 0 picks a free port)",
    "  --app-port N   TCP port on 127.0.0.1 of the app listener, which runs only while",
    `                 a pairing is open or a device is paired (default ${APP_DEFAULT_PORT}; 0 picks one)`,
    "  --db PATH      SQLite database path (default $MONAD_HOME/monad.db)",
    "  --foreground   run in the foreground (monadd always does; the flag is",
    "                 accepted so supervisors can pass it explicitly)",
    "  --version      print the version and exit",
    "",
    "State lives under $MONAD_HOME (default ~/.monad): monad.db, token, app.json,",
    "monadd.pid, monadd.json, logs/, scratch/.",
  ].join("\n");
}

function parsePort(flag: string, value: string | undefined): number {
  const port = Number(value);
  if (value === undefined || value.trim() === "" || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`monadd: invalid ${flag} ${value ?? "(missing)"}`);
    process.exit(2);
  }
  return port;
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { port: 7331, appPort: APP_DEFAULT_PORT, foreground: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--port":
        flags.port = parsePort(arg, argv[++i]);
        break;
      case "--app-port":
        flags.appPort = parsePort(arg, argv[++i]);
        break;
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

// codex-acp started this program in Codex's place: it is monad's gate then, and no daemon (decision record 0019).
const gateFile = process.env[CODEX_GATE_ENV];
if (gateFile !== undefined) {
  await runCodexGate(gateFile, process.argv.slice(2));
}
// opencode started it in place of a shell (decision record 0021).
const gateAddress = process.env[OPENCODE_GATE_ENV];
if (gateAddress !== undefined) {
  await runOpencodeGate(gateAddress, process.argv.slice(2));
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

// Before anything is written, and before either listener: both open only below. Bun.version is that of the Bun inside a
// compiled monadd, or of the one that runs this file.
if (bunIsTooOld(Bun.version)) {
  console.error(
    `monadd: refusing to start: this monadd runs on Bun ${Bun.version}, and the HTTP server of a Bun older than ${OLDEST_BUN} is not safe to use, so install Bun ${OLDEST_BUN} or later and build monad again with it (bun run build).`,
  );
  process.exit(2);
}

const stateDir = monadStateDir();
// The app listener's test mode opens it to software keys and requests without Tailscale's headers: never in
// the state directory where a real monadd keeps its real devices (decision record 0014).
const testMode = appTestMode();
if (testMode && isDefaultStateDir(stateDir)) {
  console.error(
    `monadd: refusing to start: ${APP_TEST_ENV}=1 is for tests, and needs a MONAD_HOME of its own, never ~/.monad.`,
  );
  process.exit(2);
}
const homePort = testMode ? testHomePort() : undefined;
if (testMode && homePort === undefined) {
  console.error(`monadd: refusing to start: ${APP_TEST_HOME_PORT_ENV} is not a port.`);
  process.exit(2);
}
if (testMode) {
  console.error(
    `monadd: ${APP_TEST_ENV}=1: TEST MODE. The app listener accepts its loopback Host, requests without Tailscale's headers and software keys. Never run a monadd that serves a real phone like this.`,
  );
}
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const logDir = join(stateDir, "logs");
mkdirSync(logDir, { recursive: true, mode: 0o700 });

const dbPath = flags.db ?? join(stateDir, "monad.db");
const mixedDir = join(stateDir, "mixed-models");
const mixedDbPath = join(mixedDir, "sessions.db");
// SQLite can truncate or remove its sidecars. Reserve their names even before the first mixed turn.
function overlapsMixedDatabase(): boolean {
  if (dbPath === ":memory:") return false;
  const primary = statSync(dbPath, { throwIfNoEntry: false });
  if (!primary && lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  const reserved = resolvePhysicalPath(resolve(mixedDbPath)) ?? resolve(mixedDbPath);
  // SQLite follows a directory link before "..". Never drop those components before checking the parent.
  const parent = statSync(dirname(dbPath), { throwIfNoEntry: false });
  const folder = statSync(mixedDir, { throwIfNoEntry: false });
  const sameFolder = parent && folder && parent.dev === folder.dev && parent.ino === folder.ino;
  const location = resolvePhysicalPath(dbPath, { base: process.cwd() });
  // If neither the parent nor the full path can be resolved, keep the reserved names off limits.
  const checkName = sameFolder || (!parent && !location);
  const inMixedDir = join(dirname(reserved), basename(dbPath));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (location && containmentOf(reserved + suffix, location) !== "outside") return true;
    if (checkName && containmentOf(reserved + suffix, inMixedDir) !== "outside") return true;
    const other = statSync(mixedDbPath + suffix, { throwIfNoEntry: false });
    if (primary && other && primary.dev === other.dev && primary.ino === other.ino) return true;
  }
  return false;
}
if (overlapsMixedDatabase()) {
  console.error("monadd: the mixed session database cannot be used as the primary database");
  process.exit(2);
}
const token = ensureAuthToken(join(stateDir, "token"));
let store: SessionStore;
try {
  store = new SessionStore({ dbPath, runnerRoot: stateDir });
} catch (error) {
  if (!(error instanceof SessionStoreModeError)) throw error;
  console.error(`monadd: ${error.message}`);
  process.exit(2);
}
// The bound port is only known after listen(); backends start later (first
// session/new at the earliest), so the checksMcp thunk is safe by then.
const bound: { port?: number } = {};
// A backend gets a per-session mount token, never the daemon token
// (decision record 0009). Deriving it here keeps the daemon token out of
// the backend package entirely. A session in a folder that a phone picked has no
// checks tool: checks run the folder's own commands, and nobody said whose they are
// (decision record 0014, "Folders of an area").
const checksMcp = (sessionId: string) =>
  bound.port === undefined || isPicked(store.writing.origin(sessionId)?.kind)
    ? undefined
    : { port: bound.port, mountToken: deriveMountToken(token, sessionId) };
const scratchRoot = join(stateDir, "scratch");
// Only in test mode, which no real state directory has: a server on this computer in the place of the account's and the
// model's, and Codex also where it is not available yet, which is how it gets there (decision record 0020).
const thisKind = [`${process.platform}-${process.arch}`];
const codexTestServer = testMode ? process.env.MONAD_CODEX_TEST_SERVER : undefined;
const codexTest = codexTestServer === undefined ? {} : { testServer: codexTestServer, passedOn: thisKind };
// The same for opencode (decision record 0021): the server is in the place of every provider, and whatever else opencode asks for
// goes to a proxy that lets nothing out. A computer's settings for everybody are not the test's.
const opencodeTestServer = testMode ? process.env.MONAD_OPENCODE_TEST_SERVER : undefined;
const opencodeTest = opencodeTestServer === undefined ? {} : { passedOn: thisKind, machine: [], proxy: process.env.MONAD_OPENCODE_TEST_PROXY ?? "http://127.0.0.1:9" };
const testProvider = { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: opencodeTestServer ?? "", apiKey: "made-up" } };
// These are not there for a session, as with a plan that does not have them. A look does not know that.
const testOff = Object.fromEntries((process.env.MONAD_OPENCODE_TEST_OFF ?? "").split(" ").map((model) => [model, { disabled: true }]));
const testProviders = opencodeTestServer === undefined ? undefined : Object.fromEntries(OPENCODE_PROVIDERS.map((name) => [name, { ...testProvider, ...(name === "github-copilot" ? { models: testOff } : {}) }]));
// And for Claude Code: what MONAD_BACKEND_CMD starts is the pinned one with a server of the test's, or stands in for that, so what it says
// of who is signed in counts as that of monad's own.
const claudeRow = testMode && process.env.MONAD_CLAUDE_TEST === "1" ? { ...HARNESSES["claude-acp"], commandEnv: undefined } : HARNESSES["claude-acp"];
/** A session that does not start says that something changed since the last look at its harness. */
const noticed =
  (kind: GatedKind, start: BackendFactory): BackendFactory =>
  async (...session) => {
    try {
      return await start(...session);
    } catch (error) {
      harnesses.sessionFailed(kind);
      throw error;
    }
  };
const lookAtOpencode = opencodeLooks(opencodeTest);
/** The same for both ways to run Claude Code. */
const claudeOptions = {
  logDir,
  startedByPhone: (id: string) => store.writing.startedByPhone(id),
  copiedFrom: (id: string) => store.writing.copiedFrom(id),
  isChat: (id: string) => store.writing.origin(id)?.kind === "chat",
};
const computer = () => ({ machine: door.machineName(), secret: token });
/** Who gets a chat on this backend now. */
const receiver = (backend: string) => receiverOf(backend, process.env, computer());
// The folders a phone may write to: registered over the master listener only (/v1/projects).
const projects = new Projects(store);
/** The AIs that go on where another one reached its limit. */
const nextAis: NextList = new NextList({
  store,
  projects,
  harnesses: () => harnesses,
  provider: (backend) => providerNow(backend, process.env, computer()),
  opencode: () => lookAtOpencode.receivers(),
  otherAddress: () => otherAddress(),
  clean: keysOut(process.env),
  computer,
  dbPath,
});
// MONAD_IDLE_END_MS shortens the 30 minutes after which an idle vendor process ends, for tests (decision record 0014).
const idleEndEnv = Number(process.env.MONAD_IDLE_END_MS ?? "");
const manager: SessionManager = new SessionManager({
  store,
  ...(Number.isFinite(idleEndEnv) && idleEndEnv > 0 ? { idleEndMs: idleEndEnv } : {}),
  createBackend: createBackendFactory({
    // MONAD_BACKEND_CMD (read per backend start) overrides the vendor command
    // for tests; CLAUDE_AGENT_LOGS makes the adapter log under $MONAD_HOME.
    claude: createClaudeBackend({
      ...claudeOptions,
      checksMcp,
      commandEnvFile: join(stateDir, "claude-command-env.sh"),
      endsAtLimit: () => store.next.list().length > 0,
    }),
    claudeLocal: createClaudeLocalBackend({
      ...claudeOptions,
      stateDir,
      localModel: async ({ id, backend }) => ({
        ...(await harnesses.forClaude(backend, computer())),
        model: modelInId(backend) as string,
        address: `http://127.0.0.1:${bound.port}/claude/${id}`,
        token: deriveClaudeDoorToken(token, id),
      }),
    }),
    codex: noticed("codex-acp", createCodexBackend(codexTest)),
    opencode: noticed("opencode-acp", createOpencodeBackend({ ...opencodeTest, testProviders, onTold: () => harnesses.offersOther("opencode-acp") })),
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
  receiverOf: receiver,
  next: nextAis,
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
// refuse the daemon token), /claude/<sessionId> in the same way (the local
// model of a session's Claude Code), then the authenticated /v1/* control API.
const mcpRoute = createMcpRoute({ manager, daemonToken: token });
const claudeDoor = createClaudeDoor();
const doorChat = doorChats(manager);
const claudeDoorRoute = createClaudeDoorRoute({
  daemonToken: token,
  chatOf(id) {
    const { backend = "", status } = manager.get(id) ?? {};
    const spec = parseBackendId(backend);
    if (spec?.kind !== "claude-local" || status === "closed") {
      return undefined;
    }
    const mark = receiver(backend)?.mark;
    return { backend: inOwnLoop(backend), isAgreed: mark !== undefined && mark === store.agreed(id).get(spec.provider) };
  },
  answer: (backend, body, signal, id) => claudeDoor(backend, body, signal, doorChat(id)),
});
const harnesses = new Harnesses({
  // In the state directory, which is no project: the vendor reads the settings of the folder it starts in.
  lookAtClaude: (signal) => lookAtHarness(claudeRow, { cwd: stateDir, signal }),
  otherAddress: () => otherAddress(),
  gated: {
    "codex-acp": { look: codexLooks({ cwd: stateDir, ...codexTest }), isHere: codexUnavailable(process.platform, process.arch, codexTest.passedOn) === undefined },
    "opencode-acp": {
      look: async (signal, again) => {
        const look = await lookAtOpencode(signal, again);
        if (look.models !== undefined) {
          // Its sessions say nothing of models, so this is what is known of them after the next start of monadd.
          store.writing.setCatalog("opencode-acp", { models: look.models });
        }
        return look;
      },
      isHere: opencodeUnavailable(process.platform, process.arch, opencodeTest.passedOn) === undefined,
    },
  },
  native: (found) => nativeSetup(process.env, [], found),
  isListening,
  lookAtServer: (baseURL, only) => lookAtServer(baseURL, { only }),
  used: () => inUse(store),
});
// The phone's door: a listener of its own with its own routes, on only while a pairing is open or a device
// is paired (decision record 0014). Its port goes into monadd.json while it listens.
const door = new AppDoor({
  dbPath,
  manager,
  store,
  projects,
  ...(process.env.MONAD_APP_MIXED === "1" && {
    mixed: {
      routes: createAppMixedRoutes(openMixed, () => mixedResolver.list()),
      revoke: (id: string) => mixed?.sessions.revokeDevice(id),
    },
  }),
  harnesses: (machine) => harnesses.list({ machine, secret: token }),
  unlisted: (ids, machine) => unlisted(ids, process.env, { machine, secret: token }),
  catchUp: () => harnesses.catchUp(),
  lookFor: (backend) => harnesses.lookFor(backend),
  next: nextAis,
  canDecide: () => claudeCanDecide(),
  otherAddress: () => otherAddress(),
  configPath: appConfigPath(),
  port: flags.appPort,
  testMode,
  // A test's door for the home network is in no network, and not where a real monadd has its own.
  ...(testMode && { homeHost: "127.0.0.1", homePort }),
  version: VERSION,
  onListening: (appPort) => {
    writeDaemonInfo(appPort);
    if (appPort !== undefined) {
      // Asked before the first phone does, whose answer does not wait for it.
      harnesses.list(computer());
    }
  },
});
const appControlRoute = createAppControlRoute(door, nextAis);
const projectRoute = createProjectControlRoute(projects, () => door.recheckPermissions());
// Opening mixed sessions is explicit. Even the private directory is created only on a mixed request.
let shuttingDown = false;
const mixedResolver = createMixedResolver(process.env);
let mixed: { store: SessionStore; sessions: MixedSessions } | undefined;
function openMixed(): MixedSessions {
  if (shuttingDown) {
    throw new MixedSessionError(503, "monadd is shutting down");
  }
  if (mixed) {
    return mixed.sessions;
  }
  mkdirSync(mixedDir, { recursive: true, mode: 0o700 });
  const info = lstatSync(mixedDir);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
    throw new MixedSessionError(503, "mixed sessions need a private state directory");
  }
  const file = lstatSync(mixedDbPath, { throwIfNoEntry: false });
  if ((file && !file.isFile()) || overlapsMixedDatabase()) {
    throw new MixedSessionError(503, "mixed sessions need a separate database");
  }
  let mixedStore: SessionStore | undefined;
  try {
    mixedStore = new SessionStore({ dbPath: mixedDbPath, mixed: true });
    const sessions = new MixedSessions(mixedStore, mixedResolver, { projects });
    sessions.recover();
    mixed = { store: mixedStore, sessions };
    return sessions;
  } catch (error) {
    mixedStore?.close();
    if (error instanceof SessionStoreModeError) throw new MixedSessionError(503, "mixed sessions need a separate database");
    throw error;
  }
}
const controlHandler = createControlHandler({
  manager,
  mixed: openMixed,
  mixedTurns: () => mixed?.sessions.turns ?? 0,
  mixedDestinations: mixedResolver.list,
  mixedUnavailable: mixedResolver.unavailable,
  harnesses: () => harnesses.look(computer()),
  askAgain: (id) => door.askAgain(id),
  version: VERSION,
  startedAt,
  // POST /v1/shutdown. Requests only arrive after listen(), by which time
  // everything shutdown() reads below is initialized.
  requestShutdown: (reason) => {
    void shutdown(reason);
  },
});
// A model that somebody mistyped is refused before there is a session, which would stand in the list of every phone.
const whyNotReady = async (backend: string, model?: string): Promise<string | undefined> =>
  (await harnesses.whyNotReady(backend)) ?? (backend === "opencode-acp" && model !== undefined ? lookAtOpencode.whyNotOn(model) : undefined);
const server = createAcpHttpServer(createDaemonAgentFactory({ manager, version: VERSION, whyNotReady }), {
  authToken: token,
  // These two do their own bearer check; the blanket daemon-token
  // check must not run in front of them (decision records 0009 and 0025).
  selfAuthenticated: (path) => isMcpMountPath(path) || isClaudeDoorPath(path),
  fallback: (req, res) => {
    if (mcpRoute(req, res) || claudeDoorRoute(req, res) || appControlRoute(req, res) || projectRoute(req, res)) {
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
const { port } = await server.listen(flags.port, "127.0.0.1").catch(async (error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") {
    throw error;
  }
  // Asked without the token, which is for nobody else: a monadd says who it is as it refuses.
  const says = await fetch(`http://127.0.0.1:${flags.port}/v1/status`, { redirect: "manual", signal: AbortSignal.timeout(3_000) }).catch(() => undefined);
  const isServed = otherMonadd() === "runs" && says?.headers.get("www-authenticate") === 'Bearer realm="monad"';
  console.error(`monadd: port ${flags.port} is taken${isServed ? ", and a monadd runs already" : ""}`);
  // launchd starts one again that ends with anything but 0. Beside another monadd none is needed.
  return process.exit(isServed ? 0 : 1);
});
bound.port = port;
/**
 * Whether the monadd that last wrote monadd.json still runs: one that crashed left the file behind. A file that
 * cannot be read names nobody ("unknown").
 */
function otherMonadd(): "none" | "runs" | "unknown" {
  let info: DaemonInfo;
  try {
    info = JSON.parse(readFileSync(daemonInfoPath(), "utf8")) as DaemonInfo;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unknown";
  }
  if (!Number.isSafeInteger(info?.pid) || info.pid <= 0) return "unknown";
  try {
    process.kill(info.pid, 0);
    return "runs";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "none" : "runs";
  }
}
// Only after binding. A live discovery pid, or none that can be read, still prevents all native process reaping. A
// live one need not be the old daemon, though: a particular session's lock can prove that its own runner stopped.
// Without a pid to go by, each session's own runner decides.
const other = otherMonadd();
if (other === "none") {
  reapNativeLeftovers(scratchRoot);
}
const recovered = manager.recoverStates(other === "runs");
if (recovered > 0) {
  console.log(`monadd: ${recovered} session(s) were left working by a monad that stopped; they are idle now`);
}

const infoPath = daemonInfoPath();
const pidPath = daemonPidPath();
/** monadd.json: where this monadd serves, with the app listener's port while it listens. */
function writeDaemonInfo(appPort: number | undefined): void {
  if (shuttingDown) {
    return;
  }
  const info: DaemonInfo = {
    port,
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    ...(appPort === undefined ? {} : { appPort }),
  };
  const text = `${JSON.stringify(info, null, 2)}\n`;
  try {
    // Rewritten while monadd runs, whenever the app listener starts or stops: a command line that read half of
    // it would think no monadd runs and start another.
    replaceOwnFile(infoPath, text);
  } catch {
    // Windows can refuse to replace a file that another process has open at that moment; in place beats stale.
    writeFileSync(infoPath, text, { mode: 0o600 });
  }
}
writeDaemonInfo(door.port);
writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });

console.log(`monadd ${VERSION} listening on http://127.0.0.1:${port} (state: ${stateDir})`);
for (const note of providersNotes(process.env)) {
  console.error(`monadd: ${note}`);
}
// Listens at once when a device is paired already; a port that is taken is logged, and monadd goes on.
await door.start();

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
    await Promise.all([manager.shutdown().catch(() => {}), harnesses.close()]);
    await mixed?.sessions.shutdown();
    await door.close().catch(() => {});
    await server.close().catch(() => {});
    mixed?.store.close();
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
