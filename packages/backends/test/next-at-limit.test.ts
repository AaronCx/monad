import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiOf, type BackendFactory, COMPANY_MARK, type NextAi, type NextAis, STORY_BEGINS } from "@aaroncx/engine";
import type { ErrorPayload } from "@aaroncx/protocol";
import { createClaudeBackend, createClaudeLocalBackend, createCodexBackend, resolveClaudeAgentBin } from "../src/index.ts";
import { createClaudeDoor } from "../src/native/claude-door.ts";
import { MODEL, ollamaThatDoes, SIZE, TOKEN } from "./fixtures/claude-local.ts";
import { type CodexBench, codexBench, THIS_KIND } from "./fixtures/codex.ts";
import { type CodexMonad, monadWith } from "./fixtures/codex-monad.ts";
import { command, patch } from "./fixtures/fake-responses.ts";
import { type FakeModelApi, fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { closeVendor, makePlace, type Place } from "./fixtures/vendor-turn.ts";
import { alive } from "./native/helpers.ts";

/**
 * A chat whose AI is at its limit in the middle of its work, and the next one that goes on, each with its pinned program against a server on
 * loopback: what these servers get, and what is on the disk. What the chat says of it in every other case is next-at-limit.test.ts's in
 * the engine.
 */

setDefaultTimeout(120_000);

const closers: Array<() => unknown> = [];
beforeEach(() => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  closers.push(() => log.mockRestore());
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

const entry = (backend: string, name: string, mark = COMPANY_MARK): NextAi => ({ ai: aiOf(backend), backend, name, ask: `${name} gets this chat.`, mark, agreedAt: "2026-12-31T10:00:00.000Z" });
const OURS = "this computer";
const CLAUDE = entry("claude-acp", "Claude");
const CODEX = entry("codex-acp", "Codex");
const LOCAL = entry(`claude-local:ollama/${MODEL}`, MODEL, OURS);
/** Every one of the list can go on. */
const NEXT: NextAis = { allows: () => true, receiverOf: ({ mark, ask }) => ({ mark, ask }), whyNotNow: async () => undefined, clean: (text) => text };

const MESSAGE = "Write the two lines of the poem.";
/** How often words stand in something that was sent to a server. */
const times = (sent: unknown, words: string) => JSON.stringify(sent).split(JSON.stringify(words).slice(1, -1)).length - 1;
/** The lines that the person gets to read, without the time of day in them. */
const lines = (monad: CodexMonad, id: string) => monad.told(id).map((line) => line.replace(/until .*?\. /, "until then. "));

/** A bench for Codex, and beside it a home for Claude Code. Neither reaches another computer: what it wants there is in `bench.outside`. */
function setUp(): { bench: CodexBench; place: Place; claudesPrograms: () => number[] } {
  const bench = codexBench();
  closers.push(() => bench.close());
  const place = makePlace();
  closers.push(() => place.remove());
  const pids = `${place.vendor}.pids`;
  return { bench, place, claudesPrograms: () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []) };
}

function monadOf({ bench, place }: { bench: CodexBench; place: Place }, backends: Record<string, BackendFactory>, list: NextAi[]): CodexMonad {
  const codex = createCodexBackend({ env: bench.env, testServer: bench.model.url, passedOn: [THIS_KIND], stderr: "ignore" });
  const all: Record<string, BackendFactory> = { "codex-acp": codex, ...backends };
  const monad = monadWith(bench, (session, hooks, signal) => (all[session.backend] as BackendFactory)(session, hooks, signal), {
    next: NEXT,
    receiverOf: (backend) => (backend === LOCAL.backend ? { mark: OURS, ask: LOCAL.ask } : undefined),
  });
  closers.push(() => closeVendor(place, () => monad.stop()));
  monad.store.next.set(list);
  return monad;
}

/** What the programs get of this computer's way out, which leads nowhere. */
const cutOff = ({ env }: CodexBench) => ({ HTTP_PROXY: env.HTTPS_PROXY, HTTPS_PROXY: env.HTTPS_PROXY, ALL_PROXY: env.HTTPS_PROXY, NO_PROXY: "127.0.0.1" });

/** Claude Code as it starts for a person, with this server in place of Anthropic's. */
const claudeAt = (api: FakeModelApi, { bench, place }: { bench: CodexBench; place: Place }): BackendFactory =>
  createClaudeBackend({
    command: [process.execPath, resolveClaudeAgentBin()],
    // Signed in to a plan, since a key never has a limit of this kind.
    env: { ...vendorEnv(place.home, api), ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "made-up", CLAUDE_CODE_EXECUTABLE: place.vendor, ...cutOff(bench) },
    stderr: "ignore",
    commandEnvFile: join(place.root, "monad's own.sh"),
  });

/** As OpenAI's server says it to somebody with a ChatGPT plan whose five hours are used up. */
const codexUsedUp = (resetsAt: number): CodexBench["model"]["refuse"] => ({
  status: 429,
  body: { error: { type: "usage_limit_reached", message: "over", plan_type: "pro", resets_at: resetsAt } },
  headers: { "x-codex-rate-limit-reached-type": "rate_limit_reached", "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(resetsAt) },
});

/** As Anthropic's server says it to somebody with a plan whose five hours are used up. */
function usedUp(resetsAt: number): Response {
  const head = "anthropic-ratelimit-unified";
  const headers = {
    [`${head}-status`]: "rejected",
    [`${head}-representative-claim`]: "five_hour",
    [`${head}-reset`]: String(resetsAt),
    [`${head}-5h-status`]: "rejected",
    [`${head}-5h-utilization`]: "1.0",
    [`${head}-5h-reset`]: String(resetsAt),
    [`${head}-7d-status`]: "allowed",
    [`${head}-7d-utilization`]: "0.4",
    [`${head}-7d-reset`]: String(resetsAt + 86_400),
  };
  return Response.json({ type: "error", error: { type: "rate_limit_error", message: "over" } }, { status: 429, headers });
}

describe.skipIf(VENDOR === undefined)("at a limit in the middle of the work", () => {
  test("Codex goes on for Claude Code: its server gets the record once and the message once, and works on the same files", async () => {
    const { bench, place, claudesPrograms } = setUp();
    const poem = join(bench.repo, "poem.txt");
    const write: ToolCall = { name: "Write", input: { file_path: poem, content: "The heron waits.\n" } };
    const api = fakeModelApi([write]);
    closers.push(() => api.stop());
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3_600;
    api.refuse = (at) => (at === 0 ? undefined : usedUp(resetsAt));
    const monad = monadOf({ bench, place }, { "claude-acp": claudeAt(api, { bench, place }) }, [CLAUDE, CODEX]);
    /** As Codex's server gets its first request: how often Claude Code was started until then, and whether one still runs. */
    const claudes: Array<[number, boolean]> = [];
    bench.model.next.push(() => {
      claudes.push([claudesPrograms().length, claudesPrograms().some(alive)]);
      return patch("*** Update File: poem.txt", "@@", " The heron waits.", "+The water is still.");
    });

    const id = await monad.open({ backend: "claude-acp" });
    monad.send(id, MESSAGE);
    await monad.answer(id, "allow_once");
    await monad.answer(id, "allow_once"); // The change of Codex.
    await monad.idle(id);

    expect(lines(monad, id)).toEqual([`prompt: ${MESSAGE}`, "notice: Claude is at its limit until then. Codex goes on here with your message.", "turn_ended: end_turn"]);
    const { handover } = monad.store.replayKinds(id, ["error"])[0]?.payload as ErrorPayload;
    expect(handover).toEqual({
      why: "limit",
      from: { backend: "claude-acp", name: "Claude" },
      to: { backend: "codex-acp", name: "Codex" },
      until: new Date(resetsAt * 1000).toISOString(),
      said: expect.stringMatching(/^You've hit your /),
      prompt: monad.store.replayKinds(id, ["prompt"])[0]?.seq,
    });
    expect([readFileSync(poem, "utf8"), claudes]).toEqual(["The heron waits.\nThe water is still.\n", [[claudesPrograms().length, false]]]);
    expect(api.asked.length).toBe(2); // Claude Code did not try again.

    const [first, second] = bench.model.requests.map(({ input }) => input);
    for (const input of [first, second]) {
      expect([times(input, STORY_BEGINS), times(input, MESSAGE)]).toEqual([2, 1]); // The record has such a line above and one below.
    }
    const texts = ((first as Array<{ role?: string; content?: Array<{ text?: string }> }>) ?? []).flatMap(({ role, content }) => (role === "user" && Array.isArray(content) ? content.map(({ text }) => text ?? "") : []));
    const [record, message] = texts.slice(-2) as [string, string];
    expect([record.startsWith(STORY_BEGINS), message]).toEqual([true, MESSAGE]);
    expect([record.includes("Write poem.txt"), record.includes("You've hit your")]).toEqual([true, false]);

    // It is Codex's chat now, and the record is in it already.
    monad.send(id, "And a third line?");
    await monad.idle(id);
    const last = bench.model.requests.at(-1)?.input;
    expect([times(last, STORY_BEGINS), times(last, MESSAGE), times(last, "And a third line?")]).toEqual([2, 1, 1]);
    expect([monad.store.get(id)?.backend, api.asked.length, claudesPrograms().length]).toEqual(["codex-acp", 2, claudes[0]?.[0]]);
  });

  /** The chat in which Claude wrote the first line of the poem and was at its limit, and Codex the second one, with Claude brought back. */
  const broughtBack = async () => {
    const { bench, place } = setUp();
    const poem = join(bench.repo, "poem.txt");
    const api = fakeModelApi([{ name: "Write", input: { file_path: poem, content: "The heron waits.\n" } }]);
    closers.push(() => api.stop());
    const isAtLimit = { now: true };
    api.refuse = (at) => (at > 0 && isAtLimit.now ? usedUp(Math.floor(Date.now() / 1000) + 3 * 3_600) : undefined);
    const monad = monadOf({ bench, place }, { "claude-acp": claudeAt(api, { bench, place }) }, [CODEX]);
    bench.model.next.push(() => patch("*** Update File: poem.txt", "@@", " The heron waits.", "+The water is still."));
    const id = await monad.open({ backend: "claude-acp" });
    monad.send(id, MESSAGE);
    await monad.answer(id, "allow_once");
    const conversation = monad.store.get(id)?.agentSessionId as string;
    await monad.answer(id, "allow_once"); // The change of Codex.
    await monad.idle(id);
    const asked = [api.asked.length, bench.model.requests.length];
    expect(await monad.manager.goBack(id)).toBe(true);
    await Bun.sleep(300);
    expect([[api.asked.length, bench.model.requests.length], lines(monad, id).at(-1)]).toEqual([asked, "notice: Claude goes on here from your next message. It hears what Codex did."]);
    expect(monad.store.get(id)).toMatchObject({ backend: "claude-acp", agentSessionId: conversation });
    /** The conversation as Claude's server got it last, without what Claude Code says of the computer and of its tools. */
    const last = (): string[] => {
      const bodies = api.sent.map((text) => JSON.parse(text) as { tools?: Array<{ name: string }>; messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> });
      const messages = bodies.filter(({ tools }) => tools?.some(({ name }) => name === "Write")).at(-1)?.messages ?? [];
      return messages.filter(({ role }) => role !== "system").flatMap(({ role, content }) => (typeof content === "string" ? [`${role}: ${content}`] : content.map(({ type, text, name }) => `${role}: ${text ?? name ?? type}`)));
    };
    return { bench, place, api, monad, id, isAtLimit, conversation, last };
  };
  /** Takes the file away that one of them keeps a conversation in, which is somewhere under this folder. */
  const loses = (folder: string, conversation: string) => {
    const [file = "", ...more] = (readdirSync(folder, { recursive: true }) as string[]).filter((name) => name.endsWith(".jsonl") && name.includes(conversation));
    expect([file === "", more]).toEqual([false, []]);
    rmSync(join(folder, file));
  };

  test("back with Claude Code: its server gets what Codex did and the new message, in the conversation that it had", async () => {
    const { monad, id, isAtLimit, conversation, last } = await broughtBack();
    isAtLimit.now = false;
    monad.send(id, "Thanks. Is it done?");
    await monad.idle(id);
    expect(lines(monad, id).slice(-2)).toEqual(["prompt: Thanks. Is it done?", "turn_ended: end_turn"]);
    expect([monad.store.get(id)?.backend, monad.store.get(id)?.agentSessionId]).toEqual(["claude-acp", conversation]);

    const said = last();
    const at = (words: string) => said.findIndex((text) => text.includes(words));
    // Its own part is its conversation: the message, its call, and what came of that. Then the record of Codex's part, and the message.
    expect([at(MESSAGE), at("assistant: Write"), at(`user: ${STORY_BEGINS}`), at("user: Thanks. Is it done?")].every((place, n, all) => place > (all[n - 1] ?? -1))).toBe(true);
    const record = said[at(`user: ${STORY_BEGINS}`)] as string;
    expect([record.includes("you reached your limit in this chat. Then Codex went on with it"), record.includes("poem.txt"), record.includes("Write poem.txt")]).toEqual([true, true, false]);
    expect([times(said, MESSAGE), times(said, STORY_BEGINS), times(said, "Thanks. Is it done?")]).toEqual([1, 2, 1]);
  });

  test("back with Claude Code, whose conversation is gone: it hears all of the chat, and the log does not say that it knows nothing", async () => {
    const { place, monad, id, isAtLimit, conversation, last } = await broughtBack();
    loses(join(place.home, ".claude"), conversation);
    isAtLimit.now = false;
    monad.send(id, "Thanks. Is it done?");
    await monad.idle(id);
    expect(lines(monad, id).slice(-3)).toEqual([
      "prompt: Thanks. Is it done?",
      expect.stringMatching(/^error: vendor session\/load failed; starting a fresh session, and monad tells it what was said before\. The error was: /),
      "turn_ended: end_turn",
    ]);
    const record = last().find((text) => text.includes(STORY_BEGINS)) as string;
    expect([times(last(), MESSAGE), record.includes(MESSAGE), record.includes("Write poem.txt"), last().at(-1)]).toEqual([1, true, true, "user: Thanks. Is it done?"]);
  });

  test("its limit holds still: Codex goes on once more, and hears all of the chat where its own conversation is gone", async () => {
    const { bench, api, monad, id } = await broughtBack();
    api.refuseBeside = () => api.refuse?.(api.asked.length);
    const codexs = monad.store.next.ofSession(id).find(({ ai }) => ai === CODEX.ai)?.agentSessionId as string;
    loses(join(bench.codexHome, "sessions"), codexs);
    const asked = api.asked.length;
    monad.send(id, "And a third line?");
    await monad.idle(id);
    expect(lines(monad, id).slice(-4)).toEqual([
      "prompt: And a third line?",
      "notice: Claude is at its limit until then. Codex goes on here with your message.",
      "error: Codex does not have this conversation any more. A new one begins here, and monad tells it what was said before.",
      "turn_ended: end_turn",
    ]);
    const input = bench.model.requests.at(-1)?.input;
    expect([times(input, MESSAGE), times(input, "Write poem.txt"), times(input, "And a third line?"), api.asked.length - asked]).toEqual([1, 1, 1, 1]);
  });

  test("Claude Code on a local model goes on for Codex, and asks its door for nothing before the chat is its own", async () => {
    const { bench, place } = setUp();
    const poem = join(bench.repo, "poem.txt");
    writeFileSync(poem, "The heron waits.\n");
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3_600;
    bench.model.refuse = codexUsedUp(resetsAt);
    const server = ollamaThatDoes({ steps: [{ name: "Write", input: { file_path: join(bench.repo, "second.txt"), content: "The water is still.\n" } }] });
    closers.push(() => server.stop());
    const door = createClaudeDoor({ env: { MONAD_HOME: join(place.root, "monad"), MONAD_OLLAMA_PORT: server.port } });
    /** Whose chat it is at each request to the door, and where it agreed that it goes: what monadd's door asks before it answers (chatOf in main.ts). */
    const chats: unknown[] = [];
    let id = "";
    const monadd = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        chats.push([monad.manager.get(id)?.backend, monad.store.agreed(id).get("ollama")]);
        return new URL(request.url).pathname.endsWith("/v1/messages") ? await door(`native:ollama/${MODEL}`, await request.json(), request.signal) : Response.json({}, { status: 404 });
      },
    });
    closers.push(() => monadd.stop(true));
    const stateDir = join(place.root, "monad");
    mkdirSync(stateDir);
    const local = createClaudeLocalBackend({
      localModel: async () => ({ address: `http://127.0.0.1:${monadd.port}/claude/s`, token: TOKEN, model: MODEL, size: SIZE, answer: 10_000 }),
      stateDir,
      managed: join(place.root, "administrator"),
      stderr: "ignore",
      env: { HOME: place.home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", CLAUDE_CODE_EXECUTABLE: place.vendor, DISABLE_AUTOUPDATER: "1", ...cutOff(bench) },
    });
    const monad = monadOf({ bench, place }, { [LOCAL.backend]: local }, [CODEX, LOCAL]);

    id = await monad.open();
    monad.send(id, MESSAGE);
    await monad.answer(id, "allow_once");
    await monad.idle(id);

    expect(lines(monad, id)).toEqual([`prompt: ${MESSAGE}`, `notice: Codex is at its limit until then. ${MODEL} goes on here with your message.`, "turn_ended: end_turn"]);
    expect([readFileSync(poem, "utf8"), readFileSync(join(bench.repo, "second.txt"), "utf8")]).toEqual(["The heron waits.\n", "The water is still.\n"]);
    expect(chats.length).toBeGreaterThan(1);
    expect(chats).toEqual(chats.map(() => [LOCAL.backend, OURS]));
    const [first] = server.chats().map(({ body }) => body);
    expect([times(first, MESSAGE), bench.model.requests.length]).toEqual([1, 1]);
  });
});

/** Codex starts here as it does for a person, and who goes on for it is scripted: one that says "done". */
test.skipIf(process.platform === "win32")("a command that Codex left running: the chat says that it runs where Codex stays, and it ends where another one goes on", async () => {
  const { bench, place } = setUp();
  const done: BackendFactory = async (_session, hooks) => {
    hooks.setAgentSessionId("scripted");
    return {
      prompt: async (_params, beforeSend) => {
        beforeSend();
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      close: async () => {},
    };
  };
  const monad = monadOf({ bench, place }, { "claude-acp": done }, []);
  /** Whether the command that leaves these marks leaves more of them within a second. */
  const runs = async (marks: string): Promise<boolean> => {
    const size = () => statSync(join(bench.repo, marks), { throwIfNoEntry: false })?.size ?? 0;
    const before = size();
    await Bun.sleep(1_000);
    return size() > before;
  };
  const RUNS = expect.stringMatching(/^notice: A command that Codex started still runs\. It ends when you stop Codex's next answer/);
  const atLimit = async (marks: string, list: NextAi[]): Promise<string> => {
    monad.store.next.set(list);
    bench.model.refuse = undefined;
    bench.model.next.push(() => {
      bench.model.refuse = codexUsedUp(Math.floor(Date.now() / 1000) + 3 * 3_600);
      return command(`while true; do echo x >> ${marks}; sleep 0.1; done`, { yield_time_ms: 1_000 });
    });
    const id = await monad.open();
    monad.send(id, "Start the server.");
    await monad.answer(id, "allow_once");
    await monad.idle(id);
    return id;
  };

  const stays = await atLimit("stays", []);
  expect(lines(monad, stays)).toEqual(["prompt: Start the server.", RUNS, expect.stringMatching(/^error: /)]);
  expect(await runs("stays")).toBe(true);
  await monad.manager.close(stays);

  const ends = await atLimit("ends", [CLAUDE]);
  expect(lines(monad, ends)).toEqual(["prompt: Start the server.", "notice: Codex is at its limit until then. Claude goes on here with your message.", "turn_ended: end_turn"]);
  expect(await runs("ends")).toBe(false);
});
