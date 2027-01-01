import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk";
import { SessionStore } from "@aaroncx/engine";
import { BACKEND_META_KEY, type Handover, type SessionMode, type SessionRecord } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bootDaemon, connectClient, endDaemon, initialize, waitFor } from "../../daemon/test/helpers.ts";
import { type BackControl, backUsage, daemonBackControl, runBack } from "../src/back.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad back`: against a monadd that a test stands in for, and against a real one with a HOME and a state directory of its own, an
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

/** A monadd whose session "s-1" has this backend and this mode once it has answered. */
const standIn = (changed: boolean, backend: string, mode: SessionMode = "interactive"): BackControl => ({
  back: async () => changed,
  sessions: async () => [{ id: "s-1", backend, mode } as SessionRecord],
});
async function run(control: BackControl, mode: SessionMode = "interactive") {
  const terminal = new FakeTerminal({ interactive: false });
  return { code: await runBack({ id: "s-1", mode }, control, terminal), out: terminal.output };
}

describe("what it says", () => {
  test("names who has the session again, and where to go on", async () => {
    for (const [backend, name] of [
      ["claude-acp", "Claude"],
      ["codex-acp", "Codex"],
      ["opencode-acp", "opencode"],
      ["native:ollama/qwen3:8b", "qwen3:8b"],
      ["claude-local:ollama/qwen3:8b", "qwen3:8b"],
    ] as const) {
      const out = `${name} has session s-1 again. It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach s-1\n`;
      expect(await run(standIn(true, backend))).toEqual({ code: 0, out });
    }
  });

  test("says that a mode has ended which the first one does not have, and nothing of one that stays", async () => {
    const begins = "Codex has session s-1 again. ";
    const goesOn = "It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach s-1\n";
    for (const mode of ["fix", "review"] as const) {
      const ended = `Codex has no ${mode} mode, so that has ended, and it asks before it does something. `;
      expect(await run(standIn(true, "codex-acp"), mode)).toEqual({ code: 0, out: `${begins}${ended}${goesOn}` });
    }
    // The last one is a fix that somebody began right behind the return.
    for (const before of ["fix", "interactive"] as const) {
      expect((await run(standIn(true, "claude-acp", "fix"), before)).out).not.toContain("mode");
    }
  });

  test("says that nothing was changed where the first one has it, which is no error", async () => {
    expect(await run(standIn(false, "claude-acp"))).toEqual({ code: 0, out: "Claude has session s-1 already: nobody stands in for it. Nothing was changed.\n" });
  });
});

/** What a monadd that answers like this has the command say. */
async function refused(status: number, body: unknown): Promise<unknown> {
  const asked: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      asked.push([request.method, new URL(request.url).pathname, request.headers.get("authorization"), await request.text()]);
      return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
    },
  });
  cleanups.push(() => server.stop(true));
  const info = { pid: process.pid, port: server.port as number, startedAt: new Date().toISOString() };
  const error = await run(daemonBackControl({ url: `http://127.0.0.1:${server.port}`, token: "t", info })).then(
    () => undefined,
    (failed: Error) => failed.message,
  );
  expect(asked).toEqual([["POST", "/v1/sessions/s-1/back", "Bearer t", "{}"]]);
  return error;
}

test("a refusal is what monadd says, and an older monadd is named", async () => {
  expect(await refused(409, { error: "session s-1 still works on an answer", code: "turn_running" })).toBe("session s-1 still works on an answer");
  expect(await refused(409, { error: "a\u001b[2Jb", code: "session_closed" })).toBe("a\\u{1b}[2Jb");
  expect(await refused(404, { error: "not found" })).toBe("the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.");
  expect(await refused(502, "not json")).toBe("/v1/sessions/s-1/back answered HTTP 502");
});

test("against a real monadd: the way back, and what the first one hears with the next message in the terminal", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-cli-back-")));
  cleanups.push(() => removeDir(root));
  const home = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const daemon = await bootDaemon(home, { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --auth-status=authenticated` });
  cleanups.push(() => endDaemon(daemon));
  const monad = async (...args: string[]) => {
    const env = { ...process.env, MONAD_HOME: home, HOME: home, USERPROFILE: home, MONAD_DAEMON_BIN: `${process.execPath} --version` };
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  for (const argv of [["back", "--help"], ["back", "-h"], ["back", "abc", "--help"]]) {
    expect([argv, await monad(...argv)]).toEqual([argv, { code: 0, stdout: `${backUsage()}\n`, stderr: "" }]);
  }
  const needs = "monad: monad back needs a session id, and nothing else (see monad ls)\n";
  for (const argv of [["back"], ["back", "--all"], ["back", "a", "b"]]) {
    expect([argv, await monad(...argv)]).toEqual([argv, { code: 1, stdout: "", stderr: needs }]);
  }
  expect(await monad("back", "nobody")).toEqual({ code: 1, stdout: "", stderr: "monad: no session matches nobody (see monad ls)\n" });

  const id = /^session: (\S+)\n/.exec((await monad("run", "-p", "Fix the login.")).stdout)?.[1] as string;
  // No AI of a test reaches a limit in monadd itself: what it writes then is written here, as another program that has the file open.
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  cleanups.push(() => store.close());
  const [claude, codex] = [{ backend: "claude-acp" }, { backend: "codex-acp" }];
  const handover = { why: "limit", from: { ...claude, name: "Claude" }, to: { ...codex, name: "Codex" } };
  store.append(id, "error", { message: "Codex goes on here.", notice: true, handover }, () => store.next.passOn(id, { was: claude, to: codex }));
  store.append(id, "prompt", { sessionId: id, prompt: [{ type: "text", text: "And the logout." }] });
  store.append(id, "update", { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I mended it in logout.ts." } } });
  store.append(id, "turn_ended", { stopReason: "end_turn" });
  // Who has the session now is on its record, and with whom the replay begins is in the answer. Whoever watches hears of the way back.
  const watcher = connectClient(daemon, "watcher");
  await initialize(watcher);
  const loaded = await watcher.connection.agent.request(methods.agent.session.load, { sessionId: id, cwd, mcpServers: [] });
  expect([store.get(id)?.backend, loaded?._meta?.[BACKEND_META_KEY]]).toEqual(["codex-acp", "claude-acp"]);

  const back = await monad("back", id.slice(0, -2));
  expect(back).toEqual({ code: 0, stdout: `Claude has session ${id} again. It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach ${id}\n`, stderr: "" });
  expect(await monad("back", id)).toEqual({ code: 0, stdout: `Claude has session ${id} already: nobody stands in for it. Nothing was changed.\n`, stderr: "" });
  await waitFor(() => watcher.errors.length === 2, "the line in the chat");
  expect(watcher.errors.map(({ sessionId, handover }) => [sessionId, (handover as Handover).why])).toEqual([[id, "limit"], [id, "back"]]);
  watcher.connection.close();

  // The replay begins with the one that the session began with, and each text has the name of its own.
  const attached = await monad("attach", id, "-p", "Now the tests.");
  const [replay = "", live = ""] = attached.stdout.split("--- live ---\n");
  expect(replay.split("\n")).toEqual([
    "[replay] you: Fix the login.",
    "[replay] claude: echo: Fix the login.",
    "[replay] tool: Reading project files (pending)",
    "[replay] tool: call_1 (completed)",
    "[replay] Codex goes on here.",
    `[replay] To go back: monad back ${id}`,
    "[replay] you: And the logout.",
    "[replay] codex: I mended it in logout.ts.",
    "",
  ]);
  // The vendor here says what it got: the line above, then the record and the new message.
  expect(live).toStartWith("Claude goes on here from your next message. It hears what Codex did.\nclaude: echo: ");
  expect(live).toContain("I mended it in logout.ts.");
  expect(live).not.toContain("Fix the login.");
  expect(live).toContain("Now the tests.\ntool: Reading project files (pending)\n");
  // The record speaks of permissions, at which this vendor asks a question. What a person is told then is for Claude again.
  expect([attached.code, attached.stderr]).toEqual([4, expect.stringContaining(`fix mode asks less (monad attach ${id} --mode fix)`)]);

  // A fix that somebody began with Claude in a session of Codex's, which has no such mode: nothing else leads back from it.
  const { id: codexs } = store.create({ ...(store.get(id) as SessionRecord), id: crypto.randomUUID(), backend: "codex-acp", mode: "interactive", agentSessionId: undefined });
  store.append(codexs, "error", { message: "Claude goes on here.", notice: true, handover: { ...handover, from: handover.to, to: handover.from } }, () =>
    store.next.passOn(codexs, { was: codex, to: claude }),
  );
  store.setMode(codexs, "fix");
  expect(await monad("back", codexs)).toEqual({
    code: 0,
    stdout: `Codex has session ${codexs} again. Codex has no fix mode, so that has ended, and it asks before it does something. It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach ${codexs}\n`,
    stderr: "",
  });
  expect(store.get(codexs)).toMatchObject({ backend: "codex-acp", mode: "interactive" });
});
