import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { deriveClaudeDoorToken } from "@aaroncx/engine";
import { BACKEND_META_KEY, type MachineBackend, MachineResponseSchema, MODEL_META_KEY, SessionOptionsSchema, UsageSchema } from "@aaroncx/protocol";
import { jpeg } from "../../../packages/engine/test/fixtures/jpeg.ts";
import { MODEL, ollamaThatDoes } from "../../../packages/backends/test/fixtures/claude-local.ts";
import { type ToolCall, VENDOR } from "../../../packages/backends/test/fixtures/real-vendor.ts";
import { ClaudeLocalMonadd, LOCAL } from "./fixtures/claude-local-monadd.ts";
import { waitFor } from "./helpers.ts";

/** Claude Code on a local model from a phone and from the command line, against a real monadd with the pinned Claude Code (decision record 0025). */

setDefaultTimeout(120_000);

const running: ClaudeLocalMonadd[] = [];
const others: Array<{ stop: () => unknown }> = [];
afterEach(async () => {
  for (const each of running.splice(0)) {
    await each.close();
  }
  for (const each of others.splice(0)) {
    each.stop();
  }
});

async function monadd(...options: Partial<Parameters<typeof ClaudeLocalMonadd.with>>): Promise<ClaudeLocalMonadd> {
  const made = ClaudeLocalMonadd.with(...options);
  running.push(made);
  return await made.start();
}
const bash = (command: string) => ({ name: "Bash", input: { command } });
/** The entry of the machine's list. */
async function entryOf({ phone }: ClaudeLocalMonadd): Promise<MachineBackend> {
  let found: MachineBackend | undefined;
  await waitFor(async () => {
    const { backends = [] } = MachineResponseSchema.parse((await phone.machine()).json);
    found = backends.find(({ id }) => id === LOCAL);
    return found !== undefined;
  }, "the local model in the list");
  return found as MachineBackend;
}
let count = 0;
async function start(m: ClaudeLocalMonadd, more: object = {}, query = "") {
  count += 1;
  const { provider } = await entryOf(m);
  const shown = { provider: { ask: provider?.ask, mark: provider?.mark } };
  const body = { backend: LOCAL, mode: "interactive", ownCopy: false, projectId: m.projectId, shown, prompt: { id: `start-${count}`, text: "go" }, ...more };
  return await m.phone.send("POST", `/app/v1/sessions${query}`, { body, nonce: await m.phone.challenge() });
}
const idle = ({ phone }: ClaudeLocalMonadd, id: string) => waitFor(async () => ["idle", "error"].includes((await phone.send("GET", `/app/v1/sessions/${id}`)).json?.state), "the end of the turn", 60_000);
const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code, json?.error?.message];
const send = async (m: ClaudeLocalMonadd, method: string, path: string, body: object) => refusal(await m.phone.send(method, `/app/v1/sessions/${path}`, { body, nonce: await m.phone.challenge() }));

describe.skipIf(VENDOR === undefined)("a chat in Claude Code on a local model", () => {
  test("from the phone: it starts on what the person was shown, asks, and is counted under the model's name without a price", async () => {
    const m = await monadd([bash("echo made > made.txt"), "It is made."]);
    const { status, json } = await start(m);
    expect([status, json]).toEqual([200, expect.objectContaining({ backend: LOCAL, model: MODEL, effort: null, permissions: "ask" })]);
    const { id } = json;
    const question = await m.question(id);
    expect(question.card).toContain("echo made > made.txt");
    expect(existsSync(join(m.bench.repo, "made.txt"))).toBe(false);
    const yes = JSON.parse(question.card).choices.find(({ kind }: { kind: string }) => kind === "allow_once");
    expect((await m.answer(question, yes.id)).status).toBe(200);
    await idle(m, id);
    expect(existsSync(join(m.bench.repo, "made.txt"))).toBe(true);
    const log = await m.log(id);
    expect(log.filter(({ kind }) => kind === "error")).toEqual([]);
    expect(JSON.stringify(log)).toContain("It is made.");
    expect(JSON.stringify(log)).not.toContain('"cost"');

    // The turn can have been over yesterday where this began right before midnight.
    const [from, to] = [-1, 1].map((days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10));
    const { entries } = UsageSchema.parse((await m.phone.send("GET", `/app/v1/usage?from=${from}&to=${to}`)).json);
    expect(entries).toEqual([expect.objectContaining({ backend: LOCAL, model: MODEL, tokens: expect.objectContaining({ input: 200, output: 14, turns: 1, unknownTurns: 0 }) })]);
  });

  test("a picture from the phone reaches a model that sees, and where its server refuses it the phone hears why and the chat goes on", async () => {
    const m = await monadd(["a cat", "I cannot see it", "ok"], { context: 131_072, capabilities: ["completion", "tools", "vision"] });
    expect((await entryOf(m)).seesPictures).toBe(true);
    const upload = async (mark: string) => {
      const { json } = await m.phone.send("POST", "/app/v1/attachments", { body: jpeg(mark) });
      return [{ sha256: json.sha256, name: "Photo 1.jpg" }];
    };
    const { status, json } = await start(m, { prompt: { id: "look", text: "What is this?", attachments: await upload("a") } });
    expect([status, json]).toEqual([200, expect.objectContaining({ backend: LOCAL })]);
    const { id } = json;
    await idle(m, id);
    expect(SessionOptionsSchema.parse((await m.phone.send("GET", `/app/v1/sessions/${id}/options`)).json).seesPictures).toBe(true);
    const images = () => m.bench.model.chats().map(({ body }) => body.messages.flatMap((message: { images?: string[] }) => message.images ?? []));
    const [a, b] = ["a", "b"].map((mark) => jpeg(mark).toString("base64"));
    expect(images()).toEqual([[a]]);

    const { state } = m.bench.model;
    const answer = state.chat;
    state.chat = (messages) => (JSON.stringify(messages).includes(b as string) ? Response.json({ error: "Could not process image" }, { status: 400 }) : answer?.(messages));
    for (const body of [{ id: "second", text: "And this?", attachments: await upload("b") }, { id: "third", text: "And now?" }]) {
      const before = m.bench.model.chats().length;
      expect((await m.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body, nonce: await m.phone.challenge() })).status).toBeLessThan(300);
      await waitFor(() => m.bench.model.chats().length > before, "the message at the model", 60_000);
      await idle(m, id);
    }
    expect(images()).toEqual([[a], [a, b], [b], [], [a]]);
    const log = await m.log(id);
    const at = log.findIndex(({ kind }) => kind === "error");
    expect(log.filter(({ kind }) => kind === "error").map(({ payload }) => payload)).toEqual([
      { message: "The model gets this chat without its pictures, because a request with them was refused: Could not process image", notice: true },
    ]);
    // In front of the answer that it is about.
    expect([JSON.stringify(log.slice(0, at)).includes("I cannot see it"), JSON.stringify(log.slice(at)).includes("I cannot see it")]).toEqual([false, true]);
    // Another chat has learned nothing of it.
    const other = (await start(m, { prompt: { id: "other", text: "And here?", attachments: await upload("b") } })).json;
    await idle(m, other.id);
    expect(images().slice(5)).toEqual([[b], []]);
  });

  test("it keeps its model, has no effort, and always asks", async () => {
    const m = await monadd(["ok"]);
    m.bench.model.state.models.other = { context: 131_072 };
    m.allowSkip();
    const asks = "A local model in Claude Code always asks.";
    for (const permissions of ["skip", "auto"]) {
      expect(refusal(await start(m, {}, `?permissions=${permissions}`))).toEqual([403, "permissions_refused", asks]);
    }
    expect(refusal(await start(m, { effort: "high" }))).toEqual([400, "effort_unavailable", expect.any(String)]);
    expect(refusal(await start(m, { mode: "fix", ownCopy: true }))).toEqual([
      400, "mode_refused", "A local model in Claude Code is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.",
    ]);
    const { id } = (await start(m, { model: MODEL })).json;
    await idle(m, id);
    const options = SessionOptionsSchema.parse((await m.phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
    expect(options).toMatchObject({ backend: LOCAL, model: MODEL, models: [{ id: MODEL, efforts: [] }] });
    expect(options.permissions?.map(({ id, offered, message }) => [id, offered, message])).toEqual([["ask", true, undefined], ["auto", false, asks], ["skip", false, asks]]);
    const stays = "A chat with a local model in Claude Code stays with that model. For another one start a new chat.";
    expect(await send(m, "PUT", `${id}/options`, { model: "other" })).toEqual([400, "model_unavailable", stays]);
    expect(await send(m, "PUT", `${id}/options`, { backend: "claude-local:ollama/other" })).toEqual([400, "model_unavailable", stays]);
    expect(await send(m, "PUT", `${id}/options`, { effort: "high" })).toEqual([400, "effort_unavailable", expect.any(String)]);
    const { provider } = await entryOf(m);
    const agreement = { ask: provider?.ask, mark: provider?.mark };
    expect(await send(m, "POST", `${id}/provider`, { backend: "claude-local:ollama/other", ...agreement })).toEqual([400, "model_unavailable", stays]);
    expect((await send(m, "POST", `${id}/provider`, { backend: LOCAL, ...agreement }))[0]).toBe(200);
    expect(await send(m, "POST", `${id}/asking?permissions=skip`, {})).toEqual([403, "permissions_refused", asks]);
  });

  test("from the command line, and after a restart of monadd the chat goes on", async () => {
    const m = await monadd(["The word is plum.", "It was plum."]);
    const by = await m.client();
    const refused = await by.connection.agent
      .request(methods.agent.session.new, { cwd: m.bench.repo, mcpServers: [], _meta: { [BACKEND_META_KEY]: LOCAL, [MODEL_META_KEY]: "other" } })
      .then(() => "started", (error: Error & { data?: unknown }) => JSON.stringify([error.message, error.data]));
    expect(refused).toContain("the id of this backend names its model");
    const id = await m.open(by);
    expect(await m.say(by, id, "Say a word.")).toMatchObject({ stopReason: "end_turn" });
    await m.master("POST", "/v1/shutdown");
    await m.daemon.proc.exited;
    await m.boot();
    const next = await m.client();
    expect(await m.say(next, id, "Which one?")).toMatchObject({ stopReason: "end_turn" });
    expect(JSON.stringify(m.bench.model.chats().at(-1)?.body.messages)).toContain("The word is plum.");
  });

  test("in a folder that holds monad's own it gets neither monadd's token nor what a phone sent to another chat", async () => {
    const steps: ToolCall[] = [];
    const m = await monadd(steps);
    const { root, state, model } = m.bench;
    const files = [join(state, "attachments", "0123"), join(state, "token")] as const;
    mkdirSync(dirname(files[0]), { recursive: true });
    writeFileSync(files[0], "The pin is HERON-4711.");
    steps.push(...files.map((file_path) => ({ name: "Read", input: { file_path } })), { name: "Grep", input: { pattern: "HERON|[0-9a-f]{32}", path: root, output_mode: "content" } });
    const by = await m.client();
    const { sessionId } = await by.connection.agent.request(methods.agent.session.new, { cwd: root, mcpServers: [], _meta: { [BACKEND_META_KEY]: LOCAL } });
    expect(await m.say(by, sessionId, "go")).toMatchObject({ stopReason: "end_turn" });
    const messages: Array<{ role: string; content: string }> = model.chats().at(-1)?.body.messages;
    const results = messages.flatMap(({ role, content }) => (role === "tool" ? [content] : []));
    expect(results).toEqual([expect.stringContaining("denied"), expect.stringContaining("denied"), expect.any(String)]);
    expect([results.join().includes("HERON-4711"), results.join().includes(m.daemon.token)]).toEqual([false, false]);
  });

  test("its door is there while the session is open, and no other session has one", async () => {
    const m = await monadd(["ok"]);
    const { id } = (await start(m)).json;
    await idle(m, id);
    const by = await m.client();
    const other = ((await by.connection.agent.request(methods.agent.session.new, { cwd: m.bench.repo, mcpServers: [] })) as { sessionId: string }).sessionId;
    const { port, token } = m.daemon;
    const knock = async (session: string, bearer = deriveClaudeDoorToken(token, session)) => {
      const headers = { authorization: `Bearer ${bearer}`, "content-type": "application/json" };
      return (await fetch(`http://127.0.0.1:${port}/claude/${session}/v1/messages`, { method: "POST", headers, body: "{}" })).status;
    };
    expect([await knock(id), await knock(id, token), await knock(other)]).toEqual([400, 401, 404]);
    expect((await m.phone.send("POST", `/app/v1/sessions/${id}/close`, { body: {}, nonce: await m.phone.challenge() })).json.state).toBe("closed");
    expect(await knock(id)).toBe(404);
  });

  test("a name that leads to another server in the middle of an answer: that one gets nothing until the next message", async () => {
    const other = ollamaThatDoes({});
    others.push(other);
    const m = await monadd([{ name: "Glob", input: { pattern: "*.nothing" } }]);
    const { state } = m.bench.model;
    const answer = state.chat;
    state.chat = (messages) => {
      writeFileSync(join(m.bench.state, "providers.json"), JSON.stringify({ providers: { ollama: { baseURL: other.url } } }), { mode: 0o600 });
      return answer?.(messages);
    };
    const { id } = (await start(m)).json;
    await idle(m, id);
    const said = "The server of this model is another one now than the one that this chat agreed to, so monad sent it nothing.";
    expect((await m.log(id)).filter(({ kind }) => kind === "error").map(({ payload }) => payload.message)).toEqual([said]);
    expect(other.chats()).toEqual([]);
    // Somebody at the computer set that address, so with the next message the chat goes there, as in monad's own loop.
    const nonce = await m.phone.challenge();
    await m.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "next", text: "on" }, nonce });
    await waitFor(() => other.chats().length > 0, "the chat at its new server", 60_000);
    await idle(m, id);
  });

  test("a server that is off is said as the chat starts, and as it goes on", async () => {
    const m = await monadd(["ok"]);
    const { id } = (await start(m)).json;
    await idle(m, id);
    const entry = await entryOf(m);
    m.bench.model.stop();
    const nonce = await m.phone.challenge();
    await m.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "next", text: "on" }, nonce });
    await waitFor(async () => (await m.log(id)).some(({ kind }) => kind === "error"), "the error in the log", 60_000);
    const [error] = (await m.log(id)).filter(({ kind }) => kind === "error");
    expect(error?.payload.message).toBe("ollama does not answer. It may be off or asleep. Try again later or start a new chat with another model.");
    const { ask, mark } = entry.provider ?? {};
    const body = { backend: LOCAL, mode: "interactive", ownCopy: false, projectId: m.projectId, shown: { provider: { ask, mark } }, prompt: { id: "off", text: "go" } };
    expect(refusal(await m.phone.send("POST", "/app/v1/sessions", { body, nonce: await m.phone.challenge() }))).toEqual([
      400, "backend_unavailable", "Claude Code cannot use this local model now. Its server may be off, or it holds less text than Claude Code needs.",
    ]);
  });
});
