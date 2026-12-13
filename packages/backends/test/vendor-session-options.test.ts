import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import type { SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import {
  createClaudeBackend,
  vendorMayLoadProjectConfig,
  vendorSessionMeta,
} from "../src/index.ts";

/**
 * What monad tells the vendor when it opens or restores a session (decision
 * record 0009). Every session/new and session/load carries
 * `_meta.claudeCode.options`: Remote Control off always, and the user
 * settings tier only plus strict MCP config for every session but a plain
 * interactive one in the user's own directory.
 *
 * The fake agent records each session/new and session/load as one JSON line
 * in <cwd>/fake-agent-mcp.jsonl, `_meta` included.
 */

const FIXTURE = new URL("./fixtures/fake-agent.ts", import.meta.url).pathname;

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

/** The options a session that may load its directory's config gets. */
const USER_CONFIG_META = {
  claudeCode: { options: { settings: { remoteControlAtStartup: false } } },
};

/** The options every other session gets. */
const USER_TIER_ONLY_META = {
  claudeCode: {
    options: {
      settings: { remoteControlAtStartup: false },
      settingSources: ["user"],
      strictMcpConfig: true,
    },
  },
};

interface RecordedOpen {
  method: string;
  _meta: unknown;
}

function recordedOpens(cwd: string): RecordedOpen[] {
  const file = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedOpen);
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function managerOver(store: SessionStore, ...flags: string[]): SessionManager {
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE, ...flags] }),
  });
  cleanups.push(() => manager.shutdown());
  return manager;
}

function memoryStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  return store;
}

/** Restarts the backend through the restore path: a fresh manager, one prompt. */
async function restore(store: SessionStore, id: string, ...flags: string[]): Promise<void> {
  const manager = managerOver(store, ...flags);
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "after restart" }] });
}

describe("vendorMayLoadProjectConfig (decision record 0009)", () => {
  // Every combination, spelled out rather than recomputed, so the table is
  // the rule. Only the first row may load the directory's own config.
  const table: Array<[SessionMode, TrustLevel, SessionPr | undefined, boolean]> = [
    ["interactive", "trusted", undefined, true],
    ["interactive", "trusted", PR, false],
    ["interactive", "untrusted", undefined, false],
    ["interactive", "untrusted", PR, false],
    ["review", "trusted", undefined, false],
    ["review", "trusted", PR, false],
    ["review", "untrusted", undefined, false],
    ["review", "untrusted", PR, false],
    ["fix", "trusted", undefined, false],
    ["fix", "trusted", PR, false],
    ["fix", "untrusted", undefined, false],
    ["fix", "untrusted", PR, false],
  ];
  for (const [mode, trust, pr, expected] of table) {
    test(`${mode}, ${trust}, ${pr ? "with a PR" : "no PR"}: ${expected ? "may" : "may not"}`, () => {
      expect(vendorMayLoadProjectConfig({ mode, trust, pr })).toBe(expected);
      expect(vendorSessionMeta({ mode, trust, pr })).toEqual(
        expected ? USER_CONFIG_META : USER_TIER_ONLY_META,
      );
    });
  }
});

describe("session options on create and on restore", () => {
  const cases: Array<{
    label: string;
    mode: SessionMode;
    trust: TrustLevel;
    pr?: SessionPr;
    meta: unknown;
  }> = [
    { label: "interactive", mode: "interactive", trust: "trusted", meta: USER_CONFIG_META },
    { label: "review, trusted", mode: "review", trust: "trusted", pr: PR, meta: USER_TIER_ONLY_META },
    {
      label: "review, untrusted",
      mode: "review",
      trust: "untrusted",
      pr: PR,
      meta: USER_TIER_ONLY_META,
    },
    { label: "fix", mode: "fix", trust: "untrusted", pr: PR, meta: USER_TIER_ONLY_META },
  ];

  for (const { label, mode, trust, pr, meta } of cases) {
    test(`${label}: session/new and session/load carry the same options`, async () => {
      const cwd = tempDir("monad-vendor-options-");
      const store = memoryStore();
      const first = managerOver(store);
      const record = await first.create({ cwd, mode, trust, pr });
      await first.shutdown();
      await restore(store, record.id);

      const opens = recordedOpens(cwd);
      expect(opens.map((open) => open.method)).toEqual(["session/new", "session/load"]);
      expect(opens[0]?._meta).toEqual(meta);
      expect(opens[1]?._meta).toEqual(meta);
    });
  }
});

describe("a restored session never comes back with the vendor's default sources", () => {
  test("an untrusted review restored through session/load keeps the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id);

    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(USER_TIER_ONLY_META);
  });

  test("the fresh session started when session/load fails carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--fail-load");

    // The failed load is recorded by nothing (the fake throws first); what
    // reaches the vendor afterwards is a second session/new.
    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(USER_TIER_ONLY_META);
  });

  test("the fresh session started when the vendor cannot load carries the same options", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const store = memoryStore();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "fix", trust: "untrusted", pr: PR });
    await first.shutdown();
    await restore(store, record.id, "--no-load");

    const opens = recordedOpens(cwd);
    expect(opens.map((open) => open.method)).toEqual(["session/new", "session/new"]);
    expect(opens[1]?._meta).toEqual(USER_TIER_ONLY_META);
  });

  test("a record written before the trust field is restored with the user tier only", async () => {
    const cwd = tempDir("monad-vendor-options-");
    const dbPath = join(tempDir("monad-vendor-options-db-"), "monad.db");
    const store = new SessionStore({ dbPath });
    cleanups.push(() => store.close());
    const first = managerOver(store);
    // A plain interactive session, which opened with the user's own config.
    const record = await first.create({ cwd });
    await first.shutdown();
    expect(recordedOpens(cwd)[0]?._meta).toEqual(USER_CONFIG_META);

    // An M2 row: the trust column exists after the migration but is NULL,
    // which reads back as untrusted (decision record 0009, default deny).
    const db = new Database(dbPath, { strict: true });
    db.query("UPDATE sessions SET trust = NULL WHERE id = $id").run({ id: record.id });
    db.close();
    expect(store.get(record.id)?.trust).toBe("untrusted");

    await restore(store, record.id);
    const load = recordedOpens(cwd).find((open) => open.method === "session/load");
    expect(load?._meta).toEqual(USER_TIER_ONLY_META);
  });
});
