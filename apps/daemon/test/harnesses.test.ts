import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AcpHarness, HARNESSES, type HarnessLook, lookAtHarness } from "@aaroncx/backends";
import { type NativeSetup, nativeSetup, type ProviderPlace } from "@aaroncx/backends/native";
import { COMPANY_MARK, SessionManager, SessionStore } from "@aaroncx/engine";
import { type MachineResponse, MachineResponseSchema, type ModelProvider, type SessionOptions, SessionOptionsSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { Harnesses, harnessList, receiverOf, unlisted } from "../src/harnesses.ts";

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
const NONE: NativeSetup = { models: [], wrong: { hint: "", detail: "" } };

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
      return ["claude"];
    },
    signInState: () => (answer === "ends" ? Promise.reject(new Error("closed")) : Promise.resolve(answer as string)),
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
    const server = (look: HarnessLook) => () => look;
    const made: Record<string, Parameters<typeof harnessList>> = {
      "Claude is ready, and monad's own loop has no model": [await claude("authenticated"), from("{}"), BOX],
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
            models: Object.fromEntries(
              ["anthropic/claude-x", "openrouter/anthropic/claude-x", "openai/gpt-x", "pc/qwen3:8b", "studio/llama", "opanai/gpt-x"].map((name) => [name, {}]),
            ),
          }),
        ),
        BOX,
        server({ state: "unreachable", hint: "The server studio on the computer does not answer. Start it there." }),
      ],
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
        for (const { hint = "", provider } of backends) {
          expect(hint.split(/\.\s/).length).toBeLessThanOrEqual(2);
          expect([hint, provider?.ask ?? ""].join("\n")).not.toMatch(/[/\\@]|\d{2}/);
        }
      }
      // While the person at the computer is told where and what.
      const details = (name: string) => harnessList(...(made[name] as Parameters<typeof harnessList>)).map(({ detail }) => detail);
      expect(details("Claude is not installed, and providers.json cannot be used")).toEqual([missing.message, `${file} is not valid JSON`]);
      expect(details("Claude is ready, and monad's own loop has no model")).toEqual([undefined, expect.stringContaining(file)]);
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
    const harnesses = new Harnesses({ lookAtClaude: () => claude("authenticated"), native: () => LOCAL, isListening: async () => false });
    const [, loop] = await harnesses.look(BOX);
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
    const harnesses = new Harnesses({ lookAtClaude: look, native: () => NONE, isListening: async () => true });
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

  test("the computer's own person gets a new look, which phones see too", async () => {
    const { look, begun, end } = looks();
    const harnesses = new Harnesses({ lookAtClaude: look, native: () => NONE, isListening: async () => true });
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
      lookAtClaude: async () => ({ state: "ready" }),
      native: () => native,
      isListening: async (baseURL) => {
        asked.push(baseURL);
        return listening.has(baseURL);
      },
    });
    expect(states(harnesses)).toEqual(["unknown", "unknown", "ready"]);
    await Bun.sleep(0);
    expect(states(harnesses)).toEqual(["ready", "unreachable", "ready"]);
    // It was started: seen at the next look.
    listening.add(localServer);
    now(30);
    harnesses.list(BOX);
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
    const models = [QWEN, { id: "native:studio/llama", model: "llama" }, { id: "native:twin/llama", model: "llama" }];
    const asked: string[] = [];
    const harnesses = new Harnesses({
      lookAtClaude: async () => ({ state: "ready" }),
      native: () => ({ models, providers: [at(localServer), studio, twin] }),
      isListening: async (baseURL) => {
        asked.push(baseURL);
        return baseURL === localServer;
      },
    });
    const list = await harnesses.look(BOX);
    expect(list.map(({ state }) => state)).toEqual(["ready", "ready", "unreachable", "unreachable"]);
    expect(list.slice(2).map(({ hint, detail }) => [hint, detail])).toEqual(
      ["studio", "twin"].map((name) => [
        `The server ${name} on the computer does not answer. Start it there.`,
        `nothing listens at http://127.0.0.1:1234/v1, the base URL of ${name} in providers.json`,
      ]),
    );
    expect(asked.sort()).toEqual(["http://127.0.0.1:1234/v1", localServer]);
    expect(states(harnesses)).toEqual(["ready", "ready", "unreachable", "unreachable"]);
    expect(asked).toHaveLength(2);
  });

  test("the end of monadd ends the look, and waits until its program is gone", async () => {
    let ended = false;
    const harnesses = new Harnesses({
      lookAtClaude: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", async () => {
            await Bun.sleep(20);
            ended = true;
            resolve({ state: "unknown" });
          });
        }),
      native: () => NONE,
      isListening: async () => true,
    });
    harnesses.list(BOX);
    await harnesses.close();
    expect(ended).toBe(true);
  });
});
