import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatedLook, HarnessLook, OpencodeReceiver } from "@aaroncx/backends";
import { keysOut, nativeSetup, type ServerLook } from "@aaroncx/backends/native";
import { COMPANY_MARK, type NextAi, OLLAMA_MARK, Projects, type RunOptions, SessionStore } from "@aaroncx/engine";
import { NextControlResponseSchema, type NextEntry, NextListSchema, type SessionRecord } from "@aaroncx/protocol";
import type { AppDoor } from "../src/app/door.ts";
import { createAppControlRoute } from "../src/app/master.ts";
import { Harnesses, providerNow, receiverOf } from "../src/harnesses.ts";
import { inUse, NextList } from "../src/next.ts";

/**
 * What stands behind the list of the AIs that go on at a limit: who gets a chat on each, why one cannot go on now, and for which chats
 * it is. The vendors' programs and the servers are looks that a test gives, and everything else is as in monadd.
 */

const BOX = { machine: "Build box", secret: "the token of the examples" };
const CLAUDE: RunOptions = { backend: "claude-acp" };
/** Claude Code as monad starts it, signed in with Anthropic itself. Without a version it is another program in its place. */
const SIGNED_IN: HarnessLook = { state: "ready", version: "2.1.341" };
const ELSEWHERE: HarnessLook = { ...SIGNED_IN, elsewhere: true };
/** What a look ends with where its question failed or took too long, as on a busy computer. */
const NO_ANSWER: HarnessLook = { state: "unknown", version: "2.1.341" };
const CODEX: RunOptions = { backend: "codex-acp" };
const GPT: RunOptions = { backend: "opencode-acp", model: "openai/gpt-x" };
const QWEN: RunOptions = { backend: "native:ollama/qwen3:8b" };
const IN_CLAUDE_CODE: RunOptions = { backend: "claude-local:ollama/qwen3:8b" };
const PLAN = (company: string, plan: string) =>
  `${company} gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. It counts toward your ${plan} plan. With an API key, or with paid extra usage, you pay by use.`;
const CHATGPT: OpencodeReceiver = { id: "openai/gpt-x", ask: "OpenAI gets this whole chat. It counts toward your ChatGPT plan.", mark: "openai, ChatGPT", paid: false, seesPictures: true };
const ROUTED: OpencodeReceiver = { id: "openrouter/z/glm", ask: "OpenRouter gets this whole chat. You pay by use.", mark: "openrouter, OpenRouter", paid: true };

let root: string;
let store: SessionStore;
let next: NextList;
let harnesses: Harnesses;
let env: Record<string, string>;
let now: {
  claude: HarnessLook;
  codex: GatedLook;
  codexIsHere: boolean;
  opencode: GatedLook;
  receivers: OpencodeReceiver[] | undefined;
  server: ServerLook;
  /** The LM Studio, where a test has one. */
  studio: ServerLook;
  isListening: boolean;
  otherAddress: string | undefined;
};
/** Who was looked at, in order. */
let looks: string[];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-next-")));
  store = new SessionStore({ dbPath: join(root, "monad.db") });
  now = {
    claude: SIGNED_IN,
    codex: { state: "ready" },
    codexIsHere: true,
    opencode: { state: "ready" },
    receivers: [CHATGPT, ROUTED],
    server: { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 65_536, seesPictures: false }] },
    studio: { is: "off" },
    isListening: true,
    otherAddress: undefined,
  };
  looks = [];
  const look = <T>(name: string, seen: () => T) => async (): Promise<T> => {
    looks.push(name);
    return seen();
  };
  env = { MONAD_HOME: root, MONAD_OLLAMA_PORT: "1", OPENAI_API_KEY: "sk-0123456789-openai" };
  harnesses = new Harnesses({
    lookAtClaude: look("claude", () => now.claude),
    otherAddress: () => now.otherAddress,
    gated: {
      "codex-acp": { look: look("codex", () => now.codex), get isHere() { return now.codexIsHere; } },
      "opencode-acp": { look: look("opencode", () => now.opencode), isHere: true },
    },
    native: (found) => nativeSetup(env, [], found),
    isListening: async () => await look("knock", () => now.isListening)(),
    // Each look gives a new answer. The very same one means that it heard nothing (lookAtServer).
    lookAtServer: (_baseURL, only) => async () => ({ ...(await look("server", () => (only ? now.studio : now.server))()) }),
    used: () => inUse(store),
  });
  next = new NextList({
    store,
    projects: new Projects(store),
    harnesses: () => harnesses,
    provider: (backend) => providerNow(backend, env, BOX),
    opencode: () => now.receivers,
    otherAddress: () => now.otherAddress,
    clean: keysOut(env),
    computer: () => BOX,
    dbPath: join(root, "monad.db"),
  });
});
afterEach(async () => {
  await harnesses.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const providers = (content: object) => writeFileSync(join(root, "providers.json"), JSON.stringify(content), { mode: 0o600 });
/** Puts these on the list, as somebody agrees to them now. */
function agree(...ais: Array<RunOptions & { name?: string }>): NextAi[] {
  store.next.set(ais.map((ai) => ({ name: ai.backend.split("/").at(-1) as string, agreedAt: new Date().toISOString(), ...ai, ...(next.receiverOf(ai) ?? { ask: "", mark: "" }) })));
  return store.next.list();
}
const whyNot = async (ai: RunOptions, hasPicture = false) => await next.whyNotNow(ai, { hasPicture });

describe("the chats that the list is for", () => {
  const record = (cwd: string, more: Partial<SessionRecord> = {}) => {
    const at = new Date().toISOString();
    return store.create({ id: Bun.randomUUIDv7(), cwd, backend: "claude-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: at, updatedAt: at, ...more });
  };
  const folder = (name: string) => {
    mkdirSync(join(root, name, ".git"), { recursive: true }); // Only a repository can be registered.
    return join(root, name);
  };

  test("are those of a person in a registered folder, in a copy of it, and in none", () => {
    const app = folder("app");
    const { id: projectId } = store.writing.addProject(app, "app");
    expect(next.allows(record(app))).toBe(true);
    const [copy, chat] = [record(folder("copy"), { trust: "untrusted" }), record(folder("chat"), { trust: "untrusted" })];
    store.writing.setOrigin({ sessionId: copy.id, kind: "copy", path: copy.cwd, projectId });
    store.writing.setOrigin({ sessionId: chat.id, kind: "chat", path: chat.cwd });
    expect([next.allows(copy), next.allows(chat)]).toEqual([true, true]);
    // The folder is taken off the list of folders since.
    store.writing.removeProject(projectId);
    expect([next.allows(record(app)), next.allows(copy), next.allows(chat)]).toEqual([false, false, true]);
  });

  test("and no others", () => {
    const app = folder("app");
    const { id: projectId } = store.writing.addProject(app, "app");
    const parent = record(app);
    const others: Array<Partial<SessionRecord>> = [
      { mode: "review" },
      { mode: "fix" },
      { pr: { repo: "a/b", url: "https://github.com/a/b/pull/1", number: 1, title: "A change", headSha: "a".repeat(40), baseSha: "b".repeat(40), baseRef: "main" } },
      { parentId: parent.id },
      { status: "closed" },
    ];
    expect(others.map((more) => next.allows(record(app, more)))).toEqual(others.map(() => false));
    expect(next.allows(record(folder("elsewhere")))).toBe(false);
    // A phone may write to a folder that somebody picked on it, and the list is not for that.
    for (const kind of ["repository", "folder"] as const) {
      const picked = record(app, { trust: "untrusted" });
      store.writing.setOrigin({ sessionId: picked.id, kind, path: app, projectId });
      expect(next.allows(picked)).toBe(false);
    }
  });
});

describe("who gets a chat", () => {
  test("is said for each kind, with a mark that tells where it leads", () => {
    expect(next.receiverOf(CLAUDE)).toEqual({ mark: COMPANY_MARK, ask: PLAN("Anthropic", "Claude") });
    expect(next.receiverOf(CODEX)).toEqual({ mark: COMPANY_MARK, ask: PLAN("OpenAI", "ChatGPT") });
    expect(next.receiverOf(GPT)).toEqual({ mark: CHATGPT.mark, ask: CHATGPT.ask });
    const qwen = "gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.";
    expect(next.receiverOf(QWEN)).toEqual({ mark: OLLAMA_MARK, ask: expect.stringContaining(qwen) });
    expect(next.receiverOf(IN_CLAUDE_CODE)).toEqual({ mark: OLLAMA_MARK, ask: expect.stringContaining(`${qwen} Claude Code does the work here`) });
    expect(next.receiverOf({ backend: "native:openai/gpt-x" })).toEqual({ mark: `${COMPANY_MARK}, paid by use`, ask: expect.stringContaining("OpenAI gets this whole chat") });
  });

  test("is nobody where nobody knows who answers", () => {
    now.otherAddress = "ANTHROPIC_BASE_URL in settings.json";
    const nobody = [CLAUDE, { backend: "opencode-acp", model: "openai/gone" }, { backend: "opencode-acp" }, { backend: "native:pc/qwen" }, { backend: "native:ollama/qwen@http://127.0.0.1:9/v1" }];
    expect(nobody.map((ai) => next.receiverOf(ai))).toEqual(nobody.map(() => undefined));
  });

  test("of opencode is what was agreed to while no look at it has that model", async () => {
    now.receivers = undefined;
    expect(next.receiverOf(GPT)).toBeUndefined();
    now.receivers = [CHATGPT];
    agree(GPT);
    now.receivers = undefined;
    expect(next.receiverOf(GPT)).toEqual({ mark: CHATGPT.mark, ask: CHATGPT.ask });
    expect(next.receiverOf({ ...GPT, model: "openai/other" })).toBeUndefined();
    // Nobody was signed in an hour ago, which is no answer for now: the look for that is the one of whyNotNow.
    now.receivers = [];
    expect([next.receiverOf(GPT)?.mark, await whyNot(GPT)]).toEqual([CHATGPT.mark, "is not signed in with OpenAI"]);
    now.receivers = [{ ...CHATGPT, mark: "openai, OpenAI" }];
    expect([next.receiverOf(GPT)?.mark, await whyNot(GPT)]).toEqual(["openai, OpenAI", "is set up in another way than you agreed to"]);
  });
});

describe("why one does not go on", () => {
  test("nothing, where it can", async () => {
    agree(CODEX, GPT, QWEN, IN_CLAUDE_CODE, CLAUDE);
    for (const ai of [CLAUDE, CODEX, GPT, QWEN]) {
      expect([ai.backend, await whyNot(ai)]).toEqual([ai.backend, undefined]);
    }
    // monad has no Claude Code on a local model on Windows yet (claudeLocalUnavailable in packages/backends/src/claude-local.ts).
    expect(await whyNot(IN_CLAUDE_CODE)).toBe(process.platform === "win32" ? "does not run in Claude Code now" : undefined);
  });

  test("of Claude and Codex, how their programs stand", async () => {
    const words: Array<[HarnessLook["state"], string | undefined]> = [
      ["not_signed_in", "is not signed in"],
      ["not_installed", "is not set up here"],
      ["unreachable", "does not start"],
    ];
    for (const [state, why] of words) {
      now.claude = { state, hint: "For the list." };
      now.codex = { state, hint: "For the list." };
      now.opencode = { state, hint: "For the list." };
      expect([await whyNot(CLAUDE), await whyNot(CODEX), await whyNot(GPT)]).toEqual([why, why, why]);
    }
    // Claude Code can answer although it did not say this time whether it is signed in. The others start only where they are ready.
    now.claude = SIGNED_IN;
    await whyNot(CLAUDE);
    now.claude = NO_ANSWER;
    now.codex = now.opencode = { state: "unknown" };
    expect([await whyNot(CLAUDE), await whyNot(CODEX), await whyNot(GPT)]).toEqual([undefined, "does not answer", "does not answer"]);
    now.codexIsHere = false;
    expect(await whyNot(CODEX)).toBe("is not set up here");
    now.claude = SIGNED_IN;
    now.otherAddress = "ANTHROPIC_BASE_URL in settings.json";
    expect(await whyNot(CLAUDE)).toBe("may talk to another address than Anthropic's");
  });

  test("of opencode also its provider and the model", async () => {
    expect(await whyNot({ backend: "opencode-acp", model: "anthropic/claude-x" })).toBe("is not signed in with Anthropic");
    expect(await whyNot({ backend: "opencode-acp", model: "openai/gone" })).toBe("does not have the model that you chose");
  });

  test("of a local model, its server and the model, and nobody else is looked at for it", async () => {
    agree(QWEN, IN_CLAUDE_CODE);
    await whyNot(QWEN);
    expect(new Set(looks)).toEqual(new Set(["server"]));
    now.server = { is: "off" };
    expect([await whyNot(QWEN), await whyNot(IN_CLAUDE_CODE)]).toEqual(["does not answer", "does not answer"]);
    now.server = { is: "silent" };
    expect(await whyNot(QWEN)).toBe("does not answer");
    now.server = { is: "old", version: "0.1" };
    expect(await whyNot(QWEN)).toBe("cannot be used now");
    now.server = { is: "ollama", models: [], loading: true };
    expect(await whyNot(QWEN)).toBe("is not ready yet");
    // Less than Claude Code needs, which is enough for monad's own loop.
    now.server = { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 8192 }] };
    expect([await whyNot(QWEN), await whyNot(IN_CLAUDE_CODE)]).toEqual([undefined, "does not run in Claude Code now"]);
    now.server = { is: "ollama", models: [{ name: "other", fits: "yes", context: 8192 }] };
    expect([await whyNot(QWEN), await whyNot(IN_CLAUDE_CODE)]).toEqual(["is not there any more", "is not there any more"]);
  });

  test("of a model that is gone from a server that answers, not what the list leaves out of the others there", async () => {
    agree(QWEN, IN_CLAUDE_CODE);
    const gone = ["is not there any more", "is not there any more", "qwen3:8b is not there any more."];
    const why = async () => [await whyNot(QWEN), await whyNot(IN_CLAUDE_CODE), (await next.read({ look: false })).entries[0]?.hint];
    const has = (models: Extract<ServerLook, { models: unknown }>["models"], more = {}) => {
      now.server = { is: "ollama", models, ...more };
    };
    const llama = { name: "llama4", fits: "yes" as const, context: 65_536 };
    has([llama, { name: "gpt-oss:120b-cloud", fits: "elsewhere" }]);
    expect(await why()).toEqual(gone);
    has([llama], { odd: 1 });
    expect(await why()).toEqual(gone);
    has([llama, { name: "new" }]);
    expect(await why()).toEqual(gone);
    has([]);
    expect(await why()).toEqual(gone);
    // It is there, and no use: that is another reason, and what the list leaves out is this very one.
    has([llama, { name: "qwen3:8b", fits: "no-chat" }]);
    expect(await whyNot(QWEN)).toBe("cannot be used now");
    has([llama, { name: "qwen3:8b" }]);
    expect(await whyNot(QWEN)).toBe("is not ready yet");
    // Of a list that was cut nobody knows whether it has the model.
    has([llama], { more: 3 });
    expect(await why()).toEqual(["cannot be used now", "cannot be used now", "monad leaves out 3 models of ollama: 3 are beyond the first 200."]);
  });

  test("of a server that is only knocked at, and of settings that changed", async () => {
    const own = { providers: { "openai-compatible": { baseURL: "http://127.0.0.1:8081/v1" } } };
    const mine: RunOptions = { backend: "native:openai-compatible/mine" };
    providers({ ...own, models: { "openai-compatible/mine": {} } });
    agree(mine);
    expect(await whyNot(mine)).toBeUndefined();
    now.isListening = false;
    expect(await whyNot(mine)).toBe("does not answer");
    now.isListening = true;
    providers({ models: { "openai-compatible/mine": {} } });
    expect(await whyNot(mine)).toBe("cannot be used now");
    writeFileSync(join(root, "providers.json"), "{");
    expect(await whyNot(mine)).toBe("cannot be used now");
    // No request goes to a company only to see whether it is there.
    providers({ models: { "openai/gpt-x": {} } });
    looks = [];
    expect([await whyNot({ backend: "native:openai/gpt-x" }), looks]).toEqual([undefined, []]);
  });

  test("of a server on another computer that no list asks or knocks at", async () => {
    const mine: RunOptions = { backend: "native:openai-compatible/mine" };
    const keyed: RunOptions = { backend: "native:pc/mine" };
    providers({
      providers: { "openai-compatible": { baseURL: "http://192.0.2.1:8083/v1" }, pc: { baseURL: "https://pc.example.test/v1", apiKey: "sk-0123456789-of-the-pc" } },
      models: { "openai-compatible/mine": {}, "pc/mine": {} },
    });
    looks = [];
    expect([await whyNot(mine), await whyNot(keyed), looks]).toEqual([undefined, undefined, ["knock", "knock"]]);
    now.isListening = false;
    expect([await whyNot(mine), await whyNot(keyed)]).toEqual(["does not answer", "does not answer"]);
    // Where a proxy is between, a knock past it says nothing. In a process of its own, since Bun keeps a proxy that it once had.
    const code = `
      import { nativeSetup } from "@aaroncx/backends/native";
      import { Harnesses } from ${JSON.stringify(import.meta.resolve("../src/harnesses.ts"))};
      const harnesses = new Harnesses({
        gated: {},
        native: (found) => nativeSetup({ MONAD_HOME: ${JSON.stringify(root)}, MONAD_OLLAMA_PORT: "1" }, [], found),
        isListening: async () => false,
        lookAtServer: () => async () => ({ is: "off" }),
        used: () => ({ backends: [], providers: [] }),
      });
      console.log(await harnesses.lookBefore("native:openai-compatible/mine"), await harnesses.lookBefore("native:pc/mine"));`;
    const { PATH, SystemRoot } = process.env;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: import.meta.dir, env: { PATH, SystemRoot, HOME: root, USERPROFILE: root, MONAD_HOME: root, HTTP_PROXY: "http://127.0.0.1:1" }, stdin: "ignore", stdout: "pipe" });
    expect((await new Response(child.stdout).text()).trim()).toBe("true false");
  });

  test("another mark than the one that was agreed to", async () => {
    const pc = (port: number) => providers({ providers: { pc: { baseURL: `http://127.0.0.1:${port}/v1` } }, models: { "pc/mine": {} } });
    const mine: RunOptions = { backend: "native:pc/mine" };
    now.server = { is: "other" };
    pc(8081);
    agree(GPT, mine);
    expect([await whyNot(GPT), await whyNot(mine)]).toEqual([undefined, undefined]);
    // The plan became a key, and the name another server.
    now.receivers = [{ ...CHATGPT, mark: "openai, OpenAI" }];
    pc(8082);
    expect([await whyNot(GPT), await whyNot(mine)]).toEqual(["is set up in another way than you agreed to", "is set up in another way than you agreed to"]);
  });

  test("a price that came since, or went: the address and the plan are the same, and what it costs was agreed to as well", async () => {
    const pc = (more: object) => providers({ providers: { pc: { baseURL: "https://models.example.test/v1", ...more } }, models: { "pc/mine": {} } });
    const mine: RunOptions = { backend: "native:pc/mine" };
    const changed = "is set up in another way than you agreed to";
    now.server = { is: "other" };
    pc({});
    expect(agree(mine)[0]?.ask).toContain("No price is known for it.");
    const before = next.receiverOf(mine);
    pc({ paid: true });
    expect([next.receiverOf(mine)?.ask, next.receiverOf(mine)?.mark === before?.mark, await whyNot(mine)]).toEqual([expect.stringContaining("You pay by use."), false, changed]);
    // What the engine holds against what each chat agreed to is about who gets it, so there it is the same one as before.
    expect(receiverOf(mine.backend, env, BOX)?.mark).toBe(before?.mark);
    agree(mine);
    expect(await whyNot(mine)).toBeUndefined();
    pc({});
    expect(await whyNot(mine)).toBe(changed);
    // opencode's has one price or another with one sign-in too.
    now.receivers = [{ ...ROUTED, paid: false }];
    agree({ backend: "opencode-acp", model: ROUTED.id });
    now.receivers = [ROUTED];
    expect(await whyNot({ backend: "opencode-acp", model: ROUTED.id })).toBe(changed);
  });

  test("a message with a picture, where it would not see that", async () => {
    agree(QWEN);
    const seeing = async () => [await whyNot(CLAUDE, true), await whyNot(CODEX, true), await whyNot(GPT, true), await whyNot({ backend: "opencode-acp", model: ROUTED.id }, true), await whyNot(QWEN, true)];
    const no = "cannot see the picture";
    expect(await seeing()).toEqual([undefined, undefined, undefined, no, no]);
    now.server = { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", seesPictures: true }] };
    expect((await seeing()).at(-1)).toBeUndefined();
    // What is wrong anyway is the better reason.
    now.server = { is: "off" };
    expect((await seeing()).at(-1)).toBe("does not answer");
  });

  test("a look that does not end in time", async () => {
    const waits: number[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms: number) => {
      waits.push(ms);
      queueMicrotask(done);
    }) as unknown as typeof setTimeout);
    const { promise: later, resolve } = Promise.withResolvers<{ state: "ready" }>();
    try {
      // Each look waits for what a test gives it.
      Object.assign(now, { claude: later, codex: later, server: later });
      expect([await whyNot(CLAUDE), await whyNot(CODEX), await whyNot(QWEN)]).toEqual(["does not answer", "does not start", "does not answer"]);
      expect(waits).toEqual([20_000, 20_000, 6000]);
    } finally {
      timer.mockRestore();
      resolve({ state: "ready" }); // monadd waits for them as it ends.
    }
  });
});

describe("the list for the computer", () => {
  test("has each one as it was agreed to, how it stands, and who else can be on it", async () => {
    agree({ ...QWEN, name: "qwen3:8b" }, { ...CODEX, name: "Codex", effort: "high" });
    now.server = { is: "off" };
    const { entries, offers, database } = NextControlResponseSchema.parse(await next.read({ look: true }));
    expect(database).toBe(join(root, "monad.db"));
    expect(entries).toEqual([
      { id: "native:ollama", ...QWEN, name: "qwen3:8b", ask: expect.stringContaining("gets this whole chat"), paid: false, here: true, ready: false, hint: "The server ollama on the computer does not answer. Start it there.", mark: OLLAMA_MARK, agreedAt: expect.any(String) },
      { id: "codex-acp", ...CODEX, effort: "high", name: "Codex", ask: PLAN("OpenAI", "ChatGPT"), paid: false, here: false, ready: true, mark: COMPANY_MARK, agreedAt: expect.any(String) },
    ] as never);
    expect(offers.map(({ id, backend, model, name, paid, ready, listed, mark }) => [id, model ?? backend, name, paid, ready, listed, mark])).toEqual([
      ["claude-acp", "claude-acp", "Claude", false, true, false, COMPANY_MARK],
      ["codex-acp", "codex-acp", "Codex", false, true, true, COMPANY_MARK],
      ["opencode-acp:openai", "openai/gpt-x", "opencode", false, true, false, CHATGPT.mark],
      ["opencode-acp:openrouter", "openrouter/z/glm", "opencode", true, true, false, `${ROUTED.mark}, paid by use`],
      // It is away, and it is on the list, so somebody can see it here too.
      ["native:ollama", "native:ollama/qwen3:8b", "qwen3:8b", false, false, true, OLLAMA_MARK],
    ]);
  });

  test("without a look it is what was seen last, and nobody is asked", async () => {
    await next.read({ look: true });
    looks = [];
    now.codex = { state: "not_signed_in" };
    expect((await next.read({ look: false })).offers.find(({ id }) => id === "codex-acp")?.ready).toBe(true);
    expect(looks).toEqual([]);
    expect((await next.read({ look: true })).offers.find(({ id }) => id === "codex-acp")).toMatchObject({ ready: false, hint: "Codex is not signed in." });
  });

  test("no server is ready that nobody has heard from, and the one at the computer waits for each", async () => {
    env.MONAD_LM_STUDIO_PORT = "1";
    const studio: RunOptions = { backend: "native:lm-studio/qwen3:8b" };
    agree({ ...studio, name: "qwen3:8b" });
    const stands = (list: { entries: NextEntry[] }) => list.entries.map(({ ready, hint }) => [ready, hint]);
    expect(stands(await next.read({ look: false }))).toEqual([[false, "qwen3:8b has not answered yet."]]);
    // Longer than any other list waits for a port where nobody was before.
    const says = (ms: number, server: ServerLook) => Object.assign(now, { studio: Bun.sleep(ms).then(() => server) });
    says(700, { is: "silent" });
    expect(stands(await next.read({ look: true }))).toEqual([[false, "lm-studio takes the connection but does not answer. It may be busy with another chat."]]);
    store.next.set([]);
    says(700, { is: "lm-studio", models: [{ name: "qwen3:8b", fits: "yes", context: 65_536 }] });
    expect((await next.read({ look: true })).offers.some(({ backend, ready }) => backend === studio.backend && ready)).toBe(true);
  });

  test("one on another computer is knocked at, as before a chat goes there", async () => {
    providers({ providers: { pc: { baseURL: "https://pc.example.test/v1", apiKey: "sk-0123456789-of-the-pc" } }, models: { "pc/mine": {} } });
    agree({ backend: "native:pc/mine", name: "mine" });
    const first = async () => (await next.read({ look: true })).entries[0];
    expect((await first())?.ready).toBe(true);
    now.isListening = false;
    expect(await first()).toMatchObject({ ready: false, hint: "mine does not answer." });
  });

  test("who is paid by use is said as it was agreed to, also of one that is away", async () => {
    const pc = (models: object) => providers({ providers: { pc: { baseURL: "http://127.0.0.1:8081/v1", paid: true } }, models });
    now.server = { is: "other" };
    pc({ "pc/mine": {} });
    agree({ backend: "opencode-acp", model: ROUTED.id }, { backend: "native:pc/mine" }, { backend: "native:openai/gpt-x" }, QWEN);
    const paid = async () => (await next.read({ look: true })).entries.map((entry) => [entry.id, entry.paid, entry.here]);
    const all = [["opencode-acp:openrouter", true, false], ["native:pc", true, true], ["native:openai", true, false], ["native:ollama", false, true]];
    expect(await paid()).toEqual(all as never);
    now.opencode = { state: "unreachable" };
    now.receivers = [];
    now.server = { is: "off" };
    expect(await paid()).toEqual(all as never);
  });

  test("one that is not there any more, that changed, or that nobody can be sure of stays, and says so", async () => {
    agree({ ...GPT, name: "opencode" }, { backend: "native:ollama/old", name: "old" }, { ...CLAUDE, name: "Claude" });
    now.receivers = [{ ...CHATGPT, mark: "openai, OpenAI", ask: "You pay by use.", paid: true }];
    now.otherAddress = "ANTHROPIC_BASE_URL in settings.json";
    const { entries, offers, claudeDetail } = NextControlResponseSchema.parse(await next.read({ look: true }));
    expect(claudeDetail).toBe("ANTHROPIC_BASE_URL in settings.json");
    expect(entries.map(({ name, ask, paid, ready, hint }) => [name, ask, paid, ready, hint])).toEqual([
      ["opencode", CHATGPT.ask, false, false, "opencode is set up in another way than you agreed to."],
      ["old", expect.any(String), false, false, "old is not there any more."],
      ["Claude", PLAN("Anthropic", "Claude"), false, false, "Claude may talk to another address than Anthropic's."],
    ]);
    // Whoever puts it on the list again reads the new sentence, and not that they agreed to another one. Claude at another address
    // cannot be on it.
    const again = offers.find(({ id }) => id === "opencode-acp:openai");
    expect([again?.ask, again?.listed, again?.ready, again?.hint]).toEqual(["You pay by use.", false, true, undefined]);
    expect(offers.some(({ id }) => id === "claude-acp")).toBe(false);
    // It goes on where only the words changed, and they are read all the same.
    now.receivers = [{ ...CHATGPT, ask: "OpenAI gets everything." }];
    const { entries: [first], offers: reworded } = await next.read({ look: false });
    expect([first?.ready, first?.ask, reworded.find(({ id }) => id === "opencode-acp:openai")?.listed]).toEqual([true, CHATGPT.ask, false]);
  });

  test("Claude is nobody's to agree to either where the list of harnesses says that its sign-in may lead elsewhere, and no setting is named for it", async () => {
    agree({ ...CLAUDE, name: "Claude" });
    now.claude = ELSEWHERE;
    const { entries, offers, claudeDetail } = NextControlResponseSchema.parse(await next.read({ look: true }));
    expect(harnesses.seen(BOX)[0]?.receiver).toEqual({ ask: expect.stringContaining("may talk to another address") });
    expect(entries.map(({ ready, hint }) => [ready, hint])).toEqual([[false, "Claude may talk to another address than Anthropic's."]]);
    expect(offers.some(({ id }) => id === "claude-acp")).toBe(false);
    expect(claudeDetail).toBe("Claude Code does not say that it is signed in with Anthropic itself. It can be another company that has Claude's models, or a gateway.");
    expect([await whyNot(CLAUDE), next.forPhone()[0]?.ready]).toEqual(["may talk to another address than Anthropic's", false]);
    now.claude = SIGNED_IN;
    expect(await whyNot(CLAUDE)).toBeUndefined();
    expect((await next.read({ look: true })).offers.find(({ id }) => id === "claude-acp")).toMatchObject({ ready: true, listed: true });
  });
});

describe("whether Anthropic gets a chat with Claude goes by the last look at Claude Code that had an answer", () => {
  const MAY = "may talk to another address than Anthropic's";
  const NOT_KNOWN = "It is not known yet whether Claude Code is signed in with Anthropic itself. monad asks it again before a chat goes there.";
  /** What the computer, a phone and a takeover make of Claude after a new look that ends with this. */
  const standsWith = async (look: HarnessLook) => {
    now.claude = look;
    const { entries, offers, claudeDetail } = NextControlResponseSchema.parse(await next.read({ look: true }));
    const [phones] = next.forPhone();
    expect({ ready: phones?.ready, hint: phones?.hint }).toEqual({ ready: entries[0]?.ready, hint: entries[0]?.hint });
    return { ready: phones?.ready, hint: phones?.hint, offered: offers.some(({ id }) => id === "claude-acp"), claudeDetail, whyNot: await whyNot(CLAUDE) };
  };
  const GOES_ON = { ready: true, hint: undefined, offered: true, claudeDetail: undefined, whyNot: undefined };
  beforeEach(() => {
    agree({ ...CLAUDE, name: "Claude" });
  });

  test("one without an answer takes nothing back of that, whichever way it was", async () => {
    const elsewhere = { ready: false, hint: `Claude ${MAY}.`, offered: false, claudeDetail: expect.stringContaining("does not say that it is signed in with Anthropic itself"), whyNot: MAY };
    expect(await standsWith(ELSEWHERE)).toEqual(elsewhere);
    expect(await standsWith(NO_ANSWER)).toEqual(elsewhere);
    expect(await standsWith(SIGNED_IN)).toEqual(GOES_ON);
    expect(await standsWith(NO_ANSWER)).toEqual(GOES_ON);
    // Nor does one at which it did not start, which is in the way by itself as long as that is so.
    expect(await standsWith({ ...NO_ANSWER, state: "unreachable" })).toMatchObject({ ready: false, whyNot: "does not start" });
    expect(await standsWith(NO_ANSWER)).toEqual(GOES_ON);
    // Nobody is signed in: who will be is not said with that.
    const signedOut = { ready: false, hint: "Claude is not signed in.", offered: false, claudeDetail: expect.stringContaining("has not said that it is signed in"), whyNot: "is not signed in" };
    expect(await standsWith({ ...NO_ANSWER, state: "not_signed_in" })).toEqual(signedOut);
    expect(await standsWith(NO_ANSWER)).toEqual(signedOut);
  });

  test("where no look ever had one the list says so, and a takeover asks once more before it passes Claude over", async () => {
    now.claude = NO_ANSWER;
    expect(next.forPhone().map(({ ready, hint }) => [ready, hint])).toEqual([[false, NOT_KNOWN]]);
    expect(await standsWith(NO_ANSWER)).toEqual({
      ready: false,
      hint: NOT_KNOWN,
      offered: false,
      claudeDetail: "Claude Code has not said that it is signed in with Anthropic itself. How it stands shows: monad harness",
      whyNot: "did not say whether it is signed in with Anthropic itself",
    });
    looks = [];
    now.claude = SIGNED_IN;
    expect([await whyNot(CLAUDE), looks]).toEqual([undefined, ["claude"]]);
    expect(next.forPhone()[0]?.ready).toBe(true);
  });

  test("a program that somebody put in its place talks to whomever it wants, whatever it says", async () => {
    const inItsPlace = { ready: false, hint: `Claude ${MAY}.`, offered: false, claudeDetail: expect.stringContaining("MONAD_BACKEND_CMD"), whyNot: MAY };
    expect(await standsWith({ state: "ready" })).toEqual(inItsPlace);
    expect(await standsWith({ state: "unknown" })).toEqual(inItsPlace);
  });

  test("an answer that only got old takes nobody off the list", async () => {
    await standsWith(SIGNED_IN);
    looks = [];
    try {
      setSystemTime(Date.now() + 7 * 86_400_000);
      expect(next.forPhone()[0]?.ready).toBe(true);
      expect(looks).toContain("claude"); // For whoever asks next.
    } finally {
      setSystemTime();
    }
  });

  test("the sentence above Start goes by the same: no name without a new answer, and never the other way round", async () => {
    const says = async (look: HarnessLook) => {
      await standsWith(look);
      return harnesses.list(BOX)[0]?.receiver;
    };
    const may = { ask: expect.stringContaining(MAY) };
    const name = expect.objectContaining({ name: "Anthropic" });
    expect([await says(NO_ANSWER), await says(ELSEWHERE), await says(NO_ANSWER)]).toEqual([undefined, may, may]);
    expect([await says(SIGNED_IN), await says(NO_ANSWER), await says(SIGNED_IN)]).toEqual([name, undefined, name]);
    now.otherAddress = "ANTHROPIC_BASE_URL in settings.json";
    expect([await says(SIGNED_IN), await says(NO_ANSWER), await says({ ...NO_ANSWER, state: "unreachable" })]).toEqual([may, may, undefined]);
  });
});

describe("the list for a phone", () => {
  test("is the computer's own without what was written down beside the agreement", async () => {
    agree({ ...QWEN, name: "qwen3:8b" }, { ...CODEX, name: "Codex", effort: "high" }, { backend: "opencode-acp", model: ROUTED.id, name: "opencode" }, { ...CLAUDE, name: "Claude" });
    now.server = { is: "off" };
    now.codex = { state: "not_signed_in" };
    now.otherAddress = "ANTHROPIC_BASE_URL in settings.json";
    const { entries } = await next.read({ look: true });
    const phones = next.forPhone();
    expect(phones).toEqual(entries.map(({ mark: _mark, agreedAt: _agreedAt, ...entry }) => entry));
    expect(NextListSchema.parse({ entries: phones }).entries.map(({ id, paid, ready }) => [id, paid, ready])).toEqual([
      ["native:ollama", false, false],
      ["codex-acp", false, false],
      ["opencode-acp:openrouter", true, true],
      ["claude-acp", false, false],
    ]);
    expect(JSON.stringify(phones)).not.toContain("settings.json");
  });

  test("is there at once, as it was seen last, and where that is old the next one is newer", async () => {
    agree({ ...CODEX, name: "Codex" });
    const stands = () => next.forPhone().map(({ ready, hint }) => [ready, hint]);
    expect(stands()[0]?.[0]).toBe(false); // Nobody has looked yet.
    expect(looks).toContain("codex");
    await harnesses.look(BOX);
    expect(stands()).toEqual([[true, undefined]]);
  });
});

test("the keys of monad's own models are not in what the next one gets", () => {
  expect(next.clean("The key is sk-0123456789-openai.")).toBe("The key is [redacted].");
});

describe("the routes", () => {
  let url: string;
  let stop: () => void;
  beforeEach(async () => {
    const route = createAppControlRoute({} as AppDoor, next);
    const server = createServer((req, res) => void route(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/app/next`;
    stop = () => server.close();
  });
  afterEach(() => stop());
  const put = async (body: unknown) => {
    const response = await fetch(url, { method: "PUT", body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as { code?: string; entries?: Array<{ id: string }> } };
  };
  const ids = () => store.next.list().map(({ ai }) => ai);

  test("GET gives the list after a new look, and PUT sorts, shortens and empties it", async () => {
    agree(CODEX, GPT, QWEN);
    const { entries } = NextControlResponseSchema.parse(await (await fetch(url)).json());
    expect([entries.map(({ id }) => id), looks.includes("codex")]).toEqual([["codex-acp", "opencode-acp:openai", "native:ollama"], true]);
    looks = [];
    const sorted = await put({ entries: ["native:ollama", "codex-acp"] });
    expect([sorted.status, sorted.body.entries?.map(({ id }) => id), ids(), looks]).toEqual([200, ["native:ollama", "codex-acp"], ["native:ollama", "codex-acp"], []]);
    expect((await put({ entries: [] })).body.entries).toEqual([]);
    expect(ids()).toEqual([]);
  });

  test("nobody is put on the list by a request", async () => {
    agree(CODEX);
    const refused = [{ entries: ["claude-acp"] }, { entries: ["codex-acp", "claude-acp"] }, { entries: ["codex-acp", "codex-acp"] }, { entries: [{ backend: "claude-acp" }] }, { entries: ["codex-acp"], offers: [] }, { entries: [], was: ["codex-acp"] }, {}, []];
    for (const body of refused) {
      const answer = await put(body);
      expect([body, answer.status, answer.body.code, ids()]).toEqual([body, 400, "invalid_request", ["codex-acp"]]);
    }
    for (const method of ["POST", "DELETE", "PATCH"]) {
      expect((await fetch(url, { method })).status).toBe(404);
    }
  });
});
