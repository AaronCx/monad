import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMode } from "@aaroncx/protocol";
import { AcpClientBackend, type AcpHarness, HARNESSES, lookAtHarness, vendorSessionMeta } from "../src/index.ts";
import { fakeModelApi, VENDOR } from "./fixtures/real-vendor.ts";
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
  ["signed in with another company", { CLAUDE_CODE_USE_FOUNDRY: "1" }, { state: "ready", version: row.version, elsewhere: true }],
  ["signed in with a gateway", { CLAUDE_CODE_USE_GATEWAY: "1", ANTHROPIC_AUTH_TOKEN: "made-up" }, { state: "ready", version: row.version, elsewhere: true }],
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

async function start(more: Record<string, string> = {}, cwd = "cwd"): Promise<AcpClientBackend> {
  return AcpClientBackend.start({
    harness: row,
    command: (await row.command(process.env)).argv,
    cwd: join(root, cwd),
    env: { ...env, PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-key-for-a-loopback-api", ...more },
    stderr: "ignore",
    monadSessionId: "s",
    sessionMeta: vendorSessionMeta({ mode: "interactive", trust: "untrusted", fromPhone: false }),
    hooks: {
      onUpdate() {},
      requestPermission: () => Promise.reject(new Error("not asked")),
      setAgentSessionId() {},
      onError() {},
      onVendorModeChange() {},
      replayLog: () => [],
    },
  });
}

test.skipIf(VENDOR === undefined)(
  "the pinned Claude Code has every mode and option that its row names",
  async () => {
    const backend = await start();
    try {
      await backend.newSession();
      const modes = Object.keys(row.modes ?? {}) as SessionMode[];
      expect(modes.toSorted()).toEqual(["fix", "interactive", "review"]);
      for (const mode of modes) {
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

test.skipIf(VENDOR === undefined)(
  "the pinned Claude Code offers only the models that the folder's settings leave, where monad has it read none of them too",
  async () => {
    mkdirSync(join(root, "small", ".claude"), { recursive: true });
    const settings = { availableModels: ["haiku"], model: "haiku", effortLevel: "low", env: { ANTHROPIC_MODEL: "haiku" } };
    writeFileSync(join(root, "small", ".claude", "settings.json"), JSON.stringify(settings));
    const offered: string[][] = [];
    const api = fakeModelApi();
    for (const cwd of ["cwd", "small"]) {
      const backend = await start({ ANTHROPIC_BASE_URL: api.url }, cwd);
      try {
        await backend.newSession();
        offered.push(backend.offer()?.models.map(({ id }) => id) ?? []);
        await backend.setSessionMode("interactive");
        await backend.prompt({ sessionId: "s", prompt: [{ type: "text", text: "Say ok." }] }, () => {});
      } finally {
        await backend.close();
      }
    }
    api.stop();
    // Nothing else in that file counts (decision record 0007): the model that runs is the same in both.
    expect(api.asked).toHaveLength(2);
    expect(api.asked[1]).toEqual(api.asked[0] as (typeof api.asked)[number]);
    expect(api.asked[0]?.model).not.toContain("haiku");
    // So the list of one folder is nobody else's (SessionManager, noteOffer).
    expect(offered[1]).toEqual(["default", "haiku"]);
    expect(offered[0]).toEqual(expect.arrayContaining(["default", "haiku", "sonnet"]));
  },
  60_000,
);

test.skipIf(VENDOR === undefined)(
  "the pinned Claude Code runs the next prompt on another model, and takes its effort back",
  async () => {
    const api = fakeModelApi();
    const backend = await start({ ANTHROPIC_BASE_URL: api.url });
    try {
      await backend.newSession();
      await backend.setSessionMode("interactive");
      for (const options of [
        { model: "opus", effort: "low" },
        { model: "sonnet", effort: "high" },
        { model: "opus" },
      ]) {
        backend.useOptions({ backend: "claude-acp", ...options });
        await backend.prompt({ sessionId: "s", prompt: [{ type: "text", text: "Say ok." }] }, () => {});
      }
      const [first, second, third] = api.asked;
      expect(api.asked).toHaveLength(3);
      expect(first).toEqual({ model: expect.stringContaining("opus"), effort: "low" });
      expect(second).toEqual({ model: expect.stringContaining("sonnet"), effort: "high" });
      // The adapter alone would take "high" along to the next model that has it.
      expect(third?.model).toContain("opus");
      expect(third?.effort).not.toBe("high");
    } finally {
      await backend.close();
      api.stop();
    }
  },
  120_000,
);
