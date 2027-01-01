import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import {
  type ClientConnection,
  client,
  methods,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { createHttpStream } from "@aaroncx/engine/transport";

/** The real monadd, run from source under the bun that runs the tests. */
export const DAEMON_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Puts the clock of this process ahead, which is that of a monadd and of a phone in it too. No timer comes earlier for that: who waits
 * for a time has to look at the clock again.
 */
export function clockAhead(): { by(ms: number): void; restore(): void } {
  const now = Date.now;
  let ahead = 0;
  Date.now = () => now() + ahead;
  return {
    by: (ms) => {
      ahead += ms;
    },
    restore: () => {
      Date.now = now;
    },
  };
}

export function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Each is given once: whoever has it need not listen there yet. */
const ownPorts = new Set<number>();
/**
 * A port of loopback where nobody listens, for a program that goes away and comes back to it. It is below those that a system gives by
 * itself, which begin at 32768 on Linux and at 49152 on macOS and Windows: such a one can have somebody else by then.
 */
export function ownPort(): number {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (ownPorts.has(port)) {
      continue;
    }
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      ownPorts.add(port);
      return port;
    } catch {
      // Somebody has it.
    }
  }
}

/** Ends what a test left running. A process can also end by itself, between a look at it and the signal. */
export function endLeft(pids: Iterable<number>): void {
  for (const pid of new Set(pids)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (alive(pid)) {
        throw error;
      }
    }
  }
}

export interface DaemonAddress {
  port: number;
  token: string;
}

export interface TestDaemon extends DaemonAddress {
  home: string;
  proc: Subprocess<"ignore", "pipe", "pipe">;
}

/**
 * Starts monadd on a free port over the state directory `home`. Its vendor command is one that ends at once,
 * unless `env` names another: no test may reach the real vendor and the login of whoever runs it. `args` go
 * after the defaults (a test of the app listener passes --app-port 0).
 */
export async function bootDaemon(
  home: string,
  env: Record<string, string> = {},
  args: string[] = [],
): Promise<TestDaemon> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const info = join(home, "monadd.json");
  rmSync(info, { force: true });
  const proc = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--foreground", ...args], {
    // Short SSE liveness grace window, so a client that dies is noticed fast.
    env: {
      ...process.env,
      // A review reads the user's own settings of the vendor: none of this machine's here.
      HOME: home,
      USERPROFILE: home,
      MONAD_HOME: home,
      MONAD_SSE_GRACE_MS: "250",
      MONAD_BACKEND_CMD: `${process.execPath} --version`,
      // Where nothing listens: no test asks the Ollama of whoever runs it.
      MONAD_OLLAMA_PORT: "1",
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let port = 0;
  await waitFor(() => {
    try {
      port = (JSON.parse(readFileSync(info, "utf8")) as { port: number }).port; // It can exist and still be empty.
    } catch {}
    return port > 0 || proc.exitCode !== null;
  }, "monadd to write monadd.json");
  if (proc.exitCode !== null) {
    throw new Error(`monadd exited with ${proc.exitCode}: ${await new Response(proc.stderr).text()}`);
  }
  return { home, proc, port, token: readFileSync(join(home, "token"), "utf8").trim() };
}

/**
 * Has monadd end by itself, which waits for its vendors, on every system. The vendors of one that is killed still write
 * into HOME as its folder is removed, and so make it again.
 */
export async function endDaemon({ port, token, proc }: TestDaemon): Promise<void> {
  if (proc.exitCode === null) {
    await fetch(`http://127.0.0.1:${port}/v1/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(() => proc.kill("SIGKILL"));
  }
  await proc.exited;
}

/** One request to the control API, and its JSON answer. */
export async function control<T>(daemon: DaemonAddress, path: string, method = "GET"): Promise<T> {
  const headers = { Authorization: `Bearer ${daemon.token}` };
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method, headers });
  return (await response.json()) as T;
}

export interface TestClient {
  connection: ClientConnection;
  updates: SessionNotification[];
  errors: Array<Record<string, unknown>>;
  /** What monadd said of who says yes in a session. */
  permissions: Array<Record<string, unknown>>;
  permissionAnswer?: RequestPermissionResponse | Promise<RequestPermissionResponse>;
  /** Never answer: the request stays open until the connection dies. */
  holdPermissions?: boolean;
  permissionRequests: RequestPermissionRequest[];
  /** What monadd said of questions that somebody else settled, and the calls of those whose request it cancelled. */
  settled: Array<Record<string, unknown>>;
  withdrawn: string[];
}

/** One connection per client over the HTTP transport, exactly like the CLI. */
export function connectClient(
  { port, token }: DaemonAddress,
  name: string,
  permissionAnswer?: TestClient["permissionAnswer"],
): TestClient {
  const updates: SessionNotification[] = [];
  const errors: Array<Record<string, unknown>> = [];
  const permissions: Array<Record<string, unknown>> = [];
  const permissionRequests: RequestPermissionRequest[] = [];
  const settled: Array<Record<string, unknown>> = [];
  const withdrawn: string[] = [];
  const holder: TestClient = { updates, errors, permissions, permissionRequests, settled, withdrawn, permissionAnswer } as TestClient;
  const stream = createHttpStream(`http://127.0.0.1:${port}/acp`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  holder.connection = client({ name })
    .onNotification(methods.client.session.update, (ctx) => {
      updates.push(ctx.params);
    })
    .onNotification("_monad.sh/error", (params: unknown) => params as Record<string, unknown>, (ctx) => {
      errors.push(ctx.params);
    })
    .onNotification("_monad.sh/permissions_changed", (params: unknown) => params as Record<string, unknown>, (ctx) => {
      permissions.push(ctx.params);
    })
    .onNotification("_monad.sh/question_settled", (params: unknown) => params as Record<string, unknown>, (ctx) => {
      settled.push(ctx.params);
    })
    .onRequest(methods.client.session.requestPermission, (ctx) => {
      permissionRequests.push(ctx.params);
      ctx.signal.addEventListener("abort", () => withdrawn.push(ctx.params.toolCall.toolCallId));
      if (holder.holdPermissions) {
        return new Promise<RequestPermissionResponse>(() => {});
      }
      if (!holder.permissionAnswer) {
        throw new Error(`client ${name} has no permission answer`);
      }
      return holder.permissionAnswer;
    })
    .connect(stream);
  return holder;
}

export async function initialize(c: TestClient) {
  return await c.connection.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });
}

export function updateKinds(c: TestClient): string[] {
  return c.updates.map((u) => u.update.sessionUpdate);
}
