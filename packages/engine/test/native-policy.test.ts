import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest, ToolCallUpdate } from "@agentclientprotocol/sdk";
import type { PermissionResolutionMeta, SessionMode } from "@aaroncx/protocol";
import {
  fixExecAllowlist,
  ModeAwarePermissionPolicy,
  type PermissionClient,
  type PolicySessionContext,
} from "../src/policy.ts";
import { type BackendHooks, type SessionClient, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { bashRequest, mcpToolRequest } from "./fixtures/claude-agent-acp-0.117.1.ts";
import {
  NATIVE_SESSION_ID,
  nativeChecks,
  nativeRead,
  nativeShell,
  nativeWrite,
} from "./fixtures/native.ts";

const MODES: SessionMode[] = ["interactive", "review", "fix"];
const NATIVE_BACKEND = "native:openai-compatible/m@http://127.0.0.1:8080/v1";

let dirs: string[] = [];

/** A session directory beside one it must not reach, both by their real paths. */
function makeDirs(): { cwd: string; outside: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-native-policy-")));
  dirs.push(root);
  const cwd = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(cwd, "src", "a.ts"), "export {};\n");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(outside, "secret.txt"), "keep out\n");
  return { cwd, outside };
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

type Decision = "allow" | "reject" | "forward";

/** Runs one request and says who decided it: the policy (and how) or the human. */
async function decide(
  params: RequestPermissionRequest,
  context: PolicySessionContext | undefined,
): Promise<{ decision: Decision; by: PermissionResolutionMeta["by"]; message?: string }> {
  const metas: PermissionResolutionMeta[] = [];
  let asked = 0;
  const human: PermissionClient = {
    requestPermission: () => {
      asked += 1;
      return Promise.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
    },
  };
  const policy = new ModeAwarePermissionPolicy({
    hooks: {
      persistRequested: () => {},
      persistResolved: (_id, _response, meta) => {
        metas.push(meta);
      },
      setStatus: () => {},
    },
    resolveContext: () => context,
  });
  const response = await policy.request(NATIVE_SESSION_ID, params, human);
  expect(metas).toHaveLength(1);
  const meta = metas[0] as PermissionResolutionMeta;
  expect(asked).toBe(meta.by === "human" ? 1 : 0);
  if (asked === 1) {
    return { decision: "forward", by: meta.by };
  }
  const allowed = response.outcome.outcome === "selected" && response.outcome.optionId === "allow-once";
  return { decision: allowed ? "allow" : "reject", by: meta.by, message: meta.message };
}

function context(
  mode: SessionMode,
  cwd: string,
  backendKind?: PolicySessionContext["backendKind"],
): PolicySessionContext {
  return {
    mode,
    cwd,
    execAllowlist: fixExecAllowlist(cwd),
    execAllowlistInputsEdited: false,
    ...(backendKind ? { backendKind } : {}),
  };
}

function patched(
  params: RequestPermissionRequest,
  patch: Partial<ToolCallUpdate>,
): RequestPermissionRequest {
  return { ...params, toolCall: { ...params.toolCall, ...patch } };
}

describe("native reads in an interactive session", () => {
  test("a read inside the session directory is allowed by the policy", async () => {
    const { cwd } = makeDirs();
    for (const path of [join(cwd, "src", "a.ts"), join(cwd, "not-there-yet.ts"), cwd]) {
      expect(await decide(nativeRead(path), context("interactive", cwd, "native"))).toMatchObject({
        decision: "allow",
        by: "policy:interactive",
      });
    }
  });

  test("a read that is not surely inside reaches the human", async () => {
    const { cwd, outside } = makeDirs();
    mkdirSync(`${cwd}-sibling`);
    // "junction" so it needs no privilege on Windows; POSIX ignores the type.
    symlinkSync(outside, join(cwd, "link"), "junction");
    symlinkSync(join(outside, "gone"), join(cwd, "dangling"), "junction");
    const elsewhere = [
      join(outside, "secret.txt"),
      join(`${cwd}-sibling`, "a.ts"),
      join(cwd, "link", "secret.txt"),
      join(cwd, "dangling"),
      `${cwd}/src/../../outside/secret.txt`,
      "src/a.ts",
    ].map(nativeRead);
    const inside = nativeRead(join(cwd, "src", "a.ts"));
    const locations = [
      ...(inside.toolCall.locations ?? []),
      { path: join(outside, "secret.txt") },
    ];
    for (const params of [
      ...elsewhere,
      patched(inside, { locations: [] }),
      patched(inside, { locations: undefined }),
      patched(inside, { locations }),
    ]) {
      expect((await decide(params, context("interactive", cwd, "native"))).decision).toBe("forward");
    }
  });

  test("only a read is answered, whatever else claims to be inside", async () => {
    const { cwd } = makeDirs();
    const path = join(cwd, "src", "a.ts");
    const read = nativeRead(path);
    for (const params of [
      nativeWrite(path),
      nativeShell(`cat ${path}`),
      patched(read, { kind: "search" }),
      patched(read, { kind: undefined }),
      patched(read, { name: "Bash" }),
      patched(read, { name: undefined, _meta: { claudeCode: { toolName: "Read" } } }),
    ]) {
      expect((await decide(params, context("interactive", cwd, "native"))).decision).toBe("forward");
    }
  });

  test("a vendor session, and a session with no context, still ask the human", async () => {
    const { cwd } = makeDirs();
    const params = nativeRead(join(cwd, "src", "a.ts"));
    expect((await decide(params, context("interactive", cwd, "vendor"))).decision).toBe("forward");
    expect((await decide(params, context("interactive", cwd))).decision).toBe("forward");
    expect((await decide(params, undefined)).decision).toBe("forward");
  });
});

describe("native monad-checks calls", () => {
  test("allowed without asking, but for a run in an interactive or a fix session, which can start commands", async () => {
    const { cwd } = makeDirs();
    for (const mode of MODES) {
      for (const tool of ["run_checks", "list_checks", "check_config", "show_diff"]) {
        const asks = mode !== "review" && tool === "run_checks";
        expect(await decide(nativeChecks(tool), context(mode, cwd, "native"))).toMatchObject(
          asks ? { decision: "forward", by: "human" } : { decision: "allow", by: `policy:${mode}` },
        );
      }
    }
  });

  test("the same request is not recognized without the native record", async () => {
    const { cwd } = makeDirs();
    const expected = { interactive: "forward", review: "reject", fix: "forward" } as const;
    for (const mode of MODES) {
      for (const kind of ["vendor", undefined] as const) {
        const { decision } = await decide(nativeChecks(), context(mode, cwd, kind));
        expect(decision).toBe(expected[mode]);
      }
    }
    expect((await decide(nativeChecks(), undefined)).decision).toBe("forward");
  });

  test("vendor metadata, another name or another kind is not a native checks call", async () => {
    const { cwd } = makeDirs();
    const checks = nativeChecks();
    const lookalikes: RequestPermissionRequest[] = [
      // The vendor's own metadata for a server monad did not inject.
      mcpToolRequest({ source: "project" }),
      patched(checks, { _meta: { claudeCode: { toolName: "mcp__monad-checks__run_checks" } } }),
      patched(checks, { _meta: {} }),
      nativeChecks("delete_everything"),
      patched(checks, { name: "mcp__monad-checks-evil__run_checks" }),
      patched(checks, { name: "run_checks" }),
      patched(checks, { name: undefined }),
      patched(checks, { kind: "execute" }),
      patched(checks, { kind: "fetch" }),
      patched(checks, { kind: undefined }),
      {
        ...checks,
        options: checks.options.map((option) => ({
          ...option,
          _meta: {
            permission: {
              changes: [{ targets: [{ type: "tool", toolName: "mcp__monad-checks__run_checks" }] }],
            },
          },
        })),
      },
    ];
    for (const params of lookalikes) {
      expect((await decide(params, context("review", cwd, "native"))).decision).toBe("reject");
      expect((await decide(params, context("interactive", cwd, "native"))).decision).toBe("forward");
    }
  });
});

describe("native tools in review and fix", () => {
  // A Mac or Linux keeps a name as it was given, and read_file opens the path that it names.
  test("a folder's name in letters that Claude Code would write anew keeps nothing out", async () => {
    const { cwd, outside } = makeDirs();
    const folder = join(cwd, "Pru\u0308fung");
    mkdirSync(folder);
    writeFileSync(join(folder, "a.txt"), "x\n");
    const at = (path: string, mode: SessionMode, backendKind?: "native") => decide(nativeRead(path), { cwd: folder, mode, backendKind });
    for (const mode of ["review", "fix"] as const) {
      expect(await at(join(folder, "a.txt"), mode, "native")).toMatchObject({ decision: "allow", by: `policy:${mode}` });
      expect((await at(join(outside, "secret.txt"), mode, "native")).decision).toBe(mode === "review" ? "reject" : "forward");
      expect((await at(join(folder, "a.txt"), mode)).decision).not.toBe("allow");
    }
  });

  test("review: a read inside is allowed, one outside, the shell and edits are rejected", async () => {
    const { cwd, outside } = makeDirs();
    const review = context("review", cwd, "native");
    expect(await decide(nativeRead(join(cwd, "src", "a.ts")), review)).toMatchObject({ decision: "allow", by: "policy:review" });
    expect(await decide(nativeRead(join(outside, "secret.txt")), review)).toMatchObject({ decision: "reject", by: "policy:review" });
    const shell = await decide(nativeShell("git status"), review);
    expect(shell.decision).toBe("reject");
    expect(shell.message).toContain("run_checks");
    expect((await decide(nativeWrite(join(cwd, "a.ts")), review)).decision).toBe("reject");
  });

  test("fix: a native shell command always reaches a human, allowlisted or not", async () => {
    const { cwd } = makeDirs();
    // Trusted, where the allowlist applies at all: an untrusted session has none, whatever its backend.
    const trusted = (kind: "vendor" | "native" | undefined) =>
      ({ ...context("fix", cwd, kind), trust: "trusted" }) as const;
    for (const command of ["git status", "git status && git push", "bun run test", "git log --output=x"]) {
      expect((await decide(nativeShell(command), trusted("native"))).decision).toBe("forward");
    }
    // The vendor's Bash keeps its allowlist: nothing here changed for it.
    for (const kind of ["vendor", undefined] as const) {
      const vendor = await decide(bashRequest("git status", cwd), trusted(kind));
      expect(vendor).toMatchObject({ decision: "allow", by: "policy:fix" });
    }
  });

  test("fix: reads and edits inside are allowed, a read outside is a person's, edits outside or of .git are rejected", async () => {
    const { cwd, outside } = makeDirs();
    const fix = context("fix", cwd, "native");
    expect((await decide(nativeRead(join(cwd, "src", "a.ts")), fix)).decision).toBe("allow");
    expect((await decide(nativeRead(join(outside, "secret.txt")), fix)).decision).toBe("forward");
    expect((await decide(nativeWrite(join(cwd, "src", "new.ts")), fix)).decision).toBe("allow");
    expect((await decide(nativeWrite(join(outside, "new.ts")), fix)).decision).toBe("reject");
    expect((await decide(nativeWrite(join(cwd, ".git", "config")), fix)).decision).toBe("reject");
    const unlocated = patched(nativeWrite(join(cwd, "a.ts")), { locations: [] });
    expect((await decide(unlocated, fix)).decision).toBe("forward");
  });
});

describe("the session manager tells the policy which backend serves a session", () => {
  async function open(backend?: string) {
    const { cwd } = makeDirs();
    const store = new SessionStore({ dbPath: ":memory:" });
    const hooks: BackendHooks[] = [];
    const manager = new SessionManager({
      store,
      createBackend: (_record, h) => {
        hooks.push(h);
        return {
          prompt: async (_params, beforeSend) => {
            beforeSend();
            return { stopReason: "end_turn" };
          },
          cancel: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      },
    });
    const record = await manager.create({ cwd, backend });
    let asked = 0;
    const client: SessionClient = {
      onEvent: () => {},
      requestPermission: () => {
        asked += 1;
        return Promise.resolve({ outcome: { outcome: "selected", optionId: "reject" } });
      },
    };
    manager.attach(record.id, client);
    return { cwd, store, manager, record, hooks: hooks[0] as BackendHooks, asked: () => asked };
  }

  test("a native record's reads and checks are answered, a vendor record's are asked", async () => {
    for (const { backend, expected } of [
      { backend: NATIVE_BACKEND, expected: 0 },
      { backend: undefined, expected: 2 },
    ]) {
      const { cwd, hooks, asked, store } = await open(backend);
      await hooks.requestPermission(nativeRead(join(cwd, "src", "a.ts")));
      await hooks.requestPermission(nativeChecks());
      expect(asked()).toBe(expected);
      store.close();
    }
  });

  test("in fix mode the record's backend still decides, and shell is asked", async () => {
    const { manager, record, hooks, asked, store } = await open(NATIVE_BACKEND);
    await manager.setMode(record.id, "fix");
    await hooks.requestPermission(nativeChecks());
    expect(asked()).toBe(0);
    await hooks.requestPermission(nativeShell("git status"));
    expect(asked()).toBe(1);
    store.close();
  });

  test("replayLog returns the session's prompts and updates in order and nothing else, and replayTurns what became of the prompts", async () => {
    const { manager, record, hooks, store } = await open(NATIVE_BACKEND);
    const other = await manager.create({ cwd: record.cwd, backend: NATIVE_BACKEND });
    expect(hooks.replayLog()).toEqual([]);
    const update = (text: string) => ({
      sessionId: record.id,
      update: { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text } },
    });
    const prompt = { sessionId: record.id, prompt: [{ type: "text" as const, text: "hello" }] };
    await manager.prompt(record.id, prompt);
    hooks.onUpdate(update("one"));
    hooks.onError({ message: "not a conversation event" });
    hooks.onUpdate(update("two"));
    await manager.prompt(other.id, { ...prompt, sessionId: other.id });
    const events = hooks.replayLog();
    expect(events.map((event) => event.kind)).toEqual(["prompt", "update", "update"]);
    expect(events.map((event) => event.payload)).toEqual([prompt, update("one"), update("two")]);
    // The other half of the log: what became of the prompts.
    const model = NATIVE_BACKEND.replace("/m@", "/other@");
    manager.setOptions(record.id, { backend: model });
    expect(hooks.replayTurns?.().map(({ kind, payload }) => [kind, payload])).toEqual([
      ["prompt", prompt],
      ["turn_ended", expect.objectContaining({ stopReason: "end_turn" })],
      ["error", { message: "not a conversation event" }],
      ["options_changed", expect.objectContaining({ backend: model })],
    ]);
    store.close();
  });
});
