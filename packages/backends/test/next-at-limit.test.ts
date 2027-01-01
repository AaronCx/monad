import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiOf, type BackendFactory, COMPANY_MARK, type NextAi, type NextAis, STORY_BEGINS } from "@aaroncx/engine";
import type { ErrorPayload } from "@aaroncx/protocol";
import { createClaudeBackend, createClaudeLocalBackend, createCodexBackend, resolveClaudeAgentBin } from "../src/index.ts";
import { createClaudeDoor } from "../src/native/claude-door.ts";
import { MODEL, ollamaThatDoes, SIZE, TOKEN } from "./fixtures/claude-local.ts";
import { type CodexBench, codexBench, THIS_KIND } from "./fixtures/codex.ts";
import { type CodexMonad, monadWith } from "./fixtures/codex-monad.ts";
import { command, patch } from "./fixtures/fake-responses.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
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
    const claude = createClaudeBackend({
      command: [process.execPath, resolveClaudeAgentBin()],
      // Signed in to a plan, since a key never has a limit of this kind.
      env: { ...vendorEnv(place.home, api), ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "made-up", CLAUDE_CODE_EXECUTABLE: place.vendor, ...cutOff(bench) },
      stderr: "ignore",
      commandEnvFile: join(place.root, "monad's own.sh"),
    });
    const monad = monadOf({ bench, place }, { "claude-acp": claude }, [CLAUDE, CODEX]);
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
