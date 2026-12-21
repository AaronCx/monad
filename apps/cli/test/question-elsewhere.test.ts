import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parsePairingLink, type Question, sha256Hex } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/test-phone.ts";
import { bootDaemon, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";

/**
 * `monad attach` as its own process on a real monadd, and a phone that answers the question it shows (decision
 * record 0014, milestone 4). Its stdin and stdout are pipes, so this runs on every system; native-run.test.ts has
 * two windows in terminals.
 */

setDefaultTimeout(60_000);

const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");
const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
let root: string;
let home: string;
let daemon: TestDaemon;

async function master(path: string, body?: unknown): Promise<any> {
  const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return await response.json();
}

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-elsewhere-")));
  home = join(root, "home");
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` }, ["--app-port", "0"]);
});

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill();
    await daemon.proc.exited;
  }
  await removeDir(root);
});

test("a question that a phone answers goes off the command line, which says who and what, and goes on", async () => {
  await master("/v1/app/pairing"); // Refused, and makes the machine id.
  writeAppConfig({ machineId: readAppConfig(join(home, "app.json"))?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  const opened = (await master("/v1/app/pairing")) as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Pocket" });
  await phone.pair(parsePairingLink(opened.link) as NonNullable<ReturnType<typeof parsePairingLink>>);
  await master(`/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
  await phone.collectToken();
  const folder = join(root, "app");
  mkdirSync(join(folder, ".git"), { recursive: true });
  const { project } = await master("/v1/projects", { path: folder });
  const body = { projectId: project.id, backend: "claude-acp", mode: "interactive", prompt: { id: "p", text: "fake-agent:ask [{},{}]" } };
  const { id } = (await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() })).json;

  const cli = Bun.spawn([process.execPath, CLI_MAIN, "attach", id], {
    env: { ...process.env, MONAD_HOME: home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  let screen = "";
  const reading = (async () => {
    for await (const chunk of cli.stdout) {
      screen += new TextDecoder().decode(chunk);
    }
  })();
  try {
    await waitFor(() => screen.includes("permission requested: echo 1 (1 more waiting)"), "the first question");
    const { questions } = (await phone.send("GET", "/app/v1/permissions")).json as { questions: Question[] };
    const [first] = questions as [Question];
    const answered = await phone.send("POST", `/app/v1/sessions/${id}/permissions/${first.key}`, {
      body: { choiceId: "reject", cardSha256: sha256Hex(first.card) },
      nonce: first.nonce,
    });
    expect(answered.json).toEqual({ accepted: true, by: "this" });
    await waitFor(() => screen.includes("answered by Pocket: No"), "who answered");
    // The other one is asked, and a line typed for it answers it.
    await waitFor(() => screen.includes("permission requested: echo 2"), "the second question");
    cli.stdin.write("1\n");
    cli.stdin.flush();
    await waitFor(() => screen.includes("ask_1: reject, ask_2: allow"), "the turn's end");
    expect(screen.split("answered by")).toHaveLength(2);
    expect(screen).toContain("chose: Yes");
  } finally {
    cli.kill();
    await cli.exited;
    await reading;
  }
});
