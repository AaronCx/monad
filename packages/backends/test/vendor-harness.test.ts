import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClientBackend, type AcpHarness, HARNESSES, lookAtHarness, vendorSessionMeta } from "../src/index.ts";
import { VENDOR } from "./fixtures/real-vendor.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

/**
 * The rows of the table of harnesses against the programs themselves, in the pinned version (decision record 0016):
 * a row may only say what its program does. The home folder, the vendor's folder and the server it would ask a model of
 * are the test's own, so no login of this machine is read and no model runs.
 */

const row = HARNESSES["claude-acp"];
let root: string;
let env: Record<string, string>;
const asked: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    asked.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response("no model here", { status: 500 });
  },
});

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "monad-vendor-harness-")));
  mkdirSync(join(root, "cwd"));
  env = {
    HOME: root,
    // Beside HOME: with a folder of its own the vendor also looks under a name of its own in the system's keychain.
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
});
afterAll(async () => {
  server.stop(true);
  await removeDir(root);
});

test.skipIf(VENDOR === undefined).each([
  ["signed in", { ANTHROPIC_API_KEY: "test-key-for-a-loopback-api" }, { state: "ready", version: row.version }],
  [
    "not signed in",
    {},
    { state: "not_signed_in", hint: "Claude Code is not signed in. On the computer run: monad harness", version: row.version },
  ],
])(
  "the pinned Claude Code says that it is %s, and asks no model",
  async (_name, key, expected) => {
    const before = asked.length;
    const harness: AcpHarness = {
      ...row,
      signInState: (start) => row.signInState({ ...start, env: { ...start.env, ...env, ...key } }),
    };
    expect<unknown>(await lookAtHarness(harness, { cwd: join(root, "cwd"), signal: new AbortController().signal })).toEqual(expected);
    expect(asked.slice(before)).toEqual([]);
  },
  60_000,
);

test.skipIf(VENDOR === undefined)(
  "the pinned Claude Code has every mode and option that its row names",
  async () => {
    const cwd = join(root, "cwd");
    const backend = await AcpClientBackend.start({
      harness: row,
      command: row.command(process.env),
      cwd,
      env: { ...env, PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-key-for-a-loopback-api" },
      stderr: "ignore",
      monadSessionId: "s",
      sessionMeta: vendorSessionMeta({ mode: "interactive", trust: "untrusted", pr: undefined }),
      hooks: {
        onUpdate() {},
        requestPermission: () => Promise.reject(new Error("not asked")),
        setAgentSessionId() {},
        onError() {},
        onVendorModeChange() {},
        replayLog: () => [],
      },
    });
    try {
      await backend.newSession();
      for (const mode of Object.keys(row.modes) as Array<keyof typeof row.modes>) {
        // Throws where the vendor does not offer the mode, or does not take it.
        expect(await backend.setSessionMode(mode)).toBeUndefined();
      }
      const models = backend.offer()?.models ?? [];
      expect(models.length).toBeGreaterThan(1);
      expect(models.some(({ efforts }) => (efforts?.length ?? 0) > 1)).toBe(true);
      const { id } = models.at(-1) as { id: string };
      await backend.applyOptions({ model: id });
    } finally {
      await backend.close();
    }
  },
  60_000,
);
