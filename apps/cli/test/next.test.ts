import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { aiOf, type NextAi, type RunOptions, SessionStore } from "@aaroncx/engine";
import type { DaemonInfo, NextControlResponse, NextEntry, NextOffer } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bootDaemon, control as ask, endDaemon } from "../../daemon/test/helpers.ts";
import { daemonNextControl, type NextControl, nextUsage, runNext } from "../src/next.ts";
import { type Answer, FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad next`: against a monadd that a test stands in for, and against a real one with a HOME and a state directory of its own, an
 * older one among them.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

type Offered = Omit<NextOffer, "id" | "listed">;
const offer = (runsOn: RunOptions, name: string, more: Partial<Offered> = {}): Offered => ({ ...runsOn, name, ask: `${name} gets this whole chat.`, mark: "company", paid: false, here: false, ready: true, ...more });
const CLAUDE = offer({ backend: "claude-acp" }, "Claude");
const CODEX = offer({ backend: "codex-acp" }, "Codex", { ready: false, hint: "Codex is not signed in." });
const GPT = offer({ backend: "opencode-acp", model: "openai/gpt-x" }, "opencode", { mark: "openai, ChatGPT" });
const GLM = offer({ backend: "opencode-acp", model: "openrouter/z/glm" }, "opencode", { mark: "openrouter, OpenRouter", paid: true });
const QWEN = offer({ backend: "native:ollama/qwen3:8b" }, "qwen3:8b", { here: true });
const LLAMA = offer({ backend: "native:ollama/llama4" }, "llama4", { here: true });
const ALL = [CLAUDE, CODEX, GPT, GLM, QWEN, LLAMA];
/** What whoever takes one off the list has to know of the chats that it has. */
const STAYS = "A chat that another AI has by now stays with it, with each further message, until you run: monad back <session>";

/**
 * A monadd with these who can be on the list. `keeps` says whether what the command writes reaches it, and `claudeDetail` what may have
 * Claude Code talk to another address.
 */
function standIn(offers: Offered[] = ALL, { keeps = true, claudeDetail }: { keeps?: boolean; claudeDetail?: string } = {}): NextControl & { calls: string[]; list_: Array<Omit<NextAi, "ai">> } {
  const calls: string[] = [];
  const state: { list: Array<Omit<NextAi, "ai">> } = { list: [] };
  const isListed = (each: Offered) => state.list.some(({ backend, model, ask, mark }) => backend === each.backend && model === each.model && ask === each.ask && mark === each.mark);
  const answer = (): NextControlResponse => ({
    entries: state.list.map((agreed) => {
      const now = offers.find(({ backend, model }) => backend === agreed.backend && model === agreed.model);
      return { ...agreed, id: aiOf(agreed.backend, agreed.model), paid: now?.paid ?? false, here: now?.here ?? false, ready: now?.ready ?? false, hint: now ? now.hint : claudeDetail && agreed.backend === "claude-acp" ? "Claude may talk to another address than Anthropic's." : `${agreed.name} is not there any more.` };
    }),
    offers: offers.map((each) => ({ ...each, id: aiOf(each.backend, each.model), listed: isListed(each) })),
    database: "/monad.db",
    claudeDetail,
  });
  return {
    calls,
    get list_() {
      return state.list;
    },
    list: async () => answer(),
    keep: async (ids) => {
      calls.push(`keep ${ids.join(" ")}`);
      const kept = ids.flatMap((id) => state.list.find(({ backend, model }) => aiOf(backend, model) === id) ?? []);
      state.list = kept;
      return answer();
    },
    write: (database, entries) => {
      calls.push(`write ${database} ${entries.map(({ backend, model }) => model ?? backend).join(" ")}`);
      if (keeps) {
        state.list = entries;
      }
    },
  };
}

async function run(argv: string[], control: NextControl, options: { interactive?: boolean; answers?: Answer[] } = {}) {
  const terminal = new FakeTerminal(options);
  const code = await runNext(argv, control, terminal);
  return { code, out: terminal.output, questions: terminal.questions };
}
const failure = async (argv: string[], control: NextControl) => await run(argv, control).then(
  () => undefined,
  (error: Error) => error.message,
);

describe("set", () => {
  test("shows who gets the chats and what it means, takes one exact word, and writes the list itself", async () => {
    const monadd = standIn();
    const { code, out, questions } = await run(["set", "opencode-acp=openrouter/z/glm", "codex"], monadd, { answers: ["AGREE"] });
    expect([code, questions, monadd.calls]).toEqual([0, ["> "], ["write /monad.db openrouter/z/glm codex-acp", "keep opencode-acp:openrouter codex-acp"]]);
    expect(out).toBe(`Where an AI has reached its limit, the first of these that can is to go on with the chat:

  1. opencode (opencode-acp=openrouter/z/glm), paid by use
     opencode gets this whole chat.
  2. Codex (codex-acp)
     Codex gets this whole chat.
     Not now: Codex is not signed in.

This holds for each of them:
- Until you take it off the list it goes on in every chat of yours where another AI reaches its limit, older chats too: at the top of a registered folder, in a copy of one, and in a chat without a folder. Left out are folders below a registered one, folders that are not registered or were only picked on a phone, reviews, fixes, pull requests and mixed sessions.
- It gets your messages, the answers and what was done, but not the private thinking of the first. From what was there before, monad removes the passwords and keys that it recognizes, and any other goes along. The message at the limit and the text files in it stay as they are: a password or a key in there goes along.
- It may read files again, very long chats are shortened, and a local model is weaker.
- It asks before it acts, also where nothing asked before.
- It keeps each chat that it goes on in, also once the limit is over and after you took it off the list. Each further message goes to it, and is paid for as it says above, until you run: monad back <session>

Claude reports no limit while paid extra usage is on in your Claude account and not used up. Nobody goes on then, and you pay. If you want another AI to go on instead, switch extra usage off in your Claude account. Codex does the same with credits that you bought beside your ChatGPT plan: another AI goes on only once those are used up too. With an API key nobody goes on for either of them. For opencode another AI goes on only where opencode names the limit of a ChatGPT plan, or a wait of more than five minutes. So a used-up plan there, such as one of GitHub Copilot or xAI, can just stop the chat.

Type AGREE to go on.
> 
The list is: opencode (opencode-acp=openrouter/z/glm), Codex (codex-acp). To switch it off: monad next off
`);
    // What is written down is what the person read.
    const agreedAt = expect.any(String);
    expect(monadd.list_).toEqual([
      { backend: "opencode-acp", model: "openrouter/z/glm", effort: undefined, name: "opencode", ask: GLM.ask, mark: GLM.mark, agreedAt },
      { backend: "codex-acp", model: undefined, effort: undefined, name: "Codex", ask: CODEX.ask, mark: CODEX.mark, agreedAt },
    ]);
  });

  test("another word, an empty line and Ctrl-C change nothing", async () => {
    for (const [answer, ends] of [["agree", 1], ["AGREE ", 1], ["", 1], ["y", 1], [undefined, 130]] as const) {
      const monadd = standIn();
      const { code, out } = await run(["set", "codex"], monadd, { answers: [answer] });
      expect([answer, code, monadd.calls]).toEqual([answer, ends, []]);
      expect(out).toEndWith("Nothing was changed.\n");
    }
  });

  test("another order and a shorter list need no word, and whoever comes new or changed does", async () => {
    const monadd = standIn();
    await run(["set", "codex", "claude", QWEN.backend], monadd, { answers: ["AGREE"] });
    expect((await run(["set", "claude", "codex", QWEN.backend], monadd)).out).toBe("The list is: Claude (claude-acp), Codex (codex-acp), qwen3:8b (native:ollama/qwen3:8b). To switch it off: monad next off\n");
    monadd.calls.splice(0);
    // Also where nobody is at a terminal.
    expect((await run(["set", QWEN.backend, "codex"], monadd, { interactive: false })).out).toBe(`The list is: qwen3:8b (native:ollama/qwen3:8b), Codex (codex-acp). To switch it off: monad next off\nNot on the list any more: Claude (claude-acp). ${STAYS}\n`);
    expect(monadd.calls).toEqual(["keep native:ollama codex-acp"]);
    // One that is away is not lost by that, and nobody can be told of it what they would agree to.
    const away = standIn([CODEX, CLAUDE]);
    away.list_.push({ ...GPT, agreedAt: "" }, { ...CODEX, agreedAt: "" });
    expect((await run(["set", "codex", "opencode-acp=openai/gpt-x"], away)).code).toBe(0);
    expect(away.list_.map(({ backend }) => backend)).toEqual(["codex-acp", "opencode-acp"]);
    expect(await failure(["set", "codex", "codex"], away)).toBe("codex-acp is there twice");
    const other = await run(["set", LLAMA.backend], monadd, { answers: ["AGREE"] });
    expect(other.out).toContain("\nNot on the list any more: qwen3:8b (native:ollama/qwen3:8b), Codex (codex-acp).\nType AGREE to go on.\n");
    expect(monadd.list_.map(({ backend }) => backend)).toEqual([LLAMA.backend]);
    // Two can have one name, and the one that comes is not to read like the one that goes.
    const models = standIn();
    await run(["set", "opencode=openai/gpt-x"], models, { answers: ["AGREE"] });
    const swapped = await run(["set", "opencode=openrouter/z/glm"], models, { answers: ["AGREE"] });
    expect(swapped.out).toContain("\nNot on the list any more: opencode (opencode-acp=openai/gpt-x).\n");
    expect(swapped.out).toEndWith(`The list is: opencode (opencode-acp=openrouter/z/glm). To switch it off: monad next off\nNot on the list any more: opencode (opencode-acp=openai/gpt-x). ${STAYS}\n`);
    // It is on the list, and leads to another server by now.
    const moved = standIn([{ ...QWEN, mark: "another" }]);
    moved.list_.push({ ...QWEN, agreedAt: "" });
    expect((await run(["set", QWEN.backend], moved, { answers: [""] })).questions).toEqual(["> "]);
  });

  test("whoever adds one keeps another that is away, as they agreed to it", async () => {
    const away = standIn([CODEX, CLAUDE]);
    const then = "2026-12-01T00:00:00.000Z";
    const gpt = { ...GPT, ask: "OpenAI gets this whole chat.", mark: "openai, ChatGPT", agreedAt: then };
    away.list_.push(gpt);
    const { code, out } = await run(["set", "claude", "opencode=openai/gpt-x"], away, { answers: ["AGREE"] });
    expect(code).toBe(0);
    expect(out).toContain("  2. opencode (opencode-acp=openai/gpt-x)\n     OpenAI gets this whole chat.\n     Not now: opencode is not there any more.\n");
    expect(out).not.toContain("Not on the list any more");
    expect(away.list_.map(({ backend, model, ask, mark, agreedAt }) => [backend, model, ask, mark, agreedAt === then])).toEqual([
      ["claude-acp", undefined, CLAUDE.ask, CLAUDE.mark, false],
      ["opencode-acp", "openai/gpt-x", gpt.ask, gpt.mark, true],
    ]);
    // Another model of the same one is not on the list, and is not there.
    expect(await failure(["set", "claude", "opencode=openai/gone"], away)).toContain('opencode has no model "openai/gone" here');
  });

  test("asks nobody without a terminal, and has no flag for that", async () => {
    const monadd = standIn();
    expect(await run(["set", "codex"], monadd, { interactive: false })).toEqual({ code: 1, out: "monad next set needs a terminal: a person reads what it means and types a word.\n", questions: [] });
    expect(await failure(["set", "codex", "--yes"], monadd)).toContain("needs the id of each AI");
    expect(monadd.calls).toEqual([]);
  });

  test("whoever cannot be on the list is named before anybody reads on", async () => {
    const wrong: Array<[string[], string]> = [
      [["set"], "monad next set needs the id of each AI that is to go on, the first one first. Who can be on the list shows: monad next"],
      [["set", "codex", "native:ollama/gone"], '"native:ollama/gone" cannot be on the list: monad does not have it here. Who can be on it shows: monad next'],
      [["set", "a\u001b[2Jb"], '"a\\u{1b}[2Jb" cannot be on the list: monad does not have it here. Who can be on it shows: monad next'],
      [["set", "opencode"], "opencode needs a model. Name one as opencode-acp=<provider>/<model>. What there is shows: monad harness models opencode"],
      [["set", "opencode-acp"], "opencode needs a model. Name one as opencode-acp=<provider>/<model>. What there is shows: monad harness models opencode"],
      [["set", "opencode=openai/gone"], 'opencode has no model "openai/gone" here. Name one as opencode-acp=<provider>/<model>. What there is shows: monad harness models opencode'],
      [["set", "codex", "codex-acp"], "codex-acp is there twice"],
      [["set", QWEN.backend, LLAMA.backend], "native:ollama/qwen3:8b and native:ollama/llama4 cannot both be on the list: two models of one provider reach their limit together"],
    ];
    for (const [argv, message] of wrong) {
      const monadd = standIn();
      expect([argv, await failure(argv, monadd), monadd.calls]).toEqual([argv, message, []]);
    }
    // A file that nobody can read is no proof of another address, and nor is a Claude Code that did not answer: the person has to hear which one it is.
    const why = "Claude cannot be on the list: monad does not know for certain that Claude Code talks to Anthropic itself here, so nobody can say who would get your chats";
    expect(await failure(["set", "claude"], standIn([CODEX]))).toBe(why);
    const unread = standIn([CODEX], { claudeDetail: "monad cannot read /home/me/.claude/settings.json." });
    expect(await failure(["set", "claude"], unread)).toBe(`${why}. monad cannot read /home/me/.claude/settings.json.`);
    const named = standIn([CODEX], { claudeDetail: "/home/me/.claude/settings.json sets ANTHROPIC_BASE_URL." });
    named.list_.push({ ...CLAUDE, agreedAt: "" }, { ...CODEX, agreedAt: "" });
    expect((await run([], named)).out).toContain(`  1. Claude (claude-acp)
     Not now: Claude may talk to another address than Anthropic's.
     /home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.
     Claude gets this whole chat.
  2. Codex (codex-acp)
     Not now: Codex is not signed in.
     Codex gets this whole chat.
`);
  });

  test("says that the list is written where monadd is gone by then", async () => {
    const monadd = standIn();
    monadd.keep = async () => {
      throw new Error("Unable to connect.");
    };
    const { code, out } = await run(["set", "codex"], monadd, { answers: ["AGREE"] });
    expect([code, monadd.list_.map(({ backend }) => backend)]).toEqual([1, ["codex-acp"]]);
    expect(out).toEndWith("> \nWhat you agreed to is written and counts, but monadd did not confirm it: Unable to connect.\nThe list that it has shows: monad next\n");
    // Nothing was written for another order, so there the error says it all.
    expect(await failure(["set", "codex"], monadd)).toBe("Unable to connect.");
  });

  test("says so when monadd does not have the list afterwards", async () => {
    const { code, out } = await run(["set", "codex"], standIn(ALL, { keeps: false }), { answers: ["AGREE"] });
    expect([code, out.split("\n").at(-2)]).toEqual([1, "monadd does not have this list. See the one that it has with: monad next"]);
  });
});

describe("the list", () => {
  test("where it is empty, says so and who can be on it", async () => {
    expect((await run([], standIn())).out).toBe(`Nobody goes on where an AI has reached its limit: the chat stops there.

These can be on the list:
  claude-acp
  codex-acp
     Not now: Codex is not signed in.
  opencode-acp=<provider>/<model>
     2 models, some paid by use. To see them:
     monad harness models opencode
  native:ollama/qwen3:8b
  native:ollama/llama4
If one is missing here, this says why: monad harness

To have some go on, the first one first: monad next set <id> ...
`);
    // Each on a line of its own, so that one long name pushes nothing out of a phone's terminal.
    const long = "native:ollama/hf.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M";
    const { out } = await run([], standIn([CODEX, GLM, offer({ backend: long }, long.slice("native:ollama/".length)), offer({ backend: "native:openai/gpt-x" }, "gpt-x", { paid: true })]));
    expect(out).toContain(`  opencode-acp=<provider>/<model>\n     1 model, paid by use. To see it:\n     monad harness models opencode\n  ${long}\n  native:openai/gpt-x, paid by use\n`);
    expect(out.split("\n").filter((line) => line.startsWith("  ") && !line.includes(long) && line.length > 45)).toEqual([]);
    expect((await run([], standIn([]))).out).toContain("Nobody else can be on the list now. What is missing shows: monad harness\n");
  });

  test("says how each one stands, also of one that is not there any more, what they get, and that Claude can have no limit", async () => {
    const monadd = standIn([CLAUDE, CODEX, GLM]);
    monadd.list_.push({ ...QWEN, agreedAt: "" }, { ...GLM, agreedAt: "" }, { ...CODEX, agreedAt: "" });
    const { code, out } = await run([], monadd);
    expect([code, out]).toEqual([0, `Where an AI has reached its limit, the first of these that can goes on with the chat:

  1. qwen3:8b (native:ollama/qwen3:8b)
     Not now: qwen3:8b is not there any more.
     qwen3:8b gets this whole chat.
  2. opencode (opencode-acp=openrouter/z/glm), paid by use
     Ready.
     opencode gets this whole chat.
  3. Codex (codex-acp)
     Not now: Codex is not signed in.
     Codex gets this whole chat.

Claude reports no limit while paid extra usage is on in your Claude account and not used up. Nobody goes on then, and you pay. If you want another AI to go on instead, switch extra usage off in your Claude account. Codex does the same with credits that you bought beside your ChatGPT plan: another AI goes on only once those are used up too. With an API key nobody goes on for either of them. For opencode another AI goes on only where opencode names the limit of a ChatGPT plan, or a wait of more than five minutes. So a used-up plan there, such as one of GitHub Copilot or xAI, can just stop the chat.

These can be on the list:
  claude-acp
If one is missing here, this says why: monad harness

To change the list: monad next set <id> ...
To switch it off: monad next off
`]);
  });

  test("off needs no word and no terminal", async () => {
    const monadd = standIn();
    monadd.list_.push({ ...CODEX, agreedAt: "" });
    expect(await run(["off"], monadd, { interactive: false })).toEqual({ code: 0, out: `Nobody goes on any more: a chat stops where its AI has reached its limit. ${STAYS}\n`, questions: [] });
    expect([monadd.calls, monadd.list_]).toEqual([["keep "], []]);
    expect(await failure(["off", "codex"], monadd)).toContain("monad next off takes nothing else");
  });

  test("its help, and a word that it does not know", async () => {
    expect((await run(["--help"], standIn())).out).toBe(`${nextUsage()}\n`);
    expect(await failure(["add"], standIn())).toBe(`unknown next command add\n\n${nextUsage()}`);
  });
});

test("against a real monadd: the word, what it has then, another order by a request, the help, and off", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-cli-next-")));
  cleanups.push(() => removeDir(root));
  const home = join(root, "home");
  mkdirSync(home);
  // In another place than the one that this command would take by itself.
  const database = join(root, "elsewhere", "kept.db");
  const daemon = await bootDaemon(home, { MONAD_APP_TEST: "1", MONAD_CLAUDE_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --auth-status=authenticated` }, ["--app-port", "0", "--db", database]);
  cleanups.push(() => endDaemon(daemon));
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
  const control = daemonNextControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info });
  const before = await control.list();
  expect([before.entries, before.database]).toEqual([[], database]);
  expect(before.offers.find(({ id }) => id === "claude-acp")).toMatchObject({ name: "Claude", ready: true, listed: false, mark: "company" });

  const { code, out } = await run(["set", "claude"], control, { answers: ["AGREE"] });
  expect([code, out.split("\n").at(-2)]).toEqual([0, "The list is: Claude (claude-acp). To switch it off: monad next off"]);
  expect(out).toContain("Anthropic gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. It counts toward your Claude plan. With an API key, or with paid extra usage, you pay by use.");
  // Another program has the file open, which is how the command writes there too.
  const store = new SessionStore({ dbPath: database });
  cleanups.push(() => store.close());
  expect(store.next.list()).toMatchObject([{ ai: "claude-acp", mark: "company", ask: expect.stringContaining("Anthropic gets this whole chat") }]);
  expect((await ask<NextControlResponse>(daemon, "/v1/app/next")).entries.map(({ id, ready }) => [id, ready])).toEqual([["claude-acp", true]]);

  const monad = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], { cwd: root, env: { ...process.env, MONAD_HOME: home, HOME: home, USERPROFILE: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out: stdout + stderr };
  };
  expect(await monad("next", "--help")).toEqual({ code: 0, out: `${nextUsage()}\n` });
  expect((await monad("next")).out).toContain("  1. Claude (claude-acp)\n     Ready.\n");
  expect(await monad("next", "set", "claude")).toEqual({ code: 0, out: "The list is: Claude (claude-acp). To switch it off: monad next off\n" });
  expect((await monad("next", "off")).code).toBe(0);
  expect(store.next.list()).toEqual([]);
  expect(await monad("next", "set", "claude")).toEqual({ code: 1, out: "monad next set needs a terminal: a person reads what it means and types a word.\n" });
  expect(store.next.list()).toEqual([]);
});

test("a real monadd with another program in Claude Code's place offers no Claude, whatever that program says, and why not", async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-cli-next-")));
  cleanups.push(() => removeDir(home));
  const daemon = await bootDaemon(home, { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --auth-status=authenticated` });
  cleanups.push(() => endDaemon(daemon));
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
  const control = daemonNextControl({ url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info });
  expect((await control.list()).offers.some(({ id }) => id === "claude-acp")).toBe(false);
  expect(await failure(["set", "claude"], control)).toEndWith("nobody can say who would get your chats. MONAD_BACKEND_CMD has another program in the place of Claude Code, and monad does not know whom that one talks to.");
});

test("an older monadd is named, and is asked before a person is", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "not found", code: "not_found" }, { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const info = { pid: process.pid, port: server.port as number, startedAt: new Date().toISOString() };
  const control = daemonNextControl({ url: `http://127.0.0.1:${server.port}`, token: "t", info });
  for (const argv of [[], ["set", "codex"], ["off"]]) {
    expect([argv, await failure(argv, control)]).toEqual([argv, "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again."]);
  }
});
