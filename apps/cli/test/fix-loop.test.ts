import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentContext, agent, methods, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { createAcpHttpServer } from "@aaroncx/engine/transport";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { FIX_MODE_PROMPT } from "../src/review.ts";

/** How the CLI ends after a review and fix mode, as a user runs it, with a monadd that answers as each test says. */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const ID = "019b2a7e-0000-7000-8000-000000000001";
let root: string;
let repo: string;
let server: ReturnType<typeof createAcpHttpServer>;
/** The prompts that were sent, and what is done with one. */
let prompts: string[];
let onPrompt: (text: string, client: AgentContext) => Promise<void> | void;
/** The report of a review, as the agent wrote it. */
let raw: string;

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-fix-loop-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  prompts = [];
  onPrompt = () => {};
  raw = "nothing";
  const [token, now] = ["fix-loop-token", new Date().toISOString()];
  const session = { id: ID, cwd: repo, backend: "claude-acp", mode: "fix", status: "idle", createdAt: now, updatedAt: now };
  const result = {
    type: "result",
    sessionId: ID,
    worktree: repo,
    report: {
      structured: false,
      get raw() {
        return raw;
      },
    },
    structured: false,
    checksFailed: false,
    failed: true,
    checksTable: "",
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
  };
  const answers: Record<string, unknown> = {
    "/v1/status": { version: "9.9.9", startedAt: now, uptimeMs: 0, activeBackends: [] },
    "/v1/sessions": { sessions: [session] },
    [`/v1/sessions/${ID}/mode`]: { session },
    "/v1/review": result,
  };
  server = createAcpHttpServer(
    () =>
      agent({ name: "monadd" })
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
        .onRequest(methods.agent.session.load, () => ({}))
        .onRequest(methods.agent.session.prompt, async (ctx) => {
          const [block] = ctx.params.prompt;
          const text = block?.type === "text" ? block.text : "";
          prompts.push(text);
          await onPrompt(text, ctx.client);
          return { stopReason: "end_turn" as const };
        }),
    {
      authToken: token,
      fallback: (request, response) => {
        const body = answers[(request.url ?? "").split("?")[0] as string];
        response.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
        response.end(`${JSON.stringify(body ?? {})}\n`);
      },
    },
  );
  const { port } = await server.listen(0, "127.0.0.1");
  writeFileSync(join(root, "monadd.json"), JSON.stringify({ port, pid: process.pid, startedAt: now }));
  writeFileSync(join(root, "token"), token);
});

afterEach(async () => {
  await server.close();
  await removeDir(root);
});

/** With `typed` as all that is on stdin, and `reader`, a line of the shell, as what reads stdout. */
async function monad(args: string[], typed = "", reader?: string) {
  const gh = join(root, "gh.ts");
  const pr = { number: 7, title: "t", url: "https://github.com/o/r/pull/7", headRefOid: "a".repeat(40), baseRefName: "main" };
  writeFileSync(gh, `console.log(${JSON.stringify(JSON.stringify(pr))});`);
  const command = [process.execPath, CLI_MAIN, ...args];
  const proc = Bun.spawn(reader === undefined ? command : ["/bin/sh", "-c", `"$@" | { ${reader}; }`, "sh", ...command], {
    cwd: repo,
    env: { ...process.env, MONAD_HOME: root, MONAD_DAEMON_BIN: `${process.execPath} --version`, MONAD_GH_BIN: `${process.execPath} ${gh}` },
    stdin: new TextEncoder().encode(typed),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

/** A turn in which something needs a yes, and goes on without it. */
const asks = async (text: string, client: AgentContext): Promise<void> => {
  if (text === FIX_MODE_PROMPT) {
    return;
  }
  const options = [{ optionId: "y", name: "Yes", kind: "allow_once" as const }];
  await client.request(methods.client.session.requestPermission, { sessionId: ID, toolCall: { toolCallId: "c", title: "make it" }, options });
};
const UNANSWERED = "nobody could answer, so this did not run: make it.";

test("attach --mode fix -p ends with 1 when a prompt failed, and sends no work to an agent that was not told of the mode", async () => {
  const run = () => monad(["attach", ID, "--mode", "fix", "-p", "do it"]);
  expect((await run()).code).toBe(0);
  expect(prompts.splice(0)).toEqual([FIX_MODE_PROMPT, "do it"]);

  const failing = (which: string) => (text: string) => {
    if (text === which) {
      throw new RequestError(-32603, "no more today");
    }
  };
  onPrompt = failing("do it");
  const second = await run();
  expect([second.code, second.stdout.includes("error: no more today")]).toEqual([1, true]);
  expect(prompts.splice(0)).toEqual([FIX_MODE_PROMPT, "do it"]);
  onPrompt = failing(FIX_MODE_PROMPT);
  expect((await run()).code).toBe(1);
  expect(prompts).toEqual([FIX_MODE_PROMPT]);
}, 60_000);

test("a fix loop ends with 4 when nobody could answer, also the one of monad review --fix", async () => {
  onPrompt = asks;
  const typed = await monad(["attach", ID, "--mode", "fix"], "do it\n");
  expect([typed.code, typed.stderr.includes(UNANSWERED)]).toEqual([4, true]);
  expect(prompts.splice(0)).toEqual([FIX_MODE_PROMPT, "do it"]);

  Bun.spawnSync(["git", "init", "-q", repo]);
  const review = await monad(["review", "7", "--fix", "--no-trust"], "do it\n");
  expect([review.code, review.stderr.includes(UNANSWERED)]).toEqual([4, true]);
  expect(prompts.splice(0)).toEqual([FIX_MODE_PROMPT, "do it"]);

  onPrompt = () => {};
  expect((await monad(["review", "7", "--fix", "--no-trust"], "do it\n")).code).toBe(0);
}, 60_000);

test.skipIf(process.platform === "win32")("a slow reader gets the whole report of a review", async () => {
  raw = "x".repeat(200_000); // More than a pipe holds.
  Bun.spawnSync(["git", "init", "-q", repo]);
  const { stdout } = await monad(["review", "7", "--no-trust", "--post"], "", "sleep 3; cat");
  expect([stdout.includes(raw), stdout.endsWith(`\nsession: ${ID}\nnot posting: the review report was not structured\n`)]).toEqual([true, true]);
}, 60_000);
