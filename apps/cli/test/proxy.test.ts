import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bootDaemon, control, type TestDaemon } from "../../daemon/test/helpers.ts";

/**
 * Bun hands a request to this machine to HTTP_PROXY as well, in the clear, unless NO_PROXY names the host, and
 * no request can opt out. Every request of the CLI to monadd carries the daemon token, which opens every session.
 * The proxy here is real: a listener that keeps what it receives.
 */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const fake = startFakeOpenAI();
const received: string[] = [];
let proxy: Bun.TCPSocketListener<undefined>;
let root: string;
let cwd: string;
let daemon: TestDaemon;
let sessionId = "";

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-proxy-")));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      // As a proxy does that cannot reach "its own" 127.0.0.1: it takes the request and closes.
      data(socket, data) {
        received.push(data.toString());
        socket.end();
      },
    },
  });
  daemon = await bootDaemon(join(root, "home"), { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  const run = await monad({ NO_PROXY: "127.0.0.1" }, "run", "--backend", fake.backend, "-p", "hello");
  sessionId = /session: (\S+)/.exec(run.stdout)?.[1] ?? "";
  expect(sessionId).not.toBe("");
}, 30_000);

afterAll(async () => {
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  proxy.stop(true);
  fake.stop();
  await removeDir(root);
}, 30_000);

beforeEach(() => {
  received.length = 0;
});

const REFUSED = /^monad: HTTP_PROXY is set, .*; add 127\.0\.0\.1 to NO_PROXY /;
const PROXY_VARIABLES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];

async function monad(variables: Record<string, string>, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env)) {
    if (PROXY_VARIABLES.includes(name) || PROXY_VARIABLES.includes(name.toUpperCase())) {
      delete env[name];
    }
  }
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd,
    // MONAD_DAEMON_BIN: a CLI that finds no monadd must not start one on the user's port.
    env: {
      ...env,
      // One spelling at a time: on Windows both name the same variable.
      [variables.http_proxy === undefined ? "HTTP_PROXY" : "http_proxy"]: `http://127.0.0.1:${proxy.port}`,
      MONAD_HOME: daemon.home,
      MONAD_DAEMON_BIN: `${process.execPath} --version`,
      ...variables,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

describe("with HTTP_PROXY set and NO_PROXY not", () => {
  const commands: [name: string, args: () => string[]][] = [
    ["daemon status", () => ["daemon", "status"]],
    ["daemon start", () => ["daemon", "start"]],
    ["ls", () => ["ls"]],
    ["run", () => ["run", "-p", "hello"]],
    ["attach", () => ["attach", sessionId, "-p", "hello"]],
    ["attach --mode", () => ["attach", sessionId, "--mode", "review"]],
    ["acp-stdio", () => ["acp-stdio"]],
    ["daemon stop", () => ["daemon", "stop"]],
  ];

  test.each(commands)("monad %s sends nothing to the proxy, and says what to set", async (_name, args) => {
    const { code, stderr } = await monad({}, ...args());
    expect(received).toEqual([]);
    expect([code, stderr]).toEqual([1, expect.stringMatching(REFUSED)]);
    // Still there, and still the same one: a proxy that does not answer is no reason to stop monadd by force.
    expect(daemon.proc.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(daemon.home, "monadd.json"), "utf8")).pid).toBe(daemon.proc.pid);
    expect(await control<object>(daemon, "/v1/status")).toHaveProperty("version");
  }, 60_000);

  test("http_proxy counts as well", async () => {
    const lower = { http_proxy: `http://127.0.0.1:${proxy.port}` };
    expect((await monad(lower, "ls")).stderr).toContain("add 127.0.0.1 to NO_PROXY");
    expect(received).toEqual([]);
  });

  test("starts no monadd that it could not talk to", async () => {
    const home = join(root, "no-daemon-yet");
    const { code, stderr } = await monad({ MONAD_HOME: home }, "ls");
    expect([code, stderr]).toEqual([1, expect.stringMatching(REFUSED)]);
    expect(existsSync(home)).toBe(false);
  });

  test("commands that need no monadd work as ever", async () => {
    expect((await monad({}, "--version")).code).toBe(0);
    expect((await monad({ MONAD_HOME: join(root, "none") }, "daemon", "status")).stdout).toContain("not running");
  });
});

test("with NO_PROXY naming 127.0.0.1, requests go to monadd directly", async () => {
  const { code, stdout } = await monad({ NO_PROXY: "example.org, 127.0.0.1" }, "ls");
  expect([code, stdout, received]).toEqual([0, expect.stringContaining(sessionId), []]);
});
