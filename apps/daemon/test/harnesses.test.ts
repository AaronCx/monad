import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AcpHarness, HARNESSES, type HarnessLook, lookAtHarness } from "@aaroncx/backends";
import { type NativeSetup, nativeSetup } from "@aaroncx/backends/native";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { type MachineResponse, MachineResponseSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../src/app/door.ts";
import { Harnesses, harnessList } from "../src/harnesses.ts";

/** The list of harnesses (decision record 0016) without a monadd: what is in it, and that nobody waits for it. */

const EXAMPLES = (
  JSON.parse(readFileSync(new URL("../../../packages/protocol/src/machine-examples.json", import.meta.url), "utf8")) as {
    examples: Array<{ name: string; answer: MachineResponse }>;
  }
).examples;

const QWEN = { id: "native:openai-compatible/qwen", model: "qwen" };
const GPT = { id: "native:openai/gpt-x", model: "gpt-x" };
const localServer = "http://127.0.0.1:8080/v1";
const LOCAL: NativeSetup = { models: [QWEN], localServer };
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
const states = (harnesses: Harnesses) => harnesses.list().map(({ state }) => state);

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
    const made: Record<string, Parameters<typeof harnessList>> = {
      "Claude is ready, and monad's own loop has no model": [await claude("authenticated"), from("{}")],
      "a model without its key and a name that is none, beside a model that works": [
        await claude("authenticated"),
        from(JSON.stringify({ providers: { "openai-compatible": { baseURL: localServer } }, models: { "openai-compatible/qwen": {}, "openai/gpt-x": {}, "gpt-y": {} } })),
        { state: "ready" },
      ],
      "Claude is not signed in, and one of two models has a server that does not answer": [
        await claude("unauthenticated"),
        { models: [QWEN, GPT], localServer },
        await unreachableServer(),
      ],
      "Claude is not installed, and providers.json cannot be used": [
        await claude(missing),
        from("{"),
      ],
      "Claude Code does not start": [await claude("ends"), LOCAL, { state: "ready" }],
      "nothing is known yet, as in the first answer after monadd started": [{ state: "unknown" }, LOCAL, { state: "unknown" }],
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
        for (const { hint = "" } of backends) {
          expect(hint.split(/\.\s/).length).toBeLessThanOrEqual(2);
          expect(hint).not.toMatch(/[/\\@]|\d{2}/);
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

  async function unreachableServer(): Promise<HarnessLook> {
    const harnesses = new Harnesses({ lookAtClaude: () => claude("authenticated"), native: () => LOCAL, isListening: async () => false });
    const [, loop] = await harnesses.look();
    expect(loop?.detail).toBe(`nothing listens at ${localServer}, the base URL in providers.json`);
    return { state: loop?.state ?? "unknown", hint: loop?.hint, detail: loop?.detail };
  }
});

describe("what was seen is kept", () => {
  const START = new Date("2026-12-22T09:00:00Z").getTime();
  const at = (seconds: number) => setSystemTime(new Date(START + seconds * 1000));
  beforeEach(() => {
    at(0);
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
    expect(harnesses.list()[0]).toMatchObject({ id: "claude-acp", state: "ready", version: "1" });
    // Good news holds for five minutes, and the old answer stands until the new one is there.
    at(299);
    expect([states(harnesses)[0], begun()]).toEqual(["ready", 1]);
    at(300);
    expect([states(harnesses)[0], begun()]).toEqual(["ready", 2]);
    await end({ state: "not_signed_in" });
    expect(states(harnesses)[0]).toBe("not_signed_in");
    // What is wrong for half a minute: somebody may be putting it right.
    at(329);
    expect([states(harnesses)[0], begun()]).toEqual(["not_signed_in", 2]);
    at(330);
    expect([states(harnesses)[0], begun()]).toEqual(["not_signed_in", 3]);
    // One that said nothing is not asked again so soon: it may hang each time.
    await end({ state: "unknown" });
    at(629);
    expect([states(harnesses)[0], begun()]).toEqual(["unknown", 3]);
    at(630);
    expect([states(harnesses)[0], begun()]).toEqual(["unknown", 4]);
  });

  test("the computer's own person gets a new look, which phones see too", async () => {
    const { look, begun, end } = looks();
    const harnesses = new Harnesses({ lookAtClaude: look, native: () => NONE, isListening: async () => true });
    harnesses.list();
    await end({ state: "not_signed_in" });
    const looking = harnesses.look();
    expect(begun()).toBe(2);
    await end({ state: "ready" });
    expect((await looking)[0]?.state).toBe("ready");
    expect(states(harnesses)[0]).toBe("ready");
    expect(begun()).toBe(2);
  });

  test("only the models of the server on this computer hang on it, and another address is another server", async () => {
    let native: NativeSetup = { models: [QWEN, GPT], localServer };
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
    at(30);
    harnesses.list();
    await Bun.sleep(0);
    expect(states(harnesses)).toEqual(["ready", "ready", "ready"]);
    const other = "http://localhost:1234/v1";
    native = { models: [QWEN], localServer: other };
    expect(states(harnesses)).toEqual(["ready", "unknown"]);
    // One on another computer is never asked, and none without a model for it.
    native = { models: [QWEN] };
    expect(states(harnesses)).toEqual(["ready", "ready"]);
    native = { ...NONE, localServer };
    expect(states(harnesses)).toEqual(["ready", "not_installed"]);
    expect(asked).toEqual([localServer, localServer, other]);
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
    harnesses.list();
    await harnesses.close();
    expect(ended).toBe(true);
  });
});
