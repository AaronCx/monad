import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { agent, methods, PROTOCOL_VERSION, RequestError, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { createAcpHttpServer } from "@aaroncx/engine/transport";
import { REPLAY_COUNT_META_KEY } from "@aaroncx/protocol";
import { bootDaemon, control, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { LONG_ANSWER, startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/** The CLI as a user runs it, on a native session: the real monadd, and a fake OpenAI-compatible server. */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const fake = startFakeOpenAI();
let root: string;
let cwd: string;
let daemon: TestDaemon;
let sessionId = "";

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-native-cli-")));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  daemon = await bootDaemon(join(root, "home"));
}, 30_000);

afterAll(async () => {
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  fake.stop();
  await removeDir(root);
}, 30_000);

/** `typed` answers the first output that contains its key; null only ends stdin there. Without any, stdin is empty. */
async function monad(args: string[], typed: Record<string, string | null> = {}, home = daemon.home) {
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd,
    // A slow machine must not make the CLI start a monadd of its own, which would be on the user's port.
    env: { ...process.env, MONAD_HOME: home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const waiting = Object.entries(typed);
  let stdout = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    while (waiting[0] && stdout.includes(waiting[0][0])) {
      const line = waiting.shift()?.[1];
      if (line !== null) {
        proc.stdin.write(`${line}\n`);
        proc.stdin.flush();
      }
    }
    if (waiting.length === 0 && Object.keys(typed).length > 0) {
      proc.stdin.end();
    }
  }
  return { code: await proc.exited, stdout, stderr: await new Response(proc.stderr).text() };
}

test("run --backend opens a native session, and attach replays it under its own label", async () => {
  const run = await monad(["run", "--backend", fake.backend, "-p", "hello"]);
  expect(run).toEqual({ code: 0, stdout: expect.stringMatching(/^session: \S+\necho: hello\n$/), stderr: "" });
  sessionId = /session: (\S+)/.exec(run.stdout)?.[1] as string;
  const attach = await monad(["attach", sessionId, "-p", "and now"]);
  expect(attach).toEqual({
    code: 0,
    stdout: "[replay] you: hello\n[replay] agent: echo: hello\n--- live ---\necho: and now\n",
    stderr: "",
  });
  const { stdout } = await monad(["daemon", "status"]);
  expect(stdout).toContain(`active backend: ${fake.backend} for session ${sessionId}\n`);
}, 30_000);

// A shell joins the two, because bun reads what it starts at once.
test.skipIf(process.platform === "win32")("a long answer reaches a slow reader whole, and a reader that is gone is not waited for", async () => {
  const go = join(root, "go");
  const piped = (args: string[], reader: string) =>
    Bun.spawn(["/bin/sh", "-c", `{ "$@"; echo "ended with $?" >&2; } | { ${reader}; }`, "sh", process.execPath, CLI_MAIN, ...args], {
      cwd,
      env: { ...process.env, ROOT: root, MONAD_HOME: daemon.home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  const busy = async () => {
    const { sessions } = await control<{ sessions: { status: string }[] }>(daemon, "/v1/sessions");
    return sessions.some(({ status }) => status === "running");
  };
  const { stdout: own } = await monad(["run", "--backend", fake.backend, "-p", "hello"]);
  for (const args of [["run", "--backend", fake.backend], ["attach", /session: (\S+)/.exec(own)?.[1] as string]]) {
    const asked = fake.requests.length;
    const slow = piped([...args, "-p", "long please"], 'while [ -d "$ROOT" ] && ! [ -e "$ROOT/go" ]; do sleep 0.1; done; cat');
    await waitFor(async () => fake.requests.length > asked && !(await busy()), "the turn's end");
    await Bun.sleep(1000); // It has the answer by now, and would be gone if it did not wait.
    writeFileSync(go, "");
    const [stdout, stderr] = await Promise.all([new Response(slow.stdout).text(), new Response(slow.stderr).text()]);
    expect([args[0], stdout.endsWith(`\n${LONG_ANSWER}\n`), stderr]).toEqual([args[0], true, "ended with 0\n"]);
    rmSync(go);
  }
  const gone = piped(["run", "--backend", fake.backend, "-p", "long please"], "head -c 1 >/dev/null");
  expect(await new Response(gone.stderr).text()).toContain("ended with ");
}, 60_000);

test("run with piped output starts at the session label", async () => {
  const run = await monad(["run", "--backend", fake.backend], { "> ": "hello" });
  expect(run.code).toBe(0);
  expect(run.stdout).toMatch(/^session: \S+\n/);
  expect(stripVTControlCharacters(run.stdout)).not.toContain("   monad\n");
  expect(run.stdout).toEndWith("echo: hello\n");
  expect(run.stderr).toBe("");
}, 30_000);

/** The question of a "perm" turn, with what the phone's card shows of it: the file and what goes into it. */
const heldQuestion = () => `permission requested: Write held.txt\n  ${join(cwd, "held.txt")}\n    + held\n  tool: write_file\n  folder: ${cwd}\n`;

test("a permission question in the line loop is answered with a key, and the call runs", async () => {
  const { code, stdout } = await monad(["attach", sessionId], {
    "--- live ---": "perm please",
    [`${heldQuestion()}  [1] Yes (allow_once)\n  [2] No (reject_once)\n`]: "1",
  });
  expect(stdout).toContain("chose: Yes\n");
  expect(stdout).toContain("permission outcome: allowed\n");
  expect(code).toBe(0);
  expect(existsSync(join(cwd, "held.txt"))).toBe(true);
}, 30_000);

/** The CLI in a terminal of its own. bun has none for Windows. */
function inTerminal(args: string[], home = daemon.home) {
  let screen = "";
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd,
    env: { ...process.env, TERM: "xterm", MONAD_HOME: home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    terminal: {
      cols: 100,
      rows: 40,
      data: (_terminal, data) => {
        screen += Buffer.from(data).toString();
      },
    },
  });
  const press = (key: string) => proc.terminal?.write(key);
  /** Presses a key once a person can have read the question that is on the screen. */
  const answer = async (key: string) => {
    await Bun.sleep(750);
    press(key);
  };
  return { proc, screen: () => screen, press, answer };
}

test.skipIf(process.platform === "win32")("run --prompt in a terminal starts at the session label", async () => {
  const run = inTerminal(["run", "--backend", fake.backend, "--prompt", "hello"]);
  try {
    await waitFor(() => run.screen().includes("echo: hello\r\n"), "the reply");
    expect(await run.proc.exited).toBe(0);
    expect(stripVTControlCharacters(run.screen())).toMatch(/^session: \S+\r\necho: hello\r\n$/);
  } finally {
    if (run.proc.exitCode === null) {
      run.proc.kill("SIGKILL");
      await run.proc.exited;
    }
  }
}, 30_000);

test.skipIf(process.platform === "win32")("attach to a held question leaves the keys to press on the screen", async () => {
  const HINT = "press 1-2, or q to cancel: ";
  // More than once: the question can come before or after the line loop starts.
  for (let round = 0; round < 5; round += 1) {
    const first = inTerminal(["run", "--backend", fake.backend]);
    await waitFor(() => first.screen().includes("> "), "the prompt");
    first.press("perm please\r");
    await waitFor(() => first.screen().includes(HINT), "the question");
    const id = /session: (\S+)/.exec(first.screen())?.[1] as string;
    first.proc.kill("SIGKILL"); // As a closed window: the question stays held.
    await waitFor(async () => {
      const { sessions } = await control<{ sessions: { id: string; status: string }[] }>(daemon, "/v1/sessions");
      return sessions.find((session) => session.id === id)?.status === "waiting_for_permission";
    }, "monadd to hold the question");

    const next = inTerminal(["attach", id]);
    await waitFor(() => next.screen().includes(HINT), "the question again");
    await Bun.sleep(100);
    // The history first, then the question, and nothing after its hint: readline's own prompt begins by
    // clearing the line it is on.
    const [history = "", question = "", ...more] = next.screen().split("--- live ---\r\n");
    expect(more).toEqual([]);
    expect(history).toContain("you: perm please");
    const asked = `${heldQuestion()}  [1] Yes (allow_once)\n  [2] No (reject_once)\n`;
    expect(question.replaceAll("\r\n", "\n")).toBe(`${asked}${HINT}`);
    await next.answer("1");
    await waitFor(() => next.screen().includes("chose: Yes"), "the answer to be taken");
    await waitFor(() => next.screen().includes("permission outcome: allowed"), "the turn to go on");
    // The line loop still takes a prompt afterwards.
    next.press("hello again\r");
    await waitFor(() => next.screen().includes("echo: hello again"), "the next turn");
    next.proc.kill("SIGKILL");
    await next.proc.exited;
  }
}, 60_000);

test.skipIf(process.platform === "win32")("Ctrl-C stops the turn and keeps the prompt, also behind a line that was refused meanwhile", async () => {
  const run = inTerminal(["run", "--backend", fake.backend]);
  try {
    await waitFor(() => run.screen().includes("> "), "the prompt");
    run.press("stall please\r");
    await waitFor(() => run.screen().includes("one moment"), "the beginning of the answer");
    run.press("two\r");
    await waitFor(() => run.screen().includes("a prompt is already in flight"), "the refusal");
    run.press("\x03");
    await waitFor(() => stripVTControlCharacters(run.screen()).includes("(cancelled)\r\n"), "the turn's end");
    run.press("hello again\r");
    await waitFor(() => run.screen().includes("echo: hello again"), "the next turn");
  } finally {
    run.proc.kill("SIGKILL");
    await run.proc.exited;
  }
}, 60_000);

test.skipIf(process.platform === "win32")("Ctrl-C at a question stops the turn and keeps the prompt, and Ctrl-D stops it and leaves", async () => {
  const HINT = "press 1-2, or q to cancel: ";
  const status = async (id: string) => {
    const { sessions } = await control<{ sessions: { id: string; status: string }[] }>(daemon, "/v1/sessions");
    return sessions.find((session) => session.id === id)?.status;
  };
  const run = inTerminal(["run", "--backend", fake.backend]);
  try {
    await waitFor(() => run.screen().includes("> "), "the prompt");
    const id = /session: (\S+)/.exec(run.screen())?.[1] as string;
    run.press("perm please\r");
    await waitFor(() => run.screen().includes(HINT), "the question");
    const asked = fake.requests.length;
    run.press("\x03");
    await waitFor(() => stripVTControlCharacters(run.screen()).includes("(cancelled)\r\n"), "the turn's end");
    // The model never heard an answer, so it did not go on without the call.
    expect([await status(id), fake.requests.length]).toEqual(["idle", asked]);
    expect(run.screen()).not.toContain("your answer came too late");
    run.press("hello again\r");
    await waitFor(() => run.screen().includes("echo: hello again"), "the next turn");
    run.press("perm please\r");
    await waitFor(() => run.screen().split(HINT).length === 3, "the second question");
    run.press("\x04");
    expect(await run.proc.exited).toBe(0);
    await waitFor(async () => (await status(id)) === "idle", "monadd to end the turn");
    expect(fake.requests.length).toBe(asked + 2); // "hello again" and the call.
    expect(run.screen()).not.toContain("nobody could answer");
  } finally {
    run.proc.kill("SIGKILL");
    await run.proc.exited;
  }
}, 60_000);

test.skipIf(process.platform === "win32")("what was typed before a question answers it neither in run --prompt nor in exec", async () => {
  for (const args of [["run", "--backend", fake.backend, "--prompt", "perm please"], ["exec", "--backend", fake.backend, "perm please"]]) {
    const run = inTerminal(args);
    try {
      run.press("1"); // Nobody has asked yet.
      await waitFor(() => run.screen().includes("press 1-2, or q to cancel: "), "the question");
      await run.answer("2");
      await waitFor(() => run.screen().includes("chose: "), "the answer to be taken");
      expect([args[0], stripVTControlCharacters(run.screen()).match(/chose: \w+/g)]).toEqual([args[0], ["chose: No"]]);
      await run.proc.exited;
    } finally {
      run.proc.kill("SIGKILL");
      await run.proc.exited;
    }
  }
}, 60_000);

test.skipIf(process.platform === "win32")("to say that a key came too soon leaves the question on the screen, also with a long line typed before it", async () => {
  const run = inTerminal(["run", "--backend", fake.backend]);
  const HINT = "press 1-2, or q to cancel: ";
  try {
    await waitFor(() => run.screen().endsWith("> \x1b[3G"), "the prompt");
    let after = "";
    do { // On a slow machine the first key can come late, and counts.
      const from = run.screen().length;
      run.press(`perm please\r${"x".repeat(250)}`);
      await waitFor(() => run.screen().indexOf(HINT, from) !== -1, "the question");
      run.press("1");
      after = "";
      await waitFor(() => {
        after = run.screen().slice(run.screen().indexOf(HINT, from));
        return after.includes(`\rtoo soon, press it again\r\n${HINT}`) || after.endsWith("> \x1b[3G");
      }, "the word about it");
    } while (!after.includes("too soon"));
    // readline draws its line anew from two rows further up, which are not the question's by then.
    expect(after).toStartWith(`${HINT}1\r\n\r\n\r\n\x1b[2A`);
    await run.answer("2");
    await waitFor(() => run.screen().includes("chose: No"), "the answer to be taken");
  } finally {
    run.proc.kill("SIGKILL");
    await run.proc.exited;
  }
}, 60_000);

test.skipIf(process.platform === "win32")("Ctrl-C at a question of monad exec counts as the signal", async () => {
  const run = inTerminal(["exec", "--backend", fake.backend, "perm please"]);
  await waitFor(() => run.screen().includes("press 1-2, or q to cancel: "), "the question");
  const asked = fake.requests.length;
  run.press("\x03");
  expect(await run.proc.exited).toBe(130);
  expect(fake.requests.length).toBe(asked);
}, 60_000);

test.skipIf(process.platform === "win32")("a question whose window was closed comes to a window that is already attached", async () => {
  const first = inTerminal(["run", "--backend", fake.backend]);
  await waitFor(() => first.screen().includes("> "), "the prompt");
  const startup = stripVTControlCharacters(first.screen());
  expect(startup).toMatch(
    /^(?:[ 0]{1,19}\r\n){4}[ 0]{1,19} {3}monad\r\n(?:[ 0]{1,19}\r\n){4}(?:\r\n)?session: \S+\r\n/,
  );
  expect(startup.match(/ {3}monad\r\n/g)).toHaveLength(1);
  first.press("perm please\r");
  await waitFor(() => first.screen().includes("press 1-2, or q to cancel: "), "the question");
  const id = /session: (\S+)/.exec(first.screen())?.[1] as string;
  const next = inTerminal(["attach", id]);
  await waitFor(() => next.screen().includes("--- live ---"), "the second window");
  expect(stripVTControlCharacters(next.screen())).not.toContain("   monad\r\n");
  expect(next.screen()).not.toContain("permission requested:"); // The first one is being asked.
  first.proc.kill("SIGKILL");
  await waitFor(() => next.screen().includes("press 1-2, or q to cancel: "), "the question in the second window");
  await next.answer("1");
  await waitFor(() => next.screen().includes("permission outcome: allowed"), "the turn to go on");
  next.proc.kill("SIGKILL");
  await next.proc.exited;
}, 30_000);

test.skipIf(process.platform === "win32")("two windows that show one question: the one that did not answer says that the other did", async () => {
  const HINT = "press 1-2, or q to cancel: ";
  const first = inTerminal(["run", "--backend", fake.backend]);
  await waitFor(() => first.screen().includes("> "), "the prompt");
  first.press("perm please\r");
  await waitFor(() => first.screen().includes(HINT), "the question");
  const id = /session: (\S+)/.exec(first.screen())?.[1] as string;
  first.proc.kill("SIGKILL");
  await waitFor(async () => {
    const { sessions } = await control<{ sessions: { id: string; status: string }[] }>(daemon, "/v1/sessions");
    return sessions.find((session) => session.id === id)?.status === "waiting_for_permission";
  }, "monadd to hold the question");
  const windows = [inTerminal(["attach", id]), inTerminal(["attach", id])] as const;
  const [answers, watches] = windows;
  try {
    await waitFor(() => windows.every((window) => window.screen().includes(HINT)), "the question in both");
    await answers.answer("1");
    await waitFor(() => windows.every((window) => window.screen().includes("permission outcome: allowed")), "the turn to go on");
    await waitFor(() => watches.screen().includes("answered in another window on this computer: Yes"), "who answered");
    expect(answers.screen()).not.toContain("answered in another window");
    // It takes a prompt again.
    watches.press("hello again\r");
    await waitFor(() => watches.screen().includes("echo: hello again"), "the next turn");
  } finally {
    for (const { proc } of windows) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a replay that lost an update does not keep the question from being asked", async () => {
  const home = join(root, "newer-home");
  mkdirSync(home, { mode: 0o700 });
  const [token, id, now] = ["newer-daemon-token", "019b2a7e-0000-7000-8000-000000000001", new Date().toISOString()];
  let outcome: unknown;
  // A newer monadd: it counts three updates, and this CLI's ACP SDK drops the one of a kind it does not know.
  const newer = createAcpHttpServer(
    () =>
      agent({ name: "monadd" })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }))
        .onRequest(methods.agent.session.load, (ctx) => {
          const options = [{ optionId: "y", name: "Yes", kind: "allow_once" as const }];
          const toolCall = { toolCallId: "c1", title: "Write held.txt" };
          void ctx.client
            .request(methods.client.session.requestPermission, { sessionId: id, toolCall, options })
            .then((response) => {
              outcome = (response as RequestPermissionResponse).outcome;
            });
          for (const update of [
            { sessionUpdate: "user_message_chunk", content: { type: "text", text: "perm please" } },
            { sessionUpdate: "a_kind_from_the_future" },
            { sessionUpdate: "tool_call", toolCallId: "c1", title: "Write held.txt", status: "pending" },
          ]) {
            void ctx.client.notify(methods.client.session.update, { sessionId: id, update } as never);
          }
          return { _meta: { [REPLAY_COUNT_META_KEY]: 3 } };
        }),
    {
      authToken: token,
      fallback: (request, response) => {
        const times = { createdAt: now, updatedAt: now };
        const session = { id, cwd, backend: "claude-acp", mode: "interactive", status: "waiting_for_permission", ...times };
        const status = { version: "9.9.9", startedAt: now, uptimeMs: 0, activeBackends: [] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(request.url?.startsWith("/v1/sessions") ? { sessions: [session] } : status));
      },
    },
  );
  const { port } = await newer.listen(0, "127.0.0.1");
  writeFileSync(join(home, "monadd.json"), JSON.stringify({ port, pid: process.pid, startedAt: now }));
  writeFileSync(join(home, "token"), token);
  const attached = inTerminal(["attach", id], home);
  try {
    await waitFor(() => attached.screen().includes("press 1-1, or q to cancel: "), "the question");
    await attached.answer("1");
    await waitFor(() => outcome !== undefined, "the answer");
    expect(outcome).toEqual({ outcome: "selected", optionId: "y" });
  } finally {
    attached.proc.kill("SIGKILL");
    await attached.proc.exited;
    await newer.close();
  }
}, 30_000);

test("a command cannot redraw the question about it, and a question nobody can answer is a no that a script sees", async () => {
  const command = "echo one\n\u001b[1A\u001b[2Kecho two";
  const { code, stdout, stderr } = await monad(["run", "--backend", fake.backend, "-p", `shell ${command}`]);
  expect(stdout).toContain("permission requested: echo one\n    | \\u{1b}[1A\\u{1b}[2Kecho two\n  tool: shell\n");
  expect(stdout).not.toContain("\u001b");
  // The turn goes on: the model is told, and answers.
  expect(stdout).toContain("result: Nobody could answer the permission request, so it was cancelled; the call did not run.\n");
  const id = /session: (\S+)/.exec(stdout)?.[1] as string;
  expect(stderr).toBe(unanswered("echo one \\u{1b}[1A\\u{1b}[2Kecho two", id));
  expect(code).toBe(4);

  // Also where the session runs already, in fix mode too: what fix mode may not decide needs somebody.
  for (const mode of [[], ["--mode", "fix"]]) {
    const attach = await monad(["attach", id, ...mode, "-p", "shell echo three"]);
    expect([attach.code, attach.stderr]).toEqual([4, unanswered("echo three", id)]);
  }
}, 60_000);

/** The one line on stderr that says what did not run. */
const unanswered = (what: string, id: string): string =>
  `monad: nobody could answer, so this did not run: ${what}. Answer in a terminal, or start it from the phone; fix mode asks less (monad attach ${id} --mode fix).\n`;

test("a question that comes after the end of the input counts as one nobody could answer, and a typed q does not", async () => {
  const late = await monad(["run", "--backend", fake.backend], { "> ": "shell echo late" });
  const id = /session: (\S+)/.exec(late.stdout)?.[1] as string;
  expect([late.code, late.stderr]).toEqual([4, unanswered("echo late", id)]);
  // In a session that is attached to as well, and with the question on the screen as the input ends.
  const attached = await monad(["attach", id], { "--- live ---": "shell echo late" });
  expect([attached.code, attached.stderr]).toEqual([4, unanswered("echo late", id)]);
  const open = await monad(["attach", id], { "--- live ---": "shell echo open", "permission requested: echo open": null });
  expect([open.code, open.stderr]).toEqual([4, unanswered("echo open", id)]);
  const refused = await monad(["attach", id], { "--- live ---": "shell echo no", "permission requested: echo no": "q" });
  expect(refused.stdout).toContain("result: The permission request was cancelled; the call did not run.\n");
  expect([refused.code, refused.stderr]).toEqual([0, ""]);
}, 60_000);

test("a prompt that fails ends with 1", async () => {
  const locked = startFakeOpenAI({ key: "a key that monadd does not have" });
  try {
    const run = await monad(["run", "--backend", locked.backend, "-p", "hello"]);
    expect([run.code, run.stdout.includes("error: ")]).toEqual([1, true]);
    const id = /session: (\S+)/.exec(run.stdout)?.[1] as string;
    expect((await monad(["attach", id, "-p", "hello"])).code).toBe(1);
  } finally {
    locked.stop();
  }
}, 30_000);

test("a backend monad does not know is refused before anything starts, and one monadd refuses says why", async () => {
  const requests = fake.requests.length;
  const unknown = await monad(["run", "--backend", "native:Gemini/x"]);
  expect(unknown).toEqual({
    code: 1,
    stdout: "",
    stderr:
      'monad: --backend: expected "claude-acp", "codex-acp", "opencode-acp", "claude-local:<provider>/<model>" or "native:<provider>/<model>[@<base url>]" (a base URL only for openai-compatible)\n',
  });
  expect((await monad(["run", "--backend"])).stderr).toStartWith("monad: --backend: expected");
  const attach = await monad(["attach", sessionId, "--backend", fake.backend]);
  expect([attach.code, attach.stderr]).toEqual([1, "monad: --backend applies to run only\n"]);
  for (const [args, said] of [
    [["attach", sessionId, "--model", "m"], "--model applies to run only"],
    [["run", "--backend", fake.backend, "--model", "m"], "--model: the id of this backend has its model already"],
    [["run", "--backend", "claude-acp", "--model"], "--model needs the id of a model"],
    [["run", "--backend", "opencode-acp"], "opencode takes no model by itself. Pick one for this chat. Name it with --model. What there is shows: monad harness models opencode"],
  ] as const) {
    expect(await monad([...args])).toEqual({ code: 1, stdout: "", stderr: `monad: ${said}\n` });
  }
  const elsewhere = await monad(["run", "--backend", "native:openai-compatible/m@http://192.0.2.1/v1", "-p", "hello"]);
  expect(elsewhere.code).toBe(1);
  expect(elsewhere.stderr).toStartWith(
    "could not start the session: Invalid params: monadd sends native requests only to a loopback base URL or to ",
  );
  expect(fake.requests).toHaveLength(requests);
}, 30_000);

test("a monadd from before --backend, which opens a claude-acp session whatever is asked, gets no prompt", async () => {
  const home = join(root, "old-home");
  mkdirSync(home, { mode: 0o700 });
  const token = "old-daemon-token";
  const prompts: unknown[] = [];
  // How such a monadd answers session/new: with the session id alone, and a claude-acp session behind it.
  const old = createAcpHttpServer(
    () =>
      agent({ name: "monadd" })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }))
        .onRequest(methods.agent.session.new, ({ params }) => {
          // One from after it, and from before there was opencode, takes only the ids that it knows.
          if (params._meta?.["monad.sh/backend"] === "opencode-acp") {
            throw RequestError.invalidParams(undefined, '_meta["monad.sh/backend"]: expected "claude-acp", "codex-acp" or "native:<provider>/<model>[@<base url>]" (a base URL only for openai-compatible)');
          }
          return { sessionId: "old-session" };
        })
        .onRequest(methods.agent.session.prompt, (ctx) => {
          prompts.push(ctx.params.prompt);
          return { stopReason: "end_turn" as const };
        }),
    {
      authToken: token,
      fallback: (_request, response) => {
        const status = { version: "0.1.0", startedAt: new Date().toISOString(), uptimeMs: 0, activeBackends: [] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(status));
      },
    },
  );
  const { port } = await old.listen(0, "127.0.0.1");
  writeFileSync(join(home, "monadd.json"), JSON.stringify({ port, pid: process.pid, startedAt: new Date().toISOString() }));
  writeFileSync(join(home, "token"), token);
  try {
    const requests = fake.requests.length;
    const native = await monad(["run", "--backend", fake.backend, "-p", "local model only"], {}, home);
    expect(native).toEqual({
      code: 1,
      stdout: "",
      stderr: `monad: the running monadd opened a session with another backend than ${fake.backend}, so nothing was sent to it. It is older than this monad: run monad daemon stop, then try again.\n`,
    });
    expect(prompts).toEqual([]);
    expect(fake.requests).toHaveLength(requests);
    // claude-acp it does serve, named or not.
    const vendor = await monad(["run", "--backend", "claude-acp", "-p", "hello"], {}, home);
    expect([vendor.code, vendor.stdout, prompts.length]).toEqual([0, "session: old-session\n", 1]);
    const unknown = await monad(["run", "--backend", "opencode-acp", "--model", "openai/gpt", "-p", "hello"], {}, home);
    expect(unknown).toEqual({
      code: 1,
      stdout: "",
      stderr: "could not start the session: the running monadd does not know the backend opencode-acp. It is older than this monad: run monad daemon stop, then try again.\n",
    });
    // It knows of no model in a start either, and its own is somebody else's choice.
    const model = await monad(["run", "--model", "haiku", "-p", "hello"], {}, home);
    expect([model.code, model.stderr, prompts.length]).toEqual([
      1,
      "monad: the running monadd opened a session with another model than haiku, so nothing was sent to it. It is older than this monad: run monad daemon stop, then try again.\n",
      1,
    ]);
  } finally {
    await old.close();
  }
}, 30_000);
