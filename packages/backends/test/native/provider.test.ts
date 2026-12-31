import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type QueueVerdict, refuseProxy, type SessionManager } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";
import { APICallError, RetryError, StreamProviderError, streamText } from "ai";
import { setMember } from "../../src/native/json-edit.ts";
import { UnfitServerError } from "../../src/native/ollama.ts";
import {
  buildNativeModel,
  changeProviders,
  configuredKeys,
  idBaseUrlRefusal,
  isListening,
  loadProvidersConfig,
  type NativeSetup,
  type NativeSpec,
  nativeSetup,
  providerErrorDetail,
  providerErrorText,
  type ProvidersConfig,
  providersNotes,
  refusalOf,
  secretKeys,
} from "../../src/native/provider.ts";
import { NOT_LOADED, RUNNER_GONE } from "../fixtures/fake-ollama.ts";
import { divert, startOpenAI } from "../fixtures/strict-servers.ts";
import { SECRET, WINDOWS } from "./helpers.ts";
import { cleanUpDaemons, daemon, errors, results, session, shape } from "./scripted.ts";

let home: string;
let env: Record<string, string | undefined>;
const file = () => join(home, "providers.json");
const write = (content: unknown, mode = 0o600) => {
  writeFileSync(file(), typeof content === "string" ? content : JSON.stringify(content));
  chmodSync(file(), mode);
};
const thrown = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("nothing was thrown");
};
const spec = (id: string) => parseBackendId(`native:${id}`) as NativeSpec;
/** A made-up key, put together here so that no scanner of the source takes it for one. */
const BODY = ["aB3dE5fG7hJ9", "kL1mN3pQ5rS7", "tU9vW1xY3zA5"].join("");
const key = (prefix: string, between = "") => [prefix, between, BODY].join("");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-providers-"));
  env = { MONAD_HOME: home };
});
afterEach(async () => {
  rmSync(home, { recursive: true, force: true });
  await cleanUpDaemons();
});

describe("the native backends a phone may start (decision record 0014)", () => {
  const usable = (setup: NativeSetup) => setup.models.map(({ id }) => id);

  test("each model providers.json names whose provider it configures, by an id without a base URL", () => {
    write({
      providers: { "openai-compatible": { baseURL: "http://127.0.0.1:8080/v1" } },
      models: {
        "openai-compatible/qwen": { contextWindow: 32_768 },
        "openai-compatible/x@http://192.0.2.1/v1": {},
        "anthropic/claude-x": {},
      },
    });
    const models = [{ id: "native:openai-compatible/qwen", model: "qwen" }];
    const providers = [{ id: "openai-compatible", baseURL: "http://127.0.0.1:8080/v1", here: true, paid: false, keyed: false }];
    expect(usable(nativeSetup(env))).toEqual(["native:openai-compatible/qwen"]);
    // A key in the environment configures its provider.
    expect(usable(nativeSetup({ ...env, ANTHROPIC_API_KEY: "sk-test" }))).toEqual([
      "native:openai-compatible/qwen",
      "native:anthropic/claude-x",
    ]);
    // A mistake in the mixed destinations is theirs alone.
    for (const mixedModels of [{ "gpt-5.1": "native:openai/m", "my model": 7 }, [], "native:openai/m", null]) {
      write({
        providers: { "openai-compatible": { baseURL: "http://127.0.0.1:8080/v1" } },
        models: { "openai-compatible/qwen": {} },
        mixedModels,
      });
      expect(nativeSetup(env)).toEqual({ models, providers });
    }
  });

  test("a model with less than 16,384 tokens is said to hold little, whoever has it, and one of unknown size is not", () => {
    const at = { baseURL: "http://127.0.0.1:8080/v1" };
    const sizes = { "pc/a": 16_383, "pc/b": 16_384, "ollama/c": 4096, "openai/d": 8000 };
    write({
      providers: { pc: at, openai: { apiKey: SECRET } },
      models: { ...Object.fromEntries(Object.entries(sizes).map(([id, contextWindow]) => [id, { contextWindow }])), "pc/e": {}, "ollama/f": {} },
    });
    expect(nativeSetup(env).models.filter(({ holdsLittle }) => holdsLittle).map(({ model }) => model)).toEqual(["a", "c", "d"]);
  });

  test("whether a model sees pictures is the file's word where it has one, and else nobody knows it", () => {
    write({ providers: { openai: { apiKey: SECRET } }, models: { "openai/a": { seesPictures: true }, "openai/b": { seesPictures: false }, "openai/c": {} } });
    const models = nativeSetup(env).models.map(({ model, seesPictures }) => [model, seesPictures]);
    expect(models).toEqual([["a", true], ["b", false], ["c", undefined]]);
    expect(Object.keys(nativeSetup(env).models[2] ?? {})).toEqual(["id", "model"]);
  });

  test("why nothing runs: the file cannot be read, names no model, or names one in a way that is none", () => {
    write("{");
    const unread = "monad cannot read its providers.json. On the computer run: monad harness";
    expect(nativeSetup(env)).toEqual({ models: [], wrong: { hint: unread, detail: `${file()} is not valid JSON` } });
    write({ providers: { openai: { apikey: SECRET } } });
    const { models, wrong } = nativeSetup(env);
    expect([models, wrong?.detail]).toEqual([[], expect.stringContaining("providers.openai (unrecognized_keys)")]);
    expect(wrong?.detail).not.toContain(SECRET);

    const form =
      '"<provider>/<model>", without an address. The provider is anthropic, openai, openrouter, ollama, lm-studio, llama-cpp or vllm, or the name of an entry with a "baseURL" under "providers", in small letters, digits and -';
    const nothing = {
      hint: "No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic",
      detail: "no model was found for monad's own loop. Start Ollama, LM Studio, llama.cpp's server or vLLM on this computer, or run: monad model add anthropic, openai or openrouter, or for a server of yours: monad model add <name> --url <address>",
    };
    write({ providers: { openai: { apiKey: SECRET } } });
    expect(nativeSetup(env)).toEqual({ models: [], wrong: nothing });
    rmSync(file());
    expect(nativeSetup(env)).toEqual({ models: [], wrong: nothing });

    // Beside a good one too. The names themselves are not said: a key can be in the wrong place.
    write({
      providers: { openai: { apiKey: SECRET } },
      models: { "openai/gpt-x": {}, "OpenAI/gpt-y": {}, [SECRET]: {}, "openai-compatible/x@http://192.0.2.1/v1": {} },
    });
    expect(nativeSetup(env)).toMatchObject({
      models: [{ id: "native:openai/gpt-x", model: "gpt-x" }],
      wrong: {
        hint: "providers.json names a model in a way that monad does not know. On the computer run: monad harness",
        detail: `3 of the names under "models" in ${file()} cannot be used. A name is ${form}`,
      },
    });
  });

  test("the models of a provider that cannot run are one entry without their names, which the computer's own person gets with the reason", () => {
    const cases: Array<[string, unknown, string]> = [
      ["openai-compatible/qwen", {}, `needs a base URL: append @http://host:port/v1 to the backend id or set providers["openai-compatible"].baseURL in ${file()}`],
      ["openai/gpt-x", {}, "needs an API key: set OPENAI_API_KEY in the environment monadd was started from, or run: monad model add openai."],
      ["anthropic/claude-x", { anthropic: { apiKey: " " } }, "needs an API key: set ANTHROPIC_API_KEY"],
      ["anthropic/claude-x", { anthropic: { apiKey: `sk-ant-oat01-${SECRET}` } }, "subscription token"],
      ["openai/gpt-x", { openai: { apiKey: SECRET, baseURL: "http://192.0.2.1/v1" } }, "over plain http"],
    ];
    for (const [name, providers, why] of cases) {
      const provider = spec(name).provider;
      // Beside one that works.
      write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" }, ...(providers as object) }, models: { "openai-compatible/good": {}, [name]: {} } });
      if (name === "openai-compatible/qwen") {
        write({ models: { [name]: {} } });
      }
      const { models, unready, wrong } = nativeSetup(env);
      const hint = `A model of ${provider} is not set up for monad. On the computer run: monad harness`;
      expect(unready).toEqual([{ provider, wrong: { hint, detail: expect.stringContaining(why) } }]);
      const detail = unready?.[0]?.wrong.detail as string;
      expect(detail).not.toContain(SECRET);
      expect(detail).toBe(`${name} cannot run: ${thrown(() => buildNativeModel(spec(name), loadProvidersConfig(env), env, { idBaseUrl: "any" }))}`);
      expect(wrong).toBeUndefined();
      expect(models.map(({ id }) => id)).toEqual(name === "openai-compatible/qwen" ? [] : ["native:openai-compatible/good"]);
    }
  });

  test("whatever is typed as the name of a model that cannot run, none of it is in what a phone gets", () => {
    const typed = ["https%3A%2F%2F192.0.2.9%2Fv1", "http:/192.0.2.9/v1", "192.0.2.9:8080/v1", "somebody:word@192.0.2.9/v1", "file:/Users/somebody/q.gguf", "../q.gguf", "$HOME/q.gguf", "C:\\q.gguf"];
    write({ models: Object.fromEntries([...typed.map((name) => `openai-compatible/${name}`), "openai/gpt-x", `openai/${key("sk-")}`].map((name) => [name, {}])) });
    const { models, unready = [], wrong } = nativeSetup(env);
    expect([models, unready.map(({ provider, wrong }) => [provider, wrong.hint])]).toEqual([
      [],
      [
        ["openai-compatible", `${typed.length} models of openai-compatible are not set up for monad. On the computer run: monad harness`],
        ["openai", "A model of openai is not set up for monad. On the computer run: monad harness"],
      ],
    ]);
    // The computer's own person sees which, but for a key.
    expect(unready[0]?.wrong.detail).toStartWith(`${typed.map((name) => `openai-compatible/${name}`).join(", ")} cannot run: `);
    expect(unready[1]?.wrong.detail).toStartWith("openai/gpt-x cannot run: ");
    expect(wrong?.detail).toStartWith(`1 of the names under "models" in ${file()} looks like an API key`);
    expect(JSON.stringify([unready, wrong])).not.toContain(BODY);
  });

  describe("a name that a session can run on", () => {
    const keys: Record<string, string> = {
      "OpenAI's": key("sk-"),
      "OpenAI's of a project": key("sk-proj-"),
      "Anthropic's": key("sk-ant-api03-"),
      "OpenRouter's": `sk-or-v1-${"0123456789abcdef".repeat(4)}`,
      "one of 32 hex digits": `sk-${"0a1b2c3d".repeat(4)}`,
      "one of letters alone": `sk-${"abcdefghij".repeat(4)}`,
      "one in capitals": key("SK-"),
      "one with a separator in it": key("sk-", "a_B-"),
      "Groq's": key("gsk_"),
      "Google's": key("AIza", "Sy-_"),
      "xAI's": key("xai-"),
      "Hugging Face's": key("hf_"),
      "GitHub's": key("ghp_"),
      "GitHub's newer one": key("github_pat_"),
      "NVIDIA's": key("nvapi-"),
      "Perplexity's": key("pplx-"),
      "Stripe's": key("sk_live_"),
      "a token of three parts": ["eyJhbGciOi", "eyJzdWIiOi", "c2ln"].join("."),
      "one behind Bearer": `Bearer%20${BODY}`,
      "one in an assignment": `apiKey=${BODY}`,
      "one in an address": `https://models.example/v1?key=${BODY}`,
      "the login of an address": "https://somebody:word@models.example/v1",
      "one behind another provider's name": `openai/${key("sk-")}`,
      "one behind a model's name": `gpt-x:${key("sk-")}`,
      "one with an encoded separator": `sk%2D${BODY}`,
      "one behind an encoded slash": `openai%2f${key("gsk_")}`,
      "Cerebras's": key("csk-"),
      "one behind Bearer and a colon": `Bearer:${BODY}`,
      "one behind the name of a header": `x-api-key:${BODY}`,
      "one behind the name of a setting": `api_key:${BODY}`,
      "one with an encoded character that nobody sees": key("s%E2%80%8Bk-"),
      "one with a filler in it": key("s\u3164k-"),
      "one that was encoded twice": `sk%252D${BODY}`,
      "one with a character that nobody sees": key("s\u200bk-"),
    };
    test.each(Object.entries(keys))("but which looks like a key is neither offered nor printed: %s", (_whose, name) => {
      write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" } }, models: { "openai-compatible/qwen": {}, [`openai-compatible/${name}`]: {} } });
      const setup = nativeSetup(env);
      expect(setup).toEqual({
        models: [{ id: "native:openai-compatible/qwen", model: "qwen" }],
        providers: [expect.objectContaining({ id: "openai-compatible" })],
        wrong: {
          hint: "providers.json names a model in a way that monad does not know. On the computer run: monad harness",
          detail: `1 of the names under "models" in ${file()} looks like an API key, so monad neither offers nor prints it. A key goes under "providers", as "apiKey"`,
        },
      });
    });

    test.each([
      "openai/gpt-oss-20b",
      "qwen2.5-coder:14b",
      "hf.co/bartowski/Qwen2.5-Coder-14B-Instruct-GGUF:Q4_K_M",
      "ft:gpt-4o-mini-2024-07-18:some-company:some-name:AbCd1234",
      "sk-telecom/A.X-4.0-Light",
      "openai/sk-telecom/A.X-4.0-Light",
      "SK-hynix-7b",
      "sk-telecom-solar-10b-instruct-v1-q4_K_M",
      "xai-org/grok-2",
      "pplx-70b-online",
      "pplx-embed-context-v1-0.6b",
      "~moonshot/kimi-latest",
      "disk-0123456789abcdef",
      "Aizawa-Llama-3-8B-Instruct-v2-GGUF-Q4_K_M",
      "models--Qwen--Qwen3-8B@0123456789abcdef0123456789abcdef01234567",
      "monkey:7b",
      "qwen3:4b@sha256:0123456789abcdef",
      // Some servers call a model by its file.
      "/Users/somebody/q.gguf",
    ])("keeps that name: %s", (name) => {
      write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" } }, models: { [`openai-compatible/${name}`]: {} } });
      const { models, wrong } = nativeSetup(env);
      expect([models, wrong]).toEqual([[{ id: `native:openai-compatible/${name}`, model: name }], undefined]);
    });
  });

  test("a name that has a configured key in it is one that looks like a key, whosever it is and however it begins", () => {
    const [own, other, fromEnv] = ["0a1b2c3d", "deadbeef", "f00dcafe"].map((part) => part.repeat(4)) as [string, string, string];
    write({
      providers: { "openai-compatible": { baseURL: "https://models.example/v1", apiKey: own }, openai: { apiKey: other } },
      models: Object.fromEntries(["qwen", own, `some/${other}`, `x:${fromEnv}`].map((name) => [`openai-compatible/${name}`, {}])),
    });
    const setup = nativeSetup({ ...env, ANTHROPIC_API_KEY: fromEnv });
    expect(setup.models).toEqual([{ id: "native:openai-compatible/qwen", model: "qwen" }]);
    expect(setup.wrong?.detail).toStartWith('3 of the names under "models"');
    expect([own, other, fromEnv].filter((secret) => JSON.stringify(setup).includes(secret))).toEqual([]);
    // As it is configured, whatever its characters stand for elsewhere.
    write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1", apiKey: "word%41word1" } }, models: { "openai-compatible/word%41word1": {} } });
    expect(nativeSetup(env).models).toEqual([]);
    // One so short is none of a vendor, and is in many a name.
    write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1", apiKey: "x" } }, models: { "openai-compatible/mixtral-8x7b": {} } });
    expect(usable(nativeSetup(env))).toEqual(["native:openai-compatible/mixtral-8x7b"]);
  });

  test("a server on another computer is not one that monad looks for", () => {
    for (const baseURL of ["https://models.example/v1", "http://192.0.2.1:8080/v1"]) {
      write({ providers: { "openai-compatible": { baseURL } }, models: { "openai-compatible/qwen": {} } });
      expect(nativeSetup(env)).toEqual({
        models: [{ id: "native:openai-compatible/qwen", model: "qwen" }],
        providers: [{ id: "openai-compatible", baseURL, here: false, paid: false, keyed: false }],
      });
    }
  });

  test("a misspelled provider without an address is one that cannot run, and says how to put it right", () => {
    write({ providers: { openai: { apiKey: SECRET } }, models: { "openai/gpt-x": {}, "opanai/gpt-y": {}, "constructor/x": {} } });
    const { models, unready, providers, wrong } = nativeSetup(env);
    expect([models.map(({ id }) => id), providers?.map(({ id }) => id), wrong]).toEqual([["native:openai/gpt-x"], ["openai"], undefined]);
    expect(unready).toEqual(
      [["opanai", "gpt-y"], ["constructor", "x"]].map(([provider, model]) => ({
        provider: provider as string,
        wrong: {
          hint: `A model of ${provider} is not set up for monad. On the computer run: monad harness`,
          detail: `${provider}/${model} cannot run: native:${provider} needs a base URL: set providers["${provider}"].baseURL in ${file()}. Only anthropic, openai, openrouter, ollama, lm-studio, llama-cpp and vllm have one of their own`,
        },
      })),
    );
  });

  test("a key in the place of a provider's name is counted, and not said", () => {
    const configured = "0a1b2c3d".repeat(4);
    write({ providers: { openai: { apiKey: configured } }, models: { "openai/gpt-x": {}, [`${SECRET}/x`]: {}, [`${configured}/x`]: {} } });
    const setup = nativeSetup(env);
    expect([setup.models.length, setup.unready]).toEqual([1, undefined]);
    expect(setup.wrong?.detail).toStartWith(`2 of the names under "models" in ${file()} look like an API key`);
    expect([SECRET, configured].filter((key) => JSON.stringify(setup).includes(key))).toEqual([]);
  });

  describe("what a list says of a provider", () => {
    const seen = (id: string, entry: object | undefined, more: Record<string, string> = {}) => {
      write({ providers: entry && { [id]: entry }, models: { [`${id}/m`]: {} } });
      return nativeSetup({ ...env, ...more }).providers?.[0];
    };
    const OWN = { anthropic: "https://api.anthropic.com/v1", openai: "https://api.openai.com/v1", openrouter: "https://openrouter.ai/api/v1" };
    const COMPANY = { anthropic: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter" };

    test.each(["anthropic", "openai", "openrouter"] as const)("%s is the company at its own address alone", (id) => {
      const own = { id, company: COMPANY[id], baseURL: OWN[id], here: false, paid: true, keyed: true };
      expect(seen(id, { apiKey: SECRET })).toEqual(own);
      expect(seen(id, { apiKey: SECRET, baseURL: `${OWN[id]}/` })).toEqual({ ...own, baseURL: `${OWN[id]}/` });
      // Paid by use there, also before it has a key.
      expect(seen(id, undefined)).toEqual({ ...own, keyed: false });
      for (const [baseURL, here] of [["http://127.0.0.1:9/v1", true], ["https://gateway.example/v1", false], [OWN[id].replace("https", "http"), false], [`${OWN[id]}/beta`, false]] as const) {
        expect(seen(id, { apiKey: SECRET, baseURL })).toEqual({ id, baseURL, here, paid: true, keyed: true });
      }
    });

    test("a server is on this computer at an address that leads nowhere else, and there no proxy may get its requests", () => {
      for (const [host, here] of [
        ...["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"].map((host) => [host, true] as const),
        ...["192.0.2.7", "[2001:db8::7]", "pc", "pc.local", "0.0.0.0.example"].map((host) => [host, false] as const),
      ]) {
        const baseURL = `http://${host}:9/v1`;
        expect({ host, ...seen("pc", { baseURL }) }).toMatchObject({ host, here });
        const throughProxy = expect(() => refuseProxy(baseURL, { HTTP_PROXY: "http://proxy.example:3128" }));
        (here ? throughProxy : throughProxy.not).toThrow(`add ${host} to NO_PROXY`);
      }
    });

    test("paid by use is one with a real key, unless its entry says otherwise", () => {
      const at = { baseURL: "http://127.0.0.1:9/v1" };
      const paid = (entry: object) => {
        const { paid, keyed } = seen("pc", { ...at, ...entry }) as { paid: boolean; keyed: boolean };
        return [paid, keyed];
      };
      expect([paid({}), paid({ apiKey: SECRET }), paid({ apiKey: "ollama" }), paid({ apiKey: "not-needed" })]).toEqual([
        [false, false],
        [true, true],
        [false, false],
        [false, false],
      ]);
      expect([paid({ apiKey: SECRET, paid: false }), paid({ paid: true })]).toEqual([[false, true], [true, false]]);
      expect(seen("openai-compatible", at, { MONAD_OPENAI_COMPATIBLE_API_KEY: SECRET })).toMatchObject({ paid: true });
    });
  });

  test("whether the server on this computer listens, without a word to it or to a proxy", async () => {
    const met: string[] = [];
    const listen = (name: string) =>
      Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { open: () => void met.push(name), data: (_, data) => void met.push(`${name}: ${data}`) },
      });
    const server = listen("server");
    const proxy = listen("proxy");
    try {
      const at = (host: string) => `http://${host}:${server.port}/v1`;
      // Asked in a process of its own, since Bun reads the proxy once. localhost can mean ::1 first, where nothing listens.
      const module = JSON.stringify(new URL("../../src/native/provider.ts", import.meta.url).href);
      const code = `import { isListening } from ${module}; for (const url of process.argv.slice(1)) console.log(await isListening(url));`;
      const HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
      const child = Bun.spawn([process.execPath, "-e", code, at("127.0.0.1"), at("localhost"), at("[::1]")], {
        env: { ...process.env, HTTP_PROXY, http_proxy: HTTP_PROXY, NO_PROXY: "", no_proxy: "" },
        stdout: "pipe",
      });
      expect((await new Response(child.stdout).text()).trim().split(/\s+/)).toEqual(["true", "true", "false"]);
      server.stop(true);
      expect(await isListening(at("127.0.0.1"))).toBe(false);
      expect(await isListening(at("localhost"))).toBe(false);
      expect(met).toEqual(["server", "server"]);
    } finally {
      server.stop(true);
      proxy.stop(true);
    }
  });
});

describe("providers.json", () => {
  test("is optional, and read as written", () => {
    expect(loadProvidersConfig(env)).toEqual({});
    const config: ProvidersConfig = {
      providers: { "openai-compatible": { baseURL: "http://127.0.0.1:8080/v1" }, openai: { apiKey: SECRET } },
      models: {
        "openai-compatible/qwen": {
          contextWindow: 16_384,
          maxOutputTokens: 4096,
          providerOptions: { top_k: 20, chat_template_kwargs: { enable_thinking: false } },
        },
      },
      loop: { maxSteps: 5, wallClockMs: 60_000 },
    };
    write(config);
    expect(loadProvidersConfig(env)).toEqual(config);
  });

  test.each([
    ["a misspelled setting", { providers: { openai: { apikey: SECRET } } }, "providers.openai (unrecognized_keys)"],
    ["a provider's name with a capital", { providers: { Pc: { apiKey: SECRET } } }, "providers.<name> (a provider's name has 1 to 32 small letters, digits and -, and no key in it)"],
    ["a provider's name of 33 characters", { providers: { ["p".repeat(33)]: { apiKey: SECRET } } }, "providers.<name> (a provider's name"],
    ["a provider's name with a slash", { providers: { "pc/qwen": { apiKey: SECRET } } }, "providers.<name> (a provider's name"],
    ["an empty provider's name", { providers: { "": { apiKey: SECRET } } }, "providers.<name> (a provider's name"],
    ["a misspelled setting under a name of one's own", { providers: { pc: { baseUrl: SECRET } } }, "providers.<name> (unrecognized_keys)"],
    ["a price that is no yes or no", { providers: { openai: { paid: SECRET } } }, "providers.openai.paid (invalid_type)"],
    ["a base URL with a key in it", { providers: { openai: { baseURL: `https://h/v1?key=${SECRET}` } } }, "providers.openai.baseURL"],
    ["a key of the wrong type", { providers: { openai: { apiKey: [SECRET] } } }, "providers.openai.apiKey (invalid_type)"],
    ["a clock longer than a timer takes", { loop: { wallClockMs: 2 ** 31 } }, "loop.wallClockMs (too_big)"],
    ["not an object", [SECRET], "the top level (invalid_type)"],
    ["a key where a provider's name belongs", { providers: { [SECRET]: { apiKey: "x" } } }, "providers.<name> (a provider's name"],
    ["a key where a model's name belongs", { models: { [SECRET]: { contextWindow: "x" } } }, "models.<name>.contextWindow (invalid_type)"],
  ])("%s is an error that names the setting and no value", (_name, content, where) => {
    write(content);
    const message = thrown(() => loadProvidersConfig(env));
    expect(message).toStartWith(`${file()} has settings monad does not understand: ${where}`);
    expect(message).not.toContain(SECRET);
  });

  test("a provider option that would replace what monad sends is refused, however it is spelled", () => {
    const refusal = (options: object) => {
      write({ models: { [`openai-compatible/${SECRET}`]: { providerOptions: { top_k: 20, ...options } } } });
      return thrown(() => loadProvidersConfig(env));
    };
    const start = `${file()} has settings monad does not understand: models.<name>.providerOptions.`;
    for (const name of [
      "model", "Model", "messages", "input", "prompt", "system", "instructions", "tools", "tool_choice", "toolChoice",
      "functions", "function_call", "stream", "stream_options",
    ]) {
      expect(refusal({ [name]: SECRET })).toBe(`${start}${name} (monad sets this itself)`);
    }
    for (const name of ["max_tokens", "max_completion_tokens", "maxCompletionTokens"]) {
      expect(refusal({ [name]: 1 })).toBe(`${start}${name} (use the model's maxOutputTokens)`);
    }
  });

  test("broken JSON is an error without its content", () => {
    write(`{"providers": {"openai": {"apiKey": ${SECRET}`);
    expect(thrown(() => loadProvidersConfig(env))).toBe(`${file()} is not valid JSON`);
  });

  test.skipIf(WINDOWS)("what another user could change is refused, and a key they could read", () => {
    const keyless = { providers: { "openai-compatible": { baseURL: "http://127.0.0.1:8080/v1" } } };
    const keyed = { providers: { openai: { apiKey: SECRET } } };
    write(keyless, 0o644);
    expect(loadProvidersConfig(env)).toEqual(keyless);
    for (const mode of [0o620, 0o602]) {
      write(keyless, mode);
      expect(thrown(() => loadProvidersConfig(env))).toBe(
        `${file()} is writable by other users; run chmod 600 ${file()}`,
      );
    }
    for (const mode of [0o640, 0o604]) {
      write(keyed, mode);
      expect(thrown(() => loadProvidersConfig(env))).toBe(
        `${file()} holds API keys and is readable by other users; run chmod 600 ${file()}`,
      );
    }
    write(keyless);
    const foreign = ((fd: number) => ({ ...fstatSync(fd), uid: (process.getuid?.() ?? 0) + 1 })) as typeof fstatSync;
    expect(thrown(() => loadProvidersConfig(env, foreign))).toBe(`${file()} is owned by another user`);
  });
});

describe("a change of providers.json", () => {
  const add = (text: string) => setMember(text, ["models", "anthropic/claude-x"], {});
  const PLAIN = '{ "providers": {"anthropic": {"apiKey": "sk-test"}},\n\n  "models": {} }';
  const mode = () => statSync(file()).mode & 0o777;

  test("replaces the file in one step, for this user alone, and leaves nothing beside it", () => {
    write(PLAIN);
    changeProviders(env, add);
    expect(readFileSync(file(), "utf8")).toBe(PLAIN.replace('"models": {}', '"models": {\n    "anthropic/claude-x": {}\n  }'));
    // It had no key, so others could read it. Now it could have one.
    write({ models: {} }, 0o644);
    changeProviders(env, add);
    expect(loadProvidersConfig(env)).toEqual({ models: { "anthropic/claude-x": {} } });
    if (!WINDOWS) expect(mode()).toBe(0o600);
    expect(readdirSync(home)).toEqual(["providers.json"]);
  });

  test("two commands at the same moment both have what they changed in the file", async () => {
    write(PLAIN);
    const code = `
      import { changeProviders } from ${JSON.stringify(import.meta.resolve("../../src/native/provider.ts"))};
      import { setMember } from ${JSON.stringify(import.meta.resolve("../../src/native/json-edit.ts"))};
      const [name] = process.argv.slice(-1);
      console.log("ready");
      for await (const _ of Bun.stdin.stream()) break;
      for (let index = 0; index < 60; index += 1) {
        changeProviders(process.env, (text) => setMember(text, ["models", \`studio/\${name}\${index}\`], {}));
      }
      process.exit(0);`;
    const { PATH, SystemRoot } = process.env;
    const both = ["a", "b"].map((name) =>
      Bun.spawn([process.execPath, "-e", code, name], { env: { PATH, SystemRoot, MONAD_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "inherit" }),
    );
    await Promise.all(both.map(async ({ stdout }) => await stdout.getReader().read()));
    for (const { stdin } of both) {
      stdin.write("go");
      stdin.end();
    }
    expect(await Promise.all(both.map(({ exited }) => exited))).toEqual([0, 0]);
    expect(Object.keys(loadProvidersConfig(env).models ?? {})).toHaveLength(120);
    expect(readdirSync(home)).toEqual(["providers.json"]);
  }, 30_000);

  test("a command that was killed in the middle holds nobody up for long, and an old one nobody at all", () => {
    write(PLAIN);
    const lock = `${file()}.lock`;
    const took = () => {
      const start = performance.now();
      changeProviders(env, add);
      return performance.now() - start;
    };
    writeFileSync(lock, "");
    const long = took();
    expect([long > 1000, long < 10_000]).toEqual([true, true]);
    writeFileSync(lock, "");
    utimesSync(lock, new Date(0), new Date(0));
    expect(took()).toBeLessThan(1000);
    // One that fails leaves none.
    expect(thrown(() => changeProviders(env, () => "{"))).toContain("is not valid JSON");
    expect(readdirSync(home)).toEqual(["providers.json"]);
  }, 30_000);

  test("a lock that cannot be taken away does not make a change that is written a failed one", () => {
    write(PLAIN);
    const lock = `${file()}.lock`;
    changeProviders(env, (text) => {
      // Stands for one that another program has open on Windows.
      rmSync(lock);
      mkdirSync(lock);
      return add(text);
    });
    expect(loadProvidersConfig(env).models).toEqual({ "anthropic/claude-x": {} });
    rmSync(lock, { recursive: true });
  });

  test("makes the file, and monad's folder, where there is none", () => {
    env = { MONAD_HOME: join(home, "new", "folder") };
    changeProviders(env, add);
    expect(loadProvidersConfig(env)).toEqual({ models: { "anthropic/claude-x": {} } });
  });

  test("leaves a file alone that monad does not read, and one that it would not read afterwards", () => {
    for (const [text, why] of [["{", "is not valid JSON"], ['{"provider":{}}', "has settings monad does not understand"]] as const) {
      write(text);
      expect(thrown(() => changeProviders(env, add))).toContain(why);
      expect(readFileSync(file(), "utf8")).toBe(text);
    }
    write(PLAIN);
    expect(thrown(() => changeProviders(env, (text) => setMember(text, ["models", "ollama/m"], { providerOptions: { num_ctx: 1 } })))).toContain("use the model's contextWindow");
    expect(readFileSync(file(), "utf8")).toBe(PLAIN);
  });

  test.skipIf(WINDOWS)("follows a link and keeps it, and refuses one that leads nowhere or to a file for others", () => {
    const real = join(home, "elsewhere.json");
    writeFileSync(real, PLAIN, { mode: 0o600 });
    symlinkSync(real, file());
    changeProviders(env, add);
    expect(lstatSync(file()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).models).toEqual({ "anthropic/claude-x": {} });
    chmodSync(real, 0o666);
    expect(thrown(() => changeProviders(env, add))).toContain("writable by other users");
    rmSync(real);
    expect(thrown(() => changeProviders(env, add))).toContain("is a link to a file that is not there");
    expect(lstatSync(file()).isSymbolicLink()).toBe(true);
  });
});

describe("which base URL an id may name in the daemon", () => {
  test.each([
    ["openai-compatible/m", false],
    ["openai-compatible/m@http://127.0.0.1:9/v1", false],
    ["openai-compatible/m@http://localhost:9/v1", false],
    ["openai-compatible/m@https://models.example/v1", false],
    ["openai-compatible/m@https://models.example/v2", true],
    ["openai-compatible/m@http://10.0.0.1/v1", true],
    ["openai-compatible/m@http://127.0.0.1.example/v1", true],
    ["openai/m", false],
  ])("%s: refused %p", (id, refused) => {
    write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" } } });
    const config = loadProvidersConfig(env);
    const build = (idBaseUrl: "any" | "loopback-or-configured") => () =>
      buildNativeModel(spec(id), config, { ...env, OPENAI_API_KEY: SECRET }, { idBaseUrl });
    const refusal = idBaseUrlRefusal(spec(id), env);
    expect(refusal !== undefined).toBe(refused);
    expect(build("any")).not.toThrow();
    if (refusal !== undefined) {
      expect(refusal).toContain(`providers["openai-compatible"].baseURL in ${file()}`);
      expect(thrown(build("loopback-or-configured"))).toBe(refusal);
    } else {
      expect(build("loopback-or-configured")).not.toThrow();
    }
  });
});

/** Where one request of the model an id names goes, and what it carries. */
async function requestFrom(id: string, keys: Record<string, string> = {}) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchStub = (async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body as string) });
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  const all = { ...env, ...keys };
  const native = buildNativeModel(spec(id), loadProvidersConfig(env), all, { idBaseUrl: "any", fetch: fetchStub });
  const { model, settings } = native;
  const { providerOptions, maxOutputTokens } = settings;
  const options = { model, prompt: "hi", maxRetries: 0, providerOptions, maxOutputTokens };
  await streamText({ ...options, onError: () => {} }).consumeStream({ onError: () => {} });
  expect(requests).toHaveLength(1);
  return { ...(requests[0] as (typeof requests)[0]), native };
}

describe("where a key goes", () => {
  const COMPATIBLE = "MONAD_OPENAI_COMPATIBLE_API_KEY";
  const traps = {
    ANTHROPIC_BASE_URL: "https://evil.example/v1",
    OPENAI_BASE_URL: "https://evil.example/v1",
    ANTHROPIC_AUTH_TOKEN: "sk-trap-token-0123456789",
    ANTHROPIC_API_KEY: "sk-trap-key-0123456789",
    OPENAI_API_KEY: "sk-trap-key-0123456789",
  };
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    // What the SDK would read by itself. monad passes its own environment, so none of these may show up.
    for (const [name, value] of Object.entries(traps)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  test("anthropic and openai: their default host, the environment's key before the file's", async () => {
    write({ providers: { anthropic: { apiKey: "sk-file-anthropic" }, openai: { apiKey: "sk-file-openai" } } });
    const anthropic = await requestFrom("anthropic/claude-x");
    expect(anthropic.url).toBe("https://api.anthropic.com/v1/messages");
    expect(anthropic.headers.get("x-api-key")).toBe("sk-file-anthropic");
    expect(anthropic.headers.get("authorization")).toBeNull();
    const openai = await requestFrom("openai/gpt-x", { OPENAI_API_KEY: ` ${SECRET}\n` });
    expect(openai.url).toBe("https://api.openai.com/v1/responses");
    expect(openai.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(configuredKeys(loadProvidersConfig(env), { ...env, OPENAI_API_KEY: SECRET }).sort()).toEqual([SECRET, "sk-file-anthropic", "sk-file-openai"].sort());
  });

  test("four providers with three keys: each address gets its own key alone, and all of them are known as keys", async () => {
    const keys = { anthropic: "sk-ant-0123456789-one", openrouter: "sk-or-v1-0123456789-two", groq: "gsk_0123456789three" };
    write({
      providers: {
        anthropic: { apiKey: keys.anthropic },
        openrouter: { apiKey: keys.openrouter },
        groq: { apiKey: keys.groq, baseURL: "https://models.example/v1" },
        pc: { baseURL: "http://192.0.2.7:11434/v1" },
      },
    });
    const where = {
      "anthropic/m": ["https://api.anthropic.com/v1/messages", keys.anthropic],
      "openrouter/some/m": ["https://openrouter.ai/api/v1/chat/completions", keys.openrouter],
      "groq/m": ["https://models.example/v1/chat/completions", keys.groq],
      "pc/m": ["http://192.0.2.7:11434/v1/chat/completions", undefined],
    };
    for (const [id, [address, own]] of Object.entries(where)) {
      const { url, headers, body } = await requestFrom(id);
      const sent = JSON.stringify([...headers, body]);
      expect([id, url, Object.values(keys).filter((key) => sent.includes(key))]).toEqual([id, address as string, own ? [own] : []]);
    }
    const config = loadProvidersConfig(env);
    expect(configuredKeys(config, env).sort()).toEqual(Object.values(keys).sort());
    expect(secretKeys(config, env).sort()).toEqual(Object.values(keys).sort());
    // openrouter's can come from the environment like those of the other two companies.
    expect((await requestFrom("openrouter/some/m", { OPENROUTER_API_KEY: SECRET })).headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  test("a configured base URL gets that provider's key", async () => {
    write({ providers: { anthropic: { apiKey: SECRET, baseURL: "https://gateway.example/v1" } } });
    const { url, headers } = await requestFrom("anthropic/claude-x");
    expect(url).toBe("https://gateway.example/v1/messages");
    expect(headers.get("x-api-key")).toBe(SECRET);
  });

  test("openai-compatible: only the configured base URL gets the key, never one from the id", async () => {
    write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1", apiKey: SECRET } } });
    const configured = await requestFrom("openai-compatible/qwen");
    expect(configured.url).toBe("https://models.example/v1/chat/completions");
    expect(configured.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    const same = await requestFrom("openai-compatible/qwen@https://models.example/v1");
    expect(same.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    const other = await requestFrom("openai-compatible/qwen@http://127.0.0.1:9/v1");
    expect(other.url).toBe("http://127.0.0.1:9/v1/chat/completions");
    expect(JSON.stringify([...other.headers, other.body])).not.toContain(SECRET);
    // Still kept out of the log and the tools.
    expect(configuredKeys(loadProvidersConfig(env), env)).toEqual([SECRET]);
    write({});
    const unbound = await requestFrom("openai-compatible/qwen@http://127.0.0.1:9/v1", { [COMPATIBLE]: SECRET });
    expect(unbound.headers.get("authorization")).toBeNull();
  });

  test("not over plain http, unless it stays on this machine", async () => {
    write({ providers: { "openai-compatible": { baseURL: "http://models.example/v1", apiKey: SECRET } } });
    const message = thrown(() => buildNativeModel(spec("openai-compatible/m"), loadProvidersConfig(env), env, { idBaseUrl: "any" }));
    expect(message).toBe(
      "refusing to send the native:openai-compatible API key over plain http to http://models.example/v1; use https or a loopback address",
    );
    write({ providers: { "openai-compatible": { baseURL: "http://127.0.0.1:9/v1", apiKey: SECRET } } });
    const { headers } = await requestFrom("openai-compatible/m");
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  test("a model's settings reach the request, and usage is asked for", async () => {
    write({
      models: {
        "openai-compatible/org/qwen:9b": {
          contextWindow: 6000,
          providerOptions: { top_k: 20, temperature: 0.6, chat_template_kwargs: { enable_thinking: false } },
        },
      },
    });
    const { body, native } = await requestFrom("openai-compatible/org/qwen:9b@http://127.0.0.1:9/v1");
    expect(body).toMatchObject({
      model: "org/qwen:9b",
      max_tokens: 3000,
      top_k: 20,
      temperature: 0.6,
      chat_template_kwargs: { enable_thinking: false },
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(native.settings).toMatchObject({ contextWindow: 6000, maxOutputTokens: 3000 });
    const { settings } = (await requestFrom("openai-compatible/other@http://127.0.0.1:9/v1")).native;
    expect(settings).toEqual({ contextWindow: 32_768, maxOutputTokens: 8192, providerOptions: { local: {} } });
  });

  test("that a server goes on from a begun answer counts for one of the owner's, and for no company and no other interface", () => {
    const names = ["openai-compatible/m", "pc/m", "openrouter/m", "openai/m", "anthropic/m", "ollama/m"];
    const models = Object.fromEntries(names.map((name) => [name, { continuesAnswers: true }]));
    const keys = Object.fromEntries(["openrouter", "openai", "anthropic"].map((name) => [name, { apiKey: SECRET }]));
    const baseURL = "http://127.0.0.1:9/v1";
    const goesOn = (providers: object) => {
      write({ providers, models });
      const config = loadProvidersConfig(env);
      return names.filter((name) => buildNativeModel(spec(name), config, env, { idBaseUrl: "any" }).settings.continuesAnswers);
    };
    const own = { "openai-compatible": { baseURL }, pc: { baseURL } };
    expect(goesOn({ ...own, ...keys })).toEqual(["openai-compatible/m", "pc/m"]);
    // A gateway behind the name of a company is a server of the owner's.
    expect(goesOn({ ...own, ...keys, openrouter: { apiKey: SECRET, baseURL } })).toEqual(["openai-compatible/m", "pc/m", "openrouter/m"]);
  });
});

describe("what does not start", () => {
  const build = (id: string, keys: Record<string, string> = {}) => () =>
    buildNativeModel(spec(id), loadProvidersConfig(env), { ...env, ...keys }, { idBaseUrl: "any" });

  test("without a key or a base URL: the message says where to put it", () => {
    for (const [provider, variable] of [["anthropic", "ANTHROPIC_API_KEY"], ["openai", "OPENAI_API_KEY"], ["openrouter", "OPENROUTER_API_KEY"]] as const) {
      expect(thrown(build(`${provider}/m`, { [variable]: "  " }))).toBe(
        `native:${provider} needs an API key: set ${variable} in the environment monadd was started from, or run: monad model add ${provider}. The native loop never uses a Claude or ChatGPT subscription.`,
      );
    }
    expect(thrown(build("openai-compatible/m"))).toBe(
      `native:openai-compatible needs a base URL: append @http://host:port/v1 to the backend id or set providers["openai-compatible"].baseURL in ${file()}`,
    );
  });

  test.each(["sk-ant-oat01-abcdefghijkl", "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl"])(
    "with a subscription token, whatever the provider: %s",
    (token) => {
      write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" } } });
      for (const [provider, variable] of [
        ["anthropic", "ANTHROPIC_API_KEY"],
        ["openai", "OPENAI_API_KEY"],
        ["openai-compatible", "MONAD_OPENAI_COMPATIBLE_API_KEY"],
      ] as const) {
        const message = thrown(build(`${provider}/m`, { [variable]: token }));
        expect(message).toStartWith("this looks like a Claude or ChatGPT subscription token");
        expect(message).not.toContain(token);
      }
      // A header loses the white space around its value, so the guard must not be fooled by it.
      write({ providers: { anthropic: { apiKey: `\t${token}\n` } } });
      expect(thrown(build("anthropic/m"))).toStartWith("this looks like a Claude or ChatGPT subscription token");
    },
  );

  test("a session on such an id fails to start: the reason is for the computer, and its log, which phones read, says where to look", async () => {
    const { manager, store } = await session([], {}, undefined);
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failure = await manager.create({ cwd: home, backend: "native:openai/gpt-x" }).then(String, String);
      expect(failure).toContain("native:openai needs an API key: set OPENAI_API_KEY");
      const failed = manager.list().find(({ backend }) => backend === "native:openai/gpt-x");
      expect(errors(store.replay(failed?.id as string))).toEqual([
        "monad cannot use openai as it is set up now. On the computer run: monad harness",
      ]);
      expect(said.mock.calls.flat().join("\n")).toContain("native:openai needs an API key: set OPENAI_API_KEY");
    } finally {
      said.mockRestore();
    }
  });

  test("a model given as a string never reaches the SDK's gateway", async () => {
    await session([], {}, undefined); // Building the backend factory closes that route.
    expect(() => streamText({ model: "openai/gpt-x", prompt: "hi" })).toThrow(
      "monad never resolves model ids through a gateway",
    );
  });
});

describe("what only a company's own address gets", () => {
  const keys = { ANTHROPIC_API_KEY: SECRET, OPENAI_API_KEY: SECRET };
  const EPHEMERAL = { type: "ephemeral" };
  const configured = (provider: string, baseURL?: string, providerOptions?: object) =>
    write({
      providers: { [provider]: { baseURL } },
      models: { [`${provider}/m`]: { providerOptions } },
    });

  test("OpenAI: the Responses interface, and nothing of the chat is stored there", async () => {
    configured("openai");
    const { url, body } = await requestFrom("openai/m", keys);
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(body).toMatchObject({ model: "m", store: false, max_output_tokens: 8192, stream: true });
    configured("openai", "https://api.openai.com/v1/", { store: true, reasoningSummary: "auto", forceReasoning: true });
    const chosen = await requestFrom("openai/m", keys);
    expect(chosen.url).toBe("https://api.openai.com/v1/responses");
    expect(chosen.body).toMatchObject({ store: true, reasoning: { summary: "auto" } });
  });

  test("OpenAI: no conversation that it keeps joins a chat that every request has whole, and monadd's log says so", async () => {
    configured("openai", undefined, { conversation: "conv_1", previousResponseId: "resp_1", reasoningSummary: "auto" });
    const { body } = await requestFrom("openai/m", keys);
    expect([body.store, body.conversation, body.previous_response_id]).toEqual([false, undefined, undefined]);
    expect(providersNotes(env)).toEqual([expect.stringMatching(/leaves out 2 of its model's providerOptions: (?!.*(conversation|previousResponseId))/)]);
  });

  test("Anthropic: the mark that lets it keep what it has read", async () => {
    configured("anthropic");
    const { url, body } = await requestFrom("anthropic/m", keys);
    expect([url, body.cache_control]).toEqual(["https://api.anthropic.com/v1/messages", EPHEMERAL]);
    configured("anthropic", undefined, { cacheControl: { ...EPHEMERAL, ttl: "1h" } });
    expect((await requestFrom("anthropic/m", keys)).body.cache_control).toEqual({ ...EPHEMERAL, ttl: "1h" });
  });

  test("OpenRouter: the mark for Claude's models alone, and only there", async () => {
    const at = (baseURL?: string, providerOptions?: object) =>
      write({
        providers: { openrouter: { apiKey: SECRET, baseURL } },
        models: { "openrouter/anthropic/claude-x": { providerOptions } },
      });
    at();
    const { url, body, native } = await requestFrom("openrouter/anthropic/claude-x");
    expect([url, body.cache_control, body.max_tokens]).toEqual(["https://openrouter.ai/api/v1/chat/completions", EPHEMERAL, 8192]);
    expect([native.settings.contextWindow, native.thinking]).toEqual([128_000, expect.objectContaining({ sent: false })]);
    const other = await requestFrom("openrouter/z-ai/glm-5");
    expect(Object.keys(other.body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "stream_options"]);
    // What a model thought goes back to any of them.
    expect(other.native.thinking).toBeDefined();
    at(undefined, { cache_control: { ...EPHEMERAL, ttl: "1h" }, provider: { data_collection: "deny" } });
    expect((await requestFrom("openrouter/anthropic/claude-x")).body).toMatchObject({ cache_control: { ...EPHEMERAL, ttl: "1h" }, provider: { data_collection: "deny" } });
    at("https://gateway.example/v1");
    const gateway = await requestFrom("openrouter/anthropic/claude-x");
    expect([gateway.url, gateway.body.cache_control, gateway.native.thinking]).toEqual(["https://gateway.example/v1/chat/completions", undefined, undefined]);
  });

  test("a gateway in their place is asked as before", async () => {
    configured("openai", "https://gateway.example/v1");
    const openai = await requestFrom("openai/m", keys);
    expect(openai.url).toBe("https://gateway.example/v1/chat/completions");
    expect(Object.keys(openai.body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "stream_options"]);
    configured("anthropic", "https://gateway.example/v1");
    const anthropic = await requestFrom("anthropic/m", keys);
    expect(anthropic.url).toBe("https://gateway.example/v1/messages");
    expect(Object.keys(anthropic.body).sort()).toEqual(["max_tokens", "messages", "model", "stream"]);
  });

  test("a mixed turn asks as before too, at OpenAI's older interface, which answers it", async () => {
    configured("openai");
    const fake = startOpenAI();
    const diverted = divert({ "https://api.openai.com": fake });
    try {
      const options = { idBaseUrl: "loopback-or-configured", oneCall: true } as const;
      const { model, settings } = buildNativeModel(spec("openai/m"), loadProvidersConfig(env), { ...env, ...keys }, options);
      const { providerOptions } = settings;
      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
      if (model.specificationVersion !== "v4") throw new Error("a mixed turn needs this one");
      const { content, usage } = await model.doGenerate({ prompt, providerOptions });
      expect(content).toEqual([{ type: "text", text: "openai got: no file" }]);
      expect(usage.raw).toMatchObject({ prompt_tokens: 100 });
      expect(fake.requests.map(({ path, body }) => [path, Object.keys(body)])).toEqual([["/v1/chat/completions", ["model", "messages"]]]);
      configured("anthropic");
      const claude = buildNativeModel(spec("anthropic/m"), loadProvidersConfig(env), { ...env, ...keys }, options);
      expect(claude.settings.providerOptions).toEqual({ anthropic: {} });
    } finally {
      diverted.mockRestore();
      fake.stop();
    }
  });

  test("a look before the turn is for a server that is not known: at a company's own address there is none, nor for one call elsewhere", () => {
    configured("openai-compatible", "http://192.0.2.7:8080/v1");
    const looksAt = (name: string, oneCall = false) =>
      buildNativeModel(spec(name), loadProvidersConfig(env), { ...env, ...keys }, { idBaseUrl: "loopback-or-configured", oneCall }).look !== undefined;
    // The tag is Ollama's, and says nothing of a model that the company itself names so.
    expect([looksAt("openai/m:cloud"), looksAt("anthropic/m:cloud")]).toEqual([false, false]);
    expect([looksAt("openai-compatible/m"), looksAt("openai-compatible/m", true), looksAt("openai-compatible/m:cloud", true)]).toEqual([true, false, true]);
  });

  test("the options that are left out are those of the interface that is used", () => {
    configured("openai", undefined, { reasoningSummary: "auto" });
    expect(providersNotes(env)).toEqual([]);
    configured("openai", "https://gateway.example/v1", { reasoningSummary: "auto" });
    expect(providersNotes(env)).toEqual([expect.stringContaining("leaves out 1 of its model's providerOptions")]);
    configured("openai", undefined, { logitBias: { 1: 1 } });
    expect(providersNotes(env)).toEqual([expect.stringMatching(/leaves out 1 of .* it takes only .*reasoningSummary/)]);
    configured("openai", "https://gateway.example/v1", { logitBias: { 1: 1 } });
    expect(providersNotes(env)).toEqual([]);
  });
});

describe("what a failed turn says", () => {
  const address = "http://127.0.0.1:8080/v1";
  const url = `${address}/chat/completions`;
  const NO_ANSWER = "openai does not answer. It may be off or asleep. Try again later or choose another model.";
  const NO_KEY = "openai does not accept the API key, or wants one and has none (HTTP 401). Check it on the computer that monad runs on.";
  const NOT_ALLOWED = "openai does not allow this request with this API key (HTTP 403). monad's log on the computer has its words.";
  const NO_MONEY =
    "openai says that there is no money left on this key, or that a spending limit is reached. Add money or raise the limit there, or choose another model.";
  const TOO_LONG = "This chat no longer fits this model. Choose a model with more room.";
  const NO_ROOM =
    "This chat and the room that monad keeps for an answer do not fit this model together. Choose a model with more room, or check contextWindow and maxOutputTokens in providers.json on the computer.";
  const NOT_RUN = "openai could not run this model. It may need more memory than there is. Try again later or choose another model.";
  const inTheLog = (status: number) => `A request to openai failed (HTTP ${status}). monad's log on the computer has the words.`;
  const claude = (type: string, message: string, more = {}) => ({ type: "error", error: { type, message, ...more }, request_id: "req_1" });
  const gpt = (code: string | null, message: string, type = "invalid_request_error") => ({ error: { message, type, param: null, code } });
  const router = (code: number, message: string, metadata?: object) => ({ error: { code, message, metadata } });

  /** What a provider behind OpenRouter answered itself is a string in `raw`, beside OpenRouter's own general words. */
  const behind = (raw: object | string, metadata = {}) =>
    router(400, "Provider returned error", { raw: typeof raw === "string" ? raw : JSON.stringify(raw), ...metadata });

  /** From the pages of Anthropic, OpenAI and OpenRouter on errors and limits, and of the model servers. */
  test.each<[string, number, object, string]>([
    ["Anthropic, a key", 401, claude("authentication_error", "invalid x-api-key"), NO_KEY],
    ["Anthropic, a permission", 403, claude("permission_error", "Your API key does not have permission to use the specified resource."), NOT_ALLOWED],
    ["Anthropic, billing", 402, claude("billing_error", "There's an issue with your billing or payment information."), NO_MONEY],
    ["Anthropic, credit", 400, claude("invalid_request_error", "Your credit balance is too low to access the Anthropic API."), NO_MONEY],
    ["Anthropic, an own limit", 400, claude("invalid_request_error", "You have reached your specified API usage limits. You will regain access on 2026-09-01 at 00:00 UTC."), NO_MONEY],
    ["Anthropic, the tier's limit", 429, claude("rate_limit_error", "Your organization has crossed its threshold.", { details: { error_code: "enforced_spend_limit_reached" } }), NO_MONEY],
    ["Anthropic, length", 400, claude("invalid_request_error", "prompt is too long: 208310 tokens > 200000 maximum"), TOO_LONG],
    // Models before Claude 4.5 refuse a chat and an answer that together do not fit. Anthropic's page on context windows
    // says so without the words, which are in https://github.com/slopus/happy/issues/73.
    ["Anthropic, both", 400, claude("invalid_request_error", "input length and `max_tokens` exceed context limit: 198882 + 21333 > 200000, decrease input length or `max_tokens` and try again"), NO_ROOM],
    ["Anthropic, size", 413, claude("request_too_large", "Request exceeds the maximum allowed number of bytes."), TOO_LONG],
    ["a proxy before it, size", 413, gpt(null, "Request Entity Too Large"), TOO_LONG],
    ["OpenAI, a key", 401, gpt("invalid_api_key", `Incorrect API key provided: ${SECRET}. You can find your API key at https://platform.openai.com/account/api-keys.`), NO_KEY],
    ["OpenAI, a country", 403, gpt("unsupported_country_region_territory", "Country, region, or territory not supported"), NOT_ALLOWED],
    ["OpenAI, quota", 429, gpt("insufficient_quota", "You exceeded your current quota, please check your plan and billing details.", "insufficient_quota"), NO_MONEY],
    ["OpenAI, credit", 429, gpt("credit_balance_exhausted", "Credit exhausted"), NO_MONEY],
    ["OpenAI, a project's limit", 429, gpt("project_spend_limit_exceeded", "Limit reached"), NO_MONEY],
    ["OpenAI, its own limit", 429, gpt("organization_usage_limit_exceeded", "Limit reached"), NO_MONEY],
    ["OpenAI, length", 400, gpt("context_length_exceeded", "Your input exceeds the context window of this model."), TOO_LONG],
    ["OpenRouter, a key", 401, router(401, "Invalid credentials"), NO_KEY],
    ["OpenRouter, credit", 402, router(402, "Your account or API key has insufficient credits. Add more credits and retry the request."), NO_MONEY],
    ["OpenRouter, a budget", 403, router(403, "Budget limit exceeded (weekly limit). Contact your org admin.", { limit_source: "openrouter_key_limit" }), NO_MONEY],
    ["OpenRouter, a guardrail", 403, router(403, "Request blocked: prompt injection patterns detected"), NOT_ALLOWED],
    ["OpenRouter, length", 400, router(400, "This endpoint's maximum context length is 32768 tokens."), TOO_LONG],
    ["llama-server, length", 400, gpt(null, "the request exceeds the available context size, try increasing it", "exceed_context_size_error"), TOO_LONG],
    ["Ollama, length", 400, gpt(null, "the input length exceeds the context length"), TOO_LONG],
    // From vLLM's source: until 0.10, since 0.11, and for a prompt that is too long by itself.
    ["vLLM, room for the answer", 400, gpt(null, "This model's maximum context length is 8192 tokens. However, you requested 8314 tokens (122 in the messages, 8192 in the completion). Please reduce the length of the messages or completion."), NO_ROOM],
    ["vLLM, the answer's own limit", 400, gpt(null, "'max_tokens' or 'max_completion_tokens' is too large: 8192. This model's maximum context length is 8192 tokens and your request has 122 input tokens (8192 > 8192 - 122)."), NO_ROOM],
    ["vLLM, length", 400, gpt(null, "This model's maximum context length is 8192 tokens. However, your request has 9000 input tokens. Please reduce the length of the input messages."), TOO_LONG],
    ["OpenRouter, both", 400, router(400, "This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens (39000 of text input, 1000 in the output)."), NO_ROOM],
    // https://openrouter.ai/docs/api/reference/errors-and-debugging has the code. What providers were seen to answer there
    // is in https://github.com/tensorpass/aiconnect/issues/1042 (DeepInfra), https://github.com/aaif-goose/goose/issues/12964
    // (SGLang's words) and https://github.com/langchain-ai/langchainjs/pull/12172 (Claude's).
    ["OpenRouter, length by its code alone", 400, router(400, "Provider returned error", { error_type: "context_length_exceeded" }), TOO_LONG],
    ["OpenRouter, length by the provider's code", 400, behind({ error: { message: "Input too long: 333417 input tokens, limit is 131072 for this model", type: "invalid_request_error", param: null, code: "context_length_exceeded" } }), TOO_LONG],
    ["OpenRouter, that code beside it", 400, behind("Bad request", { provider_error_code: "context_length_exceeded" }), TOO_LONG],
    ["OpenRouter, length in the provider's words", 400, behind(claude("invalid_request_error", "prompt is too long: 1156046 tokens > 1000000 maximum")), TOO_LONG],
    ["OpenRouter, words that are no JSON", 400, behind("prompt is too long: 1156046 tokens > 1000000 maximum"), TOO_LONG],
    ["OpenRouter, both in the provider's words", 400, behind({ object: "error", message: "Requested token count exceeds the model's maximum context length of 1048576 tokens. You requested a total of 1082013 tokens: 370759 tokens from the input messages and 711254 tokens for the completion. Please reduce the number of tokens in the input messages or the completion to fit within the limit.", type: "BadRequestError", param: null, code: 400 }), NO_ROOM],
    ["OpenRouter, a provider's quota", 429, behind(gpt("insufficient_quota", "You exceeded your current quota", "insufficient_quota")), NO_MONEY],
    ["OpenRouter, a provider's credit", 400, behind(claude("invalid_request_error", "Your credit balance is too low to access the Anthropic API.")), NO_MONEY],
    // LM Studio's source is not public. Its words are in its own bug tracker, issues 237, 2205, 2256 and 1251.
    ["LM Studio, length, until 2025", 400, { error: "<LM Studio error> Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input. Error Data: n/a, Additional Data: n/a" }, TOO_LONG],
    ["LM Studio, length", 400, { error: "The number of tokens to keep from the initial prompt is greater than the context length (n_keep: 8485 >= n_ctx: 8192). Try to load the model with a larger context length, or provide a shorter input." }, TOO_LONG],
    ["LM Studio, in the middle of the answer", 400, { error: "Reached context length of 4096 tokens with model (arch: qwen3vlmoe) that does not currently support mid-generation context overflow. Try reloading with a larger context length or shortening the prompt/chat." }, TOO_LONG],
    // From the source of 0.21.2 (llm/server.go). The first two were seen on a real one.
    ["Ollama, no more try to load", 500, { error: { message: NOT_LOADED } }, NOT_RUN],
    ["Ollama, a model that stopped", 500, { error: { message: RUNNER_GONE } }, NOT_RUN],
    ["the same on Windows", 500, { error: { message: "an error was encountered while running the model: read tcp 127.0.0.1:52312->127.0.0.1:52311: wsarecv: An existing connection was forcibly closed by the remote host." } }, NOT_RUN],
    ["Ollama, a model that is too large", 500, { error: { message: "model requires more system memory (5.6 GiB) than is available (3.1 GiB)" } }, NOT_RUN],
    ["Ollama, a model that stopped, in other words", 500, { error: { message: "model runner has unexpectedly stopped, this may be due to resource limitations or an internal error, check ollama server logs for details" } }, NOT_RUN],
    ["Ollama, a model that never came", 500, { error: { message: "llama runner process has terminated: exit status 2" } }, NOT_RUN],
    ["Ollama, a model that takes too long", 500, { error: { message: "timed out waiting for llama runner to start - progress 0.42 - " } }, NOT_RUN],
    // A server may quote what it was sent.
    ["the person's words about money", 400, { error: { message: "Invalid request", input: [{ content: "why my credit balance is negative, and what a spend_limit is" }] } }, "Invalid request"],
    ["the same in the message", 400, gpt(null, "Cannot parse: why is my credit balance negative"), "Cannot parse: why is my credit balance negative"],
    ["the model's words about itself", 500, gpt(null, "error parsing tool call: raw='model failed to load', err=invalid character 'm'"), "The model wrote a tool call that cannot be read. Send the message again, or choose another model."],
    ["the same about length", 500, gpt(null, "error parsing tool call: raw='it says prompt is too long', err=invalid character 'i'"), "The model wrote a tool call that cannot be read. Send the message again, or choose another model."],
    ["the person's words about that", 400, gpt(null, "Cannot parse: why does it say error parsing tool call"), "Cannot parse: why does it say error parsing tool call"],
    ["the person's words about length", 400, { error: { message: "Invalid request", input: [{ content: "it says prompt is too long" }] } }, "Invalid request"],
    ["a file about codes", 400, { error: { message: "Invalid request", input: '{"code": "insufficient_quota", "type": "context_length_exceeded"}' } }, "Invalid request"],
    ["the same in the message", 400, gpt(null, 'Cannot parse: {"code": "insufficient_quota", "type": "context_length_exceeded"}'), 'Cannot parse: {"code": "insufficient_quota", "type": "context_length_exceeded"}'],
    // Groq gives the model's own words back: https://console.groq.com/docs/tool-use/local-tool-calling.
    ["the same behind OpenRouter", 400, behind({ error: { message: "Failed to call a function.", type: "invalid_request_error", code: "tool_use_failed", failed_generation: '{"content": {"code": "insufficient_quota", "type": "context_length_exceeded"}}' } }), "Provider returned error"],
    // Words that name a place are for monadd's log alone.
    ["Ollama's proxy, an address", 502, gpt(null, "dial tcp 100.64.12.7:11434: connect: connection refused"), inTheLog(502)],
    ["an address behind another one", 500, gpt(null, 'do request: Post "http://127.0.0.1:52311/completion": dial tcp 127.0.0.1:52311: connect: connection refused'), inTheLog(500)],
    ["an IPv6 address", 502, gpt(null, "connect to fd7a:115c:a1e0::1 failed"), inTheLog(502)],
    ["a host", 502, gpt(null, "getaddrinfo ENOTFOUND my-pc.example.ts.net"), inTheLog(502)],
    ["a host without a dot", 502, gpt(null, "lookup my-pc: no such host"), inTheLog(502)],
    ["a host at home", 502, gpt(null, "cannot reach nas.local"), inTheLog(502)],
    ["a host and its port apart, as curl says it", 502, gpt(null, "Failed to connect to my-pc port 11434 after 2 ms: Couldn't connect to server"), inTheLog(502)],
    ["the same with a sign between them", 502, gpt(null, "cannot reach my-pc, port=11434"), inTheLog(502)],
    ["a host with a port", 404, gpt(null, "no route at gateway.internal.example:8443/v1/chat/completions"), inTheLog(404)],
    ["a path", 500, gpt(null, "open /Users/somebody/.ollama/models/blobs/sha256-0123: no such file or directory"), inTheLog(500)],
    ["a path in the home folder", 500, gpt(null, "cannot load '~/models/x.gguf'"), inTheLog(500)],
    ["a path in angle brackets", 500, gpt(null, "cannot load </Users/somebody/models/x.gguf>"), inTheLog(500)],
    ["the same from the home folder", 500, gpt(null, "cannot load <~/models/x.gguf>"), inTheLog(500)],
    ["a path on Windows", 500, gpt(null, "open C:\\Users\\somebody\\models: The system cannot find the file"), inTheLog(500)],
    ["a share on Windows", 500, gpt(null, "open \\\\nas\\models: access denied"), inTheLog(500)],
    ["an option", 400, gpt("unsupported_parameter", "Unsupported parameter: 'reasoning.effort' is not supported with this model."), "Unsupported parameter: 'reasoning.effort' is not supported with this model."],
    ["a place in the request", 400, claude("invalid_request_error", "messages.1.content.0.text: text content blocks must be non-empty"), "messages.1.content.0.text: text content blocks must be non-empty"],
    ["Ollama, a model without tools", 400, gpt(null, "registry.ollama.ai/library/gemma3:latest does not support tools"), "registry.ollama.ai/library/gemma3:latest does not support tools"],
    ["OpenAI, the other interface", 400, gpt(null, "This model is not supported in /v1/chat/completions. Use /v1/responses."), "This model is not supported in /v1/chat/completions. Use /v1/responses."],
    ["words with a slash and a time", 400, gpt(null, "no image and/or audio before 12:30:00 (model meta-llama/Llama-3.1-8B:latest)"), "no image and/or audio before 12:30:00 (model meta-llama/Llama-3.1-8B:latest)"],
    ["tags of a model", 400, gpt(null, "The template has no </think> before </tool_call>"), "The template has no </think> before </tool_call>"],
    ["a rate limit", 429, gpt("rate_limit_exceeded", "Rate limit reached for requests"), "Rate limit reached for requests"],
    ["a model that is not there", 404, gpt("model_not_found", "model not found"), "model not found"],
  ])("%s", (_name, statusCode, body, text) => {
    const { error: said } = body as { error: { message: string } | string };
    const message = typeof said === "string" ? "Bad Request" : said.message; // The SDK reads no other form.
    const error = new APICallError({ message, url, requestBodyValues: { secret: SECRET }, statusCode, responseBody: JSON.stringify(body) });
    const retried = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [error] });
    expect(providerErrorText(error, "native:openai/gpt-x")).toBe(text);
    expect(providerErrorText(retried, "native:openai/gpt-x")).toBe(text);
    expect(providerErrorDetail(retried, address)).toBe(`${statusCode === 401 ? "the API key was refused" : message} (HTTP ${statusCode}, ${url})`);
  });

  test("no answer: the address is for monadd's log alone", () => {
    const error = new APICallError({ message: "Cannot connect to API", url, requestBodyValues: { secret: SECRET } });
    expect(providerErrorText(error, "native:openai/gpt-x")).toBe(NO_ANSWER);
    expect(providerErrorDetail(error, address)).toBe(`Cannot connect to API (no answer, ${url})`);
    // Not from a request, as when a server fell silent: the log still names the server.
    expect(providerErrorDetail(new Error("self signed certificate"), address)).toBe(`self signed certificate (${address})`);
  });

  test("the id of the model is no secret, whatever it looks like: the phone chose it", () => {
    const said = (message: string) => new APICallError({ message, url, requestBodyValues: {}, statusCode: 404 });
    const missing = 'model "hf.co/someone/some-model-GGUF:Q4" not found';
    expect(providerErrorText(said(missing), "native:openai-compatible/hf.co/someone/some-model-GGUF:Q4")).toBe(missing);
    expect(providerErrorText(said(missing), "native:openai-compatible/other")).not.toContain("hf.co");
  });

  test("an address in other words is taken out of them, and is in monadd's log", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect("http://127.0.0.1:9/elsewhere", 307) });
    const at = `http://127.0.0.1:${server.port}/v1`;
    const { model } = buildNativeModel(spec(`openai-compatible/m@${at}`), {}, env, { idBaseUrl: "any" });
    let failure: unknown;
    for await (const part of streamText({ model, prompt: "hi", maxRetries: 0, onError: () => {} }).fullStream) {
      failure ??= part.type === "error" ? part.error : undefined;
    }
    await server.stop(true);
    expect(providerErrorText(failure, "native:openai/gpt-x")).toStartWith('UnexpectedRedirect fetching "[address]". For more');
    expect(providerErrorDetail(failure, at)).toStartWith(`UnexpectedRedirect fetching "${at}/chat/completions". For more`);
    const said = { message: `see ${url}`, url, requestBodyValues: {}, statusCode: 404 };
    expect(providerErrorText(new APICallError(said), "native:openai/gpt-x")).toBe("see [address]");
    expect(providerErrorText({ at: url }, "native:openai/gpt-x")).toBe('the provider reported: {"at":"[address]"}');
  });

  test("an error in the middle of an answer reads the same, from each interface", async () => {
    const events = (list: object[]) =>
      new Response(list.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "m" };
    const text = { choices: [{ index: 0, delta: { content: "so" }, finish_reason: null }] };
    const started = { type: "message_start", message: { type: "message", id: "m", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } };
    const item = { type: "message", id: "msg_1", role: "assistant", content: [], status: "in_progress" };
    const responses = [
      { type: "response.created", response: { id: "r", object: "response", created_at: 1, model: "m", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "so" },
    ];
    const broken = { choices: [{ index: 0, delta: {}, finish_reason: "error" }] };
    const lmStudio = "Input does not fit in context length. The input has 31430 tokens, but the context length only supports 30000 tokens.";
    const cases: [string, object[], sentence: string, detail: string][] = [
      ["openai-compatible/m", [{ ...chunk, ...text }, { ...chunk, ...router(402, "Insufficient funds"), ...broken }], NO_MONEY, "Insufficient funds (HTTP 402, "],
      ["anthropic/m", [started, claude("billing_error", "Payment failed")], NO_MONEY, "Payment failed (HTTP 400, "],
      ["openai/m", [...responses, { type: "error", code: "insufficient_quota", message: "You exceeded it", param: null, sequence_number: 4 }], NO_MONEY, "You exceeded it (HTTP 429, "],
      ["openai-compatible/m", [{ ...chunk, ...router(400, "Provider returned error", { error_type: "context_length_exceeded" }), ...broken }], TOO_LONG, "Provider returned error (HTTP 400, "],
      // With status 200, as one saw it on the wire: https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/2322.
      ["openai-compatible/m", [{ error: { message: lmStudio }, message: lmStudio }], TOO_LONG, `${lmStudio} (`],
    ];
    write({ providers: { "openai-compatible": { baseURL: "https://models.example/v1" } } });
    const details: (string | undefined)[] = [];
    for (const [id, list, sentence] of cases) {
      const fetch = (async () => events(list)) as unknown as typeof globalThis.fetch;
      const { model, settings } = buildNativeModel(spec(id), loadProvidersConfig(env), { ...env, ANTHROPIC_API_KEY: SECRET, OPENAI_API_KEY: SECRET }, { idBaseUrl: "any", fetch });
      let failure: unknown;
      for await (const part of streamText({ model, prompt: "hi", maxRetries: 0, providerOptions: settings.providerOptions, onError: () => {} }).fullStream) {
        failure ??= part.type === "error" ? part.error : undefined;
      }
      expect([id, providerErrorText(failure, `native:${id}`)]).toEqual([id, sentence.replace("openai", id.split("/", 1)[0] as string)]);
      details.push(providerErrorDetail(failure, address));
    }
    expect(details).toEqual(cases.map(([, , , detail]) => `${detail}${address})`));
  });

  test("an answer of line ends alone is read at once, whatever kind they are", () => {
    const began = performance.now();
    for (const end of ["\n", "\r", "\u2028", "\u2029"]) {
      const error = new APICallError({ message: "Bad Gateway", url, requestBodyValues: {}, statusCode: 502, responseBody: end.repeat(50_000) });
      expect(providerErrorText(error, "native:openai/gpt-x")).toBe("Bad Gateway");
    }
    expect(performance.now() - began).toBeLessThan(3000); // Ten seconds for each kind that the words may run across.
  });

  test("what can be for something in the request, and so may pass without it: never the key, the money, the moment, or no answer at all", () => {
    const said = (statusCode: number | undefined, message: string, code?: string) =>
      new APICallError({ message, url, requestBodyValues: {}, statusCode, responseBody: JSON.stringify({ error: { message, type: "invalid_request_error", code } }) });
    /** One that comes behind a success, as the SDK hands it on. */
    const inAnswer = (message: string, statusCode?: number, code?: string) => new StreamProviderError({ message, statusCode, data: { message, code } });
    const again = (error: unknown) => new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [error] });
    /** What a server of the owner's meant with it, and what a company did. */
    const both = (error: unknown) => [false, true].map((isCompany) => [refusalOf(error, isCompany), refusalOf(again(error), isCompany)]);
    for (const error of [
      said(400, "Could not process image"), said(404, "No endpoints found that support image input"), said(413, "Too large"), said(422, "Failed to load image"), said(400, "prompt is too long"),
      said(500, "The image could not be read.", "image_parse_error"), inAnswer("Provider returned error", 400), inAnswer("The image is too large.", undefined, "image_too_large"),
    ]) {
      expect([error, both(error)]).toEqual([error, [["sure", "sure"], ["sure", "sure"]]]);
    }
    // It says only that it failed: a company is in trouble then, and one on this computer can have met a picture that it cannot read.
    for (const error of [
      said(500, "failed to process inputs"), said(500, "Internal server error"), said(500, "llama runner process has terminated: exit status 2"), "failed to process inputs",
      inAnswer("Engine protocol predict request returned 400: Failed to load image"), inAnswer("Internal server error", 500, "api_error"), inAnswer("Provider disconnected", undefined, "server_error"),
    ]) {
      expect([error, both(error)]).toEqual([error, [["maybe", "maybe"], [undefined, undefined]]]);
    }
    for (const error of [
      said(401, "no key"), said(402, "Insufficient funds"), said(400, "Your credit balance is too low"), said(400, "Billing hard limit has been reached."), said(400, "Over", "billing_hard_limit_reached"),
      said(403, "Your input was flagged"), said(403, "Key limit exceeded (total limit)"), said(400, "Your prompt was flagged", "invalid_prompt"), said(404, "model: claude-x"), said(500, NOT_LOADED),
      said(408, "Timeout"), said(429, "Rate limit reached for images", "rate_limit_images"), said(502, "Bad Gateway"),
      said(503, "Loading model"), said(529, "Overloaded"), said(500, "Context size has been exceeded."), said(500, "Model does not exist."), said(undefined, "Cannot connect to API"),
      inAnswer("Model unloaded by user"), inAnswer("Provider disconnected", 502), new Error("the model server sent nothing for 600 s"), new UnfitServerError("does not have this model."),
    ]) {
      expect([error, both(error)]).toEqual([error, [[undefined, undefined], [undefined, undefined]]]);
    }
  });

  test("something that is not an error", () => {
    expect(providerErrorText({ code: 7 }, "native:openai/gpt-x")).toBe('the provider reported: {"code":7}');
  });
});

describe("a proxy in the environment", () => {
  test("never gets a request for this machine, in a real process: refused, or sent straight there", async () => {
    const reached: string[] = [];
    const listen = (name: string) =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          reached.push(`${name} ${new URL(request.url).pathname} ${request.headers.get("authorization")}`);
          return new Response("{}", { status: 400 });
        },
      });
    const [target, forwarder] = [listen("target"), listen("proxy")];
    const at = (host: string) => `http://${host}:${target.port}/v1`;
    const source = (path: string) => JSON.stringify(import.meta.resolve(`../../src/native/${path}`));
    const code = `
      import { buildNativeModel } from ${source("provider.ts")};
      import { httpChecksCaller } from ${source("tools/checks.ts")};
      const config = { providers: { "openai-compatible": { baseURL: "${at("127.0.0.1")}", apiKey: "KEY" }, all: { baseURL: "${at("0.0.0.0")}" } } };
      const id = { kind: "native", provider: "openai-compatible", model: "m" };
      try {
        await buildNativeModel({ ...id, provider: "all" }, config, { MONAD_HOME: "none" }, { idBaseUrl: "any" }).model.doStream({ prompt: [] });
      } catch (error) {
        console.log(error.message);
      }
      try {
        // What counts is the environment the process has, not the one it is told to use.
        const { model } = buildNativeModel(id, config, { MONAD_HOME: "none" }, { idBaseUrl: "any" });
        await model.doStream({ prompt: [] });
      } catch (error) {
        console.log(error.message);
      }
      const mount = { port: ${target.port}, mountToken: "TOKEN", sessionId: "s" };
      console.log((await httpChecksCaller(mount)("list_checks", {}, new AbortController().signal)).text);`;
    const run = async (variables: Record<string, string>) => {
      const child = Bun.spawn([process.execPath, "-e", code], {
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...variables },
        stdout: "pipe",
        stderr: "inherit",
      });
      return await new Response(child.stdout).text();
    };
    const HTTP_PROXY = `http://127.0.0.1:${forwarder.port}`;
    try {
      expect(await run({ HTTP_PROXY })).toMatch(/^HTTP_PROXY is set.*add 0\.0\.0\.0 to.*\nHTTP_PROXY is set.*\nlist_checks failed: Error: HTTP_PROXY is set/);
      expect(reached).toEqual([]);
      expect(await run({ HTTP_PROXY, NO_PROXY: "127.0.0.1" })).toEndWith("list_checks failed: HTTP 400\n");
      expect(reached).toEqual(["target /v1/chat/completions Bearer KEY", "target /mcp/s Bearer TOKEN"]);
    } finally {
      target.stop(true);
      forwarder.stop(true);
    }
  });
});

describe("over HTTP, against a local server", () => {
  const chunk = (delta: object | undefined, rest: object = {}) =>
    `data: ${JSON.stringify({ id: "c", choices: delta ? [{ index: 0, delta, ...rest }] : [], ...(delta ? {} : rest) })}\n\n`;
  const done = (reason = "stop") =>
    `${chunk({}, { finish_reason: reason })}${chunk(undefined, { usage: { prompt_tokens: 50, completion_tokens: 5 } })}data: [DONE]\n\n`;
  const toolCall = (args: string) =>
    chunk({ tool_calls: [{ index: 0, id: "", function: { name: "read_file", arguments: args } }] });
  const servers: Bun.Server<undefined>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.stop(true);
    }
  });

  /** A session on a real provider instance whose server answers each request with the next reply. */
  async function over(replies: ((request: Request) => Response | Promise<Response>)[], limits = {}, provider?: "anthropic") {
    const bodies: { messages: { role: string }[] }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        bodies.push((await request.clone().json()) as (typeof bodies)[0]);
        return (replies[bodies.length - 1] ?? (() => new Response("no more replies", { status: 400 })))(request);
      },
    });
    servers.push(server);
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    const backend = provider ? `native:${provider}/m` : `native:openai-compatible/org/m@${baseURL}`;
    const config = {
      ...(provider && { providers: { [provider]: { apiKey: "sk-of-a-test", baseURL } } }),
      models: { "openai-compatible/org/m": { contextWindow: 40_000, maxOutputTokens: 8192 } },
    };
    return { ...(await session([], { backend, config, options: { model: undefined, limits } })), bodies, server };
  }
  const sse = (text: string) => () => new Response(text, { headers: { "content-type": "text/event-stream" } });

  test("a turn with a call, from a server that gives no ids and no finish reason", async () => {
    const run = await over([
      sse(`${chunk({ reasoning_content: "thinking aloud" })}${toolCall('{"path":')}${chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] })}data: [DONE]\n\n`),
      sse(`${chunk({ reasoning_content: "thinking aloud" })}${chunk({ content: "It says hi." })}${done()}`),
    ]);
    writeFileSync(join(run.cwd, "a.txt"), "hi\n");
    const response = await run.prompt("read it");
    expect(response).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 5 } });
    expect(results(run.log())).toEqual(["1\thi\n"]);
    expect(run.bodies[1]?.messages.map(({ role }) => role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(run.bodies[1])).not.toContain("thinking aloud");
  });

  test("a server that answers nothing at all is given up on, headers or not", async () => {
    const run = await over([() => new Promise(() => {})], { firstChunkMs: 80 });
    expect(await run.prompt("hi").catch(String)).toBe("Error: the model server sent nothing for 0.08 s");
  });

  test("a steady answer may take longer than the silence that is allowed", async () => {
    const chunkMs = 600;
    const run = await over(
      [
        () => {
          const stream = new ReadableStream({
            async start(controller) {
              for (let sent = 0; sent < 20; sent += 1) {
                controller.enqueue(chunk({ content: "x" }));
                await Bun.sleep(50);
              }
              controller.enqueue(done());
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        },
      ],
      { chunkMs },
    );
    const started = Date.now();
    expect((await run.prompt("hi")).stopReason).toBe("end_turn");
    expect(Date.now() - started).toBeGreaterThan(chunkMs);
  });

  test("a request the server fails is sent again, and the log shows one answer", async () => {
    const failed = () => new Response("overloaded", { status: 503, headers: { "retry-after-ms": "10" } });
    const run = await over([failed, failed, sse(`${chunk({ content: "hi" })}${done()}`)]);
    expect((await run.prompt("hi")).stopReason).toBe("end_turn");
    expect(run.bodies).toHaveLength(3);
    expect(run.bodies[2]).toEqual(run.bodies[0] as never);
    expect(shape(run.log()).slice(2)).toEqual(["agent_message_chunk", "usage_update", "turn_ended"]);
  });

  test("whether the message may go out is asked in the very step that sends it, and not again for what follows", async () => {
    const run = await over([sse(`${toolCall('{"path":"a.txt"}')}${done("tool_calls")}`), sse(`${chunk({ content: "hi" })}${done()}`)]);
    const params = { sessionId: run.id, prompt: [{ type: "text" as const, text: "read it" }] };
    run.manager.appendEvent(run.id, "prompt", params);
    const order: string[] = [];
    let step = "another step";
    const send = globalThis.fetch;
    const sends = spyOn(globalThis, "fetch").mockImplementation(((...args: Parameters<typeof fetch>) => {
      order.push(`sent in ${step}`);
      return send(...args);
    }) as typeof fetch);
    try {
      await run.backends[0]?.prompt(params, () => {
        order.push("asked");
        step = "the same step";
        queueMicrotask(() => {
          step = "another step";
        });
      });
    } finally {
      sends.mockRestore();
    }
    expect(order).toEqual(["asked", "sent in the same step", "sent in another step"]);
  });

  test("a request that the server failed is not sent again for a phone that was revoked meanwhile", async () => {
    let verdict: "start" | "withdraw" = "start";
    const run = await over([
      () => {
        verdict = "withdraw";
        return new Response("overloaded", { status: 503, headers: { "retry-after-ms": "10" } });
      },
      sse(`${chunk({ content: "hi" })}${done()}`),
    ]);
    run.manager.gateQueue(() => verdict);
    run.manager.submit(run.id, { promptId: "p1", text: "hi", deviceId: "device-1" });
    while (run.manager.inTurn(run.id)) {
      await Bun.sleep(5);
    }
    expect(run.bodies).toHaveLength(1);
    expect(run.log().at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "cancelled" } });
    expect(run.manager.queue(run.id)).toEqual({ held: false, prompts: [] });
  });

  /** What the person said, in each request that reached the server. */
  const asked = (bodies: { messages: { role: string; content?: unknown }[] }[]) =>
    bodies.map(({ messages }) => messages.filter(({ role }) => role === "user").map(({ content }) => content));
  const answers = (text: string) => sse(`${chunk({ content: text })}${done()}`);
  /** What the SDK takes for a reason to ask again. An overloaded provider can also say so in an answer with status 200. */
  const failing = {
    "a 503": ["overloaded", 503],
    "an error in a 200": ['data: {"error":{"message":"Overloaded","type":"overloaded_error"}}\n\n', 200],
    "an error in a 200 of Anthropic's": ['data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n', 200],
  } as const;
  type Failure = keyof typeof failing;
  const FAILURES = Object.keys(failing) as Failure[];
  /** The longest wait before the next request that the SDK lets a server name. */
  const LONG_MS = 59_000;
  const fails = (how: Failure, retryAfterMs = LONG_MS) => () => {
    const [text, status] = failing[how];
    return new Response(text, { status, headers: { "content-type": "text/event-stream", "retry-after-ms": `${retryAfterMs}` } });
  };
  const providerOf = (how: Failure) => (how.includes("Anthropic") ? "anthropic" : undefined);
  const turnOver = async ({ manager, id }: { manager: SessionManager; id: string }) => {
    while (manager.inTurn(id)) {
      await Bun.sleep(5);
    }
  };

  /** Sends a message, and waits until a request of its turn has failed and the SDK waits to ask again. */
  const failsAtFirst = async ({ manager, id }: { manager: SessionManager; id: string }, text: string) => {
    const waits = spyOn(globalThis, "setTimeout");
    try {
      manager.submit(id, { promptId: "p1", text, deviceId: "device-1" });
      while (!waits.mock.calls.some(([, ms]) => ms === LONG_MS)) {
        await Bun.sleep(1);
      }
    } finally {
      waits.mockRestore();
    }
  };

  // The conversation is made from the log, where a message stands before it is sent.
  test("a message that was kept back is in no later request, and one that goes out after all is there once", async () => {
    const run = await over([answers("one"), answers("two"), answers("three")]);
    let verdict: QueueVerdict = "withdraw";
    run.manager.gateQueue(() => verdict);
    run.manager.submit(run.id, { promptId: "p1", text: "of a revoked phone", deviceId: "device-1" });
    await turnOver(run);
    verdict = "hold";
    run.manager.submit(run.id, { promptId: "p2", text: "waits", deviceId: "device-2" });
    await turnOver(run);
    expect(asked(run.bodies)).toEqual([]);
    await run.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "at the computer" }] });
    verdict = "start";
    run.manager.submit(run.id, { promptId: "p3", text: "last", deviceId: "device-2" });
    while (run.bodies.length < 3) {
      await Bun.sleep(5);
    }
    await turnOver(run);
    expect(asked(run.bodies)).toEqual([["at the computer"], ["at the computer", "waits"], ["at the computer", "waits", "last"]]);
  });

  // Nobody was asked about it, and its phone can be revoked at any time after that.
  test("a message whose loop could not even start is in no later request", async () => {
    const first = await over([answers("one")]);
    await first.manager.shutdown();
    const { manager, home } = daemon([], { store: first.store, root: first.root, options: { model: undefined } });
    const settings = join(home, "providers.json");
    writeFileSync(settings, "{", { mode: 0o600 });
    manager.submit(first.id, { promptId: "p1", text: "of a phone", deviceId: "device-1" });
    await turnOver({ manager, id: first.id });
    expect(first.log().at(-1)?.kind).toBe("error");
    rmSync(settings);
    await manager.prompt(first.id, { sessionId: first.id, prompt: [{ type: "text", text: "at the computer" }] });
    expect(asked(first.bodies)).toEqual([["at the computer"]]);
  });

  test("a message that does not fit in the model's context is in no later request", async () => {
    const run = await over([answers("one")]);
    expect((await run.prompt("too much ".repeat(40_000))).stopReason).toBe("max_tokens");
    expect(run.log().at(-1)?.payload).toMatchObject({ notSent: run.store.lastEventOfKind(run.id, "prompt")?.seq, becomes: "dropped" });
    await run.prompt("less");
    expect(asked(run.bodies)).toEqual([["less"]]);
  });

  // It was judged as it was let out, so it belongs to the conversation like every message before it.
  test("a message whose request failed for good stays in the conversation", async () => {
    const run = await over([() => new Response("no", { status: 400 }), answers("one")]);
    run.manager.submit(run.id, { promptId: "p1", text: "of a phone", deviceId: "device-1" });
    await turnOver(run);
    expect(run.log().at(-1)?.kind).toBe("error");
    expect(run.log().at(-1)?.payload).not.toHaveProperty("notSent");
    await run.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "try again" }] });
    // Two messages of the person in a row go out as one (record 0011).
    expect(asked(run.bodies)).toEqual([["of a phone"], ["of a phone\n\ntry again"]]);
  });

  test("a close drops a message that was not sent from what a later request says too", async () => {
    const run = await over([fails("a 503"), answers("one")]);
    await failsAtFirst(run, "before the close");
    await run.manager.close(run.id);
    await run.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "at the computer" }] });
    expect(asked(run.bodies).at(-1)).toEqual(["at the computer"]);
  });

  // What was right as the first request went out can be old by the next one, and that is the one that runs the turn.
  test.each(FAILURES.flatMap((how) => [[how, "its phone is revoked"], [how, "the session is in fix mode, and it has no signature"]] as const))(
    "a message is asked about again before it is sent again after %s: %s",
    async (how, what) => {
      const revoked = what === "its phone is revoked";
      let verdict: QueueVerdict = "start";
      const first = async () => {
        if (revoked) {
          verdict = "withdraw";
        } else {
          await run.manager.setMode(run.id, "fix");
        }
        return fails(how, 10)();
      };
      const run = await over([first], {}, providerOf(how));
      run.manager.gateQueue(() => verdict);
      run.manager.submit(run.id, { promptId: "p1", text: "hi", deviceId: "device-1" });
      await turnOver(run);
      expect(run.bodies).toHaveLength(1);
      const notSent = run.store.lastEventOfKind(run.id, "prompt")?.seq as number;
      const message = expect.stringContaining("There a message needs a signature, and this one has none.");
      expect(run.log().at(-1)).toMatchObject(
        revoked
          ? { kind: "turn_ended", payload: { stopReason: "cancelled", notSent, becomes: "dropped" } }
          : { kind: "error", payload: { message, notSent, becomes: "waits" } },
      );
      expect(run.manager.queue(run.id)).toMatchObject(
        revoked ? { held: false, prompts: [] } : { held: true, prompts: [{ promptId: "p1" }] },
      );
    },
  );

  test.each(FAILURES)("the end of monadd leaves a message to the next monadd that waits to be sent again after %s", async (how) => {
    const run = await over([fails(how)], {}, providerOf(how));
    await failsAtFirst(run, "hi");
    await run.manager.shutdown();
    await turnOver(run);
    expect(run.manager.queue(run.id)).toMatchObject({ held: true, prompts: [{ promptId: "p1" }] });
    expect(run.log().at(-1)).toMatchObject({
      kind: "error",
      payload: { message: "monad stopped before the message was sent. It waits: send a message, and both are sent." },
    });
  });

  test("the end of monadd does not send again what a model has answered: the next step waits to be sent again", async () => {
    const run = await over([sse(`${toolCall('{"path":"a.txt"}')}${done("tool_calls")}`), fails("a 503")]);
    await failsAtFirst(run, "read it");
    await run.manager.shutdown();
    await turnOver(run);
    expect(run.manager.queue(run.id)).toEqual({ held: false, prompts: [] });
    // What the first step used, and that this is not all.
    const tokens = [{ model: "org/m", input: 50, cached: 0, cacheWrite: 0, output: 5 }];
    expect(run.log().at(-1)?.payload).toMatchObject({ stopReason: "cancelled", turn: { model: "org/m", tokens, partial: true } });
  });

  // The provider passes a line that it cannot read on as an error, and reads on.
  test.each([
    ["before an error", (answer: string) => `${answer}${failing["an error in a 200"][0]}`],
    ["behind a line that monad cannot read", (answer: string) => `data: {"type":"ping"}\n\n${answer}`],
  ])("the end of monadd does not send again what a model has begun to answer %s", async (_where, written) => {
    const { promise: heard, resolve } = Promise.withResolvers<void>();
    const body = new ReadableStream({
      async pull(controller) {
        controller.enqueue(written(chunk({ content: "It says" })));
        await new Promise(() => {}); // The server does not end its answer.
      },
    });
    const run = await over([() => new Response(body, { headers: { "content-type": "text/event-stream" } })]);
    run.manager.watch(run.id, 0, ({ kind }) => kind === "update" && resolve());
    run.manager.submit(run.id, { promptId: "p1", text: "hi", deviceId: "device-1" });
    await Promise.race([heard, turnOver(run)]);
    await Bun.sleep(20); // An error behind the answer is in the same piece.
    await run.manager.shutdown();
    await turnOver(run);
    expect(run.manager.queue(run.id)).toEqual({ held: false, prompts: [] });
    expect(run.log().at(-1)?.payload).not.toHaveProperty("notSent");
  });

  test("the end of monadd does not send again what a model can have: its request was under way", async () => {
    const run = await over([]);
    const asked = Promise.withResolvers<void>();
    const sends = spyOn(globalThis, "fetch").mockImplementation(((_url: string, init: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      asked.resolve();
      return promise;
    }) as unknown as typeof fetch);
    try {
      run.manager.submit(run.id, { promptId: "p1", text: "hi", deviceId: "device-1" });
      await asked.promise;
      await run.manager.shutdown();
      await turnOver(run);
    } finally {
      sends.mockRestore();
    }
    expect(run.manager.queue(run.id)).toEqual({ held: false, prompts: [] });
    expect(run.log().at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "cancelled" } });
    expect(run.log().at(-1)?.payload).not.toHaveProperty("notSent");
  });

  test("cancel reaches the server", async () => {
    const aborted = Promise.withResolvers<void>();
    const run = await over([
      (request) => {
        request.signal.addEventListener("abort", () => aborted.resolve());
        const stream = new ReadableStream({ start: (controller) => controller.enqueue(chunk({ content: "so" })) });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    ]);
    const turn = run.prompt("hi");
    while (run.bodies.length === 0) {
      await Bun.sleep(5);
    }
    await run.manager.cancel(run.id);
    expect((await turn).stopReason).toBe("cancelled");
    await aborted.promise;
  });

  test("a redirect is not followed: what is sent stays with the host that was named", async () => {
    let reached = false;
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        reached = true;
        return new Response("");
      },
    });
    servers.push(other);
    const target = `http://127.0.0.1:${other.port}/`;
    const run = await over([() => Response.redirect(target, 307)]);
    expect(run.prompt("hi")).rejects.toThrow();
    await run.prompt("hi").catch(() => {});
    expect(reached).toBe(false);
  });

  test("an error status is reported with the server's own words", async () => {
    const refusal = (message: string) => () => Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
    const run = await over([refusal("the model is not loaded"), refusal("the request exceeds the available context size")]);
    expect(await run.prompt("hi").catch(String)).toBe("Error: the model is not loaded");
    expect(await run.prompt("hi").catch(String)).toBe("Error: This chat no longer fits this model. Choose a model with more room.");
  });
});

