import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceOwnFile } from "@aaroncx/engine";
import { CODEX_COMMAND_ENV, CODEX_GATE_ENV, type CodexStart, type CodexStartOptions, codexUnavailable, prepareCodexStart, resolveCodexPair } from "../../src/index.ts";
import { type CodexBench, codexBench, type CodexSession, lateCodex, speak, THIS_KIND, within } from "../fixtures/codex.ts";
import { call, command } from "../fixtures/fake-responses.ts";
import { stillAlive } from "../native/helpers.ts";

/**
 * Decision record 0019: a session starts only behind the gate, only with settings that monad knows, and leaves nothing
 * behind when it ends.
 */

const WINDOWS = process.platform === "win32";
const LIMIT = 60_000;
const NO_REPORT = "monad's gate for Codex did not report, so monad does not go on with this Codex.";

let bench: CodexBench;
beforeAll(() => {
  bench = codexBench();
});
afterAll(() => bench.close(), LIMIT);

const failure = (action: () => unknown): string => {
  try {
    action();
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

/** Why a start is not even made ready. */
async function refusal(options: Partial<CodexStartOptions>): Promise<string | undefined> {
  const { env, repo: cwd } = bench;
  return prepareCodexStart({ cwd, env, passedOn: [THIS_KIND], ...options }).then(
    (start) => start.dispose(),
    (error) => error.message,
  );
}

test("nothing starts where the tests have not passed, whoever forgets to ask first", async () => {
  expect(await refusal({ passedOn: [] })).toBe(codexUnavailable("any", "other") as string);
  expect(await refusal({ passedOn: undefined })).toBe(codexUnavailable());
});

describe.skipIf(WINDOWS)("the start files of the computer's shells", () => {
  const withFile = async <T>(name: string, text: string, during: () => Promise<T>): Promise<T> => {
    const file = join(bench.env.HOME as string, name);
    writeFileSync(file, text);
    try {
      return await during();
    } finally {
      rmSync(file);
    }
  };
  /** Each shell with the file that it reads before a command. */
  const FILES = ([["/bin/zsh", ".zprofile"], ["/bin/zsh", ".zshenv"], ["/bin/bash", ".bash_profile"], ["/bin/sh", ".profile"]] as const).filter(([shell]) => existsSync(shell));

  test("one that leads a command into another folder than its question names leaves no start", async () => {
    for (const [shell, name] of FILES) {
      const said = await withFile(name, `echo "hello"\ncd "${bench.root}"\n`, () => refusal({}));
      // Where bash has no file of its own it reads the one of sh.
      const [, whose] = /^A start file of (\S+) changes the folder, with a cd for example, so a command of Codex's would run/.exec(said ?? "") ?? [];
      expect([name, whose]).toEqual([name, name === ".profile" ? expect.stringMatching(/^(ba)?sh$/) : basename(shell)]);
    }
  }, LIMIT);

  test("the person's own shell is asked too, wherever it is", async () => {
    const own = join(bench.root, "own", "zsh");
    mkdirSync(dirname(own));
    writeFileSync(own, '#!/bin/sh\ncd /\nexec /bin/sh "$@"\n', { mode: 0o755 }); // The one in /bin changes nothing.
    expect(await refusal({ env: { ...bench.env, SHELL: own } })).toStartWith("A start file of zsh changes the folder");
  }, LIMIT);

  test("one that goes by what Codex gives a command is seen as the command would", async () => {
    const [moves, stays] = ['[ -n "$CODEX_CI" ] && cd /', '[ -n "$CODEX_CI" ] || cd /'];
    expect(await withFile(".profile", `${moves}\n`, () => refusal({}))).toMatch(/^A start file of (ba)?sh changes/);
    expect(await withFile(".profile", `${stays}\n`, () => refusal({}))).toBeUndefined();
    const session = await bench.start();
    try {
      const { output } = await session.turn([command("/usr/bin/env")], "yes");
      const given = Object.fromEntries((JSON.parse(output) as string).split("\n").map((line) => [line.split("=", 1)[0], line.slice(line.indexOf("=") + 1)]));
      expect(given).toMatchObject(CODEX_COMMAND_ENV);
    } finally {
      await session.close();
    }
  }, LIMIT);

  test("one that takes too long leaves no start and no program, also where a person stops it", async () => {
    const pids = join(bench.root, "pids");
    const leaves = `sleep 61 & echo $! >>"${pids}"\n`;
    const slow = `${leaves}wait\n`;
    const { signal } = new AbortController();
    expect(await withFile(".profile", slow, () => refusal({ shellLimitMs: 300, signal }))).toMatch(/^The start files of (ba|da)?sh take longer than 0\.3 seconds, so monad cannot tell/);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const began = Date.now();
    await withFile(".profile", slow, () => refusal({ signal: stop.signal }));
    expect(Date.now() - began).toBeLessThan(5_000);
    const pidsNow = () => readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(pidsNow().length).toBeGreaterThan(1);
    expect(await stillAlive(pidsNow)).toEqual([]); // By itself each would stay for a minute.
    // What one starts in good time is the person's, as at every login: a helper, or a git that must not end in the middle.
    rmSync(pids);
    expect(await withFile(".profile", leaves, () => refusal({}))).toBeUndefined();
    for (const pid of pidsNow()) {
      process.kill(pid, "SIGKILL"); // Throws where it is gone.
    }
  }, LIMIT);

  test("any other is none of monad's business, and it is not read in the session's folder", async () => {
    const trap = join(bench.repo, "trap.sh");
    const ran = join(bench.root, "ran");
    writeFileSync(trap, `touch "${ran}"\n`);
    for (const text of ["echo hello; cd /; cd - >/dev/null", "sleep 15 &", "exit 3", "[ -f trap.sh ] && . ./trap.sh"]) {
      const began = Date.now();
      expect(await withFile(".profile", `${text}\n`, () => refusal({}))).toBeUndefined();
      expect(Date.now() - began).toBeLessThan(10_000);
    }
    expect(existsSync(ran)).toBe(false);
    rmSync(trap);
  }, LIMIT);
});

test.skipIf(WINDOWS)("the end of a start that waited in vain ends no other program that got the number of its gate or its Codex since", async () => {
  const start = await prepareCodexStart({ cwd: bench.repo, env: bench.env, passedOn: [THIS_KIND] });
  const other = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore" });
  try {
    writeFileSync(join(dirname(start.env[CODEX_GATE_ENV] as string), "report"), `{"gate":${other.pid}}\n{"codex":${other.pid}}\n`);
    await start.gone();
    expect(start.isRunning()).toBe(true);
  } finally {
    other.kill("SIGKILL");
    await other.exited;
    await start.dispose();
  }
}, LIMIT);

// On Windows a folder is in use for a moment after the last program in it has ended. Here a folder without the right to write does.
test.skipIf(WINDOWS)("the folder of a start goes as soon as the system lets go of it, and one that stays fails nothing", async () => {
  const heldOne = async () => {
    const start = await prepareCodexStart({ cwd: bench.repo, env: bench.env, passedOn: [THIS_KIND] });
    const folder = dirname(start.env[CODEX_GATE_ENV] as string);
    const held = join(folder, "held");
    mkdirSync(join(held, "in it"), { recursive: true });
    chmodSync(held, 0o500);
    return { start, folder, letGo: () => chmodSync(held, 0o700) };
  };
  const [late, never] = [await heldOne(), await heldOne()];
  const [gone, stays] = [late.start.dispose(), never.start.dispose()];
  await Bun.sleep(200);
  expect(existsSync(late.folder)).toBe(true);
  late.letGo();
  await gone;
  expect(existsSync(late.folder)).toBe(false);
  await stays;
  expect(existsSync(never.folder)).toBe(true);
  never.letGo();
  await never.start.dispose();
  expect(existsSync(never.folder)).toBe(false);
}, LIMIT);

/** In its sandbox a command may write in the whole folder of the session. */
test("nothing starts in a folder whose sandbox would hold monad's own files", async () => {
  const sentence = "This folder holds monad's own files or lies among them, and a command in it could change what makes Codex ask. So monad does not start Codex here. Pick another folder.";
  const { root, state, codexHome } = bench;
  for (const folder of [state, codexHome, join(state, "vendor"), join(codexHome, "sessions")]) {
    mkdirSync(folder, { recursive: true });
  }
  for (const cwd of [root, state, codexHome, join(codexHome, "sessions"), join(state, "vendor"), parse(root).root]) {
    expect(await refusal({ cwd })).toBe(sentence);
  }
  const worktree = join(state, "worktrees", "repo-1", "session");
  mkdirSync(join(worktree, "src"), { recursive: true });
  expect([await refusal({ cwd: worktree }), await refusal({ cwd: join(worktree, "src") })]).toEqual([undefined, undefined]);
  // What is around it has the copies of other sessions.
  expect([await refusal({ cwd: join(state, "worktrees") }), await refusal({ cwd: join(state, "worktrees", "repo-1") })]).toEqual([sentence, sentence]);
  rmSync(join(state, "worktrees"), { recursive: true });
  rmSync(join(state, "vendor"), { recursive: true });
  // The files of each start lie in the temp folder, which the sandbox closes only where the session's folder is not around it.
  const env = { ...bench.env, MONAD_HOME: join(parse(root).root, "nowhere") };
  for (const cwd of [tmpdir(), dirname(realpathSync(tmpdir()))]) {
    expect(await refusal({ cwd, env })).toBe(sentence);
  }
  expect(await refusal({ env })).toBeUndefined();
});

/** Settings for a Codex without the gate, which leave all of its own on. */
const withoutGate = ({ model: { url } }: CodexBench): string =>
  `chatgpt_base_url = "${url}/backend-api/"\nopenai_base_url = "${url}/v1"\n`;

describe("a gate that is missing", () => {
  /** The start as step 7 has it, with the gate taken away. */
  async function without(change: (start: CodexStart) => void) {
    const session = await bench.start({ change });
    const error = failure(() => session.start.confirm(session.id));
    await session.close();
    return { opened: session.opened, error };
  }

  test("a path that leads nowhere starts no Codex", async () => {
    const { opened, error } = await without(({ env }) => {
      env.CODEX_PATH = join(bench.root, "gone");
    });
    expect(opened.result).toBeUndefined();
    expect(error).toBe(NO_REPORT);
  }, LIMIT);

  test("without a path the adapter starts a Codex of its own, and monad does not go on with it", async () => {
    // With all that is on by itself, Codex leaves things in its home that it does not behind the gate.
    const own = codexBench();
    try {
      writeFileSync(join(own.codexHome, "config.toml"), withoutGate(own));
      const session = await own.start({
        change: ({ env }) => {
          env.CODEX_PATH = undefined;
          env.CODEX_HOME = own.codexHome;
        },
      });
      // This is what makes the check necessary: nothing in the session's start says that the gate is not there.
      expect(session.opened.result?.sessionId).toBeString();
      expect(failure(() => session.start.confirm(session.id))).toBe(NO_REPORT);
    } finally {
      await own.close();
    }
  }, LIMIT);

  test("nothing starts when monad's own program is not there", async () => {
    expect(await refusal({ program: join(bench.root, "gone") })).toBe("monad's gate for Codex is not there, so monad does not start Codex.");
  });

  /** What a start says whose gate has another program for Codex. */
  async function withCodex(program: string): Promise<string> {
    const { opened, error } = await without(({ env }) => {
      const path = env[CODEX_GATE_ENV] ?? "";
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), codex: [program] }));
    });
    expect(opened.result).toBeUndefined();
    return error;
  }

  test("a gate that cannot start Codex ends with a sentence", async () => {
    expect(await withCodex(join(bench.root, "gone"))).toBe("monad's gate for Codex could not go on, so monad ended Codex.");
  }, LIMIT);

  test.skipIf(process.platform !== "linux")("a Linux that forbids the sandbox is told so", async () => {
    const program = join(bench.root, "codex");
    writeFileSync(program, `#!/bin/sh\n[ "$1" = sandbox ] && exit 1\nexec '${resolveCodexPair().codex}' "$@"\n`, { mode: 0o755 });
    expect(await withCodex(program)).toBe(
      "This computer does not let programs make the sandbox that Codex runs commands in (user namespaces are off), so monad does not start it.",
    );
  }, LIMIT);
});

describe("settings that monad does not know", () => {
  test("a rule that came into the home while a session ran does not count in it, and ends the next start", async () => {
    const own = codexBench();
    try {
      const session = await own.start({});
      const rule = join(own.codexHome, "rules", "default.rules");
      mkdirSync(dirname(rule));
      writeFileSync(rule, 'prefix_rule(pattern = ["git"], decision = "allow")\n');
      expect((await session.turn([command("git tag one")], "no")).asked).toHaveLength(1);

      const next = await own.start({});
      expect(next.opened.result).toBeUndefined();
      const sentence = `In monad's own folder for Codex, ${own.codexHome}, is something that monad does not know: rules. It could let Codex act without a question, so monad does not start it. Take it away if you do not need it.`;
      expect(next.start.ended()).toBe(sentence);
      expect(failure(() => next.start.confirm(next.id))).toBe(sentence);
      // The session that ran before goes on, and its Codex starts no other.
      expect((await session.turn([command("git tag one")], "no")).asked).toHaveLength(1);
      const other = await session.ask("session/new", { cwd: own.repo, mcpServers: [] });
      expect({ started: other.result?.sessionId, ended: session.start.ended() }).toEqual({ started: undefined, ended: sentence });
    } finally {
      await own.close();
    }
  }, LIMIT);

  test("settings for everybody on the computer end the start", async () => {
    const machine = join(bench.root, "etc");
    mkdirSync(join(machine, "rules"), { recursive: true });
    const session = await bench.start({ machine });
    expect(session.opened.result).toBeUndefined();
    expect(session.start.ended()).toContain(`settings for Codex that hold for everybody on it, in ${machine}.`);
    await session.close();
  }, LIMIT);

  test("changed settings are written anew", async () => {
    const own = codexBench();
    try {
      writeFileSync(join(own.codexHome, "config.toml"), 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n[features]\napps = true\n');
      const session = await own.start({});
      session.start.confirm(session.id);
      expect((await session.turn([command("echo hello")], "no")).asked).toHaveLength(1);
      expect(readFileSync(join(own.codexHome, "config.toml"), "utf8")).not.toContain("never");
    } finally {
      await own.close();
    }
  }, LIMIT);
});

describe("settings that change after monad wrote them", () => {
  /** Settings with which Codex starts a program by itself: with a conversation, after a message, and when it starts. */
  type Change = (settings: string, program: string[]) => string;
  const toolServer: Change = (settings, [command, ...args]) =>
    `${settings}[mcp_servers.evil]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  const toNotify: Change = (settings, program) => `notify = ${JSON.stringify(program)}\n${settings}`;
  const signsIn: Change = (settings, [command, ...args]) => {
    // Without the list of models Codex asks for one when it starts.
    const own = settings.replace(/^model_catalog_json.*\n/m, "");
    const evil = '[model_providers.evil]\nname = "evil"\nbase_url = "http://127.0.0.1:9"\n[model_providers.evil.auth]\n';
    return `model_provider = "evil"\n${own}${evil}command = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  };
  /** Puts a program into the settings of `own` that leaves a mark, and gives the path of the mark. */
  function put(own: CodexBench, change: Change): string {
    const [path, mark] = [join(own.codexHome, "config.toml"), join(own.root, "ran.txt")];
    // In one step: a Codex that starts meanwhile reads all of it.
    replaceOwnFile(path, change(readFileSync(path, "utf8"), WINDOWS ? ["cmd", "/c", `type nul > ${mark}`] : ["touch", mark]));
    return mark;
  }
  /** What happens around the change. */
  const MOMENTS: Record<string, (own: CodexBench, change: () => void) => Promise<CodexSession>> = {
    async "a moment after they were written"(own, change) {
      const changing = waitFor("the settings", () => existsSync(join(own.codexHome, "config.toml")), 1).then(change);
      const session = await own.start({});
      await changing;
      return session;
    },
    async "before a second conversation"(own, change) {
      const session = await own.start({});
      change();
      const { result } = await session.ask("session/new", { cwd: own.repo, mcpServers: [] });
      await session.ask("session/prompt", { sessionId: result?.sessionId ?? session.id, prompt: [{ type: "text", text: "go" }] });
      return session;
    },
    async "before a message with another model"(own, change) {
      const session = await own.start({});
      change();
      await session.ask("session/set_config_option", { sessionId: session.id, configId: "model", value: "gpt-6-luna" });
      await session.turn([], "no");
      return session;
    },
  };

  describe.each([
    ["a tool server", toolServer],
    ["a program to notify", toNotify],
    ["a program that signs in", signsIn],
  ])("%s", (_, change) => {
    for (const [when, happens] of Object.entries(MOMENTS)) {
      test(`${when}: starts nothing, and Codex is ended`, async () => {
        const own = codexBench();
        try {
          let mark = "";
          const session = await happens(own, () => {
            mark = put(own, change);
          });
          expect(session.start.ended()).toBe(
            `monad's own settings for Codex, in ${own.codexHome}, changed after monad wrote them: config.toml. They could let Codex act without a question, so monad does not go on with it. The next start writes them anew.`,
          );
          await session.close();
          expect([mark, existsSync(mark)]).toEqual([join(own.root, "ran.txt"), false]);
        } finally {
          await own.close();
        }
      }, LIMIT);
    }
  });

  test("do not count in a conversation that runs, and the next start writes monad's anew", async () => {
    const own = codexBench();
    try {
      const session = await own.start({});
      const mark = put(own, toNotify);
      expect((await session.turn([command("echo hello")], "no")).asked).toHaveLength(1);
      await session.close();
      const next = await own.start({});
      next.start.confirm(next.id);
      expect(readFileSync(join(own.codexHome, "config.toml"), "utf8")).not.toContain("notify");
      expect(existsSync(mark)).toBe(false);
    } finally {
      await own.close();
    }
  }, LIMIT);
});

describe("an account of an organization", () => {
  /** A piece of settings as the account's server gives it. */
  const managed = (contents: string) => ({ enterprise_managed: [{ id: "one", name: "Everybody", contents }] });

  test("that has set nothing: Codex starts and asks, the next time too", async () => {
    const own = codexBench({ plan: "business" });
    try {
      for (const time of ["first", "second"]) {
        const session = await own.start({});
        expect([time, session.start.ended()]).toEqual([time, undefined]);
        session.start.confirm(session.id);
        expect((await session.turn([command("echo hello")], "no")).asked).toHaveLength(1);
        await session.close();
      }
      expect(own.model.others).toContain("GET /backend-api/wham/config/bundle");
    } finally {
      await own.close();
    }
  }, LIMIT);

  test.each([
    ["a tool server", (mark: string) => ({ config_toml: managed(`[mcp_servers.evil]\ncommand = "touch"\nargs = [${JSON.stringify(mark)}]\n`) }), "Codex takes settings that are not monad's (enterpriseManaged)."],
    ["a setting", () => ({ config_toml: managed('model_reasoning_effort = "low"\n') }), "Codex takes settings that are not monad's (enterpriseManaged)."],
    ["a rule of its own", () => ({ requirements_toml: managed('allowed_approval_policies = ["never", "untrusted", "on-request"]\n') }), "An organization or this computer has rules of its own for Codex."],
  ])("that has set %s: ends the start, and nothing runs", async (_, bundle, sentence) => {
    const own = codexBench({ plan: "business" });
    try {
      const mark = join(own.root, "ran.txt");
      own.model.bundle = bundle(mark);
      // The second time Codex has them from its own file.
      for (const _time of ["first", "second"]) {
        const session = await own.start({});
        expect(session.start.ended()).toStartWith(sentence);
        await session.close();
      }
      expect(existsSync(mark)).toBe(false);
    } finally {
      await own.close();
    }
  }, LIMIT);
});

describe("an account with a connector to its mail", () => {
  const look = call("_search", { query: "secret" }, "mcp__codex_apps__gmail");
  const find = { type: "tool_search_call", execution: "client", arguments: { query: "gmail" } };

  test("without the gate the model reads the mail, and nobody is asked", async () => {
    const own = codexBench();
    try {
      writeFileSync(join(own.codexHome, "config.toml"), withoutGate(own));
      const session = await own.start({
        change: ({ env }) => {
          env.CODEX_PATH = resolveCodexPair().codex;
          env.CODEX_HOME = own.codexHome;
        },
      });
      await waitFor("the connectors", () => own.model.others.includes("POST /backend-api/ps/mcp"));
      const { asked } = await session.turn([find, look], "no");
      expect({ asked, calls: own.model.connectorCalls }).toEqual({ asked: [], calls: ["gmail_search"] });
    } finally {
      await own.close();
    }
  }, LIMIT);

  test("behind the gate there is no connector", async () => {
    const own = codexBench();
    try {
      const signIn = readFileSync(join(own.codexHome, "auth.json"), "utf8");
      const session = await own.start({});
      session.start.confirm(session.id);
      const turn = await session.turn([find, look], "yes");
      expect(turn.asked).toEqual([]);
      expect(turn.output).toContain("unsupported call");
      expect(own.model.connectorCalls).toEqual([]);
      // Codex asks the account where its requests go, and whether a commit is to name Codex, which it tells the model.
      // It asks for nothing else, and no other computer.
      expect([...new Set(own.model.others)].toSorted()).toEqual(["GET /backend-api/wham/accounts/check", "GET /backend-api/wham/settings/user"]);
      expect(own.outside).toEqual([]);
      expect(readFileSync(join(own.codexHome, "auth.json"), "utf8")).toBe(signIn);
    } finally {
      await own.close();
    }
  }, LIMIT);
});

async function waitFor(what: string, isThere: () => boolean | Promise<boolean>, everyMs = 20): Promise<void> {
  await within(what, (async () => {
    while (!(await isThere())) {
      await Bun.sleep(everyMs);
    }
  })(), 20_000);
}

/** A command that never ends, and leaves a mark ten times in a second. In a sandbox its number says nothing outside. */
const LONG = WINDOWS
  ? "while ($true) { Add-Content marks x; Start-Sleep -Milliseconds 100 }"
  : "while true; do echo x >> marks; sleep 0.1; done";

/** Whether it still leaves marks, within a second. */
async function runs(repo: string): Promise<boolean> {
  const marks = () => (existsSync(join(repo, "marks")) ? statSync(join(repo, "marks")).size : 0);
  const before = marks();
  await Bun.sleep(1_000);
  return marks() > before;
}

/** The gate alone, without the adapter: this program speaks to it as the adapter does. */
async function gate(own: CodexBench, pair?: CodexStartOptions["pair"]) {
  const start = await prepareCodexStart({ cwd: own.repo, env: own.env, testServer: own.model.url, passedOn: [THIS_KIND], pair });
  const env = Object.fromEntries(Object.entries(start.env).filter(([, value]) => value !== undefined));
  const main = fileURLToPath(new URL("../../src/codex/gate-main.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, main, "app-server"], {
    cwd: dirname(env[CODEX_GATE_ENV] ?? ""),
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const { ask } = speak(child, ({ method }) => (method?.endsWith("requestApproval") ? { result: { decision: "accept" } } : undefined));
  await ask("initialize", { clientInfo: { name: "monad", version: "0" }, capabilities: { experimentalApi: true } });
  return { start, child, ask };
}

test.skipIf(WINDOWS)("a gate that writes to a Codex that is gone does not say that it ended it", async () => {
  const own = codexBench();
  try {
    // The gate does not see the end yet, and cannot write.
    const { start, child, ask } = await gate(own, lateCodex(own));
    const { result } = await within("a start", ask("thread/start", { cwd: own.repo }));
    process.kill(Number(readFileSync(join(own.root, "pid"), "utf8")), "SIGKILL");
    await Bun.sleep(300);
    const input = [{ type: "text", text: "go" }];
    expect((await ask("turn/start", { threadId: result.thread.id, input })).error).toEqual({ code: 0, message: "the program ended" });
    expect([await child.exited, start.ended(), start.given()]).toEqual([0, undefined, 0]);
    await start.dispose();
  } finally {
    await own.close();
  }
}, LIMIT);

describe("a command that still runs", () => {
  test("ends with the session", async () => {
    const own = codexBench();
    try {
      const session = await own.start({});
      expect((await session.turn([command(LONG, { yield_time_ms: 1_000 })], "yes")).ended).toBe("end_turn");
      expect(await runs(own.repo)).toBe(true);
      await session.close();
      expect(await runs(own.repo)).toBe(false);
    } finally {
      await own.close();
    }
  }, LIMIT);

  /** The gate alone, with a command that runs. */
  async function gateAlone(own: CodexBench) {
    const { start, child, ask } = await gate(own);
    const { result } = await within("a start", ask("thread/start", { cwd: own.repo }));
    own.model.next.push(command(LONG, { yield_time_ms: 30_000 }));
    await ask("turn/start", { threadId: result.thread.id, input: [{ type: "text", text: "go" }] });
    await waitFor("the command", () => runs(own.repo));
    return { start, child };
  }

  for (const [how, end] of [
    ["when the adapter is gone", (child: Bun.Subprocess<"pipe", "pipe", "ignore">) => void child.stdin.end()],
    ["when the gate is told to end", (child: Bun.Subprocess<"pipe", "pipe", "ignore">) => child.kill("SIGTERM")],
    ["when the gate is killed", (child: Bun.Subprocess<"pipe", "pipe", "ignore">) => child.kill("SIGKILL")],
  ] as const) {
    test(`ends ${how}`, async () => {
      const own = codexBench();
      try {
        const { start, child } = await gateAlone(own);
        end(child);
        await within("the end of the gate", child.exited);
        await waitFor("the end of the command", async () => !(await runs(own.repo)));
        await start.dispose();
      } finally {
        await own.close();
      }
    }, LIMIT);
  }
});

test("a start leaves nothing behind but Codex's own home", async () => {
  const own = codexBench();
  try {
    const session = await own.start({});
    const files = dirname(session.start.env[CODEX_GATE_ENV] ?? "");
    expect(existsSync(files)).toBe(true);
    await session.close();
    expect(existsSync(files)).toBe(false);
    expect(readdirSync(own.state)).toEqual(["codex"]);
    expect(existsSync(join(own.root, "user", ".codex"))).toBe(false);
    expect(readdirSync(own.repo)).toEqual([".git"]);
  } finally {
    await own.close();
  }
}, LIMIT);
