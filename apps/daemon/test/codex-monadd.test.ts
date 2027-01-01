import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { methods, type RequestError } from "@agentclientprotocol/sdk";
import { ListHarnessesResponseSchema } from "@aaroncx/protocol";
import { type CodexBench, plainCard } from "../../../packages/backends/test/fixtures/codex.ts";
import { command, patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";
import { CodexMonadd } from "./fixtures/codex-monadd.ts";
import { control, waitFor } from "./helpers.ts";

/**
 * Codex in a real monadd (decision record 0020), where a person starts the session at the computer and answers on a phone. One
 * that a phone starts is in app-codex-monadd.test.ts.
 */

setDefaultTimeout(120_000);

const WINDOWS = process.platform === "win32";
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path}` : `touch ${path}`);
const TALKS = "Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";

let on: CodexMonadd;
let bench: CodexBench;
beforeAll(async () => {
  on = new CodexMonadd();
  bench = on.bench;
  await on.start();
});
afterAll(() => on?.close());

test("the list at the computer has Codex right after Claude Code, and asks no model for it", async () => {
  const here = ListHarnessesResponseSchema.parse(await control(on.daemon, "/v1/harness")).backends;
  expect(here.map(({ id }) => id).slice(0, 2)).toEqual(["claude-acp", "codex-acp"]);
  const receiver = { name: "OpenAI", ask: "OpenAI gets this message and all that the session reads." };
  expect(here[1]).toEqual({ id: "codex-acp", name: "Codex", state: "ready", harness: { id: "codex", name: "Codex" }, version: "0.179.0", receiver, modes: ["interactive"], readsUnasked: false, seesPictures: true });
  expect(bench.model.requests).toEqual([]);
});

test("a session from the computer is on the phone with its log and its questions, and a yes from there counts, once", async () => {
  const terminal = await on.client();
  const id = await on.open(terminal);
  const file = join(bench.repo, "made.txt");
  bench.model.next.push(command(touch("made.txt")), patch("*** Add File: written.txt", "+hello"));
  const turn = on.say(terminal, id, "make both");
  const first = await on.question(id);
  expect(plainCard(JSON.parse(first.card))).toMatchObject({
    title: touch("made.txt"),
    kind: "execute",
    command: touch("made.txt"),
    folder: bench.repo,
    reason: "With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.",
  });
  expect(JSON.parse(first.card).missing).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  expect((await on.answer(first, "allow_once")).json).toEqual({ accepted: true, by: "this" });
  await waitFor(() => existsSync(file), "the file that the command makes");
  let second = first;
  await waitFor(async () => {
    second = await on.question(id);
    return second.key !== first.key;
  }, "the second question");
  expect(JSON.parse(second.card)).toMatchObject({ kind: "edit", changes: [{ path: join(bench.repo, "written.txt"), new: "hello\n" }] });
  expect(existsSync(join(bench.repo, "written.txt"))).toBe(false);
  expect((await on.answer(second, "allow_once")).json).toEqual({ accepted: true, by: "this" });
  expect((await turn).stopReason).toBe("end_turn");
  expect(readFileSync(join(bench.repo, "written.txt"), "utf8")).toBe("hello\n");
  const events = await on.log(id);
  expect(events.filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload.by)).toEqual(["Pocket", "Pocket"]);
  const { sessions } = (await on.phone.send("GET", "/app/v1/sessions")).json;
  expect(sessions.find((session: { id: string }) => session.id === id)).toMatchObject({ backend: "codex-acp", mode: "interactive" });
});

test("a message from the phone goes to Codex, a command of Codex's own does not, and everything asks until somebody chooses otherwise", async () => {
  const terminal = await on.client();
  const id = await on.open(terminal);
  let count = 0;
  const send = async (text: string) => {
    count += 1;
    const { status, json } = await on.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `from-phone-${count}`, text }, nonce: await on.phone.challenge() });
    return { status, error: json.error };
  };
  const before = bench.model.requests.length;
  expect(await send("/mcp list")).toEqual({ status: 400, error: { code: "command_refused", message: "This command works only in Codex's own terminal." } });
  expect(bench.model.requests).toHaveLength(before);
  expect((await send("hello from the phone")).status).toBe(200);
  await waitFor(async () => (await on.log(id)).some(({ kind }) => kind === "turn_ended"), "the end of the turn");
  expect(JSON.stringify(bench.model.requests.at(-1)?.input)).toContain("hello from the phone");
  // What it runs with is Codex's own list, and a phone changes it as it does with Claude.
  const options = (await on.phone.send("GET", `/app/v1/sessions/${id}/options`)).json;
  expect(options.models.filter((model: { id: string }) => !/^gpt-\d/.test(model.id))).toEqual([]);
  // On Windows no agent decides by itself yet, and that comes first.
  const auto =
    process.platform === "win32"
      ? { reason: "not_available", message: "The mode in which the agent decides by itself is not available yet." }
      : { reason: "harness_cannot", message: "Only Claude Code can decide by itself in monad so far." };
  expect(options.permissions).toEqual([
    { id: "ask", offered: true },
    { id: "auto", offered: false, ...auto },
    { id: "skip", offered: false, reason: "allow_on_computer", message: "The computer does not allow this phone that yet. Type there once: monad permissions allow skip" },
  ]);
  const choose = async (body: object) => (await on.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body, nonce: await on.phone.challenge() })).status;
  expect([await choose({ effort: "high" }), await choose({ model: "gpt-6.2-sol" }), await choose({ model: "opus" })]).toEqual([200, 200, 400]);
  expect(await choose({ backend: "claude-acp" })).not.toBe(200);
  // The same words as a no with a note: the no is not taken either, so that the person can say it again.
  bench.model.next.push(command(touch("never.txt")));
  expect((await send("and now this")).status).toBe(200);
  const asked = await on.question(id);
  expect((await on.answer(asked, "decline", "/mcp list")).json.error).toEqual({ code: "command_refused", message: "This command works only in Codex's own terminal." });
  expect((await on.answer(await on.question(id), "decline")).json.accepted).toBe(true); // A number of a question is good once.
  await waitFor(async () => (await on.log(id)).filter(({ kind }) => kind === "turn_ended").length === 2, "the end of the second turn");
  expect(existsSync(join(bench.repo, "never.txt"))).toBe(false);
  // The effort that was chosen for the model before: the look at Codex says that this one has it too.
  expect([bench.model.requests.at(-1)?.model, bench.model.efforts.at(-1)]).toEqual(["gpt-6.2-sol", "high"]);
});

test("a review, a fix and a mixed session take another one, and the refusal says which", async () => {
  const pr = { repo: "a/b", number: 1, title: "t", headSha: "0".repeat(40), baseRef: "main", url: "https://example.com/1" };
  const review = await on.master("POST", "/v1/review", { repoRoot: bench.repo, pr, backend: "codex-acp" });
  expect(review).toEqual({ status: 400, json: { error: TALKS } });
  const terminal = await on.client();
  const id = await on.open(terminal);
  for (const mode of ["review", "fix"]) {
    expect((await on.master("POST", `/v1/sessions/${id}/mode`, { mode })).json).toEqual({ error: TALKS });
  }
});

test("a monadd that is killed at a question: the next one goes on with the conversation, and nothing ran", async () => {
  const terminal = await on.client();
  const id = await on.open(terminal);
  await on.say(terminal, id, "remember the word heron");
  bench.model.next.push(command(touch("killed.txt")));
  void on.say(terminal, id, "go").catch(() => {});
  const asked = await on.question(id);
  on.daemon.proc.kill("SIGKILL");
  await on.daemon.proc.exited;
  await on.again();
  expect((await on.answer(asked, "allow_once")).status).not.toBe(200);
  const again = await on.client();
  await again.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] });
  expect((await on.say(again, id, "what was the word")).stopReason).toBe("end_turn");
  const input = JSON.stringify(bench.model.requests.at(-1)?.input);
  expect(input.split("remember the word heron")).toHaveLength(2);
  expect(input.split("what was the word")).toHaveLength(2);
  expect(existsSync(join(bench.repo, "killed.txt"))).toBe(false);
});

test("without a sign-in the start says how to sign in, and the list says it too", async () => {
  const signIn = join(bench.codexHome, "auth.json");
  const kept = readFileSync(signIn);
  await Bun.file(signIn).delete();
  try {
    const terminal = await on.client();
    const refused = await on.open(terminal).then(
      () => undefined,
      (error: RequestError) => JSON.stringify([error.message, error.data]),
    );
    expect(refused).toContain("Codex is not signed in. On the computer run: monad harness login codex");
    // One that Codex cannot read is none either, and the same command puts another in its place.
    for (const broken of [undefined, "", "{x"]) {
      if (broken !== undefined) {
        writeFileSync(signIn, broken, { mode: 0o600 });
      }
      const entry = ListHarnessesResponseSchema.parse(await control(on.daemon, "/v1/harness")).backends[1];
      expect(entry).toMatchObject({ id: "codex-acp", state: "not_signed_in" });
    }
  } finally {
    writeFileSync(signIn, kept, { mode: 0o600 });
  }
});
