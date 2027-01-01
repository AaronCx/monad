import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findNode } from "@aaroncx/backends";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { ListHarnessesResponseSchema, MachineResponseSchema, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import { VENDOR } from "../../../packages/backends/test/fixtures/real-vendor.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { alive, bootDaemon, control, endDaemon, endLeft, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * The list of harnesses of a real monadd (decision record 0016): src/main.ts under bun with a MONAD_HOME of its own, the
 * fake ACP agent as its vendor, and a model server that is not there.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));

let root: string;
let home: string;
let daemon: TestDaemon | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-harnesses-")));
  home = join(root, "home");
});
afterEach(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  endLeft(asked().map(({ pid }) => pid));
  await removeDir(root);
});

const vendorLog = () => join(root, "vendor.jsonl");
/** What the vendor's processes were asked, in order. */
function asked(): Array<{ pid: number; method: string; cwd?: string }> {
  return existsSync(vendorLog())
    ? readFileSync(vendorLog(), "utf8")
        .split("\n")
        .slice(0, -1) // What has no line break yet is still being written.
        .map((line) => JSON.parse(line))
    : [];
}
async function boot(...vendor: string[]): Promise<TestDaemon> {
  const env = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: [process.execPath, ...vendor].join(" ") };
  daemon = await bootDaemon(home, env, ["--app-port", "0"]);
  return daemon;
}

async function pairedPhone({ port, token }: TestDaemon): Promise<TestPhone> {
  const post = (path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/v1/app/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // The first pairing makes app.json with the machine id; what `monad device expose` would do adds the address.
  expect((await post("pairing")).status).toBe(409);
  const config = readAppConfig(join(home, "app.json"));
  writeAppConfig({ machineId: config?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  const opened = (await (await post("pairing")).json()) as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Phone", login: "phone-owner@example.com" });
  expect((await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink)).status).toBe(200);
  await phone.collect();
  expect((await post(`pairing/${opened.id}/confirm`, { digits: phone.digits() })).status).toBe(200);
  expect((await phone.collect()).json?.status).toBe("paired");
  return phone;
}

/**
 * Codex and then opencode are right after Claude on every computer that they are available on, and how they stand is for the tests of
 * their looks and for app-codex-monadd.test.ts and app-opencode-monadd.test.ts.
 */
const withoutGated = <Entry extends { id: string }>(list: Entry[] = []): Entry[] => {
  const gated = ["codex-acp", "opencode-acp"];
  const there = gated.filter((kind) => list.some(({ id }) => id === kind));
  expect(list.slice(1, 1 + there.length).map(({ id }) => id)).toEqual(there);
  return list.filter(({ id }) => !gated.includes(id));
};

test("a phone learns what is wrong, and only the computer learns where", async () => {
  const running = await boot(FAKE_AGENT, `--log=${vendorLog()}`, "--auth-status=unauthenticated");
  const gone = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const baseURL = `http://127.0.0.1:${gone.port}/v1`;
  gone.stop(true);
  writeFileSync(
    join(home, "providers.json"),
    JSON.stringify({ providers: { "openai-compatible": { baseURL } }, models: { "openai-compatible/qwen": {} } }),
    { mode: 0o600 },
  );
  const phone = await pairedPhone(running);
  // Before any phone asked for the list.
  await waitFor(() => asked().some(({ method }) => method === "auth/status"), "the look that begins with the app listener");
  let text = "";
  const machine = async () => {
    const { json } = await phone.machine();
    text = JSON.stringify(json);
    return MachineResponseSchema.parse(json);
  };
  await waitFor(async () => (await machine()).backends?.every(({ state }) => state !== "unknown") ?? false, "every look");
  expect((await machine()).capabilities).toContain("harness-v1");
  // Who can say yes there, which only this phone is told (decision record 0018): that is app-permissions.test.ts's.
  const permissions = expect.any(Array);
  expect(withoutGated((await machine()).backends)).toEqual([
    {
      id: "claude-acp",
      name: "Claude",
      state: "not_signed_in",
      harness: { id: "claude-code", name: "Claude Code" },
      hint: "Claude Code is not signed in. On the computer run: monad harness",
      modes: ["interactive", "fix"],
      readsUnasked: true,
      seesPictures: true,
      permissions,
    },
    {
      id: "native:openai-compatible/qwen",
      name: "qwen",
      state: "unreachable",
      harness: { id: "monad", name: "monad" },
      hint: "The model server on the computer does not answer. Start it there.",
      // Who would get a chat there (decision record 0017). An app from before that leaves it out as it reads.
      provider: {
        id: "openai-compatible",
        name: "openai-compatible",
        here: true,
        paid: false,
        ask: expect.stringMatching(/^The model server that is set up in monad's settings on .+ gets this whole chat: .* No price is known for it\.$/),
        mark: expect.stringMatching(/^[0-9a-f]{16}$/),
      },
      models: [{ id: "qwen", name: "qwen" }],
      modes: ["interactive", "fix"],
      readsUnasked: true,
      permissions,
    },
  ]);
  // It was asked in monad's own folder, and for no session.
  expect(new Set(asked().map(({ method }) => method))).toEqual(new Set(["start", "auth/status"]));
  expect(asked()[0]?.cwd).toBe(home);
  const looks = asked().length;

  const list = ListHarnessesResponseSchema.parse(await control(running, "/v1/harness")).backends;
  const here = { backends: withoutGated(list) };
  const told = withoutGated((await machine()).backends).map(({ permissions: _, ...entry }) => entry);
  expect(here.backends.map(({ detail: _, ...entry }) => entry)).toEqual(told as typeof here.backends);
  expect(here.backends[1]?.detail).toBe(`nothing listens at ${baseURL}, the base URL in providers.json`);
  expect(asked().length).toBeGreaterThan(looks);
  const { status } = await phone.send("GET", "/v1/harness");
  expect(status).toBe(404);

  // Without a restart, and as something that cannot be started.
  writeFileSync(join(home, "providers.json"), "{", { mode: 0o600 });
  expect(withoutGated((await machine()).backends)[1]).toMatchObject({ id: "native", state: "not_installed" });
  const start = { backend: "native", mode: "interactive", ownCopy: false, prompt: { id: "p1", text: "hi" } };
  const refused = await phone.send("POST", "/app/v1/sessions", { body: start, nonce: await phone.challenge() });
  expect([refused.status, refused.json.error.code]).toEqual([400, "backend_unavailable"]);

  await control(running, "/v1/shutdown", "POST");
  expect(await running.proc.exited).toBe(0);
  const log = (await new Response(running.proc.stdout).text()) + (await new Response(running.proc.stderr).text());
  expect(log).toContain("the app listener serves on");
  // The vendor named its account in the answer, in a notification and on stderr.
  for (const said of [text, JSON.stringify(here), log]) {
    expect(said).not.toContain("account.example");
  }
  expect(log).not.toContain(baseURL);
  // The last one is the field that only the computer gets, not the word: a capability is named details-v1.
  for (const secret of [baseURL, "127.0.0.1", root, JSON.stringify(root).slice(1, -1), '"detail":']) {
    expect(text).not.toContain(secret);
  }
});

test.skipIf(VENDOR === undefined || (await findNode(process.env)).node === null)("who gets a message with the pinned Claude Code goes by the person's settings as they are now", async () => {
  // Signed in with a key that is none: the question who is signed in sends nothing.
  const settings = (env: Record<string, string> = {}) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const quiet = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" };
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "echo made-up", env: { ...quiet, ...env } }));
  };
  settings();
  daemon = await bootDaemon(home, { MONAD_BACKEND_CMD: "" });
  const claude = async (running: TestDaemon) => ListHarnessesResponseSchema.parse(await control(running, "/v1/harness")).backends[0];
  expect(await claude(daemon)).toMatchObject({ state: "ready", receiver: { name: "Anthropic", ask: "Anthropic gets this message and all that the session reads." } });
  settings({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
  const ask = expect.stringMatching(/^Claude Code on .+ may talk to another address than Anthropic's\. Whoever answers there gets this message and all that the session reads\.$/);
  expect((await claude(daemon))?.receiver).toEqual({ ask });
  await endDaemon(daemon);
});

test("monadd ends while a vendor does not answer, and leaves no program behind", async () => {
  // It says nothing, and goes on when monadd is gone and its stdin is closed. So does a program that it started.
  const hangs = join(root, "hangs.ts");
  writeFileSync(
    hangs,
    `const pids = [process.pid];
if (process.argv[2] !== "child") {
  pids.push(Bun.spawn([process.execPath, import.meta.path, "child"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).pid);
  const lines = pids.map((pid) => JSON.stringify({ pid, method: "start" }) + "\\n");
  require("node:fs").appendFileSync(${JSON.stringify(vendorLog())}, lines.join(""));
}
setInterval(() => {}, 60_000);
`,
  );
  const running = await boot(hangs);
  // Who asked is gone too: monadd waits for no answer to it, only for the program.
  const asking = new AbortController();
  const answer = fetch(`http://127.0.0.1:${running.port}/v1/harness`, {
    headers: { authorization: `Bearer ${running.token}` },
    signal: asking.signal,
  }).catch(() => undefined);
  await waitFor(() => asked().length > 0, "its start");
  asking.abort();
  await answer;
  await control(running, "/v1/shutdown", "POST");
  expect(await running.proc.exited).toBe(0);
  expect(asked()).toHaveLength(2);
  // Killed, and gone once the system has taken it away.
  await waitFor(() => asked().every(({ pid }) => !alive(pid)), "the end of both");
});
