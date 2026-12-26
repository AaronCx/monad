import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENCODE_SIGN_INS, opencodeSignIns, signOutOpencode } from "@aaroncx/backends";
import { THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, signedIn } from "../../../packages/backends/test/fixtures/opencode.ts";
import { stillAlive } from "../../../packages/backends/test/native/helpers.ts";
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

/** What is typed, or what is done in place of it, once the screen has a text or a function says so, and after `ms`: 200 where nothing is said. */
type Typed = [seen: string | (() => boolean), keys: string | ((pid: number, terminal: Bun.Terminal) => unknown), ms?: number];

/** Runs the command at a terminal of its own. A question is on the screen a moment before somebody can type an answer. */
async function atTerminal(args: string[], ...typed: Typed[]): Promise<{ code: number; screen: string }> {
  return await onScreen([process.execPath, MAIN, ...args], typed);
}

async function onScreen(command: string[], typed: Typed[]): Promise<{ code: number; screen: string }> {
  let raw = "";
  let from = 0;
  const waiting = [...typed];
  const decoder = new TextDecoder();
  // At Ctrl-C a terminal throws away what was written and not read yet, and with it what monad said a moment before. Not this one.
  const run = Bun.spawn(["sh", "-c", 'stty noflsh; exec "$@"', "sh", ...command], {
    env,
    terminal: {
      cols: 100,
      rows: 40,
      data(_, data) {
        raw += decoder.decode(data, { stream: true });
      },
    },
  });
  const typing = setInterval(() => {
    const [[seen, keys, ms = 200] = []] = waiting;
    const at = typeof seen === "string" ? plain(raw).indexOf(seen, from) : seen?.() ? from : -1;
    if (seen !== undefined && keys !== undefined && at !== -1) {
      from = at + (typeof seen === "string" ? seen.length : 0);
      waiting.shift();
      setTimeout(() => (typeof keys === "string" ? run.terminal?.write(keys) : keys(run.pid, run.terminal as Bun.Terminal)), ms);
    }
  }, 5);
  const limit = setTimeout(() => run.kill("SIGKILL"), 60_000);
  const code = await run.exited;
  clearTimeout(limit);
  clearInterval(typing);
  expect({ waiting, screen: plain(raw) }).toEqual({ waiting: [], screen: expect.any(String) });
  return { code, screen: plain(raw) };
}

/** The same without a terminal. */
async function without(...args: string[]) {
  const run = Bun.spawn([process.execPath, MAIN, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  return { code: await run.exited, stdout, stderr };
}

const signIns = () => opencodeSignIns({ env: bench.env, passedOn: [THIS_KIND], machine: [] });
const names = async () => (await signIns()).names;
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
    expect(screen).toContain("In a moment opencode asks for your Anthropic key. What you type goes to opencode alone: monad neither sees nor keeps it.\n");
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

  test("that is typed or pasted before opencode asks for it is never on the screen, and goes to opencode where monad has said that it comes", async () => {
    const said = "opencode asks for your Anthropic key";
    // Whoever knows what comes pastes it while monad still looks how opencode stands, and once more after opencode has it. The shell
    // that comes next would show that.
    const looks = () => existsSync(join(bench.state, "opencode/starting"));
    const shell = ["sh", "-c", `"$@" && echo now: && read -r line && echo "then: $line"`, "sh", process.execPath, MAIN, "login", "opencode"];
    const often = await onScreen(shell, [[looks, KEY, 0], ["Number (Enter for none): ", "2\r"], ["Enter your Anthropic API key", `${KEY}\r`], ["Connected to Anthropic", KEY, 0], ["now:", "ls\r"]]);
    expect([often.code, often.screen]).toEqual([0, expect.not.stringContaining(KEY.slice(3, 12))]);
    expect(often.screen).toEndWith("now:\nls\nthen: ls\n");
    for (const [args, ...early] of [
      [["login", "opencode", "anthropic"], [said, KEY, 0]],
      [["login", "opencode", "anthropic"], [said, KEY, 300]],
      [["login", "opencode"], ["Number (Enter for none): ", "2\r"], [said, KEY, 0]],
    ] as Array<[string[], ...Typed[]]>) {
      const { code, screen } = await atTerminal(args, ...early, ["Enter your Anthropic API key", "\r", 500]);
      expect([code, screen]).toEqual([0, expect.not.stringContaining(KEY.slice(3, 12))]);
    }
    expect(await names()).toEqual(["anthropic"]);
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
    expect((await signIns()).ids).toHaveLength(2);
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
    expect(screen).toContain(`In a moment opencode shows a link and a code for ${title}. Open the link on any device, type the code there, and come back.\n`);
    // Nobody answers here, so it ends there.
    expect([code, [...asked()]]).toEqual([1, [address]]);
    expect(screen).toEndWith(`\nThe sign-in did not finish, and nothing changed. Try again with: monad harness login opencode ${name}\n`);
    // Nothing is left of it that would have monadd start opencode for a look.
    expect([await names(), marked()]).toEqual([[], false]);
  });
});

describe.skipIf(NOT_HERE)("a sign-in that somebody stops", () => {
  // It takes a connection and says nothing, as a provider that is slow, or whose network in between holds everything up.
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
  beforeEach(() => {
    env.MONAD_TEST_PROXY = `http://127.0.0.1:${silent.port}`;
  });
  afterAll(() => silent.stop(true));

  test.each([
    ["chatgpt", "openai", "\x03"],
    ["supergrok", "xai", "\x1b"],
    ["copilot", "copilot", "\x03"],
  ] as const)("%s, while its provider has not said a word yet: it is none, and the sign-in from before stays", async (name, before, key) => {
    await signedIn(bench, before);
    const was = await signIns();
    expect(was.names).toEqual([before]);
    // opencode ends with 0 then.
    const { code, screen } = await atTerminal(["login", "opencode", name], ["Starting authorization", key, 300]);
    expect(screen).toEndWith(`\nThe sign-in did not finish, and nothing changed. Try again with: monad harness login opencode ${name}\n`);
    expect([code, await signIns(), marked()]).toEqual([1, was, true]);
  });

  test("at a code, where the terminal tells opencode too: opencode says only what is for a person", async () => {
    // What Ctrl-C is there: a signal to every program of the terminal. A code would need a provider.
    const { code, screen } = await atTerminal(["login", "opencode", "chatgpt"], ["Starting authorization", (pid) => process.kill(-pid, "SIGINT")]);
    expect([code, screen]).toEqual([1, expect.not.stringMatching(/SIG|shutdown/)]);
    expect(screen).toEndWith("\nThe sign-in did not finish, and nothing changed. Try again with: monad harness login opencode chatgpt\n");
  });

  test("and an opencode that hangs then is ended, with nothing left of it", async () => {
    let opencode = 0;
    const { code } = await atTerminal(["login", "opencode", "chatgpt"], ["Starting authorization", async (pid) => {
      opencode = Number((await new Response(Bun.spawn(["pgrep", "-P", String(pid)]).stdout).text()).trim());
      process.kill(opencode, "SIGSTOP");
      process.kill(pid, "SIGTERM");
    }]);
    expect([code, opencode > 0]).toEqual([1, true]);
    expect(await stillAlive(() => [opencode])).toEqual([]);
  });

  test("while monad still looks: nothing changed, and no folder is left", async () => {
    await signedIn(bench, "openai");
    const was = await signIns();
    env.TMPDIR = join(bench.root, "tmp");
    mkdirSync(env.TMPDIR);
    // The look has begun once both of its folders are there.
    const looks = () => readdirSync(join(bench.root, "tmp")).length === 2;
    for (const args of [["login", "opencode", "anthropic"], ["models", "opencode"]]) {
      const { code, screen } = await atTerminal(args, [looks, "\x03", 0]);
      expect([code, screen.replace("^C", "").trim()]).toEqual([1, "Stopped. With whom opencode is signed in shows: monad harness"]);
      expect([readdirSync(env.TMPDIR), await signIns()]).toEqual([[], was]);
    }
  });

  test.each(["SIGTERM", "SIGHUP"] as const)("while monad asks with whom, by a %s, as from a terminal that closes: nothing changed, and nothing goes on", async (signal) => {
    const { code, screen } = await atTerminal(["login", "opencode"], ["Number (Enter for none): ", (pid) => process.kill(pid, signal)]);
    expect([code, screen]).toEqual([1, expect.stringMatching(/\nNumber \(Enter for none\): \nNothing was changed\.\n$/)]);
  });

  test("while monad asks with whom, by a shell that is ended hard under it: monad ends too, though there is no terminal any more", async () => {
    let monad = 0;
    const isThere = () => {
      try {
        return process.kill(monad, 0);
      } catch {
        return false;
      }
    };
    await onScreen(["sh", "-c", '"$@"; exit $?', "sh", process.execPath, MAIN, "login", "opencode"], [["Number (Enter for none): ", (pid) => {
      monad = Number(Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString().trim());
      process.kill(pid, "SIGKILL");
    }]]);
    const end = Date.now() + 10_000;
    while (isThere() && Date.now() < end) {
      await Bun.sleep(20);
    }
    const goesOn = isThere();
    if (goesOn) {
      process.kill(monad, "SIGKILL");
    }
    expect([monad > 0, goesOn]).toEqual([true, false]);
  });

  test("right after opencode has the key: that one counts, and the one from before is gone", async () => {
    await signedIn(bench, "chatgpt");
    const { ids } = await signIns();
    // More often than anybody can press it, until the command has ended: there is no moment in which it harms.
    let isOver = false; // On Linux the terminal stays open when the command has ended.
    const presses = async (_: number, terminal: Bun.Terminal) => {
      while (!isOver && !terminal.closed) {
        terminal.write("\x03");
        await Bun.sleep(0);
      }
    };
    const { code, screen } = await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", `${KEY}\r`], ["Connected to OpenAI", presses, 0]).finally(() => {
      isOver = true;
    });
    expect(screen).toContain("opencode is signed in with OpenAI for monad.");
    expect([0, 130]).toContain(code); // One that comes as the command ends, with all of it done, ends it as it does any program.
    const now = await signIns();
    expect([now.names, now.ids.length, now.ids.includes(ids[0] as string)]).toEqual([["openai"], 1, false]);
  });
});

describe.skipIf(NOT_HERE)("a terminal that closes", () => {
  const isAsking = (pid: number) => Bun.spawnSync(["pgrep", "-P", String(pid), "-f", "auth list"]).stdout.length > 0;
  test.each([
    ["by itself", (_: number, terminal: Bun.Terminal) => terminal.close()],
    // A shell tells all that it started. By then monad asks opencode what it has.
    ["with its shell", async (pid: number) => {
      await waitFor(() => isAsking(pid), "monad to ask opencode");
      process.kill(-pid, "SIGHUP");
    }],
  ] as const)("%s, right after opencode has the key: that one counts all the same, and the one from before is gone", async (_, close) => {
    await signedIn(bench, "chatgpt");
    const { ids } = await signIns();
    await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", `${KEY}\r`], ["Connected to OpenAI", close, 0]);
    const now = await signIns();
    expect([now.names, now.ids.length, now.ids.includes(ids[0] as string)]).toEqual([["openai"], 1, false]);
  });
});

describe.skipIf(NOT_HERE)("without a sign-in", () => {
  test("where monad cannot see what came of one, it says so and not that it failed or worked", async () => {
    const turns = join(bench.state, "opencode/starting");
    const breaks = () => {
      rmSync(turns);
      mkdirSync(turns);
    };
    const { code, screen } = await atTerminal(["login", "opencode", "openai"], ["Enter your OpenAI API key", breaks], [() => true, `${KEY}\r`]);
    expect(code).toBe(1);
    expect(screen).toEndWith("\nmonad could not see what came of this sign-in. How opencode stands, and with whom it is signed in, shows: monad harness\n");
  });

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

  test("a sign-out that somebody stops in the middle: a list from before does not count any more", async () => {
    await signedIn(bench, "openrouter", "google");
    const mark = () => readFileSync(join(bench.state, "opencode/sign-in"), "utf8");
    const before = mark();
    const stop = new AbortController();
    const out = signOutOpencode(undefined, { env: bench.env, passedOn: [THIS_KIND], machine: [], signal: stop.signal }).then(() => "done", () => "stopped");
    await waitFor(() => mark() !== before, "the first word of the sign-out");
    stop.abort();
    expect([await out, (await signIns()).ids.length > 0, marked()]).toEqual(["stopped", true, true]);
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
    const [list = "", ...after] = stdout.split("\n\n");
    expect(after).toEqual(["Your Copilot plan can lack some of these models: GitHub says that only as a chat begins.\n"]);
    const lines = list.split("\n");
    expect([code, lines.filter((line) => /^openrouter\/\S+ +\S.* \(OpenRouter\)$/.test(line)).length > 200]).toEqual([0, true]);
    expect(lines.every((line) => /^\S+ +\S.* \((OpenRouter|ChatGPT|GitHub Copilot|xAI)\)$/.test(line))).toBe(true);
    const goesOn = "A session that runs on it gets no further answer until you sign in again.\n";
    // The key of OpenAI and the plan of ChatGPT are one provider to opencode, and two ways to a person.
    expect(await without("logout", "opencode", "openai")).toEqual({ code: 0, stdout: "opencode was not signed in with OpenAI for monad.\n", stderr: "" });
    expect(await without("logout", "opencode", "chatgpt")).toEqual({ code: 0, stdout: `opencode is signed out of ChatGPT for monad. ${goesOn}`, stderr: "" });
    expect([await names(), marked()]).toEqual([["openrouter", "xai", "copilot"], true]);
    expect((await without("logout", "opencode")).stdout).toBe(`opencode is signed out of OpenRouter, xAI, GitHub Copilot for monad. ${goesOn}`);
    expect([await names(), marked()]).toEqual([[], false]);
    expect((await without("logout", "opencode")).stdout).toBe("opencode was not signed in for monad.\n");
  });
});
