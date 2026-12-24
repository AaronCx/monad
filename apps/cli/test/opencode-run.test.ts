import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { patch, shell } from "../../../packages/backends/test/fixtures/fake-chat.ts";
import { NOT_HERE } from "../../../packages/backends/test/fixtures/opencode.ts";
import { OpencodeMonadd } from "../../daemon/test/fixtures/opencode-monadd.ts";

/** The command line as a person uses it, on a session with opencode: a real monadd, the pinned opencode and a model server on loopback. */

setDefaultTimeout(120_000);

const SIGNED_OUT = "opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)";
const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe.skipIf(NOT_HERE)("monad run with opencode", () => {
  let on: OpencodeMonadd;
  beforeAll(async () => {
    on = await OpencodeMonadd.signedIn(["openai", "openrouter"]);
    await on.start();
  });
  afterAll(() => on?.close());

  /** Each of `typed` is one line, given once the output has its key. */
  async function monad(args: string[], typed: Array<[seen: string, line: string]> = []) {
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
      cwd: on.bench.repo,
      env: { ...on.bench.env, MONAD_DAEMON_BIN: `${process.execPath} --version` },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const waiting = [...typed];
    const decoder = new TextDecoder();
    let stdout = "";
    let from = 0;
    for await (const chunk of proc.stdout) {
      stdout += decoder.decode(chunk, { stream: true });
      for (let next = waiting[0]; next !== undefined && stdout.indexOf(next[0], from) !== -1; next = waiting[0]) {
        from = stdout.indexOf(next[0], from) + next[0].length;
        waiting.shift();
        proc.stdin.write(`${next[1]}\n`);
        proc.stdin.flush();
      }
      if (waiting.length === 0) {
        proc.stdin.end();
      }
    }
    return { code: await proc.exited, stdout, stderr: await new Response(proc.stderr).text() };
  }
  const run = (model: string, ...more: string[]) => monad(["run", "--backend", "opencode-acp", "--model", model, ...more]);
  const sessions = async () => (await monad(["ls"])).stdout;

  test("a person names the model, says yes at the terminal, and a replay names opencode", async () => {
    const { bench } = on;
    bench.model.next.push(shell("touch made.txt"), patch("*** Add File: written.txt", "+hello"));
    const talk = await monad(["run", "--backend", "opencode-acp", "--model", "openai/gpt-6.2-sol"], [["type a prompt", "make both"], ["[2]", "1"], ["[2]", "1"], ["\n> ", ""]]);
    expect([talk.code, talk.stderr]).toEqual([0, ""]);
    const asked = talk.stdout.replaceAll(bench.repo, "<repo>");
    expect(asked).toContain(
      [
        "permission requested: touch made.txt",
        "  tool: exec_command",
        "  folder: <repo>",
        "  reason: opencode has no sandbox: with a yes this can do all that you can on this computer, the network included. It ends after 120 seconds at the latest.",
        "  [1] Allow once (allow_once)",
        "  [2] Reject (reject_once)",
      ].join("\n"),
    );
    expect(asked).toContain(["permission requested: Add written.txt", `  ${join("<repo>", "written.txt")}`, "    + hello"].join("\n"));
    expect([existsSync(join(bench.repo, "made.txt")), readFileSync(join(bench.repo, "written.txt"), "utf8")]).toEqual([true, "hello\n"]);
    expect(bench.model.requests.at(-1)?.model).toBe("gpt-6.2-sol");
    const id = /session: (\S+)/.exec(talk.stdout)?.[1] as string;
    const attach = await monad(["attach", id, "-p", "and now"]);
    expect(attach.stdout).toMatch(/^\[replay\] you: make both\n/);
    expect(attach.stdout).toContain("[replay] opencode: ");
    expect(attach.stdout).not.toMatch(/claude|codex/i);
    expect([attach.code, attach.stderr]).toEqual([0, ""]);
  });

  test("a model that is not in the list of a phone is had here by its id, and nobody else hears of it", async () => {
    const listed = (await on.phone.machine()).json.backends.find(({ id }: { id: string }) => id === "opencode-acp").models.map(({ id }: { id: string }) => id);
    const all = (await monad(["harness", "models", "opencode"])).stdout.split("\n").flatMap((line) => line.split(" ")[0] || []);
    const left = all.filter((id) => !listed.includes(id));
    expect([listed.length > 100, left.length > 100, left.every((id) => /^(openai|openrouter)\//.test(id))]).toEqual([true, true, true]);
    const requests = on.bench.model.requests.length;
    const one = left.find((id) => id.startsWith("openrouter/")) as string;
    expect((await run(one, "-p", "hello")).stdout).toMatch(/^session: \S+\ndone\n$/);
    expect(on.bench.model.requests.slice(requests).map(({ model }) => model)).toEqual([one.slice("openrouter/".length)]);
  });

  test("a model that nobody has leaves no session that waits, which every phone would show", async () => {
    const [before, requests] = [await sessions(), on.bench.model.requests.length];
    for (const model of ["gpt-6.2-sol", "openai/gpt-0", "mistral/large"]) {
      expect(await run(model, "-p", "hello")).toEqual({
        code: 1,
        stdout: "",
        stderr: `could not start the session: opencode has no model "${model}" here. Name one as <provider>/<model>. What there is shows: monad harness models opencode\n`,
      });
    }
    const elsewhere = await run("google/gemini-3.5-pro", "-p", "hello");
    expect(elsewhere.stderr).toBe("could not start the session: opencode is not signed in with Google. On the computer run: monad harness login opencode\n");
    expect(await sessions()).toBe(before);
    // Only OpenRouter knows all that it has, and says it as a session starts. That one is closed, as one of a phone's is.
    const none = await run("openrouter/nobody/none", "-p", "hello");
    expect([none.code, none.stderr]).toEqual([1, expect.stringMatching(/^could not start the session: OpenRouter does not offer your account the model "openrouter\/nobody\/none" \(offered: .+\)\n$/)]);
    const { sessions: all } = (await on.phone.send("GET", "/app/v1/sessions")).json;
    expect(all.find(({ model }: { model: string }) => model === "openrouter/nobody/none")?.state).toBe("closed");
    expect(on.bench.model.requests).toHaveLength(requests);
  });

  test("the running monadd hears of a sign-out by the command, and a start fails before a session is made", async () => {
    const harness = async () => (await monad(["harness"])).stdout;
    expect(await harness()).toContain("\nopencode is signed in with OpenAI and OpenRouter. For its models run: monad harness models opencode\n");
    const before = await sessions();
    expect((await monad(["harness", "logout", "opencode", "openai"])).code).toBe(0);
    const entry = async () => (await on.phone.machine()).json.backends.find(({ id }: { id: string }) => id === "opencode-acp");
    // The command waited for the look, so the first request of a phone's has the news.
    expect(new Set((await entry()).models.map(({ id }: { id: string }) => id.split("/")[0]))).toEqual(new Set(["openrouter"]));
    expect((await monad(["harness", "logout", "opencode"])).code).toBe(0);
    expect(await entry()).toMatchObject({ state: "not_signed_in", hint: SIGNED_OUT });
    expect(await run("openrouter/openai/gpt-6.2-sol", "-p", "hello")).toEqual({
      code: 1,
      stdout: "",
      stderr: `could not start the session: ${SIGNED_OUT}\n`,
    });
    expect(await sessions()).toBe(before);
    expect(await harness()).toContain("\nopencode is not signed in. Run this in your terminal:\n  monad harness login opencode\n");
    expect(new Set(on.bench.outside.map((line) => line.split(" ")[1]))).toEqual(new Set(["openrouter.ai:443"]));
  });
});
