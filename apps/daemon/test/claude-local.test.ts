import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CODE_VERSION, HARNESSES } from "@aaroncx/backends";
import { isListening, lookAtServer, nativeSetup } from "@aaroncx/backends/native";
import type { BackendState } from "@aaroncx/protocol";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeLlama, startFakeLmStudio, startFakeVllm } from "../../../packages/backends/test/fixtures/fake-servers.ts";
import { forgetServers } from "../../../packages/backends/test/fixtures/forget-servers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { Harnesses, receiverOf, unlisted } from "../src/harnesses.ts";

/** Which local models Claude Code can run on, and what it is told of each (decision record 0025). */

const BOX = { machine: "Mac mini", secret: "a secret" };
const NOT_HERE = { look: async () => ({ state: "not_available" as const }), isHere: false };

let home: string;
let harnesses: Harnesses;
let claude: BackendState;
let env: Record<string, string>;
const servers: { stop: () => unknown }[] = [];
function started<S extends { stop: () => unknown }>(server: S): S {
  servers.push(server);
  return server;
}
const write = (config: object) => writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-claude-local-"));
  claude = "ready";
  env = { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1" }; // Nobody listens there.
  harnesses = new Harnesses({
    lookAtClaude: async () => ({ state: claude, version: CLAUDE_CODE_VERSION }),
    otherAddress: () => undefined,
    gated: { "codex-acp": NOT_HERE, "opencode-acp": NOT_HERE },
    native: (found) => nativeSetup(env, [], found),
    isListening,
    lookAtServer: (baseURL, only) => lookAtServer(baseURL, { only }),
    used: () => ({ backends: [], providers: [] }),
  });
});
afterEach(async () => {
  await harnesses.close();
  for (const server of servers.splice(0)) {
    server.stop();
  }
  forgetServers();
  await removeDir(home);
});

/** The entries of Claude Code on a local model, after a look at everything. */
const local = async () => (await harnesses.look(BOX)).filter(({ id }) => id.startsWith("claude-local:"));
const names = async () => (await local()).map(({ id }) => id.slice("claude-local:".length));
/** What Claude Code is told of it, or why it does not start: for the computer, and for a phone where that is another one. */
const told = async (id: string) =>
  await harnesses.forClaude(`claude-local:${id}`, BOX).then(
    ({ size, answer }) => [size, answer],
    ({ message, shown }: Error & { shown?: string }) => (shown === message ? message : { message, shown }),
  );

describe.skipIf(process.platform === "win32")("Claude Code on a local model", () => {
  test("is in the list for each model of a known server that has tools and holds enough, under a name of its own", async () => {
    const tools = ["completion", "tools"];
    const ollama = started(
      startFakeOllama({
        models: {
          "big:8b": { context: 131_072, capabilities: tools },
          "enough:8b": { context: 49_152, capabilities: tools },
          "little:8b": { context: 49_151, capabilities: tools },
          "talks:8b": { context: 131_072, capabilities: ["completion"] },
          "away:cloud": { context: 131_072, capabilities: tools, remote: "https://ollama.com" },
        },
      }),
    );
    const lm = started(startFakeLmStudio({ models: { asleep: { max: 131_072, tools: true }, small: { max: 40_960, tools: true } } }));
    const awake = started(startFakeLmStudio({ models: { awake: { max: 131_072, tools: true, loaded: { awake: 32_768 } } } }));
    const llama = started(startFakeLlama({ models: { "/models/Qwen3.gguf": { size: 60_000, tools: true } } }));
    const vllm = started(startFakeVllm({ models: { granite: 131_072 } }));
    Object.assign(env, { MONAD_OLLAMA_PORT: ollama.port, MONAD_LM_STUDIO_PORT: lm.port, MONAD_LLAMA_CPP_PORT: llama.port, MONAD_VLLM_PORT: vllm.port });
    write({
      providers: { pc: { baseURL: `http://127.0.0.1:${awake.port}/v1` }, anthropic: { apiKey: "made-up" }, keyed: { baseURL: ollama.url, apiKey: "sk-made-up-0123456789" } },
      models: { "anthropic/claude-x": { contextWindow: 200_000 }, "keyed/big:8b": { contextWindow: 131_072 }, "ollama/big:8b": { contextWindow: 131_072, maxOutputTokens: 5000 } },
    });
    expect(await names()).toEqual(["ollama/big:8b", "ollama/enough:8b", "lm-studio/asleep", "llama-cpp/Qwen3.gguf", "vllm/granite"]);
    const [first, ...others] = await local();
    expect(first).toEqual({
      id: "claude-local:ollama/big:8b",
      name: "big:8b",
      harness: { id: "claude-local", name: "Local model" },
      receiver: { ask: "Ollama on Mac mini gets this message and all that the session reads." },
      provider: { id: "ollama", name: "ollama", here: true, paid: false, ask: expect.any(String), mark: expect.any(String) },
      models: [{ id: "big:8b", name: "big:8b", description: "Runs in Claude Code, in the place of Claude.", efforts: [] }],
      modes: ["interactive"],
      readsUnasked: true,
      seesPictures: false,
      state: "ready",
      version: CLAUDE_CODE_VERSION,
    });
    const gets = (who: string) => `${who} on Mac mini gets this message and all that the session reads.`;
    expect(others.map(({ receiver }) => receiver?.ask)).toEqual([gets("Ollama"), gets("LM Studio"), gets("llama.cpp"), undefined]);
    // Behind Claude and the models of monad's own loop: an app takes the first of a list.
    const all = (await harnesses.look(BOX)).filter(({ state }) => state === "ready").map(({ id }) => id.split(":")[0]);
    expect(all.lastIndexOf("native")).toBeLessThan(all.indexOf("claude-local"));

    // The size that the door asks for, or that the server was started with, and the person's own numbers above both.
    expect(await Promise.all(["ollama/big:8b", "ollama/enough:8b", "lm-studio/asleep", "llama-cpp/Qwen3.gguf", "vllm/granite"].map(told))).toEqual([
      [131_072, 5000], [49_152, 10_000], [65_536, 13_107], [60_000, 12_000], [131_072, 16_000],
    ]);
  });

  test("sees pictures where its server says so, or the file for a server that says nothing of them", async () => {
    const ollama = started(startFakeOllama({ models: { "sees:8b": { context: 131_072, capabilities: ["completion", "tools", "vision"] }, "blind:8b": { context: 131_072 } } }));
    const vllm = started(startFakeVllm({ models: { granite: 131_072, qwen: 131_072 } }));
    Object.assign(env, { MONAD_OLLAMA_PORT: ollama.port, MONAD_VLLM_PORT: vllm.port });
    write({ models: { "vllm/qwen": { seesPictures: true }, "ollama/blind:8b": { seesPictures: true } } });
    const seen = async () => Object.fromEntries((await local()).map(({ id, seesPictures }) => [id.slice("claude-local:".length), seesPictures]));
    expect(await seen()).toEqual({ "ollama/sees:8b": true, "ollama/blind:8b": false, "vllm/granite": undefined, "vllm/qwen": true });
    expect(HARNESSES["claude-local"].seesPictures).toBeUndefined(); // It is not the same for all of its models, as with Claude.
  });

  test("does not start on another one, and says why", async () => {
    const ollama = started(startFakeOllama({ models: { "little:8b": { context: 40_960 }, "talks:8b": { context: 131_072, capabilities: ["completion"] } } }));
    env.MONAD_OLLAMA_PORT = ollama.port;
    write({ providers: { anthropic: { apiKey: "made-up" }, pc: { baseURL: "http://127.0.0.1:1/v1" } }, models: { "anthropic/claude-x": {}, "pc/qwen": {}, "ollama/gone:8b": {} } });
    const cannot = "Claude Code cannot run on this model. It takes one with tools that holds at least 49,152 tokens, on an Ollama, LM Studio, llama.cpp or vLLM that wants no key.";
    expect(await told("ollama/little:8b")).toBe("This model holds 40,960 tokens as it runs now, and Claude Code needs at least 49,152. Give it more on its server, or start a new chat with another model.");
    expect(await told("ollama/talks:8b")).toBe(cannot);
    expect(await told("anthropic/claude-x")).toBe(cannot);
    expect(await told("nobody/qwen")).toBe(cannot);
    expect(await told("ollama/gone:8b")).toMatchObject({ shown: "ollama does not have this model. On the computer run: monad harness" });
    expect(await told("pc/qwen")).toMatchObject({ shown: "The server pc on the computer does not answer. Start it there." });
    // Each start looks anew.
    ollama.state.models["little:8b"] = { context: 131_072 };
    expect(await told("ollama/little:8b")).toEqual([65_536, 13_107]);
  });

  test("is not in the list where Claude Code is not set up, and is where only its sign-in is missing", async () => {
    env.MONAD_OLLAMA_PORT = started(startFakeOllama({ models: { "big:8b": { context: 131_072 } } })).port;
    claude = "not_signed_in";
    expect(await names()).toEqual(["ollama/big:8b"]);
    claude = "not_installed";
    expect(await names()).toEqual([]);
  });

  test("who gets the chat is said as for monad's own loop, with one sentence more, and by the same mark", async () => {
    env.MONAD_OLLAMA_PORT = started(startFakeOllama({ models: { "big:8b": { context: 131_072 } } })).port;
    const [entry] = await local();
    const [inClaude, inLoop] = ["claude-local", "native"].map((kind) => receiverOf(`${kind}:ollama/big:8b`, env, BOX));
    expect(inLoop?.ask).toStartWith("The server ollama, on Mac mini, gets this whole chat: ");
    expect(inClaude).toEqual({ mark: inLoop?.mark as string, ask: `${inLoop?.ask} Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used.` });
    expect(entry?.provider).toMatchObject(inClaude as object);
    // For a start that comes again before its server was asked.
    const [known, ...more] = unlisted(["claude-local:ollama/big:8b"], env, BOX);
    expect([known?.id, known?.provider, more]).toEqual(["claude-local:ollama/big:8b", entry?.provider, []]);
    expect(unlisted(["native:ollama/big:8b", "claude-local:nobody/x"], env, BOX).map(({ id }) => id)).toEqual(["native:ollama/big:8b"]);
    expect(receiverOf("claude-local:nobody/x", env, BOX)).toBeUndefined();
  });
});
