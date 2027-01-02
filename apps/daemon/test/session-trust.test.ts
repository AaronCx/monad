import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import {
  type ClientConnection,
  client,
  methods,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import { VENDOR_ASKS } from "@aaroncx/backends";
import { createHttpStream } from "@aaroncx/engine/transport";
import type { SessionRecord } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";

/**
 * Decision record 0009 through the real monadd with the fake ACP agent as the
 * backend. monadd's session/new (what `monad run` and an editor through
 * `monad acp-stdio` both reach) names no trust level, so the daemon decides
 * it from the cwd: inside monad's own worktrees root the session is
 * untrusted, and the vendor session is opened with strict MCP config and
 * without the PR's instructions. The fake agent records the `_meta` of every session/new in
 * <cwd>/fake-agent-mcp.jsonl.
 */

const DAEMON_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url),
);

/** The settings of every interactive session (vendor-session-options.test.ts spells out the tools that ask), but for asksIn. */
const SETTINGS = {
  remoteControlAtStartup: false,
  disableAutoMode: "disable",
  sandbox: { autoAllowBashIfSandboxed: false },
  disableAllHooks: true,
  claudeMdExcludes: expect.any(Array), // What is in monad's own folder (own-folder.test.ts).
  env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1", CLAUDE_CODE_PLUGIN_DIRS: "", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" },
};
/** By what Claude Code says there an answer lasts as long as its workflow. */
const TOLD_ON = {
  emitRawSDKMessages: [
    { type: "system", subtype: "background_tasks_changed" },
    { type: "system", subtype: "session_state_changed" },
  ],
};
const managedSettings = { strictKnownMarketplaces: [], permissions: { deny: ["Skill(loop)", "Skill(proactive)"], ask: [] } };

/** The options a plain interactive session in the user's own directory gets: the user tier, and the project's instructions. */
const OWN_FOLDER_META = {
  claudeCode: {
    ...TOLD_ON,
    options: {
      settings: { ...SETTINGS, env: { ...SETTINGS.env, CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } },
      managedSettings,
      allowDangerouslySkipPermissions: false,
      settingSources: ["user"],
      additionalDirectories: ["."],
    },
  },
};

/**
 * The options an untrusted session gets: the user tier only, and no git of
 * the vendor's own, before a turn or for a worktree of its own.
 */
const UNTRUSTED_META = {
  claudeCode: {
    ...TOLD_ON,
    options: {
      settings: { ...SETTINGS, includeGitInstructions: false },
      managedSettings,
      allowDangerouslySkipPermissions: false,
      disallowedTools: ["Agent", "EnterWorktree", "Workflow"],
      settingSources: ["user"],
      strictMcpConfig: true,
    },
  },
};

/**
 * The same with the rules that make it a question to read in this monadd's own folder (decision record 0018): in all of it, or in
 * all but `worktrees`, for a session whose own folder is in there. And each search, which can begin above it.
 */
function asksIn<T extends { claudeCode: { options: { settings: object } } }>({ claudeCode }: T, names: "**" | "[a-vx-z.]*"): unknown {
  // A folder's path in a rule has a slash before the letter of a Windows drive.
  const folder = realpathSync.native(home).replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
  const settings = { ...claudeCode.options.settings, permissions: { ask: [...VENDOR_ASKS, `Read(/${folder}/${names})`, "Grep", "Glob"] } };
  return { claudeCode: { ...claudeCode, options: { ...claudeCode.options, settings } } };
}

interface RunningDaemon {
  proc: Subprocess<"ignore", "pipe", "pipe">;
  port: number;
  token: string;
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function bootDaemon(home: string): Promise<RunningDaemon> {
  const infoPath = join(home, "monadd.json");
  const proc = Bun.spawn([process.execPath, DAEMON_MAIN, "--port", "0", "--foreground"], {
    env: {
      ...process.env,
      MONAD_HOME: home,
      MONAD_BACKEND_CMD: [process.execPath, FAKE_AGENT].join(" "),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitFor(() => existsSync(infoPath), "monadd.json to appear");
  const info = JSON.parse(readFileSync(infoPath, "utf8")) as { port: number };
  const token = readFileSync(join(home, "token"), "utf8").trim();
  return { proc, port: info.port, token };
}

function recordedMeta(cwd: string): unknown[] {
  const file = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { _meta: unknown })._meta);
}

let home: string;
let elsewhere: string;
let daemon: RunningDaemon;
let connection: ClientConnection;

async function newSession(cwd: string): Promise<string> {
  const response = await connection.agent.request(methods.agent.session.new, {
    cwd,
    mcpServers: [],
  });
  return response.sessionId;
}

async function storedSession(sessionId: string): Promise<SessionRecord | undefined> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/sessions`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  const { sessions } = (await response.json()) as { sessions: SessionRecord[] };
  return sessions.find((record) => record.id === sessionId);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-trust-it-"));
  elsewhere = mkdtempSync(join(tmpdir(), "monad-trust-it-cwd-"));
  daemon = await bootDaemon(home);
  connection = client({ name: "trust-test-client" })
    .onNotification(methods.client.session.update, () => {})
    .onRequest(methods.client.session.requestPermission, () => {
      throw new Error("unexpected permission request");
    })
    .connect(
      createHttpStream(`http://127.0.0.1:${daemon.port}/acp`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      }),
    );
  await connection.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });
}, 30_000);

afterAll(async () => {
  connection?.close();
  daemon.proc.kill();
  await daemon.proc.exited;
  await removeDir(home);
  await removeDir(elsewhere);
});

describe("session/new from an ACP client", () => {
  test("in a plain directory: trusted, with the project's instructions", async () => {
    const cwd = join(elsewhere, "my-repo");
    mkdirSync(cwd);
    const sessionId = await newSession(cwd);
    expect((await storedSession(sessionId))?.trust).toBe("trusted");
    expect(recordedMeta(cwd)).toEqual([asksIn(OWN_FOLDER_META, "**")]);
  }, 20_000);

  test("inside the worktrees root: untrusted, with the user tier only", async () => {
    const worktree = join(home, "worktrees", "0123456789ab", "0193f0c0-0000-7000-8000-00000000aaaa");
    mkdirSync(worktree, { recursive: true });
    const sessionId = await newSession(worktree);
    expect((await storedSession(sessionId))?.trust).toBe("untrusted");
    expect(recordedMeta(worktree)).toEqual([asksIn(UNTRUSTED_META, "[a-vx-z.]*")]);
  }, 20_000);

  test("through a symlink into the worktrees root: untrusted, with the user tier only", async () => {
    const worktree = join(home, "worktrees", "0123456789ab", "0193f0c0-0000-7000-8000-00000000bbbb");
    mkdirSync(worktree, { recursive: true });
    const link = join(elsewhere, "innocent-name");
    symlinkSync(worktree, link);
    const sessionId = await newSession(link);
    expect((await storedSession(sessionId))?.trust).toBe("untrusted");
    // The vendor runs in the link; its recording lands in the real directory.
    expect(recordedMeta(worktree)).toEqual([asksIn(UNTRUSTED_META, "[a-vx-z.]*")]);
  }, 20_000);
});
