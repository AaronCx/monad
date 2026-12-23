import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, fstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueVerdict, SessionManager } from "@aaroncx/engine";
import { parseBackendId } from "@aaroncx/protocol";
import { APICallError, RetryError, streamText } from "ai";
import {
  buildNativeModel,
  idBaseUrlRefusal,
  isListening,
  loadProvidersConfig,
  type NativeSetup,
  type NativeSpec,
  nativeSetup,
  providerErrorText,
  type ProvidersConfig,
} from "../../src/native/provider.ts";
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
    const localServer = "http://127.0.0.1:8080/v1";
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
      expect(nativeSetup(env)).toEqual({ models, localServer });
    }
  });

  test("why nothing runs: the file cannot be read, names no model, or names one in a way that is none", () => {
    write("{");
    const unread = "monad cannot read its providers.json. On the computer run: monad harness";
    expect(nativeSetup(env)).toEqual({ models: [], wrong: { hint: unread, detail: `${file()} is not valid JSON` } });
    write({ providers: { openai: { apikey: SECRET } } });
    const { models, wrong } = nativeSetup(env);
    expect([models, wrong?.detail]).toEqual([[], expect.stringContaining("providers.openai (unrecognized_keys)")]);
    expect(wrong?.detail).not.toContain(SECRET);

    const form = '"<provider>/<model>", without an address, and the providers are openai-compatible, anthropic, openai';
    const nothing = {
      hint: "No model is set up for monad's own loop on this computer. Name one in providers.json.",
      detail: `no model is set up for monad's own loop. Name one under "models" in ${file()}: ${form}`,
    };
    write({ providers: { openai: { apiKey: SECRET } } });
    expect(nativeSetup(env)).toEqual({ models: [], wrong: nothing });
    rmSync(file());
    expect(nativeSetup(env)).toEqual({ models: [], wrong: nothing });

    // Beside a good one too. The names themselves are not said: a key can be in the wrong place.
    write({
      providers: { openai: { apiKey: SECRET } },
      models: { "openai/gpt-x": {}, "opanai/gpt-y": {}, [SECRET]: {}, "openai-compatible/x@http://192.0.2.1/v1": {} },
    });
    expect(nativeSetup(env)).toEqual({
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
      ["openai/gpt-x", {}, `needs an API key: set OPENAI_API_KEY in the environment monadd was started from, or add providers.openai.apiKey to ${file()}`],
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
      expect(nativeSetup(env)).toEqual({ models: [{ id: `native:openai-compatible/${name}`, model: name }] });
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
      expect(nativeSetup(env)).toEqual({ models: [{ id: "native:openai-compatible/qwen", model: "qwen" }] });
    }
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
    ["an unknown provider", { providers: { gemini: { apiKey: SECRET } } }, "providers"],
    ["a base URL with a key in it", { providers: { openai: { baseURL: `https://h/v1?key=${SECRET}` } } }, "providers.openai.baseURL"],
    ["a key of the wrong type", { providers: { openai: { apiKey: [SECRET] } } }, "providers.openai.apiKey (invalid_type)"],
    ["a clock longer than a timer takes", { loop: { wallClockMs: 2 ** 31 } }, "loop.wallClockMs (too_big)"],
    ["not an object", [SECRET], "the top level (invalid_type)"],
    ["a key where a provider's name belongs", { providers: { [SECRET]: { apiKey: "x" } } }, "providers (unrecognized_keys)"],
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
    expect(openai.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(openai.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(openai.native.secrets.sort()).toEqual([SECRET, "sk-file-anthropic", "sk-file-openai"].sort());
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
    expect(other.native.secrets).toEqual([SECRET]);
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
});

describe("what does not start", () => {
  const build = (id: string, keys: Record<string, string> = {}) => () =>
    buildNativeModel(spec(id), loadProvidersConfig(env), { ...env, ...keys }, { idBaseUrl: "any" });

  test("without a key or a base URL: the message says where to put it", () => {
    for (const [provider, variable] of [["anthropic", "ANTHROPIC_API_KEY"], ["openai", "OPENAI_API_KEY"]] as const) {
      expect(thrown(build(`${provider}/m`, { [variable]: "  " }))).toBe(
        `native:${provider} needs an API key: set ${variable} in the environment monadd was started from, or add providers.${provider}.apiKey to ${file()} (chmod 600). The native loop never uses a Claude or ChatGPT subscription.`,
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

  test("a session on such an id fails to start, with the reason in its log", async () => {
    const { manager, store } = await session([], {}, undefined);
    const create = manager.create({ cwd: home, backend: "native:openai/gpt-x" });
    expect(create).rejects.toThrow("native:openai needs an API key");
    await create.catch(() => {});
    const failed = manager.list().find(({ backend }) => backend === "native:openai/gpt-x");
    expect(errors(store.replay(failed?.id as string))[0]).toContain("native:openai needs an API key");
  });

  test("a model given as a string never reaches the SDK's gateway", async () => {
    await session([], {}, undefined); // Building the backend factory closes that route.
    expect(() => streamText({ model: "openai/gpt-x", prompt: "hi" })).toThrow(
      "monad never resolves model ids through a gateway",
    );
  });
});

describe("what a failed turn says", () => {
  const url = "http://127.0.0.1:8080/v1/chat/completions";
  const failure = (message: string, statusCode?: number) =>
    new APICallError({ message, url, requestBodyValues: { secret: SECRET }, statusCode });

  test.each([
    ["no answer, after retries", "Cannot connect to API", undefined, `Cannot connect to API (${url})`],
    ["403", `no access for ${SECRET}`, 403, "the provider rejected the credentials for native:openai (HTTP 403)"],
    ["another status", "model not found", 404, "model not found"],
  ])("%s", (_name, message, statusCode, text) => {
    const error = failure(message, statusCode);
    const retried = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [error] });
    expect(providerErrorText(error, "native:openai/gpt-x")).toBe(text);
    expect(providerErrorText(retried, "native:openai/gpt-x")).toBe(text);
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
    const baseURL = `http://127.0.0.1:${target.port}/v1`;
    const source = (path: string) => JSON.stringify(import.meta.resolve(`../../src/native/${path}`));
    const code = `
      import { buildNativeModel } from ${source("provider.ts")};
      import { httpChecksCaller } from ${source("tools/checks.ts")};
      const config = { providers: { "openai-compatible": { baseURL: "${baseURL}", apiKey: "KEY" } } };
      const id = { kind: "native", provider: "openai-compatible", model: "m" };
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
      expect(await run({ HTTP_PROXY })).toMatch(/^HTTP_PROXY is set.*\nlist_checks failed: Error: HTTP_PROXY is set/);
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
      sse(`${toolCall('{"path":')}${chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] })}data: [DONE]\n\n`),
      sse(`${chunk({ reasoning_content: "hm" })}${chunk({ content: "It says hi." })}${done()}`),
    ]);
    writeFileSync(join(run.cwd, "a.txt"), "hi\n");
    const response = await run.prompt("read it");
    expect(response).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 5 } });
    expect(results(run.log())).toEqual(["1\thi\n"]);
    expect(run.bodies[1]?.messages.map(({ role }) => role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(run.bodies[1])).not.toContain("hm");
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
    expect(run.log().at(-1)?.payload).toMatchObject({ notSent: run.store.lastEventOfKind(run.id, "prompt")?.seq });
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
    expect(asked(run.bodies)).toEqual([["of a phone"], ["of a phone", "try again"]]);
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
          ? { kind: "turn_ended", payload: { stopReason: "cancelled", notSent } }
          : { kind: "error", payload: { message, notSent } },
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
    expect(run.log().at(-1)?.payload).toEqual({ stopReason: "cancelled" });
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
    const error = { error: { message: "the request exceeds the available context size", type: "invalid_request_error" } };
    const run = await over([() => Response.json(error, { status: 400 })]);
    expect(await run.prompt("hi").catch(String)).toBe("Error: the request exceeds the available context size");
  });
});

