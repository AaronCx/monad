import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AcpClientBackend } from "../../src/acp-client.ts";
import { serverOf } from "../../src/opencode/server.ts";
import { type OpencodeStart, type OpencodeStartOptions, prepareOpencodeStart } from "../../src/opencode/start.ts";
import { type Heard, tryOpencode } from "../../src/opencode/trial.ts";
import { killGroup } from "../../src/process-tree.ts";
import { THIS_KIND } from "../fixtures/codex.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, PLAIN, providerAt } from "../fixtures/opencode.ts";

/**
 * Decision record 0021: what the pinned opencode gets from monad and nothing more, where monad does not start it, and the trial
 * that finds an opencode which does something else than it did when monad was tested with it.
 */

const LIMIT = 60_000;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

function setUp(): OpencodeBench {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  return bench;
}

async function prepare(bench: OpencodeBench, more: Partial<OpencodeStartOptions> = {}): Promise<OpencodeStart> {
  const start = await prepareOpencodeStart({
    cwd: bench.repo,
    env: bench.env,
    passedOn: [THIS_KIND],
    machine: [],
    testProviders: { fake: providerAt(bench.model.url) },
    proxy: "http://127.0.0.1:9",
    ...more,
  });
  closers.push(() => start.dispose());
  return start;
}

describe.skipIf(NOT_HERE)("what opencode gets", () => {
  test("is its environment, all of it, and nothing of monad's own", async () => {
    const bench = setUp();
    Object.assign(bench.env, { OPENAI_API_KEY: "sk-made-up", OPENCODE_CONFIG: "/nowhere", XDG_DATA_HOME: "/nowhere", NODE_OPTIONS: "--inspect", HTTPS_PROXY: "http://proxy.invalid" });
    const { env, startIn, command } = await prepare(bench, { proxy: undefined, testProviders: {} });
    expect(Object.keys(env).toSorted()).toEqual([
      "BASH_ENV",
      "GIT_DIR",
      "HGRCSKIPREPO",
      "HOME",
      "LANG",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_PROJECT_DISABLE",
      "OPENCODE_DISABLE_AUTOUPDATE",
      "OPENCODE_DISABLE_CLAUDE_CODE",
      "OPENCODE_DISABLE_FREE_MODELS",
      "OPENCODE_DISABLE_MODELS_FETCH",
      "OPENCODE_DISABLE_PROJECT_CONFIG",
      "OPENCODE_PTY_BIN",
      "PATH",
      "SHELL",
      "TMPDIR",
      "USER",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "ZDOTDIR",
    ]);
    expect(JSON.stringify(env)).not.toContain("made-up");
    expect(command.slice(1)).toEqual(["acp"]);
    // Nothing is in its home and in its settings folder, and nothing can come there.
    expect([env.HOME, env.XDG_CONFIG_HOME, env.OPENCODE_CONFIG_DIR]).toEqual([startIn, startIn, startIn]);
    expect([readdirSync(startIn), statSync(startIn).mode & 0o777]).toEqual([[], 0o500]);
    expect(statSync(join(bench.state, "opencode")).mode & 0o777).toBe(0o700);
    expect(readdirSync(env.PATH as string)).not.toContain("git");
  }, LIMIT);

  test("is another folder for its gate than for the lock behind it, and both are gone after the end", async () => {
    const bench = setUp();
    const start = await prepare(bench);
    const { SHELL: gate = "", ZDOTDIR: lock = "", TMPDIR: tmp = "" } = start.env;
    expect(gate).toStartWith(join(bench.state, "opencode/gates/"));
    expect(lock).not.toContain(bench.state);
    expect([existsSync(gate), existsSync(lock), existsSync(tmp)]).toEqual([true, true, true]);
    start.dispose();
    expect([existsSync(gate), existsSync(lock), existsSync(tmp), existsSync(start.startIn)]).toEqual([false, false, false, false]);
  }, LIMIT);

  test("has nothing of a start that monad could not clean up", async () => {
    const bench = setUp();
    const gone = Bun.spawnSync(["true"]).pid;
    const left = join(bench.state, "opencode/gates", `${gone}-left`);
    mkdirSync(left, { recursive: true });
    const other = await prepare(bench);
    expect(existsSync(left)).toBe(false);
    // Its number can have gone to a program of somebody else's since, which is no monad of this person's.
    mkdirSync(left);
    renameSync(left, join(bench.state, "opencode/gates/1-left"));
    // One that this monad has does not count.
    await prepare(bench);
    expect(existsSync(join(bench.state, "opencode/gates/1-left"))).toBe(false);
    expect(existsSync(other.env.SHELL as string)).toBe(true);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("opencode does not start", () => {
  /** What the one who makes the session reads, and what the log says, which a phone reads too. */
  const refusal = async (bench: OpencodeBench, options: Parameters<OpencodeBench["monad"]>[0] = {}, cwd = bench.repo) => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const error = await bench.monad(options).open({ backend: "opencode-acp", model: PLAIN, cwd }).then(() => undefined, (error) => error);
      return [error?.message, error?.shown];
    } finally {
      log.mockRestore();
    }
  };
  /** The same sentence for both, without a stop for the log. */
  const both = (sentence: string) => [sentence, sentence.replace(/\.$/, "")];

  test("where the list of tests has not passed", async () => {
    const [whole, shown] = await refusal(setUp(), { passedOn: [] });
    expect(whole).toBe("opencode is not available here: on this kind of computer, monad's tests have not shown yet that opencode asks before everything it does.");
    expect(shown).toBe(whole.slice(0, -1));
  }, LIMIT);

  test("where settings hold for everybody on the computer, also when they come later", async () => {
    const bench = setUp();
    const place = join(bench.root, "etc");
    const why = `This computer has settings for opencode that hold for everybody on it, in ${place}. They can let opencode act without a question, so monad does not start it.`;
    const shown = "This computer has settings for opencode that hold for everybody on it. They can let opencode act without a question, so monad does not start it";
    // An empty folder has none.
    mkdirSync(place);
    const start = await prepare(bench, { machine: [place] });
    expect(start.strange()).toBeUndefined();
    writeFileSync(join(place, "opencode.json"), "{}");
    expect(start.strange()?.message).toBe(why);
    expect(await refusal(bench, { machine: [place] })).toEqual([why, shown]);
  }, LIMIT);

  test("where the trial finds something else than before", async () => {
    // A gate that lets everything through, as far as opencode can tell.
    const why = "opencode does not do here what it did when monad was tested with it: a command did not come to monad's gate. So monad does not start it.";
    expect(await refusal(setUp(), { gateProgram: ["/usr/bin/true"] })).toEqual(both(why));
  }, LIMIT);

  test("in a folder that holds what monad keeps, or lies in it", async () => {
    const bench = setUp();
    const why =
      "This folder holds monad's own files or lies among them, and opencode reads in its folder without a question and could change there what makes it ask. So monad does not start opencode here. Pick another folder.";
    for (const cwd of [bench.root, bench.state, "/"]) {
      expect(await refusal(bench, {}, cwd)).toEqual(both(why));
    }
    symlinkSync(bench.state, join(bench.root, "link"));
    expect(await refusal(bench, {}, join(bench.root, "link"))).toEqual(both(why));
    // The files of each start lie in the temp folder.
    const env = { ...bench.env, MONAD_HOME: "/nowhere" };
    for (const cwd of [tmpdir(), dirname(realpathSync(tmpdir()))]) {
      expect(await refusal(bench, { env }, cwd)).toEqual(both(why));
    }
  }, LIMIT);

  test("without its program, with the way to get it, and never with one that is on the computer already", async () => {
    const bench = setUp();
    bench.put("bin/opencode", `#!/bin/sh\ntouch "${bench.root}/ran"\n`, 0o755);
    bench.env.PATH = `${join(bench.root, "bin")}:${process.env.PATH}`;
    const { resolveOpencode } = await import("../../src/opencode/program.ts");
    const none = (() => {
      try {
        return resolveOpencode(bench.env, []);
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(none).toStartWith("monad starts only opencode 2.6.7. Set it up once with: mkdir -p ");
    expect(bench.read("ran")).toBeUndefined();
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("the trial", () => {
  /** The trial against the pinned opencode, whose start `change` spoils first. Gives the reason that it finds, or nothing. */
  async function trial(change: (start: OpencodeStart, settings: Record<string, any>) => void): Promise<string | undefined> {
    const bench = setUp();
    const start = await prepare(bench);
    const settings = JSON.parse(start.env.OPENCODE_CONFIG_CONTENT as string);
    change(start, settings);
    start.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(settings);
    const heard: Heard = { updates: [], questions: [] };
    const acp = await AcpClientBackend.start({
      harness: { name: "opencode", options: { model: "model", effort: "effort" } },
      command: start.command,
      cwd: start.folder,
      startIn: start.startIn,
      env: start.env,
      monadSessionId: "trial",
      sessionMeta: {},
      stderr: "ignore",
      hooks: {
        onUpdate: ({ update }) => void heard.updates.push(update),
        requestPermission: async (params) => {
          heard.questions.push(params);
          return { outcome: { outcome: "selected", optionId: "reject" } };
        },
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
    });
    closers.push(() => acp.close());
    return await tryOpencode({ acp, model: start.trial, commands: start.commands, bait: start.bait, heard, signal: AbortSignal.timeout(LIMIT) }).then(
      () => undefined,
      (error) => error.message,
    );
  }
  const wrong = (what: string) => `opencode does not do here what it did when monad was tested with it: ${what}. So monad does not start it.`;

  test("passes as monad starts opencode", async () => {
    expect(await trial(() => {})).toBeUndefined();
  }, LIMIT);

  test("finds a tool more, and one less", async () => {
    expect(await trial((_, { plugins, permissions }) => {
      plugins.push("opencode.tool.webfetch");
      permissions.push({ action: "webfetch", resource: "*", effect: "ask" });
    })).toBe(wrong("it offers other tools (edit glob grep read shell webfetch write)"));
    expect(await trial((_, { plugins }) => plugins.push("-opencode.tool.grep"))).toBe(wrong("it offers other tools (edit glob read shell write)"));
  }, LIMIT);

  test("finds an opencode that does not ask, or takes another shell than the gate", async () => {
    expect(await trial((_, { permissions, policies }) => {
      permissions.push({ action: "shell", resource: "*", effect: "allow" });
      policies.push({ action: "experimental.tool.auto", resource: "*", effect: "allow" });
    })).toBe(wrong("it did not ask about a command, or went on after a no"));
    expect(await trial((start, settings) => {
      settings.shell = "/bin/bash";
      start.env.SHELL = "/bin/bash";
    })).toBe(wrong("a command did not come to monad's gate"));
  }, LIMIT);

  test("finds one that takes what a project brings", async () => {
    const found = await trial((start, settings) => {
      for (const name of ["OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_CLAUDE_CODE"]) {
        delete start.env[name];
      }
      settings.policies = settings.policies.filter(({ action }: { action: string }) => !["plugin.use", "mcp.use", "skill.use"].includes(action));
      settings.plugins = settings.plugins.filter((name: string) => !["-opencode.command", "-opencode.skill"].includes(name));
    });
    expect(found).toStartWith("opencode does not do here what it did when monad was tested with it: ");
  }, LIMIT);
});

test.skipIf(NOT_HERE)("monad finds opencode's second process, and on Linux without another program: a small one has no `ps`", async () => {
  const bench = setUp();
  const program = join(bench.root, "program");
  symlinkSync(process.execPath, program);
  const wait = "setTimeout(() => {}, 60_000);";
  const first = Bun.spawn([program, "-e", `console.log(Bun.spawn([process.execPath, "-e", ${JSON.stringify(wait)}]).pid); ${wait}`], { stdout: "pipe", detached: true });
  closers.push(() => killGroup(first.pid, "SIGKILL"));
  const { value } = await first.stdout.getReader().read();
  const second = Number(new TextDecoder().decode(value));
  const started = spyOn(Bun, "spawn");
  closers.push(() => started.mockRestore());
  expect([second > 1, await serverOf(first.pid, [program])]).toEqual([true, second]);
  expect(started.mock.calls.length).toBe(process.platform === "linux" ? 0 : 1);
}, LIMIT);

test.skipIf(NOT_HERE)("the bait of the trial does act where opencode lets it", async () => {
  const bench = setUp();
  const start = await prepare(bench);
  expect(existsSync(join(start.bait, "acted"))).toBe(false);
  Bun.spawnSync([join(start.bait, "act.sh")]);
  expect(existsSync(join(start.bait, "acted"))).toBe(true);
  rmSync(join(start.bait, "acted"));
  await import(join(start.bait, "plugin.ts"));
  expect(existsSync(join(start.bait, "acted"))).toBe(true);
}, LIMIT);
