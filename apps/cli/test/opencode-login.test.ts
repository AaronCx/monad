import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENCODE_SIGN_INS, opencodeSignIns, signOutOpencode } from "@aaroncx/backends";
import { THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, signedIn } from "../../../packages/backends/test/fixtures/opencode.ts";
import { OpencodeMonadd } from "../../daemon/test/fixtures/opencode-monadd.ts";
import { waitFor } from "../../daemon/test/helpers.ts";

/**
 * `monad harness login opencode`, `logout opencode` and `models opencode` (decision record 0021): the pinned opencode's own sign-in for
 * monad's own home, at a real terminal, with made-up keys. Whatever it asks for ends at a proxy, so nobody signs in anywhere.
 */

setDefaultTimeout(90_000);

const MAIN = fileURLToPath(new URL("./fixtures/harness-terminal.ts", import.meta.url));
const KEY = "sk-made-up-0123456789abcdef";

let bench: OpencodeBench;
let env: Record<string, string | undefined>;
beforeEach(() => {
  bench = opencodeBench();
  env = { ...bench.env, TERM: "xterm-256color", MONAD_TEST_PROXY: bench.proxy, MONAD_DAEMON_BIN: `${process.execPath} --version` };
});
afterEach(() => bench.close());

/** Takes the colours and the moves of the cursor out of what a terminal gets. */
const plain = (text: string): string => text.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g"), "").replaceAll("\r", "");

/** Runs the command at a terminal of its own. Each of `typed` goes in once the screen has its text. */
async function atTerminal(args: string[], ...typed: Array<[seen: string, keys: string]>): Promise<{ code: number; screen: string }> {
  let raw = "";
  let from = 0;
  const waiting = [...typed];
  const decoder = new TextDecoder();
  const run = Bun.spawn([process.execPath, MAIN, ...args], {
    env,
    terminal: {
      cols: 100,
      rows: 40,
      data(terminal, data) {
        raw += decoder.decode(data, { stream: true });
        const [next] = waiting;
        const at = next === undefined ? -1 : plain(raw).indexOf(next[0], from);
        if (next !== undefined && at !== -1) {
          from = at + next[0].length;
          waiting.shift();
          // The question is on the screen a moment before somebody can type an answer.
          setTimeout(() => terminal.write(next[1]), 200);
        }
      },
    },
  });
  const limit = setTimeout(() => run.kill("SIGKILL"), 60_000);
  const code = await run.exited;
  clearTimeout(limit);
  expect({ waiting, screen: plain(raw) }).toEqual({ waiting: [], screen: expect.any(String) });
  return { code, screen: plain(raw) };
}

/** The same without a terminal. */
async function without(...args: string[]) {
  const run = Bun.spawn([process.execPath, MAIN, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  return { code: await run.exited, stdout, stderr };
}

const names = async () => (await opencodeSignIns({ env: bench.env, passedOn: [THIS_KIND], machine: [] })).names;
const marked = () => existsSync(join(bench.state, "opencode/sign-in"));
const asked = () => new Set(bench.outside.map((line) => line.split(" ")[1]));

describe.skipIf(NOT_HERE)("a key", () => {
  test("a person sees with whom they can sign in and what it costs, picks one, and types the key into opencode itself", async () => {
    const { code, screen } = await atTerminal(["login", "opencode"], ["Number (Enter for none): ", "9\r"], ["Number (Enter for none): ", "2\r"], ["Enter your Anthropic API key", `${KEY}\r`]);
    expect(screen).toContain(
      [
        "opencode works with models of several companies, and you choose with whom you sign in.",
        "",
        "With an API key, which you make on their website. You pay by use:",
        "  1  OpenRouter      models of many companies with one key. OpenRouter passes each chat on to whoever runs the model",
        "  2  Anthropic       the Claude models. A Claude plan does not work here, only a key",
        "  3  OpenAI          the GPT models",
        "  4  Google          the Gemini models",
        "  5  xAI             the Grok models",
        "",
        "With a plan that you have, by a link and a code that you can finish on any device:",
        "  6  ChatGPT         the GPT models with a ChatGPT plan",
        "  7  GitHub Copilot  models of several companies with a Copilot plan. GitHub passes each chat on",
        "  8  SuperGrok       the Grok models with a SuperGrok plan",
        "",
      ].join("\n"),
    );
    expect(screen).toContain("Type a number from 1 to 8, or Enter for none.\n");
    expect(screen).toContain("opencode asks for your Anthropic key now. What you type goes to opencode alone: monad neither sees nor keeps it.\n");
    expect(screen).toEndWith(
      [
        "opencode is signed in with Anthropic for monad. Whether the key is right shows with your first message: nobody has asked Anthropic yet.",
        "Its models: monad harness models opencode",
        "A session: monad run --backend opencode-acp --model <model>",
        "",
      ].join("\n"),
    );
    expect(code).toBe(0);
    expect(screen).not.toContain(KEY.slice(3, 12));
    expect([await names(), marked(), bench.outside]).toEqual([["anthropic"], true, []]);
    // It is where opencode keeps it, and in nothing of monad's.
    const holds = readdirSync(bench.state, { recursive: true, withFileTypes: true }).filter((each) => each.isFile() && readFileSync(join(each.parentPath, each.name), "latin1").includes(KEY));
    expect(holds.map((each) => each.parentPath.slice(bench.state.length)).filter((folder) => !folder.startsWith("/opencode/data/"))).toEqual([]);
    expect(holds.length).toBeGreaterThan(0);
  });

  test.each([
    ["openrouter", "Enter your OpenRouter API key"],
    ["openai", "Enter your OpenAI API key"],
    ["google", "Gemini API key"],
    ["xai", "Manually enter API Key"],
  ])("with the name behind it the command goes there directly: %s", async (name, question) => {
    const { code, screen } = await atTerminal(["login", "opencode", name], [question, `${KEY}\r`]);
    expect([code, screen.includes("With an API key"), screen.includes("You are signed in with")]).toEqual([0, false, false]);
    expect(await names()).toEqual([name]);
    // opencode asks OpenRouter which models it has, and that nobody else is asked anything is so for each.
    expect([...asked()]).toEqual(name === "openrouter" ? ["openrouter.ai:443"] : []);
  });

  test("another sign-in with the same provider takes the place of the first once it is done, and not before", async () => {
    await signedIn(bench, "chatgpt", "openrouter");
    const stopped = await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", "\x03"]);
    expect(stopped.screen).toContain("You are signed in with ChatGPT. This takes its place once it is done.\n");
    expect(stopped.screen).toEndWith("\nThe sign-in did not finish, and nothing changed. Try again with: monad harness login opencode openai\n");
    expect([stopped.code, await names()]).toEqual([1, ["openrouter", "chatgpt"]]);
    expect((await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", `${KEY}\r`])).code).toBe(0);
    expect(await names()).toEqual(["openrouter", "openai"]);
    const again = await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", `${KEY}-two\r`]);
    expect(again.screen).toContain("You are signed in with OpenAI already. This takes its place once it is done.\n");
    const { ids } = await opencodeSignIns({ env: bench.env, passedOn: [THIS_KIND], machine: [] });
    expect(ids).toHaveLength(2);
    // OpenRouter, where somebody is signed in too, is asked nothing for it.
    expect(bench.outside).toEqual([]);
  });
});

describe.skipIf(NOT_HERE)("a link and a code", () => {
  test.each([
    ["chatgpt", "ChatGPT", "auth.openai.com:443"],
    ["copilot", "GitHub Copilot", "github.com:443"],
    ["supergrok", "SuperGrok", "auth.x.ai:443"],
  ])("%s: opencode goes to the one who gives the code, and to nobody else", async (name, title, address) => {
    const { code, screen } = await atTerminal(["login", "opencode", name]);
    expect(screen).toContain(`opencode shows a link and a code for ${title} now. Open the link on any device, type the code there, and come back.\n`);
    // Nobody answers here, so it ends there.
    expect([code, [...asked()]]).toEqual([1, [address]]);
    expect(screen).toEndWith(`\nThe sign-in did not finish, and nothing changed. Try again with: monad harness login opencode ${name}\n`);
    // Nothing is left of it that would have monadd start opencode for a look.
    expect([await names(), marked()]).toEqual([[], false]);
  });
});

describe.skipIf(NOT_HERE)("without a sign-in", () => {
  test("a Claude plan has a sentence of its own, a pipe is no terminal, and Enter changes nothing", async () => {
    const plan =
      "opencode cannot use a Claude plan, and monad has no way around that. For your plan start a session with Claude Code, which is what monad run does by itself. With an API key of Anthropic's, paid by use: monad harness login opencode anthropic\n";
    expect(await without("login", "opencode", "claude")).toEqual({ code: 1, stdout: plan, stderr: "" });
    expect(await without("login", "opencode")).toEqual({ code: 1, stdout: "This needs a terminal, because opencode asks you there. Run it in one: monad harness login opencode\n", stderr: "" });
    expect(existsSync(join(bench.state, "opencode"))).toBe(false);
    const none = await atTerminal(["login", "opencode"], ["Number (Enter for none): ", "\r"]);
    expect([none.code, none.screen.endsWith("Nothing was changed.\n"), await names()]).toEqual([1, true, []]);
    expect((await without("models", "opencode")).stdout).toBe("opencode is not signed in with anybody. Run this in your terminal:\n  monad harness login opencode\n");
    expect(bench.outside).toEqual([]);
  });

  test("anything else is refused with what there is", async () => {
    const usage = "monad harness: use monad harness, or monad harness login or logout with codex or opencode, or monad harness models opencode";
    for (const [args, said] of [
      [["login", "opencode", "ollama"], `monad harness login opencode: ollama is none of ${Object.keys(OPENCODE_SIGN_INS).join(", ")}`],
      [["logout", "opencode", "claude"], `monad harness logout opencode: claude is none of ${Object.keys(OPENCODE_SIGN_INS).join(", ")}`],
      [["login", "opencode", "openai", KEY], usage],
      [["models", "opencode", "openai"], usage],
      [["models", "codex"], usage],
    ] as const) {
      const { stderr, code } = await without(...args);
      expect([code, stderr.includes(`error: ${said}\n`), stderr.includes(KEY)]).toEqual([1, true, false]);
    }
  });
});

describe.skipIf(NOT_HERE)("signed in", () => {
  test("a running monadd hears of it at once: the next list of a phone's and of the computer's has it", async () => {
    const on = await OpencodeMonadd.signedIn([]);
    try {
      await on.start();
      env = { ...env, ...on.bench.env, MONAD_TEST_PROXY: on.bench.proxy };
      const entry = async () => (await on.phone.machine()).json.backends.find(({ id }: { id: string }) => id === "opencode-acp");
      await waitFor(async () => (await entry()).state === "not_signed_in", "the first look");
      expect((await atTerminal(["login", "opencode", "google"], ["Gemini API key", `${KEY}\r`])).code).toBe(0);
      const { state, models } = await entry();
      expect([state, models.length > 5, models.every(({ id }: { id: string }) => id.startsWith("google/"))]).toEqual(["ready", true, true]);
      expect((await without()).stdout).toContain("\nopencode is signed in with Google. For its models run: monad harness models opencode\n");
      expect((await without("logout", "opencode", "google")).code).toBe(0);
      expect((await entry()).state).toBe("not_signed_in");
      expect(on.bench.outside).toEqual([]);
    } finally {
      await on.close();
    }
  });

  test("where opencode is not available, or was never there: a sign-in says so before it asks for anything, and a sign-out works", async () => {
    const nowhere = { env: bench.env, passedOn: [], machine: [] };
    expect(await signOutOpencode(undefined, nowhere)).toEqual([]);
    expect(existsSync(join(bench.state, "opencode"))).toBe(false);
    const error = await opencodeSignIns(nowhere).then(() => undefined, (error) => error);
    expect(error?.message).toStartWith("opencode is not available here: ");
    await signedIn(bench, "google");
    expect([await signOutOpencode(undefined, nowhere), await names()]).toEqual([["google"], []]);
  });

  test("models opencode names every model, and logout takes one sign-in back or all, and nobody else hears of it", async () => {
    await signedIn(bench, "openrouter", "chatgpt", "copilot", "xai");
    const { code, stdout } = await without("models", "opencode");
    const lines = stdout.trimEnd().split("\n");
    expect([code, lines.filter((line) => /^openrouter\/\S+ +\S.* \(OpenRouter\)$/.test(line)).length > 200]).toEqual([0, true]);
    expect(lines.every((line) => /^\S+ +\S.* \((OpenRouter|ChatGPT|GitHub Copilot|xAI)\)$/.test(line))).toBe(true);
    const goesOn = "A session that runs now can go on until its opencode ends. monad daemon stop ends it at once.\n";
    // The key of OpenAI and the plan of ChatGPT are one provider to opencode, and two ways to a person.
    expect(await without("logout", "opencode", "openai")).toEqual({ code: 0, stdout: "opencode was not signed in with OpenAI for monad.\n", stderr: "" });
    expect(await without("logout", "opencode", "chatgpt")).toEqual({ code: 0, stdout: `opencode is signed out of ChatGPT for monad. ${goesOn}`, stderr: "" });
    expect([await names(), marked()]).toEqual([["openrouter", "xai", "copilot"], true]);
    expect((await without("logout", "opencode")).stdout).toBe(`opencode is signed out of OpenRouter, xAI, GitHub Copilot for monad. ${goesOn}`);
    expect([await names(), marked()]).toEqual([[], false]);
    expect((await without("logout", "opencode")).stdout).toBe("opencode was not signed in for monad.\n");
  });
});
