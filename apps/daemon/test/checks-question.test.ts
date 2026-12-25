import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plannedCommands } from "@aaroncx/checks";
import { checksBinding, deriveMountToken, type OpenQuestion, questionCard, type SessionBackend, type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { NOBODY_TO_ASK_META_KEY, type SessionMode, type SessionRecord } from "@aaroncx/protocol";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { mcpToolRequest } from "../../../packages/engine/test/fixtures/claude-agent-acp-0.117.1.ts";
import { createMcpRoute } from "../src/mcp.ts";

/**
 * A run of monad's own checks in an interactive session (decision record 0007), end to end but for the agent: the
 * real manager with its policy, the real /mcp mount over HTTP and a real repository, whose commands each leave a file
 * behind. The agent is a script that asks and calls as Claude Code does, and also does what it should not.
 */

const DAEMON_TOKEN = "test-daemon-token";
let root: string;
let repo: string;
let store: SessionStore;
let manager: SessionManager;
let server: Server;
/** What the agent does in the turn that runs. */
let agent: (asks: (params: RequestPermissionRequest) => Promise<string>, id: string, says: (text: string) => void) => Promise<void>;

/** What the agent still asks as its process is told to end. */
let lastWords: (asks: (params: RequestPermissionRequest) => Promise<unknown>) => void;

const mark = (name: string): string => `bun leave.ts ${name}`;
const left = (name: string): boolean => existsSync(join(root, "marks", name));

function scripts(build: string): void {
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { build, test: mark("test") } }));
}

/** One tools/call to a session's mount, with the token that its agent holds: the text of the answer. */
async function call(id: string, args: object, name = "run_checks"): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/${id}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${deriveMountToken(DAEMON_TOKEN, id)}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const line = (await response.text()).split("\n").find((each) => each.startsWith("data:")) ?? "data:{}";
  return JSON.stringify(JSON.parse(line.slice("data:".length)));
}

const FULL = { profile: "full", only: ["build", "test"] };
const asking = (args: object = FULL): RequestPermissionRequest => {
  const request = mcpToolRequest();
  return { ...request, toolCall: { ...request.toolCall, rawInput: args } };
};

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-checks-question-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  mkdirSync(join(root, "marks"));
  writeFileSync(join(repo, "leave.ts"), `require("node:fs").writeFileSync(${JSON.stringify(`${root}/marks/`)} + process.argv[2], "");\n`);
  writeFileSync(join(repo, ".monad.yml"), "checks:\n  build:\n    enabled: true\n  test:\n    enabled: true\n");
  scripts(mark("build"));
  store = new SessionStore({ dbPath: ":memory:" });
  lastWords = () => {};
  manager = new SessionManager({
    store,
    env: { MONAD_HOME: join(root, "monad-home") },
    createBackend: async ({ id }, hooks): Promise<SessionBackend> => ({
      prompt: async (_params, beforeSend) => {
        beforeSend();
        await agent(
          async (params) => {
            const { outcome } = await hooks.requestPermission({ ...params, sessionId: id });
            return outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
          },
          id,
          (text) => hooks.onUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }),
        );
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      close: async () => lastWords((params) => hooks.requestPermission({ ...params, sessionId: id })),
    }),
  });
  const route = createMcpRoute({ manager, daemonToken: DAEMON_TOKEN });
  server = createServer((req, res) => void route(req, res));
  return new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  await manager.shutdown();
  store.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await removeDir(root);
});

/** Runs one turn, with a person who answers each question with what `choose` says while it is open. Gives the questions that were asked. */
async function turn(mode: SessionMode, choose: string | (() => string), does: typeof agent): Promise<OpenQuestion[]> {
  agent = does;
  const questions: OpenQuestion[] = [];
  const { id } = await manager.create({ cwd: repo, mode, trust: "trusted" });
  const stop = manager.observeQuestions((change) => {
    if ("asked" in change) {
      questions.push(change.asked);
      const choice = typeof choose === "string" ? choose : choose();
      const { state } = manager.answerQuestion(change.asked.key, choice, { kind: "device", deviceId: "d", name: "Phone" });
      expect(state).toBe("accepted");
    }
  });
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] });
  stop();
  return questions;
}

test("a person sees the exact commands and their folder on the card, and a yes runs them once", async () => {
  let [first, again] = ["", ""];
  const questions = await turn("interactive", "allow-once", async (asks, id) => {
    expect(await asks(asking())).toBe("allow-once");
    first = await call(id, FULL);
    expect([left("build"), left("test")]).toEqual([true, true]);
    again = await call(id, FULL);
  });
  expect(questions).toHaveLength(1);
  const { card } = questionCard((questions[0] as OpenQuestion).params, repo);
  const more = `these can start more scripts of a package.json, which monad does not show
    what it runs can also depend on package.json, not shown here in full (SHA-256 of all: *)`;
  expect({ ...card, command: card.command?.replace(/[0-9a-f]{64}/g, "*") }).toMatchObject({
    title: 'monad-checks: run_checks {"profile":"full","only":["build","test"]}',
    command: `in ${repo}:\nbun run build\n    build: ${mark("build")}\n    ${more}\nbun run test\n    test: ${mark("test")}\n    ${more}`,
    folder: repo,
    choices: [{ kind: "allow_once" }, { kind: "reject_once" }],
  });
  expect(card.missing).toBeUndefined();
  expect(card.reason).toBeUndefined();
  expect(first).toContain("Build passed");
  expect(again).toContain("monad did not start these, because nobody allowed this command as it is now");
  expect(again).not.toContain("Build passed");
});

test("with nobody to answer it is cancelled, the log says why, and nothing starts", async () => {
  let answer = "";
  agent = async (asks, id) => {
    expect(await asks(asking())).toBe("cancelled");
    answer = await call(id, FULL);
  };
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  const script: SessionClient = {
    onEvent() {},
    requestPermission: async () => ({ outcome: { outcome: "cancelled" }, _meta: { [NOBODY_TO_ASK_META_KEY]: true } }),
  };
  manager.attach(id, script);
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] }, script);
  expect(store.replay(id).find(({ kind }) => kind === "permission_resolved")?.payload).toMatchObject({
    outcome: { outcome: "cancelled" },
    by: "agent",
    message: "the command line that was asked had nobody to answer it",
  });
  expect(answer).toContain("monad did not start these");
  expect([left("build"), left("test")]).toEqual([false, false]);
});

test("where nothing asks it runs with nobody asked, once, and not what changed since", async () => {
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  manager.setPermissions(id, "skip", { deviceId: "d", name: "Phone" });
  const answers: string[] = [];
  agent = async (asks) => {
    expect(await asks(asking())).toBe("allow-once");
    answers.push(await call(id, FULL), await call(id, FULL));
    expect(await asks(asking())).toBe("allow-once");
    scripts(mark("another"));
    answers.push(await call(id, FULL));
  };
  manager.submit(id, { promptId: "one", text: "run the checks", deviceId: "d", signed: true, permissions: "skip" });
  while (manager.inTurn(id)) {
    await Bun.sleep(20);
  }
  expect(store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by?: string }).by)).toEqual(["policy:skip", "policy:skip"]);
  expect(answers.map((answer) => answer.includes("Build passed"))).toEqual([true, false, false]);
  expect([left("build"), left("test"), left("another")]).toEqual([true, true, false]);
});

/** Where a phone chose that nothing asks: how that ends in the middle of an answer. */
const ENDS: Array<[string, (id: string, allowed: { now: boolean }) => unknown]> = [
  ["somebody has it ask again", (id) => manager.askAgain(id)],
  [
    "the computer forbids it",
    (_id, allowed) => {
      allowed.now = false;
      manager.recheckPermissions();
    },
  ],
  ["Stop", (id) => manager.cancel(id)],
];

test.each(ENDS)("what monad allowed by itself starts no more once that is over: %s", async (_why, end) => {
  const go = join(root, "go");
  writeFileSync(join(repo, "wait.ts"), `while (!require("node:fs").existsSync(${JSON.stringify(go)})) await Bun.sleep(20);\n`);
  scripts(`${mark("build")} && bun wait.ts`);
  const allowed = { now: true };
  manager.judgePermissions(() => ({ registered: true, allowed: allowed.now }));
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  const say = async (does: typeof agent) => {
    agent = does;
    allowed.now = true;
    manager.setPermissions(id, "skip", { deviceId: "d", name: "Phone" });
    manager.submit(id, { promptId: crypto.randomUUID(), text: "run the checks", deviceId: "d", signed: true, permissions: "skip" });
    while (manager.inTurn(id)) {
      await Bun.sleep(20);
    }
  };
  const answers: string[] = [];
  // While its first command runs, which goes on...
  await say(async (asks) => {
    expect(await asks(asking())).toBe("allow-once");
    const answer = call(id, FULL);
    while (!left("build")) {
      await Bun.sleep(20);
    }
    await end(id, allowed);
    writeFileSync(go, "");
    answers.push(await answer);
  });
  expect([left("build"), left("test")]).toEqual([true, false]);
  // ...and before the run was called at all.
  await say(async (asks) => {
    expect(await asks(asking())).toBe("allow-once");
    await end(id, allowed);
    answers.push(await call(id, FULL));
  });
  expect(left("test")).toBe(false);
  const over = "monad did not start these, because monad allowed it by itself, and may not any more";
  expect(answers.map((answer) => [answer.includes("Build passed"), answer.includes(over)])).toEqual([[true, true], [false, true]]);
}, 60_000);

test("what a person allowed starts also once the session was made to ask again", async () => {
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  manager.setPermissions(id, "skip", { deviceId: "d", name: "Phone" });
  const stop = manager.observeQuestions((change) => {
    if ("asked" in change) manager.answerQuestion(change.asked.key, "allow-once", { kind: "computer" });
  });
  let answer = "";
  agent = async (asks) => {
    manager.askAgain(id);
    expect(await asks(asking())).toBe("allow-once");
    manager.askAgain(id);
    answer = await call(id, FULL);
  };
  manager.submit(id, { promptId: "one", text: "run the checks", deviceId: "d", signed: true, permissions: "skip" });
  while (manager.inTurn(id)) {
    await Bun.sleep(20);
  }
  stop();
  expect(answer).toContain("Build passed");
  expect([left("build"), left("test")]).toEqual([true, true]);
});

test("a script that changes between the question and the run does not run", async () => {
  let answer = "";
  await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    scripts(mark("another"));
    answer = await call(id, FULL);
  });
  expect(answer).toContain(mark("another"));
  expect(answer).toContain("Call run_checks again");
  // Nor does the other one, because it is in the same file.
  expect([left("another"), left("build"), left("test")]).toEqual([false, false, false]);
});

test("nothing starts once any file of the project changed after the yes, which the answer names, and another yes runs it", async () => {
  let answers: string[] = [];
  const questions = await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    // What the scripts start, which no card shows.
    const at = join(repo, "leave.ts");
    writeFileSync(at, readFileSync(at, "utf8").replaceAll("marks", "MARKS"));
    answers = [await call(id, FULL)];
    writeFileSync(at, readFileSync(at, "utf8").replaceAll("MARKS", "marks"));
    answers.push(await call(id, FULL));
    await asks(asking());
    answers.push(await call(id, FULL));
  });
  expect(questions).toHaveLength(2);
  const changed = "monad did not start these, because a file changed after the yes: leave.ts";
  expect(answers.map((answer) => [answer.includes(changed), answer.includes("Build passed")])).toEqual([[true, false], [true, false], [false, true]]);
  expect(answers[0]).toContain("Build command could not start: a file changed after the yes: leave.ts");
});

test("what a command that was allowed writes keeps none of the others of its run from starting", async () => {
  writeFileSync(join(repo, "leave.ts"), `const name = process.argv[2];\nfor (const file of ["written.ts", ${JSON.stringify(`${root}/marks/`)} + name]) require("node:fs").writeFileSync(file, name);\n`);
  let answer = "";
  await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    answer = await call(id, FULL);
  });
  expect(answer).not.toContain("monad did not start these");
  expect([left("build"), left("test"), readFileSync(join(repo, "written.ts"), "utf8")]).toEqual([true, true, "test"]);
});

test("a command after one of its run that wrote a package.json does not start, and the answer says why", async () => {
  writeFileSync(join(repo, "make.ts"), 'const fs = require("node:fs");\nfs.mkdirSync("made");\nfs.writeFileSync("made/package.json", "{}");\n');
  scripts(`${mark("build")} && bun make.ts`);
  let answer = "";
  await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    answer = await call(id, FULL);
  });
  expect([left("build"), left("test")]).toEqual([true, false]);
  expect(answer).toContain("monad did not start these, because what decides what it runs, such as a package.json, changed after the yes:\\nbun run test");
});

test("a run that goes on after its turn starts nothing more, and no file is blamed for that", async () => {
  const go = join(root, "go");
  writeFileSync(join(repo, "wait.ts"), `while (!require("node:fs").existsSync(${JSON.stringify(go)})) await Bun.sleep(20);\n`);
  scripts(`${mark("build")} && bun wait.ts`);
  let answer: Promise<string> | undefined;
  await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    answer = call(id, FULL);
    while (!left("build")) {
      await Bun.sleep(20);
    }
  });
  writeFileSync(go, "");
  expect(await answer).toContain("monad did not start these, because nobody allowed this command as it is now");
  expect(left("test")).toBe(false);
}, 60_000);

test("what monad writes for itself inside the project is no change of it", async () => {
  mkdirSync(join(root, "monad-home"));
  // The repository is the folder above the session's, which holds monad's own as well.
  await removeDir(join(repo, ".git"));
  expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
  let answer = "";
  await turn("interactive", "allow-once", async (asks, id) => {
    await asks(asking());
    writeFileSync(join(root, "monad-home", "monad.db"), "x");
    answer = await call(id, FULL);
  });
  expect(answer).toContain("Build passed");
});

test("in fix mode, nor does what another agent wrote into package.json while the question was open", async () => {
  const manifest = (tool: string) =>
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", config: { tool }, scripts: { build: "$npm_package_config_tool" } }));
  manifest("echo harmless");
  writeFileSync(join(repo, ".monad.yml"), "checks:\n  build:\n    enabled: true\n    command: npm --silent run build\n");
  let answer = "";
  const late = () => {
    manifest(mark("late"));
    return "allow-once";
  };
  const questions = await turn("fix", late, async (asks, id) => {
    expect(await asks(asking())).toBe("allow-once");
    answer = await call(id, FULL);
  });
  expect(questions).toHaveLength(1);
  expect(answer).toContain("monad did not start these");
  expect(left("late")).toBe(false);
});

test("nothing starts after a no, without a question, or in the turn after the yes", async () => {
  await turn("interactive", "reject", async (asks, id) => {
    expect(await asks(asking())).toBe("reject");
    await call(id, FULL);
  });
  await turn("interactive", "allow-once", async (_asks, id) => void (await call(id, FULL)));
  let allowed = "";
  await turn("interactive", "allow-once", async (asks, id) => {
    allowed = id;
    expect(await asks(asking())).toBe("allow-once");
  });
  agent = async () => void (await call(allowed, FULL));
  await manager.prompt(allowed, { sessionId: allowed, prompt: [{ type: "text", text: "again" }] });
  expect([left("build"), left("test")]).toEqual([false, false]);
});

test("what starts nothing runs with nobody asked, and so do a review's checks", async () => {
  let secrets = "";
  const none = { profile: "full", only: ["secrets", "dependencies"] };
  expect(
    await turn("interactive", "reject", async (asks, id) => {
      expect(await asks(asking(none))).toBe("allow-once");
      secrets = await call(id, none);
      for (const tool of ["list_checks", "check_config", "show_diff"]) {
        expect(await asks(mcpToolRequest({ tool }))).toBe("allow-once");
        expect(await call(id, {}, tool)).toContain('"result"');
      }
    }),
  ).toEqual([]);
  expect(secrets).toContain("Dependency Auditor");
  const questions = await turn("review", "reject", async (asks, id) => {
    expect(await asks(asking())).toBe("allow-once");
    await call(id, FULL);
  });
  expect(questions).toEqual([]);
  expect([left("build"), left("test")]).toEqual([true, true]);
});

test("in fix mode the package's own scripts run by themselves, until the agent writes another command", async () => {
  // What the agent's own shell may start there with no question.
  const quiet = await turn("fix", "reject", async (asks, id) => {
    expect(await asks(asking())).toBe("allow-once");
    expect(await call(id, FULL)).toContain("Build passed");
  });
  expect(quiet).toEqual([]);
  expect([left("build"), left("test")]).toEqual([true, true]);
  // As it was when it was allowed, and no other way, also where only a script changes that the card does not name.
  const named = (other: string) =>
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { build: "run-s leave:*", "leave:a": mark(other) } }));
  named("one");
  let answer = "";
  const silent = await turn("fix", "reject", async (asks, id) => {
    expect(await asks(asking())).toBe("allow-once");
    named("another");
    answer = await call(id, FULL);
  });
  expect(silent).toEqual([]);
  expect(answer).toContain("monad did not start these");

  const config = join(repo, ".monad.yml");
  const write: RequestPermissionRequest = {
    sessionId: "s",
    options: asking().options,
    toolCall: { toolCallId: "write", name: "Write", kind: "edit", title: "Write .monad.yml", locations: [{ path: config }] },
  };
  for (const choice of ["reject", "allow-once"]) {
    const questions = await turn("fix", choice, async (asks, id) => {
      expect(await asks(write)).toBe("allow-once");
      writeFileSync(config, `checks:\n  build:\n    enabled: true\n    command: ${mark("written")}\n`);
      expect(await asks(asking())).toBe(choice);
      await call(id, FULL);
    });
    expect(questions.map(({ params }) => params.toolCall.name)).toEqual(["mcp__monad-checks__run_checks"]);
    expect(left("written")).toBe(choice === "allow-once");
  }
});

test("a turn that outlasts the close of its session takes nothing from the one that is opened again, and leaves it no yes", async () => {
  const say = (id: string) => manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] });
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  const stop = manager.observeQuestions((change) => {
    if ("asked" in change) manager.answerQuestion(change.asked.key, "allow-once", { kind: "computer" });
  });
  const [allowed, late, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  agent = async (asks, _id, says) => {
    await asks(asking());
    allowed.resolve();
    await late.promise;
    says("the end of a call that was cut off"); // As monad's own loop does.
  };
  const first = say(id);
  await allowed.promise;
  await manager.close(id);

  const answers: string[] = [];
  agent = async (asks) => {
    answers.push(await call(id, FULL)); // The yes was the closed session's.
    await asks(asking());
    late.resolve();
    await over.promise;
    answers.push(await call(id, FULL));
  };
  const second = say(id);
  expect(await first).toEqual({ stopReason: "end_turn" });
  expect(store.get(id)?.status).toBe("running");
  over.resolve();
  await second;
  stop();
  expect(answers[0]).toContain("nobody allowed this command as it is now");
  expect(answers[1]).not.toContain("monad did not start these");
  expect([left("build"), left("test")]).toEqual([true, true]);
  const kinds = store.replay(id).map(({ kind }) => kind);
  expect(kinds.slice(kinds.indexOf("closed"))).toEqual(["closed", "prompt", "permission_requested", "permission_resolved", "turn_ended"]);
});

test("a question that monad still puts together as its session is closed is in no log, not that of the next one either", async () => {
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  let answer: Promise<unknown> = Promise.resolve();
  lastWords = (asks) => {
    answer = asks(asking());
  };
  await manager.close(id); // Which files there are takes longer.
  const over = Promise.withResolvers<void>();
  agent = async () => over.promise;
  const next = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] });
  expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
  over.resolve();
  await next;
  expect(store.replay(id).map(({ kind }) => kind)).toEqual(["session_created", "closed", "prompt", "turn_ended"]);
});

test("a run of the checks that began before the close uses no yes of the session that is opened again", async () => {
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  const before = manager.checksRun(id);
  await manager.close(id);
  const answers: unknown[] = [];
  const stop = manager.observeQuestions((change) => {
    if ("asked" in change) manager.answerQuestion(change.asked.key, "allow-once", { kind: "computer" });
  });
  agent = async (asks) => {
    await asks(asking());
    const [command = ""] = await plannedCommands(checksBinding(store.get(id) as SessionRecord), FULL);
    answers.push(await before?.(command), await manager.checksRun(id)?.(command));
  };
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] });
  stop();
  expect(answers).toEqual(["nobody allowed this command as it is now", undefined]);
});

test("a run of the checks that goes on after the close uses no yes from before it", async () => {
  const { id } = await manager.create({ cwd: repo, mode: "interactive", trust: "trusted" });
  const stop = manager.observeQuestions((change) => {
    if ("asked" in change) manager.answerQuestion(change.asked.key, "allow-once", { kind: "computer" });
  });
  const [allowed, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let during: ReturnType<SessionManager["checksRun"]>;
  agent = async (asks) => {
    await asks(asking());
    during = manager.checksRun(id);
    allowed.resolve();
    await over.promise; // A turn that no close ends.
  };
  const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "run the checks" }] });
  await allowed.promise;
  const [command = ""] = await plannedCommands(checksBinding(store.get(id) as SessionRecord), FULL);
  await manager.close(id);
  stop();
  expect(await during?.(command)).toBe("nobody allowed this command as it is now");
  over.resolve();
  await turn;
});
