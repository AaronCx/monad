import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { opencodeSignIns, signOutOpencode } from "@aaroncx/backends";
import { MACHINE_STREAM_QUESTION, MachineResponseSchema, type Question, QuestionSchema, SessionSummarySchema } from "@aaroncx/protocol";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { type NextAnswer, patch, shell } from "../../../packages/backends/test/fixtures/fake-chat.ts";
import { NOT_HERE, type OpencodeBench, signedIn } from "../../../packages/backends/test/fixtures/opencode.ts";
import { makeHostile, WORD } from "../../../packages/backends/test/fixtures/opencode-hostile.ts";
import { OpencodeMonadd } from "./fixtures/opencode-monadd.ts";
import { endDaemon, waitFor } from "./helpers.ts";

/**
 * opencode from a phone, whole (decision record 0021, "On a phone"): the pinned program behind a real monadd, that nobody touches at
 * the computer but where a test says so. What counts is the disk, what reached a model, and what the proxy was asked for.
 */

setDefaultTimeout(120_000);

const SIGNED_OUT = "opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)";
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";
const STAYS_WITH_PROVIDER =
  "A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat.";
const CLAUDE = "anthropic/claude-opus-5-6";
const GPT = "openai/gpt-6.2-sol";

test.skipIf(NOT_HERE)("a Copilot plan without all models: the list says that it can be so, and has only what there is once a session heard it", async () => {
  const [lacks, has] = ["github-copilot/claude-opus-5.6", "github-copilot/gpt-6.2-sol"];
  const on = await OpencodeMonadd.signedIn(["copilot"], { MONAD_OPENCODE_TEST_OFF: "claude-opus-5.6" });
  try {
    await on.start();
    const entry = async () => (await on.phone.machine()).json.backends.find(({ id }: { id: string }) => id === "opencode-acp");
    const list = async () => {
      const { hint, models = [] } = await entry();
      return [hint, [lacks, has].map((model) => models.some(({ id }: { id: string }) => id === model))];
    };
    const start = async (model: string, id: string) => {
      const body = { backend: "opencode-acp", projectId: on.projectId, mode: "interactive", ownCopy: false, model, prompt: { id, text: "go" } };
      const { status, json } = await on.phone.send("POST", "/app/v1/sessions", { body, nonce: await on.phone.challenge() });
      return { status, id: json.id, said: [json.error?.code, json.error?.message] };
    };
    const HINT = "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins.";
    await waitFor(async () => (await entry()).state === "ready", "the first look");
    expect(await list()).toEqual([HINT, [true, true]]);
    // The list has it at once, and not when the next look is due.
    const { status, id } = await start(has, "one");
    expect(status).toBe(200);
    await waitFor(async () => (await list())[0] === undefined, "the look after it", 5_000);
    expect(await list()).toEqual([undefined, [false, true]]);
    const NOT_HERE_ANY_MORE = ["model_unavailable", "That model is not offered here."];
    const change = await on.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { model: lacks } });
    expect([change.status, change.json.error.code, change.json.error.message]).toEqual([400, ...NOT_HERE_ANY_MORE]);
    expect((await start(lacks, "two")).said).toEqual(NOT_HERE_ANY_MORE);
    // Another sign-in can be another plan. The first start on such a model says why it does not come, and once more to who asks again.
    await signedIn(on.bench, "copilot");
    const refused = await start(lacks, "three");
    expect([refused.status, refused.said]).toEqual([
      400,
      ["model_unavailable", expect.stringMatching(/^GitHub Copilot does not offer your account the model "github-copilot\/claude-opus-5\.6" \(offered: .+ and \d+ more\)\.$/)],
    ]);
    await waitFor(async () => (await list())[0] === undefined, "the look after it");
    expect([await start(lacks, "three"), await list()]).toEqual([refused, [undefined, [false, true]]]);
  } finally {
    await on.close();
  }
});

describe.skipIf(NOT_HERE)("opencode from a phone", () => {
  let on: OpencodeMonadd;
  let bench: OpencodeBench;
  let areaId: string;
  beforeAll(async () => {
    on = await OpencodeMonadd.signedIn(["anthropic", "chatgpt"]);
    bench = on.bench;
    writeFileSync(join(bench.repo, "README.md"), "read me\n");
    git(bench.repo, "add", "-A");
    git(bench.repo, "commit", "-qm", "first");
    await on.start();
    areaId = (await on.master("POST", "/v1/projects", { path: join(bench.root, "work"), area: true })).json.project.id;
  });
  afterAll(() => on?.close());

  let count = 0;
  const startWith = async (more: object, text = "go", id = `start-${++count}`) => {
    const body = { backend: "opencode-acp", mode: "interactive", ownCopy: false, model: CLAUDE, prompt: { id, text }, ...more };
    return await on.phone.send("POST", "/app/v1/sessions", { body, nonce: await on.phone.challenge() });
  };
  /** A session that a phone started, whose model answers the first message with `answers`. */
  async function started(more: object, ...answers: NextAnswer[]): Promise<string> {
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...answers);
    const { status, json } = await startWith(more);
    expect({ status, json }).toMatchObject({ status: 200, json: { backend: "opencode-acp", permissions: "ask" } });
    return SessionSummarySchema.parse(json).id;
  }
  const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code, json?.error?.message];
  const entry = async () => MachineResponseSchema.parse((await on.phone.machine()).json).backends?.find(({ id }) => id === "opencode-acp");
  const summary = async (id: string) => (await on.phone.send("GET", `/app/v1/sessions/${id}`)).json;
  const post = (path: string, body: object = {}) => on.phone.send("POST", `/app/v1/sessions/${path}`, { body });
  const change = (id: string, body: object) => on.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body });
  const say = async (id: string, text: string) =>
    await on.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `say-${++count}`, text }, nonce: await on.phone.challenge() });
  const ends = async (id: string) => (await on.log(id)).filter(({ kind }) => kind === "turn_ended").map(({ payload }) => payload.stopReason);
  const ended = (id: string, times = 1) => waitFor(async () => (await ends(id)).length >= times, `the end of answer ${times}`, 30_000);
  const yes = async (asked: Question) => expect((await on.answer(asked, "once")).json).toEqual({ accepted: true, by: "this" });
  const told = () => JSON.stringify(bench.model.requests.at(-1)?.messages);
  /** The folders that a start or a look has for a while. */
  const left = () => readdirSync(on.temporary).filter((name) => name.startsWith("monad-"));

  test("the list names who gets a chat on each model and how it is paid, and neither it nor any request of a phone's asks a provider anything", async () => {
    await waitFor(async () => (await entry())?.state === "ready", "the first look");
    const { models = [], permissions: _, ...rest } = (await entry()) ?? {};
    expect(rest).toEqual({ id: "opencode-acp", name: "opencode", harness: { id: "opencode", name: "opencode" }, state: "ready", version: "2.6.7", modes: ["interactive"], readsUnasked: true });
    const words = {
      anthropic: [/ \(Anthropic\)$/, "Anthropic gets this whole chat. You pay by use, with the key on the computer."],
      openai: [/ \(ChatGPT\)$/, "OpenAI gets this whole chat. It counts toward your ChatGPT plan."],
    } as const;
    for (const { id, name, description } of models) {
      const [as, says] = words[id.split("/")[0] as keyof typeof words];
      expect([name, description]).toEqual([expect.stringMatching(as), says]);
    }
    expect(new Set(models.map(({ id }) => id.split("/")[0]))).toEqual(new Set(["anthropic", "openai"]));
    expect(models.find(({ id }) => id === CLAUDE)?.efforts).toEqual(["low", "medium", "high", "xhigh", "max", "default"]);
    await Promise.all(Array.from({ length: 10 }, () => entry()));
    expect([bench.model.requests, bench.model.others, left(), bench.outside]).toEqual([[], [], [], []]);
  });

  test("a start in a project: the question is on every phone and at the computer, one yes counts, and the disk has what was asked", async () => {
    const other = await on.pair("Tablet");
    const news = await other.openStream();
    const id = await started({ projectId: on.projectId, model: GPT, effort: "high" }, shell("touch made.txt"), patch("*** Add File: written.txt", "+hello"));
    const asked = await on.question(id);
    expect([bench.model.requests.at(-1)?.model, bench.model.requests.at(-1)?.effort]).toEqual(["gpt-6.2-sol", "high"]);
    expect(JSON.parse(asked.card)).toMatchObject({ title: "touch made.txt", tool: "exec_command", kind: "execute", command: "touch made.txt", folder: bench.repo });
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

  test("a folder that a phone picked starts nothing of its own, tells no model anything, and every command there asks", async () => {
    const picked = join(bench.root, "work", "picked");
    mkdirSync(picked);
    git(picked, "init", "-q");
    const marks = join(bench.root, "marks");
    mkdirSync(marks);
    makeHostile(bench, "work/picked");
    git(picked, "config", "core.fsmonitor", `touch ${marks}/fsmonitor`);
    const before = [bench.model.requests.length, bench.model.others.length];
    const id = await started({ folder: { areaId, path: ["picked"] } }, shell("touch yes.txt"), shell("touch no.txt"));
    const first = await on.question(id);
    expect([JSON.parse(first.card).folder, existsSync(join(picked, "yes.txt"))]).toEqual([picked, false]);
    await yes(first);
    await on.answer(await on.question(id, first), "reject");
    await ended(id);
    expect([existsSync(join(picked, "yes.txt")), existsSync(join(picked, "no.txt")), readdirSync(marks)]).toEqual([true, false, []]);
    const made = bench.model.requests.slice(before[0]);
    expect([made.length, made.filter(({ text }) => text.includes(WORD)), bench.model.others.length]).toEqual([2, [], before[1] as number]);
    // The mark is there where git goes by the folder: it is the folder that would have done it.
    Bun.spawnSync(["git", "status"], { cwd: picked, stdout: "ignore", stderr: "ignore" });
    expect(readdirSync(marks)).toEqual(["fsmonitor"]);
  });

  test("in its own copy a command runs in the copy and not in the project, and a chat has a folder of its own", async () => {
    const copy = await started({ projectId: on.projectId, ownCopy: true }, shell("touch copied.txt"));
    const asked = await on.question(copy);
    const { folder } = JSON.parse(asked.card);
    expect(folder.startsWith(join(bench.state, "worktrees"))).toBe(true);
    await yes(asked);
    await ended(copy);
    expect([existsSync(join(folder, "copied.txt")), existsSync(join(folder, "README.md")), existsSync(join(bench.repo, "copied.txt"))]).toEqual([true, true, false]);
    const chat = await started({}, shell("touch chatted.txt"));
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
    expect(bench.model.requests.filter(({ text }) => text.includes("the word heron"))).toHaveLength(1);
  });

  test("what a command prints comes with its end, and until then nothing of it", async () => {
    const id = await started({ projectId: on.projectId }, shell("echo zero; sleep 1; echo one"));
    const stream = await on.phone.openEvents(`/app/v1/sessions/${id}/events?after=0`);
    const updates = () => stream.events.filter(({ name }) => name === "event").map(({ data }) => JSON.parse(data).payload.update).filter((update) => update?.toolCallId !== undefined);
    await yes(await on.question(id));
    await waitFor(() => updates().some(({ status }) => status === "completed"), "the end of the command");
    const last = updates().find(({ status }) => status === "completed");
    expect(last.content).toEqual([{ type: "content", content: { type: "text", text: "zero\none\n" } }]);
    const during = updates().slice(0, updates().indexOf(last));
    expect(during.map(({ sessionUpdate, status, content, _meta }) => [sessionUpdate, status, content, _meta])).toEqual([
      ["tool_call", "pending", undefined, undefined],
      ["tool_call_update", "in_progress", undefined, undefined],
      ["tool_call_update", "in_progress", undefined, undefined],
    ]);
    stream.close();
  });

  test("another model of the same provider goes on with the chat, and one of another provider does not get it", async () => {
    const id = await started({ projectId: on.projectId, effort: "high" });
    await ended(id);
    expect((await change(id, { model: "anthropic/claude-sonnet-5", effort: "low" })).json).toMatchObject({ backend: "opencode-acp", model: "anthropic/claude-sonnet-5", effort: "low" });
    expect((await say(id, "and on this one")).status).toBe(200);
    await ended(id, 2);
    expect([bench.model.requests.at(-1)?.model, told().includes('"go"')]).toEqual(["claude-sonnet-5", true]);
    const before = bench.model.requests.length;
    expect(refusal(await change(id, { model: GPT }))).toEqual([400, "model_unavailable", STAYS_WITH_PROVIDER]);
    expect((await summary(id)).model).toBe("anthropic/claude-sonnet-5");
    expect(bench.model.requests).toHaveLength(before);
  });

  test("a stop, a message that waits, the archive, a close, and the computer opens it again: the conversation goes on", async () => {
    const marks = join(bench.repo, "forever.txt");
    const id = await started({ projectId: on.projectId }, shell("while true; do echo x >> forever.txt; sleep 0.1; done"));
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
    for (const text of ["and this waits", "go on", "what was before", "and from the phone"]) {
      expect(told().split(JSON.stringify(text)).length).toBeGreaterThan(1);
    }
    expect(told()).not.toContain("too late");
  });

  test("a start in which nothing asks, once the computer allows the phone that: all of it is done, each in the log, and a start after that asks", async () => {
    const start = (id: string) => {
      const body = { projectId: on.projectId, backend: "opencode-acp", mode: "interactive", ownCopy: false, model: CLAUDE, prompt: { id, text: "go" } };
      return on.phone.challenge().then((nonce) => on.phone.send("POST", "/app/v1/sessions?permissions=skip", { body, nonce }));
    };
    expect((await start("free-too-early")).json.error.reason).toBe("allow_on_computer");
    on.allowSkip();
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, shell("echo x > free.txt"), shell("echo x > ../free-outside.txt"));
    const { json } = await start("free");
    expect(json).toMatchObject({ backend: "opencode-acp", permissions: "skip", signsMessages: true });
    await ended(json.id);
    expect([bench.read("work/repo/free.txt"), bench.read("work/free-outside.txt")]).toEqual(["x\n", "x\n"]);
    const by = (await on.log(json.id)).filter(({ kind }) => kind === "permission_resolved").map(({ payload }) => payload.by);
    expect(by).toEqual(["policy:skip", "policy:skip"]);
    const asked = await on.question(await started({ projectId: on.projectId }, shell("echo x > asks.txt")));
    expect(bench.read("work/repo/asks.txt")).toBeUndefined();
    await on.answer(asked, "reject");
  });

  test("what opencode cannot have, and a chat that would change its agent, is refused, and nobody hears of it", async () => {
    const id = await started({ projectId: on.projectId });
    await ended(id);
    const now = async () => [bench.model.requests.length, (await on.log(id)).length, (await on.phone.send("GET", "/app/v1/sessions")).json.sessions.length];
    const before = await now();
    const talks = "opencode is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";
    expect(refusal(await startWith({ projectId: on.projectId, ownCopy: true, mode: "fix" }))).toEqual([400, "mode_refused", talks]);
    expect(refusal(await startWith({ projectId: on.projectId, mode: "review" }))).toEqual([400, "mode_refused", talks]);
    expect(refusal(await startWith({ projectId: on.projectId, model: undefined }))).toEqual([400, "model_unavailable", "opencode takes no model by itself. Pick one for this chat."]);
    // Nobody is signed in there, so the list has none of its models.
    expect(refusal(await startWith({ projectId: on.projectId, model: "google/gemini-3.5-pro" }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
    expect(refusal(await change(id, { backend: "claude-acp" }))).toEqual([400, "model_unavailable", STAYS]);
    expect(await now()).toEqual(before);
  });

  test("somebody signs out: the start says so at once, a session that is opened again says so too, and after a sign-in both go on", async () => {
    const id = await started({ projectId: on.projectId });
    await ended(id);
    expect((await entry())?.state).toBe("ready");
    const own = { env: bench.env, passedOn: [THIS_KIND], machine: [] };
    expect(await signOutOpencode("anthropic", own)).toEqual(["anthropic"]);
    // One of two: opencode is ready, and has none of its models any more.
    expect(refusal(await startWith({ projectId: on.projectId }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
    expect(await signOutOpencode(undefined, own)).toEqual(["chatgpt"]);
    const sessions = (await on.phone.send("GET", "/app/v1/sessions")).json.sessions.length;
    expect(refusal(await startWith({ projectId: on.projectId }, "hello", "signed-out"))).toEqual([400, "backend_unavailable", SIGNED_OUT]);
    expect(await entry()).toMatchObject({ state: "not_signed_in", hint: SIGNED_OUT });
    expect((await on.phone.send("GET", "/app/v1/sessions")).json.sessions).toHaveLength(sessions);
    await signedIn(bench, "anthropic");
    expect((await opencodeSignIns(own)).names).toEqual(["anthropic"]);
    const again = await startWith({ projectId: on.projectId }, "hello", "signed-out");
    expect(again.status).toBe(200);
    await ended(again.json.id);
    expect((await entry())?.state).toBe("ready");
    expect((await say(id, "and now")).status).toBe(200);
    await waitFor(() => told().includes("and now"), "the message at the model", 30_000);
  });

  test("something that no look had seen: the start says it, keeps it, and the list has it from then on", async () => {
    // What opencode keeps is gone: what the last look found counts for an hour.
    expect((await entry())?.state).toBe("ready");
    const data = join(bench.state, "opencode/data/opencode");
    renameSync(data, join(bench.root, "kept"));
    writeFileSync(data, "");
    const refused = refusal(await startWith({ projectId: on.projectId }, "go", "the-same"));
    expect(refused).toEqual([502, "start_failed", "opencode did not start. The reason is in monadd's log on the computer."]);
    // From then on the list says it too, and a start does not get so far.
    await waitFor(async () => (await entry())?.state === "unreachable", "the look after it");
    expect(refusal(await startWith({ projectId: on.projectId }))).toEqual([400, "backend_unavailable", "opencode does not start. For the reason run on the computer: monad harness"]);
    rmSync(data);
    renameSync(join(bench.root, "kept"), data);
    expect(refusal(await startWith({ projectId: on.projectId }, "go", "the-same"))).toEqual(refused);
    expect((await startWith({ projectId: on.projectId })).status).toBe(200);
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
      await waitFor(() => told().includes(text), "the message at the model", 30_000);
      await waitFor(async () => (await summary(id)).state === "idle", "the end of the answer");
      await waitFor(() => left().length === 0, "the end of the program");
    }
    expect([told().split("after the restart").length, told().split('"go"').length]).toEqual([2, 2]);
    expect(bench.outside).toEqual([]);
  });
});
