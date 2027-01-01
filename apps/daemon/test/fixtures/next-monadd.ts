import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeAgentBin } from "@aaroncx/backends";
import { ollamaThatDoes } from "../../../../packages/backends/test/fixtures/claude-local.ts";
import { codexBench } from "../../../../packages/backends/test/fixtures/codex.ts";
import { fakeModelApi, type ToolCall, VENDOR } from "../../../../packages/backends/test/fixtures/real-vendor.ts";
import { alive, ownPort, waitFor } from "../helpers.ts";
import { GatedMonadd } from "./gated-monadd.ts";

const CLI_MAIN = fileURLToPath(new URL("../../../cli/src/main.ts", import.meta.url));

/** As Anthropic's server says it to somebody with a plan whose five hours are used up. */
function usedUp(resetsAt: number): Response {
  const head = "anthropic-ratelimit-unified";
  const headers = {
    [`${head}-status`]: "rejected",
    [`${head}-representative-claim`]: "five_hour",
    [`${head}-reset`]: String(resetsAt),
    [`${head}-5h-status`]: "rejected",
    [`${head}-5h-utilization`]: "1.0",
    [`${head}-5h-reset`]: String(resetsAt),
    [`${head}-7d-status`]: "allowed",
    [`${head}-7d-utilization`]: "0.4",
    [`${head}-7d-reset`]: String(resetsAt + 86_400),
  };
  return Response.json({ type: "error", error: { type: "rate_limit_error", message: "over" } }, { status: 429, headers });
}

/** The bench of Codex, and in the same folders the pinned Claude Code, each with a server on loopback, and a fake Ollama. */
function benchOf() {
  const codex = codexBench();
  const user = codex.env.HOME as string;
  mkdirSync(join(user, ".claude"), { recursive: true });
  /** What Claude does, one call for each request, and then it says "ok", or is at its limit until `limit`, in seconds as the server says it. */
  const claude: { calls: ToolCall[]; limit?: number } = { calls: [] };
  const api = fakeModelApi(claude.calls);
  let made = 0;
  const refusal = () => (claude.limit !== undefined && made >= claude.calls.length ? usedUp(claude.limit) : undefined);
  api.refuse = () => {
    const no = refusal();
    made += made < claude.calls.length ? 1 : 0;
    return no;
  };
  api.refuseBeside = refusal;
  const steps: NonNullable<Parameters<typeof ollamaThatDoes>[0]["steps"]> = [];
  const ollama = ollamaThatDoes({ steps });
  ollama.state.models["llama3:8b"] = { context: 131_072 };
  const [agent, vendor, pids] = ["agent.sh", "vendor", "vendor.pids"].map((name) => join(codex.root, name)) as [string, string, string];
  writeFileSync(vendor, `#!/bin/sh\necho $$ >> '${pids}'\nexec '${VENDOR}' "$@"\n`, { mode: 0o755 });
  const proxy = codex.env.HTTPS_PROXY;
  const env = {
    CLAUDE_CODE_EXECUTABLE: vendor,
    ANTHROPIC_BASE_URL: api.url,
    // Signed in to a plan, since a key never has a limit of this kind.
    CLAUDE_CODE_OAUTH_TOKEN: "made-up",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    NO_PROXY: "127.0.0.1",
  };
  const exports = Object.entries(env).map(([name, value]) => `export ${name}='${value}'\n`);
  writeFileSync(agent, `${exports.join("")}exec '${process.execPath}' '${resolveClaudeAgentBin()}' "$@"\n`);
  return {
    ...codex,
    claude,
    api,
    agent,
    steps,
    ollama,
    /** The numbers of every Claude Code that was started. */
    claudes: () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []),
    async close() {
      api.stop();
      ollama.stop();
      await codex.close();
    },
  };
}

/** A real monadd with all that can go on for another one at a limit: the pinned Claude Code and Codex, and monad's own loop on a fake Ollama. */
export class NextMonadd extends GatedMonadd<ReturnType<typeof benchOf>> {
  // One that is killed and comes back is at the same place: Claude Code and Codex of the one before can still ask there.
  protected override readonly ports = ["--port", String(ownPort()), "--app-port", String(ownPort())];

  constructor() {
    const bench = benchOf();
    super("claude-acp", bench, {
      MONAD_BACKEND_CMD: `/bin/sh ${bench.agent}`,
      MONAD_CLAUDE_TEST: "1", // It is the pinned one. Another program in its place would be on nobody's list.
      MONAD_CODEX_TEST_SERVER: bench.model.url,
      MONAD_OLLAMA_PORT: bench.ollama.port,
      // opencode is only looked at, and that reaches nobody either.
      MONAD_OPENCODE_TEST_SERVER: bench.model.url,
      MONAD_OPENCODE_TEST_PROXY: bench.env.HTTPS_PROXY as string,
    });
  }

  private get commandEnv(): Record<string, string | undefined> {
    return { ...this.bench.env, MONAD_DAEMON_BIN: `${process.execPath} --version` };
  }

  /** The monad command, in the folder of the repository. Each of `typed` is one line, given once the output has its key. */
  async monad(args: string[], typed: Array<[seen: string, line: string]> = []): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], { cwd: this.bench.repo, env: this.commandEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const waiting = [...typed];
    const decoder = new TextDecoder();
    let stdout = "";
    let from = 0;
    const type = () => {
      for (let next = waiting[0]; next !== undefined && stdout.indexOf(next[0], from) !== -1; next = waiting[0]) {
        from = stdout.indexOf(next[0], from) + next[0].length;
        waiting.shift();
        proc.stdin.write(`${next[1]}\n`);
        proc.stdin.flush();
      }
      if (waiting.length === 0) {
        proc.stdin.end();
      }
    };
    type();
    for await (const chunk of proc.stdout) {
      stdout += decoder.decode(chunk, { stream: true });
      type();
    }
    return { code: await proc.exited, stdout, stderr: await new Response(proc.stderr).text() };
  }

  /** The same at a terminal of its own, where somebody types `answer` once the question is there. */
  async atTerminal(args: string[], question: string, answer: string): Promise<{ code: number; screen: string }> {
    let screen = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
      cwd: this.bench.repo,
      env: { ...this.commandEnv, TERM: "dumb" },
      terminal: {
        cols: 200,
        rows: 60,
        data(_, data) {
          screen += decoder.decode(data, { stream: true });
        },
      },
    });
    await waitFor(() => screen.includes(question) || proc.exitCode !== null, "the question at the terminal", 60_000);
    proc.terminal?.write(`${answer}\r`);
    return { code: await proc.exited, screen: screen.replaceAll("\r", "") };
  }

  /** Ends monadd as a power cut does, and waits for the programs that it had. */
  async kill(): Promise<void> {
    this.daemon.proc.kill("SIGKILL");
    await this.daemon.proc.exited;
    await waitFor(() => !this.bench.claudes().some(alive), "the end of Claude Code");
  }
}
