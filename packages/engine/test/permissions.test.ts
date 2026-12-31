import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { plannedCommands } from "@aaroncx/checks";
import { ErrorPayloadSchema, type PermissionsRefusal, PermissionsRefusalSchema, publicKeyOf, type SessionMode, type SessionRecord } from "@aaroncx/protocol";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { checksBinding } from "../src/checks-binding.ts";
import { DeviceStore } from "../src/devices.ts";
import { PermissionsRefusedError, permissionsJudge, STOPS_ASKING, stopsAsking, type WhatAsks, whyItAsks } from "../src/permissions.ts";
import { type ChecksPlan, ModeAwarePermissionPolicy, type PermissionPolicyHooks } from "../src/policy.ts";
import { Projects } from "../src/projects.ts";
import { type BackendHooks, type SessionBackend, type SessionClient, SessionManager, SessionWriteError, type SubmittedPrompt } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { mcpToolRequest } from "./fixtures/claude-agent-acp-0.117.1.ts";
import { toldBy } from "./fixtures/log-events.ts";

/**
 * The sessions in which nothing asks (decision record 0018): what can become one, for which phones, the only moments in
 * which monad says yes by itself, the one check of a message, and every end of it. With the real store, the real list of
 * phones, a registered folder, and a backend that asks whenever the test has it ask.
 */

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const YES = { outcome: { outcome: "selected", optionId: "yes" } };
const CANCELLED = { outcome: { outcome: "cancelled" } };
const NONE = "still open";

class Backend implements SessionBackend {
  turns: Array<{ text: string; end: (stopReason?: PromptResponse["stopReason"]) => void }> = [];
  asked = 0;
  modes: SessionMode[] = [];
  /** What a cancel does before it answers. */
  onCancel: () => Promise<unknown> = async () => {};
  /** What its process does before it exits. */
  onClose: () => Promise<unknown> = async () => {};
  setSessionMode = async (mode: SessionMode): Promise<undefined> => {
    this.modes.push(mode);
  };
  /** What a message waits for in it before it leaves, as for a vendor that starts. */
  beforeIt: () => Promise<unknown> | undefined = () => undefined;
  /** What happens between a message that monad kept back there and its return to monad. */
  onKept: () => unknown = () => undefined;
  constructor(readonly hooks: BackendHooks) {}
  async prompt({ prompt }: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    await this.beforeIt();
    try {
      beforeSend();
    } catch (error) {
      this.onKept();
      throw error;
    }
    const text = prompt[0]?.type === "text" ? prompt[0].text : "";
    return await new Promise((resolve) => this.turns.push({ text, end: (stopReason = "end_turn") => resolve({ stopReason }) }));
  }
  async cancel(): Promise<void> {
    await this.onCancel();
  }
  async close(): Promise<void> {
    await this.onClose();
  }
  /** A question about a command, as Claude asks one. */
  ask(command: string, options: RequestPermissionRequest["options"] = OPTIONS): Promise<RequestPermissionResponse> {
    this.asked += 1;
    return this.hooks.requestPermission({
      sessionId: "vendor",
      toolCall: { toolCallId: `call-${this.asked}`, name: "Bash", kind: "execute", title: command, rawInput: { command } },
      options,
    });
  }
}

const OPTIONS: RequestPermissionRequest["options"] = [
  { optionId: "always", name: "Yes, always", kind: "allow_always" },
  { optionId: "yes", name: "Yes", kind: "allow_once" },
  { optionId: "no", name: "No", kind: "reject_once" },
];

/** What became of a question by now: a person's, who is not there, stays open. */
const soon = (answer: Promise<RequestPermissionResponse>): Promise<unknown> => Promise.race([answer, Bun.sleep(30).then(() => NONE)]);

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The time stands still until the test puts it on, so that no pause of a busy computer ends an hour. */
function stopClock(): { on(ms: number): void } {
  const real = Date.now;
  let time = real();
  Date.now = () => time;
  cleanups.push(() => {
    Date.now = real;
  });
  return {
    on: (ms) => {
      time += ms;
    },
  };
}

const key = () => publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);

/** A state directory, a registered folder and an ordinary one. */
function place() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, repo, other] = [join(root, "home"), join(root, "repo"), join(root, "other")];
  for (const folder of [home, join(repo, ".git"), join(other, ".git")]) {
    mkdirSync(folder, { recursive: true });
  }
  return { root, home, repo, other, dbPath: join(home, "monad.db") };
}

type Place = ReturnType<typeof place>;

interface Options {
  permissionsEndMs?: number;
  pid?: number;
  processAlive?: (pid: number) => boolean;
  onStart?: () => Promise<unknown>;
}

/** A monadd on that state directory, as main.ts and the door put it together. */
function open(at: Place, options: Options = {}) {
  const { onStart, ...rest } = options;
  const store = new SessionStore({ dbPath: at.dbPath, index: false });
  const devices = new DeviceStore({ dbPath: at.dbPath });
  const projects = new Projects(store, { env: { MONAD_HOME: at.home }, home: at.root });
  const backends = new Map<string, Backend>();
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    env: { MONAD_HOME: at.home },
    ...rest,
    createBackend: async (record, hooks) => {
      await onStart?.();
      const backend = new Backend(hooks);
      backends.set(record.id, backend);
      return backend;
    },
  });
  manager.judgePermissions(permissionsJudge(projects, devices));
  manager.gateQueue((record, { deviceId }) => {
    if (deviceId !== undefined && !devices.isActive(deviceId)) {
      return "withdraw";
    }
    return projects.writable(record).writable ? "start" : "hold";
  });
  let stopped = false;
  const stop = async (killed = false) => {
    if (!stopped) {
      stopped = true;
      if (!killed) {
        await manager.shutdown();
      }
      devices.close();
      store.close();
    }
  };
  cleanups.push(() => stop());
  const pair = (name: string) =>
    devices.add({ id: crypto.randomUUID(), name, keyKind: "secure-enclave", publicKey: key(), requestKey: key(), machineKeys: "keys", pairingId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" });
  const changes = (id: string) => store.replayKinds(id, ["permissions_changed"]).map(({ payload }) => payload as Record<string, unknown>);
  const by = (id: string) => store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by: string }).by);
  const errors = (id: string) => store.replayKinds(id, ["error"]).map(({ payload }) => toldBy(payload));
  return { store, devices, projects, manager, backends, pair, changes, by, errors, stop };
}

/** A session in the registered folder, a phone that the computer allows it, and that phone's choice that nothing asks. */
async function setup(options: Options = {}, skip = true) {
  const at = place();
  const monad = open(at, options);
  monad.projects.add(at.repo);
  const phone = monad.pair("Pocket");
  monad.devices.allow("skip", [phone.id]);
  const { id } = await monad.manager.create({ cwd: at.repo });
  const backend = monad.backends.get(id) as Backend;
  if (skip) {
    expect(monad.manager.setPermissions(id, "skip", { deviceId: phone.id, name: phone.name })).toBe("changed");
  }
  let sent = 0;
  const message = (more: Partial<SubmittedPrompt> = {}): SubmittedPrompt => {
    sent += 1;
    return { promptId: `m-${sent}`, text: `say ${sent}`, deviceId: phone.id, signed: true, permissions: "skip", ...more };
  };
  /** A message that was signed for skip, and its turn. */
  const turn = async (more: Partial<SubmittedPrompt> = {}) => {
    const before = backend.turns.length;
    monad.manager.submit(id, message(more));
    await until(() => backend.turns.length > before, "the turn");
    return backend.turns.at(-1) as Backend["turns"][number];
  };
  return { ...monad, at, phone, by1: { deviceId: phone.id, name: phone.name }, id, backend, message, turn, resolved: () => monad.by(id) };
}

const idle = async ({ manager, id }: { manager: SessionManager; id: string }) => await until(() => !manager.inTurn(id), "the end of the turn");

describe("what can leave asking", () => {
  const PLAIN: WhatAsks = { mode: "interactive", backend: "claude-acp", trust: "trusted", registered: true, allowed: true };
  const cases: Array<[PermissionsRefusal, Partial<WhatAsks>]> = [
    ["review", { mode: "review" }],
    ["fix", { mode: "fix" }],
    ["pull_request", { pullRequest: true }],
    ["chat", { origin: "chat", registered: false }],
    ["mixed", { backend: "mixed" }],
    ["own_copy", { origin: "copy" }],
    ["picked_folder", { origin: "repository" }],
    ["picked_folder", { origin: "folder" }],
    ["not_trusted", { trust: "untrusted" }],
    ["not_registered", { registered: false }],
    ["allow_on_computer", { allowed: false }],
  ];

  test("an interactive session in the registered folder itself, with a phone that the computer allows it, and nothing else", () => {
    expect(whyItAsks("skip", PLAIN)).toBeUndefined();
    for (const [reason, about] of cases) {
      expect([about, whyItAsks("skip", { ...PLAIN, ...about })]).toEqual([about, reason]);
    }
    // What the session is comes before what the phone may: allowing it on the computer would not help there.
    expect(whyItAsks("skip", { ...PLAIN, origin: "copy", allowed: false })).toBe("own_copy");
    // Codex and opencode too, by the same rules (decision records 0020 and 0021).
    for (const backend of ["codex-acp", "opencode-acp"]) {
      for (const [reason, about] of cases.filter(([, more]) => more.backend === undefined)) {
        expect([backend, about, whyItAsks("skip", { ...PLAIN, backend, ...about })]).toEqual([backend, about, reason]);
      }
      expect(whyItAsks("skip", { ...PLAIN, backend })).toBeUndefined();
    }
    // The others are about a judge, which nothing asks here (permissions-auto.test.ts).
    const judge = ["not_available", "harness_cannot", "model_cannot", "changed_address", "version_too_old"];
    expect(new Set([...cases.map(([reason]) => reason as string), ...judge])).toEqual(new Set(PermissionsRefusalSchema.options));
  });

  test("the automatic mode is not available where nobody says that the harness can do it", async () => {
    expect(whyItAsks("auto", PLAIN)).toBe("not_available");
    const s = await setup({}, false);
    expect(() => s.manager.setPermissions(s.id, "auto", s.by1)).toThrow(new PermissionsRefusedError("not_available", "auto"));
    expect(s.manager.permissionsOf(s.id)).toEqual({ permissions: "ask" });
  });

  test("each reason has a sentence of its own", () => {
    const said = PermissionsRefusalSchema.options.map((reason) => new PermissionsRefusedError(reason, "skip").message);
    expect(new Set(said).size).toBe(said.length);
    expect(new PermissionsRefusedError("harness_cannot", "auto").message).toBe("Only Claude Code can decide by itself in monad so far.");
    // One ends with the command to type, without a stop behind it.
    expect(said.filter((sentence) => !/^[A-Z].*(\.|: monad permissions allow skip)$/.test(sentence))).toEqual([]);
  });

  test("as it begins the log says what holds from then on, with Codex also that its sandbox is off", () => {
    const general =
      "Nothing asks in this session from now on. Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again.";
    expect(["claude-acp", "native:anthropic/claude-x", "opencode-acp", "codex-acp"].map((backend) => stopsAsking("skip", backend))).toEqual([
      general,
      general,
      general,
      `${general} Codex then also works without its sandbox: what it runs can do all that you can on this computer, the network included.`,
    ]);
    expect(stopsAsking("auto", "claude-acp")).toBe(STOPS_ASKING.auto);
  });

  test("real sessions of each kind are refused with their reason, and go on asking", async () => {
    const { manager, store, projects, at, by1, backends } = await setup({}, false);
    const pr = { repo: "a/b", number: 1, url: "https://example.com", headSha: "h", baseRef: "main", baseSha: "b", title: "t" };
    const make = async (more: Partial<Parameters<SessionManager["create"]>[0]> = {}, kind?: "chat" | "copy" | "repository" | "folder") => {
      const { id, cwd } = manager.createRecord({ cwd: at.repo, ...more });
      if (kind) {
        store.writing.setOrigin({ sessionId: id, kind, path: cwd, projectId: projects.all()[0]?.id });
      }
      await manager.activate(id);
      return id;
    };
    const ids: Array<[PermissionsRefusal, string]> = [
      ["review", await make({ mode: "review" })],
      ["fix", await make({ mode: "fix" })],
      ["pull_request", await make({ pr, trust: "trusted" })],
      ["chat", await make({ cwd: at.other }, "chat")],
      ["own_copy", await make({ trust: "trusted" }, "copy")],
      ["picked_folder", await make({ trust: "trusted" }, "repository")],
      ["picked_folder", await make({ trust: "trusted" }, "folder")],
      ["not_trusted", await make({ trust: "untrusted" })],
      ["not_registered", await make({ cwd: at.other })],
    ];
    for (const [reason, id] of ids) {
      expect(() => manager.setPermissions(id, "skip", by1), reason).toThrow(new PermissionsRefusedError(reason, "skip"));
      expect(store.replayKinds(id, ["permissions_changed"]), reason).toEqual([]);
      expect(manager.get(id)?.permissions, reason).toBeUndefined();
    }
    const asking = backends.get(ids.at(-1)?.[1] as string) as Backend;
    expect(await soon(asking.ask("touch x"))).toBe(NONE);
  });

  test("nothing in how a session is made at the computer does it", async () => {
    const { manager, at } = await setup({}, false);
    const { id } = await manager.create({ cwd: at.repo, permissions: "skip" } as Parameters<SessionManager["create"]>[0]);
    expect([manager.get(id)?.permissions, manager.permissionsOf(id)]).toEqual([undefined, { permissions: "ask" }]);
  });

  test("a word that this monad does not know reads as ask", async () => {
    const s = await setup();
    const db = (s.store as unknown as { db: Database }).db;
    db.query("UPDATE sessions SET permissions = 'whatever' WHERE id = ?").run(s.id);
    expect(s.manager.permissionsOf(s.id)).toEqual({ permissions: "ask" });
    const turn = await s.turn();
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    turn.end();
  });

  test("not where nobody said which phones and folders count", async () => {
    const at = place();
    const store = new SessionStore({ dbPath: at.dbPath, index: false });
    cleanups.push(() => store.close());
    const manager = new SessionManager({ store, env: { MONAD_HOME: at.home }, createBackend: (_record, hooks) => new Backend(hooks) });
    const { id } = await manager.create({ cwd: at.repo });
    expect(() => manager.setPermissions(id, "skip", { deviceId: "d", name: "n" })).toThrow(new PermissionsRefusedError("not_registered", "skip"));
  });
});

describe("which phones may choose it", () => {
  test("those that the computer allowed, by their approval key: not one that is paired later", async () => {
    const { devices, manager, id, pair, phone } = await setup({}, false);
    const later = pair("Later");
    expect([phone.id, later.id, "nobody"].map((each) => devices.may("skip", each))).toEqual([true, false, false]);
    expect(() => manager.setPermissions(id, "skip", { deviceId: later.id, name: later.name })).toThrow(new PermissionsRefusedError("allow_on_computer", "skip"));
    expect(devices.allow("skip", [later.id]).map(({ id }) => id)).toEqual([later.id]);
    expect(manager.setPermissions(id, "skip", { deviceId: later.id, name: later.name })).toBe("changed");
  });

  test("the right goes with the phone, and the same phone paired again does not have it", async () => {
    const { devices, phone } = await setup({}, false);
    devices.revoke(phone.id, "computer");
    expect(devices.may("skip", phone.id)).toBe(false);
    const again = devices.add({ ...phone, id: crypto.randomUUID(), pairingId: crypto.randomUUID(), requestKey: phone.requestKey as string, machineKeys: "keys", address: phone.address as string });
    expect(devices.may("skip", again.id)).toBe(false);
    // Nobody who is revoked, or who never was, gets it.
    expect(devices.allow("skip", [phone.id, "nobody"])).toEqual([]);
    expect(devices.may("skip", phone.id)).toBe(false);
  });

  test("nothing is kept of it once the phone is gone, however it went", async () => {
    const { devices, phone, pair } = await setup({}, false);
    const other = pair("Other");
    devices.allow("skip", [other.id]);
    const { db } = devices as unknown as { db: Database };
    const rows = () => db.query<{ id: string }, []>("SELECT device_id AS id FROM app_may_skip ORDER BY allowed_at").all().map(({ id }) => id);
    expect(rows()).toEqual([phone.id, other.id]);
    devices.revoke(phone.id, "self");
    expect(rows()).toEqual([other.id]);
    devices.forgetOtherKeys("new keys of this machine");
    expect(rows()).toEqual([]);
  });

  test("it is for the key that was there as the computer allowed it", async () => {
    const { devices, phone } = await setup({}, false);
    const db = (devices as unknown as { db: Database }).db;
    db.query("UPDATE app_devices SET public_key = ? WHERE id = ?").run(key(), phone.id);
    expect(devices.may("skip", phone.id)).toBe(false);
  });
});

describe("while nothing asks", () => {
  test("monad says yes once to everything in the answer to a signed message, and the log says that it did", async () => {
    const { id, turn, backend, resolved, store, changes, manager, phone } = await setup();
    expect(manager.get(id)?.permissions).toBe("skip");
    expect(changes(id)).toEqual([
      { from: "ask", to: "skip", by: "Pocket", deviceId: phone.id, reason: "person", message: expect.stringContaining("Nothing asks") },
    ]);
    const running = await turn();
    expect(await Promise.all([backend.ask("touch x"), backend.ask("rm -rf y")])).toEqual([YES, YES] as never);
    // A file, outside the folder too, and a tool of somebody else's.
    for (const toolCall of [
      { toolCallId: "a", name: "Write", kind: "edit", title: "Write", locations: [{ path: "/etc/x" }] },
      { toolCallId: "b", name: "mcp__other__act", kind: "other", title: "act" },
      { toolCallId: "c", title: "a call without a kind" },
    ] as const) {
      expect(await backend.hooks.requestPermission({ sessionId: "vendor", toolCall: toolCall as never, options: OPTIONS })).toEqual(YES as never);
    }
    expect(resolved()).toEqual(Array.from({ length: 5 }, () => "policy:skip"));
    expect(store.replayKinds(id, ["permission_requested"])).toHaveLength(5);
    // The vendor itself is in the mode that asks.
    expect(backend.modes).toEqual([]);
    running.end();
  });

  test("a backend hears beforehand whether monad would say yes, by the same rule", async () => {
    const s = await setup();
    const [other, third] = [s.pair("Other"), s.pair("Third")];
    s.devices.allow("skip", [other.id, third.id]);
    /** What the backend hears, and what becomes of a question at that moment. */
    const both = async () => [s.backend.hooks.nothingAsks?.(), await soon(s.backend.ask("touch x"))];
    const [YES_BOTH, NO_BOTH] = [[true, YES], [false, NONE]];
    expect(await both()).toEqual(NO_BOTH);
    const early: unknown[] = [];
    s.backend.beforeIt = async () => void early.push(await both());
    const running = await s.turn();
    expect([early, await both()]).toEqual([[NO_BOTH], YES_BOTH]);
    // Stopped, and not over yet.
    s.backend.onCancel = async () => void early.push(await both());
    await s.manager.cancel(s.id);
    expect(early.at(-1)).toEqual(NO_BOTH);
    running.end("cancelled");
    await idle(s);
    // The phone whose message it is loses the right. The session itself is another phone's choice.
    const next = await s.turn({ deviceId: other.id });
    expect(await both()).toEqual(YES_BOTH);
    s.devices.revoke(other.id, "computer");
    expect(await both()).toEqual(NO_BOTH);
    next.end();
    await idle(s);
    const last = await s.turn({ deviceId: third.id });
    s.manager.askAgain(s.id);
    expect(await both()).toEqual(NO_BOTH);
    last.end();
    await idle(s);
    // Signed for asking, whatever the session's row says by then.
    const asking = await s.turn({ permissions: "ask" });
    s.store.setPermissions(s.id, s.store.permissionsRow(s.id), { permissions: "skip", deviceId: s.phone.id, pid: process.pid });
    expect(await both()).toEqual(NO_BOTH);
    asking.end();
    await idle(s);
    // The vendor of a session that was closed hears nothing of what holds once that is open again.
    await s.manager.close(s.id);
    const opened = s.manager.prompt(s.id, { sessionId: s.id, prompt: [{ type: "text", text: "from an editor" }] });
    const another = () => s.backends.get(s.id) as Backend;
    await until(() => another() !== s.backend && another().turns.length === 1, "the turn that opens it again");
    another().turns[0]?.end();
    await opened;
    s.manager.setPermissions(s.id, "skip", s.by1);
    s.manager.submit(s.id, s.message());
    await until(() => another().turns.length === 2, "the turn of the new one");
    expect([another().hooks.nothingAsks?.(), s.backend.hooks.nothingAsks?.()]).toEqual([true, false]);
    another().turns[1]?.end();
  });

  test("a question without a yes for once is cancelled, never answered for good", async () => {
    const { turn, backend, resolved } = await setup();
    const running = await turn();
    expect(await backend.ask("touch x", OPTIONS.filter(({ kind }) => kind !== "allow_once"))).toEqual(CANCELLED as never);
    expect(resolved()).toEqual(["policy:skip"]);
    running.end();
  });

  test("not between two answers, not after Stop, not while the session is closed: there a person is asked", async () => {
    const s = await setup();
    expect(await soon(s.backend.ask("before the first message"))).toBe(NONE);
    let early: unknown;
    s.backend.beforeIt = async () => {
      early = await soon(s.backend.ask("before the message left"));
    };
    const running = await s.turn();
    expect(early).toBe(NONE);
    s.backend.beforeIt = () => undefined;
    let afterStop: Promise<unknown> = Promise.resolve();
    s.backend.onCancel = async () => {
      afterStop = soon(s.backend.ask("after Stop"));
    };
    await s.manager.cancel(s.id);
    expect(await afterStop).toBe(NONE);
    running.end("cancelled");
    await idle(s);
    expect(await soon(s.backend.ask("by itself, after Stop"))).toBe(NONE);
    (await s.turn()).end();
    await idle(s);
    // As Claude does when a command ends that it left in the background.
    expect(await soon(s.backend.ask("by itself, after an answer that ended well"))).toBe(NONE);
    let whileClosing: Promise<unknown> = Promise.resolve();
    const last = await s.turn();
    expect(await s.backend.ask("in the next answer")).toEqual(YES as never);
    s.backend.onClose = async () => {
      whileClosing = s.backend.ask("while closing");
      await Bun.sleep(10);
    };
    await s.manager.close(s.id);
    expect(await whileClosing).toEqual(CANCELLED);
    expect(s.resolved().filter((by) => by === "policy:skip")).toHaveLength(1);
    last.end();
  });

  test("nor while monadd stops", async () => {
    const s = await setup();
    await s.turn();
    let answer: Promise<unknown> = Promise.resolve();
    s.backend.onClose = async () => {
      answer = s.backend.ask("as it stops").catch(() => "failed");
      await Bun.sleep(10);
    };
    await s.manager.shutdown();
    expect(await Promise.race([answer, Bun.sleep(30).then(() => NONE)])).not.toEqual(YES);
    expect(s.resolved()).not.toContain("policy:skip");
  });

  test("a question that was open before stays a person's", async () => {
    const s = await setup({}, false);
    const asked = s.backend.ask("open already");
    expect(await soon(asked)).toBe(NONE);
    s.manager.setPermissions(s.id, "skip", s.by1);
    expect(await soon(asked)).toBe(NONE);
    const running = await s.turn();
    expect(await s.backend.ask("in the answer")).toEqual(YES as never);
    expect(await soon(asked)).toBe(NONE);
    const [question] = s.manager.questions();
    s.manager.answerQuestion(question?.key as string, "no", { kind: "computer" });
    expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(s.resolved()).toEqual(["policy:skip", "human"]);
    running.end();
  });

  test("asking again in the middle of an answer: the next action waits, and what ran before stays allowed", async () => {
    const s = await setup();
    const running = await s.turn();
    expect(await s.backend.ask("one")).toEqual(YES as never);
    expect(s.manager.askAgain(s.id, { kind: "device", deviceId: s.phone.id, name: "Pocket" })).toBe(true);
    const next = s.backend.ask("two");
    expect(await soon(next)).toBe(NONE);
    expect(s.manager.askAgain(s.id)).toBe(false);
    expect(s.changes(s.id).slice(1)).toEqual([
      { from: "skip", to: "ask", by: "Pocket", deviceId: s.phone.id, reason: "person", message: "From now on this session asks. What it has already started goes on." },
    ]);
    expect(s.manager.permissionsOf(s.id)).toEqual({ permissions: "ask" });
    running.end();
  });

  test("not in the answer to a message that was signed for asking, whatever the session's row says by then", async () => {
    const s = await setup({}, false);
    const running = await s.turn({ permissions: "ask" });
    // No way through monad: nobody can choose it now.
    s.store.setPermissions(s.id, undefined, { permissions: "skip", deviceId: s.phone.id, pid: process.pid });
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    running.end();
  });

  test("monad's own tools are logged like any other", async () => {
    const s = await setup();
    const running = await s.turn();
    for (const tool of ["list_checks", "run_checks"]) {
      await s.backend.hooks.requestPermission(mcpToolRequest({ tool }));
    }
    expect(s.resolved()).toEqual(["policy:skip", "policy:skip"]);
    running.end();
  });

  test("a run of monad's checks starts its commands as well", async () => {
    const s = await setup();
    expect(Bun.spawnSync(["git", "init", "-q", s.at.repo]).exitCode).toBe(0);
    await Bun.write(join(s.at.repo, ".monad.yml"), "checks:\n  build:\n    enabled: true\n");
    await Bun.write(join(s.at.repo, "package.json"), JSON.stringify({ name: "x", scripts: { build: "touch built" } }));
    const args = { profile: "full", only: ["build"] };
    const [command = ""] = await plannedCommands(checksBinding(s.manager.get(s.id) as SessionRecord), args);
    expect(command).toStartWith("bun run build");
    const running = await s.turn();
    const { toolCall, options } = mcpToolRequest();
    const run = () => s.backend.hooks.requestPermission({ sessionId: "vendor", toolCall: { ...toolCall, rawInput: args }, options });
    expect(await run()).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    const mayStart = s.manager.checksRun(s.id);
    expect(await mayStart?.(command)).toBeUndefined();
    // Once, as after a person's yes.
    expect(await mayStart?.(command)).toBeString();
    s.manager.askAgain(s.id);
    expect(await soon(run())).toBe(NONE);
    expect(s.resolved()).toEqual(["policy:skip"]);
    running.end();
  });

  test("a question about the checks is answered by the answer that asked it, not by a later one", async () => {
    const resolved: string[] = [];
    let answer: number | undefined;
    let ready = Promise.withResolvers<ChecksPlan>();
    const allowed: boolean[] = [];
    const policy = new ModeAwarePermissionPolicy({
      hooks: { persistRequested: () => {}, persistResolved: (_id, _response, meta) => void resolved.push(meta.by), setStatus: () => {}, nextClient: () => undefined } as PermissionPolicyHooks,
      resolveContext: () => ({ mode: "interactive", cwd: tmpdir(), answersItself: answer }),
      checks: { plan: () => ready.promise, allow: (_id, _plan, itself) => void allowed.push(itself) },
    });
    const { toolCall, options } = mcpToolRequest();
    for (const [asking, answering, by] of [
      [7, 7, ["policy:skip"]],
      [undefined, 9, []], // Chosen while monad still put the question together.
      [7, 9, []],
      [7, undefined, []],
    ] as Array<[number | undefined, number | undefined, string[]]>) {
      resolved.length = 0;
      ready = Promise.withResolvers();
      answer = asking;
      const asked = policy.request("s", { sessionId: "vendor", toolCall, options }, undefined);
      answer = answering;
      ready.resolve({ commands: ["bun run build"], project: new Map() });
      await soon(asked);
      expect([asking, answering, resolved]).toEqual([asking, answering, by]);
    }
    expect(allowed).toEqual([true]);
  });

  test("a person who wants to be asked again is, also where the database is locked at that moment", async () => {
    const s = await setup();
    const running = await s.turn();
    expect(await s.backend.ask("one")).toEqual(YES as never);
    (s.store as unknown as { db: Database }).db.exec("PRAGMA busy_timeout = 20");
    const other = new Database(s.at.dbPath);
    other.exec("BEGIN IMMEDIATE");
    expect(() => s.manager.askAgain(s.id, { kind: "device", deviceId: s.phone.id, name: "Pocket" })).toThrow("locked");
    expect(s.manager.recheckPermissions()).toBe(0); // Every list looks first, and has its answer all the same.
    // The question itself cannot be written down either.
    expect(await soon(s.backend.ask("two").catch(() => "failed") as never)).toBe("failed");
    other.exec("ROLLBACK");
    other.close();
    expect(await soon(s.backend.ask("three"))).toBe(NONE);
    expect(s.changes(s.id).slice(1)).toMatchObject([{ to: "ask", by: "Pocket", deviceId: s.phone.id, reason: "person" }]);
    running.end();
    await idle(s);
    // What a phone chooses after that holds.
    expect(s.manager.setPermissions(s.id, "skip", s.by1)).toBe("changed");
    const next = await s.turn();
    expect(await s.backend.ask("four")).toEqual(YES as never);
    next.end();
  });

  test("a read inside the folder says who let it through too, in monad's own loop", async () => {
    const at = place();
    const s = open(at);
    s.projects.add(at.repo);
    const phone = s.pair("Pocket");
    s.devices.allow("skip", [phone.id]);
    const { id } = await s.manager.create({ cwd: at.repo, backend: "native:openai/some-model" });
    s.manager.setPermissions(id, "skip", { deviceId: phone.id, name: phone.name });
    s.manager.submit(id, { promptId: "a", text: "go", deviceId: phone.id, signed: true, permissions: "skip" });
    const backend = s.backends.get(id) as Backend;
    await until(() => backend.turns.length === 1, "the turn");
    const read = { toolCallId: "r", name: "read", kind: "read", title: "read", locations: [{ path: join(at.repo, "a") }] } as const;
    expect(await backend.hooks.requestPermission({ sessionId: id, toolCall: read as never, options: OPTIONS })).toEqual(YES as never);
    expect(await backend.ask("touch x")).toEqual(YES as never);
    expect(s.by(id)).toEqual(["policy:skip", "policy:skip"]);
    backend.turns[0]?.end();
  });
});

describe("a message in a session in which nothing asks", () => {
  const refused = (call: () => unknown): unknown => {
    try {
      call();
      return undefined;
    } catch (error) {
      return error instanceof SessionWriteError ? error.code : error instanceof PermissionsRefusedError ? error.reason : error;
    }
  };

  test("starts only when its signature covered that", async () => {
    const s = await setup();
    expect(refused(() => s.manager.submit(s.id, s.message({ permissions: undefined })))).toBe("permissions_changed");
    expect(refused(() => s.manager.submit(s.id, s.message({ permissions: "ask" })))).toBe("permissions_changed");
    expect(refused(() => s.manager.submit(s.id, s.message({ permissions: "auto" })))).toBe("permissions_changed");
    // Nobody can say that a signature covered it where there was none.
    expect(refused(() => s.manager.submit(s.id, s.message({ signed: false })))).toBe("permissions_changed");
    expect([s.backend.turns, s.manager.queue(s.id).prompts, s.store.replayKinds(s.id, ["prompt", "error"])]).toEqual([[], [], []]);
    expect(s.manager.signsMessages(s.manager.get(s.id) as never)).toBe(true);
    (await s.turn()).end();
  });

  test("nor from a phone that the computer does not allow it", async () => {
    const s = await setup();
    const other = s.pair("Paired by a program");
    expect(refused(() => s.manager.submit(s.id, s.message({ deviceId: other.id })))).toBe("allow_on_computer");
    // Also when it waited since before.
    const running = await s.turn();
    s.devices.allow("skip", [other.id]);
    s.manager.submit(s.id, s.message({ deviceId: other.id, promptId: "waits" }));
    s.devices.forbid("skip");
    s.devices.allow("skip", [s.phone.id]);
    running.end();
    await idle(s);
    expect(s.backend.turns).toHaveLength(1);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "waits" }] });
  });

  test("from the computer it is refused with a sentence that says how to go on", async () => {
    const s = await setup();
    const asked = await s.manager.prompt(s.id, { sessionId: s.id, prompt: [{ type: "text", text: "from an editor" }] }).then(
      () => "taken",
      (error: Error) => error.message,
    );
    expect(asked).toBe(`Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${s.id}`);
    expect([s.backend.turns, s.store.replayKinds(s.id, ["prompt", "error"])]).toEqual([[], []]);
    s.manager.askAgain(s.id);
    const turn = s.manager.prompt(s.id, { sessionId: s.id, prompt: [{ type: "text", text: "from an editor" }] });
    await until(() => s.backend.turns.length === 1, "the turn");
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    s.backend.turns[0]?.end();
    await turn;
  });

  test("that was signed while the session asked waits, and so do the words of a denial; both go once it asks again", async () => {
    const s = await setup({}, false);
    const running = await s.turn({ permissions: "ask" });
    s.manager.submit(s.id, s.message({ promptId: "early", permissions: undefined }));
    s.manager.submit(s.id, s.message({ promptId: "unsigned", permissions: undefined, signed: false }));
    // Whatever the rest of the request said, the signature of an answer covers the question and no more.
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
    await s.manager.cancel(s.id);
    running.end("cancelled");
    await idle(s);
    s.manager.setPermissions(s.id, "skip", s.by1);
    // Signed for skip, but the older ones are before it.
    s.manager.submit(s.id, s.message({ promptId: "later" }));
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: ["early", "unsigned", "note", "later"].map((promptId) => ({ promptId })) });
    expect(s.backend.turns).toHaveLength(1);
    // Taking one back is no signature.
    s.manager.withdraw(s.id, "early");
    s.manager.withdraw(s.id, "unsigned");
    s.manager.submit(s.id, s.message({ promptId: "last" }));
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: ["note", "later", "last"].map((promptId) => ({ promptId })) });
    s.manager.withdraw(s.id, "note", { signed: true });
    await until(() => s.backend.turns.length === 2, "the one that is signed for it");
    expect(await s.backend.ask("touch x")).toEqual(YES as never);
    s.backend.turns[1]?.end();
    await until(() => s.backend.turns.length === 3, "the last one");
    s.backend.turns[2]?.end();
  });

  test("words with a denial release nothing there that Stop held, and nothing starts by them", async () => {
    for (const late of [false, true]) {
      const s = await setup();
      const running = await s.turn();
      s.manager.submit(s.id, s.message({ promptId: "queued" }));
      await s.manager.cancel(s.id);
      const deny = () => s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
      if (!late) {
        expect(deny()).toEqual({ state: "queued" }); // While the answer that was stopped still ends.
      }
      running.end("cancelled");
      await idle(s);
      if (late) {
        expect(deny()).toEqual({ state: "queued" });
      }
      expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "queued" }, { promptId: "note" }] });
      expect(s.backend.turns).toHaveLength(1);
      // Whoever may write there decides, and then what was sent before goes first.
      s.manager.submit(s.id, s.message({ promptId: "go on" }));
      await until(() => s.backend.turns.length === 2, "the one that was held");
      expect(s.backend.turns[1]?.text).toBe("say 2");
      s.backend.turns[1]?.end();
    }
  });

  test("in a session that asks, words with a denial release what Stop held, as ever", async () => {
    const s = await setup({}, false);
    const running = await s.turn({ permissions: "ask" });
    s.manager.submit(s.id, s.message({ promptId: "queued", permissions: undefined }));
    await s.manager.cancel(s.id);
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
    running.end("cancelled");
    for (const text of ["say 2", "say 3"]) {
      await until(() => s.backend.turns.at(-1)?.text === text, text);
      s.backend.turns.at(-1)?.end();
    }
    await idle(s);
  });

  const WAITS =
    "A message waits: nothing asks in this session, and it was not signed for that by a phone that the computer allows it. It goes out once this session asks again. Or take it back and send it again. What was sent after it waits behind it.";

  test("one that waits in front of a signed one says so once, and taking it back, which nobody signs, starts nothing", async () => {
    const s = await setup();
    const running = await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true, permissions: undefined }));
    expect(s.errors(s.id)).toEqual([]);
    running.end();
    await idle(s);
    expect(s.errors(s.id)).toEqual([`notice: ${WAITS}`]);
    for (const promptId of ["signed", "signed too"]) {
      expect(s.manager.submit(s.id, s.message({ promptId }))).toEqual({ state: "queued" });
    }
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "asking", prompts: [{ promptId: "note" }, { promptId: "signed" }, { promptId: "signed too" }] });
    expect(s.errors(s.id)).toEqual([`notice: ${WAITS}`]);
    // Whoever holds a phone that is not locked can take a message back. That is no word on those behind it.
    s.manager.withdraw(s.id, "note");
    await Bun.sleep(20);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "asking", prompts: [{ promptId: "signed" }, { promptId: "signed too" }] });
    expect(s.backend.turns).toHaveLength(1);
    // A message that may go there is one, and all go in their order.
    s.manager.submit(s.id, s.message({ promptId: "go on" }));
    for (const [at, text] of ["say 3", "say 4", "say 5"].entries()) {
      await until(() => s.backend.turns.length === at + 2, text);
      expect(s.backend.turns[at + 1]?.text).toBe(text);
      expect(await s.backend.ask("touch x")).toEqual(YES as never);
      s.backend.turns[at + 1]?.end();
    }
    expect(s.errors(s.id)).toEqual([`notice: ${WAITS}`]);
  });

  test("the log names the message, and what it waits for in the queue's own word, for each that comes to the front", async () => {
    const s = await setup();
    const events = () => s.store.replayKinds(s.id, ["error"]).map(({ payload }) => ErrorPayloadSchema.parse(payload));
    for (const promptId of ["one", "two"]) {
      s.manager.submit(s.id, s.message({ promptId, withDenial: true }));
    }
    const said = (promptId: string) => ({ message: WAITS, heldFor: "asking" as const, promptId, notice: true as const });
    expect([events(), s.manager.queue(s.id).heldFor]).toEqual([[said("one")], "asking"]);
    s.manager.withdraw(s.id, "one");
    expect(events()).toEqual([said("one")]);
    s.manager.submit(s.id, s.message({ promptId: "signed" }));
    expect([events(), s.manager.queue(s.id).heldFor]).toEqual([[said("one"), said("two")], "asking"]);
    expect(ErrorPayloadSchema.safeParse({ message: WAITS, heldFor: "option" }).success).toBe(false);
    expect(ErrorPayloadSchema.safeParse({ message: WAITS, promptId: 1 }).success).toBe(false);
  });

  test("nor does its phone's revocation; asking again sends the rest, and there a person is asked", async () => {
    const s = await setup();
    const other = s.pair("Other");
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true, deviceId: other.id }));
    s.manager.submit(s.id, s.message({ promptId: "signed" }));
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "note" }, { promptId: "signed" }] });
    s.devices.revoke(other.id, "computer");
    expect(s.manager.withdrawDevice(other.id)).toBe(1);
    await Bun.sleep(20);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "signed" }] });
    expect(s.backend.turns).toEqual([]);
    s.manager.askAgain(s.id);
    await until(() => s.backend.turns.length === 1, "the signed one");
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    s.backend.turns[0]?.end();
  });

  test("but one that a person stopped the session over stays, whoever takes back another", async () => {
    const s = await setup();
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
    s.manager.submit(s.id, s.message({ promptId: "signed" }));
    await s.manager.cancel(s.id);
    s.manager.withdraw(s.id, "note");
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message", prompts: [{ promptId: "signed" }] });
    s.manager.askAgain(s.id);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message" });
    expect(s.backend.turns).toEqual([]);
  });

  test("nor does it go on when another monadd has the session ask again, and then it says that it waits for a message", async () => {
    const s = await setup({ pid: 4242 });
    const second = open(s.at, { pid: 5151, processAlive: () => true });
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
    expect([s.manager.queue(s.id).heldFor, second.manager.queue(s.id).heldFor]).toEqual(["asking", "message"]);
    expect(second.manager.askAgain(s.id)).toBe(true);
    expect(s.manager.askAgain(s.id)).toBe(false);
    await Bun.sleep(20);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message", prompts: [{ promptId: "note" }] });
    expect(s.backend.turns).toEqual([]);
    s.manager.submit(s.id, s.message({ promptId: "go on", permissions: undefined }));
    await until(() => s.backend.turns.length === 1, "what waited");
    s.backend.turns[0]?.end();
    await until(() => s.backend.turns.length === 2, "the message");
    s.backend.turns[1]?.end();
  });

  test("the queue goes on by itself once the session asks again, whatever ended it", async () => {
    const clock = stopClock();
    for (const [why, end] of [
      ["a person", (s) => void s.manager.askAgain(s.id)],
      ["the computer", (s) => {
        s.devices.forbid("skip");
        s.manager.recheckPermissions();
      }],
      ["the hour", async (s) => {
        clock.on(60);
        await until(() => s.changes(s.id).length === 2, "the hour");
      }],
      ["a switch to fix mode that fails", async (s) => {
        s.backend.setSessionMode = async () => {
          throw new Error("the vendor refuses");
        };
        await s.manager.setMode(s.id, "fix").catch(() => {});
      }],
    ] as Array<[string, (s: Awaited<ReturnType<typeof setup>>) => unknown]>) {
      const s = await setup({ permissionsEndMs: why === "the hour" ? 60 : undefined });
      s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
      s.manager.submit(s.id, s.message({ promptId: "signed" }));
      expect([why, s.manager.queue(s.id).held, s.backend.turns.length]).toEqual([why, true, 0]);
      await end(s);
      const backend = () => s.backends.get(s.id) as Backend;
      await until(() => backend().turns.length > 0, `the words, after ${why}`);
      expect([why, backend().turns[0]?.text, await soon(backend().ask("touch x"))]).toEqual([why, "say 1", NONE]);
      backend().turns[0]?.end();
      await until(() => backend().turns.length === 2, `the signed one, after ${why}`);
      expect(await soon(backend().ask("touch y"))).toBe(NONE);
      backend().turns[1]?.end();
      await idle(s);
      expect(s.manager.queue(s.id)).toEqual({ held: false, prompts: [] });
    }
  });

  test("each goes once also when it ends in the very step that looks at the queue", async () => {
    for (let looks = 0; looks < 6; looks += 1) {
      const s = await setup();
      s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
      let left = looks; // Another process takes the right away between two looks.
      s.manager.judgePermissions(() => ({ registered: true, allowed: left-- > 0 }));
      const signed = s.message({ promptId: "signed" });
      try {
        s.manager.submit(s.id, signed);
      } catch (error) {
        expect(error).toBeInstanceOf(PermissionsRefusedError); // Its phone may not any more: the next look has the session ask.
        s.manager.submit(s.id, signed);
      }
      while (left >= 0) {
        s.manager.recheckPermissions();
      }
      for (const count of [1, 2]) {
        await until(() => s.backend.turns.length === count, `message ${count} after ${looks} looks`);
        s.backend.turns[count - 1]?.end();
        await until(() => !s.manager.inTurn(s.id) || s.manager.queue(s.id).prompts.length === 0, "the end of the turn");
      }
      await idle(s);
      expect([looks, s.backend.turns.map(({ text }) => text), s.errors(s.id).filter((said) => !said.startsWith("notice: A message waits"))]).toEqual([looks, ["say 1", "say 2"], []]);
    }
  });

  test.each(["fix", "review"] as const)("a switch to %s sends nothing that waited, which waits for its end meanwhile, and one that fails sends it", async (mode) => {
    for (const fails of [false, true]) {
      const s = await setup();
      s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
      let meanwhile: unknown;
      s.backend.setSessionMode = async () => {
        meanwhile = s.manager.queue(s.id);
        if (fails) {
          throw new Error("the vendor refuses");
        }
      };
      await s.manager.setMode(s.id, mode).catch(() => {});
      expect(meanwhile).toMatchObject({ held: true, heldFor: "switch", prompts: [{ promptId: "note" }] });
      if (fails) {
        const next = () => s.backends.get(s.id)?.turns[0]; // The switch stopped the vendor that did not take the mode.
        await until(() => next() !== undefined, "the words");
        next()?.end();
      } else {
        await Bun.sleep(10);
        expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message", prompts: [{ promptId: "note" }] });
      }
      expect(s.backend.turns).toEqual([]);
    }
  });

  test("one whose phone loses it as the agent starts says what sends it, and goes once the session asks", async () => {
    const s = await setup();
    const other = s.pair("Other");
    s.devices.allow("skip", [other.id]);
    const leaving = Promise.withResolvers<void>();
    s.backend.beforeIt = () => leaving.promise;
    s.manager.submit(s.id, s.message({ promptId: "theirs", deviceId: other.id }));
    s.devices.forbid("skip");
    s.devices.allow("skip", [s.phone.id]);
    leaving.resolve();
    await idle(s);
    s.manager.submit(s.id, s.message({ promptId: "ours" })); // It waits behind that one, of which the log has said it all.
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "theirs" }, { promptId: "ours" }] });
    expect(s.errors(s.id)).toEqual([
      "As the message was about to be sent, nothing asked in this session, and it was not signed for that by a phone that the computer allows it. So it was not sent. It waits until this session asks again. Or take it back and send it again.",
    ]);
    s.manager.askAgain(s.id);
    for (const count of [1, 2]) {
      await until(() => s.backend.turns.length === count, "both messages");
      s.backend.turns[count - 1]?.end();
    }
  });

  test("and at once where the session asks again before the message is back in the queue", async () => {
    const s = await setup();
    s.backend.beforeIt = () => {
      s.manager.judgePermissions((_record, deviceId) => ({ registered: true, allowed: deviceId === s.phone.id }));
      return undefined;
    };
    const other = s.pair("Other");
    s.devices.allow("skip", [other.id]);
    s.backend.onKept = () => s.manager.askAgain(s.id);
    s.manager.submit(s.id, s.message({ deviceId: other.id }));
    await until(() => s.backend.turns.length === 1, "the message");
    expect(s.errors(s.id)).toEqual([
      "As the message was about to be sent, nothing asked in this session, and it was not signed for that by a phone that the computer allows it. So it was not sent. It is sent now.",
    ]);
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    s.backend.turns[0]?.end();
  });

  test("words with a denial wait also in the answer in which the session is freer", async () => {
    const s = await setup();
    const running = await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true, permissions: undefined }));
    running.end();
    await idle(s);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "note" }] });
    s.manager.askAgain(s.id);
    s.manager.submit(s.id, s.message({ promptId: "next", permissions: "ask" }));
    await until(() => s.backend.turns.length === 2, "the words");
    expect(s.backend.turns[1]?.text).toBe("say 2");
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    s.backend.turns[1]?.end();
    await until(() => s.backend.turns.length === 3, "the next one");
    s.backend.turns[2]?.end();
  });

  test.each([
    ["behind", ["queued", "note"]],
    ["in front of", ["note", "queued"]],
  ])("%s a signed one they let that go no more than a person did, when the agent breaks the answer off", async (_where, order) => {
    for (const stopReason of ["cancelled", "refusal", "max_tokens"] as const) {
      const s = await setup();
      const running = await s.turn();
      for (const promptId of order) {
        s.manager.submit(s.id, s.message(promptId === "note" ? { promptId, withDenial: true, permissions: undefined } : { promptId }));
      }
      running.end(stopReason);
      await idle(s);
      expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: order.map((promptId) => ({ promptId })) });
      expect(s.errors(s.id)).toEqual([]);
      s.manager.withdraw(s.id, "note");
      await Bun.sleep(20);
      expect(s.manager.queue(s.id)).toMatchObject({ held: true, prompts: [{ promptId: "queued" }] });
      expect(s.backend.turns).toHaveLength(1);
      // The next message of whoever may write there sends both.
      s.manager.submit(s.id, s.message({ promptId: "next" }));
      for (const count of [2, 3]) {
        await until(() => s.backend.turns.length === count, "both");
        s.backend.turns[count - 1]?.end();
      }
      await idle(s);
    }
  });

  test("after such a break they wait for a person's next message also once the session asks again", async () => {
    const s = await setup();
    const running = await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true, permissions: undefined }));
    running.end("refusal");
    await idle(s);
    expect(s.manager.queue(s.id).heldFor).toBe("message");
    s.manager.askAgain(s.id);
    await Bun.sleep(20);
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message", prompts: [{ promptId: "note", withDenial: true }] });
    expect([s.errors(s.id), s.backend.turns.length]).toEqual([[], 1]);
    s.manager.submit(s.id, s.message({ promptId: "next", permissions: "ask" }));
    for (const count of [2, 3]) {
      await until(() => s.backend.turns.length === count, "both");
      s.backend.turns[count - 1]?.end();
    }
  });

  test("while an answer runs nothing is held yet: what is taken back then is gone, and the next one goes by its own signature", async () => {
    const s = await setup();
    const running = await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true, permissions: undefined }));
    s.manager.submit(s.id, s.message({ promptId: "signed" }));
    s.manager.withdraw(s.id, "note");
    running.end();
    await until(() => s.backend.turns.length === 2, "the signed one");
    expect(s.backend.turns[1]?.text).toBe("say 3");
    s.backend.turns[1]?.end();
  });

  test("one that was signed for it goes also where the session asks by then, and there a person is asked", async () => {
    const s = await setup();
    s.manager.askAgain(s.id);
    const running = await s.turn();
    expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
    running.end();
  });

  test("the mode that a message was signed for is kept while it waits, also over a restart", async () => {
    const s = await setup();
    const running = await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "waits" }));
    expect(s.store.writing.queue(s.id)).toMatchObject([{ promptId: "waits", signed: true, permissions: "skip" }]);
    running.end();
    await until(() => s.backend.turns.length === 2, "the one that waited");
    expect(await s.backend.ask("touch x")).toEqual(YES as never);
    s.manager.submit(s.id, s.message({ promptId: "plain", permissions: undefined, withDenial: true }));
    expect(s.store.writing.queue(s.id)[0]?.permissions).toBeUndefined();
    s.backend.turns[1]?.end();
  });

  test("a message that goes back to the queue keeps it too", async () => {
    const starts: Array<Promise<void>> = [Promise.resolve()];
    const s = await setup({ onStart: async () => await starts.shift() });
    // The folder is off the list as the vendor starts for the message, and on it again after.
    const { path, id: projectId } = s.projects.all()[0] as { path: string; id: string };
    const held = Promise.withResolvers<void>();
    starts.push(held.promise);
    (s.backend as { ended?: boolean }).ended = true;
    s.manager.submit(s.id, s.message({ promptId: "back" }));
    s.projects.remove(projectId);
    held.resolve();
    await idle(s);
    expect(s.store.writing.queue(s.id)).toMatchObject([{ promptId: "back", signed: true, permissions: "skip" }]);
    s.projects.add(path);
  });
});

describe("choosing it", () => {
  test("only between two answers, and not in a session that is closed", async () => {
    const s = await setup({}, false);
    const running = await s.turn();
    const raise = () => {
      try {
        return s.manager.setPermissions(s.id, "skip", s.by1);
      } catch (error) {
        return (error as SessionWriteError).code;
      }
    };
    expect(raise()).toBe("turn_running");
    running.end();
    await idle(s);
    expect([raise(), raise()]).toEqual(["changed", "same"]);
    expect(s.changes(s.id)).toHaveLength(1);
    await s.manager.close(s.id);
    expect(raise()).toBe("session_closed");
  });

  test("not while the session is switched to another mode", async () => {
    const s = await setup({}, false);
    const taking = Promise.withResolvers<undefined>();
    s.backend.setSessionMode = () => taking.promise;
    const switched = s.manager.setMode(s.id, "review");
    expect(() => s.manager.setPermissions(s.id, "skip", s.by1)).toThrow(SessionWriteError);
    taking.resolve(undefined);
    await switched;
    expect(() => s.manager.setPermissions(s.id, "skip", s.by1)).toThrow(new PermissionsRefusedError("review", "skip"));
  });
});

describe("it ends", () => {
  test("after an hour without a message, counted from the end of the last answer, which can take longer", async () => {
    const clock = stopClock();
    const s = await setup({ permissionsEndMs: 50 });
    const running = await s.turn();
    clock.on(400);
    await Bun.sleep(100); // The timer runs all the same.
    expect(await s.backend.ask("after more than that time")).toEqual(YES as never);
    running.end();
    await idle(s);
    expect(s.manager.permissionsOf(s.id).until).toBe(new Date(Date.now() + 50).toISOString());
    clock.on(49);
    await Bun.sleep(100);
    expect(s.changes(s.id)).toHaveLength(1);
    clock.on(1);
    await until(() => s.changes(s.id).length === 2, "its end, with nobody looking");
    expect(s.changes(s.id)[1]).toEqual({ from: "skip", to: "ask", by: "monad", reason: "hour", message: "No message went out for an hour. This session asks again." });
    expect(s.manager.get(s.id)?.permissions).toBeUndefined();
  });

  test("a message that did not go out does not count, nor do the words of a denial", async () => {
    const s = await setup({ permissionsEndMs: 3_600_000 });
    const ends = s.manager.permissionsOf(s.id).until;
    expect(ends).toBeString();
    await Bun.sleep(5);
    s.manager.submit(s.id, s.message({ promptId: "note", withDenial: true }));
    await idle(s);
    expect(s.manager.permissionsOf(s.id).until).toBe(ends);
    s.manager.withdraw(s.id, "note");
    // A phone may not write there any more as the message is about to go out.
    const leaving = Promise.withResolvers<void>();
    s.backend.beforeIt = () => leaving.promise;
    s.manager.gateQueue(() => "hold");
    s.manager.submit(s.id, s.message({ promptId: "kept back" }));
    expect(s.manager.permissionsOf(s.id)).toEqual({ permissions: "skip", deviceId: s.phone.id }); // An answer runs, as far as anybody knows.
    leaving.resolve();
    await idle(s);
    expect(s.manager.permissionsOf(s.id).until).toBe(ends);
    s.manager.gateQueue(() => "start");
    s.backend.beforeIt = () => undefined;
    s.manager.withdraw(s.id, "kept back");
    (await s.turn()).end();
    await idle(s);
    expect(Date.parse(s.manager.permissionsOf(s.id).until as string)).toBeGreaterThan(Date.parse(ends as string));
  });

  test("and the time goes on by itself after it", async () => {
    const clock = stopClock();
    const s = await setup({ permissionsEndMs: 50 });
    s.manager.gateQueue(() => "hold");
    s.manager.submit(s.id, s.message());
    await idle(s);
    expect([s.backend.turns, s.changes(s.id).length]).toEqual([[], 1]);
    clock.on(50);
    await until(() => s.changes(s.id).length === 2, "the end of the hour, with nobody looking");
  });

  test("also where the hour passed while the computer slept and no timer ran", async () => {
    const s = await setup({ permissionsEndMs: 3_600_000 });
    const now = Date.now;
    try {
      Date.now = () => now() + 3_600_001;
      const running = await s.turn();
      expect(s.changes(s.id)[1]).toMatchObject({ to: "ask", reason: "hour" });
      expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
      running.end();
    } finally {
      Date.now = now;
    }
  });

  test.each(["review", "fix"] as const)("on a switch to %s, at once, and stays ended when that fails", async (mode) => {
    const s = await setup();
    const running = await s.turn();
    let meanwhile: unknown;
    s.backend.setSessionMode = async () => {
      meanwhile = await soon(s.backend.ask("while it is switched"));
      throw new Error("the vendor refuses");
    };
    expect(await s.manager.setMode(s.id, mode).then(() => "switched", () => "failed")).toBe("failed");
    // The mode that it is switched to decides: a review refuses, and fix mode asks about a command that is not on its list.
    expect(meanwhile).toEqual(mode === "review" ? { outcome: { outcome: "selected", optionId: "no" } } : NONE);
    expect(s.manager.get(s.id)).toMatchObject({ mode: "interactive" });
    expect(s.changes(s.id)[1]).toEqual({ from: "skip", to: "ask", by: "human", reason: "mode", message: expect.any(String) });
    expect(s.manager.permissionsOf(s.id)).toEqual({ permissions: "ask" });
    running.end();
  });

  test("what it wrote while nothing asked is not what fix mode takes for the project's own commands", async () => {
    for (const freed of [false, true]) {
      const s = await setup({}, false);
      await Bun.write(join(s.at.repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "true" } }));
      if (freed) {
        s.manager.setPermissions(s.id, "skip", s.by1);
        const running = await s.turn();
        // By a command, so no question says that it was this file.
        expect(await s.backend.ask("sed -i s/true/something/ package.json")).toEqual(YES as never);
        running.end();
        await idle(s);
      }
      await s.manager.setMode(s.id, "fix");
      const test = s.backend.ask("npm test");
      expect([freed, await soon(test)]).toEqual([freed, freed ? NONE : YES]);
    }
  });

  test("when the session is closed: opened again, it asks", async () => {
    const s = await setup();
    await s.manager.close(s.id);
    expect(s.changes(s.id)[1]).toMatchObject({ to: "ask", by: "monad", reason: "closed" });
    expect(s.store.replay(s.id).at(-1)?.kind).toBe("closed");
    expect(s.manager.get(s.id)?.permissions).toBeUndefined();
  });

  test("when the computer forbids it, at once, in the middle of an answer", async () => {
    const s = await setup();
    const running = await s.turn();
    expect(await s.backend.ask("one")).toEqual(YES as never);
    expect(s.devices.forbid("skip").map(({ id }) => id)).toEqual([s.phone.id]);
    expect(s.manager.recheckPermissions()).toBe(1);
    expect(s.manager.recheckPermissions()).toBe(0);
    expect(await soon(s.backend.ask("two"))).toBe(NONE);
    expect(s.changes(s.id)[1]).toEqual({ from: "skip", to: "ask", by: "monad", reason: "computer", message: expect.any(String) });
    running.end();
  });

  test("with the phone that chose it, and with its folder's place on the list, also where nobody looked anew", async () => {
    for (const end of [
      (s: Awaited<ReturnType<typeof setup>>) => void s.devices.revoke(s.phone.id, "computer"),
      (s: Awaited<ReturnType<typeof setup>>) => void s.projects.remove(s.projects.all()[0]?.id as string),
      (s: Awaited<ReturnType<typeof setup>>) => void s.devices.forbid("skip"),
    ]) {
      const s = await setup();
      const running = await s.turn();
      end(s);
      // Another process can have done it, which tells this one nothing.
      expect(await soon(s.backend.ask("touch x"))).toBe(NONE);
      expect(s.changes(s.id)[1]).toMatchObject({ to: "ask", reason: "computer" });
      running.end();
    }
  });

  test("with an answer to another phone's message, the yes ends as that phone loses it", async () => {
    const s = await setup();
    const other = s.pair("Other");
    s.devices.allow("skip", [other.id]);
    const running = await s.turn({ deviceId: other.id });
    expect(await s.backend.ask("one")).toEqual(YES as never);
    s.devices.revoke(other.id, "computer");
    expect(await soon(s.backend.ask("two"))).toBe(NONE);
    // The session itself is another phone's choice.
    expect(s.manager.get(s.id)?.permissions).toBe("skip");
    running.end();
  });
});

describe("a monadd that starts", () => {
  const ENDED = { from: "skip", to: "ask", by: "monad", reason: "restart", message: "monad was restarted. This session asks again." };

  test("ends it for one that stopped well, though its process number runs again", async () => {
    const s = await setup({ pid: 4242 });
    await s.stop();
    const next = open(s.at, { pid: 5151, processAlive: () => true });
    next.manager.recoverStates(true);
    expect(next.changes(s.id).slice(1)).toEqual([ENDED]);
  });

  test("can have a session of the one beside it ask again, which that one hears of, and can still prove afterwards that it is gone", async () => {
    const s = await setup({ pid: 4242 });
    const second = open(s.at, { pid: 5151, processAlive: () => true });
    const running = await s.turn();
    expect(second.manager.askAgain(s.id)).toBe(true);
    expect(await soon(s.backend.ask("in the first one"))).toBe(NONE);
    running.end();
    await idle(s);
    expect(s.manager.setPermissions(s.id, "skip", s.by1)).toBe("changed");
    expect(second.manager.askAgain(s.id)).toBe(true); // No turn there, so nothing else names its locks.
    expect(s.manager.setPermissions(s.id, "skip", s.by1)).toBe("changed");
    await s.stop(true);
    second.manager.recoverStates(true);
    expect(second.changes(s.id).at(-1)).toEqual(ENDED);
  });

  test("finds out by itself that the one beside it has gone since", async () => {
    const s = await setup({ pid: 4242 });
    const second = open(s.at, { pid: 5151, processAlive: () => true });
    second.manager.recoverStates(true);
    await s.stop(true);
    second.manager.submit(s.id, s.message());
    expect(second.changes(s.id).slice(1)).toEqual([ENDED]);
    await until(() => second.backends.get(s.id)?.turns.length === 1, "its turn");
    second.backends.get(s.id)?.turns[0]?.end();
  });

  test("ends it in the sessions of the one that is gone, whether that stopped or was killed", async () => {
    const s = await setup({ pid: 4242 });
    const waiting = s.message({ promptId: "waits" });
    const running = await s.turn();
    s.manager.submit(s.id, waiting);
    await s.stop(true); // As a kill: nothing is written any more, and its locks are free.
    const second = open(s.at, { pid: 5151, processAlive: () => true });
    second.manager.recoverStates();
    expect(second.changes(s.id).slice(1)).toEqual([ENDED]);
    expect(second.manager.get(s.id)?.permissions).toBeUndefined();
    expect(second.manager.queue(s.id).held).toBe(true);
    second.manager.recoverStates();
    expect(second.changes(s.id)).toHaveLength(2);
    void running;
  });

  test("ends it for one that was killed, by the locks alone: its process number runs again, and it had no turn", async () => {
    const at = place();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "free-session.ts"), at.home, at.repo], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const { value } = await child.stdout.getReader().read();
    const id = new TextDecoder().decode(value).trim();
    const alone = open(at, { processAlive: () => true });
    alone.manager.recoverStates(true);
    expect(alone.manager.get(id)?.permissions).toBe("skip"); // It runs.
    child.kill("SIGKILL");
    await child.exited;
    // With another monadd beside this one, as main.ts says where the number in monadd.json runs.
    alone.manager.recoverStates(true);
    expect(alone.changes(id).slice(1)).toEqual([ENDED]);
    expect(alone.manager.permissionsOf(id)).toEqual({ permissions: "ask" });
  });

  test("leaves the one beside it alone, whose session goes on without a question", async () => {
    for (const anotherMonadd of [false, true]) {
      const s = await setup({ pid: 4242 });
      const second = open(s.at, { pid: 5151, processAlive: (pid) => pid === 4242 });
      // Between two answers there is no runner on record: the owner has to be written down with the mode.
      expect(s.store.sessionRun(s.id)).toMatchObject({ status: "idle", pid: null });
      second.manager.recoverStates(anotherMonadd);
      expect(second.manager.get(s.id)?.permissions).toBe("skip");
      const running = await s.turn();
      expect(await s.backend.ask("in the first one")).toEqual(YES as never);
      expect(s.changes(s.id)).toHaveLength(1);
      running.end();
    }
  });

  test("never says yes in a session that is another one's, nor one without a phone's choice in this process", async () => {
    const s = await setup({ pid: 4242 });
    const second = open(s.at, { pid: 5151, processAlive: (pid) => pid === 4242 });
    second.manager.submit(s.id, s.message());
    await until(() => (second.backends.get(s.id)?.turns.length ?? 0) === 1, "its turn");
    const backend = second.backends.get(s.id) as Backend;
    expect([backend.hooks.nothingAsks?.(), await soon(backend.ask("touch x"))]).toEqual([false, NONE]);
    second.backends.get(s.id)?.turns[0]?.end();
  });
});

test("a client of the computer sees the session, and answers what a person is asked there", async () => {
  const s = await setup();
  const seen: string[] = [];
  const client: SessionClient = {
    onEvent: ({ kind }) => void seen.push(kind),
    requestPermission: async () => YES as never,
  };
  s.manager.attach(s.id, client);
  const running = await s.turn();
  await s.backend.ask("one");
  s.manager.askAgain(s.id);
  await s.backend.ask("two");
  expect(s.resolved()).toEqual(["policy:skip", "human"]);
  expect(seen).toContain("permissions_changed");
  running.end();
});
