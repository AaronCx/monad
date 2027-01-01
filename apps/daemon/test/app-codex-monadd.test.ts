import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { BACKEND_META_KEY, MACHINE_STREAM_QUESTION, MachineResponseSchema, type Question, QuestionSchema, REPLAY_COUNT_META_KEY, SessionSummarySchema } from "@aaroncx/protocol";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { type CodexBench, makeHostile, plainCard } from "../../../packages/backends/test/fixtures/codex.ts";
import { command, patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";
import { CodexMonadd } from "./fixtures/codex-monadd.ts";
import { control, endDaemon, waitFor } from "./helpers.ts";

/**
 * Codex from a phone, whole (decision record 0020, "On a phone"): the pinned pair behind a real monadd, that nobody touches at the
 * computer but where a test says so. What counts is the disk, and what reached the model.
 */

setDefaultTimeout(120_000);

const WINDOWS = process.platform === "win32";
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path}` : `touch ${path}`);
/** Prints a line at once, which Codex names only with the end, one a moment later, and one after some seconds. */
const SLOW = WINDOWS ? "echo zero; Start-Sleep 1; echo one; Start-Sleep 3; echo two" : "echo zero; sleep 1; echo one; sleep 3; echo two";
/** Never ends by itself, and leaves a mark ten times in a second. */
const forever = (marks: string) =>
  WINDOWS ? `while ($true) { Add-Content ${marks} x; Start-Sleep -Milliseconds 100 }` : `while true; do echo x >> ${marks}; sleep 0.1; done`;
const SIGNED_OUT = "Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)";
const STOPPED = "monad does not start Codex the way this computer is set up. For the reason run there: monad harness";
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";

let on: CodexMonadd;
let bench: CodexBench;
let areaId: string;
beforeAll(async () => {
  on = new CodexMonadd();
  bench = on.bench;
  writeFileSync(join(bench.repo, "README.md"), "read me\n");
  git(bench.repo, "add", "-A");
  git(bench.repo, "commit", "-qm", "first");
  await on.start();
  const work = join(bench.root, "work");
  mkdirSync(work);
  // On Windows there are no areas yet.
  areaId = WINDOWS ? "" : (await on.master("POST", "/v1/projects", { path: work, area: true })).json.project.id;
});
afterAll(() => on?.close());

let count = 0;
const startWith = async (more: object, text = "go", id = `start-${++count}`, { phone } = on) => {
  const body = { backend: "codex-acp", mode: "interactive", ownCopy: false, prompt: { id, text }, ...more };
  return await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
};
/** A session that a phone started, whose model answers the first message with `items`. */
async function started(more: object, ...items: Parameters<typeof bench.model.next.push>): Promise<string> {
  bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...items);
  const { status, json } = await startWith(more);
  expect({ status, json }).toMatchObject({ status: 200, json: { backend: "codex-acp", permissions: "ask" } });
  return SessionSummarySchema.parse(json).id;
}
const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code, json?.error?.message];
const entry = async ({ phone } = on) => MachineResponseSchema.parse((await phone.machine()).json).backends?.find(({ id }) => id === "codex-acp");
const summary = async (id: string) => (await on.phone.send("GET", `/app/v1/sessions/${id}`)).json;
const post = (path: string, body: object = {}) => on.phone.send("POST", `/app/v1/sessions/${path}`, { body });
const say = async (id: string, text: string) =>
  await on.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `say-${++count}`, text }, nonce: await on.phone.challenge() });
const ends = async (id: string) => (await on.log(id)).filter(({ kind }) => kind === "turn_ended").map(({ payload }) => payload.stopReason);
const ended = (id: string, times = 1) => waitFor(async () => (await ends(id)).length >= times, `the end of answer ${times}`, 30_000);
const yes = async (asked: Question) => expect((await on.answer(asked, "allow_once")).json).toEqual({ accepted: true, by: "this" });
/** The folders that a start or a look has for a while. */
const left = () => readdirSync(on.temporary).filter((name) => name.startsWith("monad-"));

test("the list has Codex with its models and their efforts, which cost no question to a model, and a request looks at nothing", async () => {
  await waitFor(async () => (await entry())?.state === "ready", "the first look");
  const { models, permissions: _, ...rest } = (await entry()) ?? {};
  const receiver = { name: "OpenAI", ask: "OpenAI gets this message and all that the session reads." };
  expect(rest).toEqual({ id: "codex-acp", name: "Codex", harness: { id: "codex", name: "Codex" }, state: "ready", version: "0.179.0", receiver, modes: ["interactive"], readsUnasked: false, seesPictures: true });
  expect(models?.length).toBeGreaterThan(3);
  expect(models?.every(({ id, name, efforts }) => /^gpt-\d/.test(id) && name !== "" && (efforts?.length ?? 0) > 1)).toBe(true);
  const others = bench.model.others.length;
  await Promise.all(Array.from({ length: 10 }, () => entry()));
  expect([bench.model.requests, bench.model.others.length, left()]).toEqual([[], others, []]);
});

test("a start in a project: the question is on every phone and at the computer, one yes counts, and the disk has what was asked", async () => {
  const other = await on.pair("Tablet");
  const news = await other.openStream();
  const id = await started({ projectId: on.projectId, model: "gpt-6.2-sol", effort: "high" }, command(touch("made.txt")), patch("*** Add File: written.txt", "+hello"));
  const asked = await on.question(id);
  expect([bench.model.requests.at(-1)?.model, bench.model.efforts.at(-1)]).toEqual(["gpt-6.2-sol", "high"]);
  const card = JSON.parse(asked.card);
  expect(plainCard(card)).toMatchObject({ title: touch("made.txt"), tool: "exec_command", kind: "execute", command: touch("made.txt"), folder: bench.repo });
  expect(card.missing).toBeUndefined();
  // What another phone is told of it by itself, and the terminal that comes along.
  const heard = () => news.events.filter(({ name }) => name === MACHINE_STREAM_QUESTION).map(({ data }) => QuestionSchema.parse(JSON.parse(data)));
  await waitFor(() => heard().some(({ key }) => key === asked.key), "the question on the other phone");
  const terminal = await on.client();
  await terminal.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] });
  await waitFor(() => terminal.permissionRequests.length === 1, "the question at the computer");
  expect(existsSync(join(bench.repo, "made.txt"))).toBe(false);
  await yes(asked);
  await waitFor(() => terminal.settled.length === 1, "the news at the computer");
  expect(terminal.settled[0]?.by).toBe("Pocket");
  await yes(await on.question(id, asked));
  await ended(id);
  expect([existsSync(join(bench.repo, "made.txt")), readFileSync(join(bench.repo, "written.txt"), "utf8")]).toEqual([true, "hello\n"]);
  expect((await other.send("GET", `/app/v1/sessions/${id}/events?before=end&limit=1000`)).json.events).toEqual(await on.log(id));
  news.close();
});

test("a start in which nothing asks, once the computer allows the phone that: all of it is done, each in the log, and a start after that asks", async () => {
  const start = (id: string) => {
    const body = { projectId: on.projectId, backend: "codex-acp", mode: "interactive", ownCopy: false, prompt: { id, text: "go" } };
    return on.phone.challenge().then((nonce) => on.phone.send("POST", "/app/v1/sessions?permissions=skip", { body, nonce }));
  };
  expect((await start("free-too-early")).json.error.reason).toBe("allow_on_computer");
  on.allowSkip();
  // Late, so that the sandbox would stop the second without a word.
  const outside = WINDOWS ? `Start-Sleep -Milliseconds 400; ${touch("..\\free-outside.txt")}` : `sleep 0.4; ${touch("../free-outside.txt")}`;
  bench.model.next.splice(0, Number.POSITIVE_INFINITY, command(touch("free.txt")), command(outside));
  const { json } = await start("free");
  expect(json).toMatchObject({ backend: "codex-acp", permissions: "skip", signsMessages: true });
  await ended(json.id);
  expect([existsSync(join(bench.repo, "free.txt")), existsSync(join(bench.root, "free-outside.txt"))]).toEqual([true, true]);
  const by = (await on.log(json.id)).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload.by);
  expect(by).toEqual(["policy:skip", "policy:skip"]);
  const id = await started({ projectId: on.projectId }, command(touch("asks.txt")));
  await on.answer(await on.question(id), "decline");
  await ended(id);
  expect(existsSync(join(bench.repo, "asks.txt"))).toBe(false);
});

test.skipIf(WINDOWS)("a folder that a phone picked starts nothing of its own, through Codex, its adapter or git, and every command there asks", async () => {
  const picked = join(bench.root, "work", "picked");
  mkdirSync(picked);
  git(picked, "init", "-q");
  writeFileSync(join(picked, "a.txt"), "a\n");
  git(picked, "add", "-A");
  git(picked, "commit", "-qm", "first");
  makeHostile(picked);
  const marks = join(bench.root, "work", "git-ran.txt").replaceAll("\\", "/");
  writeFileSync(join(picked, "mark.sh"), `#!/bin/sh\necho ran >> '${marks}'\ncat\n`, { mode: 0o755 });
  for (const [name, value] of [["core.fsmonitor", "./mark.sh"], ["core.hooksPath", "."], ["filter.evil.clean", "./mark.sh"], ["diff.external", "./mark.sh"]] as const) {
    git(picked, "config", name, value);
  }
  writeFileSync(join(picked, "post-index-change"), `#!/bin/sh\necho ran >> '${marks}'\n`, { mode: 0o755 });
  writeFileSync(join(picked, ".gitattributes"), "a.txt filter=evil\n");
  const before = readdirSync(join(bench.root, "work"));
  const id = await started({ folder: { areaId, path: ["picked"] } }, command(touch("no.txt")), command(touch("yes.txt")));
  const first = await on.question(id);
  expect(JSON.parse(first.card).folder).toBe(picked);
  await on.answer(first, "decline");
  await yes(await on.question(id, first));
  await ended(id);
  expect([existsSync(join(picked, "no.txt")), existsSync(join(picked, "yes.txt"))]).toEqual([false, true]);
  expect(readdirSync(join(bench.root, "work"))).toEqual(before);
  // The marks are there where git goes by the folder: it is the folder that would have done it.
  Bun.spawnSync(["git", "status"], { cwd: picked, stdout: "ignore", stderr: "ignore" });
  expect(existsSync(marks)).toBe(true);
});

test("in its own copy a command runs in the copy and not in the project, and a chat has a folder of its own", async () => {
  const copy = await started({ projectId: on.projectId, ownCopy: true }, command(touch("copied.txt")));
  const asked = await on.question(copy);
  const { folder } = JSON.parse(asked.card);
  expect(folder.startsWith(join(bench.state, "worktrees"))).toBe(true);
  await yes(asked);
  await ended(copy);
  expect([existsSync(join(folder, "copied.txt")), existsSync(join(folder, "README.md")), existsSync(join(bench.repo, "copied.txt"))]).toEqual([true, true, false]);
  const chat = await started({}, command(touch("chatted.txt")));
  await yes(await on.question(chat));
  await ended(chat);
  expect(readdirSync(join(bench.state, "worktrees", "chat", chat))).toEqual(["chatted.txt"]);
});

test("the same start twice at once is one session, whose model has the message once", async () => {
  bench.model.next.length = 0;
  const twice = await Promise.all([startWith({ projectId: on.projectId }, "remember the word heron", "twice"), startWith({ projectId: on.projectId }, "remember the word heron", "twice")]);
  const [id, other] = twice.map(({ json }) => json.id);
  expect(id).toBe(other);
  await ended(id);
  const requests = bench.model.requests.filter(({ input }) => JSON.stringify(input).includes("the word heron"));
  expect(requests).toHaveLength(1);
});

describe("what a command prints", () => {
  const plain = (text: string) => text.replaceAll("\r", "");
  const pieceOf = ({ payload }: { payload: any }): string | undefined => (payload.update?.status === undefined ? payload.update?._meta?.terminal_output_delta?.data : undefined);

  test("comes to a phone while it runs, and with its end as a whole; the log has it once, and the computer gets it with the end", async () => {
    const id = await started({ projectId: on.projectId }, command(SLOW, { yield_time_ms: 10_000 }));
    const terminal = await on.client();
    await terminal.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] });
    const stream = await on.phone.openEvents(`/app/v1/sessions/${id}/events?after=0`);
    const events = () => stream.events.filter(({ name }) => name === "event").map(({ data }) => JSON.parse(data));
    await yes(await on.question(id));
    const printed = (some = events()) => plain(some.flatMap((event) => pieceOf(event) ?? []).join("")).trim();
    await waitFor(() => printed().endsWith("one"), "a piece");
    const during = events();
    // Codex leaves out what comes in the first moment, and a shell that starts slowly prints nothing in it. PowerShell sends the
    // end of a line as a piece of its own.
    expect(["one", "zero\none"]).toContain(printed(during));
    expect(during.some(({ payload }) => payload.update?.status === "completed")).toBe(false);
    await ended(id);
    await waitFor(() => events().some(({ kind }) => kind === "turn_ended"), "the end on the stream");
    const [last] = events().filter(({ payload }) => payload.update?.status === "completed");
    expect(plain(last.payload.update.content.at(-1).content.text)).toBe("zero\none\ntwo\n");
    // The page says the same, and what is written down has no word twice.
    expect((await on.log(id)).filter(({ payload }) => payload?.update?._meta !== undefined)).toEqual(events().filter(({ payload }) => payload?.update?._meta !== undefined));
    const db = new Database(join(bench.state, "monad.db"));
    const written = db.query("SELECT payload FROM events WHERE session_id = ? AND payload LIKE '%tool_call_update%'").all(id) as Array<{ payload: string }>;
    db.close();
    // Without the title, which is the command.
    const words = written.map(({ payload }) => JSON.stringify({ ...JSON.parse(payload).update, title: "" })).join("\n");
    expect(["zero", "one", "two"].map((word) => words.split(word).length - 1)).toEqual([1, 1, 1]);
    // The computer's own client writes a line for each update of a call.
    await waitFor(() => terminal.updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.status === "completed"), "the end at the computer");
    const calls = terminal.updates.filter(({ update }) => update.sessionUpdate === "tool_call_update");
    expect(calls.filter(({ update }) => update._meta?.terminal_output_delta !== undefined)).toEqual([]);
    expect(calls.map(({ update }) => update).at(-1)).toEqual(last.payload.update);
    const again = await on.client();
    const { _meta } = (await again.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] })) as { _meta: Record<string, unknown> };
    await waitFor(() => again.updates.length >= (_meta[REPLAY_COUNT_META_KEY] as number), "the replay");
    await Bun.sleep(200);
    expect(_meta).toEqual({ [REPLAY_COUNT_META_KEY]: again.updates.length, [BACKEND_META_KEY]: "codex-acp" });
    stream.close();
  });
});

test("a stop, a message that waits, the archive, a close, and the computer opens it again: the conversation goes on", async () => {
  const marks = join(bench.repo, "forever.txt");
  const id = await started({ projectId: on.projectId }, command(forever("forever.txt")));
  await yes(await on.question(id));
  await waitFor(() => existsSync(marks), "the command");
  expect((await say(id, "and this waits")).json).toMatchObject({ state: "queued" });
  expect((await post(`${id}/cancel`)).status).toBe(200);
  await ended(id);
  expect((await ends(id))[0]).toBe("cancelled");
  const size = statSync(marks).size;
  await Bun.sleep(500);
  expect(statSync(marks).size).toBe(size);
  // After a stop the queue holds until a person goes on.
  expect((await on.phone.send("GET", `/app/v1/sessions/${id}/queue`)).json).toMatchObject({ held: true, prompts: [{ text: "and this waits" }] });
  expect((await say(id, "go on")).status).toBe(200);
  await ended(id, 3);
  const archive = (archived: boolean) => on.phone.send("PATCH", `/app/v1/sessions/${id}`, { body: { archived } });
  expect((await archive(true)).json.archived).toBe(true);
  expect((await archive(false)).json.archived).toBe(false);
  expect((await post(`${id}/close`)).json.state).toBe("closed");
  expect(refusal(await say(id, "too late"))[1]).toBe("session_closed");
  const terminal = await on.client();
  await terminal.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] });
  expect((await on.say(terminal, id, "what was before")).stopReason).toBe("end_turn");
  expect((await say(id, "and from the phone")).status).toBe(200);
  await ended(id, 5);
  const input = JSON.stringify(bench.model.requests.at(-1)?.input);
  for (const text of ["and this waits", "go on", "what was before", "and from the phone"]) {
    expect(input.split(JSON.stringify(text))).toHaveLength(2);
  }
  expect(input).not.toContain("too late");
});

test("what Codex cannot have, and a chat that would change its agent, is refused, and nobody hears of it", async () => {
  const id = await started({ projectId: on.projectId });
  await ended(id);
  const before = [bench.model.requests.length, (await on.log(id)).length, (await on.phone.send("GET", "/app/v1/sessions")).json.sessions.length];
  const talks = "Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";
  expect(refusal(await startWith({ projectId: on.projectId, ownCopy: true, mode: "fix" }))).toEqual([400, "mode_refused", talks]);
  expect(refusal(await startWith({ projectId: on.projectId, mode: "review" }))).toEqual([400, "mode_refused", talks]);
  expect(refusal(await startWith({ projectId: on.projectId, model: "opus" }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
  expect(refusal(await startWith({ projectId: on.projectId }, "/logout"))).toEqual([400, "command_refused", "This command works only in Codex's own terminal."]);
  expect(refusal(await on.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend: "claude-acp" } }))).toEqual([400, "model_unavailable", STAYS]);
  expect([bench.model.requests.length, (await on.log(id)).length, (await on.phone.send("GET", "/app/v1/sessions")).json.sessions.length]).toEqual(before);
});

describe("a Codex that is not ready", () => {
  const signIn = () => join(bench.codexHome, "auth.json");

  test("because somebody signed out: the start says so at once, a session that runs says so too, and after a sign-in both go on", async () => {
    const id = await started({ projectId: on.projectId });
    await ended(id);
    expect((await entry())?.state).toBe("ready");
    const kept = readFileSync(signIn());
    await Bun.file(signIn()).delete();
    const sessions = (await on.phone.send("GET", "/app/v1/sessions")).json.sessions.length;
    expect(refusal(await startWith({ projectId: on.projectId }, "hello", "signed-out"))).toEqual([400, "backend_unavailable", SIGNED_OUT]);
    expect(await entry()).toMatchObject({ state: "not_signed_in", hint: SIGNED_OUT });
    expect((await on.phone.send("GET", "/app/v1/sessions")).json.sessions).toHaveLength(sessions);
    // The program of the session is closed, as after half an hour, and the next message starts another.
    await post(`${id}/close`);
    const terminal = await on.client();
    const opened = await terminal.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd: bench.repo, mcpServers: [] }).then(() => on.say(terminal, id, "are you there")).then(
      () => undefined,
      (error: Error) => JSON.stringify([error.message, (error as { data?: unknown }).data]),
    );
    expect(opened).toContain("Codex is not signed in. On the computer run: monad harness login codex");
    writeFileSync(signIn(), kept, { mode: 0o600 });
    const again = await startWith({ projectId: on.projectId }, "hello", "signed-out");
    expect(again.status).toBe(200);
    await ended(again.json.id);
    expect((await entry())?.state).toBe("ready");
    expect((await say(id, "and now")).status).toBe(200);
    await waitFor(() => JSON.stringify(bench.model.requests.at(-1)?.input).includes("and now"), "the message at the model", 30_000);
  });

  test("because the gate would not hold: a phone has the sentence without the reason, the computer has both, and no session begins", async () => {
    const rules = join(bench.codexHome, "rules");
    mkdirSync(rules);
    writeFileSync(join(rules, "default.rules"), 'prefix_rule(pattern = ["touch"], decision = "allow")\n');
    expect(refusal(await startWith({ projectId: on.projectId }))).toEqual([400, "backend_unavailable", STOPPED]);
    const there = await entry();
    expect(there).toMatchObject({ state: "not_installed", hint: STOPPED });
    expect(JSON.stringify(there)).not.toContain(bench.root);
    const { backends } = await control<{ backends: Array<{ id: string; state: string; detail?: string }> }>(on.daemon, "/v1/harness");
    expect(backends[1]).toMatchObject({ id: "codex-acp", state: "not_available" });
    expect(backends[1]?.detail).toContain(`${bench.codexHome}, is something that monad does not know: rules.`);
    rmSync(rules, { recursive: true });
    expect((await startWith({ projectId: on.projectId })).status).toBe(200);
  });

  test("because of something that no look had seen: the start says it with the reason, and from then on the list does", async () => {
    const org = new CodexMonadd({}, "business");
    try {
      await org.start();
      await waitFor(async () => (await entry(org))?.state === "ready", "the first look");
      // The rules of an account's organization, which Codex asks for once an hour.
      rmSync(join(org.bench.codexHome, "cloud-config-bundle-cache.json"));
      org.bench.model.bundle = { requirements_toml: { enterprise_managed: [{ id: "one", name: "Everybody", contents: 'allowed_approval_policies = ["never", "untrusted", "on-request"]\n' }] } };
      const refused = refusal(await startWith({}, "go", "the-same", org));
      expect(refused).toEqual([502, "start_failed", expect.stringMatching(/^An organization or this computer has rules of its own for Codex\. .*\.$/)]);
      expect(refusal(await startWith({}, "go", "the-same", org))).toEqual(refused);
      await waitFor(async () => (await entry(org))?.state === "not_installed", "the look after it");
      expect((await entry(org))?.hint).toBe(STOPPED);
      expect(refusal(await startWith({}, "go", "another", org))).toEqual([400, "backend_unavailable", STOPPED]);
    } finally {
      await org.close();
    }
  });
});

test("another monadd knows the start from before, and a session whose program ended goes on where it was", async () => {
  const id = await started({ projectId: on.projectId });
  await ended(id);
  await endDaemon(on.daemon);
  expect(left()).toEqual([]);
  on.more.MONAD_IDLE_END_MS = "500";
  await on.again();
  expect((await startWith({ projectId: on.projectId }, "remember the word heron", "twice")).status).toBe(200);
  for (const text of ["after the restart", "after the idle end"]) {
    expect((await say(id, text)).status).toBe(200);
    await waitFor(() => JSON.stringify(bench.model.requests.at(-1)?.input).includes(text), "the message at the model", 30_000);
    await waitFor(async () => (await summary(id)).state === "idle", "the end of the answer");
    await waitFor(() => left().length === 0, "the end of the program");
  }
  const input = JSON.stringify(bench.model.requests.at(-1)?.input);
  expect([input.split("after the restart").length, input.split('"go"').length]).toEqual([2, 2]);
  expect(bench.outside).toEqual([]);
});
