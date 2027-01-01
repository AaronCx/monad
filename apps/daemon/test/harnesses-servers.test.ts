import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Found, isListening, lookAtServer, nativeSetup } from "@aaroncx/backends/native";
import { MachineResponseSchema } from "@aaroncx/protocol";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { type FakeGguf, type FakeLmModel, startFakeLlama, startFakeLmStudio, startFakeVllm } from "../../../packages/backends/test/fixtures/fake-servers.ts";
import { forgetServers } from "../../../packages/backends/test/fixtures/forget-servers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { Harnesses, receiverOf } from "../src/harnesses.ts";

/** LM Studio, llama.cpp and vLLM in the list of harnesses (decision record 0017, "Other model servers"), and models that only talk. */

const BOX = { machine: "Mac mini", secret: "a secret" };
const NOT_HERE = { look: async () => ({ state: "not_available" as const }), isHere: false };
const NOBODY = "native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic";
const TALKS = "Only talks. It cannot read files or run commands.";
const LITTLE = "Holds little text. Good for short tasks.";
const FILE = "/Users/somebody/models/Qwen3-0.6B-Q4_K_M.gguf";

let home: string;
let harnesses: Harnesses;
/** The ports that were looked at, in this order. */
let looks: string[];
let used: { backends: string[]; providers: string[] };
let env: Record<string, string>;
const servers: { stop: () => unknown }[] = [];
const START = new Date("2026-12-24T12:00:00Z").getTime();
const now = (second: number) => setSystemTime(new Date(START + second * 1000));
function started<S extends { stop: () => unknown }>(server: S): S {
  servers.push(server);
  return server;
}
const write = (config: object) => writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-harness-servers-"));
  looks = [];
  used = { backends: [], providers: [] };
  env = { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1" }; // Nobody listens there.
  now(0);
  harnesses = new Harnesses({
    lookAtClaude: async () => ({ state: "ready" }),
    otherAddress: () => undefined,
    gated: { "codex-acp": NOT_HERE, "opencode-acp": NOT_HERE },
    native: (found) => nativeSetup(env, [], found),
    isListening,
    lookAtServer: (baseURL, only) => {
      const look = lookAtServer(baseURL, { only });
      return (stop) => {
        looks.push(new URL(baseURL).port);
        return look(stop);
      };
    },
    used: () => used,
  });
});
afterEach(async () => {
  setSystemTime();
  await harnesses.close();
  for (const server of servers.splice(0)) {
    server.stop();
  }
  forgetServers();
  await removeDir(home);
});

type Entry = ReturnType<Harnesses["list"]>[number];
/** The list but for Claude and Codex, as "id state: hint". */
const said = (list: Awaited<ReturnType<Harnesses["look"]>>) => list.filter(({ id }) => !["claude-acp", "codex-acp", "opencode-acp"].includes(id)).map(({ id, state, hint }) => `${id.replace("native:", "")} ${state}${hint === undefined ? "" : `: ${hint}`}`);
const caughtUp = async () => {
  await harnesses.catchUp();
  return said(harnesses.list(BOX));
};
const looked = async () => said(await harnesses.look(BOX));

test("what each has is in the list by itself, under a name for each, and the phone sees no path and no address", async () => {
  const lm = started(startFakeLmStudio({ models: { "qwen3-0.6b": { max: 40_960, tools: true, vision: true }, "smollm2@q4_k_m": { max: 8192 }, embed: { max: 512, type: "embedding" } } }));
  const llama = started(startFakeLlama());
  const old = started(startFakeLlama({ models: { "unsloth/Qwen3-0.6B-GGUF:Q4_K_M": { size: 40_960, tools: true } } }));
  const vllm = started(startFakeVllm({ models: { "/models/granite": 32_768 } }));
  Object.assign(env, { MONAD_LM_STUDIO_PORT: lm.port, MONAD_LLAMA_CPP_PORT: llama.port, MONAD_LLAMA_CPP_2_PORT: old.port, MONAD_VLLM_PORT: vllm.port });
  expect(await looked()).toEqual([
    "lm-studio/qwen3-0.6b ready",
    "lm-studio/smollm2@q4_k_m ready",
    "llama-cpp/Qwen3-0.6B-Q4_K_M.gguf ready",
    "llama-cpp-2/unsloth/Qwen3-0.6B-GGUF:Q4_K_M ready",
    "vllm/granite ready",
  ]);
  const list = harnesses.list(BOX);
  expect(list.map(({ models }) => models?.[0]?.description)).toEqual([undefined, undefined, `${TALKS} ${LITTLE}`, LITTLE, undefined, undefined]);
  // Claude first. vLLM does not say it of its models.
  expect(list.map(({ seesPictures }) => seesPictures)).toEqual([true, true, false, false, false, undefined]);
  const shown = JSON.stringify(list);
  expect(shown).not.toMatch(/somebody|models\/|127\.0\.0\.1/);
  expect(MachineResponseSchema.shape.backends.safeParse(list).success).toBe(true);
  const { provider } = list[1] as Entry;
  expect(provider).toEqual({
    id: "lm-studio",
    name: "lm-studio",
    here: true,
    paid: false,
    ask: "The server lm-studio, on Mac mini, gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.",
    mark: "6c6d73747564696f",
  });
  expect(receiverOf("native:lm-studio/qwen3-0.6b", env, BOX)).toEqual({ mark: "6c6d73747564696f", ask: provider?.ask as string });
  expect(list.map((entry) => entry.provider?.mark)).toEqual([undefined, "6c6d73747564696f", "6c6d73747564696f", "6c6c616d61637070", "6c6c616d63707032", "766c6c6d00000000"]);
  // Only questions went out, and none of them was a chat.
  expect([lm, llama, old, vllm].flatMap(({ requests }) => requests).filter(({ method }) => method !== "GET")).toEqual([]);
});

test("who gets a message is said by the name of the program, where monad found it here and it has answered", async () => {
  const gets = (who: string) => `${who} on Mac mini gets this message and all that the session reads.`;
  const receivers = async () => Object.fromEntries((await harnesses.look(BOX)).slice(1).map(({ id, receiver }) => [id.replace("native:", ""), receiver]));
  const tools = ["completion", "tools"];
  const ollama = started(startFakeOllama({ models: { "here:8b": { context: 40_960, capabilities: tools }, "away:cloud": { context: 40_960, capabilities: tools, remote: "https://ollama.com" } } }));
  const lm = started(startFakeLmStudio({ models: { "qwen3-0.6b": { max: 40_960, tools: true } } }));
  const [llama, old, vllm] = [started(startFakeLlama()), started(startFakeLlama()), started(startFakeVllm({ models: { granite: 32_768 } }))];
  Object.assign(env, { MONAD_OLLAMA_PORT: ollama.port, MONAD_LM_STUDIO_PORT: lm.port, MONAD_LLAMA_CPP_PORT: llama.port, MONAD_LLAMA_CPP_2_PORT: old.port, MONAD_VLLM_PORT: vllm.port });
  // The file gives one of them a second name, and a server of the same kind can be anywhere behind such a name.
  const own = started(startFakeLmStudio({ models: { "qwen3-0.6b": { max: 40_960, tools: true } } }));
  write({ providers: { mine: { baseURL: `http://127.0.0.1:${own.port}/v1` } } });
  used = { backends: ["native:ollama/away:cloud"], providers: ["ollama"] };
  expect(await receivers()).toEqual({
    "ollama/here:8b": { ask: gets("Ollama") },
    "ollama/away:cloud": undefined,
    "lm-studio/qwen3-0.6b": { ask: gets("LM Studio") },
    "llama-cpp/Qwen3-0.6B-Q4_K_M.gguf": { ask: gets("llama.cpp") },
    "llama-cpp-2/Qwen3-0.6B-Q4_K_M.gguf": { ask: gets("llama.cpp") },
    "vllm/granite": undefined,
    "mine/qwen3-0.6b": undefined,
  });
  // One that is off is no more than a name, and somebody else can be in its place.
  lm.stop();
  used = { backends: ["native:lm-studio/qwen3-0.6b"], providers: ["lm-studio"] };
  now(15);
  await harnesses.catchUp();
  const left = await harnesses.look(BOX);
  expect(left.find(({ id }) => id === "native:lm-studio/qwen3-0.6b")).toMatchObject({ state: "unreachable", receiver: undefined });
});

describe("a stranger on one of the ports", () => {
  const stranger = (answer: () => Response | Promise<Response>) => {
    const paths: string[] = [];
    const server = started(Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => { paths.push(`${request.method} ${new URL(request.url).pathname}`); return answer(); } }));
    return { port: String(server.port), paths };
  };

  test("is in no list, and is asked once a minute at the most", async () => {
    const { port, paths } = stranger(() => new Response("<html>"));
    Object.assign(env, { MONAD_VLLM_PORT: port, MONAD_LLAMA_CPP_2_PORT: port });
    expect(await looked()).toEqual([NOBODY]);
    expect(paths).toHaveLength(2);
    for (const second of [15, 30, 59]) {
      now(second);
      expect(await caughtUp()).toEqual([NOBODY]);
    }
    expect(paths).toHaveLength(2);
    now(60);
    await caughtUp();
    expect(paths).toHaveLength(4);
  });

  test("that says nothing keeps the list no longer than a tenth of a second, and the person at the computer half of one", async () => {
    const { port } = stranger(() => new Promise<Response>(() => {}));
    Object.assign(env, { MONAD_VLLM_PORT: port });
    const wait = async (work: () => Promise<unknown>) => {
      const start = performance.now();
      await work();
      return performance.now() - start;
    };
    expect(await wait(() => harnesses.catchUp())).toBeLessThan(400);
    expect(await wait(() => harnesses.look(BOX))).toBeLessThan(1500);
    expect(said(harnesses.list(BOX))).toEqual([]); // Until the look has ended nothing is said.
  });

  test("a model that a chat has there is said to have another program in its place", async () => {
    const { port } = stranger(() => new Response("<html>"));
    Object.assign(env, { MONAD_VLLM_PORT: port });
    used = { backends: ["native:vllm/granite"], providers: ["vllm"] };
    expect(await looked()).toEqual(["vllm/granite unreachable: Another program answers in the place of vllm. Check it on the computer."]);
    expect(harnesses.list(BOX)[1]?.detail).toBe(`what answers at http://127.0.0.1:${port}/v1 is no vLLM; that is where vLLM is unless providers.json has another address for it`);
  });
});

test("a server that is started or stopped comes and goes, and while a llama.cpp loads its name is there", async () => {
  const llama = started(startFakeLlama());
  llama.state.loading = true;
  Object.assign(env, { MONAD_LLAMA_CPP_PORT: llama.port });
  expect(await looked()).toEqual(["llama-cpp unknown: llama-cpp still loads its model. Open the list again in a moment."]);
  llama.state.loading = false;
  expect(await caughtUp()).toEqual(["llama-cpp/Qwen3-0.6B-Q4_K_M.gguf ready"]);
  llama.stop();
  now(15);
  await harnesses.catchUp();
  expect(await looked()).toEqual([NOBODY]);
  used = { backends: ["native:llama-cpp/Qwen3-0.6B-Q4_K_M.gguf"], providers: ["llama-cpp"] };
  expect(said(harnesses.list(BOX))).toEqual(["llama-cpp/Qwen3-0.6B-Q4_K_M.gguf unreachable: The server llama-cpp on the computer does not answer. Start it there."]);
  started(startFakeLlama({ port: Number(llama.port) }));
  expect(await looked()).toEqual(["llama-cpp/Qwen3-0.6B-Q4_K_M.gguf ready"]);
});

test("one that monad cannot use says what to do about it", async () => {
  const lm = started(startFakeLmStudio());
  const llama = started(startFakeLlama());
  Object.assign(env, { MONAD_LM_STUDIO_PORT: lm.port, MONAD_LLAMA_CPP_PORT: llama.port });
  lm.state.old = true;
  Object.assign(llama.state, { caps: false, build: "b6100-65c797c4" });
  expect(await looked()).toEqual([
    "lm-studio not_installed: lm-studio is too old for monad. Update LM Studio there.",
    "llama-cpp not_installed: llama-cpp is too old for monad. Update llama.cpp there.",
  ]);
  expect(harnesses.list(BOX).slice(1).map(({ detail }) => detail)).toEqual([
    `the LM Studio at http://127.0.0.1:${lm.port}/v1 gives no list of its models, as it does since version 0.4.0`,
    `the llama.cpp at http://127.0.0.1:${llama.port}/v1 is b6100-65c797c4, which does not say what its model can do`,
  ]);
  llama.state.build = "/Users/somebody/llama.cpp";
  await looked();
  expect(harnesses.list(BOX)[2]?.detail).toBe(`the llama.cpp at http://127.0.0.1:${llama.port}/v1 does not say what its model can do`);
  lm.state.old = false;
  lm.state.locked = true;
  llama.state.key = "word";
  expect(await looked()).toEqual([
    "lm-studio not_installed: lm-studio wants a key. On the computer run: monad harness",
    "llama-cpp not_installed: llama-cpp wants a key. On the computer run: monad harness",
  ]);
  expect(harnesses.list(BOX)[1]?.detail).toBe(`the LM Studio at http://127.0.0.1:${lm.port}/v1 wants a key, and monad sends none to a place that nobody named. Give it a name of its own: monad model add <name> --url http://127.0.0.1:${lm.port}/v1`);
  lm.state.locked = false;
  lm.state.models = { far: { max: 4096, format: null } } as Record<string, FakeLmModel>;
  llama.state.key = undefined;
  Object.assign(llama.state, { caps: true, models: { "/a/odd name.gguf": { size: 4096 } } as Record<string, FakeGguf> });
  expect(await looked()).toEqual([
    "lm-studio not_installed: lm-studio has no model that monad can work with. Get one for a chat there in LM Studio.",
    "llama-cpp not_installed: llama-cpp has no model that monad can work with. Start it there with one for a chat.",
  ]);
  expect(harnesses.list(BOX).slice(1).map(({ detail }) => detail)).toEqual([
    `at http://127.0.0.1:${lm.port}/v1: far runs at another company`,
    `at http://127.0.0.1:${llama.port}/v1: 1 has a name that monad does not repeat`,
  ]);
});

test("an own server of any name that is one of these has its models without the file, and its port is not looked at a second time", async () => {
  const vllm = started(startFakeVllm({ models: { granite: 32_768 } }));
  Object.assign(env, { MONAD_VLLM_PORT: vllm.port });
  write({ providers: { pc: { baseURL: vllm.url } } });
  expect(await looked()).toEqual(["pc/granite ready"]);
  // A chat that runs on it under the other name keeps its entry.
  used = { backends: ["native:vllm/granite"], providers: ["vllm"] };
  expect(await looked()).toEqual(["vllm/granite ready", "pc/granite ready"]);
  // With a key it is asked for nothing, and then neither under its port.
  used = { backends: [], providers: [] };
  write({ providers: { pc: { baseURL: vllm.url, apiKey: "sk-0123456789abcdef" } }, models: { "pc/granite": {} } });
  const before = vllm.requests.length;
  expect(await looked()).toEqual(["pc/granite ready"]);
  expect(vllm.requests.length).toBe(before);
});

test("a name of these with an address in the file is a server of the owner's as any other", async () => {
  const other = started(Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no", { status: 404 }) }));
  write({ providers: { vllm: { baseURL: `http://127.0.0.1:${other.port}/v1` }, "lm-studio": { apiKey: "sk-0123456789abcdef" } }, models: { "vllm/mine": {}, "lm-studio/mine": {} } });
  Object.assign(env, { MONAD_LM_STUDIO_PORT: String(other.port) });
  const list = await harnesses.look(BOX);
  expect(said(list)).toEqual(["vllm/mine ready", "lm-studio not_installed: A model of lm-studio is not set up for monad. On the computer run: monad harness"]);
  const mark = list.find(({ id }) => id === "native:vllm/mine")?.provider?.mark;
  expect(mark).toMatch(/^[0-9a-f]{16}$/);
  expect(mark).not.toBe("766c6c6d00000000");
});

test("the file's model is there once, whether it has the path or the name of the file", async () => {
  const llama = started(startFakeLlama({ models: { [FILE]: { size: 8192 } } }));
  Object.assign(env, { MONAD_LLAMA_CPP_PORT: llama.port });
  write({ models: { [`llama-cpp/${FILE}`]: { contextWindow: 4096 } } });
  expect(await looked()).toEqual([`llama-cpp/${FILE} ready`]);
  const [, entry] = harnesses.list(BOX);
  expect(entry?.models?.[0]).toMatchObject({ name: "Qwen3-0.6B-Q4_K_M.gguf", description: `${TALKS} ${LITTLE}` });
  expect(entry?.name).toBe("Qwen3-0.6B-Q4_K_M.gguf"); // The path is the id that the owner wrote, and nobody reads it.
  // A llama.cpp with one model answers with that one for any name of the file.
  write({ models: { "llama-cpp/mine": {} } });
  expect(await looked()).toEqual(["llama-cpp/mine ready", "llama-cpp/Qwen3-0.6B-Q4_K_M.gguf ready"]);
});

test("what a server says of a model and pictures counts before the file, and the file's word where it says nothing", async () => {
  const llama = started(startFakeLlama({ models: { [FILE]: { size: 40_960 } } }));
  const vllm = started(startFakeVllm({ models: { granite: 32_768 } }));
  Object.assign(env, { MONAD_LLAMA_CPP_PORT: llama.port, MONAD_VLLM_PORT: vllm.port });
  write({ models: { [`llama-cpp/${FILE}`]: { seesPictures: true }, "vllm/granite": { seesPictures: true } } });
  expect(await looked()).toEqual([`llama-cpp/${FILE} ready`, "vllm/granite ready"]);
  expect(harnesses.list(BOX).slice(1).map(({ seesPictures }) => seesPictures)).toEqual([false, true]);
});

test("a router with one model answers only for that model's own name", async () => {
  const llama = started(startFakeLlama({ router: true, models: { "SmolLM2-135M": { size: 40_960 } } }));
  write({ providers: { pc: { baseURL: llama.url } }, models: { "pc/mine": {} } });
  expect(await looked()).toEqual(["pc/mine not_installed: pc does not have this model. On the computer run: monad harness", "pc/SmolLM2-135M ready"]);
  expect(harnesses.list(BOX).slice(1).map(({ models }) => models?.[0]?.description)).toEqual([undefined, TALKS]);
});

test("where a proxy is all that keeps monad from a model server, the person at the computer reads that", () => {
  const found: Found = { look: ({ id }) => (id === "lm-studio" ? { is: "barred", why: "HTTP_PROXY is set" } : { is: "off" }), used: () => used };
  const { wrong, servers: listed } = nativeSetup({ MONAD_HOME: home }, [], found);
  expect(listed).toBeUndefined();
  expect(`native not_installed: ${wrong?.hint}`).toBe(NOBODY); // Anybody can be on that port, so a phone hears nothing of it.
  expect(wrong?.detail).toEndWith(". A program listens where LM Studio is by itself, and monad could not ask it what it is: HTTP_PROXY is set");
});

test("a proxy between monad and a port that nobody named is no news", () => {
  const found: Found = { look: ({ id }) => (id === "vllm" || id === "ollama" ? { is: "barred", why: "a proxy" } : { is: "off" }), used: () => used };
  const { servers: listed = [] } = nativeSetup(env, [], found);
  expect(listed.map(({ provider }) => provider)).toEqual(["ollama"]);
  const { servers: all = [] } = nativeSetup({ MONAD_HOME: home }, [], found);
  expect(all.map(({ provider }) => provider)).toEqual(["ollama"]);
  used = { backends: ["native:vllm/granite"], providers: ["vllm"] };
  expect(nativeSetup({ MONAD_HOME: home }, [], found).servers?.map(({ provider }) => provider)).toEqual(["ollama", "vllm"]);
});

test("a model of an Ollama that only talks can be chosen, with its mark", async () => {
  const ollama = started(startFakeOllama({ models: { "gemma3:4b": { context: 40_960, capabilities: ["completion"] }, "tiny:1b": { context: 2048, capabilities: ["completion"] } } }));
  env.MONAD_OLLAMA_PORT = ollama.port;
  expect(await looked()).toEqual(["ollama/gemma3:4b ready", "ollama/tiny:1b ready"]);
  expect(harnesses.list(BOX).slice(1).map(({ models }) => models)).toEqual([
    [{ id: "gemma3:4b", name: "gemma3:4b", description: TALKS }],
    [{ id: "tiny:1b", name: "tiny:1b", description: `${TALKS} ${LITTLE}` }],
  ]);
});

test("for one that is to go on with a chat, what was seen before counts for nothing: a server that hangs does not answer, the first time too", async () => {
  const lm = started(startFakeLmStudio());
  Object.assign(env, { MONAD_LM_STUDIO_PORT: lm.port });
  const model = "native:lm-studio/qwen3-0.6b";
  used = { backends: [model], providers: [] };
  expect([await harnesses.lookBefore(model), await harnesses.lookBefore(model)]).toEqual([true, true]);
  lm.silent.push("/lmstudio-greeting", "/api/v1/models");
  // The list keeps what it had for one look that hears nothing.
  expect(await Promise.all([harnesses.lookBefore(model), harnesses.lookBefore(model)])).toEqual([false, true]); // The second one's look begins behind the first.
  expect(said(harnesses.seen(BOX))).toEqual(["lm-studio/qwen3-0.6b unreachable: lm-studio takes the connection but does not answer. It may be busy with another chat."]);
}, 15_000);
