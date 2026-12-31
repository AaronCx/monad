import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerLook } from "@aaroncx/backends/native";
import type { HarnessEntry } from "@aaroncx/protocol";
import { bootDaemon, control, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeLlama, startFakeLmStudio, startFakeVllm } from "../../../packages/backends/test/fixtures/fake-servers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { runModel } from "../src/model.ts";
import { type Answer, FakeTerminal } from "./fixtures/fake-terminal.ts";

/** `monad model` (decision record 0017, "monad model"): fake servers, and answers from a script or on a pseudo terminal. */

setDefaultTimeout(60_000);

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const WINDOWS = process.platform === "win32";
const KEY = "sk-test-aaaa1111bbbb2222";
let home: string;
let env: Record<string, string | undefined>;
const file = () => join(home, "providers.json");
const read = () => (existsSync(file()) ? readFileSync(file(), "utf8") : undefined);
const write = (config: unknown) => writeFileSync(file(), typeof config === "string" ? config : JSON.stringify(config), { mode: 0o600 });
const stops: (() => unknown)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-model-"));
  env = { MONAD_HOME: home, MONAD_OLLAMA_PORT: "1" };
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) {
    await stop();
  }
  await removeDir(home);
});

interface Asked {
  path: string;
  key: string | null;
}
/** A provider that takes `KEY` where `key` says so, and lists `models`. */
function serve({ models = [{ id: "m-one" }, { id: "m-two" }], key = true }: { models?: object[]; key?: boolean } = {}) {
  const asked: Asked[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ method, url, headers }) => {
      const { pathname } = new URL(url);
      const given = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "") ?? null;
      asked.push({ path: `${method} ${pathname}`, key: given });
      if (key && given !== KEY) {
        return Response.json({ error: { message: `Incorrect API key provided: ${given}` } }, { status: 401 });
      }
      return pathname === "/v1/key" ? Response.json({ data: {} }) : pathname === "/v1/models" ? Response.json({ data: models }) : new Response("no", { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/`, asked };
}
function ollama(options: Parameters<typeof startFakeOllama>[0] = {}) {
  const server = startFakeOllama(options);
  stops.push(() => server.stop());
  return server;
}
/** The companies' own addresses, with this server in their place. */
const companiesAt = (url: string) =>
  ((asked: string, init: RequestInit) => fetch(asked.replace(/^https:\/\/(?:api\.anthropic\.com|api\.openai\.com|openrouter\.ai\/api)\//, url), init)) as typeof fetch;

/** The command, with these answers. `said` is all that a person sees, or the error. */
async function monad(args: string[], answers: Answer[] = [], fetch?: typeof globalThis.fetch, seen?: ServerLook) {
  const terminal = new FakeTerminal({ answers });
  let code: number | undefined;
  let error = "";
  try {
    code = await runModel(args, { terminal, env, fetch, ...(seen && { look: async () => seen }) });
  } catch (cause) {
    error = (cause as Error).message;
  }
  return { code, said: terminal.output + error, error, hidden: terminal.hidden, questions: terminal.questions };
}

describe("a company with a key", () => {
  test.each([
    ["anthropic", "Anthropic", [{ id: "claude-x", display_name: "Claude X", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true } } }, { id: "claude-small", max_input_tokens: 100_000, max_tokens: 64_000 }], ["GET /v1/models"]],
    ["openai", "OpenAI", [{ id: "gpt-x", created: 2 }, { id: "gpt-old", created: 1 }], ["GET /v1/models"]],
    ["openrouter", "OpenRouter", [{ id: "a/x", context_length: 262_144, top_provider: { max_completion_tokens: 65_536 }, supported_parameters: ["tools"] }, { id: "a/small", context_length: 64_000, architecture: { input_modalities: ["text"] }, supported_parameters: ["tools"] }, { id: "a/x:batch", context_length: 262_144, supported_parameters: ["tools"] }], ["GET /v1/key", "GET /v1/models"]],
  ] as const)("%s: the key is asked for without showing it, tried without a model, and written with the models that were chosen", async (name, company, models, paths) => {
    const { url, asked } = serve({ models: [...models] });
    const { code, said, hidden, questions } = await monad(["add", name], [` ${KEY}\n`, "1, 2"], companiesAt(url));
    expect(code).toBe(0);
    expect(asked).toEqual(paths.map((path) => ({ path, key: KEY })));
    expect([said.includes(KEY), said.includes(":batch"), hidden]).toEqual([false, false, [questions[0] as string]]);
    expect(questions[0]).toBe(`API key for ${company}, which is not shown as you type or paste it: `);
    const sizes = {
      anthropic: { "anthropic/claude-x": { contextWindow: 200_000, maxOutputTokens: 32_000, seesPictures: true }, "anthropic/claude-small": { contextWindow: 100_000, maxOutputTokens: 25_000 } },
      openai: { "openai/gpt-x": {}, "openai/gpt-old": {} },
      openrouter: { "openrouter/a/x": { contextWindow: 200_000, maxOutputTokens: 32_000 }, "openrouter/a/small": { contextWindow: 64_000, seesPictures: false } },
    }[name];
    expect(JSON.parse(read() as string)).toEqual({ providers: { [name]: { apiKey: KEY } }, models: sizes });
    if (!WINDOWS) expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(said).toContain("Set a spending limit in your account there");
    expect(said).toContain(`monad run --backend native:${Object.keys(sizes)[0]}`);
    expect(readdirSync(home)).toEqual(["providers.json"]);
  });

  test("a key that is refused writes nothing, and no word of the provider's is shown", async () => {
    const { url } = serve();
    const { code, said } = await monad(["add", "openai"], ["sk-test-wrong9999wrong"], companiesAt(url));
    expect([code, read(), said.includes("wrong9999")]).toEqual([undefined, undefined, false]);
    expect(said).toContain("OpenAI does not accept this key. Nothing was changed.");
  });

  test("what is no key of a provider never leaves this computer", async () => {
    const { url, asked } = serve();
    for (const [typed, why] of [
      ["sk-ant-oat01-abcdefgh", "takes API keys only"],
      ["eyJhbGciOi.eyJzdWIi.c2ln", "takes API keys only"],
      ["two words", "no spaces"],
      ["k\u00e9y", "no spaces"],
    ] as const) {
      const { error, said } = await monad(["add", "anthropic"], [typed], companiesAt(url));
      expect(error).toContain(why);
      expect(said).not.toContain(typed);
    }
    expect([asked, read()]).toEqual([[], undefined]);
  });

  test("Ctrl-C at any question, and an answer with nothing in it, leave the file as it was", async () => {
    const { url } = serve();
    const old = '{ "models" : {} }';
    write(old);
    for (const [answers, code] of [[[undefined], 130], [[""], 1], [[KEY, undefined], 130], [[KEY, ""], 1]] as [Answer[], number][]) {
      expect([(await monad(["add", "openai"], answers, companiesAt(url))).code, read()]).toEqual([code, old]);
    }
  });

  test("a provider that does not answer, or in a way that nobody knows, writes nothing", async () => {
    const off = serve();
    await stops.pop()?.();
    expect((await monad(["add", "openai"], [KEY], companiesAt(off.url))).error).toBe("OpenAI does not answer. Nothing was changed. Try again later.");
    const strange = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`trouble with ${KEY}`, { status: 503 }) });
    stops.push(() => strange.stop(true));
    expect((await monad(["add", "openai"], [KEY], companiesAt(`http://127.0.0.1:${strange.port}/`))).error).toBe("OpenAI did not give its list of models (HTTP 503). Nothing was changed. Try again later.");
    expect(read()).toBeUndefined();
  });

  test("again: Enter keeps the key, a new one takes its place, and what somebody wrote stays", async () => {
    const mine = `{
  "loop": {"maxSteps": 7},
  "providers": { "openai": { "paid": true, "apiKey": "${KEY}" }, "studio": {"baseURL":"http://127.0.0.1:1234/v1"} },
  "models": {
    "openai/m-one": { "contextWindow": 5 }
  }
}`;
    write(mine);
    const { url } = serve();
    const kept = await monad(["add", "openai"], ["", "1 2"], companiesAt(url));
    expect(kept.questions[0]).toBe("API key for OpenAI, which is not shown as you type or paste it (Enter keeps the one that is there): ");
    const added = mine.replace('"contextWindow": 5 }', '"contextWindow": 5 },\n    "openai/m-two": {}');
    expect([kept.code, read()]).toEqual([0, added]);
    const nothing = await monad(["add", "openai"], ["", ""], companiesAt(url));
    expect([nothing.code, nothing.said.endsWith("No model was chosen. Nothing was changed.\n"), read()]).toEqual([1, true, added]);
    // One that does not work any more is replaced alone, with no new model.
    write(mine.replace(KEY, "sk-test-old"));
    const { code, said } = await monad(["add", "openai"], [KEY, ""], companiesAt(url));
    expect([code, read()]).toEqual([0, mine]);
    expect(said).not.toContain(KEY);
    write(mine.replace(KEY, "sk-test-old"));
    expect((await monad(["add", "openai"], [""], companiesAt(url))).said).toContain("OpenAI does not accept the key that is there. Nothing was changed.");
  });

  test("again, for a model that was set up before its provider's list said whether it sees pictures: that alone is added", async () => {
    const mine = `{
  "providers": { "openrouter": { "apiKey": "${KEY}" } },
  "models": { "openrouter/a/x": { "contextWindow": 5 }, "openrouter/a/mine": { "seesPictures": false } }
}`;
    write(mine);
    const sees = { architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["tools"] };
    const { url } = serve({ models: [{ id: "a/x", context_length: 262_144, ...sees }, { id: "a/mine", ...sees }] });
    expect((await monad(["add", "openrouter"], ["", "1 2"], companiesAt(url))).code).toBe(0);
    expect(read()).toBe(mine.replace('"contextWindow": 5 }', '"contextWindow": 5, "seesPictures": true }'));
  });

  test("an address that the file has for the name is kept, and gets the key", async () => {
    const { url, asked } = serve({ models: [{ id: "claude-x" }] });
    write({ providers: { anthropic: { baseURL: `${url}v1` } } });
    const { code, said } = await monad(["add", "anthropic"], [KEY, "1"]);
    expect([code, asked]).toEqual([0, [{ path: "GET /v1/models", key: KEY }]]);
    // Before the key is asked for, because the name says something else.
    const [before, after] = said.split("API key for") as [string, string];
    expect(before).toBe(`providers.json has another address for anthropic: ${url}v1. The key goes there.\n`);
    expect(after).toContain("Asking the server that providers.json names anthropic.");
    expect(JSON.parse(read() as string)).toEqual({ providers: { anthropic: { baseURL: `${url}v1`, apiKey: KEY } }, models: { "anthropic/claude-x": {} } });
    // A chat at the address without /v1 would find nothing.
    write({ providers: { openai: { baseURL: url } } });
    expect((await monad(["add", "openai"], [KEY, "1"])).code).toBe(0);
    expect(JSON.parse(read() as string).providers).toEqual({ openai: { baseURL: `${url}v1`, apiKey: KEY } });
    // The same rule as for a chat: a key does not go through a network in the clear.
    write({ providers: { openai: { baseURL: "http://192.0.2.7/v1" } } });
    expect((await monad(["add", "openai"])).error).toContain("wants a key, and over http others could read it");
  });

  test("a file that somebody saves meanwhile keeps what is new in it, and a key goes to no address that it was not asked for", async () => {
    const { url } = serve();
    const saves = (config: object): Answer => async () => {
      write(config);
      return "1";
    };
    const loop = { loop: { maxSteps: 7 } };
    expect((await monad(["add", "openai"], [KEY, saves(loop)], companiesAt(url))).code).toBe(0);
    expect(JSON.parse(read() as string)).toEqual({ ...loop, providers: { openai: { apiKey: KEY } }, models: { "openai/m-one": {} } });
    const moved = { providers: { openai: { baseURL: "https://gateway.example/v1" } } };
    expect((await monad(["add", "openai"], [KEY, saves(moved)], companiesAt(url))).error).toContain("somebody changed the address of openai");
    expect(JSON.parse(read() as string)).toEqual(moved);
  });

  test("a key in the environment is spoken of, because it wins", async () => {
    const { url } = serve();
    env.OPENAI_API_KEY = "sk-test-other";
    const { said } = await monad(["add", "openai"], [KEY, "1"], companiesAt(url));
    expect(said).toContain("OPENAI_API_KEY is set in this terminal. A monadd that was started with it uses that key and not the one in the file.");
    expect(said).not.toContain("sk-test-other");
  });
});

describe("the choice of models", () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ id: `gpt-${index}-${index % 2 ? "odd" : "even"}`, created: 100 - index }));

  test("a part of a name makes a long list short, and numbers choose from what is shown", async () => {
    const { url } = serve({ models: many });
    const { code, said } = await monad(["add", "openai"], [KEY, "40", "EVEN", "5-O", "7", "0", "2"], companiesAt(url));
    expect(code).toBe(0);
    expect(said).toContain("OpenAI has 60 models.");
    expect(said).toContain("30 of 60 are shown. Type a part of a name to see others.");
    expect(said).toContain("There is no number 40 in this list.");
    expect(said).toContain("There is no number 7 in this list.");
    expect(said).toContain("There is no number 0 in this list.");
    expect(JSON.parse(read() as string).models).toEqual({ "openai/gpt-15-odd": {} });
  });

  test("a part that no name has, and a server's name for people that would move the cursor", async () => {
    const { url } = serve({ models: [{ id: "claude-x", display_name: "Cl\u001b[2Jaude" }] });
    const { said } = await monad(["add", "anthropic"], [KEY, "gemini", "1"], companiesAt(url));
    expect(said).toContain("No model has that in its name.");
    expect(said).not.toContain("\u001b[2J");
  });
});

describe("a server of the owner's", () => {
  test("an Ollama: its address alone is written, and its models are there by themselves", async () => {
    const pc = ollama({ models: { "qwen3:8b": { context: 40_960 }, "gemma3:4b": { context: 8192, capabilities: ["completion"] } } });
    const { code, said, questions } = await monad(["add", "pc", "--url", pc.url.replace("http://", "").replace(/\/$/, "")]);
    expect([code, questions]).toEqual([0, []]);
    expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: pc.url } } });
    expect(said).toContain("  qwen3:8b\n");
    expect(said).toContain("  gemma3:4b (only talks)\n");
    expect(said).toContain("monad run --backend native:pc/qwen3:8b");
    expect(pc.chats()).toEqual([]);
    // Again, by its name alone or with the same address, it only says how it stands.
    const before = read();
    expect((await monad(["add", "pc"])).said).toContain("  qwen3:8b\n");
    expect((await monad(["add", "pc", "--url", `${pc.url}v1`])).code).toBe(0);
    expect(read()).toBe(before);
  });

  test("an Ollama without a model, and one that is too old, are written with what to do there", async () => {
    const pc = ollama({ models: {} });
    expect((await monad(["add", "pc", "--url", pc.url])).said).toContain("On this computer run: ollama pull qwen3:8b");
    const old = ollama({ version: "0.11.4" });
    expect((await monad(["add", "old", "--url", old.url])).said).toContain("The Ollama there is version 0.11.4, and monad needs 0.12.6 or later.");
    expect(Object.keys(JSON.parse(read() as string).providers)).toEqual(["pc", "old"]);
  });

  test("one that does not answer is written only when the person says so", async () => {
    const gone = ollama();
    gone.stop();
    const refused = await monad(["add", "pc", "--url", gone.url], [""]);
    expect([refused.code, read()]).toEqual([1, undefined]);
    expect(refused.questions).toEqual(["pc does not answer there. It may be off or asleep. Write its address down all the same? (y/N) "]);
    expect((await monad(["add", "pc", "--url", gone.url], ["y"])).code).toBe(0);
    expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: gone.url } } });
    expect((await monad(["add", "pc"])).error).toBe("pc does not answer. It may be off or asleep. Nothing was changed.");
  });

  test("one that was off when its address was written gets the address that its models are under, once it answers", async () => {
    const { url } = serve({ key: false });
    await monad(["add", "studio", "--url", url], ["y"], undefined, { is: "off" });
    expect(JSON.parse(read() as string)).toEqual({ providers: { studio: { baseURL: url } } });
    expect((await monad(["add", "studio"], ["1"])).code).toBe(0);
    const written = { providers: { studio: { baseURL: `${url}v1` } }, models: { "studio/m-one": {} } };
    expect(JSON.parse(read() as string)).toEqual(written);
    // One that is right is not touched, whatever else the entry has, and a company has none of its own.
    const mine = `{"providers":{"studio":{ "baseURL" : "${url}v1", "paid":false}},"models":{"studio/m-one":{}}}`;
    write(mine);
    expect([(await monad(["add", "studio"], ["1"])).code, read()]).toEqual([0, mine]);
  });

  test("an Ollama that is slow to say what its models can do is waited for, and what is still open is no missing model", async () => {
    const pc = ollama({ models: { "qwen3:8b": { context: 40_960 } } });
    const slow = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/api/show") await Bun.sleep(2500);
        return await fetch(new URL(pathname, pc.url), { method: request.method, body: request.method === "POST" ? await request.text() : undefined });
      },
    });
    stops.push(() => slow.stop(true));
    const { said } = await monad(["add", "pc", "--url", `http://127.0.0.1:${slow.port}`]);
    expect(said).toStartWith("Asking pc.\npc is an Ollama, and its models are in monad's list.");
    expect(said).toContain("  qwen3:8b\n");
    const seeing = async (...models: Extract<ServerLook, { models: unknown }>["models"]) => (await monad(["add", "pc"], [], undefined, { is: "ollama", models })).said;
    expect(await seeing({ name: "one" }, { name: "two" })).toBe("Asking pc.\npc has not said yet what 2 of its models can do. They come into monad's list as soon as it has.\n");
    expect(await seeing({ name: "one", fits: "yes" }, { name: "two" })).toContain("  one\nTry one: monad run --backend native:pc/one\npc has not said yet what 1 of its models can do.");
    expect(await seeing({ name: "one", fits: "no-chat" })).toBe("Asking pc.\npc has no model yet that monad can work with. On this computer run: ollama pull qwen3:8b\n");
    expect(await seeing({ name: "one", fits: "no-tools" }, { name: "two", fits: "yes" })).toContain(
      "  one (only talks)\n  two\nOne that only talks cannot read files or run commands.\nTry one: monad run --backend native:pc/two\n",
    );
    // Ctrl-C ends the wait, and nothing is written.
    const before = read();
    const terminal = new FakeTerminal();
    const waiting = runModel(["add", "other", "--url", pc.url], { terminal, env, look: async () => await new Promise<never>(() => {}) });
    await waitFor(() => terminal.output === "Asking other.\n", "the question to the server");
    terminal.pressCtrlC();
    expect([await waiting, read()]).toEqual([130, before]);
  });

  test("any other server: its list, the address where that is, and no key unless it wants one", async () => {
    const { url, asked } = serve({ key: false, models: [{ id: "local", max_model_len: 32_768 }, { id: "other" }] });
    const { code, said, hidden } = await monad(["add", "studio", "--url", url], ["1 2"]);
    expect([code, hidden]).toEqual([0, []]);
    expect(JSON.parse(read() as string)).toEqual({ providers: { studio: { baseURL: `${url}v1` } }, models: { "studio/local": { contextWindow: 32_768 }, "studio/other": {} } });
    expect(asked.map(({ path }) => path)).toEqual(["GET /api/version", "GET /lmstudio-greeting", "GET /props", "GET /v1/models", "GET /v1/models"]);
    expect(said).toContain('its "contextWindow" in providers.json has to be the size that the server was started with');
    expect(said).not.toContain("spending limit");
    // Later another one of its models.
    write({ providers: { studio: { baseURL: `${url}v1` } } });
    expect((await monad(["add", "studio"], ["2"])).code).toBe(0);
    expect(JSON.parse(read() as string).models).toEqual({ "studio/other": {} });
  });

  test("one that wants a key gets it asked, and says whether it is paid", async () => {
    const { url, asked } = serve();
    const { code, said, questions } = await monad(["add", "gateway", "--url", `${url}v1`], [KEY, "1", "yes"]);
    expect([code, said.includes(KEY)]).toEqual([0, false]);
    expect(questions).toEqual(["API key for gateway, which is not shown as you type or paste it: ", expect.any(String), "Do you pay for what is used there? (y/N) "]);
    expect(JSON.parse(read() as string)).toEqual({ providers: { gateway: { baseURL: `${url}v1`, apiKey: KEY, paid: true } }, models: { "gateway/m-one": {} } });
    expect(asked.map(({ key }) => key)).toEqual([null, null, KEY]);
    expect(said).toContain("spending limit");
    // It is asked once whether that is paid, and a key that is there is used without a question.
    const again = await monad(["add", "gateway"], ["", "2"]);
    expect([again.code, again.questions.length]).toEqual([0, 2]);
    expect(Object.keys(JSON.parse(read() as string).models)).toEqual(["gateway/m-one", "gateway/m-two"]);
  });

  test("a program that is neither, and Ollama on this computer, which needs nothing", async () => {
    const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<html>") });
    stops.push(() => page.stop(true));
    expect((await monad(["add", "web", "--url", `http://127.0.0.1:${page.port}/`])).error).toContain("is no model server that monad knows, and it gives no list of models");
    const here = ollama();
    env.MONAD_OLLAMA_PORT = here.port;
    const { code, said } = await monad(["add", "ollama"]);
    expect([code, read()]).toEqual([0, undefined]);
    expect(said).toContain("monad run --backend native:ollama/qwen3:8b");
    expect((await monad(["add", "mine", "--url", `http://localhost:${here.port}`])).error).toBe("That is the Ollama on this computer. monad finds it by itself, under the name ollama.");
    here.stop();
    expect((await monad(["add", "ollama"])).error).toBe("ollama does not answer. Install Ollama on this computer, or start it. Nothing has to be set up in monad for it.");
    expect(read()).toBeUndefined();
    env.MONAD_OLLAMA_PORT = String(page.port);
    expect((await monad(["add", "ollama"])).error).toBe("another program answers in the place of Ollama on this computer. Stop it there, and start Ollama");
    write({ providers: { ollama: { baseURL: here.url } } });
    expect((await monad(["add", "ollama"])).error).toBe("ollama does not answer. It may be off or asleep. Nothing was changed.");
  });

  test("plain http through a network is said, and gets no key", async () => {
    const pc = "http://192.0.2.7:11434/";
    const { said } = await monad(["add", "pc", "--url", pc], [], undefined, { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes" }] });
    expect(said).toContain("Nothing hides what goes from this computer to pc");
    const wants = serve();
    const there = ((asked: string, init: RequestInit) => fetch(asked.replace("http://192.0.2.8/", wants.url), init)) as typeof fetch;
    const { error, questions } = await monad(["add", "other", "--url", "http://192.0.2.8/v1"], [], there, { is: "other" });
    expect([error, questions]).toEqual(["other wants a key, and over http others could read it. Give an address that begins with https. Nothing was changed.", []]);
    expect(Object.keys(JSON.parse(read() as string).providers)).toEqual(["pc"]);
  });

  test("over https a key is asked for though the list needs none, since a chat can need it", async () => {
    const { url, asked } = serve({ key: false });
    const there = ((given: string, init: RequestInit) => fetch(given.replace("https://gateway.example/", url), init)) as typeof fetch;
    const add = async (...answers: Answer[]) => await monad(["add", "gateway", "--url", "https://gateway.example/v1"], answers, there, { is: "other" });
    const { code, questions } = await add("", "1");
    expect([code, questions[0]]).toEqual([0, "API key for gateway, which is not shown as you type or paste it (Enter for none): "]);
    expect(JSON.parse(read() as string)).toEqual({ providers: { gateway: { baseURL: "https://gateway.example/v1" } }, models: { "gateway/m-one": {} } });
    expect((await add(KEY, "", "n")).code).toBe(0);
    expect(JSON.parse(read() as string).providers).toEqual({ gateway: { baseURL: "https://gateway.example/v1", apiKey: KEY, paid: false } });
    expect(asked.map(({ key }) => key)).toEqual([null, KEY]);
  });
});

describe("the other servers that monad knows", () => {
  const started = <S extends { stop: () => unknown }>(server: S): S => {
    stops.push(() => server.stop());
    return server;
  };

  test("on another computer: the address is all that is written, and the models are there by themselves", async () => {
    for (const [server, name, model] of [
      [started(startFakeLmStudio()), "LM Studio", "qwen3-0.6b"],
      [started(startFakeLlama()), "llama.cpp", "Qwen3-0.6B-Q4_K_M.gguf"],
      [started(startFakeVllm()), "vLLM", "ibm-granite/granite-4.0-350m"],
    ] as const) {
      write({});
      const { code, said, questions } = await monad(["add", "pc", "--url", server.url]);
      expect([code, questions]).toEqual([0, []]);
      expect(said).toBe(
        `Asking pc.\npc is ${name}, and its models are in monad's list. What comes or goes there comes or goes in the list by itself.\n  ${model}\nTry one: monad run --backend native:pc/${model}\n`,
      );
      expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: server.url } } });
    }
  });

  test("their models are under /v1, which the address gets that is written, with or without it", async () => {
    for (const server of [started(startFakeLmStudio()), started(startFakeLlama()), started(startFakeVllm())]) {
      for (const end of ["", "/", "/v1", "/v1/"]) {
        write({});
        expect((await monad(["add", "pc", "--url", server.url.replace("/v1", end)])).code).toBe(0);
        expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: server.url } } });
      }
    }
  });

  test("on this computer they need nothing, and their names and ports are taken", async () => {
    const lm = started(startFakeLmStudio({ models: {} }));
    const vllm = started(startFakeVllm());
    Object.assign(env, { MONAD_LM_STUDIO_PORT: lm.port, MONAD_VLLM_PORT: vllm.port });
    expect((await monad(["add", "vllm"])).said).toContain("Try one: monad run --backend native:vllm/ibm-granite/granite-4.0-350m\n");
    expect((await monad(["add", "lm-studio"])).said).toBe("Asking lm-studio.\nlm-studio has no model yet that monad can work with. Get one for a chat there in LM Studio.\n");
    expect((await monad(["add", "mine", "--url", `http://localhost:${vllm.port}`])).error).toBe("That is the vLLM on this computer. monad finds it by itself, under the name vllm.");
    expect((await monad(["add", "vllm", "--url", "http://192.0.2.7/v1"])).error).toContain("is a name that monad knows");
    // Any other program on such a port can have a name.
    const strange = serve({ key: false });
    env.MONAD_VLLM_PORT = new URL(strange.url).port;
    expect((await monad(["add", "vllm"])).error).toBe("another program answers in the place of vLLM on this computer. If that is a server of yours, give it a name of its own: monad model add <name> --url <address>");
    expect((await monad(["add", "mine", "--url", strange.url], ["1"])).code).toBe(0);
    vllm.stop();
    env.MONAD_VLLM_PORT = vllm.port;
    expect((await monad(["add", "vllm"])).error).toBe("vllm does not answer. Start vLLM on this computer. Nothing has to be set up in monad for it.");
  });

  test("one with a key gets a name of its own and the key", async () => {
    const vllm = started(startFakeVllm({ key: KEY }));
    const llama = started(startFakeLlama());
    llama.state.key = KEY;
    env.MONAD_LLAMA_CPP_PORT = llama.port;
    expect((await monad(["add", "llama-cpp"])).error).toBe(`llama-cpp wants a key. Give it a name of its own: monad model add <name> --url http://127.0.0.1:${llama.port}/v1`);
    for (const { url } of [vllm, llama]) {
      write({});
      expect((await monad(["add", "pc", "--url", url], [KEY, "1", "n"])).code).toBe(0);
      expect(JSON.parse(read() as string).providers).toEqual({ pc: { baseURL: url, apiKey: KEY, paid: false } });
    }
    // The phone reads what is written there, so it has a file's name and no path.
    expect(JSON.parse(read() as string).models).toEqual({ "pc/Qwen3-0.6B-Q4_K_M.gguf": { seesPictures: false } });
  });

  test("one that loads or is too old is written down, and says so", async () => {
    const llama = started(startFakeLlama());
    llama.state.loading = true;
    expect((await monad(["add", "pc", "--url", llama.url])).said).toBe("Asking pc.\npc still loads its model. That comes into monad's list as soon as it is loaded.\n");
    Object.assign(llama.state, { loading: false, caps: false, build: "b6100-65c797c4" });
    write({});
    expect((await monad(["add", "pc", "--url", llama.url])).said).toBe("Asking pc.\nThe llama.cpp there is b6100-65c797c4, which is too old for monad. Update it there; then its models are in monad's list by themselves.\n");
    expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: llama.url } } });
    // Whatever else it has in that place stays there.
    llama.state.build = "b6100-\u001b[2J/Users/somebody/llama.cpp";
    write({});
    const { said } = await monad(["add", "pc", "--url", llama.url.replace("/v1", "")]);
    expect(said).toBe("Asking pc.\nThe llama.cpp there is b6100, which is too old for monad. Update it there; then its models are in monad's list by themselves.\n");
    expect(JSON.parse(read() as string)).toEqual({ providers: { pc: { baseURL: llama.url } } });
    env.MONAD_LLAMA_CPP_PORT = llama.port;
    llama.state.build = "mine";
    expect((await monad(["add", "llama-cpp"])).said).toBe("Asking llama-cpp.\nThe llama.cpp there is too old for monad. Update it there; then its models are in monad's list by themselves.\n");
  });

  test("a name of these that the file has with an address is a server of the owner's as before", async () => {
    const mine = serve({ key: false });
    write({ providers: { vllm: { baseURL: `${mine.url}v1` } } });
    expect((await monad(["add", "vllm"], ["1"])).code).toBe(0);
    expect(JSON.parse(read() as string).models).toEqual({ "vllm/m-one": {} });
    expect((await monad(["add", "vllm", "--url", mine.url], ["2"])).code).toBe(0);
  });
});

describe("what the command refuses", () => {
  test("names and addresses, and nothing that it repeats could be a key", async () => {
    write({ providers: { pc: { baseURL: "http://192.0.2.7:11434/" } } });
    const before = read();
    const secret = "sk-0123456789abcdef0123";
    for (const [args, why] of [
      [["add"], "needs a name"],
      [["add", secret], "is no name for a provider"],
      [["add", "Bad Name"], "is no name for a provider"],
      [["add", "openai", secret], "takes one name"],
      [["add", "openai", `--key=${secret}`], "takes one name"],
      [["add", "pc", "--url"], "--url needs an address"],
      [["add", "nobody"], "monad knows no server with this name"],
      [["add", "anthropic", "--url", "http://192.0.2.7/"], "is a name that monad knows"],
      [["add", "ollama", "--url", "http://192.0.2.7/"], "is a name that monad knows"],
      [["add", "openai-compatible", "--url", "http://192.0.2.7/"], "is a name that monad knows"],
      [["add", "pc", "--url", "http://192.0.2.8:11434"], "pc has another address already"],
      [["add", "new", "--url", `http://me:${secret}@192.0.2.8`], "is no address that monad can use"],
      [["add", "new", "--url", `http://192.0.2.8/?key=${secret}`], "is no address that monad can use"],
      [["add", "new", "--url", "ftp://192.0.2.8/"], "is no address that monad can use"],
      [["add", "new", "--url", secret], "is no address that monad can use"],
      [["remove"], "needs a name"],
      [["remove", secret], "is no name for a provider"],
      [["remove", "nobody"], "providers.json has nothing under this name"],
      [["remove", `pc/${secret}`], "providers.json does not name this model"],
      [["list"], "monad model knows add and remove"],
    ] as const) {
      const { error, said } = await monad([...args]);
      expect([args.join(" "), error]).toEqual([args.join(" "), expect.stringContaining(why)]);
      expect(said).not.toContain(secret);
    }
    expect(read()).toBe(before);
  });

  test("without a terminal nothing runs, and a file that cannot be read is left alone", async () => {
    for (const args of [["add", "openai"], ["remove", "pc"]]) {
      const said = await runModel(args, { terminal: new FakeTerminal({ interactive: false }), env }).then(String, ({ message }) => message);
      expect(said).toContain("needs a terminal");
    }
    write('{ "providers": { "pc": ');
    expect((await monad(["add", "openai"])).error).toContain("is not valid JSON");
    expect(read()).toBe('{ "providers": { "pc": ');
    write({});
    if (!WINDOWS) {
      chmodSync(file(), 0o666);
      expect((await monad(["add", "openai"])).error).toContain("writable by other users");
    }
  });

  test("its help", async () => {
    for (const args of [[], ["--help"], ["help"], ["add", "--help"], ["add", "help"], ["add", "openai", "-h"], ["remove", "-h"], ["remove", "help"]]) {
      const terminal = new FakeTerminal({ interactive: false });
      expect([await runModel(args, { terminal, env }), terminal.output]).toEqual([0, expect.stringMatching(/^Usage: monad model <command>\n/)]);
    }
    // It is a name too.
    expect((await monad(["add", "help", "--url", "http://192.0.2.7"], [], undefined, { is: "ollama", models: [] })).code).toBe(0);
  });
});

describe("remove", () => {
  const FILE = `{
  "providers": {
    "openai": { "apiKey": "${KEY}" },
    "pc": { "baseURL": "http://192.0.2.7:11434/" }
  },
  "models": { "openai/a": {}, "pc/b": {}, "openai/c": {} }
}`;

  test("a provider with its key and its models, once the person says so", async () => {
    write(FILE);
    expect([(await monad(["remove", "openai"], [""])).code, (await monad(["remove", "openai"], [undefined])).code, read()]).toEqual([1, 130, FILE]);
    const { code, questions, said } = await monad(["remove", "openai"], ["y"]);
    expect(said).toEndWith("Done. A chat that is on it stays, and goes on when you choose another model for it.\n");
    expect([code, questions]).toEqual([0, ["Take openai, its API key and its 2 models out of providers.json? (y/N) "]]);
    expect(read()).toBe('{\n  "providers": {\n    "pc": { "baseURL": "http://192.0.2.7:11434/" }\n  },\n  "models": { "pc/b": {} }\n}');
    // Another name can begin with the same letters.
    write({ models: { "openai-compatible/m": {}, "openai/m": {} } });
    expect((await monad(["remove", "openai"], ["y"])).questions).toEqual(["Take openai and its model out of providers.json? (y/N) "]);
    expect(JSON.parse(read() as string)).toEqual({ models: { "openai-compatible/m": {} } });
  });

  test("one model, and nothing else", async () => {
    write(FILE);
    expect((await monad(["remove", "openai/a"], ["y"])).questions).toEqual(["Take the model openai/a out of providers.json? (y/N) "]);
    expect(read()).toBe(FILE.replace('"openai/a": {}, ', ""));
    // An Ollama's model is there because the Ollama has it.
    expect((await monad(["remove", "pc/other"])).error).toContain("ollama rm");
    const { said } = await monad(["remove", "pc/b"], ["y"]);
    expect(said).toStartWith("If pc is a server whose models monad finds by itself, the model stays in monad's list as long as it is there, and only its settings go. From an Ollama it goes with: ollama rm b, on the computer that it is on.\nTake the model pc/b out");
    // The provider is still there, and a chat needs no line for its model.
    expect(said).toEndWith("Done. A chat that is on it goes on.\n");
    write({ models: { "ollama/a": { contextWindow: 9000 } } });
    expect((await monad(["remove", "ollama/a"], [""])).said).toStartWith("The model stays in monad's list as long as ollama has it, and only its settings go.");
    expect((await monad(["remove", "ollama"], ["y"])).said).toEndWith("Done. A chat that is on it goes on.\n");
    // These are asked for no models, so what the file says is all that there is.
    const baseURL = "http://127.0.0.1:1/v1";
    write({ providers: { keyed: { baseURL, apiKey: KEY }, "openai-compatible": { baseURL } }, models: { "keyed/m": {}, "openai-compatible/m": {} } });
    for (const name of ["keyed", "openai-compatible"]) {
      expect((await monad(["remove", `${name}/m`], [""])).said).toStartWith(`Take the model ${name}/m out`);
    }
  });
});

describe("with a running monadd", () => {
  let daemon: TestDaemon;
  /** Without Codex and opencode, which stand as they do on this computer. */
  const backends = async () =>
    (await control<{ backends: HarnessEntry[] }>(daemon, "/v1/harness")).backends.filter(({ id }) => id !== "codex-acp" && id !== "opencode-acp").map(({ id, state }) => `${id} ${state}`);

  test("a new model is in its list without a restart, and the change of the file asks nobody else", async () => {
    daemon = await bootDaemon(home);
    stops.push(async () => {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
    });
    // Started behind monadd: on Windows that would hold its port open.
    const { url } = serve();
    const pc = ollama();
    expect(await backends()).toEqual(["claude-acp unreachable", "native not_installed"]);
    expect((await monad(["add", "openai"], [KEY, "1"], companiesAt(url))).code).toBe(0);
    expect((await monad(["add", "pc", "--url", pc.url])).code).toBe(0);
    expect(await backends()).toEqual(["claude-acp unreachable", "native:openai/m-one ready", "native:pc/qwen3:8b ready"]);
    expect((await monad(["remove", "openai"], ["y"])).code).toBe(0);
    expect(await backends()).toEqual(["claude-acp unreachable", "native:pc/qwen3:8b ready"]);
  });
});

/** The command itself in a terminal of its own. bun has none for Windows. */
describe.skipIf(WINDOWS)("on a pseudo terminal", () => {
  /** The same on macOS and Linux. */
  const ECHO = 8;
  const inTerminal = (...args: string[]) => run(CLI_MAIN, ...args);
  function run(...args: string[]) {
    let screen = "";
    const proc = Bun.spawn([process.execPath, ...args], {
      env: { PATH: process.env.PATH, HOME: home, TERM: "xterm", ...env },
      terminal: {
        cols: 100,
        rows: 40,
        data: (_terminal, data) => {
          screen += Buffer.from(data).toString();
        },
      },
    });
    stops.push(async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    });
    // A busy computer takes its time to start a program.
    const reads = async (text: string, times = 1) => await waitFor(() => screen.split(text).length > times, `the screen to have "${text}"`, 45_000);
    /** Reads a question, and waits until the command takes the keys: before that the terminal itself shows what is pressed. */
    const isAsked = async (question: string, times?: number) => {
      await reads(question, times);
      await waitFor(() => proc.terminal !== undefined && (proc.terminal.localFlags & ECHO) === 0, "a terminal that shows nothing itself");
    };
    return { proc, isAsked, screen: () => screen, press: (keys: string) => proc.terminal?.write(keys) };
  }

  test("a pasted key is on no screen, a wrong character is taken back, and the next question shows what is typed", async () => {
    const { url, asked } = serve();
    write({ providers: { anthropic: { baseURL: `${url}v1` } } });
    const run = inTerminal("model", "add", "anthropic");
    await run.isAsked("paste it: ");
    run.press(`${KEY}x\u007f`);
    await Bun.sleep(100);
    run.press("\r");
    await run.isAsked("part of a name");
    run.press("two\r");
    await run.isAsked("part of a name", 2);
    run.press("1\r");
    expect(await run.proc.exited).toBe(0);
    expect(asked).toEqual([{ path: "GET /v1/models", key: KEY }]);
    expect(run.screen()).not.toContain(KEY.slice(0, 12));
    expect(run.screen()).not.toContain("*");
    expect(JSON.parse(read() as string)).toMatchObject({ providers: { anthropic: { apiKey: KEY } }, models: { "anthropic/m-two": {} } });
  });

  test("a key that is pasted again while the server is asked is on no screen and answers no question, and Ctrl-C ends the wait", async () => {
    const waiting: (() => void)[] = [];
    const slow = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: async () => {
        await new Promise<void>((resolve) => waiting.push(resolve));
        return Response.json({ data: [{ id: "m-one" }] });
      },
    });
    stops.push(() => slow.stop(true));
    write({ providers: { anthropic: { baseURL: `http://127.0.0.1:${slow.port}/v1` } } });
    const before = read();
    const started = async (count: number) => {
      const run = inTerminal("model", "add", "anthropic");
      await run.isAsked("paste it: ");
      run.press(`${KEY}\r`);
      await waitFor(() => waiting.length === count, "the question to the server");
      run.press(`${KEY}\r`);
      await Bun.sleep(300);
      return run;
    };
    const run = await started(1);
    waiting[0]?.();
    await run.isAsked("part of a name: ");
    run.press("\r");
    expect(await run.proc.exited).toBe(1);
    expect(run.screen()).toContain("No model was chosen.");
    expect(run.screen()).not.toContain(KEY.slice(0, 12));
    const stopped = await started(2);
    stopped.press("\u0003");
    expect(await stopped.proc.exited).toBe(130);
    waiting[1]?.(); // A server of Bun's does not stop before its answers are done.
    expect(stopped.screen()).toContain("Nothing was changed.");
    expect(stopped.screen()).not.toContain(KEY.slice(0, 12));
    expect(read()).toBe(before);
  });

  test("after the wait the terminal is as it was before", async () => {
    const module = JSON.stringify(new URL("../src/terminal.ts", import.meta.url).href);
    const { proc, screen } = run("-e", `import { processTerminal } from ${module}; await processTerminal().quietly(Bun.sleep(1)); console.log("raw: " + process.stdin.isRaw);`);
    expect(await proc.exited).toBe(0);
    expect(screen()).toContain("raw: false");
  });

  test("a terminal that is to show nothing while something runs does so only then, also where that fails", async () => {
    const module = JSON.stringify(new URL("../src/terminal.ts", import.meta.url).href);
    const { proc, screen } = run("-e", `
      import { processTerminal } from ${module};
      const terminal = processTerminal();
      const look = () => console.log(Bun.spawnSync(["stty", "-a"], { stdin: "inherit" }).stdout.toString().match(/-?\\b(echo|icanon|isig)\\b/g).toSorted().join());
      await terminal.unseen(async () => look());
      look();
      await terminal.unseen(() => terminal.quietly(Promise.reject(new Error("no")))).catch(() => {});
      look();
    `);
    expect(await proc.exited).toBe(0);
    expect(screen().trim().split(/\s+/)).toEqual(["-echo,icanon,isig", "echo,icanon,isig", "echo,icanon,isig"]);
  });

  test("Ctrl-C at the key ends the command with 130, and the file is as it was", async () => {
    const run = inTerminal("model", "add", "openai");
    await run.isAsked("paste it: ");
    run.press("sk-test-half");
    await Bun.sleep(100);
    run.press("\u0003");
    expect(await run.proc.exited).toBe(130);
    expect([read(), run.screen().includes("half")]).toEqual([undefined, false]);
  });
});
