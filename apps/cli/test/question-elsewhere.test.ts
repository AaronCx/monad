import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, type Question, sha256Hex } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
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

let phone: TestPhone;
let projectId: string;

/** A session that the phone starts, whose first message is `text`. */
async function start(text: string): Promise<string> {
  const body = { projectId, backend: "claude-acp", mode: "interactive", prompt: { id: crypto.randomUUID(), text } };
  return (await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() })).json.id;
}

const openQuestions = async (id: string): Promise<Question[]> =>
  (await phone.send("GET", "/app/v1/permissions")).json.questions.filter((question: Question) => question.sessionId === id);

const events = async (id: string): Promise<Array<{ kind: string; payload: any }>> =>
  (await phone.send("GET", `/app/v1/sessions/${id}/events?before=end&limit=100`)).json.events;

const answer = (question: Question, choiceId: string) =>
  phone.send("POST", `/app/v1/sessions/${question.sessionId}/permissions/${question.key}`, {
    body: { choiceId, cardSha256: sha256Hex(question.card) },
    nonce: question.nonce,
  });

/** `monad attach` on a session, from a folder that is not the session's, for as long as `use` runs: what it has on its screen, lines typed into it, and their end. */
async function attached(id: string, use: (screen: () => string, type: (line: string) => void, end: () => void) => Promise<void>): Promise<void> {
  const cli = Bun.spawn([process.execPath, CLI_MAIN, "attach", id], {
    cwd: root,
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
    await use(
      () => screen,
      (line) => {
        cli.stdin.write(`${line}\n`);
        cli.stdin.flush();
      },
      () => void cli.stdin.end(),
    );
  } finally {
    cli.kill();
    await cli.exited;
    await reading;
  }
}

beforeAll(async () => {
  await master("/v1/app/pairing"); // Refused, and makes the machine id.
  writeAppConfig({ machineId: readAppConfig(join(home, "app.json"))?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  const opened = (await master("/v1/app/pairing")) as OpenPairingResponse;
  phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name: "Pocket" });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  await master(`/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
  expect((await phone.collect()).json.status).toBe("paired");
  const folder = join(root, "app");
  mkdirSync(join(folder, ".git"), { recursive: true });
  projectId = (await master("/v1/projects", { path: folder })).project.id;
});

test("a question that a phone answers goes off the command line, which says who and what, and goes on", async () => {
  const id = await start("fake-agent:ask [{},{}]");
  await attached(id, async (screen, type) => {
    await waitFor(() => screen().includes("permission requested: echo 1 (1 more waiting)"), "the first question");
    // Where the command runs, not where the command line was started.
    await waitFor(() => screen().includes("  [1] "), "the choices");
    expect(screen()).toContain(`  folder: ${join(root, "app")}\n`);
    const [first] = (await openQuestions(id)) as [Question];
    expect((await answer(first, "reject")).json).toEqual({ accepted: true, by: "this" });
    await waitFor(() => screen().includes("answered by Pocket: No"), "who answered");
    // The other one is asked, and a line typed for it answers it.
    await waitFor(() => screen().includes("permission requested: echo 2"), "the second question");
    type("1");
    await waitFor(() => screen().includes("ask_1: reject, ask_2: allow"), "the turn's end");
    expect(screen().split("answered by")).toHaveLength(2);
    expect(screen()).toContain("chose: Yes");
  });
});

test("questions that outlive their turn: a line still answers the one on the screen, and once a phone answered the last one, it is a message", async () => {
  const id = await start("hello");
  await attached(id, async (screen, type) => {
    await waitFor(() => screen().includes("echo: hello"), "the first turn");
    type("fake-agent:do-not-wait fake-agent:ask [{},{}]");
    await waitFor(() => screen().includes("permission requested: echo 1"), "the question");
    await waitFor(async () => (await events(id)).filter(({ kind }) => kind === "turn_ended").length === 2, "the turn's end");
    await Bun.sleep(100); // Until the command line has heard of it too.
    type("1");
    await waitFor(() => screen().includes("permission requested: echo 2"), "the second question");
    const [second] = (await openQuestions(id)) as [Question];
    expect((await answer(second, "allow")).json).toEqual({ accepted: true, by: "this" });
    await waitFor(() => screen().split("answered by Pocket: Yes")[1]?.includes("> ") === true, "who answered, and a new prompt");
    type("are you there");
    await waitFor(() => screen().includes("echo: are you there"), "the next turn");
    expect(screen()).toContain("ask_1: allow, ask_2: allow");
    expect(screen()).not.toContain("in flight");
  });
});

test("a vendor that ends with two questions open: the command line takes the next message", async () => {
  const id = await start("hello");
  await attached(id, async (screen, type) => {
    await waitFor(() => screen().includes("echo: hello"), "the first turn");
    type("fake-agent:exit=300 fake-agent:ask [{},{}]");
    await waitFor(() => screen().includes("permission requested: echo 1"), "the question");
    await waitFor(() => screen().includes("no longer asked: the agent stopped before anyone answered"), "its end");
    await waitFor(() => screen().includes("ACP connection closed"), "the turn's end");
    type("are you there");
    await waitFor(async () => (await events(id)).some(({ payload }) => payload?.prompt?.[0]?.text === "are you there"), "the next message");
    expect(screen()).not.toContain("in flight");
  });
});

test("a line is a message while an answer only lasts for a workflow, whoever began that, and is refused while the agent answers", async () => {
  const id = await start("fake-agent:workflow");
  await attached(id, async (screen, type) => {
    await waitFor(() => screen().includes("echo: fake-agent:workflow"), "the answer to the phone");
    type("two");
    await waitFor(() => screen().includes("echo: two"), "the answer to a line behind the phone's message");
    type("fake-agent:until-cancel");
    await waitFor(() => screen().includes("working until cancelled"), "the answer to a line behind one from here");
    const kinds = async () => (await events(id)).filter(({ kind }) => kind === "prompt" || kind === "turn_ended").map(({ kind }) => kind);
    await waitFor(async () => (await kinds()).length === 5, "two ends and three messages");
    type("three");
    await waitFor(() => screen().includes("a prompt is already in flight"), "the refusal");
    expect(await kinds()).toEqual(["prompt", "turn_ended", "prompt", "turn_ended", "prompt"]);
  });
});

test("the end of the input waits for the answer that runs, also behind a line that was refused meanwhile", async () => {
  const id = await start("hello");
  await attached(id, async (screen, type, end) => {
    await waitFor(() => screen().includes("echo: hello"), "the answer to the phone");
    type("fake-agent:sleep=2000");
    type("two");
    await waitFor(() => screen().includes("a prompt is already in flight"), "the refusal");
    end();
    await waitFor(() => screen().includes("echo: fake-agent:sleep=2000"), "the answer");
  });
});
