import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClientBackend, type OpencodeLookOptions, opencodeLooks, opencodeModels } from "../../src/index.ts";
import { askOpencode } from "../../src/opencode/ask.ts";
import { forgetSignIn, noteSignIn } from "../../src/opencode/sign-in.ts";
import { THIS_KIND } from "../fixtures/codex.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, OpencodeChat, providerAt, signedIn } from "../fixtures/opencode.ts";

/**
 * The look at opencode for the lists (decision record 0021, "On a phone"): it is ready only where a session would start and somebody
 * is signed in with a provider, no provider hears of it, and it leaves nothing behind.
 */

const LIMIT = 90_000;
const VERSION = "2.6.7";
const SIGNED_OUT = "opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)";
const STOPPED = "monad does not start opencode the way this computer is set up. For the reason run there: monad harness";
const NO_START = "opencode does not start. For the reason run on the computer: monad harness";
const signedInWith = (names: string) => `opencode is signed in with ${names}. For its models run: monad harness models opencode`;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

/** A bench, and in it the folder for whatever a look needs for a moment. */
function setUp(): { bench: OpencodeBench; options: OpencodeLookOptions; signal: AbortSignal; left: () => string[] } {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  const temporary = join(bench.root, "temporary");
  mkdirSync(temporary);
  const before = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]));
  for (const name of Object.keys(before)) {
    process.env[name] = temporary;
  }
  closers.push(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  const kept = ["gates", "data/opencode/shell"].map((name) => join(bench.state, "opencode", name));
  return {
    bench,
    options: { env: bench.env, passedOn: [THIS_KIND], machine: [join(bench.root, "machine")], proxy: bench.proxy },
    signal: new AbortController().signal,
    left: () => [...readdirSync(temporary), ...kept.flatMap((folder) => (existsSync(folder) ? readdirSync(folder) : [])), ...programs(bench)],
  };
}

/** The programs that still run with a path of this bench in their words, and those that this one started for a look. */
function programs({ root }: OpencodeBench): string[] {
  const rows = Bun.spawnSync(["ps", "-axww", "-o", "ppid=,command="]).stdout.toString().split("\n");
  return rows.filter((row) => row.includes(root) || (row.trim().startsWith(`${process.pid} `) && /opencode (acp|serve)/.test(row)));
}

describe.skipIf(NOT_HERE)("ready", () => {
  test("where a session would start and somebody is signed in, with the models of each provider, and nobody hears of it", async () => {
    const { bench, options, signal, left } = setUp();
    await signedIn(bench, "anthropic", "openrouter", "copilot");
    const { models = [], ...look } = await opencodeLooks(options)(signal);
    expect(look).toEqual({
      state: "ready",
      version: VERSION,
      hint: "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins. OpenRouter has more models than this list, and you start a session with any of those on the computer: monad harness models opencode",
      detail: signedInWith("Anthropic, OpenRouter and GitHub Copilot"),
    });
    expect(left()).toEqual([]);
    // These two were to say which models they have, and got no word: a look that nobody helps goes by what opencode brings.
    expect(new Set(bench.outside)).toEqual(new Set(["CONNECT openrouter.ai:443 HTTP/1.1", "CONNECT api.github.com:443 HTTP/1.1"]));
    expect(bench.model.requests).toEqual([]);
    const of = (provider: string) => models.filter(({ id }) => id.startsWith(`${provider}/`)).length;
    expect([of("openrouter"), of("anthropic") > 10, of("github-copilot") > 10, of("monad-trial"), of("openai")]).toEqual([60, true, true, 0, 0]);
    expect(models.find(({ id }) => id.startsWith("anthropic/claude-opus-"))).toEqual({
      id: expect.any(String),
      name: expect.stringMatching(/^Claude Opus .+ \(Anthropic\)$/),
      description: "Anthropic gets this whole chat. You pay by use, with the key on the computer.",
      efforts: ["low", "medium", "high", "xhigh", "max", "default"],
      seesPictures: true,
    });
  }, LIMIT);

  test("with a plan that lacks some of the models: once a session heard that, the list has only what there is, until somebody signs in or out", async () => {
    const { bench, options, signal } = setUp();
    await signedIn(bench, "copilot");
    const looks = opencodeLooks(options);
    const list = async () => {
      const { models = [], hint } = await looks(signal);
      return { ids: models.map(({ id }) => id).toSorted(), hint };
    };
    const { ids, hint } = await list();
    expect(hint).toBe("Your Copilot plan can lack some of these models: GitHub says that only as a chat begins.");
    const [lacks = "", has = ""] = ids;
    // What GitHub does with a plan's, in opencode's own words for it.
    const copilot = { ...providerAt(bench.model.url, []), models: { [lacks.slice("github-copilot/".length)]: { disabled: true } } };
    const told: string[] = [];
    const monad = bench.monad({ testProviders: { "github-copilot": copilot }, onTold: () => void told.push("other models") });
    const start = (model: string) => OpencodeChat.open(bench, { model }, monad).then(() => "started", (error) => error);
    const error = await start(lacks);
    expect([error.option, error.shown]).toEqual(["model", expect.stringMatching(/^GitHub Copilot does not offer your account the model "github-copilot\/\S+" \(offered: (github-copilot\/\S+, ){4}github-copilot\/\S+ and \d+ more\)$/)]);
    expect([told, await list()]).toEqual([["other models"], { ids: ids.slice(1), hint: undefined }]);
    expect((await opencodeModels(options)).models.map(({ id }) => id).toSorted()).toEqual(ids.slice(1));
    // Of a provider whose models are those that opencode brings a session teaches nothing. And the same once more is no news.
    await signedIn(bench, "anthropic");
    const claude = { ...providerAt(bench.model.url, []), models: { "claude-opus-5-6": { disabled: true } } };
    const other = bench.monad({ testProviders: { anthropic: claude }, onTold: () => void told.push("other models") });
    expect(await OpencodeChat.open(bench, { model: "anthropic/claude-sonnet-5" }, other).then(() => "started")).toBe("started");
    expect((await list()).ids).toContain("anthropic/claude-opus-5-6");
    expect([await start(has), told]).toEqual(["started", ["other models", "other models"]]);
    expect([await start(has), told]).toEqual(["started", ["other models", "other models"]]);
    // Another sign-in can be another plan. A session from before knows nothing of it, whatever it hears later.
    const chat = await OpencodeChat.open(bench, { model: has }, monad);
    await signedIn(bench, "copilot");
    monad.manager.setOptions(chat.id, { backend: "opencode-acp", model: ids[2] });
    await chat.turn([]); // The change is made with the message, whatever becomes of that: opencode says then what it offers.
    expect((await list()).ids).toEqual(expect.arrayContaining(ids));
    expect((await list()).hint).toBe(hint);
  }, LIMIT);

  test("by default it has no way out of the computer at all", async () => {
    const { options, signal, left } = setUp();
    const env = await askOpencode({ ...options, proxy: undefined, signal }, async (start) => {
      const { HTTPS_PROXY: proxy = "", HTTP_PROXY, ALL_PROXY, NO_PROXY } = start.env;
      expect(new URL(proxy).hostname).toBe("127.0.0.1");
      // Whoever wants to go anywhere through it is let go without a word.
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(proxy).port), socket: { data: (_, data) => void heard.push(data.toString()), close: () => over.resolve() } });
      const heard: string[] = [];
      const over = Promise.withResolvers<void>();
      socket.write("CONNECT openrouter.ai:443 HTTP/1.1\r\n\r\n");
      await over.promise;
      expect(heard).toEqual([]);
      return [HTTP_PROXY === proxy, ALL_PROXY === proxy, NO_PROXY];
    });
    expect([env, left()]).toEqual([[true, true, "127.0.0.1"], []]);
  }, LIMIT);

  test("the models and their efforts are those that a session has", async () => {
    const { bench, options, signal } = setUp();
    await signedIn(bench, "chatgpt");
    const { models = [], hint, detail } = await opencodeLooks(options)(signal);
    expect([hint, detail, models.length > 5]).toEqual([undefined, signedInWith("ChatGPT"), true]);
    const [model] = models;
    expect(model).toMatchObject({ name: expect.stringContaining("(ChatGPT)"), description: "OpenAI gets this whole chat. It counts toward your ChatGPT plan." });
    // Each effort that it names is one that a session starts with. Without a message nothing goes to OpenAI for that.
    const monad = bench.monad({ testProviders: undefined });
    const start = (effort?: string) => OpencodeChat.open(bench, { model: model?.id, effort }, monad).then(() => "started", (error: Error) => error.message);
    for (const effort of model?.efforts ?? []) {
      expect([effort, await start(effort)]).toEqual([effort, "started"]);
    }
    expect(await start("highest")).toStartWith("the vendor does not offer effort");
    expect(bench.outside).toEqual([]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("not ready", () => {
  test("where nobody ever signed in: the command that does it, and opencode is not started for that", async () => {
    const { bench, options, signal, left } = setUp();
    expect(await opencodeLooks(options)(signal)).toEqual({ state: "not_signed_in", hint: SIGNED_OUT, version: VERSION });
    expect([existsSync(join(bench.state, "opencode")), left()]).toEqual([false, []]);
  }, LIMIT);

  test("where a sign-in was begun and did not come, or is not there any more", async () => {
    const { bench, options, signal, left } = setUp();
    noteSignIn(bench.env);
    expect(await opencodeLooks(options)(signal)).toEqual({ state: "not_signed_in", hint: SIGNED_OUT, version: VERSION });
    expect(left()).toEqual([]);
  }, LIMIT);

  test("on a kind of computer that monad has not tried: nobody can change that, so there is no next step", async () => {
    const { options, signal } = setUp();
    const { hint, detail, ...look } = await opencodeLooks({ ...options, passedOn: [] })(signal);
    expect([look, hint]).toEqual([{ state: "not_available" }, undefined]);
    expect(detail).toStartWith("opencode is not available here: ");
  });

  test("with settings for everybody on the computer: the place is named at the computer only", async () => {
    const { bench, options, signal } = setUp();
    const place = join(bench.root, "machine");
    mkdirSync(place);
    writeFileSync(join(place, "opencode.json"), "{}");
    noteSignIn(bench.env);
    const { detail, ...look } = await opencodeLooks(options)(signal);
    expect(look).toEqual({ state: "not_available", hint: STOPPED });
    expect(detail).toContain(place);
  });

  test("without its program, with the way to get it for the computer's own person", async () => {
    const { options, signal } = setUp();
    expect(await opencodeLooks({ ...options, roots: [] })(signal)).toEqual({
      state: "not_installed",
      hint: "opencode is not set up for monad. On the computer run: monad harness (it shows what is missing)",
      detail: expect.stringMatching(/^monad starts only opencode 2\.6\.7\. Set it up once with: mkdir -p /),
    });
  });

  test("where the trial finds something else than before, though somebody is signed in", async () => {
    const { bench, options, signal, left } = setUp();
    await signedIn(bench, "anthropic");
    const { detail, ...look } = await opencodeLooks({ ...options, gateProgram: ["/usr/bin/true"] })(signal);
    expect(look).toEqual({ state: "not_available", hint: STOPPED, version: VERSION });
    expect(detail).toBe("opencode does not do here what it did when monad was tested with it: a command did not come to monad's gate. So monad does not start it.");
    expect(left()).toEqual([]);
  }, LIMIT);

  test("where opencode takes too long, or monadd stops: the look ends, and its programs and folders are gone", async () => {
    const { bench, options, left } = setUp();
    await signedIn(bench, "anthropic");
    // At each of these moments another part of the look runs: opencode's own server, or the session of the trial.
    for (const limitMs of [150, 500, 1100, 1700]) {
      const look = await opencodeLooks({ ...options, limitMs })(new AbortController().signal);
      expect([limitMs, look]).toEqual([limitMs, look.state === "ready" ? look : { state: "unreachable", hint: NO_START, version: VERSION, detail: `it did not answer within ${limitMs / 1000} seconds.` }]);
      expect(left()).toEqual([]);
    }
    const closing = spyOn(AcpClientBackend.prototype, "close");
    closers.push(() => closing.mockRestore());
    for (const ms of [150, 500, 1100]) {
      closing.mockClear();
      const stop = new AbortController();
      const looking = opencodeLooks(options)(stop.signal);
      await Bun.sleep(ms);
      // On a computer that stood still for a moment it can have all that there is to know by now, and only close what it started.
      const state = closing.mock.calls.length > 0 ? "ready" : "unknown";
      stop.abort();
      expect((await looking).state).toBe(state);
      expect(left()).toEqual([]);
    }
  }, LIMIT);

  test("but one that monadd stops while it closes what it started has all that there is to know, and keeps its word", async () => {
    const { bench, options, left } = setUp();
    await signedIn(bench, "anthropic");
    const stop = new AbortController();
    const { close } = AcpClientBackend.prototype;
    const closing = spyOn(AcpClientBackend.prototype, "close").mockImplementation(async function (this: AcpClientBackend) {
      stop.abort();
      await close.call(this);
    });
    closers.push(() => closing.mockRestore());
    const { state, models = [] } = await opencodeLooks(options)(stop.signal);
    expect([state, models.length > 0, closing.mock.calls.length, left()]).toEqual(["ready", true, 1, []]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("one look after the other", () => {
  test("starts opencode again after an hour, for another sign-in, or after a no, and else goes by the last one", async () => {
    const { bench, options, signal, left } = setUp();
    let now = 0;
    const looks = opencodeLooks(options, () => now);
    const spawn = spyOn(Bun, "spawn");
    closers.push(() => spawn.mockRestore());
    /** The state, and how often opencode's own server was started for it. */
    const tried = async (again?: boolean) => {
      spawn.mockClear();
      const { state } = await looks(signal, again);
      return [state, spawn.mock.calls.filter(([command]) => (command as unknown as string[])[1] === "serve").length];
    };
    const receivers = () => looks.receivers() && new Set(looks.receivers()?.map(({ mark }) => mark));
    expect(receivers()).toBeUndefined();
    await signedIn(bench, "anthropic");
    expect(await tried()).toEqual(["ready", 1]);
    expect(receivers()).toEqual(new Set(["anthropic, Anthropic"]));
    now = 3_599_000;
    expect(await tried()).toEqual(["ready", 0]);
    expect((await looks(signal)).detail).toBe(signedInWith("Anthropic"));
    now = 3_600_000;
    expect(await tried()).toEqual(["ready", 1]);
    // Somebody signed in with one more at the computer.
    await signedIn(bench, "xai");
    expect(await tried()).toEqual(["ready", 1]);
    expect((await looks(signal)).detail).toBe(signedInWith("Anthropic and xAI"));
    // Somebody wants to know it now. Until that look has ended the one before counts.
    const again = tried(true);
    expect(receivers()).toEqual(new Set(["anthropic, Anthropic", "xai, xAI"]));
    expect(await again).toEqual(["ready", 1]);
    // Settings that hold for everybody count at once, and after them it is tried again.
    mkdirSync(join(bench.root, "machine"));
    writeFileSync(join(bench.root, "machine/opencode.json"), "{}");
    expect(await tried()).toEqual(["not_available", 0]);
    rmSync(join(bench.root, "machine"), { recursive: true });
    expect(await tried()).toEqual(["ready", 1]);
    forgetSignIn(bench.env);
    expect(await tried()).toEqual(["not_signed_in", 0]);
    expect(receivers()).toEqual(new Set());
    expect(left()).toEqual([]);
  }, LIMIT);
});
