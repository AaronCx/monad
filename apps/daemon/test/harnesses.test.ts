import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AcpHarness,
  CODEX_HINTS,
  CODEX_UNKNOWN,
  type GatedLook,
  HARNESSES,
  type HarnessLook,
  lookAtHarness,
  OPENCODE_HINTS,
  OPENCODE_UNKNOWN,
} from "@aaroncx/backends";
import { isListening, lookAtServer, type NativeSetup, nativeSetup, type ProviderPlace, type ServerLook } from "@aaroncx/backends/native";
import { COMPANY_MARK, OLLAMA_MARK, SessionManager, SessionStore } from "@aaroncx/engine";
import { type MachineResponse, MachineResponseSchema, type ModelProvider, type SessionOptions, SessionOptionsSchema } from "@aaroncx/protocol";
import { leftOut } from "../../../packages/backends/src/opencode/models.ts";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { type GatedKind, type GatedOptions, Harnesses, type HarnessesOptions, harnessList, receiverOf, unlisted } from "../src/harnesses.ts";

/** The list of harnesses (decision record 0016) without a monadd: what is in it, and that nobody waits for it. */

const { examples: EXAMPLES, options: OPTIONS } = JSON.parse(
  readFileSync(new URL("../../../packages/protocol/src/machine-examples.json", import.meta.url), "utf8"),
) as { examples: Array<{ name: string; answer: MachineResponse }>; options: Array<{ name: string; answer: SessionOptions }> };

const QWEN = { id: "native:openai-compatible/qwen", model: "qwen" };
const GPT = { id: "native:openai/gpt-x", model: "gpt-x" };
const localServer = "http://127.0.0.1:8080/v1";
/** The openai-compatible server at this address. */
const at = (baseURL: string, here = true) => ({ id: "openai-compatible", baseURL, here, paid: false, keyed: false });
const OPENAI = { id: "openai", company: "OpenAI", baseURL: "https://api.openai.com/v1", here: false, paid: true, keyed: true };
const LOCAL: NativeSetup = { models: [QWEN], providers: [at(localServer)] };
/** The computer in the examples. */
const BOX = { machine: "Build box", secret: "the token of the examples" };
const QWEN_ALONE: NativeSetup = { models: [QWEN] };
/** Two of the models that Codex names. */
const NAMED = [
  { id: "gpt-6.2-sol", name: "6.2 Sol", description: "Fast, go-to model for coding and everyday work.", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.5", name: "5.5", description: "Legacy coding model.", efforts: ["low", "medium", "high", "xhigh"] },
];
/** Some of the models of opencode, each with who gets the chat, as models.ts makes them. */
const OF_PROVIDERS = [
  {
    id: "anthropic/claude-sonnet-5-6",
    name: "Claude Sonnet 5.6 (Anthropic)",
    description: "Anthropic gets this whole chat. You pay by use, with the key on the computer.",
    efforts: ["low", "medium", "high", "xhigh", "max", "default"],
    seesPictures: true,
  },
  { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol (ChatGPT)", description: "OpenAI gets this whole chat. It counts toward your ChatGPT plan.", efforts: ["low", "medium", "high", "xhigh", "max", "default"], seesPictures: true },
  {
    id: "openrouter/qwen/qwen4-max",
    name: "Qwen4 Max (OpenRouter)",
    description: "OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer.",
    efforts: [],
    seesPictures: false,
  },
  {
    id: "github-copilot/claude-haiku-4.5",
    name: "Claude Haiku 4.5 (GitHub Copilot)",
    description: "GitHub gets this whole chat and passes it on to whoever runs the model. It counts toward your Copilot plan.",
    efforts: [],
    seesPictures: true,
  },
];
const OF_PLAN = "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins.";
const NONE: NativeSetup = { models: [], wrong: { hint: "", detail: "" } };

/** A computer that Codex and opencode are not available on: only its own person hears of them, right after Claude (their own tests are below). */
const NOT_HERE: GatedOptions = { look: async () => ({ state: "not_available" }), isHere: false };
const NONE_GATED: Pick<HarnessesOptions, "gated"> = { gated: { "codex-acp": NOT_HERE, "opencode-acp": NOT_HERE } };
/** The list for the computer after a new look, without those entries. */
const looked = async (harnesses: Harnesses) => (await harnesses.look(BOX)).filter(({ id }) => !(id in NONE_GATED.gated)) as ReturnType<Harnesses["list"]>;

/** For a list in which no server is asked for its models, and with nothing that leads Claude Code to another address. */
const NO_SERVERS: Pick<HarnessesOptions, "lookAtServer" | "used" | "otherAddress"> = {
  otherAddress: () => undefined,
  lookAtServer: () => () => Promise.reject(new Error("no server is asked here")),
  used: () => ({ backends: [], providers: [] }),
};

/** What monad says of Claude Code when its program gives this answer, or is not there. */
function claude(answer: string | Error): Promise<HarnessLook> {
  const harness: AcpHarness = {
    ...HARNESSES["claude-acp"],
    // The examples' version, so that they need no change when the pinned one moves.
    version: "2.1.341",
    command: () => {
      if (answer instanceof Error) {
        throw answer;
      }
      return { argv: ["claude"] };
    },
    signInState: () => (answer === "ends" ? Promise.reject(new Error("closed")) : Promise.resolve({ state: answer as string })),
  };
  return lookAtHarness(harness, { cwd: tmpdir(), signal: new AbortController().signal, env: {} });
}

/** Looks that a test ends, one after the other. */
function looks() {
  const waiting: Array<(look: HarnessLook) => void> = [];
  let begun = 0;
  return {
    begun: () => begun,
    look: () => {
      begun += 1;
      return new Promise<HarnessLook>((resolve) => waiting.push(resolve));
    },
    /** Ends the look that waits longest, and lets whoever waits for it go on. */
    async end(look: HarnessLook) {
      waiting.shift()?.(look);
      await Bun.sleep(0);
    },
  };
}
const states = (harnesses: Harnesses) => harnesses.list(BOX).map(({ state }) => state);

describe("who gets what a person sends", () => {
  const version = "2.1.341";
  const ELSEWHERE = "Claude Code on Build box may talk to another address than Anthropic's. Whoever answers there gets this message and all that the session reads.";
  const says = (entry: ReturnType<typeof harnessList>[number] | undefined) => entry?.receiver;

  test("of Claude Code the company's name only where it is ready, is the program that monad knows, and nothing leads it elsewhere", () => {
    const of = (look: HarnessLook) => says(harnessList(look, QWEN_ALONE, BOX)[0]);
    expect(of({ state: "ready", version })).toEqual({ name: "Anthropic", ask: "Anthropic gets this message and all that the session reads." });
    expect(of({ state: "ready", version, elsewhere: true })).toEqual({ ask: ELSEWHERE });
    // It did not answer this time, and what was said before, or a setting, leads it elsewhere (Harnesses.listed).
    expect(of({ state: "unknown", version, elsewhere: true })).toEqual({ ask: ELSEWHERE });
    // A program that somebody put in its place talks to whomever it wants, and one that did not answer did not say who is signed in.
    for (const look of [{ state: "ready" }, { state: "ready", elsewhere: true }, { state: "unknown" }, { state: "unknown", elsewhere: true }, { state: "unknown", version }, { state: "not_signed_in", version }, { state: "not_signed_in", version, elsewhere: true }] as HarnessLook[]) {
      expect({ look, receiver: of(look) }).toEqual({ look, receiver: undefined });
    }
  });

  test("of Codex always its company, of opencode each model says it, and of monad's own models their provider", () => {
    const [codex, opencode, ...own] = harnessList({ state: "ready", version }, LOCAL, BOX, () => ({ state: "ready" }), {
      "codex-acp": { state: "ready", version: "0.179.0", models: NAMED },
      "opencode-acp": { state: "ready", version: "2.6.7", models: OF_PROVIDERS },
    }).slice(1);
    expect(says(codex)).toEqual({ name: "OpenAI", ask: "OpenAI gets this message and all that the session reads." });
    expect(says(opencode)).toBeUndefined();
    expect(opencode?.models?.every(({ description }) => /^[A-Z]\w+ gets this whole chat\b/.test(description ?? ""))).toBe(true);
    expect(own.map((entry) => [says(entry), entry.provider?.ask.includes("gets this whole chat")])).toEqual([[undefined, true]]);
    const [, signedOut] = harnessList({ state: "ready" }, NONE, BOX, undefined, { "codex-acp": { state: "not_signed_in", version: "0.179.0" } });
    expect(says(signedOut)).toBeUndefined();
  });

  test("a setting with another address counts from the next list on, and only the computer hears which one", async () => {
    let other: string | undefined;
    const harnesses = new Harnesses({ ...NONE_GATED, ...NO_SERVERS, otherAddress: () => other, lookAtClaude: () => claude("authenticated"), native: () => NONE, isListening: async () => true });
    const entry = () => harnesses.list(BOX)[0];
    // Nothing is known before the first look has ended.
    expect(says(entry())).toBeUndefined();
    await looked(harnesses);
    expect(says(entry())?.name).toBe("Anthropic");
    other = "/home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.";
    expect(says(entry())).toEqual({ ask: ELSEWHERE });
    expect(JSON.stringify(entry())).not.toContain("settings.json");
    expect(says((await looked(harnesses))[0])).toEqual({ ask: ELSEWHERE });
    other = undefined;
    expect(says(entry())?.name).toBe("Anthropic");
  });
});

describe("what a phone gets", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "monad-harnesses-"));
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  test("the shared examples are what monadd answers, and nothing in it is for this computer alone", async () => {
    const missing = new Error(`no program at ${dir}`);
    const file = join(dir, "providers.json");
    const from = (content: string) => {
      writeFileSync(file, content, { mode: 0o600 });
      return nativeSetup({ MONAD_HOME: dir });
    };
    const found = (config: object, looks: Record<string, ServerLook>, used = NO_SERVERS.used()) => {
      writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      return nativeSetup({ MONAD_HOME: dir }, [], { look: ({ id }) => looks[id] ?? { is: "off" }, used: () => used });
    };
    const server = (look: HarnessLook) => () => look;
    const gated = async (looks: Partial<Record<GatedKind, GatedLook>>): Promise<Parameters<typeof harnessList>> => [await claude("authenticated"), QWEN_ALONE, BOX, undefined, looks];
    const codex = (look: GatedLook) => gated({ "codex-acp": look });
    const opencode = (look: GatedLook) => gated({ "opencode-acp": look });
    const made: Record<string, Parameters<typeof harnessList>> = {
      "Claude is ready, and monad's own loop has no model": [await claude("authenticated"), from("{}"), BOX],
      "Claude is ready, and may talk to another address than Anthropic's": [{ ...(await claude("authenticated")), elsewhere: true }, QWEN_ALONE, BOX],
      "a model without its key and a name that is none, beside a model that works": [
        await claude("authenticated"),
        from(JSON.stringify({ providers: { "openai-compatible": { baseURL: localServer } }, models: { "openai-compatible/qwen": {}, "openai/gpt-x": {}, "gpt-y": {} } })),
        BOX,
        server({ state: "ready" }),
      ],
      "Claude is not signed in, and one of two models has a server that does not answer": [
        await claude("unauthenticated"),
        { models: [QWEN, GPT], providers: [at(localServer), OPENAI] },
        BOX,
        server(await unreachableServer()),
      ],
      "Claude is not installed, and providers.json cannot be used": [
        await claude(missing),
        from("{"),
        BOX,
      ],
      "Claude Code does not start": [await claude("ends"), LOCAL, BOX, server({ state: "ready" })],
      "nothing is known yet, as in the first answer after monadd started": [{ state: "unknown" }, LOCAL, BOX, server({ state: "unknown" })],
      "models of a company, of a gateway and of the owner's own servers, and a name without an address": [
        await claude("authenticated"),
        from(
          JSON.stringify({
            providers: {
              anthropic: { apiKey: "sk-test-0123456789-one" },
              openrouter: { apiKey: "sk-test-0123456789-two" },
              openai: { apiKey: "sk-test-0123456789-three", baseURL: "https://gateway.example/v1" },
              pc: { baseURL: "http://192.0.2.7:11434/v1" },
              studio: { baseURL: "http://127.0.0.1:1234/v1", apiKey: "lm-studio" },
            },
            models: {
              "anthropic/claude-x": { seesPictures: true },
              "openrouter/anthropic/claude-x": { seesPictures: true },
              "openai/gpt-x": {}, // Nobody says it of this one.
              "pc/qwen3:8b": { seesPictures: false },
              "studio/llama": {},
              "opanai/gpt-x": {},
            },
          }),
        ),
        BOX,
        server({ state: "unreachable", hint: "The server studio on the computer does not answer. Start it there." }),
      ],
      "models of an Ollama that the file gives no address, and one of them holds little text": [
        await claude("authenticated"),
        from(JSON.stringify({ models: { "ollama/qwen3:8b": {}, "ollama/llama3.2:3b": { contextWindow: 8192 } } })),
        BOX,
        server({ state: "ready" }),
      ],
      "models that Ollama on the computer and on another one have, found without a file that names them": [
        await claude("authenticated"),
        found(
          { providers: { pc: { baseURL: "http://192.0.2.7:11434" } } },
          {
            ollama: { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 40_960 }, { name: "llama3.2:1b", fits: "yes", context: 8192 }, { name: "gemma3:4b", fits: "no-tools" }, { name: "big:cloud", fits: "elsewhere" }] },
            pc: { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 40_960 }] },
          },
        ),
        BOX,
      ],
      "models of LM Studio, of llama.cpp on both of its ports and of vLLM on the computer, found without a file": [
        await claude("authenticated"),
        found({}, {
          "lm-studio": { is: "lm-studio", models: [{ name: "qwen3-0.6b", fits: "yes", context: 32_768 }, { name: "smollm2-135m-instruct", fits: "no-tools", context: 8192 }, { name: "nomic", fits: "no-chat" }] },
          "llama-cpp": { is: "llama-cpp", models: [{ name: "Qwen3-0.6B-Q4_K_M.gguf", fits: "yes", context: 8192 }] },
          "llama-cpp-2": { is: "llama-cpp", models: [], loading: true },
          vllm: { is: "vllm", models: [{ name: "ibm-granite/granite-4.0-350m", fits: "yes", context: 32_768 }] },
          ollama: { is: "off" },
        }),
        BOX,
      ],
      "servers that are off: one with a model of a chat that is not closed, one that chats agreed to, and one of two models that the server does not have": [
        await claude("authenticated"),
        found(
          { providers: { pc: { baseURL: "http://192.0.2.7:11434" }, mini: { baseURL: "http://192.0.2.8:11434" } }, models: { "mini/qwen3:8b": {}, "mini/gone": {} } },
          { ollama: { is: "off" }, pc: { is: "off" }, mini: { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 40_960 }] } },
          { backends: ["native:ollama/qwen3:8b"], providers: ["ollama", "pc"] },
        ),
        BOX,
      ],
      "an Ollama that has no model yet": [await claude("authenticated"), found({}, { ollama: { is: "ollama", models: [] } }), BOX],
      "an Ollama that was asked a moment ago, and has not said yet what two of its models can do": [
        await claude("authenticated"),
        found({}, { ollama: { is: "ollama", models: [{ name: "qwen3:8b" }, { name: "gemma3:4b" }] } }),
        BOX,
      ],
      "Codex is ready, with the models and the efforts that it names itself": await codex({ state: "ready", version: "0.179.0", models: NAMED }),
      "Codex is not signed in": await codex({ state: "not_signed_in", hint: CODEX_HINTS.not_signed_in, version: "0.179.0" }),
      "Codex is not set up for monad": await codex({ state: "not_installed", hint: CODEX_HINTS.not_installed }),
      "Codex is there, and monad does not start it the way the computer is set up": await codex({ state: "not_available", hint: CODEX_HINTS.stopped }),
      "Codex does not start": await codex({ state: "unreachable", hint: CODEX_HINTS.unreachable, version: "0.179.0" }),
      "nothing is known of Codex yet": await codex(CODEX_UNKNOWN),
      "opencode is ready beside Codex, with models of those that somebody is signed in with, and one of them has more": await gated({
        "codex-acp": { state: "ready", version: "0.179.0", models: NAMED },
        "opencode-acp": { state: "ready", version: "2.6.7", models: OF_PROVIDERS, hint: leftOut({ signedIn: [], models: [], haveMore: ["OpenRouter"], mayLack: OF_PLAN }), detail: "for the computer" },
      }),
      "opencode is not signed in with anybody": await opencode({ state: "not_signed_in", hint: OPENCODE_HINTS.not_signed_in, version: "2.6.7" }),
      "opencode is not set up for monad": await opencode({ state: "not_installed", hint: OPENCODE_HINTS.not_installed }),
      "opencode is there, and monad does not start it the way the computer is set up": await opencode({ state: "not_available", hint: OPENCODE_HINTS.stopped }),
      "opencode does not start": await opencode({ state: "unreachable", hint: OPENCODE_HINTS.unreachable, version: "2.6.7" }),
      "nothing is known of opencode yet": await opencode(OPENCODE_UNKNOWN),
    };
    expect(EXAMPLES.map(({ name }) => name).sort()).toEqual(Object.keys(made).sort());

    let list: ReturnType<typeof harnessList> = [];
    const dbPath = join(dir, "monad.db");
    const store = new SessionStore({ dbPath });
    const door = new AppDoor({
      manager: new SessionManager({ store, createBackend: () => Promise.reject(new Error("no session")) }),
      store,
      harnesses: () => list,
      dbPath,
      configPath: join(dir, "app.json"),
      port: 0,
      testMode: false,
      version: "0.0.0-test",
      log: () => {},
    });
    try {
      // Claude's models are those it named when it last started, and none before: the example that has them comes last.
      const modelsOf = ({ answer }: (typeof EXAMPLES)[number]) => answer.backends?.[0]?.models;
      for (const { name, answer } of EXAMPLES.toSorted((a, b) => (modelsOf(a) ? 1 : 0) - (modelsOf(b) ? 1 : 0))) {
        list = harnessList(...(made[name] as Parameters<typeof harnessList>));
        const models = modelsOf({ name, answer });
        if (models !== undefined) {
          store.writing.setCatalog("claude-acp", { models });
        }
        // Strict: a field that is for this computer alone does not pass.
        const { backends = [] } = MachineResponseSchema.parse({ ...answer, backends: JSON.parse(JSON.stringify(door.writing.backends())) });
        expect({ name, backends }).toEqual({ name, backends: answer.backends ?? [] });
        for (const { hint = "", provider, receiver } of backends) {
          expect(hint.split(/\.\s/).length).toBeLessThanOrEqual(2);
          expect([hint, provider?.ask ?? "", receiver?.ask ?? ""].join("\n")).not.toMatch(/[/\\@]|\d{2}/);
        }
      }
      // While the person at the computer is told where and what.
      const details = (name: string) => harnessList(...(made[name] as Parameters<typeof harnessList>)).map(({ detail }) => detail);
      expect(details("Claude is not installed, and providers.json cannot be used")).toEqual([missing.message, `${file} is not valid JSON`]);
      expect(details("Claude is ready, and monad's own loop has no model")).toEqual([undefined, expect.stringContaining("monad model add <name> --url <address>")]);
      expect(details("a model without its key and a name that is none, beside a model that works")).toEqual([
        undefined,
        undefined,
        expect.stringMatching(/^openai\/gpt-x cannot run: native:openai needs an API key/),
        expect.stringContaining(`1 of the names under "models" in ${file}`),
      ]);
    } finally {
      await door.close();
      store.close();
    }
  });

  test("the shared examples of a session's options are what monadd answers, with a model that the settings do not name", async () => {
    const [home, app] = [join(dir, "home"), join(dir, "app")];
    for (const folder of [home, join(app, ".git")]) {
      mkdirSync(folder, { recursive: true });
    }
    const settings = {
      providers: { anthropic: { apiKey: "sk-test-0123456789-one" }, pc: { baseURL: "http://192.0.2.7:11434/v1" } },
      models: { "anthropic/claude-x": {}, "pc/qwen3:8b": {} },
    };
    writeFileSync(join(home, "providers.json"), JSON.stringify(settings), { mode: 0o600 });
    const env = { MONAD_HOME: home };
    const dbPath = join(home, "monad.db");
    const store = new SessionStore({ dbPath });
    const backend = { prompt: () => Promise.reject(new Error("no turn")), cancel: async () => {}, close: async () => {} };
    const manager = new SessionManager({ store, env, idleEndMs: 0, receiverOf: (id) => receiverOf(id, env, BOX), createBackend: async () => backend });
    const door = new AppDoor({
      manager,
      store,
      env,
      harnesses: () => harnessList({ state: "unknown" }, nativeSetup(env), BOX),
      unlisted: (ids) => unlisted(ids, env, BOX),
      dbPath,
      configPath: join(home, "app.json"),
      port: 0,
      testMode: false,
      version: "0.0.0-test",
      log: () => {},
    });
    try {
      door.projects.add(app);
      // Begun at the computer, where any model of a server can be named.
      const { id } = await manager.create({ cwd: app, backend: "native:pc/unnamed" });
      const answer = () => {
        const options = door.writing.sessionOptions(id, { id: "a phone" } as Parameters<typeof door.writing.sessionOptions>[1]);
        return SessionOptionsSchema.parse(JSON.parse(JSON.stringify(options.ok && options.value)));
      };
      const [before, after] = OPTIONS;
      expect(OPTIONS).toHaveLength(2);
      expect<unknown>({ ...before, answer: answer() }).toEqual(before);
      const to = "native:anthropic/claude-x";
      manager.setOptions(id, { backend: to }, { kind: "device", deviceId: "a phone", name: "Phone" }, receiverOf(to, env, BOX));
      expect<unknown>({ ...after, answer: answer() }).toEqual(after);
    } finally {
      await door.close();
      await manager.shutdown();
      store.close();
    }
  });

  async function unreachableServer(): Promise<HarnessLook> {
    const harnesses = new Harnesses({ ...NONE_GATED, lookAtClaude: () => claude("authenticated"), native: () => LOCAL, isListening: async () => false, ...NO_SERVERS });
    const [, loop] = await looked(harnesses);
    expect(loop?.detail).toBe(`nothing listens at ${localServer}, the base URL in providers.json`);
    return { state: loop?.state ?? "unknown", hint: loop?.hint, detail: loop?.detail };
  }
});

describe("who gets a chat, in the words that a person agrees to", () => {
  const rest = "gets this whole chat: your messages, the answers, and what the tools read and wrote, files included.";
  const again = "The whole chat is sent again with every message, often several times for one.";
  const said = (place: Partial<ProviderPlace>) => {
    const whole = { baseURL: "https://models.example/v1", here: false, paid: false, keyed: false, ...place } as ProviderPlace;
    const native = { models: [{ id: `native:${whole.id}/m`, model: "m" }], providers: [whole] };
    const { mark: _mark, ...provider } = harnessList({ state: "ready" }, native, { machine: "Mac mini", secret: "" })[1]?.provider ?? { mark: "" };
    return provider as Partial<ModelProvider>;
  };

  test("the company's name stands there only for its own address", () => {
    const paid = { paid: true, keyed: true };
    const price = `You pay by use, with the API key on Mac mini. ${again}`;
    for (const [id, name] of [["anthropic", "Anthropic"], ["openai", "OpenAI"]] as const) {
      expect(said({ id, company: name, ...paid })).toEqual({ id, name, here: false, paid: true, ask: `${name} ${rest} ${price}` });
    }
    expect(said({ id: "openrouter", company: "OpenRouter", ...paid })?.ask).toBe(
      `OpenRouter gets this whole chat and passes it on to whoever runs the model: your messages, the answers, and what the tools read and wrote, files included. ${price}`,
    );
    for (const id of ["anthropic", "openai", "openrouter"]) {
      for (const here of [true, false]) {
        expect(said({ id, here, ...paid })).toEqual({ id, name: id, here, paid: true, ask: `The server that is set up on Mac mini under the name ${id} ${rest} ${price}` });
      }
    }
  });

  test("one's own servers, and what is known of the price", () => {
    expect(said({ id: "openai-compatible", here: true })?.ask).toBe(
      `The model server that is set up in monad's settings on Mac mini ${rest} No price is known for it.`,
    );
    expect(said({ id: "pc" })?.ask).toBe(`The server pc, on another computer, ${rest} No price is known for it.`);
    expect(said({ id: "studio", here: true })?.ask).toBe(`The server studio, on Mac mini, ${rest} No price is known for it.`);
    // Ollama's own name is one of these, whether the file names its address or not.
    for (const here of [true, false]) {
      expect(said({ id: "ollama", here })).toMatchObject({ name: "ollama", here, paid: false, ask: `The server ollama, on ${here ? "Mac mini" : "another computer"}, ${rest} No price is known for it.` });
    }
    // The entry says that it is paid, and has no key.
    expect(said({ id: "pc", paid: true })?.ask).toBe(`The server pc, on another computer, ${rest} You pay by use. ${again}`);
  });
});

test("whom the engine is told of: the sentence of the list with a mark, and nobody where an id leads nowhere now", async () => {
  const home = mkdtempSync(join(tmpdir(), "monad-receiver-"));
  try {
    const env = { MONAD_HOME: home };
    const write = (text: string) => writeFileSync(join(home, "providers.json"), text, { mode: 0o600 });
    const at = (backend: string, secret = "one") => receiverOf(backend, env, { machine: "Mac mini", secret });
    // A company has an address without a file; whether there is a key is for the list to say. That address is public, so
    // its mark is a word, the same one for every monadd, and no server that the file names has it.
    expect(at("native:anthropic/m")).toEqual({ mark: COMPANY_MARK, ask: expect.stringMatching(/^Anthropic gets this whole chat: /) });
    expect(at("native:anthropic/m", "two")?.mark).toBe(COMPANY_MARK);
    write(JSON.stringify({ providers: { anthropic: { baseURL: "https://api.anthropic.com/v1/" }, openai: { baseURL: "https://api.anthropic.com/v1" }, pc: { baseURL: "https://api.anthropic.com/v1" } } }));
    expect(at("native:anthropic/m")?.mark).toBe(COMPANY_MARK);
    expect([at("native:openai/m")?.mark, at("native:pc/m")?.mark]).toEqual(Array(2).fill(expect.stringMatching(/^[0-9a-f]{16}$/)));
    // Nor has Ollama, which has an address without a file too: a fixed mark that looks like that of any server of the owner's.
    expect(at("native:ollama/m")).toEqual({ mark: OLLAMA_MARK, ask: expect.stringMatching(/^The server ollama, on Mac mini, gets this whole chat: /) });
    expect(at("native:ollama/m", "two")?.mark).toMatch(/^[0-9a-f]{16}$/);
    write(JSON.stringify({ providers: { pc: { baseURL: "http://192.0.2.7:11434/v1", apiKey: "sk-test-0123456789" } }, models: { "pc/m": {} } }));
    const { mark, ask } = at("native:pc/m") ?? {};
    expect(mark).toMatch(/^[0-9a-f]{16}$/);
    expect(ask).toStartWith("The server pc, on another computer, gets this whole chat: ");
    // The list says the same, so a person can agree to it. Another monadd's mark is another one, so nobody who sees it can
    // tell by trying which address it stands for.
    const [, model] = harnessList({ state: "ready" }, nativeSetup(env), { machine: "Mac mini", secret: "one" });
    expect(model?.provider).toMatchObject({ mark: mark as string, ask: ask as string });
    expect(at("native:pc/m", "two")).toEqual({ mark: expect.not.stringContaining(mark as string), ask: ask as string });
    // Another model and another key are the same server.
    write(JSON.stringify({ providers: { pc: { baseURL: "http://192.0.2.7:11434/v1/", apiKey: "sk-test-9876543210" } } }));
    expect(at("native:pc/other")?.mark).toBe(mark as string);
    expect(["native:nowhere/m", "native:pc", "claude-acp", "native:openai-compatible/m@http://127.0.0.1:9/v1"].map((id) => at(id))).toEqual([undefined, undefined, undefined, undefined]);
    write("{");
    expect([at("native:pc/m"), at("native:anthropic/m")]).toEqual([undefined, undefined]);
  } finally {
    await removeDir(home);
  }
});

describe("what was seen is kept", () => {
  const START = new Date("2026-12-22T09:00:00Z").getTime();
  const now = (seconds: number) => setSystemTime(new Date(START + seconds * 1000));
  beforeEach(() => {
    now(0);
  });
  afterEach(() => {
    setSystemTime();
  });

  test("a request is answered at once with what is known, and one look runs at a time", async () => {
    const { look, begun, end } = looks();
    const harnesses = new Harnesses({ ...NONE_GATED, lookAtClaude: look, native: () => NONE, isListening: async () => true, ...NO_SERVERS });
    expect([states(harnesses), states(harnesses)]).toEqual([
      ["unknown", "not_installed"],
      ["unknown", "not_installed"],
    ]);
    expect(begun()).toBe(1);
    await end({ state: "ready", version: "1" });
    expect(harnesses.list(BOX)[0]).toMatchObject({ id: "claude-acp", state: "ready", version: "1" });
    // Good news holds for five minutes, and the old answer stands until the new one is there.
    now(299);
    expect([states(harnesses)[0], begun()]).toEqual(["ready", 1]);
    now(300);
    expect([states(harnesses)[0], begun()]).toEqual(["ready", 2]);
    await end({ state: "not_signed_in" });
    expect(states(harnesses)[0]).toBe("not_signed_in");
    // What is wrong for half a minute: somebody may be putting it right.
    now(329);
    expect([states(harnesses)[0], begun()]).toEqual(["not_signed_in", 2]);
    now(330);
    expect([states(harnesses)[0], begun()]).toEqual(["not_signed_in", 3]);
    // One that said nothing is not asked again so soon: it may hang each time.
    await end({ state: "unknown" });
    now(629);
    expect([states(harnesses)[0], begun()]).toEqual(["unknown", 3]);
    now(630);
    expect([states(harnesses)[0], begun()]).toEqual(["unknown", 4]);
  });

  test("who gets a message is said with the company's name only while the look counts: somebody can have signed in elsewhere since", async () => {
    const { look, begun, end } = looks();
    const harnesses = new Harnesses({ ...NONE_GATED, lookAtClaude: look, native: () => NONE, isListening: async () => true, ...NO_SERVERS });
    const says = () => harnesses.list(BOX)[0];
    says();
    await end({ state: "ready", version: "1" });
    now(299);
    expect(says()?.receiver?.name).toBe("Anthropic");
    // A phone that comes after a week. It hears no name, and the look that its list began has the answer for the next one.
    now(7 * 86_400);
    expect([says()?.state, says()?.receiver, begun()]).toEqual(["ready", undefined, 2]);
    await end({ state: "ready", version: "1", elsewhere: true });
    expect(says()?.receiver).toEqual({ ask: expect.stringContaining("may talk to another address") });
    // That one promises nothing, so it stays until the new look has ended.
    now(14 * 86_400);
    expect([says()?.receiver?.ask, begun()]).toEqual([expect.stringContaining("may talk to another address"), 3]);
    await end({ state: "ready", version: "1" });
    expect(says()?.receiver?.name).toBe("Anthropic");
  });

  test("the computer's own person gets a new look, which phones see too", async () => {
    const { look, begun, end } = looks();
    const harnesses = new Harnesses({ ...NONE_GATED, lookAtClaude: look, native: () => NONE, isListening: async () => true, ...NO_SERVERS });
    harnesses.list(BOX);
    await end({ state: "not_signed_in" });
    const looking = harnesses.look(BOX);
    expect(begun()).toBe(2);
    await end({ state: "ready" });
    expect((await looking)[0]?.state).toBe("ready");
    expect(states(harnesses)[0]).toBe("ready");
    expect(begun()).toBe(2);
  });

  test("only the models of the server on this computer hang on it, and another address is another server", async () => {
    let native: NativeSetup = { models: [QWEN, GPT], providers: [at(localServer), OPENAI] };
    const listening = new Set<string>();
    const asked: string[] = [];
    const harnesses = new Harnesses({
      ...NONE_GATED,
      lookAtClaude: async () => ({ state: "ready" }),
      native: () => native,
      isListening: async (baseURL) => {
        asked.push(baseURL);
        return listening.has(baseURL);
      },
      ...NO_SERVERS,
    });
    expect(states(harnesses)).toEqual(["unknown", "unknown", "ready"]);
    await Bun.sleep(0);
    listening.add(localServer);
    expect(states(harnesses)).toEqual(["ready", "unreachable", "ready"]);
    // It was started: seen at the next look, which that list began.
    await Bun.sleep(0);
    expect(states(harnesses)).toEqual(["ready", "ready", "ready"]);
    const other = "http://localhost:1234/v1";
    native = { models: [QWEN], providers: [at(other)] };
    expect(states(harnesses)).toEqual(["ready", "unknown"]);
    // One on another computer is never asked, and none without a model for it.
    native = { models: [QWEN], providers: [at("http://192.0.2.7:8080/v1", false)] };
    expect(states(harnesses)).toEqual(["ready", "ready"]);
    native = { models: [], unready: [{ provider: "openai-compatible", wrong: { hint: "", detail: "" } }], providers: [at(localServer)] };
    expect(states(harnesses)).toEqual(["ready", "not_installed"]);
    expect(asked).toEqual([localServer, localServer, other]);
  });

  test("every server on this computer has a look of its own, and names itself where it does not answer", async () => {
    const studio = { ...at("http://127.0.0.1:1234/v1"), id: "studio" };
    // Two names for one server are one look.
    const twin = { ...studio, id: "twin" };
    const ollama: ProviderPlace = { ...at("http://127.0.0.1:11434/"), id: "ollama", builtIn: true };
    const models = [QWEN, ...["studio", "twin", "ollama"].map((name) => ({ id: `native:${name}/llama`, model: "llama" }))];
    const asked: string[] = [];
    const harnesses = new Harnesses({
      ...NONE_GATED,
      lookAtClaude: async () => ({ state: "ready" }),
      native: () => ({ models, providers: [at(localServer), studio, twin, ollama] }),
      isListening: async (baseURL) => {
        asked.push(baseURL);
        return baseURL === localServer;
      },
      ...NO_SERVERS,
    });
    const list = await looked(harnesses);
    expect(list.map(({ state }) => state)).toEqual(["ready", "ready", "unreachable", "unreachable", "unreachable"]);
    const hint = (name: string) => `The server ${name} on the computer does not answer. Start it there.`;
    expect(list.slice(2).map(({ hint, detail }) => [hint, detail])).toEqual([
      ...["studio", "twin"].map((name) => [hint(name), `nothing listens at http://127.0.0.1:1234/v1, the base URL of ${name} in providers.json`]),
      [hint("ollama"), "nothing listens at http://127.0.0.1:11434/, where Ollama is unless providers.json has another address for it"],
    ]);
    // The list begins another look where nobody was.
    expect(asked.slice(0, 3).sort()).toEqual(["http://127.0.0.1:11434/", "http://127.0.0.1:1234/v1", localServer]);
    expect(states(harnesses)).toEqual(["ready", "ready", "unreachable", "unreachable", "unreachable"]);
    expect(asked.filter((baseURL) => baseURL === localServer)).toHaveLength(1);
  });

  describe.each([
    { kind: "codex-acp", name: "Codex", harness: "codex", other: "opencode-acp", readsUnasked: false, seesPictures: true },
    { kind: "opencode-acp", name: "opencode", harness: "opencode", other: "codex-acp", readsUnasked: true, seesPictures: undefined },
  ] as const)("$name", ({ kind, name, harness, other, readsUnasked, seesPictures }) => {
    const entry = { id: kind, name, harness: { id: harness, name }, modes: ["interactive" as const], readsUnasked, seesPictures };
    /** What it has only while it is ready: of opencode the chosen model says it. */
    const ready = { ...entry, state: "ready" as const, version: "1", receiver: kind === "codex-acp" ? { name: "OpenAI", ask: expect.any(String) } : undefined };
    const detail = "something is in /a/folder";
    const models = [{ id: "gpt-9", name: "9", efforts: ["low"] }];
    const set = (look: GatedOptions["look"], isHere = true) =>
      new Harnesses({ ...NO_SERVERS, lookAtClaude: () => claude("authenticated"), gated: { ...NONE_GATED.gated, [kind]: { look, isHere } }, native: () => LOCAL, isListening: async () => true });
    /** Its entry for the computer. */
    const lookedAt = async (harnesses: Harnesses) => (await harnesses.look(BOX)).find(({ id }) => id === kind);

    test("is right after Claude in both lists, for the computer with the reason and for a phone in a state that it knows", async () => {
      const harnesses = set(async () => ({ state: "not_available", hint: "Ask the computer.", detail, version: "1" }));
      const list = await harnesses.look(BOX);
      expect(list.map(({ id }) => id)).toEqual(["claude-acp", "codex-acp", "opencode-acp", QWEN.id]);
      expect(list.find(({ id }) => id === kind)).toEqual({ ...entry, state: "not_available", hint: "Ask the computer.", detail, version: "1" });
      expect(harnesses.list(BOX).map(({ id }) => id)).toEqual(["claude-acp", kind, QWEN.id]);
      expect(harnesses.list(BOX)[1]).toEqual({ ...entry, state: "not_installed", hint: "Ask the computer.", detail, version: "1" });
    });

    test("where it is not available at all no phone hears of it, and none has it looked at", async () => {
      let looks = 0;
      const harnesses = set(async () => {
        looks += 1;
        return { state: "not_available", detail };
      }, false);
      expect([harnesses.list(BOX).map(({ id }) => id), looks]).toEqual([["claude-acp", QWEN.id], 0]);
      expect(await lookedAt(harnesses)).toEqual({ ...entry, state: "not_available", detail });
      expect(harnesses.list(BOX).map(({ id }) => id)).toEqual(["claude-acp", QWEN.id]);
    });

    test("no phone waits for it: before the first look its entry says so, and then it has its models, which the computer's list leaves out", async () => {
      const { look, begun, end } = looks();
      const hint = "There are more models than these.";
      const harnesses = set(async () => ({ ...(await look()), models, hint }));
      await harnesses.catchUp();
      expect(harnesses.list(BOX)[1]).toEqual({ ...entry, state: "unknown", hint: `monad does not know yet how ${name} stands. Open the list again in a moment.` });
      harnesses.list(BOX);
      expect(begun()).toBe(1);
      await end({ state: "ready", version: "1" });
      expect(harnesses.list(BOX)[1]).toEqual({ ...ready, models, hint });
      const looking = lookedAt(harnesses);
      await end({ state: "ready", version: "1" });
      expect(await looking).toEqual(ready);
    });

    test("a start waits for a look that begins with it, and the start of anything else has it left alone", async () => {
      const { look, begun, end } = looks();
      const harnesses = set(look);
      harnesses.list(BOX);
      await end({ state: "not_signed_in" });
      await harnesses.lookFor("claude-acp");
      await harnesses.lookFor(other);
      expect(begun()).toBe(1);
      const looking = harnesses.lookFor(kind).then(() => harnesses.list(BOX)[1]?.state);
      await Bun.sleep(0);
      expect(begun()).toBe(2);
      await end({ state: "ready" });
      expect(await looking).toBe("ready");
      expect(begun()).toBe(2);
    });

    test("the person at the computer is told why no session begins, with what is only for them, and of another backend nothing", async () => {
      const why = (look: Awaited<ReturnType<GatedOptions["look"]>>, isHere?: boolean) => set(async () => look, isHere).whyNotReady(kind);
      expect(await why({ state: "ready", hint: "There are more models.", detail })).toBeUndefined();
      expect(await why({ state: "not_signed_in", hint: "Sign in." })).toBe("Sign in.");
      expect(await why({ state: "not_installed", hint: "Ask the computer.", detail: "Set it up with: bun" })).toBe(`${name}: Set it up with: bun`);
      expect(await why({ state: "not_available", hint: "Ask the computer.", detail }, false)).toBe(detail);
      let looks = 0;
      const harnesses = set(async () => ({ state: ++looks > 0 ? "not_signed_in" : "ready" }));
      expect([await harnesses.whyNotReady("claude-acp"), await harnesses.whyNotReady(QWEN.id), looks]).toEqual([undefined, undefined, 0]);
    });

    test("a look that began before the start is not enough for it: somebody can have signed in since", async () => {
      const { look, begun, end } = looks();
      const harnesses = set(look);
      harnesses.list(BOX);
      const looking = harnesses.lookFor(kind).then(() => harnesses.list(BOX)[1]?.state);
      await end({ state: "not_signed_in" });
      await Bun.sleep(0);
      expect(begun()).toBe(2);
      await end({ state: "ready" });
      expect(await looking).toBe("ready");
    });

    test("a start does not go by what was seen before where the look takes too long: it hangs, and would in a session", async () => {
      const { look, end } = looks();
      const harnesses = set(look);
      harnesses.list(BOX);
      await end({ state: "ready" });
      const { promise: waited, resolve } = Promise.withResolvers<void>();
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms: number) => {
        expect(ms).toBe(20_000);
        void waited.then(done);
      }) as unknown as typeof setTimeout);
      const looking = harnesses.lookFor(kind);
      timer.mockRestore();
      expect(harnesses.list(BOX)[1]?.state).toBe("ready");
      resolve();
      await looking;
      expect(harnesses.list(BOX)[1]).toEqual({ ...entry, state: "unreachable", hint: `${name} does not start. For the reason run on the computer: monad harness` });
      // It ends all the same, and what it says counts.
      await end({ state: "ready" });
      expect(harnesses.list(BOX)[1]?.state).toBe("ready");
    });

    test("a look goes by what another one saw before, but not at the computer, and not where a session did not start since", async () => {
      const { look, end } = looks();
      const again: boolean[] = [];
      const harnesses = set((_signal, more) => {
        again.push(more);
        return look();
      });
      harnesses.list(BOX);
      harnesses.sessionFailed(other); // Its own next look is another one.
      harnesses.sessionFailed(kind); // One is under way, which may have seen too early what is wrong now.
      expect(again).toEqual([false]);
      await end({ state: "ready" });
      await Bun.sleep(0);
      expect(again).toEqual([false, true]);
      await end({ state: "ready" });
      const started = harnesses.lookFor(kind);
      await end({ state: "ready" });
      await started;
      const looking = harnesses.look(BOX);
      await end({ state: "ready" });
      await looking;
      expect(again).toEqual([false, true, false, true]);
    });
  });

  test("the end of monadd ends the look, and waits until its program is gone", async () => {
    let [begun, ended] = [0, 0];
    const slow = (signal: AbortSignal) =>
      new Promise<HarnessLook>((resolve) => {
        begun += 1;
        signal.addEventListener("abort", async () => {
          await Bun.sleep(20);
          ended += 1;
          resolve({ state: "unknown" });
        });
      });
    const harnesses = new Harnesses({ ...NO_SERVERS, lookAtClaude: slow, gated: { "codex-acp": { look: slow, isHere: true }, "opencode-acp": { look: slow, isHere: true } }, native: () => NONE, isListening: async () => true });
    void harnesses.look(BOX);
    await harnesses.close();
    expect(ended).toBe(3);
    harnesses.sessionFailed("codex-acp"); // A session that was starting is ended too, and nobody would wait for this look.
    harnesses.sessionFailed("opencode-acp");
    expect(begun).toBe(3);
  });
});

describe("servers that are asked for their models", () => {
  let home: string;
  let ollama: ReturnType<typeof startFakeOllama>;
  let used: ReturnType<HarnessesOptions["used"]>;
  let harnesses: Harnesses;
  const START = Date.now();
  const now = (seconds: number) => setSystemTime(new Date(START + seconds * 1000));
  /** How many looks at servers there were, by address. */
  let looks: string[];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "monad-found-"));
    ollama = startFakeOllama();
    used = { backends: [], providers: [] };
    looks = [];
    harnesses = asking({ MONAD_HOME: home, MONAD_OLLAMA_PORT: ollama.port });
    now(0);
  });
  afterEach(async () => {
    setSystemTime();
    await harnesses.close();
    ollama.stop();
    await removeDir(home);
  });
  const asking = (env: Record<string, string>) =>
    new Harnesses({
      ...NONE_GATED,
      lookAtClaude: async () => ({ state: "ready" }),
      otherAddress: () => undefined,
      native: (found) => nativeSetup(env, [], found),
      isListening: async (baseURL) => {
        looks.push(`knock ${new URL(baseURL).port}`);
        return await isListening(baseURL);
      },
      lookAtServer: (baseURL) => {
        const look = lookAtServer(baseURL);
        return (stop) => {
          looks.push(new URL(baseURL).port);
          return look(stop);
        };
      },
      used: () => used,
    });
  const write = (config: object) => writeFileSync(join(home, "providers.json"), JSON.stringify(config), { mode: 0o600 });
  type Entry = ReturnType<Harnesses["list"]>[number];
  /** The list but for Claude, as "id state: hint". */
  const said = (list: Entry[]) => list.slice(1).map(({ id, state, hint }) => `${id.replace("native:", "")} ${state}${hint === undefined ? "" : `: ${hint}`}`);
  const caughtUp = async () => {
    await harnesses.catchUp();
    return said(harnesses.list(BOX));
  };
  const QWEN3 = { "qwen3:8b": { context: 40_960 } };
  const OFF = "The server ollama on the computer does not answer. Start it there.";
  /** Until a list that began a look has what came of it. */
  async function until(expected: string[]) {
    for (const start = performance.now(); JSON.stringify(said(harnesses.list(BOX))) !== JSON.stringify(expected); await Bun.sleep(5)) {
      if (performance.now() - start > 10_000) {
        expect(said(harnesses.list(BOX))).toEqual(expected);
        return;
      }
    }
  }

  test("a model that is fetched or removed is there or gone with the next look, with nothing in the file", async () => {
    // Before anything is known nothing is said, and nobody waits.
    expect(said(harnesses.list(BOX))).toEqual([]);
    await until(["ollama/qwen3:8b ready"]);
    const [, entry] = harnesses.list(BOX);
    expect(entry).toMatchObject({ name: "qwen3:8b", models: [{ id: "qwen3:8b", name: "qwen3:8b" }], provider: { id: "ollama", name: "ollama", here: true, paid: false, mark: OLLAMA_MARK } });
    ollama.state.models = { ...ollama.state.models, small: { context: 8192 } };
    now(14);
    expect(await caughtUp()).toEqual(["ollama/qwen3:8b ready"]);
    now(15);
    expect(await caughtUp()).toEqual(["ollama/qwen3:8b ready", "ollama/small ready"]);
    expect(harnesses.list(BOX)[2]?.models).toEqual([{ id: "small", name: "small", description: "Holds little text. Good for short tasks." }]);
    ollama.state.models = { small: { context: 8192 } };
    now(30);
    expect(await caughtUp()).toEqual(["ollama/small ready"]);
    expect(ollama.chats()).toEqual([]);
  });

  test("the file's model is there once and with its settings, whichever way its name is written", async () => {
    ollama.state.models = { "Qwen3:latest": { context: 40_960 }, "other:1b": { context: 40_960 } };
    write({ models: { "ollama/qwen3": { contextWindow: 8192 }, "ollama/gone": {} } });
    expect(await caughtUp()).toEqual([
      "ollama/qwen3 ready",
      "ollama/gone not_installed: ollama does not have this model. On the computer run: monad harness",
      "ollama/other:1b ready",
    ]);
    const [, qwen, gone] = harnesses.list(BOX);
    expect(qwen?.models?.[0]?.description).toBe("Holds little text. Good for short tasks.");
    expect(gone?.detail).toBe(`the Ollama at ${ollama.url} has no gone; get it there with: ollama pull gone`);
  });

  test("what monad cannot work with is one entry that nobody can choose, with the number and the reason", async () => {
    const remote = "https://ollama.com:443";
    const talks = { context: 4096, capabilities: ["completion"] };
    ollama.state.models = { ...QWEN3, a: talks, b: talks, "c:cloud": { context: 4096, remote }, embed: { context: 512, capabilities: ["embedding"] }, "me@example": talks };
    expect(await caughtUp()).toEqual([
      "ollama/qwen3:8b ready",
      "ollama/a ready",
      "ollama/b ready",
      "ollama not_installed: monad leaves out 2 models of ollama: 1 runs at another company, 1 has a name that monad does not repeat.",
    ]);
    const entry = harnesses.list(BOX).at(-1);
    expect([entry?.models, entry?.detail]).toEqual([undefined, `at ${ollama.url}: c:cloud runs at another company; 1 has a name that monad does not repeat`]);
    // One that the file names has an entry of its own, with the reason.
    ollama.state.models = { ...ollama.state.models, "d:latest": talks };
    write({ models: { "ollama/a": {}, "ollama/b": {}, "ollama/c:cloud": {}, "ollama/embed": {}, "ollama/d": {} } });
    now(15);
    const why = (what: string) => `not_installed: This model of ollama ${what}, so monad cannot work with it.`;
    expect(await caughtUp()).toEqual([
      "ollama/a ready",
      "ollama/b ready",
      `ollama/c:cloud ${why("runs at another company")}`,
      `ollama/embed ${why("is not for a chat")}`,
      "ollama/d ready",
      "ollama/qwen3:8b ready",
      "ollama not_installed: monad leaves out 1 model of ollama: 1 has a name that monad does not repeat.",
    ]);
  });

  test("an Ollama without a model for monad says what to do", async () => {
    const hint = "ollama has no model that monad can work with. On the computer run: ollama pull qwen3:8b";
    for (const [index, models] of [{}, { embed: { context: 512, capabilities: ["embedding"] } }, { "a:cloud": { context: 4096, remote: "https://ollama.com:443" } }].entries()) {
      ollama.state.models = models as typeof ollama.state.models;
      now(15 * index);
      expect(await caughtUp()).toEqual([`ollama not_installed: ${hint}`]);
    }
    const get = ". Get one there that monad can work with: ollama pull qwen3:8b";
    expect(harnesses.list(BOX)[1]?.detail).toBe(`at ${ollama.url}: a:cloud runs at another company${get}`);
    const place = { id: "ollama", baseURL: ollama.url, here: true, paid: false, keyed: false };
    const detail = (models: Extract<ServerLook, { models: unknown }>["models"]) =>
      harnessList({ state: "ready" }, { models: [], servers: [{ provider: "ollama", look: { is: "ollama", models } }], providers: [place] }, BOX)[1]?.detail;
    expect(detail([])).toBe(`the Ollama at ${ollama.url} has no model yet${get}`);
    expect(detail([{ name: "embed", fits: "no-chat" }])).toBe(`the Ollama at ${ollama.url} has no model for a chat${get}`);
  });

  test("a server that has not said yet what its models can do is one to ask again, and has no broken model and none too few", async () => {
    ollama.state.silent = ["/api/show"];
    const unsaid = "Open the list again in a moment.";
    expect(said(await looked(harnesses))).toEqual([`ollama unknown: ollama has not said yet what 1 of its models can do. ${unsaid}`]);
    const place = { id: "pc", baseURL: "http://192.0.2.7:11434/v1", here: false, paid: false, keyed: false };
    const list = (look: ServerLook, model?: string) =>
      harnessList({ state: "ready" }, { models: model === undefined ? [] : [{ id: `native:pc/${model}`, model }], servers: [{ provider: "pc", look }], providers: [place] }, BOX);
    expect(said(list({ is: "ollama", models: [{ name: "one" }, { name: "two" }, { name: "a", fits: "no-tools" }] }))).toEqual([`pc unknown: pc has not said yet what 2 of its models can do. ${unsaid}`]);
    const some = list({ is: "ollama", models: [{ name: "qwen3:8b", fits: "yes" }, { name: "one" }] }, "qwen3:8b");
    expect(said(some)).toEqual(["pc/qwen3:8b ready", `pc unknown: pc has not said yet what 1 of its models can do. ${unsaid}`]);
    expect([some[2]?.models, some[2]?.detail]).toEqual([undefined, "the Ollama at http://192.0.2.7:11434/v1 has not said yet what these models can do: one. Run this again in a moment"]);
  });

  test("a list that is too long is cut, and a model of the file is not called gone because of it", () => {
    const place = { id: "pc", baseURL: "http://192.0.2.7:11434/v1", here: false, paid: false, keyed: false };
    const look: ServerLook = { is: "ollama", models: [{ name: "a", fits: "yes" }], more: 5 };
    const list = harnessList({ state: "ready" }, { models: [{ id: "native:pc/a", model: "a" }, { id: "native:pc/mine", model: "mine" }], servers: [{ provider: "pc", look }], providers: [place] }, BOX);
    expect(said(list)).toEqual(["pc/a ready", "pc/mine ready", "pc not_installed: monad leaves out 5 models of pc: 5 are beyond the first 200."]);
  });

  test("one that is too old, or that another program stands for, is no server for a chat, and only one that somebody uses is spoken of", async () => {
    ollama.state.version = "0.11.4";
    expect(await caughtUp()).toEqual(["ollama not_installed: ollama is too old for monad. Update Ollama there to 0.12.6 or later."]);
    ollama.state.version = "a stranger's";
    now(15);
    harnesses.list(BOX);
    await until(["native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"]);
    used = { backends: ["native:ollama/qwen3:8b"], providers: ["ollama"] };
    expect(said(harnesses.list(BOX))).toEqual(["ollama/qwen3:8b unreachable: Another program answers in the place of ollama. Check it on the computer."]);
  });

  test("a server that stops keeps the models of the chats that are not closed, or at least its name, with the reason", async () => {
    expect(await caughtUp()).toEqual(["ollama/qwen3:8b ready"]);
    ollama.stop();
    now(15);
    await harnesses.catchUp();
    await until(["native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"]);
    // A chat is on it, one was and can go back, and a key or an address in a stored id is not read out.
    used = { backends: ["native:ollama/qwen3:8b", "native:ollama/sk-0123456789abcdef0123", "native:pc/other"], providers: ["ollama", "pc"] };
    expect(said(harnesses.list(BOX))).toEqual([`ollama/qwen3:8b unreachable: ${OFF}`]);
    expect(harnesses.list(BOX)[1]).toMatchObject({ models: [{ id: "qwen3:8b" }], detail: `nothing listens at ${ollama.url}, where Ollama is unless providers.json has another address for it` });
    used = { backends: ["native:anthropic/claude-x"], providers: ["ollama"] };
    expect(said(harnesses.list(BOX))).toEqual([`ollama unreachable: ${OFF}`]);
    expect(harnesses.list(BOX)[1]?.models).toBeUndefined();
    // It is off with a model that the file names: that one was always there.
    write({ models: { "ollama/mine": {} } });
    expect(said(harnesses.list(BOX))).toEqual([`ollama/mine unreachable: ${OFF}`]);
  });

  test("the owner's other computer is found under its name, which stays with the reason when it is asleep", async () => {
    const pc = startFakeOllama({ models: QWEN3 });
    write({ providers: { pc: { baseURL: `${pc.url}v1` } } });
    ollama.stop();
    expect(await caughtUp()).toEqual(["pc/qwen3:8b ready"]);
    expect(harnesses.list(BOX)[1]?.provider).toMatchObject({ id: "pc", mark: expect.stringMatching(/^[0-9a-f]{16}$/) });
    pc.stop();
    now(15);
    await until(["pc unreachable: The server pc on the computer does not answer. Start it there."]);
    // One that is no Ollama has the models that the file names, as before.
    const llama = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no", { status: 404 }) });
    write({ providers: { pc: { baseURL: `http://127.0.0.1:${llama.port}/v1` } }, models: { "pc/local": {} } });
    expect(await caughtUp()).toEqual(["pc/local ready"]);
    write({ providers: { pc: { baseURL: `http://127.0.0.1:${llama.port}/v1` } } });
    expect(await caughtUp()).toEqual(["pc not_installed: monad finds no models of pc by itself. On the computer run: monad model add pc"]);
    // A chat on a model that nobody names has it in its own options, not here.
    used = { backends: ["native:pc/other"], providers: ["pc"] };
    expect(await caughtUp()).toEqual(["pc not_installed: monad finds no models of pc by itself. On the computer run: monad model add pc"]);
    // What was seen at an address is forgotten with the address.
    used = { backends: [], providers: [] };
    write({});
    expect(await caughtUp()).toEqual(["native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"]);
    const before = looks.length;
    write({ providers: { pc: { baseURL: `http://127.0.0.1:${llama.port}/v1` } } });
    expect([said(harnesses.list(BOX)), looks.length]).toEqual([[], before + 1]);
    await llama.stop(true);
  });

  test("elsewhere it may be asleep, and that is what the reason says", () => {
    const place = { id: "pc", baseURL: "http://192.0.2.7:11434/v1", here: false, paid: false, keyed: false };
    const list = (look: ServerLook | undefined, models = [{ id: "native:pc/m", model: "m" }]) => harnessList({ state: "ready" }, { models, servers: [{ provider: "pc", look }], providers: [place] }, BOX);
    expect(said(list({ is: "off" }))).toEqual(["pc/m unreachable: pc does not answer. It may be off or asleep."]);
    const silent = list({ is: "silent" }, []);
    expect(said(silent)).toEqual(["pc unreachable: pc takes the connection but does not answer. It may be busy with another chat."]);
    expect(silent[1]?.detail).toBe("there is no answer in time at http://192.0.2.7:11434/v1, the base URL of pc in providers.json");
    expect(list({ is: "off" })[1]?.detail).toBe("nothing listens at http://192.0.2.7:11434/v1, the base URL of pc in providers.json");
    expect(said(list({ is: "ollama", models: [] }, []))).toEqual(["pc not_installed: pc has no model that monad can work with. On that computer run: ollama pull qwen3:8b"]);
    expect([said(list(undefined)), said(list(undefined, []))]).toEqual([["pc/m unknown"], []]);
  });

  test("a model with the tag of Ollama's own company is none for a chat, whoever passes it on, but where a company's own address has it", async () => {
    const key = { apiKey: "sk-0123456789abcdef" };
    write({
      providers: { "openai-compatible": { baseURL: "http://127.0.0.1:1/v1" }, gateway: { baseURL: "https://models.example/v1", ...key }, openai: { baseURL: "https://gateway.example/v1", ...key }, openrouter: key },
      models: { "openai-compatible/big:cloud": {}, "gateway/big:120b-cloud": {}, "openai/big:cloud": {}, "openrouter/big:cloud": {}, "gateway/m": {} },
    });
    const why = (id: string) => `not_installed: This model of ${id} runs at another company, so monad cannot work with it.`;
    expect(await caughtUp()).toEqual([
      `openai-compatible/big:cloud ${why("openai-compatible")}`,
      `gateway/big:120b-cloud ${why("gateway")}`,
      `openai/big:cloud ${why("openai")}`,
      "openrouter/big:cloud ready",
      "gateway/m ready",
      "ollama/qwen3:8b ready",
    ]);
  });

  test("no company is asked, nor one with a key, nor openai-compatible", async () => {
    const strange = startFakeOllama();
    const at = { baseURL: `${strange.url}v1` };
    const key = { apiKey: "sk-0123456789abcdef" };
    write({ providers: { openai: { ...at, ...key }, anthropic: at, openrouter: key, gateway: { ...at, ...key }, "openai-compatible": at }, models: { "openai-compatible/m": {}, "gateway/m": {} } });
    expect(await caughtUp()).toEqual(["openai-compatible/m ready", "gateway/m ready", "ollama/qwen3:8b ready"]);
    // Those on this computer are only knocked at, one address once.
    expect([strange.requests, looks]).toEqual([[], [ollama.port, `knock ${strange.port}`]]);
    strange.stop();
  });

  test("a server that was started is found however soon somebody asks, and one that is only knocked at too", async () => {
    // The person has just read there what to start.
    ollama.stop();
    const strange = startFakeOllama();
    strange.stop();
    write({ providers: { "openai-compatible": { baseURL: `${strange.url}v1` } }, models: { "openai-compatible/m": {} } });
    await until(["openai-compatible/m unreachable: The model server on the computer does not answer. Start it there."]);
    ollama = startFakeOllama({ port: Number(ollama.port) });
    const again = startFakeOllama({ port: Number(strange.port) });
    await until(["openai-compatible/m ready", "ollama/qwen3:8b ready"]);
    looks = [];
    now(14);
    await caughtUp();
    expect([looks, again.requests]).toEqual([[], []]);
    // One that goes is called ready no longer than those that are asked for their models.
    again.stop();
    now(15);
    expect(await caughtUp()).toEqual(["openai-compatible/m unreachable: The model server on the computer does not answer. Start it there.", "ollama/qwen3:8b ready"]);
  });

  test("a look that found nobody counts for nothing here, and for three seconds elsewhere or where nothing is said", async () => {
    await harnesses.close();
    const PC = "192.0.2.7";
    const HERE = "127.0.0.1";
    const seen: Record<string, ServerLook> = { [PC]: { is: "off" }, [HERE]: { is: "off" } };
    harnesses = new Harnesses({
      ...NONE_GATED,
      lookAtClaude: async () => ({ state: "ready" }),
      otherAddress: () => undefined,
      native: (found) => nativeSetup({ MONAD_HOME: home, MONAD_OLLAMA_PORT: ollama.port }, [], found),
      isListening: async () => true,
      lookAtServer: (baseURL) => async () => {
        const { hostname } = new URL(baseURL);
        looks.push(hostname);
        return seen[hostname] as ServerLook;
      },
      used: () => used,
    });
    write({ providers: { pc: { baseURL: `http://${PC}:11434/v1` } } });
    const looked = async (second: number) => {
      now(second);
      looks = [];
      await harnesses.catchUp();
      return looks.sort();
    };
    expect([await looked(0), await looked(0), await looked(2), await looked(3)]).toEqual([[HERE, PC], [HERE], [HERE], [HERE, PC]]);
    seen[HERE] = seen[PC] = { is: "ollama", models: [{ name: "qwen3:8b", fits: "yes" }] };
    expect(await caughtUp()).toEqual(["ollama/qwen3:8b ready", "pc unreachable: pc does not answer. It may be off or asleep."]);
    seen[HERE] = { is: "silent" };
    expect([await looked(6), await looked(17), await looked(18), await looked(20), await looked(21)]).toEqual([[PC], [], [HERE], [], [HERE, PC]]);
  });

  test("the list waits half a second at most, whether a server answered the last time or not", async () => {
    await harnesses.catchUp();
    ollama.state.silent = ["/api/version"];
    now(15);
    const wait = async () => {
      const start = performance.now();
      await harnesses.catchUp();
      return performance.now() - start;
    };
    const took = await wait();
    expect([took > 400, took < 1500]).toEqual([true, true]);
    expect(said(harnesses.list(BOX))).toEqual(["ollama/qwen3:8b ready"]); // As far as anybody knows.
    await until(["native not_installed: No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"]);
    now(30);
    const again = await wait();
    expect([again > 400, again < 1500]).toEqual([true, true]);
    expect(looks).toHaveLength(3);
  });

  test("whoever names a model that is not in the list gets a new look, and waits two seconds at most", async () => {
    await harnesses.catchUp();
    ollama.state.models = { ...QWEN3, new: { context: 40_960 } };
    await harnesses.lookFor("native:pc/new");
    expect(looks).toHaveLength(1);
    await harnesses.lookFor("native:ollama/new");
    expect(said(harnesses.list(BOX))).toEqual(["ollama/qwen3:8b ready", "ollama/new ready"]);
    ollama.state.silent = ["/api/version"];
    const start = performance.now();
    await harnesses.lookFor("native:ollama/newer");
    expect(performance.now() - start).toBeLessThan(3000);
  });

  test("a look that began before somebody named the model is not enough: another one follows, within the two seconds", async () => {
    await harnesses.close();
    const ends: ((look: ServerLook) => void)[] = [];
    harnesses = new Harnesses({
      ...NONE_GATED,
      lookAtClaude: async () => ({ state: "ready" }),
      otherAddress: () => undefined,
      native: (found) => nativeSetup({ MONAD_HOME: home, MONAD_OLLAMA_PORT: ollama.port }, [], found),
      isListening: async () => true,
      lookAtServer: () => () => new Promise((resolve) => ends.push(resolve)),
      used: () => used,
    });
    harnesses.list(BOX);
    const looking = harnesses.lookFor("native:ollama/qwen3:8b");
    ends[0]?.({ is: "off" });
    await Bun.sleep(0);
    expect(ends).toHaveLength(2);
    ends[1]?.({ is: "ollama", models: [{ name: "qwen3:8b", fits: "yes" }] });
    await looking;
    expect(said(harnesses.list(BOX))).toEqual(["ollama/qwen3:8b ready"]);
    const start = performance.now();
    await harnesses.lookFor("native:ollama/other");
    const took = performance.now() - start;
    expect([took > 1800, took < 3000]).toEqual([true, true]);
  });

  test("the person at the computer waits for a new look, and a slow server is no reason for an error", async () => {
    expect(said(await looked(harnesses))).toEqual(["ollama/qwen3:8b ready"]);
    ollama.state.models = { new: { context: 40_960 } };
    expect(said(await looked(harnesses))).toEqual(["ollama/new ready"]);
    ollama.state.silent = ["/api/show"];
    ollama.state.models = { new: { context: 40_960 }, slow: { context: 40_960 } };
    expect(said(await looked(harnesses))).toEqual(["ollama/new ready", "ollama unknown: ollama has not said yet what 1 of its models can do. Open the list again in a moment."]);
    // The look ended before it had them all, so the next one is due, and the question goes on or is asked again.
    ollama.state.silent = [];
    await until(["ollama/new ready", "ollama/slow ready"]);
  }, 15_000);

  test("the end of monadd ends a look", async () => {
    ollama.state.silent = ["/api/version"];
    harnesses.list(BOX);
    await Bun.sleep(20);
    const start = performance.now();
    await harnesses.close();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("a file that cannot be read has one entry, whatever runs", async () => {
    write([]);
    expect(await caughtUp()).toEqual(["native not_installed: monad cannot read its providers.json. On the computer run: monad harness"]);
    expect(ollama.requests).toEqual([]);
  });
});
