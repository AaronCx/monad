import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createWorktree } from "@aaroncx/engine";
import type { SessionPr } from "@aaroncx/protocol";
import { git, type HostileRepo, makeHostileRepo } from "../../engine/test/fixtures/hostile-repo.ts";
import { CLAUDE_AGENT_ACP_VERSION, vendorGitEnv, vendorSessionMeta } from "../src/index.ts";

/**
 * The git the vendor runs on its own before the first turn (decision record
 * 0009). Claude Code puts a git status snapshot into its system prompt, and it
 * runs those git commands (`status --short`, `log`, `rev-parse`, `config
 * --worktree`) with a GIT_CONFIG_COUNT of its own in place of the one monad
 * gives the vendor. Its own settings keep hooks and the fsmonitor off, and the
 * filters the repository's own config names, but not the filters of the
 * user's global config (`nbstripout --install --global` writes one). A filter
 * whose command takes code from the checkout then runs the pull request's
 * code with no human and no permission request.
 *
 * So this runs the vendor binary the pinned adapter carries, against a model
 * API on loopback that only answers "ok", in a worktree of a pull request
 * whose file has a changed time (so `git status` cleans it through the
 * filter), with the environment vendorGitEnv gives an untrusted session and
 * the options vendorSessionMeta gives it, as the Agent SDK passes them
 * (`--settings`, `--setting-sources`, `--strict-mcp-config`). Without
 * `includeGitInstructions: false` the filter runs; with it, nothing does.
 * When the adapter changes, this says whether the vendor still behaves so.
 *
 * Not on Windows, where Claude Code's shell needs Git Bash and this has not
 * been measured; the options themselves are checked on every OS in
 * vendor-session-options.test.ts.
 */

/** The vendor binary for this platform, or undefined where none is installed. */
function vendorBinary(): string | undefined {
  const fromBackends = createRequire(import.meta.url);
  const adapter = dirname(
    fromBackends.resolve("@agentclientprotocol/claude-agent-acp/package.json"),
  );
  const sdk = dirname(createRequire(join(adapter, "package.json")).resolve("@anthropic-ai/claude-agent-sdk"));
  const fromSdk = createRequire(join(sdk, "package.json"));
  for (const suffix of ["", "-musl"]) {
    try {
      const manifest = fromSdk.resolve(
        `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`,
      );
      const binary = join(dirname(manifest), process.platform === "win32" ? "claude.exe" : "claude");
      if (existsSync(binary)) {
        return binary;
      }
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

const VENDOR = process.platform === "win32" ? undefined : vendorBinary();

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

/** A model API that ends every turn with "ok". */
function fakeModelApi(): { url: string; stop(): void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/v1/messages")) {
        return Response.json({});
      }
      if (pathname.includes("count_tokens")) {
        return Response.json({ input_tokens: 1 });
      }
      const body = (await request.json()) as { model?: string; stream?: boolean };
      const message = {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: body.model ?? "fake",
        content: [] as unknown[],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (!body.stream) {
        return Response.json({
          ...message,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
        });
      }
      const events = [
        { type: "message_start", message },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      const stream = events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

let repo: HostileRepo;
let api: { url: string; stop(): void };

beforeEach(() => {
  repo = makeHostileRepo();
  api = fakeModelApi();
});

afterEach(() => {
  api.stop();
  repo.dispose();
});

/**
 * Runs one turn of the vendor in a worktree of the pull request, with the
 * untrusted session's options and `settings` in place of their settings, and
 * says what of the pull request ran.
 */
async function oneTurn(settings: (given: Record<string, unknown>) => Record<string, unknown>) {
  // Hooks resolve to a directory with none.
  git(repo.main, "config", "core.hooksPath", ".git/hooks");
  writeFileSync(join(repo.main, ".git", "info", "attributes"), "package.json filter=f\n");
  const { path: cwd } = await createWorktree({
    repoRoot: repo.main,
    sha: repo.prSha,
    sessionId: "vendor-startup-git",
    trust: "untrusted",
    env: { MONAD_HOME: join(repo.root, "monad-home") },
  });
  utimesSync(join(cwd, "package.json"), new Date(), new Date("2001-01-01"));
  expect(repo.ran()).toEqual([]);

  // The vendor's own home, so no setting or login of this machine's applies.
  // Its .gitconfig is the user's global config, and its filter's command is a
  // file the pull request commits.
  const home = join(repo.root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, ".gitconfig"),
    '[filter "f"]\n\tclean = sh .husky/_/reference-transaction; cat\n\trequired = true\n',
  );
  const env: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: "test-key-for-a-loopback-api",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
  const pins = await vendorGitEnv("untrusted", cwd, env);
  const options = (
    vendorSessionMeta({ mode: "review", trust: "untrusted", pr: PR }) as {
      claudeCode: {
        options: {
          settings: Record<string, unknown>;
          settingSources: string[];
          strictMcpConfig: boolean;
        };
      };
    }
  ).claudeCode.options;
  expect([options.settingSources, options.strictMcpConfig]).toEqual([["user"], true]);
  const proc = Bun.spawn(
    [
      VENDOR as string,
      "-p",
      "Say ok.",
      "--output-format",
      "json",
      "--settings",
      JSON.stringify(settings(options.settings)),
      "--setting-sources",
      options.settingSources.join(","),
      "--strict-mcp-config",
      "--permission-mode",
      "default",
    ],
    { cwd, env: { ...env, ...pins }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  // The turn itself worked, so the answer below is about a real turn. What the
  // vendor printed is shown only when it did not.
  const ok = code === 0 && stdout.includes('"result":"ok"');
  expect({ ok, output: ok ? "" : `${stdout}\n${stderr}` }).toEqual({ ok: true, output: "" });
  return repo.ran();
}

test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION}, untrusted, runs the pull request's code through no git of its own`,
  async () => {
    expect(await oneTurn((given) => given)).toEqual([]);
  },
  60_000,
);

// What the test above stands on: the vendor does run such git before a turn
// when nothing turns it off, and its settings leave the filter on. When this
// fails, the vendor changed, and the test above may pass for that reason.
test.skipIf(VENDOR === undefined)(
  `the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION} runs the filter with its own git when nothing turns that off`,
  async () => {
    const ran = await oneTurn((given) => {
      const { includeGitInstructions: _monads, ...vendorDefault } = given;
      return vendorDefault;
    });
    expect(ran).toEqual(["reference-transaction"]);
  },
  60_000,
);
