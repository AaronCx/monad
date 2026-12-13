import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  PermissionOption,
  RequestPermissionRequest,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import { decideFixPermission, execAllowlistFromManifest } from "../src/policy.ts";
import { type BackendHooks, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { type HostileRepo, makeHostileRepo } from "./fixtures/hostile-repo.ts";

/**
 * In an untrusted session nothing the agent wants to execute runs without a
 * human (decision record 0009). A command on the allowlist is only as safe as
 * the directory it runs in: `bun run test` runs the pull request's test
 * files, and git reads hooks and config out of the worktree. The rule is the
 * policy's, at decision time, so a list frozen on the record before the rule
 * existed grants nothing either.
 */

const COMMANDS = ["git status", "git diff", "git add -A", "git commit -m x", "bun run test", "bun test"];

/** What the base commit's package.json froze before this rule. */
const FROZEN = execAllowlistFromManifest(JSON.stringify({ scripts: { test: "bun test" } }));

const OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

function request(sessionId: string, toolCall: Partial<ToolCallUpdate>): RequestPermissionRequest {
  return { sessionId, toolCall: { toolCallId: "t", ...toolCall }, options: OPTIONS };
}

function bash(command: string, sessionId = "s"): RequestPermissionRequest {
  return request(sessionId, { name: "Bash", kind: "execute", rawInput: { command } });
}

let repo: HostileRepo;
let store: SessionStore;

beforeEach(() => {
  repo = makeHostileRepo();
  store = new SessionStore({ dbPath: join(repo.root, "monad.db") });
});

afterEach(() => {
  store.close();
  repo.dispose();
});

describe("decideFixPermission", () => {
  const context = { worktree: "/wt", execAllowlist: FROZEN, execAllowlistInputsEdited: false };

  test("an untrusted session's allowlisted commands all go to a human", () => {
    for (const command of COMMANDS) {
      const decide = (trust: TrustLevel) =>
        decideFixPermission(bash(command), { ...context, trust }).kind;
      expect([command, decide("trusted"), decide("untrusted")]).toEqual([command, "allow", "forward"]);
    }
  });
});

describe("through the session manager", () => {
  /** A live session, and what its attached human (who refuses) was asked. */
  async function session(trust: TrustLevel, mode: SessionMode) {
    let hooks: BackendHooks | undefined;
    const manager = new SessionManager({
      store,
      createBackend: (_record, given) => {
        hooks = given;
        return {
          prompt: () => Promise.resolve({ stopReason: "end_turn" as const }),
          cancel: async () => {},
          close: async () => {},
          setSessionMode: async () => undefined,
        };
      },
    });
    const pr: SessionPr = {
      repo: "example/repo",
      number: 7,
      url: "https://github.com/example/repo/pull/7",
      headSha: repo.prSha,
      baseRef: "main",
      baseSha: repo.baseSha,
      title: "a pull request",
    };
    const { id } = manager.createRecord({ cwd: repo.main, mode, trust, pr });
    const asked: string[] = [];
    return {
      id,
      manager,
      asked,
      activate: async () => {
        await manager.activate(id);
        manager.attach(id, {
          onEvent: () => {},
          requestPermission: (params) => {
            asked.push((params.toolCall.rawInput as { command: string }).command);
            return Promise.resolve({ outcome: { outcome: "selected", optionId: "reject" } });
          },
        });
      },
      run: async (command: string) => {
        const response = await (hooks as BackendHooks).requestPermission(bash(command, id));
        return response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
      },
    };
  }

  test("fixing an untrusted review freezes an empty allowlist and asks about every command", async () => {
    const { id, manager, asked, activate, run } = await session("untrusted", "review");
    await activate();
    await manager.setMode(id, "fix");
    expect(manager.get(id)?.trust).toBe("untrusted");
    expect(manager.get(id)?.execAllowlist).toEqual([]);
    for (const command of COMMANDS) {
      expect([command, await run(command)]).toEqual([command, "reject"]);
    }
    expect(asked).toEqual(COMMANDS);
  });

  test("a stored record that already carries a frozen allowlist is asked about too", async () => {
    const { id, manager, asked, activate, run } = await session("untrusted", "fix");
    // What monad before this rule stored for a review-derived fix session.
    store.setExecAllowlist(id, FROZEN);
    await activate();
    expect(manager.get(id)?.execAllowlist).toEqual(FROZEN);
    for (const command of COMMANDS) {
      expect([command, await run(command)]).toEqual([command, "reject"]);
    }
    expect(asked).toEqual(COMMANDS);
  });

  test("control: a trusted review's allowlist, frozen from the base commit, still runs alone", async () => {
    const { id, manager, asked, activate, run } = await session("trusted", "review");
    await activate();
    await manager.setMode(id, "fix");
    expect(manager.get(id)?.execAllowlist).toEqual(FROZEN);
    for (const command of COMMANDS) {
      expect([command, await run(command)]).toEqual([command, "allow"]);
    }
    expect(asked).toEqual([]);
  });
});
